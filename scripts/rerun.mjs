#!/usr/bin/env node
// scripts/rerun.mjs
// LIVE RE-RUN: runs a reported search again and shows what came back, and when.
//
// Two sources of a search, both handled by the same code path:
//   1. the playground link attached to the matched issue
//   2. a playground link supplied by the customer
// When both ran, two comparisons follow, and they answer different questions:
//   parameters  -> did the customer run the same request that was reported
//   response    -> did the platform behave the same way
//
// When both searches share a cache key their parameters are identical, which
// makes them one search rather than two. One search has one stored response,
// so the response comparison is skipped instead of being run against itself.
// Reporting "identical" there would be an observation about our own cache.
//
// This is deliberately a smaller claim than "reproduces the bug". A tool cannot
// reproduce an arbitrary bug. It can re-run a reported search and show what
// came back. 479 of 943 issues carry a playground link, so that path exists
// for about half the queue.
//
// Usage:
//   node --env-file=.env.local scripts/rerun.mjs "customer complaint text"
//   node --env-file=.env.local scripts/rerun.mjs "complaint" --link "https://serpapi.com/playground?..."

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import {
  buildIndex,
  search,
  assertCatalogMatchesCorpus,
  loadEngineCatalog,
  DATA_PATH,
  NON_ENGINE_PREFIXES,
} from './match.mjs';

// ---- Tunable constants -----------------------------------------------

// Hard cap enforced in code, not a promise in a README. The Starter plan is
// 1000 searches a month. This tool may spend 200 of them. Everything else on
// the account stays available for manual testing and for the demo.
//
// One invocation sends at most two requests: one for the issue's reported
// search and one for a customer-supplied link, and only when neither is
// cached. Never a loop, never pagination, never a retry.
//
// The ledger increments before the request is sent, so a failed request still
// counts here while SerpApi does not bill it. That error runs in the safe
// direction: the cap trips early rather than late.
export const MONTHLY_SEARCH_BUDGET = 200;

// A cached result stops describing current behaviour as it ages. Past this age
// a local cache entry is re-run rather than served. Committed fixtures are
// exempt, because their job is to demonstrate the feature with no key and no
// budget, and their retrieval date is printed every time.
export const CACHE_MAX_AGE_DAYS = 7;

// Playground links with no engine parameter are Google Search. Verified
// against the corpus: 140 of 479 links omit it, and the playground's own
// default is google.
export const DEFAULT_ENGINE = 'google';

// Parameters removed before the request is sent.
//   api_key   a third party pasted their own key into a public issue. Never
//             reuse someone else's key. Ours is injected from .env.local.
//   newPara   a playground interface parameter. Not an API parameter.
//   no_cache  forces SerpApi to bypass its own cache, which costs a search
//             credit every time. The cache expires after an hour, so for an
//             issue filed months ago there is nothing of ours cached to
//             bypass. Stripping it saves budget and changes no result.
export const STRIPPED_PARAMS = ['api_key', 'newPara', 'no_cache'];

export const SEARCH_ENDPOINT = 'https://serpapi.com/search.json';
export const REQUEST_TIMEOUT_MS = 30000;

export const CACHE_DIR = path.join(process.cwd(), 'data', 'cache');
export const FIXTURE_DIR = path.join(process.cwd(), 'fixtures');
export const BUDGET_PATH = path.join(process.cwd(), 'data', 'budget.json');

export const SOURCE_LIVE = 'live request';
export const SOURCE_CACHE = 'local cache';
export const SOURCE_FIXTURE = 'committed fixture';

// The four states. Fixed set, no others. These are machine values: they go
// into the investigation record unchanged and never vary by path.
export const STATE_RERAN = 'reran';
export const STATE_NO_SEARCH = 'no_search';
export const STATE_NOT_REPRODUCIBLE = 'not_reproducible';
export const STATE_FAILED = 'failed';

// What each state is called on screen. Separated from the state itself
// because the sentence has to name whose search ran, while the machine value
// must stay one of exactly four. Printing "Re-ran the reported search" over
// the customer's own search was a defect of exactly that kind.
export const STATE_LABELS = {
  [STATE_NO_SEARCH]: 'No reported search to re-run',
  [STATE_NOT_REPRODUCIBLE]: 'Not reproducible by design',
  [STATE_FAILED]: 'Search failed',
};

export const RERAN_LABEL_ISSUE = 'Re-ran the reported search';
export const RERAN_LABEL_CUSTOMER = 'Re-ran the search you supplied';

// ---- Link extraction -------------------------------------------------------

// Matches a playground URL and stops at whitespace or any character that
// commonly closes a markdown link, a code span, or an HTML attribute.
// Verified against real corpus bodies, which wrap links three ways:
//   [Playground](url)      markdown, most common
//   Playground:\nurl       bare on its own line
//   ... | [Playground 1](url) | [Playground 2](url)     multiple per issue
const PLAYGROUND_LINK = /https?:\/\/(?:www\.)?serpapi\.com\/playground[^\s)\]`"'<>]*/g;

export function extractPlaygroundLinks(body) {
  const found = (body || '').match(PLAYGROUND_LINK) || [];
  // Trailing sentence punctuation is not part of the URL.
  return found.map((u) => u.replace(/[.,;:]+$/, ''));
}

// Splits a playground URL into the engine and the parameters we will send,
// and reports what was removed so the tool can say so out loud.
export function parsePlaygroundUrl(rawUrl) {
  const url = new URL(rawUrl);
  const params = {};
  const stripped = [];

  for (const [key, value] of url.searchParams.entries()) {
    if (STRIPPED_PARAMS.includes(key)) {
      stripped.push(key);
      continue;
    }
    params[key] = value;
  }

  const engine = params.engine || DEFAULT_ENGINE;
  const engineWasImplicit = !params.engine;
  params.engine = engine;

  return { engine, params, stripped, engineWasImplicit };
}

// Cache key. Parameters sorted so ordering never produces a second entry for
// the same search. The API key is not in params and so is never hashed.
//
// The key doubles as an identity test for two searches. Two links that parse
// to the same parameters produce the same key, and that is the whole of what
// "the same search" means here.
export function cacheKey(params) {
  const canonical = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
  return createHash('sha256').update(canonical).digest('hex');
}

// Deterministic comparison of two parsed parameter sets. Answers "is the
// customer running the search that was reported", which needs no judgment.
export function compareParams(a, b) {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const onlyInFirst = [];
  const onlyInSecond = [];
  const differing = [];

  for (const k of keys) {
    const inA = Object.prototype.hasOwnProperty.call(a, k);
    const inB = Object.prototype.hasOwnProperty.call(b, k);
    if (inA && !inB) onlyInFirst.push(`${k}=${a[k]}`);
    else if (inB && !inA) onlyInSecond.push(`${k}=${b[k]}`);
    else if (a[k] !== b[k]) differing.push({ key: k, first: a[k], second: b[k] });
  }

  return {
    identical: onlyInFirst.length === 0 && onlyInSecond.length === 0 && differing.length === 0,
    onlyInFirst,
    onlyInSecond,
    differing,
  };
}

// ---- Response shape -------------------------------------------------------

// The structural fingerprint of a response: which top-level result arrays came
// back and how many entries each held. Nothing here is interpreted. Two
// searches returning different arrays is an observation, and what it means is
// the CSE's call.
export function resultShape(payload) {
  const r = payload?.result ?? payload;
  if (!r || typeof r !== 'object') return {};
  const shape = {};
  for (const [k, v] of Object.entries(r)) {
    if (Array.isArray(v) && v.length > 0) shape[k] = v.length;
  }
  return shape;
}

// Compares two response shapes. The parameter comparison asks whether the same
// request was sent. This asks whether the platform behaved the same way, which
// is a different question and can be the more informative one.
//
// It is only meaningful when the two requests are different. Two identical
// requests resolve to one cache entry, and comparing that entry with itself
// says nothing about SerpApi. printCustomerRerun guards for that case.
export function compareResultShapes(a, b) {
  const shapeA = resultShape(a);
  const shapeB = resultShape(b);
  const keys = [...new Set([...Object.keys(shapeA), ...Object.keys(shapeB)])].sort();

  const onlyInFirst = [];
  const onlyInSecond = [];
  const differingCounts = [];

  for (const k of keys) {
    const inA = Object.prototype.hasOwnProperty.call(shapeA, k);
    const inB = Object.prototype.hasOwnProperty.call(shapeB, k);
    if (inA && !inB) onlyInFirst.push({ key: k, count: shapeA[k] });
    else if (inB && !inA) onlyInSecond.push({ key: k, count: shapeB[k] });
    else if (shapeA[k] !== shapeB[k]) {
      differingCounts.push({ key: k, first: shapeA[k], second: shapeB[k] });
    }
  }

  return {
    identical:
      onlyInFirst.length === 0 && onlyInSecond.length === 0 && differingCounts.length === 0,
    shapeA,
    shapeB,
    onlyInFirst,
    onlyInSecond,
    differingCounts,
  };
}

// ---- Cache and fixtures -------------------------------------------------------

export function ageInDays(isoString, now) {
  if (!isoString) return null;
  const then = new Date(isoString);
  if (Number.isNaN(then.getTime())) return null;
  return (now.getTime() - then.getTime()) / (1000 * 60 * 60 * 24);
}

// Lookup order: the local cache first, then the committed fixtures directory.
// The fixture path is what makes the feature demonstrate on a fresh clone with
// no key and no remaining budget.
async function readFromStore(key) {
  const dirs = [
    { dir: CACHE_DIR, source: SOURCE_CACHE },
    { dir: FIXTURE_DIR, source: SOURCE_FIXTURE },
  ];

  for (const { dir, source } of dirs) {
    try {
      const raw = await readFile(path.join(dir, `${key}.json`), 'utf8');
      return { payload: JSON.parse(raw), source };
    } catch {
      // Not present in this directory. Try the next one.
    }
  }
  return null;
}

async function writeToCache(key, payload) {
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(path.join(CACHE_DIR, `${key}.json`), JSON.stringify(payload, null, 2));
}

// ---- Budget ledger -------------------------------------------------------

function currentMonthKey(now) {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function readBudget() {
  try {
    return JSON.parse(await readFile(BUDGET_PATH, 'utf8'));
  } catch {
    return {};
  }
}

async function spendOne(now) {
  const ledger = await readBudget();
  const month = currentMonthKey(now);
  const used = ledger[month] || 0;

  if (used >= MONTHLY_SEARCH_BUDGET) {
    return { allowed: false, used, remaining: 0 };
  }

  ledger[month] = used + 1;
  await mkdir(path.dirname(BUDGET_PATH), { recursive: true });
  await writeFile(BUDGET_PATH, JSON.stringify(ledger, null, 2));
  return { allowed: true, used: used + 1, remaining: MONTHLY_SEARCH_BUDGET - (used + 1) };
}

// ---- Reproducibility -------------------------------------------------------
// Exported for direct audit/testing; rerunForIssue below is the runtime consumer.
//
// The block is called LIVE RE-RUN and the question it answers is whether there
// is a search to run. Both conditions below are about genuine impossibility:
// there is no engine to send the request to. Nothing else belongs here.
//
// A type-label condition used to sit here as well, blocking every
// "type: feature" issue. It was removed because it gated an investigation on
// classification metadata rather than on runnable evidence. A label is somebody's
// filing decision. Whether the body carries an executable search is observable.
//
// Measured before the change against the 943-issue corpus:
//   259 issues changed state. 155 became eligible for a rerun, 104 moved to
//   no_search because they carry no playground link.
//   Of the 155, 151 (97.4%) carry a first link with parameters beyond engine.
//   The remaining 4 have an engine-only first link.
//   165 "type: feature" issues stayed blocked because the existing prefix
//   conditions still returned a not-reproducible reason after the label was
//   removed.
//
// The issue argument is retained in the signature although it is now unused.
// rerunForIssue passes both arguments, and the parameter is the natural place
// for any future condition that reads the issue body rather than its prefix.
export function notReproducibleReason(issue, docEngine) {
  if (docEngine === null) {
    return 'issue has no engine prefix';
  }
  if (NON_ENGINE_PREFIXES.has(docEngine)) {
    return `prefix "${docEngine}" is an account or platform category, not an engine`;
  }
  return null;
}

// ---- The search itself -------------------------------------------------------

async function callSerpApi(params, apiKey) {
  const url = new URL(SEARCH_ENDPOINT);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('api_key', apiKey);

  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const text = await res.text();

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: `response was not JSON (HTTP ${res.status})` };
  }

  // SerpApi reports its own errors in the body, so an HTTP 200 is not enough.
  if (json.error) {
    return { ok: false, reason: json.error, body: json };
  }
  if (!res.ok) {
    return { ok: false, reason: `HTTP ${res.status}`, body: json };
  }
  return { ok: true, body: json };
}

// Parse, check the cache, check the budget, send at most one request.
// Shared by the issue path and the customer path so the two can never diverge
// in how they strip parameters, key the cache, or spend budget.
//
// Every outcome that got as far as parsing carries its cacheKey. That key is
// what lets the caller tell one search from two.
export async function runSearchFromLink(
  link,
  { apiKey, now = new Date(), sourceIssue = null, reranLabel = RERAN_LABEL_ISSUE } = {}
) {
  let parsed;
  try {
    parsed = parsePlaygroundUrl(link);
  } catch (err) {
    return {
      state: STATE_FAILED,
      stateLabel: STATE_LABELS[STATE_FAILED],
      reason: `could not parse the playground link: ${err.message}`,
      link,
    };
  }

  const key = cacheKey(parsed.params);
  const base = { link, parsed, cacheKey: key };
  const stored = await readFromStore(key);
  const storedAge = stored ? ageInDays(stored.payload?.retrievedAt, now) : null;
  const storedIsUsable =
    stored &&
    (stored.source === SOURCE_FIXTURE || storedAge === null || storedAge <= CACHE_MAX_AGE_DAYS);

  if (storedIsUsable) {
    return {
      ...base,
      state: STATE_RERAN,
      stateLabel: reranLabel,
      servedFrom: stored.source,
      retrievedAt: stored.payload?.retrievedAt ?? null,
      ageDays: storedAge,
      result: stored.payload,
    };
  }

  // Past this point either nothing is stored, or what is stored is too old to
  // describe current behaviour. Serving a stale entry is still better than
  // reporting a failure, so it is the fallback whenever the live path cannot
  // run, and it is always labelled as stale.
  const staleFallback = (whyNotRefreshed) => ({
    ...base,
    state: STATE_RERAN,
    stateLabel: reranLabel,
    servedFrom: `${SOURCE_CACHE} (stale)`,
    retrievedAt: stored.payload?.retrievedAt ?? null,
    ageDays: storedAge,
    staleNote: `cache entry is ${storedAge === null ? 'of unknown age' : `${storedAge.toFixed(1)} days old`} and was not refreshed: ${whyNotRefreshed}`,
    result: stored.payload,
  });

  const failed = (reason, extra = {}) => ({
    ...base,
    state: STATE_FAILED,
    stateLabel: STATE_LABELS[STATE_FAILED],
    reason,
    ...extra,
  });

  if (!apiKey) {
    const why = 'no SERPAPI_KEY available';
    if (stored) return staleFallback(why);
    return failed(`${why} and nothing cached for these parameters`);
  }

  const budget = await spendOne(now);
  if (!budget.allowed) {
    const why = `monthly budget cap of ${MONTHLY_SEARCH_BUDGET} searches reached`;
    if (stored) return staleFallback(why);
    return failed(`${why} and nothing cached for these parameters`);
  }

  const called = await callSerpApi(parsed.params, apiKey);
  if (!called.ok) {
    if (stored) return staleFallback(`the request failed: ${called.reason}`);
    return failed(called.reason, { budget });
  }

  const payload = {
    sourceIssue,
    sourceLink: link,
    engine: parsed.engine,
    params: parsed.params,
    retrievedAt: now.toISOString(),
    result: called.body,
  };
  await writeToCache(key, payload);

  return {
    ...base,
    state: STATE_RERAN,
    stateLabel: reranLabel,
    servedFrom: SOURCE_LIVE,
    retrievedAt: payload.retrievedAt,
    ageDays: 0,
    budget,
    result: payload,
  };
}

// The issue path: is there a search to run, and if so run the first one.
export async function rerunForIssue(issue, docEngine, { apiKey, now = new Date() } = {}) {
  const blocked = notReproducibleReason(issue, docEngine);
  if (blocked) {
    return {
      state: STATE_NOT_REPRODUCIBLE,
      stateLabel: STATE_LABELS[STATE_NOT_REPRODUCIBLE],
      reason: blocked,
    };
  }

  const links = extractPlaygroundLinks(issue.body);
  if (links.length === 0) {
    return {
      state: STATE_NO_SEARCH,
      stateLabel: STATE_LABELS[STATE_NO_SEARCH],
      reason: 'no playground link found in the issue body',
    };
  }

  const outcome = await runSearchFromLink(links[0], {
    apiKey,
    now,
    sourceIssue: issue.number,
    reranLabel: RERAN_LABEL_ISSUE,
  });
  return { ...outcome, linkCount: links.length };
}

// The customer path. Same machinery, different link. This is the consumer that
// makes it legitimate for intake to ask for a playground URL at all: without
// it, the question would be collecting evidence nothing uses.
export async function rerunCustomerLink(link, { apiKey, now = new Date() } = {}) {
  if (!link) {
    return {
      state: STATE_NO_SEARCH,
      stateLabel: 'No search supplied by the customer',
      reason: 'no playground link supplied by the customer',
    };
  }
  return runSearchFromLink(link, { apiKey, now, reranLabel: RERAN_LABEL_CUSTOMER });
}

// ---- Printing -------------------------------------------------------

// A short factual summary of what came back. It reports counts and any error
// SerpApi itself returned. It does not judge whether the bug still exists,
// because that is the Customer Success Engineer's call.
function summariseResult(body) {
  const lines = [];
  const r = body?.result ?? body;
  const meta = r?.search_metadata || {};
  const info = r?.search_information || {};

  if (meta.status) lines.push(`SerpApi status: ${meta.status}`);
  if (meta.created_at) lines.push(`search run at: ${meta.created_at}`);
  if (info.total_results !== undefined) lines.push(`total results reported: ${info.total_results}`);

  const shape = resultShape(body);
  const keys = Object.keys(shape);
  if (keys.length) {
    lines.push('result arrays returned:');
    for (const k of keys.slice(0, 8)) lines.push(`  ${k}: ${shape[k]}`);
  } else {
    lines.push('no populated result arrays in the response');
  }
  return lines;
}

// How long ago a result was retrieved, at the coarsest unit that still tells
// the truth. "just now" once meant anything under a day, so an entry pulled at
// 07:21 still read as "just now" at 12:29. Each rung below is a claim the
// timestamp actually supports. A live run has an age of zero and keeps
// "just now", which is accurate. Clock skew produces a negative age and lands
// in the same rung, which errs toward saying less.
function describeAge(outcome) {
  if (!outcome.retrievedAt) return 'at an unrecorded time';
  if (outcome.ageDays === null || outcome.ageDays === undefined) {
    return `on ${outcome.retrievedAt}`;
  }

  const days = outcome.ageDays;
  const hours = days * 24;
  const minutes = hours * 60;

  if (minutes < 1) {
    return `just now (${outcome.retrievedAt})`;
  }
  if (minutes < 60) {
    const whole = Math.round(minutes);
    return `${whole} minute${whole === 1 ? '' : 's'} ago (${outcome.retrievedAt})`;
  }
  if (hours < 24) {
    return `${hours.toFixed(1)} hours ago (${outcome.retrievedAt})`;
  }
  return `${days.toFixed(1)} days ago (${outcome.retrievedAt})`;
}

function printOutcomeBody(outcome, label) {
  const fixture = outcome.servedFrom === SOURCE_FIXTURE;
  const cached = outcome.servedFrom?.startsWith(SOURCE_CACHE);
  if (fixture) console.log('Saved demonstration only. No live request or verified reproduction.');
  else if (cached) console.log('Retrieved an earlier result from the local cache.');
  else console.log(outcome.stateLabel ?? outcome.state);
  if (outcome.reason) console.log(outcome.reason);

  if (outcome.link) {
    console.log(`\n${label}: ${outcome.link}`);
    if (outcome.linkCount > 1) {
      console.log(`${outcome.linkCount} playground links in this issue. The first was used. The others were not run.`);
    }
  }

  if (outcome.parsed) {
    const { engine, params, stripped, engineWasImplicit } = outcome.parsed;
    console.log(`engine: ${engine}${engineWasImplicit ? ' (not stated in the link, defaulted)' : ''}`);
    const shown = Object.entries(params)
      .filter(([k]) => k !== 'engine')
      .map(([k, v]) => `${k}=${v}`)
      .join('  ');
    console.log(`request parameters: ${shown || '(engine only)'}`);
    if (stripped.length) {
      console.log(`excluded parameters: ${stripped.join(', ')}`);
    }
  }

  if (outcome.servedFrom) console.log(`served from: ${outcome.servedFrom}`);
  if (outcome.retrievedAt) console.log(`retrieved: ${describeAge(outcome)}`);
  if (outcome.staleNote) console.log(`NOTE: ${outcome.staleNote}`);
  if (outcome.budget) {
    console.log(`budget: ${outcome.budget.used} of ${MONTHLY_SEARCH_BUDGET} searches used this month, ${outcome.budget.remaining} remaining`);
  }

  if (outcome.result) {
    console.log('');
    for (const line of summariseResult(outcome.result)) console.log(line);
  }

  // Only claim something about a search that actually ran, and date the claim.
  // A cached result describes the moment it was retrieved, not the moment it
  // is being read, and that gap grows every day the entry sits on disk.
  if (outcome.state === STATE_RERAN && !fixture) {
    console.log(
      `\nThis is what that search returned ${describeAge(outcome)}. Whether it matches the customer's report is the Customer Success Engineer's call.`
    );
  }
}

export function printRerun(outcome, { heading = '\n=== 4. REPORTED SEARCH ===\n' } = {}) {
  console.log(heading);
  printOutcomeBody(outcome, 'reported search');
}

// Prints the customer's own search, then two comparisons. Both are straight
// diffs, so both can be checked by hand and neither needs judgment.
export function printCustomerRerun(customerOutcome, issueOutcome) {
  console.log('\n=== 4b. CUSTOMER SEARCH ===\n');
  printOutcomeBody(customerOutcome, "customer's search");

  if (!customerOutcome.parsed || !issueOutcome?.parsed) return;

  const paramCmp = compareParams(customerOutcome.parsed.params, issueOutcome.parsed.params);
  console.log('\nRequest comparison, do the parsed parameters match:');

  if (paramCmp.identical) {
    console.log('  The compared parameters match. That alone cannot establish the same result.');
  } else {
    for (const d of paramCmp.differing) {
      console.log(`  ${d.key}: customer "${d.first}", reported "${d.second}"`);
    }
    for (const p of paramCmp.onlyInFirst) console.log(`  only in the customer's search: ${p}`);
    for (const p of paramCmp.onlyInSecond) console.log(`  only in the reported search: ${p}`);
    console.log('  The two searches differ. Confirm which difference matters before treating the issue as a match.');
  }

  if (customerOutcome.state !== STATE_RERAN || issueOutcome.state !== STATE_RERAN) return;

  console.log('\nResponse comparison, do the result arrays and counts match:');

  // Identical parameters produce an identical cache key, so both paths read
  // one stored payload. Diffing it against itself would always report
  // "identical", and that would be a fact about our cache rather than about
  // SerpApi. Say what is true instead: this is one search.
  const sameSearch =
    Boolean(customerOutcome.cacheKey) &&
    customerOutcome.cacheKey === issueOutcome.cacheKey;

  if (sameSearch) {
    console.log('  Both paths reference one stored response. There is no second independent observation.');
    return;
  }

  const shapeCmp = compareResultShapes(customerOutcome.result, issueOutcome.result);

  if (shapeCmp.identical) {
    console.log('  both responses returned the same result arrays with the same counts.');
  } else {
    for (const d of shapeCmp.differingCounts) {
      console.log(`  ${d.key}: customer ${d.first}, reported ${d.second}`);
    }
    for (const k of shapeCmp.onlyInFirst) {
      console.log(`  only in the customer's response: ${k.key} (${k.count})`);
    }
    for (const k of shapeCmp.onlyInSecond) {
      console.log(`  only in the reported response: ${k.key} (${k.count})`);
    }
    // The reading depends on the request comparison above, so it is stated
    // rather than left implicit. Different requests explain different
    // responses.
    console.log('  The requests differed, so this difference may follow from that. Compare again with matching parameters before drawing a conclusion.');
  }
}

// ---- Main -------------------------------------------------------

function parseArgs(argv) {
  const args = [...argv];
  let link = null;
  const idx = args.indexOf('--link');
  if (idx !== -1) {
    link = args[idx + 1] || null;
    args.splice(idx, link ? 2 : 1);
  }
  return { queryText: args.join(' ').trim(), link };
}

async function main() {
  const { queryText, link } = parseArgs(process.argv.slice(2));

  if (!queryText) {
    console.error('Usage: node --env-file=.env.local scripts/rerun.mjs "customer complaint text" [--link "playground url"]');
    process.exit(1);
  }

  const raw = await readFile(DATA_PATH, 'utf8');
  const issues = JSON.parse(raw);

  const idx = buildIndex(issues);
  const catalog = await loadEngineCatalog();
  assertCatalogMatchesCorpus(catalog, issues);
  const { results } = search(idx, queryText, catalog.engines);

  console.log(`Query: "${queryText}"`);

  if (results.length === 0) {
    console.log('\nNo issues matched this query above the evidence floor. Nothing to re-run.');
    return;
  }

  const top = results[0];
  const issue = top.doc.issue;
  const now = new Date();

  console.log(`\nTop match: #${issue.number}  ${issue.title}`);
  console.log(issue.html_url);

  const issueOutcome = await rerunForIssue(issue, top.doc.engine, {
    apiKey: process.env.SERPAPI_KEY,
    now,
  });
  printRerun(issueOutcome);

  if (link) {
    const customerOutcome = await rerunCustomerLink(link, {
      apiKey: process.env.SERPAPI_KEY,
      now,
    });
    printCustomerRerun(customerOutcome, issueOutcome);
  }
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  main().catch((err) => {
    console.error('Fatal error:', err.message || err);
    process.exit(1);
  });
}