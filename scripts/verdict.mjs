#!/usr/bin/env node
// scripts/verdict.mjs
// Turns persisted repository and Playground relevance evidence into a support
// verdict and scoped customer-communication guidance. It never predicts
// engineering decisions, never promises timelines, never declares a
// duplicate, and never asserts a workaround exists.
// Usage: node scripts/verdict.mjs "Google Shopping returns duplicate results"
//    or: node scripts/verdict.mjs --investigation <artifact.json> [--resume]

import { readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  buildIndex,
  search,
  loadKnownEngines,
  daysBetween,
  DATA_PATH,
} from './match.mjs';
import {
  rerunForIssue,
  rerunCustomerLink,
  compareParams,
  compareResultShapes,
  printRerun,
  printCustomerRerun,
  STATE_RERAN,
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
  STATE_FAILED,
} from './rerun.mjs';
import {
  LEGACY_TIMELINE_CONTRACT_VERSION,
  loadInvestigation,
  recordTimelineStep,
  buildFileProvenance,
  printTimelineView,
  displayPath,
} from './investigation.mjs';
import {
  assertLegalVerdictTimelinePhase,
  PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
  NEXT_BEST_ACTION_STEP_ID,
  CUSTOMER_COMMUNICATION_STEP_ID,
  NO_MATCH_REASON,
  NO_EXECUTABLE_OBSERVATIONS_REASON,
  VERDICT_PHASE_FRESH_EVIDENCE_COLLECTION,
  VERDICT_PHASE_NO_MATCH_FINALIZING,
  VERDICT_PHASE_AWAITING_RELEVANCE,
  VERDICT_PHASE_RELEVANCE_NOT_REQUIRED,
  VERDICT_PHASE_RELEVANCE_COMPLETE,
  VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER,
  VERDICT_PHASE_FINALIZED,
} from './verdict-timeline.mjs';
import {
  buildPlaygroundEvidenceRelevanceConsumption,
} from './playground-evidence-relevance-consumption.mjs';
import {
  printRootCauseExplorerTimelineResult,
  recordRootCauseExplorerTimelineStep,
} from './root-cause-explorer-lifecycle.mjs';

// ---- Repository-state model -------------------------------------------------------
//
// SerpApi's status labels do not all describe the same dimension.
//
// Current first-party label descriptions, the 943-issue open-corpus audit,
// and manual checks of closed issues support four separate families:
//   priority/planning       freezer, queued, prioritized, urgent, doom
//   workflow                triage, wip
//   outcome                 completed, wontfix
//   customer communication users notified
//
// The 943-issue corpus contains no issue with more than one priority label,
// while wip, triage and users-notified can coexist with priority labels.
// SupportLoop therefore reports every family instead of using "first match
// wins" across unrelated dimensions.

export const PRIORITY_STATUSES = [
  'freezer',
  'queued',
  'prioritized',
  'urgent',
  'doom',
];

export const WORKFLOW_STATUSES = [
  'triage',
  'wip',
];

export const OUTCOME_STATUSES = [
  'completed',
  'wontfix',
];

export const COMMUNICATION_STATUSES = [
  'users notified',
];

export const STATUS_DESCRIPTIONS = {
  freezer: "Something we don't want to work on yet",
  queued: 'Ready to work on',
  prioritized: 'Prioritized work',
  urgent: 'Urgent work',
  doom: 'Immediate attention needed',
  triage: 'Review and triage needed',
  wip: 'Work in progress',
  completed: 'Completed work',
  wontfix: "Decided that we won't work on that",
  'users notified': 'Users were notified about the change',
};

const KNOWN_STATUSES = [
  ...PRIORITY_STATUSES,
  ...WORKFLOW_STATUSES,
  ...OUTCOME_STATUSES,
  ...COMMUNICATION_STATUSES,
];

export const UNLABELLED_VERDICT = 'Unlabelled';
export const STATE_NEEDS_VERIFICATION_VERDICT = 'Repository State Needs Verification';

// Verdict name -> one-line internal diagnosis.
//
// Priority-only verdicts deliberately do not claim active engineering work.
// Only status:wip directly supports that claim.
export const VERDICT_DIAGNOSIS = {
  'Work in Progress': 'Repository marks the work as in progress',
  'Needs Assessment': 'Repository marks this for review and triage',
  'Completed': 'Repository marks the work as completed',
  "Won't Fix": 'Repository records a decision not to work on this',
  'Immediate Attention': 'Repository marks this as needing immediate attention; work-in-progress state is not indicated',
  'Urgent': 'Repository marks this as urgent; work-in-progress state is not indicated',
  'Prioritized': 'Repository marks this as prioritized; work-in-progress state is not indicated',
  'Ready for Work': 'Repository marks this as ready to work on; work-in-progress state is not indicated',
  'Not Planned Yet': 'Repository indicates this is not wanted for work yet',
  'Repository State Needs Verification': 'Repository carries multiple values within a state family; verify the current state before interpreting it',
  Unlabelled: 'No recognized repository status label is present',
};

// Confidence tier rule: signal count -> tier name.
export function confidenceTier(n) {
  if (n === 4) return 'Strong';
  if (n >= 2) return 'Possible';
  return 'Weak';
}

// ---- Repository activity -------------------------------------------------------
// updated_at and comment count describe observed activity on the issue record.
// They are reported separately from label meaning. Recent repository activity
// does not prove engineering work has started, and an old update timestamp does
// not erase a priority or workflow label.
export const ACTIVITY_RECENT_MAX_DAYS = 30;
export const ACTIVITY_DORMANT_MIN_DAYS = 365;

export const ACTIVITY_RECENT = 'Recent activity on the record';
export const ACTIVITY_QUIET = 'No recent activity on the record';
export const ACTIVITY_DORMANT = 'Dormant';

function activityState(issue, now) {
  const sinceUpdate = daysBetween(issue.updated_at, now);
  if (sinceUpdate <= ACTIVITY_RECENT_MAX_DAYS) return ACTIVITY_RECENT;
  if (sinceUpdate >= ACTIVITY_DORMANT_MIN_DAYS) return ACTIVITY_DORMANT;
  return ACTIVITY_QUIET;
}

// ---- Status label extraction -------------------------------------------------------

export function extractStatuses(labels) {
  const lower = (labels || []).map((l) => l.trim().toLowerCase());
  const found = new Set();

  for (const status of KNOWN_STATUSES) {
    if (lower.includes(status) || lower.includes(`status: ${status}`)) {
      found.add(status);
    }
  }

  return found;
}

function presentFrom(statuses, family) {
  return family.filter((status) => statuses.has(status));
}

export function resolveRepositoryState(issue) {
  const statuses = extractStatuses(issue.labels);

  return {
    statuses,
    priorities: presentFrom(statuses, PRIORITY_STATUSES),
    workflow: presentFrom(statuses, WORKFLOW_STATUSES),
    outcomes: presentFrom(statuses, OUTCOME_STATUSES),
    communication: presentFrom(statuses, COMMUNICATION_STATUSES),
  };
}

function familyHasConflict(repositoryState) {
  return (
    repositoryState.priorities.length > 1 ||
    repositoryState.workflow.length > 1 ||
    repositoryState.outcomes.length > 1
  );
}

// A terminal outcome can coexist with planning/workflow labels in the
// repository. That does not erase the outcome, but it is a state-consistency
// warning worth surfacing before a CSE makes a customer-facing commitment.
//
// Manual verification on closed issue #3442 showed status:wontfix and
// status:users notified added after a not-planned decision, while status:queued
// was added later and remains present. On 2026-08-07, a GitHub search found
// four closed issues carrying both status:wontfix and status:queued.
export function repositoryStateVerificationNote(repositoryState) {
  if (repositoryState.outcomes.length === 0) return null;

  const otherState = [
    ...repositoryState.priorities,
    ...repositoryState.workflow,
  ];

  if (otherState.length === 0) return null;

  const outcomes = repositoryState.outcomes.join(', ');
  const coexisting = otherState.join(', ');

  return `The repository carries terminal outcome "${outcomes}" alongside planning/workflow state "${coexisting}". Confirm the current repository state before making a customer-facing commitment.`;
}

// The verdict is a headline for the strongest operational evidence, not a
// replacement for the repository-state facets printed underneath it.
//
// Outcome answers what was decided.
// Workflow answers what is happening.
// Priority answers how the work is positioned when no workflow/outcome state
// is present.
//
// A priority label is never used to infer that engineering work has started.
export function resolveVerdict(repositoryState) {
  if (familyHasConflict(repositoryState)) {
    return STATE_NEEDS_VERIFICATION_VERDICT;
  }

  if (repositoryState.outcomes.includes('completed')) return 'Completed';
  if (repositoryState.outcomes.includes('wontfix')) return "Won't Fix";

  if (repositoryState.workflow.includes('wip')) return 'Work in Progress';
  if (repositoryState.workflow.includes('triage')) return 'Needs Assessment';

  if (repositoryState.priorities.includes('doom')) return 'Immediate Attention';
  if (repositoryState.priorities.includes('urgent')) return 'Urgent';
  if (repositoryState.priorities.includes('prioritized')) return 'Prioritized';
  if (repositoryState.priorities.includes('queued')) return 'Ready for Work';
  if (repositoryState.priorities.includes('freezer')) return 'Not Planned Yet';

  return UNLABELLED_VERDICT;
}

// Returns a plain-language verification cue when observed activity makes an
// explicit workflow/urgency label worth re-checking. It never changes the
// label-derived state.
//
// We intentionally do not flag "recent activity" against freezer/queued/
// prioritized. A comment or edit is activity on the record, not proof that
// engineering work has started.
function activityVerificationNote(repositoryState, state, issue, now) {
  if (state !== ACTIVITY_DORMANT) return null;

  // If one family already contains conflicting labels, the state itself must
  // be reconciled before activity can be used to qualify any one of them.
  if (familyHasConflict(repositoryState)) return null;

  const sinceUpdate = daysBetween(issue.updated_at, now).toFixed(1);

  if (repositoryState.workflow.includes('wip')) {
    return `The repository marks this as work in progress, but nothing has touched the record in ${sinceUpdate} days. Confirm the current work state before making a time-sensitive customer claim.`;
  }

  if (repositoryState.workflow.includes('triage')) {
    return `The repository says review and triage are needed, but nothing has touched the record in ${sinceUpdate} days. Confirm whether that assessment is still pending before replying.`;
  }

  if (
    repositoryState.priorities.includes('urgent') ||
    repositoryState.priorities.includes('doom')
  ) {
    const priority = repositoryState.priorities[0];
    return `The repository priority is ${priority}, but nothing has touched the record in ${sinceUpdate} days. Confirm that the priority is still current before representing its urgency to the customer.`;
  }

  return null;
}

// Verdict name -> next-best-action checklist.
//
// This wording is intentionally conservative. A later UI pass can improve
// phrasing, but these actions must not reintroduce claims the repository does
// not support.
export const NEXT_BEST_ACTION = {
  'Work in Progress': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Check the latest issue context before making any timing claim',
    'Log the customer against the issue for notification if your workflow supports it',
  ],
  'Needs Assessment': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Collect a playground link and a search inspect link if not already present',
    'Flag internally that review and triage are still needed',
  ],
  'Completed': [
    "Confirm the customer's current behaviour matches the issue that was marked completed",
    'Check the latest issue context before describing the problem as resolved for this customer',
    'Treat materially different current evidence as a new investigation',
  ],
  "Won't Fix": [
    "Confirm the customer's report matches this issue's described behaviour",
    'Check whether the current evidence materially differs from the issue that was declined',
    'Do not imply future work has been committed',
  ],
  'Immediate Attention': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Check the current repository record before making a time-sensitive claim',
    'Do not infer that implementation has started unless status:wip is also present',
  ],
  'Urgent': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Check the current repository record before making a time-sensitive claim',
    'Do not infer that implementation has started unless status:wip is also present',
  ],
  'Prioritized': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Treat prioritization as priority evidence, not proof that work has started',
    'Log the customer against the issue for notification if your workflow supports it',
  ],
  'Ready for Work': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Treat the queued label as ready-for-work evidence, not proof that work has started',
    'Log the customer against the issue for notification if your workflow supports it',
  ],
  'Not Planned Yet': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Collect current evidence if the customer is experiencing the behaviour now',
    'Do not imply that work has been scheduled or started',
  ],
  'Repository State Needs Verification': [
    'Inspect the current repository labels before making a state claim',
    "Confirm the customer's report matches the issue's described behaviour",
    'Avoid customer-facing statements about priority or work state until the labels are reconciled',
  ],
  Unlabelled: [
    "Confirm the customer's report matches this issue's described behaviour",
    'Collect a playground link and a search inspect link if not already present',
    'Flag internally that this issue has no recognized status label yet',
  ],
};

// Verdict name -> customer communication guidance.
//
// This remains guidance, not drafted copy. A later UI pass can rewrite the
// phrasing; for now every entry is constrained to claims supported by the
// repository state.
export const CUSTOMER_COMMUNICATION_STRATEGY = {
  'Work in Progress': 'Let the customer know their report matches an issue that the repository currently marks as work in progress. Avoid any estimate of when it will be resolved, and check the latest issue context before making a time-sensitive claim.',
  'Needs Assessment': 'Let the customer know their report matches an issue that is marked for review and triage. Do not say engineering has accepted or started work on it. Invite the customer to share any additional evidence that would help assessment.',
  'Completed': 'Let the customer know the matching repository issue is marked completed, but verify their current behaviour before describing their case as resolved. If planning or workflow labels still coexist with that outcome, verify the current repository state before treating completion as final. If their evidence materially differs from the completed issue, continue the investigation rather than forcing the old outcome onto the new report.',
  "Won't Fix": 'Let the customer know the matching repository issue records a decision not to work on that report. Do not imply future work has been committed. If planning or workflow labels still coexist with that outcome, verify the current repository state before making a commitment. If the customer has materially different current evidence, treat that evidence on its own merits.',
  'Immediate Attention': 'Let the customer know the matching issue is marked as needing immediate attention. Do not say implementation has started unless the repository also marks the work as in progress, and do not give a timeline.',
  'Urgent': 'Let the customer know the matching issue is marked urgent. Do not say implementation has started unless the repository also marks the work as in progress, and do not give a timeline.',
  'Prioritized': 'Let the customer know the matching issue is marked prioritized. Prioritization does not by itself mean work has started, so avoid describing it as actively being worked or giving a timeline.',
  'Ready for Work': 'Let the customer know the matching issue is marked ready to work on. Do not describe that as work already being in progress, and avoid any estimate of when work might begin.',
  'Not Planned Yet': 'Let the customer know a matching issue exists, but do not imply that work is scheduled or in progress. Ask for current evidence when it would help establish whether the customer is seeing the same behaviour now.',
  'Repository State Needs Verification': 'Do not make a customer-facing claim about the issue state until the repository labels are reconciled. You can acknowledge the matching report and continue gathering evidence without speculating about priority, ownership, or timing.',
  Unlabelled: 'Let the customer know their report resembles an existing entry that has no recognized status label. Avoid stating what will happen to it. Continue gathering evidence and flag the missing state internally.',
};

// ---- Confidence signals -------------------------------------------------------
function engineTokensOf(queryEngine) {
  if (!queryEngine) return new Set();
  return new Set(queryEngine.split(' ').filter(Boolean));
}

function computeConfidenceSignals({ results, preMultiplierResults, queryEngine }) {
  const top = results[0];
  const second = results[1];

  const signals = [];

  // a. Query engine matches the issue engine
  const engineMatches = queryEngine !== null && top.doc.engine === queryEngine;
  signals.push({
    label: 'Query engine matches the issue engine',
    passed: engineMatches,
    reason: queryEngine === null
      ? 'no engine detected in query'
      : engineMatches
        ? `both resolve to "${queryEngine}"`
        : `query engine "${queryEngine}" vs issue engine "${top.doc.engine ?? 'none'}"`,
  });

  // b. Top score is at least 1.5x the second result.
  // A missing or zero-scoring second result FAILS this signal. Thin evidence
  // is not strong evidence: one lonely match should not be rewarded for
  // having no competition.
  let scoreGapPassed = false;
  let scoreGapReason;
  if (!second) {
    scoreGapReason = 'only one result above the evidence floor, nothing to compare against';
  } else if (second.finalScore <= 0) {
    scoreGapReason = 'second result scored zero or below';
  } else {
    const ratio = top.finalScore / second.finalScore;
    scoreGapPassed = ratio >= 1.5;
    scoreGapReason = `top ${top.finalScore.toFixed(2)} vs second ${second.finalScore.toFixed(2)} (ratio ${ratio.toFixed(2)})`;
  }
  signals.push({
    label: 'Top score is at least 1.5x the second result',
    passed: scoreGapPassed,
    reason: scoreGapReason,
  });

  // c. At least two distinct non-engine query terms appear in the issue
  const engineTokens = engineTokensOf(queryEngine);
  const nonEngineHits = new Set(
    top.termContributions
      .map((t) => t.term)
      .filter((term) => !engineTokens.has(term))
  );
  signals.push({
    label: 'At least two distinct non-engine query terms appear in the issue',
    passed: nonEngineHits.size >= 2,
    reason: `${nonEngineHits.size} non-engine term(s) matched: ${[...nonEngineHits].join(', ') || '(none)'}`,
  });

  // d. The top three pre-multiplier BM25 results share the same engine.
  //
  // This signal intentionally observes ranking before engine-aware scoring.
  // Signal 1 already checks direct engine agreement, and the production
  // ranking already uses the engine multiplier. Reading the post-multiplier
  // order here would award confidence for engine consistency that the matcher
  // itself created instead of measuring independent lexical concentration.
  let topThreeShareEngine = false;
  let topThreeReason;
  if (preMultiplierResults.length < 3) {
    topThreeReason = `only ${preMultiplierResults.length} pre-multiplier result(s) returned, need 3 to compare`;
  } else {
    const [r1, r2, r3] = preMultiplierResults;
    if (r1.doc.engine === null) {
      topThreeReason = 'top pre-multiplier result has no engine prefix';
    } else if (r1.doc.engine === r2.doc.engine && r2.doc.engine === r3.doc.engine) {
      topThreeShareEngine = true;
      topThreeReason = `all three pre-multiplier results resolve to "${r1.doc.engine}"`;
    } else {
      topThreeReason = `pre-multiplier engines differ: "${r1.doc.engine}", "${r2.doc.engine}", "${r3.doc.engine}"`;
    }
  }
  signals.push({
    label: 'The top three pre-multiplier BM25 results share the same engine',
    passed: topThreeShareEngine,
    reason: topThreeReason,
  });

  return signals;
}

// ---- Printing -------------------------------------------------------

function printTopMatch(issue, now) {
  console.log('=== 1. TOP MATCH ===\n');
  console.log(`#${issue.number}  ${issue.title}`);
  console.log(issue.html_url);
  console.log(`labels: ${(issue.labels || []).join(', ') || '(none)'}`);
  console.log(
    `age: ${daysBetween(issue.created_at, now).toFixed(1)}d, ` +
    `updated: ${daysBetween(issue.updated_at, now).toFixed(1)}d ago, ` +
    `comments: ${issue.comments}`
  );
}

function formatFamily(values) {
  if (values.length === 0) return 'not indicated';

  return values
    .map((value) => `${value} - ${STATUS_DESCRIPTIONS[value]}`)
    .join('; ');
}

function printVerdict(verdict, repositoryState) {
  console.log('\n=== 2. VERDICT ===\n');
  console.log(verdict);
  console.log(VERDICT_DIAGNOSIS[verdict] ?? '(no diagnosis defined for this verdict)');

  console.log('\nRepository state:');
  console.log(`  priority/planning: ${formatFamily(repositoryState.priorities)}`);
  console.log(`  workflow: ${formatFamily(repositoryState.workflow)}`);
  console.log(`  outcome: ${formatFamily(repositoryState.outcomes)}`);
  console.log(`  customer communication: ${formatFamily(repositoryState.communication)}`);

  const stateVerificationNote = repositoryStateVerificationNote(repositoryState);
  if (stateVerificationNote) {
    console.log(`\nNOTE: ${stateVerificationNote}`);
  }

  return stateVerificationNote;
}

function printRepositoryActivity(issue, repositoryState, now) {
  console.log('\n=== 2b. REPOSITORY ACTIVITY ===\n');

  const state = activityState(issue, now);
  console.log(state);
  console.log(
    `last update ${daysBetween(issue.updated_at, now).toFixed(1)} days ago, ${issue.comments} comment(s)`
  );

  if (repositoryState.communication.includes('users notified')) {
    console.log('Repository indicates users were notified about the change. Check what was communicated before replying.');
  }

  const verificationNote = activityVerificationNote(
    repositoryState,
    state,
    issue,
    now
  );

  if (verificationNote) {
    console.log(`\nNOTE: ${verificationNote}`);
  }

  return { state, verificationNote };
}

function printConfidence(signals) {
  console.log('\n=== 3. MATCH CONFIDENCE ===\n');
  let matched = 0;
  for (const s of signals) {
    const mark = s.passed ? '\u2713' : '\u2717';
    if (s.passed) matched += 1;
    console.log(`${mark} ${s.label} - ${s.reason}`);
  }
  console.log(`\n${matched} of ${signals.length} signals matched`);
  console.log(`Tier: ${confidenceTier(matched)}`);
}

function buildNextBestActions(
  verdict,
  verificationNote,
  stateVerificationNote,
  repositoryState
) {
  const actions = [];

  if (stateVerificationNote) {
    actions.push(
      'Reconcile the repository state labels before making a customer-facing commitment'
    );
  }

  if (verificationNote) {
    actions.push(
      'Verify the current repository activity before making a time-sensitive claim, see Repository Activity above'
    );
  }

  const usersAlreadyNotified =
    repositoryState.communication.includes('users notified');

  if (usersAlreadyNotified) {
    actions.push(
      'Review what was previously communicated to users before sending a new reply'
    );
  }

  const items = NEXT_BEST_ACTION[verdict];
  if (!items) return actions;

  for (const item of items) {
    if (
      usersAlreadyNotified &&
      item ===
        'Log the customer against the issue for notification if your workflow supports it'
    ) {
      continue;
    }

    actions.push(item);
  }

  return actions;
}

function printNextBestAction(actions) {
  console.log('\n=== 5. NEXT BEST ACTION ===\n');

  if (!actions.length) {
    console.log('(no checklist defined for this verdict)');
    return;
  }

  for (const action of actions) {
    console.log(`- ${action}`);
  }
}

function buildCommunicationStrategy(verdict, repositoryState) {
  const guidance =
    CUSTOMER_COMMUNICATION_STRATEGY[verdict] ??
    '(no guidance defined for this verdict)';

  const usersNotifiedNote =
    repositoryState.communication.includes('users notified')
      ? 'The repository also indicates users were notified about the change. Review that communication before replying so you do not contradict or duplicate it.'
      : null;

  return { guidance, usersNotifiedNote };
}

function printCommunicationStrategy(strategy) {
  console.log('\n=== 6. CUSTOMER COMMUNICATION STRATEGY ===\n');
  console.log(strategy.guidance);

  if (strategy.usersNotifiedNote) {
    console.log(strategy.usersNotifiedNote);
  }

  if (strategy.relevanceEffects?.length > 0) {
    console.log('\nPlayground evidence relevance:');
    for (const effect of strategy.relevanceEffects) {
      console.log(`- ${effect.instruction}`);
    }
  }
}

function parseArgs(argv) {
  const queryParts = [];
  let investigationPath = null;
  let resume = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === '--investigation') {
      if (investigationPath !== null) {
        throw new Error('--investigation may be supplied only once');
      }
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--investigation requires a file path');
      }
      investigationPath = value;
      index += 1;
      continue;
    }

    if (arg === '--resume') {
      if (resume) throw new Error('--resume may be supplied only once');
      resume = true;
      continue;
    }

    if (arg.startsWith('--')) {
      throw new Error(`unsupported argument: ${arg}`);
    }

    queryParts.push(arg);
  }

  if (resume && !investigationPath) {
    throw new Error('--resume requires --investigation');
  }
  if (investigationPath && queryParts.length > 0) {
    throw new Error(
      'query text cannot be combined with --investigation; use the persisted InvestigationContext'
    );
  }

  return {
    queryText: queryParts.join(' ').trim(),
    investigationPath,
    resume,
  };
}

function serializeMatchResult(row, rank) {
  return {
    rank,
    issue: {
      number: row.doc.issue.number,
      title: row.doc.issue.title,
      url: row.doc.issue.html_url,
      engine: row.doc.engine,
    },
    rawScore: row.rawScore,
    multiplier: row.multiplier,
    finalScore: row.finalScore,
    termContributions: row.termContributions.map((term) => ({
      term: term.term,
      contribution: term.contribution,
    })),
  };
}

function rerunTimelineStatus(outcome) {
  if (
    outcome.state === STATE_RERAN ||
    outcome.state === STATE_NO_SEARCH ||
    outcome.state === STATE_NOT_REPRODUCIBLE
  ) {
    return 'completed';
  }
  if (outcome.state === STATE_FAILED) return 'failed';
  return 'failed';
}

function rerunTimelineReason(outcome, subject) {
  if (outcome.state === STATE_RERAN) {
    return `${subject} search evidence was available from ${outcome.servedFrom ?? 'the re-run path'}`;
  }

  return outcome.reason || `${subject} search did not complete`;
}


function rerunTimelineResult(outcome, { responseReference = null } = {}) {
  if (!responseReference) return outcome;

  const { result, ...withoutStoredResponse } = outcome;
  return {
    ...withoutStoredResponse,
    storedResponseReference: {
      stepId: responseReference.stepId,
      cacheKey: responseReference.cacheKey,
      note:
        'This path resolved to the same stored response already preserved by the referenced Timeline step',
    },
  };
}

function confidenceResult(signals) {
  const matched = signals.filter((signal) => signal.passed).length;
  return {
    signals,
    matched,
    total: signals.length,
    tier: confidenceTier(matched),
  };
}

async function recordStep(
  investigationState,
  step
) {
  if (!investigationState) return null;

  return recordTimelineStep(
    investigationState.filePath,
    investigationState.artifact,
    step
  );
}

async function recordSkippedSteps(
  investigationState,
  ids,
  reason
) {
  if (!investigationState) return;

  for (const id of ids) {
    await recordStep(investigationState, {
      id,
      status: 'skipped',
      reason,
      inputs: {},
      provenance: {},
      result: null,
    });
  }
}

async function finishNoMatchTimeline(investigationState) {
  if (!investigationState) return;

  const phaseState = assertLegalVerdictTimelinePhase(
    investigationState.artifact
  );
  if (phaseState.phase !== VERDICT_PHASE_NO_MATCH_FINALIZING) {
    throw new Error(
      `no-match finalization requires ${VERDICT_PHASE_NO_MATCH_FINALIZING} phase; current phase is ${phaseState.phase}`
    );
  }
  const remainingIds = phaseState.canonicalStepIds.slice(
    investigationState.artifact.timeline.length
  );

  await recordSkippedSteps(
    investigationState,
    remainingIds,
    NO_MATCH_REASON
  );
}

async function recordNoObservationRelevanceStep(investigationState) {
  return recordStep(investigationState, {
    id: PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
    status: 'skipped',
    reason: NO_EXECUTABLE_OBSERVATIONS_REASON,
    inputs: {
      successfulObservationCount: 0,
    },
    provenance: {
      component: 'scripts/playground-evidence-relevance.mjs',
      derivation: 'assemblePlaygroundObservations',
    },
    result: null,
  });
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function printRelevanceHandoff(investigationState, observationCount) {
  const investigationPath = displayPath(investigationState.filePath);
  const quotedInvestigation = shellQuote(investigationPath);
  const submission = "'<cse-judgment.json>'";

  console.log('\n=== 5. PLAYGROUND EVIDENCE RELEVANCE ===\n');
  console.log(
    `Verdict paused after response comparison because ${observationCount} unique successful Playground observation(s) require genuine CSE relevance judgment.`
  );
  console.log(
    'SupportLoop did not create a behaviour under review, a deferred judgment, a classification, or CSE-confirmed provenance.'
  );
  console.log('\nNext workflow:');
  console.log('1. Author a CSE judgment submission JSON file.');
  console.log(
    `2. Validate it: node scripts/playground-evidence-relevance-submission.mjs --investigation ${quotedInvestigation} --submission ${submission}`
  );
  console.log(
    `3. Persist it: node scripts/playground-evidence-relevance-persistence.mjs --investigation ${quotedInvestigation} --submission ${submission}`
  );
  console.log(
    `4. Resume Verdict: node scripts/verdict.mjs --investigation ${quotedInvestigation} --resume`
  );
}

function requirePersistedGuidanceContext(artifact) {
  const repositoryStep = artifact.timeline[2];
  const result = repositoryStep?.result;

  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error(
      'repository_state has no persisted result for downstream replay'
    );
  }

  const verdict = result.verdict;
  if (typeof verdict !== 'string' || !NEXT_BEST_ACTION[verdict]) {
    throw new Error(
      'repository_state.result.verdict is not recognized for downstream replay'
    );
  }

  const repositoryState = result.repositoryState;
  if (
    !repositoryState ||
    typeof repositoryState !== 'object' ||
    Array.isArray(repositoryState)
  ) {
    throw new Error(
      'repository_state.result.repositoryState is required for downstream replay'
    );
  }

  for (const field of [
    'priorities',
    'workflow',
    'outcomes',
    'communication',
  ]) {
    if (!Array.isArray(repositoryState[field])) {
      throw new Error(
        `repository_state.result.repositoryState.${field} must be an array`
      );
    }
  }

  return {
    verdict,
    repositoryState,
    stateVerificationNote: result.stateVerificationNote ?? null,
    verificationNote: result.activity?.verificationNote ?? null,
  };
}

function relevanceGateInput(relevanceStep) {
  return {
    stepId: PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
    status: relevanceStep.status,
  };
}

function assertPersistedRelevanceEffects(
  value,
  label,
  { required = false } = {}
) {
  if (value === undefined) {
    if (required) {
      throw new Error(`${label} is required when relevance judgments exist`);
    }
    return;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }

  for (const [index, effect] of value.entries()) {
    if (
      !effect ||
      typeof effect !== 'object' ||
      Array.isArray(effect) ||
      typeof effect.scope !== 'string' ||
      typeof effect.instruction !== 'string'
    ) {
      throw new Error(`${label}[${index}] is not valid for replay`);
    }
  }
}

function assertExistingNextActionMatchesConsumption(
  existingNextAction,
  expectedActions,
  expectedRelevanceEffects
) {
  const actions = existingNextAction.result?.actions;
  if (
    !Array.isArray(actions) ||
    actions.some((action) => typeof action !== 'string')
  ) {
    throw new Error(
      'persisted next_best_action result is not valid for replay'
    );
  }

  const relevanceEffects =
    existingNextAction.result?.relevanceEffects;
  assertPersistedRelevanceEffects(
    relevanceEffects,
    'persisted next_best_action result.relevanceEffects',
    { required: expectedRelevanceEffects.length > 0 }
  );

  const comparableEffects = relevanceEffects ?? [];
  if (!isDeepStrictEqual(comparableEffects, expectedRelevanceEffects)) {
    throw new Error(
      'persisted next_best_action relevance effects do not match the persisted relevance judgments'
    );
  }

  if (!isDeepStrictEqual(actions, expectedActions)) {
    throw new Error(
      'persisted next_best_action actions do not match the relevance-aware downstream output'
    );
  }

  return actions;
}

function nextBestActionReason(relevanceStep) {
  if (relevanceStep.status === 'completed') {
    return 'Next actions consumed the persisted scoped Playground relevance judgments together with the repository verdict and verification notes';
  }

  return 'Next actions were selected from the persisted repository verdict and verification notes after Playground evidence relevance recorded no successful observations';
}

function customerCommunicationReason(relevanceStep) {
  if (relevanceStep.status === 'completed') {
    return 'Customer communication guidance consumed the persisted scoped Playground relevance judgments together with the repository verdict without adding unsupported commitments';
  }

  return 'Customer communication guidance was derived from the persisted repository verdict after Playground evidence relevance recorded no successful observations, without adding unsupported commitments';
}

async function appendPersistedDownstreamGuidance(investigationState) {
  const phaseState = assertLegalVerdictTimelinePhase(
    investigationState.artifact
  );
  if (phaseState.phase !== VERDICT_PHASE_RELEVANCE_COMPLETE) {
    throw new Error(
      `downstream guidance requires ${VERDICT_PHASE_RELEVANCE_COMPLETE} phase; current phase is ${phaseState.phase}`
    );
  }

  const {
    verdict,
    repositoryState,
    stateVerificationNote,
    verificationNote,
  } = requirePersistedGuidanceContext(investigationState.artifact);
  const relevanceStep = phaseState.relevanceStep;
  const relevanceConsumption =
    buildPlaygroundEvidenceRelevanceConsumption(
      investigationState.artifact.timeline,
      relevanceStep
    );
  const expectedNextActions = [
    ...relevanceConsumption.nextBestActionEffects.map(
      (effect) => effect.instruction
    ),
    ...buildNextBestActions(
      verdict,
      verificationNote,
      stateVerificationNote,
      repositoryState
    ),
  ];

  const existingNextAction = investigationState.artifact.timeline[9] ?? null;
  if (existingNextAction) {
    const actions = assertExistingNextActionMatchesConsumption(
      existingNextAction,
      expectedNextActions,
      relevanceConsumption.nextBestActionEffects
    );
    printNextBestAction(actions);
  } else {
    const nextActionStartedAt = new Date().toISOString();
    const actions = expectedNextActions;
    printNextBestAction(actions);

    await recordStep(investigationState, {
      id: NEXT_BEST_ACTION_STEP_ID,
      status: 'completed',
      reason: nextBestActionReason(relevanceStep),
      startedAt: nextActionStartedAt,
      completedAt: new Date().toISOString(),
      inputs: {
        verdict,
        stateVerificationNote,
        activityVerificationNote: verificationNote,
        usersNotified:
          repositoryState.communication.includes('users notified'),
        playgroundEvidenceRelevance: relevanceGateInput(relevanceStep),
      },
      provenance: {
        component: 'scripts/verdict.mjs',
        replaySource: 'investigation_timeline',
      },
      result: {
        actions,
        relevanceEffects:
          relevanceConsumption.nextBestActionEffects,
      },
    });
  }

  const existingCommunication =
    investigationState.artifact.timeline[10] ?? null;
  if (existingCommunication) {
    const strategy = existingCommunication.result;
    if (
      !strategy ||
      typeof strategy !== 'object' ||
      Array.isArray(strategy) ||
      typeof strategy.guidance !== 'string'
    ) {
      throw new Error(
        'persisted customer_communication_strategy result is not valid for replay'
      );
    }
    assertPersistedRelevanceEffects(
      strategy.relevanceEffects,
      'persisted customer_communication_strategy result.relevanceEffects'
    );
    printCommunicationStrategy(strategy);
  } else {
    const communicationStartedAt = new Date().toISOString();
    const strategy = {
      ...buildCommunicationStrategy(verdict, repositoryState),
      relevanceEffects:
        relevanceConsumption.customerCommunicationEffects,
    };
    printCommunicationStrategy(strategy);

    await recordStep(investigationState, {
      id: CUSTOMER_COMMUNICATION_STEP_ID,
      status: 'completed',
      reason: customerCommunicationReason(relevanceStep),
      startedAt: communicationStartedAt,
      completedAt: new Date().toISOString(),
      inputs: {
        verdict,
        usersNotified:
          repositoryState.communication.includes('users notified'),
        playgroundEvidenceRelevance: relevanceGateInput(relevanceStep),
      },
      provenance: {
        component: 'scripts/verdict.mjs',
        replaySource: 'investigation_timeline',
      },
      result: strategy,
    });
  }

  const rootCauseCheckpoint = assertLegalVerdictTimelinePhase(
    investigationState.artifact
  );
  if (
    rootCauseCheckpoint.phase === VERDICT_PHASE_FINALIZED &&
    rootCauseCheckpoint.timelineContractVersion ===
      LEGACY_TIMELINE_CONTRACT_VERSION
  ) {
    return;
  }
  if (
    rootCauseCheckpoint.phase !==
    VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER
  ) {
    throw new Error(
      'Verdict did not reach the Root Cause Explorer checkpoint'
    );
  }

  const rootCauseExplorerStep =
    await recordRootCauseExplorerTimelineStep(investigationState);
  printRootCauseExplorerTimelineResult(rootCauseExplorerStep);

  const finalized = assertLegalVerdictTimelinePhase(
    investigationState.artifact
  );
  if (finalized.phase !== VERDICT_PHASE_FINALIZED) {
    throw new Error(
      'Root Cause Explorer did not reach a finalized Timeline phase'
    );
  }
}

async function printFooter({ artifact = null } = {}) {
  console.log('\n---');
  if (artifact) {
    const matchingStep = artifact.timeline.find(
      (step) => step.id === 'issue_matching'
    );
    const modifiedAt = matchingStep?.provenance?.corpus?.modifiedAt;
    console.log(
      `Corpus file modified: ${modifiedAt ?? 'not recorded in persisted matching provenance'}`
    );
  } else {
    try {
      const st = await stat(DATA_PATH);
      console.log(`Corpus file modified: ${st.mtime.toString()}`);
    } catch (err) {
      console.log(`Corpus file modified: unknown (${err.message})`);
    }
  }
  console.log('This tool ranks candidates. The Customer Success Engineer decides.');
}

// ---- Main -------------------------------------------------------

async function main() {
  const parsedArgs = parseArgs(process.argv.slice(2));

  let investigationState = null;
  let investigationPhaseState = null;
  let queryText = parsedArgs.queryText;
  let customerDescription = queryText;
  let customerLink = null;

  if (parsedArgs.investigationPath) {
    const loaded = await loadInvestigation(parsedArgs.investigationPath);
    investigationState = loaded;
    investigationPhaseState = assertLegalVerdictTimelinePhase(
      loaded.artifact
    );

    if (parsedArgs.resume) {
      if (
        investigationPhaseState.phase !==
        VERDICT_PHASE_RELEVANCE_COMPLETE
      ) {
        throw new Error(
          `--resume requires ${VERDICT_PHASE_RELEVANCE_COMPLETE} phase; current phase is ${investigationPhaseState.phase}`
        );
      }
      if (investigationPhaseState.relevanceStep.status !== 'completed') {
        throw new Error(
          '--resume is only for a completed CSE relevance judgment; zero-observation relevance skips continue without --resume'
        );
      }

      console.log('Resuming from persisted Playground evidence relevance.');
      console.log(`Investigation: ${displayPath(loaded.filePath)}\n`);
      await appendPersistedDownstreamGuidance(investigationState);
      printTimelineView(investigationState.artifact, {
        filePath: investigationState.filePath,
      });
      await printFooter({ artifact: investigationState.artifact });
      return;
    }

    if (
      investigationPhaseState.phase ===
      VERDICT_PHASE_NO_MATCH_FINALIZING
    ) {
      await finishNoMatchTimeline(investigationState);
      console.log(
        'No issue matched above the evidence floor. Remaining downstream steps were skipped without rerunning historical work.'
      );
      printTimelineView(investigationState.artifact, {
        filePath: investigationState.filePath,
      });
      await printFooter({ artifact: investigationState.artifact });
      return;
    }

    if (
      investigationPhaseState.phase ===
      VERDICT_PHASE_AWAITING_RELEVANCE
    ) {
      printRelevanceHandoff(
        investigationState,
        investigationPhaseState.observations.length
      );
      printTimelineView(investigationState.artifact, {
        filePath: investigationState.filePath,
      });
      await printFooter({ artifact: investigationState.artifact });
      return;
    }

    if (
      investigationPhaseState.phase ===
      VERDICT_PHASE_RELEVANCE_NOT_REQUIRED
    ) {
      console.log(
        'No successful Playground re-run observation requires relevance judgment. Continuing from persisted evidence.'
      );
      await recordNoObservationRelevanceStep(investigationState);
      await appendPersistedDownstreamGuidance(investigationState);
      printTimelineView(investigationState.artifact, {
        filePath: investigationState.filePath,
      });
      await printFooter({ artifact: investigationState.artifact });
      return;
    }

    if (
      investigationPhaseState.phase ===
      VERDICT_PHASE_RELEVANCE_COMPLETE
    ) {
      if (investigationPhaseState.relevanceStep.status === 'completed') {
        const quotedPath = shellQuote(displayPath(loaded.filePath));
        console.log(
          'A valid completed CSE relevance step is present. Resume Verdict with:'
        );
        console.log(
          `node scripts/verdict.mjs --investigation ${quotedPath} --resume`
        );
        return;
      }

      console.log(
        'No successful Playground re-run observation requires relevance judgment. Continuing from the persisted factual skip.'
      );
      await appendPersistedDownstreamGuidance(investigationState);
      printTimelineView(investigationState.artifact, {
        filePath: investigationState.filePath,
      });
      await printFooter({ artifact: investigationState.artifact });
      return;
    }

    if (
      investigationPhaseState.phase ===
      VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER
    ) {
      console.log(
        'Continuing from the complete persisted Verdict prefix into Root Cause Explorer.'
      );
      const rootCauseExplorerStep =
        await recordRootCauseExplorerTimelineStep(investigationState);
      printRootCauseExplorerTimelineResult(rootCauseExplorerStep);
      const finalized = assertLegalVerdictTimelinePhase(
        investigationState.artifact
      );
      if (finalized.phase !== VERDICT_PHASE_FINALIZED) {
        throw new Error(
          'Root Cause Explorer did not reach a finalized Timeline phase'
        );
      }
      printTimelineView(investigationState.artifact, {
        filePath: investigationState.filePath,
      });
      await printFooter({ artifact: investigationState.artifact });
      return;
    }

    if (investigationPhaseState.phase === VERDICT_PHASE_FINALIZED) {
      throw new Error(
        'investigation is already finalized; Verdict will not append duplicate downstream steps'
      );
    }

    if (
      investigationPhaseState.phase !==
      VERDICT_PHASE_FRESH_EVIDENCE_COLLECTION
    ) {
      throw new Error(
        `unsupported Verdict Timeline phase: ${investigationPhaseState.phase}`
      );
    }

    customerDescription =
      loaded.artifact.context.customerDescription || '';
    queryText =
      loaded.artifact.context.matcherQueryText ||
      customerDescription;
    customerLink =
      loaded.artifact.context.evidence?.request?.value || null;
  }

  if (!queryText) {
    console.error(
      'Usage: node scripts/verdict.mjs "customer complaint text" OR node scripts/verdict.mjs --investigation "data/investigations/<id>.json" [--resume]'
    );
    process.exit(1);
  }

  const matchingStartedAt = new Date().toISOString();
  const raw = await readFile(DATA_PATH, 'utf8');
  const issues = JSON.parse(raw);
  const corpusProvenance = investigationState
    ? await buildFileProvenance(DATA_PATH, raw, {
        issueCount: issues.length,
      })
    : null;

  const idx = buildIndex(issues);
  const knownEngines = await loadKnownEngines();
  const structuredEngine =
    investigationState?.artifact.context.evidence?.engine?.value ?? null;

  const {
    results,
    preMultiplierResults,
    queryTerms,
    expansions,
    queryEngine,
    detectedQueryEngine,
  } = search(
    idx,
    queryText,
    knownEngines,
    investigationState && structuredEngine
      ? { queryEngineOverride: structuredEngine }
      : undefined
  );

  console.log(`Query: "${queryText}"\n`);
  if (investigationState) {
    console.log(
      `Investigation: ${displayPath(investigationState.filePath)}\n`
    );
  }

  await recordStep(investigationState, {
    id: 'issue_matching',
    status: 'completed',
    reason:
      results.length > 0
        ? 'Matcher ranked repository issue candidates above the evidence floor'
        : 'Matcher returned no repository issue candidates above the evidence floor',
    startedAt: matchingStartedAt,
    completedAt: new Date().toISOString(),
    inputs: {
      customerDescription,
      matcherQueryText: queryText,
      structuredEngine,
      effectiveQueryEngine: queryEngine,
      queryEngineSource:
        investigationState && structuredEngine
          ? investigationState.artifact.context.evidence.engine.source
          : 'matcher_detection',
      detectedQueryEngine,
      queryTerms,
      synonymExpansions: expansions,
    },
    provenance: {
      component: 'scripts/match.mjs',
      corpus: corpusProvenance,
    },
    result: {
      selectedIssue:
        results.length > 0
          ? {
              number: results[0].doc.issue.number,
              title: results[0].doc.issue.title,
              url: results[0].doc.issue.html_url,
              engine: results[0].doc.engine,
            }
          : null,
      productionRanking: results.map((row, index) =>
        serializeMatchResult(row, index + 1)
      ),
      preMultiplierRanking: preMultiplierResults.map((row, index) =>
        serializeMatchResult(row, index + 1)
      ),
    },
  });

  if (results.length === 0) {
    console.log(
      'No issues matched this query above the evidence floor. No verdict to produce.'
    );

    await finishNoMatchTimeline(investigationState);

    if (investigationState) {
      printTimelineView(investigationState.artifact, {
        filePath: investigationState.filePath,
      });
    }

    await printFooter({
      artifact: investigationState?.artifact ?? null,
    });
    return;
  }

  const now = new Date();
  const top = results[0];
  const issue = top.doc.issue;

  printTopMatch(issue, now);

  const repositoryStartedAt = new Date().toISOString();
  const repositoryState = resolveRepositoryState(issue);
  const verdict = resolveVerdict(repositoryState);
  const stateVerificationNote = printVerdict(
    verdict,
    repositoryState
  );

  const { state: activity, verificationNote } =
    printRepositoryActivity(
      issue,
      repositoryState,
      now
    );

  await recordStep(investigationState, {
    id: 'repository_state',
    status: 'completed',
    reason:
      'Repository labels and observed issue activity were interpreted without inferring engineering state beyond the recorded evidence',
    startedAt: repositoryStartedAt,
    completedAt: new Date().toISOString(),
    inputs: {
      issue: {
        number: issue.number,
        title: issue.title,
        url: issue.html_url,
        labels: [...(issue.labels || [])],
        updatedAt: issue.updated_at,
        comments: issue.comments,
      },
    },
    provenance: {
      component: 'scripts/verdict.mjs',
      corpus: corpusProvenance,
    },
    result: {
      verdict,
      diagnosis: VERDICT_DIAGNOSIS[verdict] ?? null,
      repositoryState: {
        statuses: [...repositoryState.statuses],
        priorities: [...repositoryState.priorities],
        workflow: [...repositoryState.workflow],
        outcomes: [...repositoryState.outcomes],
        communication: [...repositoryState.communication],
      },
      stateVerificationNote,
      activity: {
        state: activity,
        daysSinceUpdate: daysBetween(
          issue.updated_at,
          now
        ),
        comments: issue.comments,
        verificationNote,
      },
    },
  });

  const confidenceStartedAt = new Date().toISOString();
  const confidenceSignals = computeConfidenceSignals({
    results,
    preMultiplierResults,
    queryEngine,
  });
  const confidence = confidenceResult(confidenceSignals);
  printConfidence(confidenceSignals);

  await recordStep(investigationState, {
    id: 'match_confidence',
    status: 'completed',
    reason:
      'Confidence was evaluated from four deterministic signals using the production ranking and the pre-multiplier BM25 view',
    startedAt: confidenceStartedAt,
    completedAt: new Date().toISOString(),
    inputs: {
      queryEngine,
      topIssue: {
        number: issue.number,
        engine: top.doc.engine,
        finalScore: top.finalScore,
      },
      secondIssue:
        results[1]
          ? {
              number: results[1].doc.issue.number,
              engine: results[1].doc.engine,
              finalScore: results[1].finalScore,
            }
          : null,
      preMultiplierTopThree: preMultiplierResults
        .slice(0, 3)
        .map((row, index) =>
          serializeMatchResult(row, index + 1)
        ),
    },
    provenance: {
      component: 'scripts/verdict.mjs',
    },
    result: confidence,
  });

  // Block 4 is still owned by rerun.mjs. The Timeline records its structured
  // result but does not redefine the four Live Re-run machine states.
  const reportedRerunStartedAt = new Date().toISOString();
  const rerun = await rerunForIssue(
    issue,
    top.doc.engine,
    {
      apiKey: process.env.SERPAPI_KEY,
      now,
    }
  );
  printRerun(rerun);

  await recordStep(investigationState, {
    id: 'reported_search_rerun',
    status: rerunTimelineStatus(rerun),
    reason: rerunTimelineReason(
      rerun,
      'Reported'
    ),
    startedAt: reportedRerunStartedAt,
    completedAt: new Date().toISOString(),
    inputs: {
      issueNumber: issue.number,
      issueEngine: top.doc.engine,
      reportedPlaygroundLink: rerun.link ?? null,
    },
    provenance: {
      component: 'scripts/rerun.mjs',
    },
    result: rerun,
  });

  let customerOutcome = null;

  if (customerLink) {
    const customerStartedAt = new Date().toISOString();
    customerOutcome = await rerunCustomerLink(
      customerLink,
      {
        apiKey: process.env.SERPAPI_KEY,
        now,
      }
    );

    const sameStoredResponse =
      customerOutcome.cacheKey &&
      rerun.cacheKey &&
      customerOutcome.cacheKey === rerun.cacheKey &&
      customerOutcome.state === STATE_RERAN &&
      rerun.state === STATE_RERAN;

    await recordStep(investigationState, {
      id: 'customer_search_rerun',
      status: rerunTimelineStatus(customerOutcome),
      reason: rerunTimelineReason(
        customerOutcome,
        'Customer'
      ),
      startedAt: customerStartedAt,
      completedAt: new Date().toISOString(),
      inputs: {
        playgroundUrl: customerLink,
      },
      provenance: {
        component: 'scripts/rerun.mjs',
        evidenceSource:
          investigationState?.artifact.context.evidence
            ?.request?.source ?? null,
      },
      result: rerunTimelineResult(
        customerOutcome,
        sameStoredResponse
          ? {
              responseReference: {
                stepId: 'reported_search_rerun',
                cacheKey: rerun.cacheKey,
              },
            }
          : undefined
      ),
    });

    const comparisonStartedAt =
      new Date().toISOString();

    if (
      customerOutcome.parsed &&
      rerun.parsed
    ) {
      const requestComparison = compareParams(
        customerOutcome.parsed.params,
        rerun.parsed.params
      );

      await recordStep(investigationState, {
        id: 'request_comparison',
        status: 'completed',
        reason:
          'Customer and reported request parameters were compared deterministically',
        startedAt: comparisonStartedAt,
        completedAt: new Date().toISOString(),
        inputs: {
          customerParams:
            customerOutcome.parsed.params,
          reportedParams: rerun.parsed.params,
        },
        provenance: {
          component: 'scripts/rerun.mjs',
          comparison:
            'compareParams(customer, reported)',
        },
        result: requestComparison,
      });
    } else {
      await recordStep(investigationState, {
        id: 'request_comparison',
        status: 'skipped',
        reason:
          'Both searches must parse successfully before their parameters can be compared',
        startedAt: comparisonStartedAt,
        completedAt: new Date().toISOString(),
        inputs: {
          customerParsed:
            Boolean(customerOutcome.parsed),
          reportedParsed: Boolean(rerun.parsed),
        },
        provenance: {
          component: 'scripts/rerun.mjs',
        },
        result: null,
      });
    }

    const responseComparisonStartedAt =
      new Date().toISOString();

    if (
      customerOutcome.state !== STATE_RERAN ||
      rerun.state !== STATE_RERAN
    ) {
      await recordStep(investigationState, {
        id: 'response_shape_comparison',
        status: 'skipped',
        reason:
          'Both searches must have a re-run result before response shapes can be compared',
        startedAt: responseComparisonStartedAt,
        completedAt: new Date().toISOString(),
        inputs: {
          customerState: customerOutcome.state,
          reportedState: rerun.state,
        },
        provenance: {
          component: 'scripts/rerun.mjs',
        },
        result: null,
      });
    } else if (
      customerOutcome.cacheKey &&
      customerOutcome.cacheKey === rerun.cacheKey
    ) {
      await recordStep(investigationState, {
        id: 'response_shape_comparison',
        status: 'skipped',
        reason:
          'Both paths resolve to one search and one stored response, so comparing the response against itself would not be evidence',
        startedAt: responseComparisonStartedAt,
        completedAt: new Date().toISOString(),
        inputs: {
          customerCacheKey:
            customerOutcome.cacheKey,
          reportedCacheKey: rerun.cacheKey,
        },
        provenance: {
          component: 'scripts/rerun.mjs',
        },
        result: null,
      });
    } else {
      const responseComparison =
        compareResultShapes(
          customerOutcome.result,
          rerun.result
        );

      await recordStep(investigationState, {
        id: 'response_shape_comparison',
        status: 'completed',
        reason:
          'Customer and reported response shapes were compared deterministically',
        startedAt: responseComparisonStartedAt,
        completedAt: new Date().toISOString(),
        inputs: {
          customerCacheKey:
            customerOutcome.cacheKey ?? null,
          reportedCacheKey: rerun.cacheKey ?? null,
        },
        provenance: {
          component: 'scripts/rerun.mjs',
          comparison:
            'compareResultShapes(customer, reported)',
        },
        result: responseComparison,
      });
    }

    printCustomerRerun(
      customerOutcome,
      rerun
    );
  } else {
    const requestEvidence =
      investigationState?.artifact.context.evidence
        ?.request ?? null;
    const customerSkipReason =
      requestEvidence?.reason ||
      'No customer Playground URL was supplied';

    await recordSkippedSteps(
      investigationState,
      [
        'customer_search_rerun',
        'request_comparison',
        'response_shape_comparison',
      ],
      customerSkipReason
    );
  }

  if (investigationState) {
    const checkpoint = assertLegalVerdictTimelinePhase(
      investigationState.artifact
    );

    if (checkpoint.phase === VERDICT_PHASE_AWAITING_RELEVANCE) {
      printRelevanceHandoff(
        investigationState,
        checkpoint.observations.length
      );
      printTimelineView(investigationState.artifact, {
        filePath: investigationState.filePath,
      });
      await printFooter({ artifact: investigationState.artifact });
      return;
    }

    if (checkpoint.phase === VERDICT_PHASE_RELEVANCE_NOT_REQUIRED) {
      console.log(
        '\nNo successful Playground re-run observation requires relevance judgment. SupportLoop will record a factual skipped relevance step and continue.'
      );
      await recordNoObservationRelevanceStep(investigationState);
      await appendPersistedDownstreamGuidance(investigationState);
      printTimelineView(investigationState.artifact, {
        filePath: investigationState.filePath,
      });
      await printFooter({ artifact: investigationState.artifact });
      return;
    }

    throw new Error(
      `fresh evidence collection reached unexpected phase ${checkpoint.phase}`
    );
  }

  const nextActionStartedAt = new Date().toISOString();
  const actions = buildNextBestActions(
    verdict,
    verificationNote,
    stateVerificationNote,
    repositoryState
  );
  printNextBestAction(actions);

  await recordStep(investigationState, {
    id: 'next_best_action',
    status: 'completed',
    reason:
      'Next actions were selected from the repository verdict and verification notes',
    startedAt: nextActionStartedAt,
    completedAt: new Date().toISOString(),
    inputs: {
      verdict,
      stateVerificationNote,
      activityVerificationNote:
        verificationNote,
      usersNotified:
        repositoryState.communication.includes(
          'users notified'
        ),
    },
    provenance: {
      component: 'scripts/verdict.mjs',
    },
    result: {
      actions,
    },
  });

  const communicationStartedAt =
    new Date().toISOString();
  const strategy = buildCommunicationStrategy(
    verdict,
    repositoryState
  );
  printCommunicationStrategy(strategy);

  await recordStep(investigationState, {
    id: 'customer_communication_strategy',
    status: 'completed',
    reason:
      'Customer communication guidance was derived from the repository verdict without adding unsupported commitments',
    startedAt: communicationStartedAt,
    completedAt: new Date().toISOString(),
    inputs: {
      verdict,
      usersNotified:
        repositoryState.communication.includes(
          'users notified'
        ),
    },
    provenance: {
      component: 'scripts/verdict.mjs',
    },
    result: strategy,
  });

  if (investigationState) {
    printTimelineView(
      investigationState.artifact,
      {
        filePath: investigationState.filePath,
      }
    );
  }

  await printFooter();
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error('Fatal error:', err.message || err);
    process.exit(1);
  });
}
