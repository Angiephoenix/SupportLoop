#!/usr/bin/env node
// scripts/intake.mjs
// GUIDED INTAKE: decides which follow-up question to ask a customer, one at a
// time, and says why it is asking.
//
// The governing rule, and it is the reason this file is short:
//
//   Ask only for evidence that is currently missing AND has a live consumer
//   in this build.
//
// A question can be worth asking because it would change the answer, or
// because it would strengthen an answer that is probably already right. Both
// are legitimate. What is never legitimate is asking a customer to do work the
// tool cannot immediately use.
//
// The question sequence is derivable from the rule below by hand. No model
// chooses it. That guarantee is the point, and it survives the wording of any
// individual question changing later.
//
// Usage:
//   node scripts/intake.mjs "the customer's description"
//   node scripts/intake.mjs "description" --dry     (report, ask nothing)

import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pathToFileURL } from 'node:url';

import { loadKnownEngines, detectEngineInQuery } from './match.mjs';
import { extractPlaygroundLinks } from './rerun.mjs';

// ---- The evidence contract -------------------------------------------------
// Five categories, frozen. Their wording is free to change. What is not free to
// change is that every one of them names a consumer, and that a category with
// no live consumer is never asked for.
//
// To add a question later, name its consumer. If the answer is none, it does
// not ship.
export const EVIDENCE_CATEGORIES = [
  {
    id: 'engine',
    label: 'Engine',
    consumers: ['Issue matcher', 'Engine multiplier'],
    live: true,
    question: 'Which SerpApi engine are you using?',
    why: 'It decides which issues are candidates at all, and it lets me set aside reports about other engines. I could not determine it from your description.',
  },
  {
    id: 'request',
    label: 'Playground URL',
    consumers: ['Live re-run', 'Parameter comparison'],
    live: true,
    question: 'Could you share the SerpApi playground link for the search you ran?',
    why: 'I will re-run that exact search and compare its parameters against the search attached to the matching issue, so we can tell whether you are running the same request that was reported.',
  },
  {
    id: 'environment',
    label: 'Environment (location, domain, device, language)',
    consumers: ['Live re-run parameters'],
    live: false,
    unlock: 'Available when playground link generation is enabled',
  },
  {
    id: 'response',
    label: 'Response body',
    consumers: ['Root Cause Explorer'],
    live: false,
    unlock: 'Available when Root Cause Explorer is enabled',
  },
  {
    id: 'runtime',
    label: 'SDK and language',
    consumers: ['SDK examples', 'Code review'],
    live: false,
    unlock: 'Available when Code Review is enabled',
  },
];

// Fixed priority among live categories. Engine comes first because it changes
// which issues are candidates, while the playground URL strengthens and
// verifies a result the tool can already produce without it.
export const ASK_ORDER = ['engine', 'request'];

// ---- Evidence state -------------------------------------------------
// Every entry records what happened and why: detected, supplied, skipped with
// a reason, or not requested with a reason. Never a decorative tick.
export const STATUS_DETECTED = 'detected';
export const STATUS_SUPPLIED = 'supplied';
export const STATUS_SKIPPED = 'skipped';
export const STATUS_NOT_REQUESTED = 'not requested';

export function createEvidenceState(text) {
  return {
    text: text || '',
    engine: null,
    playgroundLink: null,
    entries: EVIDENCE_CATEGORIES.map((c) => ({
      id: c.id,
      label: c.label,
      status: c.live ? null : STATUS_NOT_REQUESTED,
      detail: c.live ? null : c.unlock,
    })),
  };
}

function entryFor(state, id) {
  return state.entries.find((e) => e.id === id);
}

// ---- Detectors -------------------------------------------------
// Each live category has a deterministic check for whether the customer's own
// words already supply it. Engine detection is imported from match.mjs rather
// than reimplemented, so intake and the matcher can never disagree about what
// engine a description names.
export function detectEvidence(state, knownEngines) {
  const engine = detectEngineInQuery(state.text, knownEngines);
  if (engine) {
    state.engine = engine;
    const e = entryFor(state, 'engine');
    e.status = STATUS_DETECTED;
    e.detail = `"${engine}" read from the description`;
  }

  const links = extractPlaygroundLinks(state.text);
  if (links.length > 0) {
    state.playgroundLink = links[0];
    const e = entryFor(state, 'request');
    e.status = STATUS_DETECTED;
    e.detail =
      links.length > 1
        ? `${links.length} playground links in the description, the first will be used`
        : 'playground link found in the description';
  }

  return state;
}

// ---- The selection rule -------------------------------------------------
// Walk ASK_ORDER. Return the first live category that is still unresolved.
// Return null when nothing is left to ask, which is the terminating condition.
export function nextQuestion(state) {
  for (const id of ASK_ORDER) {
    const category = EVIDENCE_CATEGORIES.find((c) => c.id === id);
    if (!category || !category.live) continue;
    const entry = entryFor(state, id);
    if (entry.status === null) {
      return { id, question: category.question, why: category.why };
    }
  }
  return null;
}

// An answer, or a skip. A skip is recorded and the investigation proceeds:
// customers go quiet, and evidence sometimes does not exist. A copilot that
// refuses to continue without full evidence is a form to fill in.
export function applyAnswer(state, id, answer, knownEngines) {
  const entry = entryFor(state, id);
  const trimmed = (answer || '').trim();

  if (!trimmed || trimmed.toLowerCase() === 'skip') {
    entry.status = STATUS_SKIPPED;
    entry.detail = 'skipped by the user';
    return state;
  }

  if (id === 'engine') {
    const detected = detectEngineInQuery(trimmed, knownEngines);
    if (detected) {
      state.engine = detected;
      state.text = `${state.text} ${trimmed}`.trim();
      entry.status = STATUS_SUPPLIED;
      entry.detail = `"${detected}" supplied by the user`;
    } else {
      entry.status = STATUS_SKIPPED;
      entry.detail = `"${trimmed}" did not match any known engine prefix, so it was not used`;
    }
    return state;
  }

  if (id === 'request') {
    const links = extractPlaygroundLinks(trimmed);
    if (links.length > 0) {
      state.playgroundLink = links[0];
      entry.status = STATUS_SUPPLIED;
      entry.detail = 'playground link supplied by the user';
    } else {
      entry.status = STATUS_SKIPPED;
      entry.detail = 'the text supplied was not a serpapi.com/playground link, so it was not used';
    }
    return state;
  }

  entry.status = STATUS_SKIPPED;
  entry.detail = 'no handler for this category';
  return state;
}

// ---- Printing -------------------------------------------------
export function printEvidencePanel(state) {
  console.log('\n=== 0. EVIDENCE ===\n');
  for (const entry of state.entries) {
    const category = EVIDENCE_CATEGORIES.find((c) => c.id === entry.id);
    const mark =
      entry.status === STATUS_DETECTED || entry.status === STATUS_SUPPLIED ? 'x' : 'o';
    console.log(`[${mark}] ${entry.label}`);
    console.log(`    ${entry.status ?? 'not collected'}: ${entry.detail ?? 'no answer recorded'}`);
    console.log(`    used by: ${category.consumers.join(', ')}`);
  }
}

// The handoff is printed for a human to copy into a POSIX shell. Customer
// text is untrusted input, so it must not be interpolated inside double quotes:
// command substitutions, backticks and variables would still expand there.
// Single-quote the whole argument and escape embedded single quotes using the
// standard POSIX sequence: close quote, escaped quote, reopen quote.
export function shellQuote(value) {
  const s = String(value ?? '');
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function printHandoff(state) {
  console.log('\n=== 0b. READY TO INVESTIGATE ===\n');
  const query = state.text.replace(/\s+/g, ' ').trim();
  console.log(`node scripts/verdict.mjs ${shellQuote(query)}`);
  if (state.playgroundLink) {
    console.log('\nand for the customer search comparison:\n');
    console.log(
      `node scripts/rerun.mjs ${shellQuote(query)} --link ${shellQuote(state.playgroundLink)}`
    );
  }
}

// ---- Main -------------------------------------------------
async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const text = args.filter((a) => a !== '--dry').join(' ').trim();

  if (!text) {
    console.error('Usage: node scripts/intake.mjs "the customer\'s description" [--dry]');
    process.exit(1);
  }

  const knownEngines = await loadKnownEngines();
  const state = detectEvidence(createEvidenceState(text), knownEngines);

  console.log(`Customer says: "${text}"`);

  if (dry) {
    const q = nextQuestion(state);
    console.log('\n=== WOULD ASK ===\n');
    console.log(q ? `${q.question}\n  why: ${q.why}` : 'nothing. Every live category is already resolved.');
    printEvidencePanel(state);
    return;
  }

  const rl = createInterface({ input, output });
  try {
    let q = nextQuestion(state);
    while (q) {
      console.log(`\n${q.question}`);
      console.log(`  why I am asking: ${q.why}`);
      const answer = await rl.question('  (type your answer, or "skip") > ');
      applyAnswer(state, q.id, answer, knownEngines);
      q = nextQuestion(state);
    }
  } finally {
    rl.close();
  }

  printEvidencePanel(state);
  printHandoff(state);
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  main().catch((err) => {
    console.error('Fatal error:', err.message || err);
    process.exit(1);
  });
}