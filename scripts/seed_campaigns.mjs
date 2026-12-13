#!/usr/bin/env node
/**
 * Idempotent Church Calendar Campaigns seeder for SOURCES-Bible-Ops.
 * Extracts real manuscript word boxes from SOURCES-Bible-Mobile/public/pixel-map/
 * + English verse text from SOURCES-Bible-Mobile/public/bible-text/,
 * verifies every imagePath exists on disk, and seeds into D1 while preserving
 * all existing human validations (never overwrites super_user or community_consensus rows).
 *
 * Usage:
 *   node scripts/seed_campaigns.mjs                  # dry run: verify assets & print counts
 *   node scripts/seed_campaigns.mjs --remote         # seed live Cloudflare Worker D1
 *   node scripts/seed_campaigns.mjs --url http://127.0.0.1:8787
 */

import fs from 'node:fs';
import path from 'node:path';
import { BIBLE_BOOKS } from '../catalog.mjs';

const MOBILE_PUBLIC = '/home/antigravity/SOURCES-Bible-Mobile/public';
const PIXEL_MAP_DIR = path.join(MOBILE_PUBLIC, 'pixel-map');
const BSB_DIR = path.join(MOBILE_PUBLIC, 'bible-text', 'bsb');
const WEB_DIR = path.join(MOBILE_PUBLIC, 'bible-text', 'web');
const DEFAULT_WORKER_URL = 'https://sources-bible-ops.sources-bible.workers.dev';

const BOOK_NAME_BY_ID = new Map(BIBLE_BOOKS.map((b) => [b.id, b.name]));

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
    slug: 'creation-genesis',
    manuscripts: new Set(['4qgen-g', 'leningrad-codex']),
    verses: [1, 2, 3, 4, 5].map((verse) => ({ bookId: 'genesis', chapter: 1, verse })),
  },
  {
    slug: 'shepherd-psalm',
    manuscripts: new Set(['leningrad-codex']),
    verses: [1, 2, 3, 4, 5, 6].map((verse) => ({ bookId: 'psalms', chapter: 23, verse })),
  },
  {
    slug: 'love-and-beatitudes',
    manuscripts: new Set(['codex-sinaiticus', 'codex-vaticanus']),
    verses: [
      ...[3, 4, 5, 6, 7, 8, 9].map((verse) => ({ bookId: 'matthew', chapter: 5, verse })),
      ...[4, 5, 6, 7, 8, 13].map((verse) => ({ bookId: '1-corinthians', chapter: 13, verse })),
    ],
  },
];

const bsbCache = new Map();
const webCache = new Map();
const pmCache = new Map();
const verifiedImages = new Set();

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

function collectCampaignItems() {
  const items = [];
  const seenKeys = new Set();
  const summaryByCampaign = {};

  for (const camp of CAMPAIGN_SPECS) {
    let campCount = 0;
    for (const ref of camp.verses) {
      const pm = loadPixelMap(ref.bookId, ref.chapter);
      if (!pm) {
        throw new Error(`Missing pixel-map file for ${ref.bookId} ${ref.chapter}`);
      }
      const witnesses = (pm.verses?.[String(ref.verse)] || []).filter((w) =>
        camp.manuscripts.has(w.manuscriptId)
      );
      if (witnesses.length === 0) {
        throw new Error(`No target manuscript witnesses found for ${camp.slug} ${ref.bookId} ${ref.chapter}:${ref.verse}`);
      }
      const fullVerseEn = getVerseEn(ref.bookId, ref.chapter, ref.verse);

      for (const w of witnesses) {
        assertImageExists(w.imagePath);
        for (const wd of w.words || []) {
          const orig = String(wd?.orig || '').trim();
          if (!orig) continue;
          if (!isValidBoxPct(wd.pct)) continue;

          const wordIdx = Number(wd.idx ?? 0);
          const wordKey = `${w.manuscriptId}:${ref.bookId}:${ref.chapter}:${ref.verse}:${wordIdx}`;
          if (seenKeys.has(wordKey)) continue;
          seenKeys.add(wordKey);

          const language = w.language || 'Hebrew';
          const pct = {
            x: Number(Number(wd.pct.x).toFixed(4)),
            y: Number(Number(wd.pct.y).toFixed(4)),
            w: Number(Math.min(Number(wd.pct.w), 100 - Number(wd.pct.x)).toFixed(4)),
            h: Number(Math.min(Number(wd.pct.h), 100 - Number(wd.pct.y)).toFixed(4)),
          };
          const precisionSource =
            w.precision === 'hand-verified-word'
              ? 'hand-verified'
              : w.precision === 'cv-ocr-word'
                ? 'cv-ocr'
                : w.precision || 'ai';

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
            precisionSource,
            aiBoxPct: pct,
            status: 'unvalidated',
            campaignSlug: camp.slug,
          });
          campCount += 1;
        }
      }
    }
    summaryByCampaign[camp.slug] = campCount;
  }

  return { items, summaryByCampaign };
}

async function pushToWorker(workerUrl, items) {
  const superuserKey = process.env.SUPERUSER_KEY || process.env.ADMIN_TOKEN || 'scrolls-admin';
  const endpoint = `${workerUrl.replace(/\/$/, '')}/api/validations/seed`;
  let totalInserted = 0;
  let totalBackfilled = 0;
  let lastPoolStats = null;

  const CHUNK = 50;
  for (let i = 0; i < items.length; i += CHUNK) {
    const slice = items.slice(i, i + CHUNK);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Superuser-Key': superuserKey,
      },
      // NEVER overwrite existing human validations; safely insert new rows & backfill campaign_slug
      body: JSON.stringify({
        items: slice,
        overwrite: false,
        backfillCampaignSlug: true,
      }),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${res.status} non-JSON from ${endpoint}: ${text.slice(0, 300)}`);
    }
    if (!res.ok || !json.ok) {
      throw new Error(`Seed batch ${i} failed (HTTP ${res.status}): ${JSON.stringify(json)}`);
    }
    totalInserted += Number(json.inserted || 0);
    totalBackfilled += Number(json.backfilled || 0);
    lastPoolStats = json.poolStats;
    console.log(
      `[seed-campaigns] batch ${Math.floor(i / CHUNK) + 1}/${Math.ceil(items.length / CHUNK)}: sent=${slice.length}, inserted=${json.inserted}, backfilled=${json.backfilled}`
    );
  }
  return { totalInserted, totalBackfilled, poolStats: lastPoolStats };
}

async function main() {
  const args = process.argv.slice(2);
  const doRemote = args.includes('--remote');
  const urlFlagIdx = args.findIndex((a) => a === '--url');
  const urlEq = args.find((a) => a.startsWith('--url='));
  const workerUrl = urlEq
    ? urlEq.slice('--url='.length)
    : urlFlagIdx >= 0 && args[urlFlagIdx + 1]
      ? args[urlFlagIdx + 1]
      : DEFAULT_WORKER_URL;

  const { items, summaryByCampaign } = collectCampaignItems();
  console.log(`[seed-campaigns] Verified ${verifiedImages.size} unique manuscript folio images on disk.`);
  console.log(`[seed-campaigns] Extracted ${items.length} campaign words:`, summaryByCampaign);

  if (doRemote) {
    console.log(`[seed-campaigns] Seeding ${items.length} words to ${workerUrl} (preserving existing validations)...`);
    const result = await pushToWorker(workerUrl, items);
    console.log('[seed-campaigns] Remote seed complete:', result);
  } else {
    console.log('[seed-campaigns] Dry run complete. Pass --remote to seed Cloudflare D1.');
  }
}

main().catch((err) => {
  console.error('[seed-campaigns] FAILED:', err);
  process.exit(1);
});
