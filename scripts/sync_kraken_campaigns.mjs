#!/usr/bin/env node
/**
 * Kraken 7.3 Neural CTC + scripture-pixels v1.1.0 Sync & 4-Campaign Seeder.
 *
 * - Preserves ALL existing human validations (`validated_by IN ('super_user', 'community_consensus')`),
 *   ALL `proposed` rows, and ALL `word_validation_votes` & `contributors` rows untouched.
 * - Syncs `ai_box_pct_json`, `precision_source`, `neural_confidence`, `moe_tier`,
 *   `exception_reason`, `aligner_method`, and `spix_word_id` on every existing
 *   `word_validations` row present in `SOURCES-Bible-Mobile/public/pixel-map/`.
 * - Seeds 4 scripture-pixels-aligned Campaigns:
 *     1. `advent-nativity` (Featured Seasonal · Advent · Dec 2026)
 *     2. `finish-jonah` (Complete OT Book · 48 vv. · 12 real exceptions)
 *     3. `finish-1john` (Complete NT Book · 105 vv. · Codex Vaticanus)
 *     4. `dss-isaiah` (Dead Sea Scrolls · 1QIsaᵃ · 41 vv.)
 *
 * Usage:
 *   node scripts/sync_kraken_campaigns.mjs           # dry run: verify assets & print breakdown
 *   node scripts/sync_kraken_campaigns.mjs --local   # migrate/sync/seed local D1
 *   node scripts/sync_kraken_campaigns.mjs --remote  # sync/seed remote D1 (`sources-bible-ops-db`)
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BIBLE_BOOKS } from '../catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DB_NAME = 'sources-bible-ops-db';

const MOBILE_PUBLIC = '/home/antigravity/SOURCES-Bible-Mobile/public';
const PIXEL_MAP_DIR = path.join(MOBILE_PUBLIC, 'pixel-map');
const BSB_DIR = path.join(MOBILE_PUBLIC, 'bible-text', 'bsb');
const WEB_DIR = path.join(MOBILE_PUBLIC, 'bible-text', 'web');

const SPIX_ROOT = '/home/antigravity/scripture-pixels/data';
const SPIX_BOOKS_INDEX_PATH = path.join(SPIX_ROOT, 'books', 'index.json');
const PILOT_JONAH_PATH = path.join(SPIX_ROOT, 'pilot_jonah', 'leningrad_jonah_complete.spix.json');
const PILOT_1JOHN_PATH = path.join(SPIX_ROOT, 'pilot_1john', 'vaticanus_1jn_complete.spix.json');

const BOOK_NAME_BY_ID = new Map(BIBLE_BOOKS.map((b) => [b.id, b.name]));

function rangeVerses(bookId, chapter, startVerse, endVerse) {
  const out = [];
  for (let verse = startVerse; verse <= endVerse; verse += 1) {
    out.push({ bookId, chapter, verse });
  }
  return out;
}

const CAMPAIGN_SPECS = [
  {
    slug: 'advent-nativity',
    manuscripts: new Set(['1qisa-a', 'leningrad-codex', 'codex-vaticanus', 'codex-sinaiticus']),
    verses: [
      { bookId: 'isaiah', chapter: 9, verse: 6 },
      { bookId: 'isaiah', chapter: 40, verse: 3 },
      { bookId: 'isaiah', chapter: 53, verse: 5 },
      { bookId: 'matthew', chapter: 1, verse: 23 },
      { bookId: 'matthew', chapter: 2, verse: 1 },
      { bookId: 'luke', chapter: 2, verse: 7 },
      { bookId: 'luke', chapter: 2, verse: 11 },
      { bookId: 'luke', chapter: 2, verse: 14 },
      { bookId: 'john', chapter: 1, verse: 1 },
      { bookId: 'john', chapter: 1, verse: 14 },
    ],
  },
  {
    slug: 'finish-jonah',
    manuscripts: new Set(['leningrad-codex']),
    verses: [
      ...rangeVerses('jonah', 1, 1, 17),
      ...rangeVerses('jonah', 2, 1, 10),
      ...rangeVerses('jonah', 3, 1, 10),
      ...rangeVerses('jonah', 4, 1, 11),
    ],
  },
  {
    slug: 'finish-1john',
    manuscripts: new Set(['codex-vaticanus']),
    verses: [
      ...rangeVerses('1-john', 1, 1, 10),
      ...rangeVerses('1-john', 2, 1, 29),
      ...rangeVerses('1-john', 3, 1, 24),
      ...rangeVerses('1-john', 4, 1, 21),
      ...rangeVerses('1-john', 5, 1, 21),
    ],
  },
  {
    slug: 'dss-isaiah',
    manuscripts: new Set(['1qisa-a']),
    verses: [
      ...rangeVerses('isaiah', 6, 1, 8),
      ...rangeVerses('isaiah', 9, 2, 7),
      ...rangeVerses('isaiah', 40, 1, 8),
      ...rangeVerses('isaiah', 40, 28, 31),
      ...rangeVerses('isaiah', 53, 1, 12),
      ...rangeVerses('isaiah', 61, 1, 3),
    ],
  },
];

const bsbCache = new Map();
const webCache = new Map();
const pmCache = new Map();
const bookSpixCache = new Map();
const verifiedImages = new Set();

let spixBooksBySlug = null;
function getSpixBookMeta(bookId) {
  if (!spixBooksBySlug) {
    spixBooksBySlug = new Map();
    if (fs.existsSync(SPIX_BOOKS_INDEX_PATH)) {
      const idx = JSON.parse(fs.readFileSync(SPIX_BOOKS_INDEX_PATH, 'utf8'));
      for (const info of Object.values(idx.books || {})) {
        if (info?.slug) spixBooksBySlug.set(info.slug, info);
      }
    }
  }
  return spixBooksBySlug.get(bookId) || null;
}

function loadBookSpix(bookId) {
  if (bookSpixCache.has(bookId)) return bookSpixCache.get(bookId);
  const meta = getSpixBookMeta(bookId);
  if (!meta?.spix_file) {
    bookSpixCache.set(bookId, null);
    return null;
  }
  const fp = path.join('/home/antigravity/scripture-pixels', meta.spix_file);
  if (!fs.existsSync(fp)) {
    bookSpixCache.set(bookId, null);
    return null;
  }
  const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
  const words = parsed.words || [];
  const byRef = new Map();
  const lineSplitIndices = new Set();
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const ref = w.verse_ref || '';
    if (!byRef.has(ref)) byRef.set(ref, []);
    byRef.get(ref).push({ word: w, globalIdx: i });
    if (i > 0) {
      const prev = words[i - 1];
      if (
        prev.verse_ref === w.verse_ref &&
        prev.diplomatic_text &&
        prev.diplomatic_text === w.diplomatic_text &&
        prev.strongs &&
        prev.strongs === w.strongs &&
        prev.regions?.[0]?.line_index !== w.regions?.[0]?.line_index
      ) {
        lineSplitIndices.add(i - 1);
        lineSplitIndices.add(i);
      }
    }
  }
  const entry = {
    primaryCodex: meta.primary_codex,
    usfm: meta.usfm,
    words,
    byRef,
    lineSplitIndices,
  };
  bookSpixCache.set(bookId, entry);
  return entry;
}

let pilotJonahData = null;
function getPilotJonah() {
  if (!pilotJonahData) {
    const parsed = JSON.parse(fs.readFileSync(PILOT_JONAH_PATH, 'utf8'));
    pilotJonahData = parsed.words || [];
  }
  return pilotJonahData;
}

let pilot1JohnData = null;
function getPilot1John() {
  if (!pilot1JohnData) {
    const parsed = JSON.parse(fs.readFileSync(PILOT_1JOHN_PATH, 'utf8'));
    const words = parsed.words || [];
    const byCanon = new Map();
    const byRefDip = new Map();
    for (const pw of words) {
      for (const cid of pw.canonical_word_ids || []) {
        if (!byCanon.has(cid)) byCanon.set(cid, pw);
      }
      const rk = `${pw.verse_ref}:${pw.diplomatic_text}`;
      if (!byRefDip.has(rk)) byRefDip.set(rk, []);
      byRefDip.get(rk).push(pw);
    }
    pilot1JohnData = { words, byCanon, byRefDip };
  }
  return pilot1JohnData;
}

function loadBookText(dir, cache, bookId) {
  if (cache.has(bookId)) return cache.get(bookId);
  const fp = path.join(dir, `${bookId}.json`);
  if (!fs.existsSync(fp)) {
    cache.set(bookId, null);
    return null;
  }
  const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
  cache.set(bookId, parsed);
  return parsed;
}

function getVerseEn(bookId, chapter, verse) {
  const bsb = loadBookText(BSB_DIR, bsbCache, bookId);
  const bsbText = bsb?.chapters?.[String(chapter)]?.[String(verse)];
  if (bsbText && typeof bsbText === 'string') return bsbText.trim();
  const web = loadBookText(WEB_DIR, webCache, bookId);
  const webText = web?.chapters?.[String(chapter)]?.[String(verse)];
  return typeof webText === 'string' ? webText.trim() : '';
}

function loadPixelMap(bookId, chapter) {
  const key = `${bookId}:${chapter}`;
  if (pmCache.has(key)) return pmCache.get(key);
  const fp = path.join(PIXEL_MAP_DIR, bookId, `${chapter}.json`);
  if (!fs.existsSync(fp)) {
    pmCache.set(key, null);
    return null;
  }
  const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
  pmCache.set(key, parsed);
  return parsed;
}

function assertImageExists(imagePath) {
  if (!imagePath || typeof imagePath !== 'string') {
    throw new Error('Missing imagePath');
  }
  if (verifiedImages.has(imagePath)) return true;
  const rel = imagePath.replace(/^\//, '');
  const full = path.join(MOBILE_PUBLIC, rel);
  if (!fs.existsSync(full)) {
    throw new Error(`Image file not found on disk: ${full}`);
  }
  verifiedImages.add(imagePath);
  return true;
}

function isValidBoxPct(pct) {
  if (!pct || typeof pct !== 'object') return false;
  const x = Number(pct.x);
  const y = Number(pct.y);
  const w = Number(pct.w);
  const h = Number(pct.h);
  if (![x, y, w, h].every(Number.isFinite)) return false;
  if (x < 0 || x > 100 || y < 0 || y > 100 || w <= 0 || w > 100 || h <= 0 || h > 100) {
    return false;
  }
  if (x + w > 100.05 || y + h > 100.05) return false;
  return true;
}

function transliterateHebrew(raw) {
  const map = {
    'א': 'ʾ', 'ב': 'b', 'ג': 'g', 'ד': 'd', 'ה': 'h', 'ו': 'w', 'ז': 'z',
    'ח': 'ḥ', 'ט': 'ṭ', 'י': 'y', 'כ': 'k', 'ך': 'k', 'ל': 'l', 'מ': 'm',
    'ם': 'm', 'נ': 'n', 'ן': 'n', 'ס': 's', 'ע': 'ʿ', 'פ': 'p', 'ף': 'p',
    'צ': 'ṣ', 'ץ': 'ṣ', 'ק': 'q', 'ר': 'r', 'ש': 'sh', 'ת': 't',
    '\u05B0': 'ə', '\u05B1': 'ĕ', '\u05B2': 'ă', '\u05B3': 'ŏ',
    '\u05B4': 'i', '\u05B5': 'ē', '\u05B6': 'e', '\u05B7': 'a',
    '\u05B8': 'ā', '\u05B9': 'ō', '\u05BB': 'u', '\u05BC': '',
    '־': '-',
  };
  let out = '';
  for (const ch of String(raw || '')) {
    const code = ch.charCodeAt(0);
    if (code >= 0x0591 && code <= 0x05af) continue;
    if (ch === '\u05c1') { out = out.replace(/sh$/, 'sh'); continue; }
    if (ch === '\u05c2') { out = out.replace(/sh$/, 's'); continue; }
    if (ch === '\u05bd' || ch === '\u05bf') continue;
    if (map[ch] !== undefined) out += map[ch];
    else if (ch === ' ') out += ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}

function transliterateGreek(raw) {
  const map = {
    'α': 'a', 'ά': 'a', 'ἀ': 'a', 'ἁ': 'ha', 'ἄ': 'a', 'ἅ': 'ha', 'ὰ': 'a', 'ᾶ': 'a', 'ᾳ': 'ai',
    'β': 'b', 'γ': 'g', 'δ': 'd', 'ε': 'e', 'έ': 'e', 'ἐ': 'e', 'ἑ': 'he', 'ἔ': 'e', 'ἕ': 'he', 'ὲ': 'e',
    'ζ': 'z', 'η': 'ē', 'ή': 'ē', 'ἠ': 'ē', 'ἡ': 'hē', 'ἤ': 'ē', 'ἥ': 'hē', 'ὴ': 'ē', 'ῆ': 'ē', 'ῃ': 'ēi', 'ῇ': 'ēi',
    'θ': 'th', 'ι': 'i', 'ί': 'i', 'ἰ': 'i', 'ἱ': 'hi', 'ἴ': 'i', 'ἵ': 'hi', 'ὶ': 'i', 'ῖ': 'i', 'ϊ': 'i', 'ΐ': 'i',
    'κ': 'k', 'λ': 'l', 'μ': 'm', 'ν': 'n', 'ξ': 'x',
    'ο': 'o', 'ό': 'o', 'ὀ': 'o', 'ὁ': 'ho', 'ὄ': 'o', 'ὅ': 'ho', 'ὸ': 'o',
    'π': 'p', 'ρ': 'r', 'ῥ': 'rh', 'σ': 's', 'ς': 's', 'ϲ': 's',
    'τ': 't', 'υ': 'y', 'ύ': 'y', 'ὐ': 'y', 'ὑ': 'hy', 'ὔ': 'y', 'ὕ': 'hy', 'ὺ': 'y', 'ῦ': 'y',
    'φ': 'ph', 'χ': 'ch', 'ψ': 'ps', 'ω': 'ō', 'ώ': 'ō', 'ὠ': 'ō', 'ὡ': 'hō', 'ὤ': 'ō', 'ὥ': 'hō', 'ὼ': 'ō', 'ῶ': 'ō', 'ῳ': 'ōi',
  };
  const lower = String(raw || '').toLowerCase();
  let out = '';
  for (const ch of lower) {
    if (map[ch] !== undefined) out += map[ch];
    else if (ch === ' ') out += ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}

function autoTranslit(orig, language) {
  if (/greek/i.test(language || '')) return transliterateGreek(orig);
  return transliterateHebrew(orig);
}

function cleanGlossPhrase(gloss) {
  return String(gloss || '')
    .replace(/\[|\]/g, '')
    .replace(/\(obj\. marker\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildJonahSpixLookup() {
  const bookSpix = loadBookSpix('jonah');
  const pilotWords = getPilotJonah();
  const byBoxKey = new Map();
  if (!bookSpix) return byBoxKey;

  for (let i = 0; i < bookSpix.words.length; i += 1) {
    const bw = bookSpix.words[i];
    const pw = pilotWords[i] || null;
    const bbox = bw.regions?.[0]?.bbox;
    const xPct = bbox ? Math.round(bbox[0] * 10000) / 100 : null;
    const yPct = bbox ? Math.round(bbox[1] * 10000) / 100 : null;
    const boxKey = `${bw.verse_ref}|${bw.diplomatic_text}|${xPct}|${yPct}`;
    byBoxKey.set(boxKey, { bw, pw, globalIdx: i });
  }
  return byBoxKey;
}

function matchBookSpixWord(bookSpix, chapter, verse, wd, usedIndices) {
  if (!bookSpix) return null;
  const ref = `${bookSpix.usfm} ${chapter}:${verse}`;
  const candidates = bookSpix.byRef.get(ref) || [];
  if (candidates.length === 0) return null;
  const ancient = String(wd.ancient || wd.orig || '').trim();
  const px = Number(wd.pct?.x ?? -1);
  const py = Number(wd.pct?.y ?? -1);

  let best = null;
  let bestScore = -1;
  for (const cand of candidates) {
    if (usedIndices.has(cand.globalIdx)) continue;
    const b = cand.word.regions?.[0]?.bbox;
    let score = 0;
    if (b && px >= 0 && py >= 0) {
      const dx = Math.abs(b[0] * 100 - px);
      const dy = Math.abs(b[1] * 100 - py);
      if (dx < 0.15 && dy < 0.15) score += 100;
      else if (dx < 1.0 && dy < 1.0) score += 40;
    }
    if (cand.word.diplomatic_text === ancient) score += 20;
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  if (best) usedIndices.add(best.globalIdx);
  return best;
}

function deriveSpixMetadata({ bookId, chapter, verse, witness, wd, jonahLookup, usedBookSpixIndices }) {
  const manuscriptId = witness.manuscriptId;
  const precision = witness.precision || '';
  const ancient = String(wd.ancient || wd.orig || '').trim();
  const rawConf = typeof wd.confidence === 'number' && Number.isFinite(wd.confidence)
    ? Math.round(wd.confidence * 10000) / 10000
    : null;
  const alignerMethod = wd.alignerMethod || witness.alignerMethod || null;

  if (manuscriptId === '1qisa-a' || precision === 'cv-ocr-word') {
    return {
      precisionSource: 'cv-ocr',
      neuralConfidence: null,
      moeTier: 'dss_cv_ocr',
      exceptionReason: 'Dead Sea Scroll OCR',
      spixWordId: null,
      alignerMethod: null,
    };
  }

  if (precision === 'hand-verified-word') {
    return {
      precisionSource: 'hand-verified',
      neuralConfidence: rawConf,
      moeTier: 'hand_verified',
      exceptionReason: null,
      spixWordId: null,
      alignerMethod,
    };
  }

  const precisionSource =
    precision === 'kraken-ctc-verified' ? 'kraken-ctc-verified' : precision || 'ai';

  // Jonah special enrichment from both books/jon.spix.json & pilot_jonah/leningrad_jonah_complete.spix.json
  if (bookId === 'jonah' && manuscriptId === 'leningrad-codex') {
    const xPct = Math.round(Number(wd.pct.x) * 100) / 100;
    const yPct = Math.round(Number(wd.pct.y) * 100) / 100;
    const hit = jonahLookup.get(`JON ${chapter}:${verse}|${ancient}|${xPct}|${yPct}`);
    const bw = hit?.bw || null;
    const pw = hit?.pw || null;
    const spixWordId = pw?.id || bw?.id || null;
    const pilotTier = pw?.provenance?.experts?.consensus_tier;
    const conf = rawConf ?? bw?.provenance?.confidence ?? pw?.provenance?.confidence ?? null;
    const confStr = conf !== null ? Number(conf).toFixed(2) : null;

    if (pilotTier === 'tier3_philological') {
      const pConf = pw?.provenance?.confidence ?? conf;
      return {
        precisionSource,
        neuralConfidence: pConf !== null ? Math.round(Number(pConf) * 10000) / 10000 : null,
        moeTier: 'tier3_approximate',
        exceptionReason: pConf
          ? `Unclear ink · orthographic check (${Number(pConf).toFixed(2)})`
          : 'Unclear ink · orthographic check',
        spixWordId,
        alignerMethod: alignerMethod || 'kraken_ctc_wfst_v1',
      };
    }

    if (
      wd.status === 'needs_review' ||
      bw?.provenance?.status === 'needs_review' ||
      (conf !== null && conf < 0.85)
    ) {
      return {
        precisionSource,
        neuralConfidence: conf,
        moeTier: 'tier2_needs_review',
        exceptionReason: confStr
          ? `Low neural confidence (${confStr})`
          : 'Needs human review',
        spixWordId,
        alignerMethod: alignerMethod || 'kraken_ctc_wfst_v1',
      };
    }

    return {
      precisionSource,
      neuralConfidence: conf,
      moeTier: 'tier1_consensus',
      exceptionReason: null,
      spixWordId,
      alignerMethod: alignerMethod || 'kraken_ctc_wfst_v1',
    };
  }

  const bookSpix = loadBookSpix(bookId);
  const matched =
    bookSpix && bookSpix.primaryCodex === manuscriptId
      ? matchBookSpixWord(bookSpix, chapter, verse, wd, usedBookSpixIndices)
      : null;
  const bw = matched?.word || null;
  const isSplit = Boolean(matched && bookSpix.lineSplitIndices.has(matched.globalIdx));

  // 1 John special enrichment from pilot_1john/vaticanus_1jn_complete.spix.json
  if (bookId === '1-john' && manuscriptId === 'codex-vaticanus') {
    const pilot1Jn = getPilot1John();
    const canonId = bw?.canonical_word_ids?.[0];
    let pw = canonId ? pilot1Jn.byCanon.get(canonId) || null : null;
    if (!pw && bw) {
      const arr = pilot1Jn.byRefDip.get(`${bw.verse_ref}:${bw.diplomatic_text}`);
      if (arr && arr.length > 0) pw = arr[0];
    }

    const spixWordId = pw?.id || bw?.id || null;
    const pilotExperts = pw?.provenance?.experts || {};
    const pilotTier = pilotExperts.consensus_tier;
    const pilotFlag = pw?.provenance?.flag_reason || bw?.provenance?.flag_reason || null;
    const pilotVerdict = pilotExperts.judge_verdict || null;
    const isLineSplit = isSplit || Boolean((pw?.regions || []).length > 1);
    const isNS = Boolean(
      wd.paleographyResolution === 'nomen_sacrum_convention' ||
        bw?.relation === 'nomen_sacrum' ||
        bw?.provenance?.experts?.paleography_resolution === 'nomen_sacrum_convention' ||
        pilotExperts.paleography_resolution === 'nomen_sacrum_convention'
    );

    const conf = rawConf ?? bw?.provenance?.confidence ?? pw?.provenance?.confidence ?? null;
    const confStr = conf !== null ? Number(conf).toFixed(2) : null;

    if (pilotTier === 'tier3_philological') {
      const pConf = pw?.provenance?.confidence ?? conf;
      const pConfStr = pConf !== null ? Number(pConf).toFixed(2) : null;
      let reason = 'Unclear ink · philological check';
      if (pilotFlag === 'variant_omission' || pilotVerdict === 'variant_or_omission') {
        reason = pConfStr ? `Textual variant / omission (${pConfStr})` : 'Textual variant / omission';
      } else if (isNS) {
        reason = `Nomen Sacrum (${ancient})`;
      } else if (isLineSplit) {
        reason = 'Line-split across column';
      } else if (pilotFlag === 'damage' || pilotVerdict === 'stain_uncertain') {
        reason = 'Parchment stain / ink damage';
      } else if (pConfStr) {
        reason = `Unclear ink · orthographic check (${pConfStr})`;
      }
      return {
        precisionSource,
        neuralConfidence: pConf !== null ? Math.round(Number(pConf) * 10000) / 10000 : conf,
        moeTier: 'tier3_approximate',
        exceptionReason: reason,
        spixWordId,
        alignerMethod: alignerMethod || 'kraken_ctc_wfst_v1',
      };
    }

    if (
      wd.status === 'needs_review' ||
      bw?.provenance?.status === 'needs_review' ||
      pilotTier === 'tier2_anomaly'
    ) {
      let reason = confStr ? `Low neural confidence (${confStr})` : 'Needs human review';
      if (isNS) {
        reason = `Nomen Sacrum (${ancient})`;
      } else if (isLineSplit) {
        reason = 'Line-split across column';
      } else if (pilotFlag === 'damage') {
        reason = 'Parchment stain / ink damage';
      } else if (pilotVerdict === 'boundary_shift') {
        reason = confStr ? `Column boundary shift (${confStr})` : 'Column boundary shift';
      }
      return {
        precisionSource,
        neuralConfidence: conf,
        moeTier: 'tier2_needs_review',
        exceptionReason: reason,
        spixWordId,
        alignerMethod: alignerMethod || 'kraken_ctc_wfst_v1',
      };
    }

    return {
      precisionSource,
      neuralConfidence: conf,
      moeTier: 'tier1_consensus',
      exceptionReason: null,
      spixWordId,
      alignerMethod: alignerMethod || 'kraken_ctc_wfst_v1',
    };
  }

  // Generic Kraken CTC book (Isaiah Leningrad, Matthew/Luke/John Vaticanus & Sinaiticus, etc.)
  const spixWordId = bw?.id || null;
  const isNS = Boolean(
    wd.paleographyResolution === 'nomen_sacrum_convention' ||
      bw?.relation === 'nomen_sacrum' ||
      bw?.provenance?.experts?.paleography_resolution === 'nomen_sacrum_convention'
  );
  const bookFlag = bw?.provenance?.flag_reason || null;
  const conf = rawConf ?? bw?.provenance?.confidence ?? null;
  const confStr = conf !== null ? Number(conf).toFixed(2) : null;

  if (wd.status === 'needs_review' || bw?.provenance?.status === 'needs_review') {
    let reason = confStr ? `Low neural confidence (${confStr})` : 'Needs human review';
    if (isNS) reason = `Nomen Sacrum (${ancient})`;
    else if (isSplit) reason = 'Line-split across column';
    else if (bookFlag === 'damage') reason = 'Parchment stain / ink damage';
    return {
      precisionSource,
      neuralConfidence: conf,
      moeTier: 'tier2_needs_review',
      exceptionReason: reason,
      spixWordId,
      alignerMethod: alignerMethod || 'kraken_ctc_wfst_v1',
    };
  }

  return {
    precisionSource,
    neuralConfidence: conf,
    moeTier: precisionSource === 'kraken-ctc-verified' ? 'tier1_consensus' : 'dss_cv_ocr',
    exceptionReason: null,
    spixWordId,
    alignerMethod,
  };
}

function collectCampaignItems() {
  const items = [];
  const seenKeys = new Set();
  const usedBookSpixIndices = new Map();
  const jonahLookup = buildJonahSpixLookup();
  const statsByCampaign = {};

  for (const camp of CAMPAIGN_SPECS) {
    const campStats = {
      total: 0,
      tier1_consensus: 0,
      tier2_needs_review: 0,
      tier3_approximate: 0,
      dss_cv_ocr: 0,
      hand_verified: 0,
    };

    for (const ref of camp.verses) {
      const pm = loadPixelMap(ref.bookId, ref.chapter);
      if (!pm) {
        throw new Error(`Missing pixel-map file for ${ref.bookId} ${ref.chapter}`);
      }
      const witnesses = (pm.verses?.[String(ref.verse)] || []).filter((w) =>
        camp.manuscripts.has(w.manuscriptId)
      );
      if (witnesses.length === 0) {
        throw new Error(
          `No target manuscript witnesses found for ${camp.slug} ${ref.bookId} ${ref.chapter}:${ref.verse}`
        );
      }
      const fullVerseEn = getVerseEn(ref.bookId, ref.chapter, ref.verse);
      if (!usedBookSpixIndices.has(ref.bookId)) {
        usedBookSpixIndices.set(ref.bookId, new Set());
      }
      const usedSet = usedBookSpixIndices.get(ref.bookId);
      const verseSeenKeys = new Set();
      const nextWordIdxByMs = new Map();

      for (const w of witnesses) {
        assertImageExists(w.imagePath);
        for (const wd of w.words || []) {
          const orig = String(wd?.orig || '').trim();
          if (!orig) continue;
          if (!isValidBoxPct(wd.pct)) continue;

          const baseIdx = Number(wd.idx ?? 0);
          let wordIdx = baseIdx;
          let wordKey = `${w.manuscriptId}:${ref.bookId}:${ref.chapter}:${ref.verse}:${wordIdx}`;

          // Multi-column / multi-folio witnesses (e.g. 1-john 1:7, john 1:14) reset wd.idx to 0 on the 2nd folio/column.
          // Assign a deterministic sequential wordIdx within this (campaign, verse) so every word is preserved!
          if (verseSeenKeys.has(wordKey)) {
            let nextIdx = Math.max(nextWordIdxByMs.get(w.manuscriptId) ?? 0, baseIdx + 1);
            while (
              verseSeenKeys.has(`${w.manuscriptId}:${ref.bookId}:${ref.chapter}:${ref.verse}:${nextIdx}`)
            ) {
              nextIdx += 1;
            }
            wordIdx = nextIdx;
            wordKey = `${w.manuscriptId}:${ref.bookId}:${ref.chapter}:${ref.verse}:${wordIdx}`;
          }
          verseSeenKeys.add(wordKey);
          nextWordIdxByMs.set(w.manuscriptId, wordIdx + 1);

          // Avoid re-emitting shared advent-nativity + dss-isaiah words twice in the seed list
          if (seenKeys.has(wordKey)) continue;
          seenKeys.add(wordKey);

          const language = w.language || 'Hebrew';
          const pct = {
            x: Number(Number(wd.pct.x).toFixed(4)),
            y: Number(Number(wd.pct.y).toFixed(4)),
            w: Number(Math.min(Number(wd.pct.w), 100 - Number(wd.pct.x)).toFixed(4)),
            h: Number(Math.min(Number(wd.pct.h), 100 - Number(wd.pct.y)).toFixed(4)),
          };

          const spixMeta = deriveSpixMetadata({
            bookId: ref.bookId,
            chapter: ref.chapter,
            verse: ref.verse,
            witness: w,
            wd,
            jonahLookup,
            usedBookSpixIndices: usedSet,
          });

          items.push({
            wordKey,
            manuscriptId: w.manuscriptId,
            manuscriptName: w.manuscriptName || w.manuscriptId,
            siglum: w.siglum || '',
            dateDisplay: w.dateDisplay || '',
            language,
            folio: w.folio || '',
            imagePath: w.imagePath,
            imageWidth: Number(w.imageWidth || 1200),
            imageHeight: Number(w.imageHeight || 800),
            bookId: ref.bookId,
            bookName: BOOK_NAME_BY_ID.get(ref.bookId) || ref.bookId,
            chapter: ref.chapter,
            verse: ref.verse,
            wordIdx,
            origWord: orig,
            ancientWord: String(wd.ancient || orig).trim(),
            translit: wd.translit || autoTranslit(orig, language),
            gloss: String(wd.gloss || '').trim(),
            fullVerseEn,
            englishPhrase: wd.englishPhraseMatch || cleanGlossPhrase(wd.gloss),
            precisionSource: spixMeta.precisionSource,
            neuralConfidence: spixMeta.neuralConfidence,
            moeTier: spixMeta.moeTier,
            exceptionReason: spixMeta.exceptionReason,
            spixWordId: spixMeta.spixWordId,
            alignerMethod: spixMeta.alignerMethod,
            aiBoxPct: pct,
            status: 'unvalidated',
            campaignSlug: camp.slug,
          });

          campStats.total += 1;
          campStats[spixMeta.moeTier] = (campStats[spixMeta.moeTier] || 0) + 1;
        }
      }
    }

    statsByCampaign[camp.slug] = campStats;
  }

  return { items, statsByCampaign };
}

function sqlVal(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : 'NULL';
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

function parseWranglerJson(raw) {
  const idx = raw.indexOf('[');
  if (idx >= 0) {
    return JSON.parse(raw.slice(idx));
  }
  return JSON.parse(raw);
}

function runWranglerD1Command(sql, isRemote) {
  const args = [
    'wrangler',
    'd1',
    'execute',
    DB_NAME,
    isRemote ? '--remote' : '--local',
    '--yes',
    '--json',
    '--command',
    sql,
  ];
  const raw = execFileSync('npx', args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return parseWranglerJson(raw);
}

function runWranglerD1File(filePath, isRemote) {
  const args = [
    'wrangler',
    'd1',
    'execute',
    DB_NAME,
    isRemote ? '--remote' : '--local',
    '--yes',
    '--json',
    '--file',
    filePath,
  ];
  const raw = execFileSync('npx', args, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return parseWranglerJson(raw);
}

function syncExistingRowsFromPixelMaps(existingRows, seededKeySet, isRemote, now) {
  const jonahLookup = buildJonahSpixLookup();
  const usedBookSpixIndices = new Map();
  const updates = [];

  for (const row of existingRows) {
    if (seededKeySet.has(row.word_key)) continue;
    const pm = loadPixelMap(row.book_id, Number(row.chapter));
    if (!pm) continue;
    const witnesses = (pm.verses?.[String(row.verse)] || []).filter(
      (w) => w.manuscriptId === row.manuscript_id
    );
    if (witnesses.length === 0) continue;

    let matchedWitness = null;
    let matchedWord = null;
    for (const w of witnesses) {
      const found = (w.words || []).find((wd) => Number(wd.idx ?? 0) === Number(row.word_idx));
      if (found) {
        matchedWitness = w;
        matchedWord = found;
        break;
      }
    }
    if (!matchedWitness || !matchedWord || !isValidBoxPct(matchedWord.pct)) continue;

    if (!usedBookSpixIndices.has(row.book_id)) {
      usedBookSpixIndices.set(row.book_id, new Set());
    }
    const pct = {
      x: Number(Number(matchedWord.pct.x).toFixed(4)),
      y: Number(Number(matchedWord.pct.y).toFixed(4)),
      w: Number(Math.min(Number(matchedWord.pct.w), 100 - Number(matchedWord.pct.x)).toFixed(4)),
      h: Number(Math.min(Number(matchedWord.pct.h), 100 - Number(matchedWord.pct.y)).toFixed(4)),
    };
    const spixMeta = deriveSpixMetadata({
      bookId: row.book_id,
      chapter: Number(row.chapter),
      verse: Number(row.verse),
      witness: matchedWitness,
      wd: matchedWord,
      jonahLookup,
      usedBookSpixIndices: usedBookSpixIndices.get(row.book_id),
    });

    updates.push(
      `UPDATE word_validations SET ` +
        `ai_box_pct_json = ${sqlVal(JSON.stringify(pct))}, ` +
        `precision_source = ${sqlVal(spixMeta.precisionSource)}, ` +
        `neural_confidence = ${sqlVal(spixMeta.neuralConfidence)}, ` +
        `moe_tier = ${sqlVal(spixMeta.moeTier)}, ` +
        `exception_reason = ${sqlVal(spixMeta.exceptionReason)}, ` +
        `aligner_method = ${sqlVal(spixMeta.alignerMethod)}, ` +
        `spix_word_id = ${sqlVal(spixMeta.spixWordId)}, ` +
        `updated_at = ${now} ` +
        `WHERE word_key = ${sqlVal(row.word_key)};`
    );
  }

  if (updates.length === 0) {
    console.log('[sync-kraken] No extra existing rows outside the 4 campaigns needed pixel-map updates.');
    return 0;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spix-sync-upd-'));
  try {
    const CHUNK = 80;
    for (let i = 0; i < updates.length; i += CHUNK) {
      const slice = updates.slice(i, i + CHUNK);
      const sqlFile = path.join(tmpDir, `update_${i}.sql`);
      fs.writeFileSync(sqlFile, slice.join('\n'), 'utf8');
      runWranglerD1File(sqlFile, isRemote);
      console.log(
        `[sync-kraken] Synced existing non-campaign rows batch ${Math.floor(i / CHUNK) + 1}/${Math.ceil(updates.length / CHUNK)} (${slice.length} rows)`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return updates.length;
}

function upsertCampaignItemsToD1(items, isRemote, now) {
  // Multi-row INSERT ... ON CONFLICT(word_key) DO UPDATE preserves status, validated_*,
  // yes_votes, no_votes, damaged_votes, proposals_json, latest_proposal_*, confirmed_by_names_json!
  const COLS = [
    'word_key',
    'manuscript_id',
    'manuscript_name',
    'siglum',
    'date_display',
    'language',
    'folio',
    'image_path',
    'image_width',
    'image_height',
    'book_id',
    'book_name',
    'chapter',
    'verse',
    'word_idx',
    'orig_word',
    'ancient_word',
    'translit',
    'gloss',
    'full_verse_en',
    'english_phrase',
    'precision_source',
    'neural_confidence',
    'moe_tier',
    'exception_reason',
    'spix_word_id',
    'aligner_method',
    'ai_box_pct_json',
    'validated_box_pct_json',
    'status',
    'yes_votes',
    'no_votes',
    'damaged_votes',
    'proposals_json',
    'confirmed_by_names_json',
    'campaign_slug',
    'validated_by',
    'validated_at',
    'created_at',
    'updated_at',
  ];

  const ROWS_PER_INSERT = 80;
  const INSERTS_PER_FILE = 5; // ~400 rows per wrangler execution -> ~10 fast round-trips
  const statements = [];

  for (let i = 0; i < items.length; i += ROWS_PER_INSERT) {
    const slice = items.slice(i, i + ROWS_PER_INSERT);
    const valuesSql = slice
      .map(
        (it) =>
          `(${[
            sqlVal(it.wordKey),
            sqlVal(it.manuscriptId),
            sqlVal(it.manuscriptName),
            sqlVal(it.siglum),
            sqlVal(it.dateDisplay),
            sqlVal(it.language),
            sqlVal(it.folio),
            sqlVal(it.imagePath),
            sqlVal(it.imageWidth),
            sqlVal(it.imageHeight),
            sqlVal(it.bookId),
            sqlVal(it.bookName),
            sqlVal(it.chapter),
            sqlVal(it.verse),
            sqlVal(it.wordIdx),
            sqlVal(it.origWord),
            sqlVal(it.ancientWord),
            sqlVal(it.translit),
            sqlVal(it.gloss),
            sqlVal(it.fullVerseEn),
            sqlVal(it.englishPhrase),
            sqlVal(it.precisionSource),
            sqlVal(it.neuralConfidence),
            sqlVal(it.moeTier),
            sqlVal(it.exceptionReason),
            sqlVal(it.spixWordId),
            sqlVal(it.alignerMethod),
            sqlVal(JSON.stringify(it.aiBoxPct)),
            'NULL',
            sqlVal('unvalidated'),
            '0',
            '0',
            '0',
            sqlVal('[]'),
            sqlVal('[]'),
            sqlVal(it.campaignSlug),
            'NULL',
            'NULL',
            String(now),
            String(now),
          ].join(', ')})`
      )
      .join(',\n');

    statements.push(
      `INSERT INTO word_validations (${COLS.join(', ')}) VALUES\n${valuesSql}\nON CONFLICT(word_key) DO UPDATE SET\n` +
        `  manuscript_name = excluded.manuscript_name,\n` +
        `  folio = excluded.folio,\n` +
        `  image_path = excluded.image_path,\n` +
        `  image_width = excluded.image_width,\n` +
        `  image_height = excluded.image_height,\n` +
        `  orig_word = excluded.orig_word,\n` +
        `  ancient_word = excluded.ancient_word,\n` +
        `  translit = excluded.translit,\n` +
        `  gloss = excluded.gloss,\n` +
        `  full_verse_en = CASE WHEN excluded.full_verse_en != '' THEN excluded.full_verse_en ELSE word_validations.full_verse_en END,\n` +
        `  english_phrase = excluded.english_phrase,\n` +
        `  ai_box_pct_json = excluded.ai_box_pct_json,\n` +
        `  precision_source = excluded.precision_source,\n` +
        `  neural_confidence = excluded.neural_confidence,\n` +
        `  moe_tier = excluded.moe_tier,\n` +
        `  exception_reason = excluded.exception_reason,\n` +
        `  aligner_method = excluded.aligner_method,\n` +
        `  spix_word_id = excluded.spix_word_id,\n` +
        `  campaign_slug = COALESCE(excluded.campaign_slug, word_validations.campaign_slug),\n` +
        `  updated_at = excluded.updated_at;`
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spix-sync-seed-'));
  try {
    const totalFiles = Math.ceil(statements.length / INSERTS_PER_FILE);
    for (let i = 0; i < statements.length; i += INSERTS_PER_FILE) {
      const chunk = statements.slice(i, i + INSERTS_PER_FILE);
      const sqlFile = path.join(tmpDir, `seed_${i}.sql`);
      fs.writeFileSync(sqlFile, chunk.join('\n\n'), 'utf8');
      runWranglerD1File(sqlFile, isRemote);
      console.log(
        `[sync-kraken] Upserted campaign batch ${Math.floor(i / INSERTS_PER_FILE) + 1}/${totalFiles} (${chunk.length} x ~80 rows)`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const doRemote = args.includes('--remote');
  const doLocal = args.includes('--local');

  const t0 = Date.now();
  const { items, statsByCampaign } = collectCampaignItems();
  console.log(`[sync-kraken] Verified ${verifiedImages.size} unique manuscript folio images on disk.`);
  console.log(`[sync-kraken] Prepared ${items.length} unique campaign words across 4 campaigns:`);
  console.log(JSON.stringify(statsByCampaign, null, 2));

  if (!doRemote && !doLocal) {
    console.log('[sync-kraken] Dry run complete. Pass --remote or --local to execute against D1.');
    return;
  }

  const isRemote = doRemote;
  const now = Date.now();
  console.log(`[sync-kraken] Querying existing word_validations rows (${isRemote ? 'remote' : 'local'})...`);
  const existingRes = runWranglerD1Command(
    'SELECT word_key, manuscript_id, book_id, chapter, verse, word_idx FROM word_validations;',
    isRemote
  );
  const existingRows = existingRes?.[0]?.results || [];
  console.log(`[sync-kraken] Found ${existingRows.length} existing rows in word_validations.`);

  const seededKeySet = new Set(items.map((it) => it.wordKey));
  const syncedExtra = syncExistingRowsFromPixelMaps(existingRows, seededKeySet, isRemote, now);
  upsertCampaignItemsToD1(items, isRemote, now);

  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(
    `[sync-kraken] Complete in ${elapsedSec}s! Synced ${syncedExtra} non-campaign rows + upserted ${items.length} campaign rows.`
  );
}

main().catch((err) => {
  console.error('[sync-kraken] FAILED:', err);
  process.exit(1);
});
