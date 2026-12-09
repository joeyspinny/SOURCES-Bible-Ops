#!/usr/bin/env python3
"""
SOURCES Bible — User-Flagged Pixel-Box Regional Re-Check & Quota-Safe Gemini Batch Script

Workflow:
1. Load pending pixel-box flags from Ops API (--ops-url) or a local JSON file (--flag-file).
2. Group flags by (manuscriptId, folioImage) so multiple flags on the same folio share ONE Gemini call.
3. Scan all verse/word entries in pixel-map/ referencing that folioImage to find every affected word
   in the flagged line +/- 2 vertical line heights (or +/-6% Y band) within the active column span.
4. Crop the affected high-res band from public/images/ with Pillow and draw an unmistakable
   annotated reference overlay (USER ANCHOR in green, OLD in dashed red, neighbors #0..#N in amber).
5. Submit to Gemini Vision using either:
   - Gemini Batch API (--mode batch, default for >=2 regions) at 50% cost / separate batch quota
     with --no-wait and --resume-batch <batch_name> support; OR
   - Paced generateContent (--mode paced) with --rpm (default 5), exponential backoff on 429,
     and --max-requests-per-run cap (default 15) to stay safely within AI Studio Free Tier limits.
6. Convert crop-relative 0..100% coordinates back to full-folio 0..100% + px, validate bounds
   and RTL/LTR reading order, emit recheck_report.json + before/after verification PNGs, and
   optionally patch pixel-map/ JSON files (--apply) with method="user-flagged-gemini-verified".
"""

from __future__ import annotations

import argparse
import base64
import copy
import datetime as dt
import glob
import io
import json
import math
import os
import random
import re
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont

DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite")
GEMINI_API_BASE = os.environ.get("GEMINI_API_BASE", "https://generativelanguage.googleapis.com").rstrip("/")

RTL_LANGUAGES = {"hebrew", "biblical hebrew", "aramaic"}
LTR_LANGUAGES = {"greek", "koine greek", "koine greek & old latin (diglot)", "koine greek (with hebrew tetragrammaton)"}

RESPONSE_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "regionNotes": {"type": "STRING"},
        "correctedWords": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "regionIndex": {"type": "INTEGER"},
                    "xPct": {"type": "NUMBER"},
                    "yPct": {"type": "NUMBER"},
                    "wPct": {"type": "NUMBER"},
                    "hPct": {"type": "NUMBER"},
                    "confidence": {"type": "NUMBER"},
                    "changed": {"type": "BOOLEAN"},
                },
                "required": ["regionIndex", "xPct", "yPct", "wPct", "hPct", "confidence", "changed"],
            },
        },
    },
    "required": ["correctedWords"],
}


def detect_default_pixel_map_dir() -> Path:
    candidates = [
        Path("/home/antigravity/repos/SOURCES-Bible-Web/public/pixel-map"),
        Path(__file__).resolve().parent.parent.parent / "SOURCES-Bible-Web" / "public" / "pixel-map",
        Path.cwd() / "public" / "pixel-map",
    ]
    for p in candidates:
        if p.is_dir():
            return p
    return candidates[0]


def is_rtl_language(language: str | None) -> bool:
    lang = (language or "").strip().lower()
    if lang in RTL_LANGUAGES:
        return True
    if "hebrew" in lang or "aramaic" in lang:
        return True
    return False


def validate_pct_box(box: dict[str, Any], label: str = "box") -> dict[str, float]:
    if not isinstance(box, dict):
        raise ValueError(f"{label} must be a dict with x, y, w, h")
    x = float(box["x"])
    y = float(box["y"])
    w = float(box["w"])
    h = float(box["h"])
    for val in (x, y, w, h):
        if not math.isfinite(val):
            raise ValueError(f"{label} contains non-finite coordinate")
    if x < 0 or x > 100 or y < 0 or y > 100 or w <= 0 or w > 100 or h <= 0 or h > 100:
        raise ValueError(f"{label} out of 0..100 normalized range: {box}")
    return {
        "x": round(x, 4),
        "y": round(y, 4),
        "w": round(min(w, 100.0 - x), 4),
        "h": round(min(h, 100.0 - y), 4),
    }


def normalize_flag(raw: dict[str, Any], idx: int = 0) -> dict[str, Any]:
    book = str(raw.get("book") or raw.get("bookId") or "").strip().lower()
    manuscript_id = str(raw.get("manuscriptId") or raw.get("manuscript_id") or "").strip()
    if not book or not manuscript_id:
        raise ValueError(f"Flag #{idx} missing required book or manuscriptId")
    chapter = int(raw["chapter"])
    verse = int(raw["verse"])
    word_index = int(raw.get("wordIndex", raw.get("word_index", raw.get("wordIdx", 0))))
    old_box = validate_pct_box(raw.get("oldBoxPct") or raw.get("old_box") or raw.get("oldBox"), f"flag[{idx}].oldBoxPct")
    proposed_box = validate_pct_box(
        raw.get("proposedBoxPct") or raw.get("proposed_box") or raw.get("proposedBox"),
        f"flag[{idx}].proposedBoxPct",
    )
    folio_image = str(raw.get("folioImage") or raw.get("folio_image") or raw.get("imagePath") or "").strip()
    return {
        "id": str(raw.get("id") or f"local_flag_{idx}"),
        "manuscriptId": manuscript_id,
        "book": book,
        "chapter": chapter,
        "verse": verse,
        "wordIndex": word_index,
        "wordText": str(raw.get("wordText") or raw.get("word_text") or raw.get("orig") or ""),
        "folioImage": folio_image,
        "oldBoxPct": old_box,
        "proposedBoxPct": proposed_box,
        "affectedCount": int(raw.get("affectedCount") or raw.get("affected_count") or 0),
        "note": str(raw.get("note") or ""),
        "status": str(raw.get("status") or "pending"),
    }


def folio_pct_to_px(box_pct: dict[str, float], img_w: int, img_h: int) -> dict[str, int]:
    x = int(round((box_pct["x"] / 100.0) * img_w))
    y = int(round((box_pct["y"] / 100.0) * img_h))
    w = max(1, int(round((box_pct["w"] / 100.0) * img_w)))
    h = max(1, int(round((box_pct["h"] / 100.0) * img_h)))
    x = max(0, min(img_w - 1, x))
    y = max(0, min(img_h - 1, y))
    w = min(w, img_w - x)
    h = min(h, img_h - y)
    return {"x": x, "y": y, "w": w, "h": h}


def folio_pct_to_crop_pct(
    box_pct: dict[str, float],
    crop_rect: tuple[int, int, int, int],
    img_w: int,
    img_h: int,
) -> dict[str, float]:
    cx0, cy0, cx1, cy1 = crop_rect
    crop_w = max(1, cx1 - cx0)
    crop_h = max(1, cy1 - cy0)
    fx = (box_pct["x"] / 100.0) * img_w
    fy = (box_pct["y"] / 100.0) * img_h
    fw = (box_pct["w"] / 100.0) * img_w
    fh = (box_pct["h"] / 100.0) * img_h
    return {
        "x": ((fx - cx0) / crop_w) * 100.0,
        "y": ((fy - cy0) / crop_h) * 100.0,
        "w": (fw / crop_w) * 100.0,
        "h": (fh / crop_h) * 100.0,
    }


def crop_pct_to_folio_pct(
    box_crop_pct: dict[str, float],
    crop_rect: tuple[int, int, int, int],
    img_w: int,
    img_h: int,
) -> dict[str, float]:
    cx0, cy0, cx1, cy1 = crop_rect
    crop_w = max(1, cx1 - cx0)
    crop_h = max(1, cy1 - cy0)
    fx = cx0 + (box_crop_pct["x"] / 100.0) * crop_w
    fy = cy0 + (box_crop_pct["y"] / 100.0) * crop_h
    fw = (box_crop_pct["w"] / 100.0) * crop_w
    fh = (box_crop_pct["h"] / 100.0) * crop_h
    x_pct = max(0.0, min(100.0, (fx / img_w) * 100.0))
    y_pct = max(0.0, min(100.0, (fy / img_h) * 100.0))
    w_pct = max(0.05, min(100.0 - x_pct, (fw / img_w) * 100.0))
    h_pct = max(0.05, min(100.0 - y_pct, (fh / img_h) * 100.0))
    return {
        "x": round(x_pct, 2),
        "y": round(y_pct, 2),
        "w": round(w_pct, 2),
        "h": round(h_pct, 2),
    }


def crop_pct_to_folio_pct_exact(
    box_crop_pct: dict[str, float],
    crop_rect: tuple[int, int, int, int],
    img_w: int,
    img_h: int,
) -> dict[str, float]:
    """Unrounded float64 inverse transform for high-precision coordinate round-trip verification."""
    cx0, cy0, cx1, cy1 = crop_rect
    crop_w = max(1, cx1 - cx0)
    crop_h = max(1, cy1 - cy0)
    fx = cx0 + (box_crop_pct["x"] / 100.0) * crop_w
    fy = cy0 + (box_crop_pct["y"] / 100.0) * crop_h
    fw = (box_crop_pct["w"] / 100.0) * crop_w
    fh = (box_crop_pct["h"] / 100.0) * crop_h
    return {
        "x": (fx / img_w) * 100.0,
        "y": (fy / img_h) * 100.0,
        "w": (fw / img_w) * 100.0,
        "h": (fh / img_h) * 100.0,
    }


def verify_coordinate_roundtrip(
    boxes_pct: list[dict[str, float]],
    crop_rect: tuple[int, int, int, int],
    img_w: int,
    img_h: int,
    max_error_pct: float = 0.05,
) -> dict[str, Any]:
    max_err = 0.0
    max_rounded_err = 0.0
    for box in boxes_pct:
        c = folio_pct_to_crop_pct(box, crop_rect, img_w, img_h)
        rt_exact = crop_pct_to_folio_pct_exact(c, crop_rect, img_w, img_h)
        rt_round = crop_pct_to_folio_pct(c, crop_rect, img_w, img_h)
        for k in ("x", "y", "w", "h"):
            max_err = max(max_err, abs(rt_exact[k] - box[k]))
            max_rounded_err = max(max_rounded_err, abs(rt_round[k] - box[k]))
    if max_err > max_error_pct or max_rounded_err > max_error_pct:
        raise AssertionError(
            f"Coordinate round-trip error exceeded {max_error_pct}%: exact={max_err:.6f}%, rounded={max_rounded_err:.6f}%"
        )
    return {
        "passed": True,
        "checkedBoxes": len(boxes_pct),
        "maxExactErrorPct": round(max_err, 8),
        "maxRoundedErrorPct": round(max_rounded_err, 4),
    }


def compute_verse_bounds(words: list[dict[str, Any]], img_w: int, img_h: int) -> tuple[dict[str, int], dict[str, float]]:
    if not words:
        return {"x": 0, "y": 0, "w": 0, "h": 0}, {"x": 0.0, "y": 0.0, "w": 0.0, "h": 0.0}
    min_x = min(w["px"]["x"] for w in words)
    min_y = min(w["px"]["y"] for w in words)
    max_x = max(w["px"]["x"] + w["px"]["w"] for w in words)
    max_y = max(w["px"]["y"] + w["px"]["h"] for w in words)
    v_px = {"x": min_x, "y": min_y, "w": max(1, max_x - min_x), "h": max(1, max_y - min_y)}
    v_pct = {
        "x": round((v_px["x"] / img_w) * 100.0, 2),
        "y": round((v_px["y"] / img_h) * 100.0, 2),
        "w": round((v_px["w"] / img_w) * 100.0, 2),
        "h": round((v_px["h"] / img_h) * 100.0, 2),
    }
    return v_px, v_pct


def scan_pixel_map_index(pixel_map_dir: Path) -> tuple[dict[str, dict[str, Any]], dict[tuple[str, str], list[dict[str, Any]]]]:
    """
    Scan all book/chapter.json files once into memory and build:
      - files_cache[rel_path] = parsed JSON
      - folio_index[(manuscriptId, imagePath)] = list of entry refs
    """
    files_cache: dict[str, dict[str, Any]] = {}
    folio_index: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)

    for json_path in sorted(pixel_map_dir.glob("*/*.json")):
        rel = json_path.relative_to(pixel_map_dir).as_posix()
        with json_path.open("r", encoding="utf-8") as fp:
            data = json.load(fp)
        files_cache[rel] = data
        book_id = str(data.get("bookId") or json_path.parent.name).lower()
        chapter = int(data.get("chapter") or json_path.stem)
        verses = data.get("verses") or {}
        for v_str, ms_list in verses.items():
            if not isinstance(ms_list, list):
                continue
            for ms_idx, ms in enumerate(ms_list):
                ms_id = str(ms.get("manuscriptId") or "")
                img_path = str(ms.get("imagePath") or "")
                if ms_id and img_path:
                    folio_index[(ms_id, img_path)].append(
                        {
                            "relPath": rel,
                            "absPath": json_path,
                            "bookId": book_id,
                            "chapter": chapter,
                            "verse": int(v_str),
                            "verseKey": v_str,
                            "msIdx": ms_idx,
                            "ms": ms,
                        }
                    )
    return files_cache, folio_index


def resolve_flag_folio(flag: dict[str, Any], files_cache: dict[str, dict[str, Any]]) -> str:
    if flag.get("folioImage"):
        return flag["folioImage"]
    rel = f"{flag['book']}/{flag['chapter']}.json"
    chap = files_cache.get(rel)
    if not chap:
        raise FileNotFoundError(f"Pixel map chapter file not found for {rel}")
    ms_list = (chap.get("verses") or {}).get(str(flag["verse"]), [])
    for ms in ms_list:
        if ms.get("manuscriptId") == flag["manuscriptId"] and ms.get("imagePath"):
            return str(ms["imagePath"])
    raise ValueError(
        f"No folioImage found for {flag['manuscriptId']} at {flag['book']} {flag['chapter']}:{flag['verse']}"
    )


def build_affected_region(
    group_key: tuple[str, str],
    flags: list[dict[str, Any]],
    entries: list[dict[str, Any]],
    images_dir: Path,
) -> dict[str, Any]:
    ms_id, folio_image = group_key
    img_abs = images_dir / folio_image.lstrip("/")
    if not img_abs.is_file():
        raise FileNotFoundError(f"Manuscript image not found: {img_abs}")

    with Image.open(img_abs) as im:
        img_w, img_h = im.size

    # Identify union of oldBoxPct & proposedBoxPct across all flags in this folio group
    all_flag_boxes: list[dict[str, float]] = []
    flagged_cols: set[int] = set()
    flagged_lines: set[int] = set()
    flagged_word_keys: set[tuple[str, int, int, int]] = set()
    flagged_word_to_flag: dict[tuple[str, int, int, int], dict[str, Any]] = {}
    language = "Hebrew"

    entry_by_ref = {(e["bookId"], e["chapter"], e["verse"]): e for e in entries}
    for fl in flags:
        all_flag_boxes.append(fl["oldBoxPct"])
        all_flag_boxes.append(fl["proposedBoxPct"])
        fkey = (fl["book"], fl["chapter"], fl["verse"], fl["wordIndex"])
        flagged_word_keys.add(fkey)
        flagged_word_to_flag[fkey] = fl
        ent = entry_by_ref.get((fl["book"], fl["chapter"], fl["verse"]))
        if ent:
            ms = ent["ms"]
            if ms.get("language"):
                language = str(ms["language"])
            if ms.get("column") is not None:
                flagged_cols.add(int(ms["column"]))
            for w in ms.get("words") or []:
                if int(w.get("idx", -1)) == fl["wordIndex"] and w.get("line") is not None:
                    flagged_lines.add(int(w["line"]))

    ux0 = min(b["x"] for b in all_flag_boxes)
    uy0 = min(b["y"] for b in all_flag_boxes)
    ux1 = max(b["x"] + b["w"] for b in all_flag_boxes)
    uy1 = max(b["y"] + b["h"] for b in all_flag_boxes)

    # Compute column X span and median line height across entries on this folio
    all_heights: list[float] = []
    col_x0s: list[float] = []
    col_x1s: list[float] = []
    for ent in entries:
        ms = ent["ms"]
        if ms.get("language") and not language:
            language = str(ms["language"])
        ms_col = ms.get("column")
        in_col = (not flagged_cols) or (ms_col is None) or (int(ms_col) in flagged_cols)
        for w in ms.get("words") or []:
            pct = w.get("pct") or {}
            if pct.get("h"):
                all_heights.append(float(pct["h"]))
            if in_col and pct:
                col_x0s.append(float(pct["x"]))
                col_x1s.append(float(pct["x"]) + float(pct["w"]))

    median_h = statistics.median(all_heights) if all_heights else 2.5
    y_pad_pct = max(2.2 * median_h, 6.0)
    band_y0 = max(0.0, uy0 - y_pad_pct)
    band_y1 = min(100.0, uy1 + y_pad_pct)

    if col_x0s and col_x1s:
        span_x0 = max(0.0, min(min(col_x0s), ux0) - 2.0)
        span_x1 = min(100.0, max(max(col_x1s), ux1) + 2.0)
    else:
        span_x0 = max(0.0, ux0 - 30.0)
        span_x1 = min(100.0, ux1 + 30.0)

    affected_words: list[dict[str, Any]] = []
    for ent in entries:
        ms = ent["ms"]
        ms_col = ms.get("column")
        if flagged_cols and ms_col is not None and int(ms_col) not in flagged_cols:
            continue
        for w_pos, w in enumerate(ms.get("words") or []):
            pct = w.get("pct")
            if not pct:
                continue
            wx0 = float(pct["x"])
            wy0 = float(pct["y"])
            wx1 = wx0 + float(pct["w"])
            wy1 = wy0 + float(pct["h"])
            w_line = int(w["line"]) if w.get("line") is not None else None
            fkey = (ent["bookId"], ent["chapter"], ent["verse"], int(w.get("idx", w_pos)))

            horiz_ok = (wx1 >= span_x0) and (wx0 <= span_x1)
            vert_ok = (wy1 >= band_y0) and (wy0 <= band_y1)
            line_ok = (
                w_line is not None
                and bool(flagged_lines)
                and any(abs(w_line - fl_line) <= 2 for fl_line in flagged_lines)
            )
            is_flagged = fkey in flagged_word_keys
            if is_flagged or (horiz_ok and (vert_ok or line_ok)):
                affected_words.append(
                    {
                        "relPath": ent["relPath"],
                        "bookId": ent["bookId"],
                        "chapter": ent["chapter"],
                        "verse": ent["verse"],
                        "verseKey": ent["verseKey"],
                        "msIdx": ent["msIdx"],
                        "wordPos": w_pos,
                        "wordIdx": int(w.get("idx", w_pos)),
                        "orig": str(w.get("orig") or ""),
                        "ancient": str(w.get("ancient") or ""),
                        "gloss": str(w.get("gloss") or ""),
                        "line": w_line,
                        "pct": {k: float(pct[k]) for k in ("x", "y", "w", "h")},
                        "px": {k: int(w["px"][k]) for k in ("x", "y", "w", "h")} if w.get("px") else folio_pct_to_px(pct, img_w, img_h),
                        "isFlagged": is_flagged,
                        "flag": flagged_word_to_flag.get(fkey),
                    }
                )

    affected_words.sort(
        key=lambda item: (
            item["line"] if item["line"] is not None else 9999,
            item["chapter"],
            item["verse"],
            item["wordIdx"],
        )
    )
    for r_idx, aw in enumerate(affected_words):
        aw["regionIndex"] = r_idx

    if not affected_words:
        raise ValueError(f"No affected words found in pixel-map for {ms_id} ({folio_image})")

    # Compute crop rectangle in pixels (padded generously around all affected words + flag boxes)
    px_boxes = [folio_pct_to_px(aw["pct"], img_w, img_h) for aw in affected_words]
    for b in all_flag_boxes:
        px_boxes.append(folio_pct_to_px(b, img_w, img_h))

    pad_x = max(36, int(round(0.045 * img_w)))
    pad_y = max(36, int(round(0.030 * img_h)))
    cx0 = max(0, min(b["x"] for b in px_boxes) - pad_x)
    cy0 = max(0, min(b["y"] for b in px_boxes) - pad_y)
    cx1 = min(img_w, max(b["x"] + b["w"] for b in px_boxes) + pad_x)
    cy1 = min(img_h, max(b["y"] + b["h"] for b in px_boxes) + pad_y)
    crop_rect = (cx0, cy0, cx1, cy1)

    # Pre-attach crop-relative coordinates to every affected word
    for aw in affected_words:
        aw["cropPct"] = folio_pct_to_crop_pct(aw["pct"], crop_rect, img_w, img_h)

    return {
        "manuscriptId": ms_id,
        "folioImage": folio_image,
        "imageAbsPath": img_abs,
        "imageWidth": img_w,
        "imageHeight": img_h,
        "language": language,
        "isRtl": is_rtl_language(language),
        "cropRect": crop_rect,
        "cropWidth": cx1 - cx0,
        "cropHeight": cy1 - cy0,
        "flags": flags,
        "affectedWords": affected_words,
        "bandPct": {"x0": round(span_x0, 2), "y0": round(band_y0, 2), "x1": round(span_x1, 2), "y1": round(band_y1, 2)},
    }


def _draw_dashed_rect(draw: ImageDraw.ImageDraw, xy: tuple[int, int, int, int], color: tuple[int, int, int, int], width: int = 2, dash: int = 6) -> None:
    x0, y0, x1, y1 = xy
    for x in range(x0, x1, dash * 2):
        draw.line([(x, y0), (min(x + dash, x1), y0)], fill=color, width=width)
        draw.line([(x, y1), (min(x + dash, x1), y1)], fill=color, width=width)
    for y in range(y0, y1, dash * 2):
        draw.line([(x0, y), (x0, min(y + dash, y1))], fill=color, width=width)
        draw.line([(x1, y), (x1, min(y + dash, y1))], fill=color, width=width)


def _draw_badge(draw: ImageDraw.ImageDraw, x: int, y: int, text: str, bg: tuple[int, int, int, int], fg: tuple[int, int, int, int], font: ImageFont.ImageFont) -> None:
    bbox = draw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    bx0 = max(0, x)
    by0 = max(0, y - th - 6)
    draw.rectangle([bx0, by0, bx0 + tw + 6, by0 + th + 4], fill=bg)
    draw.text((bx0 + 3, by0 + 1), text, fill=fg, font=font)


def render_annotated_crop(region: dict[str, Any], out_path: Path) -> bytes:
    """
    Crop exact (crop_w, crop_h) region (NO extra header pixels so 0..100% aligns 1:1 with Gemini),
    draw Amber neighbor boxes (#0..#N), Red dashed OLD boxes, and crisp Green USER ANCHOR boxes.
    """
    cx0, cy0, cx1, cy1 = region["cropRect"]
    img_w, img_h = region["imageWidth"], region["imageHeight"]
    font = ImageFont.load_default()

    with Image.open(region["imageAbsPath"]) as src:
        crop = src.convert("RGBA").crop((cx0, cy0, cx1, cy1))

    overlay = Image.new("RGBA", crop.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    for aw in region["affectedWords"]:
        px = folio_pct_to_px(aw["pct"], img_w, img_h)
        rx0 = px["x"] - cx0
        ry0 = px["y"] - cy0
        rx1 = rx0 + px["w"]
        ry1 = ry0 + px["h"]
        r_idx = aw["regionIndex"]
        if aw["isFlagged"]:
            _draw_dashed_rect(draw, (rx0, ry0, rx1, ry1), (239, 68, 68, 240), width=2)
            _draw_badge(draw, rx0, ry1 + 14, f"OLD #{r_idx}", (185, 28, 28, 220), (255, 255, 255, 255), font)
        else:
            draw.rectangle([rx0, ry0, rx1, ry1], outline=(245, 158, 11, 235), width=2)
            _draw_badge(draw, rx0, ry0, f"#{r_idx}", (217, 119, 6, 220), (255, 255, 255, 255), font)

    for fl in region["flags"]:
        p_px = folio_pct_to_px(fl["proposedBoxPct"], img_w, img_h)
        px0 = p_px["x"] - cx0
        py0 = p_px["y"] - cy0
        px1 = px0 + p_px["w"]
        py1 = py0 + p_px["h"]
        matching = [aw for aw in region["affectedWords"] if aw.get("flag") and aw["flag"]["id"] == fl["id"]]
        tag = f"USER ANCHOR #{matching[0]['regionIndex']}" if matching else "USER ANCHOR"
        draw.rectangle([px0, py0, px1, py1], fill=(34, 197, 94, 38), outline=(34, 197, 94, 255), width=3)
        _draw_badge(draw, px0, py0, tag, (21, 128, 61, 240), (255, 255, 255, 255), font)

    combined = Image.alpha_composite(crop, overlay).convert("RGB")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    combined.save(out_path, format="PNG")
    buf = io.BytesIO()
    combined.save(buf, format="PNG")
    return buf.getvalue()


def render_verification_comparison(
    region: dict[str, Any],
    annotated_path: Path,
    results_by_idx: dict[int, dict[str, Any]],
    out_path: Path,
) -> None:
    """Create a side-by-side Before (annotated) vs After (verified boxes) PNG for human audit."""
    cx0, cy0, cx1, cy1 = region["cropRect"]
    img_w, img_h = region["imageWidth"], region["imageHeight"]
    font = ImageFont.load_default()

    with Image.open(annotated_path) as before_im:
        before_rgb = before_im.convert("RGB")

    with Image.open(region["imageAbsPath"]) as src:
        after_base = src.convert("RGBA").crop((cx0, cy0, cx1, cy1))

    overlay = Image.new("RGBA", after_base.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    for aw in region["affectedWords"]:
        r_idx = aw["regionIndex"]
        res = results_by_idx.get(r_idx)
        box_pct = res["newBoxPct"] if (res and res.get("accepted")) else aw["pct"]
        px = folio_pct_to_px(box_pct, img_w, img_h)
        rx0 = px["x"] - cx0
        ry0 = px["y"] - cy0
        rx1 = rx0 + px["w"]
        ry1 = ry0 + px["h"]
        is_changed = bool(res and res.get("accepted") and res.get("changed"))
        outline = (16, 185, 129, 255) if is_changed else (56, 189, 248, 220)
        bg = (5, 150, 105, 230) if is_changed else (2, 132, 199, 200)
        draw.rectangle([rx0, ry0, rx1, ry1], outline=outline, width=3 if is_changed else 2)
        _draw_badge(draw, rx0, ry0, f"#{r_idx}", bg, (255, 255, 255, 255), font)

    after_rgb = Image.alpha_composite(after_base, overlay).convert("RGB")

    header_h = 34
    gap = 12
    canvas = Image.new("RGB", (before_rgb.width * 2 + gap, before_rgb.height + header_h), (17, 22, 32))
    c_draw = ImageDraw.Draw(canvas)
    c_draw.text(
        (10, 10),
        f"BEFORE: {region['manuscriptId']} ({region['folioImage']}) | Amber=Existing Red=Old Green=User Anchor",
        fill=(242, 166, 90),
        font=font,
    )
    c_draw.text(
        (before_rgb.width + gap + 10, 10),
        f"AFTER: Emerald=Updated Cyan=Verified ({len(region['affectedWords'])} words)",
        fill=(79, 209, 165),
        font=font,
    )
    canvas.paste(before_rgb, (0, header_h))
    canvas.paste(after_rgb, (before_rgb.width + gap, header_h))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, format="PNG")


def build_gemini_prompt(region: dict[str, Any]) -> str:
    direction = "RIGHT-TO-LEFT (RTL)" if region["isRtl"] else "LEFT-TO-RIGHT (LTR)"
    flag_lines = []
    for fl in region["flags"]:
        crop_old = folio_pct_to_crop_pct(fl["oldBoxPct"], region["cropRect"], region["imageWidth"], region["imageHeight"])
        crop_prop = folio_pct_to_crop_pct(fl["proposedBoxPct"], region["cropRect"], region["imageWidth"], region["imageHeight"])
        flag_lines.append(
            f"- Flag {fl['id']} at {fl['book']} {fl['chapter']}:{fl['verse']} wordIndex={fl['wordIndex']} "
            f"('{fl['wordText']}'): user dragged from OLD { {k: round(v,2) for k,v in crop_old.items()} } "
            f"to USER ANCHOR (green box) { {k: round(v,2) for k,v in crop_prop.items()} }. Note: {fl['note'] or 'none'}"
        )

    words_lines = []
    for aw in region["affectedWords"]:
        cp = {k: round(v, 2) for k, v in aw["cropPct"].items()}
        words_lines.append(
            f"  #{aw['regionIndex']}: {aw['bookId']} {aw['chapter']}:{aw['verse']} idx={aw['wordIdx']} "
            f"line={aw['line']} orig='{aw['orig']}' ancient='{aw['ancient']}' "
            f"currentCropPct={cp}{' [FLAGGED]' if aw['isFlagged'] else ''}"
        )

    return (
        f"You are a manuscript paleography & bounding-box calibration specialist for SOURCES Bible.\n"
        f"Manuscript: {region['manuscriptId']} | Language: {region['language']} | Reading order: {direction}\n"
        f"Crop dimensions: {region['cropWidth']}x{region['cropHeight']} px.\n\n"
        f"The attached PNG shows the cropped manuscript region:\n"
        f"- Green box ('USER ANCHOR #k'): where the human user dragged the mis-aligned word box.\n"
        f"- Dashed red box ('OLD #k'): the previous buggy box.\n"
        f"- Amber boxes ('#0', '#1', ...): all neighboring words in the affected vertical/column band.\n\n"
        f"User Flag Details:\n" + "\n".join(flag_lines) + "\n\n"
        f"Words to verify/adjust in this crop (coordinates MUST be crop-relative percentages 0.0..100.0 of this cropped image):\n"
        + "\n".join(words_lines)
        + "\n\nInstructions:\n"
        f"1. Trust the green USER ANCHOR as strong ground truth for the flagged word, tightening it cleanly around the ink strokes.\n"
        f"2. Check every neighboring word #k on the same line and +/-2 lines above/below: if a systematic shift or cascade overlap exists, adjust their crop-relative (xPct, yPct, wPct, hPct) coordinates to fit the actual ink glyphs accurately.\n"
        f"3. Preserve exact {direction} reading order across each line and keep unaffected boxes close to currentCropPct with changed=false.\n"
        f"4. Return STRICT JSON matching the schema with an entry for every regionIndex 0..{len(region['affectedWords']) - 1}."
    )


def build_generate_content_request(region: dict[str, Any], annotated_png_bytes: bytes) -> dict[str, Any]:
    b64_png = base64.b64encode(annotated_png_bytes).decode("ascii")
    return {
        "contents": [
            {
                "role": "user",
                "parts": [
                    {"text": build_gemini_prompt(region)},
                    {"inlineData": {"mimeType": "image/png", "data": b64_png}},
                ],
            }
        ],
        "generationConfig": {
            "temperature": 0.1,
            "responseMimeType": "application/json",
            "responseSchema": RESPONSE_SCHEMA,
        },
    }


def _http_json(
    url: str,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: int = 60,
) -> tuple[int, dict[str, str], dict[str, Any]]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req_headers = {"Content-Type": "application/json", **(headers or {})}
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, dict(resp.headers.items()), json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        raw_err = err.read().decode("utf-8", errors="replace")
        try:
            parsed_err = json.loads(raw_err)
        except Exception:
            parsed_err = {"raw": raw_err[:400]}
        return err.code, dict(err.headers.items()) if err.headers else {}, parsed_err


def call_gemini_paced(
    regions_and_payloads: list[tuple[dict[str, Any], dict[str, Any]]],
    model: str,
    api_key: str,
    rpm: float,
    max_requests: int,
) -> dict[int, dict[str, Any]]:
    """
    Execute generateContent sequentially with RPM spacing + exponential backoff on 429/5xx
    and strict --max-requests-per-run quota cap.
    """
    min_interval = 60.0 / max(0.25, rpm)
    endpoint = f"{GEMINI_API_BASE}/v1beta/models/{urllib.parse.quote(model, safe='')}:generateContent"
    headers = {"x-goog-api-key": api_key}
    responses: dict[int, dict[str, Any]] = {}
    last_call_at = 0.0

    for idx, (region, req_body) in enumerate(regions_and_payloads):
        if idx >= max_requests:
            print(f"[paced] Reached --max-requests-per-run={max_requests}; deferring remaining {len(regions_and_payloads) - idx} regions.")
            break

        wait_s = min_interval - (time.monotonic() - last_call_at)
        if last_call_at > 0 and wait_s > 0:
            time.sleep(wait_s)

        attempt = 0
        while True:
            attempt += 1
            last_call_at = time.monotonic()
            status, resp_headers, body = _http_json(endpoint, method="POST", payload=req_body, headers=headers, timeout=60)
            if status == 200:
                text = body.get("candidates", [{}])[0].get("content", {}).get("parts", [{}])[0].get("text", "")
                if not text:
                    raise RuntimeError(f"Empty Gemini response for region #{idx} ({region['folioImage']})")
                responses[idx] = json.loads(text)
                break
            if status in (429, 500, 502, 503, 504) and attempt <= 5:
                retry_after = resp_headers.get("Retry-After") or resp_headers.get("retry-after")
                backoff = float(retry_after) if retry_after and retry_after.replace(".", "", 1).isdigit() else min(90.0, (2 ** attempt) * 3.0 + random.uniform(0.5, 2.0))
                print(f"[paced] HTTP {status} on region #{idx}; backing off {backoff:.1f}s (attempt {attempt}/5)")
                time.sleep(backoff)
                continue
            raise RuntimeError(f"Gemini generateContent failed HTTP {status}: {json.dumps(body)[:300]}")
    return responses


def submit_gemini_batch(
    regions_and_payloads: list[tuple[dict[str, Any], dict[str, Any]]],
    model: str,
    api_key: str,
    display_name: str,
) -> tuple[str, dict[str, Any]]:
    endpoint = f"{GEMINI_API_BASE}/v1beta/models/{urllib.parse.quote(model, safe='')}:batchGenerateContent"
    headers = {"x-goog-api-key": api_key}
    inlined = []
    for idx, (region, req_body) in enumerate(regions_and_payloads):
        inlined.append(
            {
                "request": req_body,
                "metadata": {
                    "key": f"region_{idx}",
                    "manuscriptId": region["manuscriptId"],
                    "folioImage": region["folioImage"],
                },
            }
        )
    batch_payload = {
        "batch": {
            "display_name": display_name,
            "input_config": {
                "requests": {
                    "requests": inlined,
                }
            },
        }
    }
    status, _, body = _http_json(endpoint, method="POST", payload=batch_payload, headers=headers, timeout=90)
    if status != 200:
        err = RuntimeError(f"Gemini batchGenerateContent failed HTTP {status}: {json.dumps(body)[:350]}")
        setattr(err, "http_status", status)
        raise err
    batch_name = body.get("name") or (body.get("metadata") or {}).get("name") or ""
    if not batch_name:
        raise RuntimeError(f"Unexpected batchGenerateContent response (missing name): {json.dumps(body)[:300]}")
    return batch_name, body


def poll_gemini_batch(
    batch_name: str,
    api_key: str,
    poll_interval: float = 10.0,
    max_wait_s: float = 600.0,
) -> dict[int, dict[str, Any]]:
    endpoint = f"{GEMINI_API_BASE}/v1beta/{batch_name.lstrip('/')}"
    headers = {"x-goog-api-key": api_key}
    deadline = time.monotonic() + max_wait_s

    while True:
        status, _, body = _http_json(endpoint, method="GET", headers=headers, timeout=60)
        if status != 200:
            raise RuntimeError(f"Batch poll failed HTTP {status}: {json.dumps(body)[:300]}")
        meta = body.get("metadata") or body
        state = meta.get("state") or ("JOB_STATE_SUCCEEDED" if body.get("done") else "JOB_STATE_RUNNING")
        if state in ("JOB_STATE_FAILED", "JOB_STATE_CANCELLED", "JOB_STATE_EXPIRED"):
            raise RuntimeError(f"Batch job {batch_name} ended in state {state}: {json.dumps(body)[:400]}")
        if state == "JOB_STATE_SUCCEEDED" or body.get("done") is True:
            resp_obj = body.get("response") or meta.get("output") or {}
            inlined = (
                (resp_obj.get("inlinedResponses") or {}).get("inlinedResponses")
                or resp_obj.get("inlinedResponses")
                or []
            )
            parsed: dict[int, dict[str, Any]] = {}
            for pos, item in enumerate(inlined):
                key = str((item.get("metadata") or {}).get("key") or f"region_{pos}")
                m = re.search(r"(\d+)$", key)
                r_idx = int(m.group(1)) if m else pos
                gen_resp = item.get("response") or {}
                text = gen_resp.get("candidates", [{}])[0].get("content", {}).get("parts", [{}])[0].get("text", "")
                if text:
                    parsed[r_idx] = json.loads(text)
            return parsed
        if time.monotonic() >= deadline:
            raise TimeoutError(f"Timed out polling batch {batch_name}; resume later with --resume-batch {batch_name}")
        time.sleep(poll_interval)


def validate_and_convert_region_predictions(
    region: dict[str, Any],
    gemini_json: dict[str, Any] | None,
    dry_run: bool = False,
) -> dict[int, dict[str, Any]]:
    """
    Convert Gemini crop-relative 0..100% outputs back to full-folio 0..100% + px,
    and run bounds + RTL/LTR reading-order sanity validation.
    """
    img_w, img_h = region["imageWidth"], region["imageHeight"]
    crop_rect = region["cropRect"]
    words_by_idx = {aw["regionIndex"]: aw for aw in region["affectedWords"]}
    preds_by_idx: dict[int, dict[str, Any]] = {}

    if dry_run or gemini_json is None:
        # In dry-run: round-trip every word's box (and use proposedBoxPct for flagged word)
        for r_idx, aw in words_by_idx.items():
            src_pct = aw["flag"]["proposedBoxPct"] if (aw["isFlagged"] and aw.get("flag")) else aw["pct"]
            crop_pct = folio_pct_to_crop_pct(src_pct, crop_rect, img_w, img_h)
            folio_pct = crop_pct_to_folio_pct(crop_pct, crop_rect, img_w, img_h)
            folio_px = folio_pct_to_px(folio_pct, img_w, img_h)
            preds_by_idx[r_idx] = {
                "regionIndex": r_idx,
                "changed": bool(aw["isFlagged"]),
                "confidence": 1.0,
                "cropPct": {k: round(v, 3) for k, v in crop_pct.items()},
                "oldBoxPct": aw["pct"],
                "newBoxPct": folio_pct,
                "newBoxPx": folio_px,
                "accepted": True,
                "rejectReason": None,
            }
    else:
        raw_list = gemini_json.get("correctedWords") or []
        by_idx = {int(item["regionIndex"]): item for item in raw_list if "regionIndex" in item}
        for r_idx, aw in words_by_idx.items():
            pred = by_idx.get(r_idx)
            if not pred:
                preds_by_idx[r_idx] = {
                    "regionIndex": r_idx,
                    "changed": False,
                    "confidence": 0.0,
                    "oldBoxPct": aw["pct"],
                    "newBoxPct": aw["pct"],
                    "newBoxPx": aw["px"],
                    "accepted": False,
                    "rejectReason": "Missing from Gemini response",
                }
                continue
            crop_box = {
                "x": float(pred["xPct"]),
                "y": float(pred["yPct"]),
                "w": float(pred["wPct"]),
                "h": float(pred["hPct"]),
            }
            bounds_ok = (
                0.0 <= crop_box["x"] <= 100.0
                and 0.0 <= crop_box["y"] <= 100.0
                and 0.2 <= crop_box["w"] <= 85.0
                and 0.2 <= crop_box["h"] <= 40.0
                and (crop_box["x"] + crop_box["w"]) <= 100.5
                and (crop_box["y"] + crop_box["h"]) <= 100.5
            )
            folio_pct = crop_pct_to_folio_pct(crop_box, crop_rect, img_w, img_h)
            folio_px = folio_pct_to_px(folio_pct, img_w, img_h)
            vert_drift = abs((folio_pct["y"] + folio_pct["h"] / 2.0) - (aw["pct"]["y"] + aw["pct"]["h"] / 2.0))
            reject_reason = None
            if not bounds_ok:
                reject_reason = f"Crop bounds out of range: {crop_box}"
            elif vert_drift > 12.0 and not aw["isFlagged"]:
                reject_reason = f"Excessive vertical drift ({vert_drift:.2f}%)"

            preds_by_idx[r_idx] = {
                "regionIndex": r_idx,
                "changed": bool(pred.get("changed")),
                "confidence": float(pred.get("confidence", 0.0)),
                "cropPct": {k: round(v, 3) for k, v in crop_box.items()},
                "oldBoxPct": aw["pct"],
                "newBoxPct": folio_pct,
                "newBoxPx": folio_px,
                "accepted": reject_reason is None,
                "rejectReason": reject_reason,
            }

    # Reading-order sanity check per (verse, line)
    by_line: dict[tuple[int, int, int | None], list[dict[str, Any]]] = defaultdict(list)
    for aw in region["affectedWords"]:
        by_line[(aw["chapter"], aw["verse"], aw["line"])].append(aw)

    for line_key, line_words in by_line.items():
        line_words.sort(key=lambda w: w["wordIdx"])
        for i in range(len(line_words) - 1):
            a = line_words[i]
            b = line_words[i + 1]
            pa = preds_by_idx[a["regionIndex"]]
            pb = preds_by_idx[b["regionIndex"]]
            if not (pa["accepted"] and pb["accepted"]):
                continue
            ca_x = pa["newBoxPct"]["x"] + pa["newBoxPct"]["w"] / 2.0
            cb_x = pb["newBoxPct"]["x"] + pb["newBoxPct"]["w"] / 2.0
            tol = 2.0
            if region["isRtl"]:
                if ca_x < cb_x - tol:
                    # Only flag if the prediction actually changed & inverted RTL order
                    if pa["changed"] and not pb["changed"]:
                        pa["accepted"] = False
                        pa["rejectReason"] = f"RTL order inversion vs idx {b['wordIdx']}"
                    elif pb["changed"] and not pa["changed"]:
                        pb["accepted"] = False
                        pb["rejectReason"] = f"RTL order inversion vs idx {a['wordIdx']}"
            else:
                if ca_x > cb_x + tol:
                    if pa["changed"] and not pb["changed"]:
                        pa["accepted"] = False
                        pa["rejectReason"] = f"LTR order inversion vs idx {b['wordIdx']}"
                    elif pb["changed"] and not pa["changed"]:
                        pb["accepted"] = False
                        pb["rejectReason"] = f"LTR order inversion vs idx {a['wordIdx']}"

    return preds_by_idx


def apply_patches(
    region: dict[str, Any],
    preds_by_idx: dict[int, dict[str, Any]],
    files_cache: dict[str, dict[str, Any]],
    pixel_map_dir: Path,
) -> list[str]:
    touched_files: set[str] = set()
    img_w, img_h = region["imageWidth"], region["imageHeight"]

    for aw in region["affectedWords"]:
        pred = preds_by_idx.get(aw["regionIndex"])
        if not pred or not pred["accepted"] or not pred["changed"]:
            continue
        rel = aw["relPath"]
        chap_data = files_cache[rel]
        ms = chap_data["verses"][aw["verseKey"]][aw["msIdx"]]
        word = ms["words"][aw["wordPos"]]
        word["pct"] = pred["newBoxPct"]
        word["px"] = pred["newBoxPx"]
        word["method"] = "user-flagged-gemini-verified"
        ms["method"] = "user-flagged-gemini-verified"
        v_px, v_pct = compute_verse_bounds(ms["words"], img_w, img_h)
        ms["verseBoxPx"] = v_px
        ms["verseBoxPct"] = v_pct
        touched_files.add(rel)

    for rel in sorted(touched_files):
        target = pixel_map_dir / rel
        tmp = target.with_suffix(".json.tmp")
        with tmp.open("w", encoding="utf-8") as fp:
            json.dump(files_cache[rel], fp, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, target)
    return sorted(touched_files)


def fetch_pending_flags_from_ops(ops_url: str, ops_token: str | None) -> list[dict[str, Any]]:
    base = ops_url.rstrip("/")
    url = f"{base}/api/box-flags?status=pending&limit=250"
    headers = {}
    if ops_token:
        headers["Authorization"] = f"Bearer {ops_token}"
    status, _, body = _http_json(url, method="GET", headers=headers, timeout=30)
    if status != 200:
        raise RuntimeError(f"GET {url} failed HTTP {status}: {json.dumps(body)[:300]}")
    return body.get("items") or []


def patch_ops_flag_status(
    ops_url: str,
    ops_token: str | None,
    flag_id: str,
    status_val: str,
    affected_count: int | None = None,
    note: str | None = None,
) -> None:
    base = ops_url.rstrip("/")
    url = f"{base}/api/box-flags/{urllib.parse.quote(flag_id, safe='')}"
    headers = {}
    if ops_token:
        headers["Authorization"] = f"Bearer {ops_token}"
    payload: dict[str, Any] = {"status": status_val}
    if affected_count is not None:
        payload["affectedCount"] = int(affected_count)
    if note is not None:
        payload["note"] = note[:2000]
    code, _, body = _http_json(url, method="PATCH", payload=payload, headers=headers, timeout=30)
    if code != 200:
        raise RuntimeError(f"PATCH {url} failed HTTP {code}: {json.dumps(body)[:300]}")


def load_flags_from_file(flag_file: Path) -> list[dict[str, Any]]:
    with flag_file.open("r", encoding="utf-8") as fp:
        raw = json.load(fp)
    if isinstance(raw, list):
        return raw
    if isinstance(raw, dict):
        if isinstance(raw.get("items"), list):
            return raw["items"]
        if isinstance(raw.get("flags"), list):
            return raw["flags"]
        return [raw]
    raise ValueError(f"Unsupported flag JSON format in {flag_file}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="SOURCES Bible User-Flagged Pixel-Box Regional Re-Check")
    source_grp = parser.add_mutually_exclusive_group(required=False)
    source_grp.add_argument("--ops-url", help="Ops API base URL to pull pending box flags")
    source_grp.add_argument("--flag-file", type=Path, help="Local JSON file containing box flag(s)")
    parser.add_argument("--ops-token", default=os.environ.get("OPS_ADMIN_SECRET", ""), help="Bearer token for Ops API GET/PATCH")
    parser.add_argument("--pixel-map-dir", type=Path, default=detect_default_pixel_map_dir(), help="Path to public/pixel-map directory")
    parser.add_argument("--images-dir", type=Path, default=None, help="Path to public/ directory containing images/ (defaults to pixel-map parent)")
    parser.add_argument("--out-dir", type=Path, default=Path("recheck_output"), help="Output directory for report + debug_crops/")
    parser.add_argument("--model", default=DEFAULT_MODEL, help=f"Gemini model ID (default: {DEFAULT_MODEL})")
    parser.add_argument("--mode", choices=["auto", "batch", "paced"], default="auto", help="Execution mode: auto (batch for >=2 regions), batch, or paced")
    parser.add_argument("--rpm", type=float, default=5.0, help="Max requests/min in paced mode (default: 5.0)")
    parser.add_argument("--max-requests-per-run", type=int, default=15, help="Hard cap on Gemini API requests per run (default: 15)")
    parser.add_argument("--resume-batch", default="", help="Resume polling an existing Gemini batch job name (e.g. batches/...)")
    parser.add_argument("--no-wait", action="store_true", help="Submit batch job and exit without blocking for completion")
    parser.add_argument("--no-fallback-paced", action="store_true", help="Do not fall back to paced mode if Batch API rejects free-tier key")
    parser.add_argument("--dry-run", action="store_true", help="Skip Gemini API calls; verify region finding, Pillow crop, & coordinate round-trip locally")
    parser.add_argument("--apply", action="store_true", help="Patch pixel-map/ JSON files with verified boxes")
    parser.add_argument("--update-ops", action="store_true", help="Update flag status in Ops API via PATCH /api/box-flags/:id")
    args = parser.parse_args(argv)

    pixel_map_dir = args.pixel_map_dir.resolve()
    images_dir = (args.images_dir or pixel_map_dir.parent).resolve()
    out_dir = args.out_dir.resolve()
    debug_dir = out_dir / "debug_crops"
    out_dir.mkdir(parents=True, exist_ok=True)
    debug_dir.mkdir(parents=True, exist_ok=True)

    if not args.ops_url and not args.flag_file and not args.resume_batch:
        parser.error("Provide --ops-url, --flag-file, or --resume-batch")

    raw_flags: list[dict[str, Any]] = []
    if args.flag_file:
        raw_flags = load_flags_from_file(args.flag_file)
    elif args.ops_url:
        raw_flags = fetch_pending_flags_from_ops(args.ops_url, args.ops_token or None)

    flags = [normalize_flag(r, i) for i, r in enumerate(raw_flags)]
    if not flags and not args.resume_batch:
        print("No pending box flags found. Nothing to do.")
        return 0

    print(f"Scanning pixel-map index at {pixel_map_dir} ...")
    files_cache, folio_index = scan_pixel_map_index(pixel_map_dir)

    # Resolve folioImage and group by (manuscriptId, folioImage)
    grouped: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for fl in flags:
        fl["folioImage"] = resolve_flag_folio(fl, files_cache)
        grouped[(fl["manuscriptId"], fl["folioImage"])].append(fl)

    regions: list[dict[str, Any]] = []
    for g_idx, (g_key, g_flags) in enumerate(sorted(grouped.items())):
        entries = folio_index.get(g_key, [])
        if not entries:
            raise ValueError(f"No pixel-map entries reference {g_key}")
        region = build_affected_region(g_key, g_flags, entries, images_dir)
        region["regionId"] = f"region_{g_idx}_{g_key[0]}_{Path(g_key[1]).stem}"

        # Assert coordinate round-trip precision (< 0.05%) on every affected word + flag anchor
        rt_boxes = [aw["pct"] for aw in region["affectedWords"]] + [fl["proposedBoxPct"] for fl in g_flags]
        region["roundTripCheck"] = verify_coordinate_roundtrip(
            rt_boxes, region["cropRect"], region["imageWidth"], region["imageHeight"], max_error_pct=0.05
        )

        annotated_path = debug_dir / f"{region['regionId']}_annotated.png"
        region["annotatedPngPath"] = str(annotated_path)
        region["annotatedPngBytes"] = render_annotated_crop(region, annotated_path)
        regions.append(region)
        print(
            f"  [{region['regionId']}] {len(g_flags)} flag(s) -> {len(region['affectedWords'])} affected words | "
            f"crop={region['cropWidth']}x{region['cropHeight']}px | roundTripMaxErr={region['roundTripCheck']['maxRoundedErrorPct']}%"
        )

    gemini_results: dict[int, dict[str, Any]] = {}
    effective_mode = args.mode
    if effective_mode == "auto":
        effective_mode = "batch" if len(regions) >= 2 else "paced"

    if not args.dry_run:
        api_key = os.environ.get("GEMINI_API_KEY", "").strip()
        if not api_key:
            raise RuntimeError("GEMINI_API_KEY is required unless --dry-run is set")

        if args.resume_batch:
            print(f"Resuming Gemini Batch job {args.resume_batch} ...")
            gemini_results = poll_gemini_batch(args.resume_batch, api_key)
        else:
            payloads = [(reg, build_generate_content_request(reg, reg["annotatedPngBytes"])) for reg in regions]
            if effective_mode == "batch":
                try:
                    b_name, b_meta = submit_gemini_batch(
                        payloads,
                        model=args.model,
                        api_key=api_key,
                        display_name=f"sources-box-recheck-{dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')}",
                    )
                    batch_record = {
                        "batchName": b_name,
                        "model": args.model,
                        "regionCount": len(regions),
                        "submittedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
                        "metadata": b_meta,
                    }
                    (out_dir / "batch_job.json").write_text(json.dumps(batch_record, indent=2), encoding="utf-8")
                    print(f"Submitted Gemini Batch job: {b_name}")
                    if args.update_ops and args.ops_url:
                        for fl in flags:
                            patch_ops_flag_status(args.ops_url, args.ops_token or None, fl["id"], "batched", note=f"Batch {b_name}")
                    if args.no_wait:
                        print(f"Exiting (--no-wait). Resume with --resume-batch {b_name}")
                        return 0
                    gemini_results = poll_gemini_batch(b_name, api_key)
                except Exception as exc:
                    http_st = getattr(exc, "http_status", None)
                    if not args.no_fallback_paced and http_st in (400, 403, 429):
                        print(f"[batch] Batch API unavailable on this key (HTTP {http_st}); falling back to --mode paced.")
                        effective_mode = "paced"
                    else:
                        raise

            if effective_mode == "paced":
                gemini_results = call_gemini_paced(
                    payloads,
                    model=args.model,
                    api_key=api_key,
                    rpm=args.rpm,
                    max_requests=args.max_requests_per_run,
                )

    report_regions: list[dict[str, Any]] = []
    all_patched_files: list[str] = []

    for r_idx, region in enumerate(regions):
        preds_by_idx = validate_and_convert_region_predictions(
            region,
            None if args.dry_run else gemini_results.get(r_idx),
            dry_run=args.dry_run,
        )
        verify_path = debug_dir / f"{region['regionId']}_verify.png"
        render_verification_comparison(region, Path(region["annotatedPngPath"]), preds_by_idx, verify_path)

        patched_files: list[str] = []
        if args.apply and not args.dry_run:
            patched_files = apply_patches(region, preds_by_idx, files_cache, pixel_map_dir)
            all_patched_files.extend(patched_files)

        accepted_changes = sum(1 for p in preds_by_idx.values() if p["accepted"] and p["changed"])
        rejected_count = sum(1 for p in preds_by_idx.values() if not p["accepted"])

        if args.update_ops and args.ops_url and not args.dry_run:
            next_status = "applied" if (args.apply and patched_files) else ("verified" if rejected_count == 0 else "rejected")
            for fl in region["flags"]:
                patch_ops_flag_status(
                    args.ops_url,
                    args.ops_token or None,
                    fl["id"],
                    next_status,
                    affected_count=len(region["affectedWords"]),
                )

        word_diffs = []
        for aw in region["affectedWords"]:
            p = preds_by_idx[aw["regionIndex"]]
            word_diffs.append(
                {
                    "regionIndex": aw["regionIndex"],
                    "ref": f"{aw['bookId']} {aw['chapter']}:{aw['verse']}#{aw['wordIdx']}",
                    "orig": aw["orig"],
                    "line": aw["line"],
                    "isFlagged": aw["isFlagged"],
                    "changed": p["changed"],
                    "accepted": p["accepted"],
                    "rejectReason": p["rejectReason"],
                    "confidence": p["confidence"],
                    "oldBoxPct": p["oldBoxPct"],
                    "newBoxPct": p["newBoxPct"],
                }
            )

        report_regions.append(
            {
                "regionId": region["regionId"],
                "manuscriptId": region["manuscriptId"],
                "folioImage": region["folioImage"],
                "language": region["language"],
                "isRtl": region["isRtl"],
                "imageSize": [region["imageWidth"], region["imageHeight"]],
                "cropRectPx": list(region["cropRect"]),
                "bandPct": region["bandPct"],
                "flagIds": [fl["id"] for fl in region["flags"]],
                "affectedWordCount": len(region["affectedWords"]),
                "acceptedChanges": accepted_changes,
                "rejectedCount": rejected_count,
                "roundTripCheck": region["roundTripCheck"],
                "annotatedCropPng": region["annotatedPngPath"],
                "verificationPng": str(verify_path),
                "patchedFiles": patched_files,
                "words": word_diffs,
            }
        )

    report = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "dryRun": bool(args.dry_run),
        "applied": bool(args.apply and not args.dry_run),
        "model": args.model,
        "mode": effective_mode,
        "totalFlags": len(flags),
        "totalRegions": len(regions),
        "totalPatchedFiles": sorted(set(all_patched_files)),
        "regions": report_regions,
    }
    report_path = out_dir / "recheck_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote report to {report_path} ({len(regions)} region(s), dryRun={args.dry_run})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
