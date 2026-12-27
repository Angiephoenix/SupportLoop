#!/usr/bin/env node
// scripts/match.mjs
// BM25 search over data/issues.json (title + body fields, title weighted 3x),
// with engine-prefix detection, engine match/mismatch scoring, a single-term
// evidence floor, and query synonym expansion.
// Usage: node scripts/match.mjs "Google Jobs location field shows Anywhere"

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// ---- Tunable constants -----------------------------------------------
export const K1 = 1.2;
export const B = 0.75;
export const TITLE_WEIGHT = 3;
export const TOP_RESULTS = 10;
export const TOP_TERMS_PER_RESULT = 5;
// Held at 1.0 deliberately. A constant boost applied to every engine-matched
// issue cannot reorder them relative to each other, so it changed nothing in
// testing. At higher values it also cancels out the parent/child rule below.
// The mismatch penalty does the real work.
export const ENGINE_MATCH_BOOST = 1.0;
// Deepened from 0.4 to 0.16. This gives the same 6.25x separation between a
// right-engine and a wrong-engine issue that a 2.5 boost would have produced,
// without demoting the 37 engine-neutral account and platform issues and
// without weakening the parent/child rule, both of which a boost above 1.0
// would have done. The change is monotone: a wrong-engine issue can only fall,
// a right-engine or engine-neutral issue can only hold or rise.
// Measured honestly: on the current standard query set, 0.16 and 0.4 produce
// identical top tens, because by 0.4 no wrong-engine issue survives into the
// top ten at all. This value is headroom as the corpus grows, not a fix for an
// observed failure.
export const ENGINE_MISMATCH_PENALTY = 0.16;
export const SINGLE_TERM_FLOOR = 10;

// Edit this list to tune stopword removal.
export const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can',
  'do', 'does', 'did', 'for', 'from', 'had', 'has', 'have', 'how', 'if',
  'in', 'into', 'is', 'it', 'its', 'of', 'on', 'or', 'our', 'so', 'than',
  'that', 'the', 'their', 'them', 'then', 'there', 'these', 'this', 'to',
  'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'will',
  'with', 'would', 'you', 'your', 'i', 'not', 'no', 'me', 'my', 'us',
  'should', 'could', 'being', 'am', 'also', 'just', 'like',
]);

// Edit to add/adjust query synonym expansion. Applied to query tokens only,
// after stopword filtering. Each value list should include the key itself.
export const SYNONYMS = {
  signup: ['signup', 'registration', 'register', 'sign'],
  dedupe: ['dedupe', 'duplicate', 'duplicates'],
  paginate: ['paginate', 'pagination', 'page', 'pages'],
};

// Bracketed prefixes that are not engines. Excluded from query engine
// detection because they are common English words or account/platform
// categories. Without this, "no_cache is being ignored" detects "cache"
// as an engine and penalizes every real engine issue.
// Derived by reading data/prefixes.txt. This is the single source of truth;
// rerun.mjs imports it rather than keeping its own copy.
// NOTE: entries here must be written in normalizePrefix's output form, which
// has punctuation replaced by spaces. So "UI/UX" is listed as "ui ux".
export const NON_ENGINE_PREFIXES = new Set([
  'new',
  'new feature',
  'team',
  'account',
  'accounts',
  'serpapi account',
  'billing',
  'playground',
  'playground ux',
  'documentation',
  'documentation pagination',
  'ui',
  'ui ux',
  'ux',
  'dashboard',
  'user dashboard',
  'general',
  'general json response',
  'searches page',
  'cache',
  'api authentication',
  'api wrapper',
  'recaptcha',
  'blog',
  'mobile tablet',
  'library',
]);

export const DATA_PATH = path.join(process.cwd(), 'data', 'issues.json');
export const PREFIXES_PATH = path.join(process.cwd(), 'data', 'prefixes.txt');

// ---- Tokenization -------------------------------------------------------
export function tokenizeRaw(text) {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

export function tokenizeFiltered(text) {
  return tokenizeRaw(text).filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

export function expandSynonyms(terms) {
  const expanded = new Set();
  const expansions = [];

  for (const term of terms) {
    if (SYNONYMS[term]) {
      expansions.push({ term, into: SYNONYMS[term] });
      for (const syn of SYNONYMS[term]) expanded.add(syn);
    } else {
      expanded.add(term);
    }
  }

  return { expandedTerms: [...expanded], expansions };
}

// ---- Engine prefix handling -------------------------------------------------------
// Punctuation is replaced by spaces using the same character class as
// tokenizeRaw, and this matters more than it looks.
//
// The bug it fixes: engine detection compares TOKENS, while the scoring
// multiplier compares the normalized STRING. When those two disagreed, a
// punctuated prefix fell into the gap. "[Yahoo! Search API]" normalized to
// "yahoo! search" while "[Yahoo Search API]" normalized to "yahoo search", so
// scoring treated them as different engines. Detection tokenizes, which strips
// the exclamation mark, so the query "Yahoo search" matched the punctuated
// entry, and it won the longest-string tie-break. The result: the single
// [Yahoo! Search API] issue ranked first and all fifteen real Yahoo Search
// issues were penalized as mismatches.
//
// Normalizing through the tokenizer's own character class means the two
// functions can no longer disagree about what a name is.
export function normalizePrefix(text) {
  let s = (text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (s.endsWith(' api')) s = s.slice(0, -4);
  return s;
}

export function extractTitlePrefix(title) {
  const match = (title || '').trim().match(/^\[([^\]]+)\]/);
  return match ? match[1] : null;
}

// The engine catalog is required evidence for engine-aware matching. A missing,
// unreadable, or unusable catalog is a system failure, never an empty catalog:
// returning [] here once let matching run with engine detection and the engine
// multiplier silently switched off. The message names the fixed relative path
// and the error code only, and the catalog is never rebuilt or replaced here.
export const ENGINE_CATALOG_DISPLAY_PATH = 'data/prefixes.txt';

export class EngineCatalogUnavailableError extends Error {
  constructor(reason) {
    super(
      `engine catalog unavailable: ${ENGINE_CATALOG_DISPLAY_PATH} ${reason}. ` +
        'Engine-aware matching cannot run without it, so nothing was matched or recorded. ' +
        'Regenerate it from the local corpus with: node scripts/inspect-corpus.mjs ' +
        '(run node scripts/fetch-issues.mjs first if data/issues.json is missing)'
    );
    this.name = 'EngineCatalogUnavailableError';
  }
}

// ---- Engine catalog derivation, identity, and corpus check ----------------
// data/prefixes.txt is derived from the corpus titles by inspect-corpus.mjs,
// which calls deriveCatalogText so the writer and the check below share one
// rule. Matching consumes only the ordered normalized vocabulary parsed from
// the catalog, so that vocabulary is what gets compared and hashed. Raw catalog
// files with different counts, or from different corpus generations, can
// produce the same vocabulary; equal vocabularies are functionally equivalent
// for matching, which is all the check claims. It never proves which corpus a
// catalog file was generated from.
export const ENGINE_CATALOG_PROVENANCE_CONTRACT = 'engine_catalog_provenance_v1';
export const ENGINE_CATALOG_DERIVATION_RULE = 'title_prefix_catalog_v1';
const ENGINE_VOCABULARY_DOMAIN = 'SupportLoop:engine_vocabulary:v1\0';

// Bracketed title prefixes with their counts, most frequent first. The sort is
// stable, so equal counts keep their first-occurrence order in the corpus.
export function deriveCatalogEntries(issues) {
  const counts = new Map();
  for (const issue of issues) {
    const match = (issue.title || '').trim().match(/^\[([^\]]+)\]/);
    if (match) {
      const prefix = match[1];
      counts.set(prefix, (counts.get(prefix) || 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

export function deriveCatalogText(issues) {
  const lines = deriveCatalogEntries(issues)
    .map(([prefix, count]) => `${count}\t${prefix}`)
    .join('\n');
  return lines + (lines ? '\n' : '');
}

function parseCatalogVocabulary(raw) {
  const seen = new Map(); // normalized -> tokens
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx === -1) continue;
    const prefix = line.slice(tabIdx + 1);
    const normalized = normalizePrefix(prefix);
    if (!normalized) continue;
    if (NON_ENGINE_PREFIXES.has(normalized)) continue;
    if (!seen.has(normalized)) {
      seen.set(normalized, tokenizeRaw(normalized));
    }
  }

  // Longest token sequence first, then longest string, so the greediest
  // match is checked first when detecting an engine in free text.
  return [...seen.entries()]
    .map(([normalized, tokens]) => ({ normalized, tokens }))
    .sort((a, b) => b.tokens.length - a.tokens.length || b.normalized.length - a.normalized.length);
}

// Individual blank, malformed, or non-engine lines are still skipped, but a
// catalog with no usable engine entry at all cannot support engine-aware
// matching and is refused.
export function parseCatalogText(raw) {
  const engines = parseCatalogVocabulary(raw);
  if (engines.length === 0) {
    throw new EngineCatalogUnavailableError('contains no usable engine prefix entries');
  }
  return engines;
}

// SHA-256 of a domain separator followed by the JSON array of normalized
// engine strings in matching order. Normalized strings contain only [a-z0-9]
// and single spaces, so this serialization is unambiguous.
export function engineVocabularySha256(engines) {
  return createHash('sha256')
    .update(`${ENGINE_VOCABULARY_DOMAIN}${JSON.stringify(engines.map((e) => e.normalized))}`, 'utf8')
    .digest('hex');
}

// Reads the catalog once as bytes. The file hash, the strict UTF-8 decoding,
// and the parsed vocabulary all come from that one read. Any byte-order mark
// is kept in the text, as the previous utf8 read kept it.
export async function loadEngineCatalog(catalogPath = PREFIXES_PATH) {
  let bytes;
  try {
    bytes = await readFile(catalogPath);
  } catch (err) {
    throw new EngineCatalogUnavailableError(
      `could not be read (${typeof err?.code === 'string' ? err.code : 'read error'})`
    );
  }
  let raw;
  try {
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new EngineCatalogUnavailableError('is not valid UTF-8');
  }
  const engines = parseCatalogText(raw);
  return {
    engines,
    fileSha256: createHash('sha256').update(bytes).digest('hex'),
    engineEntriesSha256: engineVocabularySha256(engines),
    engineEntryCount: engines.length,
  };
}

export async function loadKnownEngines(catalogPath = PREFIXES_PATH) {
  return (await loadEngineCatalog(catalogPath)).engines;
}

// Fails closed unless the loaded catalog's ordered vocabulary equals the
// vocabulary derived from the corpus snapshot already in memory.
export function assertCatalogMatchesCorpus(catalog, issues) {
  const derived = parseCatalogVocabulary(deriveCatalogText(issues)).map((e) => e.normalized);
  const loaded = catalog.engines.map((e) => e.normalized);
  const equal =
    derived.length === loaded.length && derived.every((value, index) => value === loaded[index]);
  if (!equal) {
    throw new EngineCatalogUnavailableError(
      'does not match the engine vocabulary derived from the corpus being ranked'
    );
  }
}

export function engineCatalogIntakeProvenance(catalog) {
  return {
    contract: ENGINE_CATALOG_PROVENANCE_CONTRACT,
    fileSha256: catalog.fileSha256,
    engineEntriesSha256: catalog.engineEntriesSha256,
    engineEntryCount: catalog.engineEntryCount,
  };
}

// checkedAgainstCorpusSha256 records that assertCatalogMatchesCorpus passed
// against that corpus snapshot, not that the catalog file was generated from it.
export function engineCatalogMatchingProvenance(catalog, corpusSha256) {
  return {
    ...engineCatalogIntakeProvenance(catalog),
    derivationRule: ENGINE_CATALOG_DERIVATION_RULE,
    checkedAgainstCorpusSha256: corpusSha256,
  };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const INTAKE_PROVENANCE_KEYS = ['contract', 'engineEntriesSha256', 'engineEntryCount', 'fileSha256'].sort();
const MATCHING_PROVENANCE_KEYS = [
  ...INTAKE_PROVENANCE_KEYS,
  'checkedAgainstCorpusSha256',
  'derivationRule',
].sort();

// Shape check for a persisted engineCatalog record. Absence is handled by the
// caller; a present record must have exactly the approved shape.
export function assertEngineCatalogProvenanceShape(value, kind, label) {
  const keys = kind === 'issue_matching' ? MATCHING_PROVENANCE_KEYS : INTAKE_PROVENANCE_KEYS;
  if (
    value === null || typeof value !== 'object' || Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new Error(`${label} must be a plain object`);
  }
  const actual = Object.keys(value).sort();
  if (actual.length !== keys.length || actual.some((key, i) => key !== keys[i])) {
    throw new Error(`${label} does not have the approved engine_catalog_provenance_v1 fields`);
  }
  if (value.contract !== ENGINE_CATALOG_PROVENANCE_CONTRACT) {
    throw new Error(`${label}.contract is not ${ENGINE_CATALOG_PROVENANCE_CONTRACT}`);
  }
  for (const field of ['fileSha256', 'engineEntriesSha256']) {
    if (typeof value[field] !== 'string' || !SHA256_HEX.test(value[field])) {
      throw new Error(`${label}.${field} must be a lowercase SHA-256`);
    }
  }
  // This field records the length of an actual JavaScript array.
  if (!Number.isSafeInteger(value.engineEntryCount) ||
      value.engineEntryCount < 1 || value.engineEntryCount > 0xffffffff) {
    throw new Error(`${label}.engineEntryCount must be a positive integer within array length limits`);
  }
  if (kind === 'issue_matching') {
    if (value.derivationRule !== ENGINE_CATALOG_DERIVATION_RULE) {
      throw new Error(`${label}.derivationRule is not ${ENGINE_CATALOG_DERIVATION_RULE}`);
    }
    if (typeof value.checkedAgainstCorpusSha256 !== 'string' || !SHA256_HEX.test(value.checkedAgainstCorpusSha256)) {
      throw new Error(`${label}.checkedAgainstCorpusSha256 must be a lowercase SHA-256`);
    }
  }
}

export function containsSequence(haystack, needle) {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    let ok = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// Known limitation: returns a single engine. A query naming two engines
// resolves to whichever sorts first (most tokens, then longest string).
// Documented rather than fixed.
export function detectEngineInQuery(queryText, knownEngines) {
  const queryTokens = tokenizeRaw(queryText);
  for (const engine of knownEngines) {
    if (containsSequence(queryTokens, engine.tokens)) {
      return engine.normalized;
    }
  }
  return null;
}

// ---- Index building -------------------------------------------------------
export function buildIndex(issues) {
  const docs = issues.map((issue) => {
    const titleTokens = tokenizeFiltered(issue.title);
    const bodyTokens = tokenizeFiltered(issue.body);

    // Combined pseudo-document: title tokens repeated TITLE_WEIGHT times,
    // so both term frequency and document length reflect the weighting.
    const combined = [];
    for (let i = 0; i < TITLE_WEIGHT; i += 1) combined.push(...titleTokens);
    combined.push(...bodyTokens);

    const tf = new Map();
    for (const tok of combined) {
      tf.set(tok, (tf.get(tok) || 0) + 1);
    }

    const rawPrefix = extractTitlePrefix(issue.title);
    const engine = rawPrefix ? normalizePrefix(rawPrefix) : null;

    return { issue, tf, length: combined.length, engine };
  });

  const avgdl = docs.reduce((sum, d) => sum + d.length, 0) / (docs.length || 1);

  const df = new Map();
  for (const d of docs) {
    for (const term of d.tf.keys()) {
      df.set(term, (df.get(term) || 0) + 1);
    }
  }

  const N = docs.length;
  const idf = new Map();
  for (const [term, freq] of df) {
    idf.set(term, Math.log((N - freq + 0.5) / (freq + 0.5) + 1));
  }

  return { docs, df, idf, avgdl, N };
}

// ---- Scoring -------------------------------------------------------
export function scoreDoc(doc, queryTerms, idx) {
  const termContributions = [];
  let total = 0;

  for (const term of queryTerms) {
    const tf = doc.tf.get(term) || 0;
    if (tf === 0) continue;

    const termIdf = idx.idf.get(term) || 0;
    const denom = tf + K1 * (1 - B + B * (doc.length / idx.avgdl));
    const contribution = termIdf * ((tf * (K1 + 1)) / denom);

    total += contribution;
    termContributions.push({ term, contribution });
  }

  termContributions.sort((a, b) => b.contribution - a.contribution);
  return { total, termContributions };
}

export function engineMultiplier(docEngine, queryEngine) {
  if (queryEngine === null) return 1;
  if (docEngine === null) return 1;
  if (docEngine === queryEngine) return ENGINE_MATCH_BOOST;

  // Parent and child of the same surface: "ebay" vs "ebay search",
  // "home depot" vs "home depot product". The repo titles the same surface
  // at different levels of precision, so these are related and get neither
  // boost nor penalty. The trailing space keeps the test on a token
  // boundary, so "google" never matches "googlebot".
  // Siblings ("ebay search" vs "ebay product") stay penalized: those are
  // genuinely different endpoints.
  if (
    docEngine.startsWith(`${queryEngine} `) ||
    queryEngine.startsWith(`${docEngine} `)
  ) {
    return 1;
  }

  return ENGINE_MISMATCH_PENALTY;
}

export function search(
  idx,
  queryText,
  knownEngines,
  { queryEngineOverride = undefined } = {}
) {
  const filteredTerms = tokenizeFiltered(queryText);
  const uniqueFiltered = [...new Set(filteredTerms)];
  const { expandedTerms, expansions } = expandSynonyms(uniqueFiltered);

  const detectedQueryEngine = detectEngineInQuery(queryText, knownEngines);
  const queryEngine =
    queryEngineOverride === undefined
      ? detectedQueryEngine
      : queryEngineOverride;

  // Build one evidence-filtered candidate pool, then expose two views of it:
  //   preMultiplierResults -> raw BM25 order, used by confidence Signal 4
  //   results              -> production order after engine-aware scoring
  //
  // Signal 4 deliberately observes the raw ranking so engine consistency is
  // independent evidence rather than a property created by the multiplier.
  const scored = idx.docs
    .map((doc) => {
      const { total: rawScore, termContributions } = scoreDoc(doc, expandedTerms, idx);
      return { doc, rawScore, termContributions };
    })
    .filter((r) => r.rawScore > 0)
    .filter((r) => {
      // Drop results whose evidence rests on exactly one distinct query
      // term, unless that term's own contribution clears the floor.
      if (r.termContributions.length === 1) {
        return r.termContributions[0].contribution > SINGLE_TERM_FLOOR;
      }
      return true;
    })
    .map((r) => {
      const multiplier = engineMultiplier(r.doc.engine, queryEngine);
      return { ...r, multiplier, finalScore: r.rawScore * multiplier };
    });

  const preMultiplierResults = [...scored]
    .sort((a, b) => b.rawScore - a.rawScore)
    .slice(0, TOP_RESULTS);

  const results = [...scored]
    .sort((a, b) => b.finalScore - a.finalScore)
    .slice(0, TOP_RESULTS);

  return {
    results,
    preMultiplierResults,
    queryTerms: expandedTerms,
    expansions,
    queryEngine,
    detectedQueryEngine,
  };
}

// ---- Reporting -------------------------------------------------------
export function daysBetween(fromDateStr, toDate) {
  const from = new Date(fromDateStr);
  return (toDate.getTime() - from.getTime()) / (1000 * 60 * 60 * 24);
}

function printResults(results, now) {
  results.forEach(({ doc, rawScore, multiplier, finalScore, termContributions }, i) => {
    const issue = doc.issue;
    const age = daysBetween(issue.created_at, now);
    const sinceUpdate = daysBetween(issue.updated_at, now);

    console.log(`\n${i + 1}. #${issue.number}  score ${finalScore.toFixed(2)}`);
    console.log(`   ${issue.title}`);
    console.log(`   labels: ${(issue.labels || []).join(', ') || '(none)'}`);
    console.log(
      `   age: ${age.toFixed(1)}d, updated: ${sinceUpdate.toFixed(1)}d ago, comments: ${issue.comments}`
    );
    console.log(`   ${issue.html_url}`);
    console.log(
      `   raw BM25: ${rawScore.toFixed(2)}  x multiplier ${multiplier.toFixed(2)}  = final ${finalScore.toFixed(2)}`
    );

    const topTerms = termContributions.slice(0, TOP_TERMS_PER_RESULT);
    const termLine = topTerms.map((t) => `${t.term}: ${t.contribution.toFixed(2)}`).join('  ');
    console.log(`   top terms: ${termLine || '(none)'}`);
  });
}

function printQueryDiagnostics(queryText, idx, queryTerms, expansions, queryEngine) {
  const rawTokens = tokenizeRaw(queryText);
  const stopwordsDropped = [...new Set(rawTokens.filter((t) => STOPWORDS.has(t)))];
  const zeroDocTerms = queryTerms.filter((t) => !idx.df.has(t));

  console.log('\n---');
  console.log(`Detected engine: ${queryEngine === null ? 'none detected' : queryEngine}`);
  console.log(
    `Query tokens dropped as stopwords: ${stopwordsDropped.length ? stopwordsDropped.join(', ') : '(none)'}`
  );
  if (expansions.length === 0) {
    console.log('Query tokens expanded via synonyms: (none)');
  } else {
    console.log('Query tokens expanded via synonyms:');
    for (const e of expansions) {
      console.log(`  ${e.term} -> ${e.into.join(', ')}`);
    }
  }
  console.log(
    `Query tokens matching zero documents: ${zeroDocTerms.length ? zeroDocTerms.join(', ') : '(none)'}`
  );
}

// ---- Main -------------------------------------------------------
async function main() {
  const queryText = process.argv.slice(2).join(' ').trim();

  if (!queryText) {
    console.error('Usage: node scripts/match.mjs "customer complaint text"');
    process.exit(1);
  }

  const raw = await readFile(DATA_PATH, 'utf8');
  const issues = JSON.parse(raw);

  const idx = buildIndex(issues);
  const catalog = await loadEngineCatalog();
  assertCatalogMatchesCorpus(catalog, issues);
  const knownEngines = catalog.engines;

  const { results, queryTerms, expansions, queryEngine } = search(idx, queryText, knownEngines);
  const now = new Date();

  console.log(`Query: "${queryText}"`);

  if (results.length === 0) {
    console.log('\nNo issues matched this query above a score of 0.');
  } else {
    console.log(`\nTop ${results.length} matches:`);
    printResults(results, now);
  }

  printQueryDiagnostics(queryText, idx, queryTerms, expansions, queryEngine);
}

// Only run the CLI when this file is executed directly, not when imported
// by verdict.mjs. pathToFileURL handles paths with spaces or unusual
// characters, which naive string concatenation does not.
const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  main().catch((err) => {
    console.error('Fatal error:', err.message || err);
    process.exit(1);
  });
}