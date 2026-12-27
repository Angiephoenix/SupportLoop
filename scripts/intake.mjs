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

import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pathToFileURL } from 'node:url';

import {
  detectEngineInQuery,
  engineCatalogIntakeProvenance,
  loadEngineCatalog,
} from './match.mjs';
import { extractPlaygroundLinks } from './rerun.mjs';
import {
  createInvestigation,
  appendTimelineStep,
  saveInvestigation,
  displayPath,
  sanitizeSensitiveText,
} from './investigation.mjs';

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
    why: 'I can compare the supplied search parameters with the reported example and check for available results. Leave out credentials and sensitive data.',
  },
  {
    id: 'environment',
    label: 'Environment (location, domain, device, language)',
    consumers: ['Live re-run parameters'],
    live: false,
    unlock: 'Environment details are read from a supplied Playground URL. Separate entry is unavailable.',
  },
  {
    id: 'response',
    label: 'Response body',
    consumers: ['Root Cause Explorer'],
    live: false,
    unlock:
      'Available when external Response Body collection has a live governed lifecycle',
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
// Every entry records what happened and why: detected, supplied, skipped,
// invalid, or not requested with a reason. Never a decorative tick.
export const STATUS_DETECTED = 'detected';
export const STATUS_SUPPLIED = 'supplied';
export const STATUS_SKIPPED = 'skipped';
export const STATUS_INVALID = 'invalid';
export const STATUS_NOT_REQUESTED = 'not requested';

// The matcher consumes the customer's problem description, not structured
// request evidence. Playground URLs are removed from the lexical matcher input
// and remain available separately for Live re-run and request comparison.
export function buildMatcherQueryText(text) {
  let query = text || '';
  const links = extractPlaygroundLinks(query);

  for (const link of links) {
    query = query.split(link).join(' ');
  }

  return query.replace(/\s+/g, ' ').trim();
}

export function createEvidenceState(text) {
  const customerDescription = sanitizeSensitiveText(text || '');

  return {
    customerDescription,
    // The lexical matcher input is derived from the customer's words with
    // structured request evidence removed. Engine evidence is carried
    // separately and never appended to this text.
    matcherQueryText: buildMatcherQueryText(customerDescription),
    engine: null,
    playgroundLink: null,
    entries: EVIDENCE_CATEGORIES.map((c) => ({
      id: c.id,
      label: c.label,
      status: c.live ? null : STATUS_NOT_REQUESTED,
      value: null,
      source: c.live ? null : 'evidence_contract',
      rawValue: null,
      reason: c.live ? null : c.unlock,
      detail: c.live ? null : c.unlock,
      metadata: {},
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
  const engine = detectEngineInQuery(state.customerDescription, knownEngines);
  if (engine) {
    state.engine = engine;
    const e = entryFor(state, 'engine');
    e.status = STATUS_DETECTED;
    e.value = engine;
    e.source = 'customer_description';
    e.reason = 'engine detected in the customer description';
    e.detail = `"${engine}" read from the description`;
  }

  const links = extractPlaygroundLinks(state.customerDescription);
  if (links.length > 0) {
    state.playgroundLink = links[0];
    const e = entryFor(state, 'request');
    e.status = STATUS_DETECTED;
    e.value = links[0];
    e.source = 'customer_description';
    e.reason = 'playground link detected in the customer description';
    e.metadata = {
      detectedCount: links.length,
      selectedIndex: 0,
    };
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
    entry.source = 'guided_intake';
    entry.rawValue = trimmed || null;
    entry.reason = 'skipped by the user';
    entry.detail = entry.reason;
    return state;
  }

  if (id === 'engine') {
    const detected = detectEngineInQuery(trimmed, knownEngines);
    if (detected) {
      state.engine = detected;
      entry.status = STATUS_SUPPLIED;
      entry.value = detected;
      entry.source = 'guided_intake';
      entry.rawValue = trimmed;
      entry.reason = 'engine supplied by the user and recognized';
      entry.detail = `"${detected}" supplied by the user`;
    } else {
      entry.status = STATUS_INVALID;
      entry.source = 'guided_intake';
      entry.rawValue = trimmed;
      entry.reason =
        'supplied value did not match any known engine prefix';
      entry.detail =
        `"${trimmed}" did not match any known engine prefix, so it was not used`;
    }
    return state;
  }

  if (id === 'request') {
    const safeTrimmed = sanitizeSensitiveText(trimmed);
    const links = extractPlaygroundLinks(safeTrimmed);
    if (links.length > 0) {
      state.playgroundLink = links[0];
      entry.status = STATUS_SUPPLIED;
      entry.value = links[0];
      entry.source = 'guided_intake';
      entry.rawValue = safeTrimmed;
      entry.reason = 'playground link supplied by the user';
      entry.metadata = {
        detectedCount: links.length,
        selectedIndex: 0,
      };
      entry.detail = entry.reason;
    } else {
      entry.status = STATUS_INVALID;
      entry.source = 'guided_intake';
      entry.rawValue = safeTrimmed;
      entry.reason =
        'supplied text was not a serpapi.com/playground link';
      entry.detail =
        'the text supplied was not a serpapi.com/playground link, so it was not used';
    }
    return state;
  }

  entry.status = STATUS_INVALID;
  entry.source = 'guided_intake';
  entry.rawValue = trimmed;
  entry.reason = 'no handler for this category';
  entry.detail = entry.reason;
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

function evidenceSnapshot(state, ids = EVIDENCE_CATEGORIES.map((c) => c.id)) {
  return Object.fromEntries(
    ids.map((id) => {
      const entry = entryFor(state, id);
      const category = EVIDENCE_CATEGORIES.find((c) => c.id === id);

      return [
        id,
        {
          label: entry.label,
          live: category.live,
          status: entry.status,
          value: entry.value,
          source: entry.source,
          rawValue: entry.rawValue,
          reason: entry.reason,
          metadata: entry.metadata,
          consumers: [...category.consumers],
        },
      ];
    })
  );
}

function investigationContext(state) {
  return {
    customerDescription: state.customerDescription,
    matcherQueryText: state.matcherQueryText,
    // Only evidence with a live consumer belongs in the current structured
    // context. Locked future categories remain recorded in the Intake step.
    evidence: evidenceSnapshot(state, ASK_ORDER),
  };
}

function printHandoff(investigationPath) {
  console.log('\n=== 0b. READY TO INVESTIGATE ===\n');
  console.log(
    `node scripts/verdict.mjs --investigation ${shellQuote(displayPath(investigationPath))}`
  );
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

  const intakeStartedAt = new Date().toISOString();
  // One catalog snapshot serves the whole session: detection, validation of a
  // supplied engine, and the provenance recorded below. It is not re-read at
  // finalization, so the record names the vocabulary that was actually used.
  const catalog = await loadEngineCatalog();
  const knownEngines = catalog.engines;
  const state = detectEvidence(createEvidenceState(text), knownEngines);

  console.log(`Customer says: "${state.customerDescription}"`);

  if (dry) {
    const q = nextQuestion(state);
    console.log('\n=== WOULD ASK ===\n');
    console.log(q ? `${q.question}\n  why: ${q.why}` : 'nothing. Every live category is already resolved.');
    printEvidencePanel(state);
    return;
  }

  // Create and persist the investigation before interactive collection so the
  // artifact exists from the beginning of Guided Intake rather than appearing
  // only after the step has finished.
  const { artifact, filePath } = createInvestigation({
    context: investigationContext(state),
    now: intakeStartedAt,
  });
  await saveInvestigation(filePath, artifact, { now: intakeStartedAt });

  const rl = createInterface({ input, output });
  try {
    let q = nextQuestion(state);
    while (q) {
      console.log(`\n${q.question}`);
      console.log(`  why I am asking: ${q.why}`);
      const answer = await rl.question('  (type your answer, or "skip") > ');
      applyAnswer(state, q.id, answer, knownEngines);
      artifact.context = investigationContext(state);
      await saveInvestigation(filePath, artifact);
      q = nextQuestion(state);
    }
  } finally {
    rl.close();
  }

  printEvidencePanel(state);

  artifact.context = investigationContext(state);
  const intakeCompletedAt = new Date().toISOString();
  appendTimelineStep(artifact, {
    id: 'guided_intake',
    status: 'completed',
    reason:
      'Guided Intake completed after every live evidence category was detected, supplied, invalid, or explicitly skipped',
    startedAt: intakeStartedAt,
    completedAt: intakeCompletedAt,
    inputs: {
      customerDescription: state.customerDescription,
    },
    provenance: {
      component: 'scripts/intake.mjs',
      askOrder: [...ASK_ORDER],
      engineCatalog: engineCatalogIntakeProvenance(catalog),
    },
    result: {
      matcherQueryText: state.matcherQueryText,
      structuredEngine: state.engine,
      evidenceCollection: evidenceSnapshot(state),
    },
  });

  await saveInvestigation(filePath, artifact, {
    now: intakeCompletedAt,
  });

  console.log(`\nInvestigation artifact: ${displayPath(filePath)}`);
  printHandoff(filePath);
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  main().catch((err) => {
    console.error('Fatal error:', err.message || err);
    process.exit(1);
  });
}
