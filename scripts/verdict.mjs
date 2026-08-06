#!/usr/bin/env node
// scripts/verdict.mjs
// Turns the top match.mjs result into a support verdict: a translation of
// repository labels into customer-communication guidance. It never predicts
// engineering decisions, never promises timelines, never declares a
// duplicate, and never asserts a workaround exists.
// Usage: node scripts/verdict.mjs "Google Shopping returns duplicate results"

import { readFile, stat } from 'node:fs/promises';
import {
  buildIndex,
  search,
  loadKnownEngines,
  daysBetween,
  DATA_PATH,
} from './match.mjs';
import { rerunForIssue, printRerun } from './rerun.mjs';

// ---- Editable mapping tables -------------------------------------------------------

// Status label -> verdict name. Checked in this order; FIRST MATCH WINS.
// This ordering is a real decision, not an accident: an issue carrying both
// "status: freezer" and "status: wip" (e.g. #30) resolves to Engineering
// Active, because the more recent signal is treated as the truer one.
// Reorder these entries if you decide otherwise.
export const STATUS_TO_VERDICT = [
  { statuses: ['prioritized', 'urgent', 'wip'], verdict: 'Engineering Active' },
  { statuses: ['queued'], verdict: 'Engineering Backlog' },
  { statuses: ['users notified'], verdict: 'Engineering Backlog' },
  { statuses: ['triage'], verdict: 'Needs Assessment' },
  // freezer handled specially in resolveVerdict()
];

export const FREEZER_REVALIDATE_VERDICT = 'Historical Reference (Revalidate)';
export const FREEZER_VERDICT = 'Historical Reference';
export const UNLABELLED_VERDICT = 'Unlabelled';
export const FREEZER_REVALIDATE_MAX_COMMENTS = 0;
export const FREEZER_REVALIDATE_MIN_DAYS_SINCE_UPDATE = 365;

// Verdict name -> one-line internal diagnosis.
export const VERDICT_DIAGNOSIS = {
  'Engineering Active': 'Receiving active engineering attention',
  'Engineering Backlog': 'Accepted into the backlog, not currently receiving active engineering attention',
  'Needs Assessment': 'Awaiting engineering assessment',
  'Historical Reference': 'Historical issue with no current engineering activity',
  'Historical Reference (Revalidate)': 'Historical issue with no current engineering activity and no recorded discussion',
  Unlabelled: 'Not yet categorised in the repository',
};

// Confidence tier rule: signal count -> tier name.
export function confidenceTier(n) {
  if (n === 4) return 'Strong';
  if (n >= 2) return 'Possible';
  return 'Weak';
}

// ---- Repository activity -------------------------------------------------------
// Labels are a lagging indicator: somebody has to remember to change them.
// updated_at and comment count are leading indicators that move on their own.
// This block reports the leading ones separately rather than letting either
// override the other, so the CSE reconciles them instead of the tool guessing.
export const ACTIVITY_RECENT_MAX_DAYS = 30;
export const ACTIVITY_DORMANT_MIN_DAYS = 365;

export const ACTIVITY_RECENT = 'Recent activity on the record';
export const ACTIVITY_QUIET = 'No recent activity on the record';
export const ACTIVITY_DORMANT = 'Dormant';

// What each verdict implies about current engineering attention. Used only to
// detect a contradiction with observed activity, never to change the verdict.
export const VERDICT_IMPLIES_ACTIVITY = {
  'Engineering Active': true,
  'Engineering Backlog': false,
  'Needs Assessment': false,
  'Historical Reference': false,
  'Historical Reference (Revalidate)': false,
  Unlabelled: false,
};

function activityState(issue, now) {
  const sinceUpdate = daysBetween(issue.updated_at, now);
  if (sinceUpdate <= ACTIVITY_RECENT_MAX_DAYS) return ACTIVITY_RECENT;
  if (sinceUpdate >= ACTIVITY_DORMANT_MIN_DAYS) return ACTIVITY_DORMANT;
  return ACTIVITY_QUIET;
}

// Returns a plain-language contradiction line, or null when label and record agree.
function activityContradiction(verdict, state, issue, now) {
  const implies = VERDICT_IMPLIES_ACTIVITY[verdict];
  const sinceUpdate = daysBetween(issue.updated_at, now).toFixed(1);

  if (implies === false && state === ACTIVITY_RECENT) {
    return `The verdict is ${verdict}, but the record was updated ${sinceUpdate} days ago with ${issue.comments} comment(s). The label may be behind the record. Confirm current state before replying.`;
  }
  if (implies === true && state === ACTIVITY_DORMANT) {
    return `The verdict is ${verdict}, but nothing has touched the record in ${sinceUpdate} days. The label may be stale. Confirm current state before replying.`;
  }
  return null;
}

// Verdict name -> next-best-action checklist. One imperative line per item.
export const NEXT_BEST_ACTION = {
  'Engineering Active': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Share the issue link so the customer can track it themselves',
    'Log the customer against the issue for notification if your workflow supports it',
  ],
  'Engineering Backlog': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Share the issue link so the customer can track it themselves',
    'Set expectations that this is accepted but not actively worked',
  ],
  'Needs Assessment': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Collect a playground link and a search inspect link if not already present',
    'Flag internally that this issue is awaiting assessment',
  ],
  'Historical Reference': [
    'Confirm the customer is experiencing this now',
    'Check whether the described behaviour has changed since the issue was last updated',
    'Escalate as a new report if evidence suggests it is still occurring',
  ],
  'Historical Reference (Revalidate)': [
    'Confirm the customer is experiencing this now',
    'Collect a playground link and a search inspect link',
    'Evaluate whether new evidence justifies reopening or filing fresh',
  ],
  Unlabelled: [
    "Confirm the customer's report matches this issue's described behaviour",
    'Collect a playground link and a search inspect link if not already present',
    'Flag internally that this issue has no status label yet',
  ],
};

// Verdict name -> customer communication guidance (2-4 sentences). Guidance
// on what to convey, not a drafted message. No timelines, no workaround
// claims, no sprint language.
export const CUSTOMER_COMMUNICATION_STRATEGY = {
  'Engineering Active': 'Let the customer know their report matches a known issue that engineering is currently working on. Avoid any estimate of when it will be resolved. Do not describe what the fix will involve.',
  'Engineering Backlog': 'Let the customer know their report matches a known issue that has been accepted for future work. Be clear that it is not currently being worked on. Avoid any estimate of when work might begin.',
  'Needs Assessment': 'Let the customer know their report matches an issue that has been raised but not yet assessed by engineering. Avoid characterising it as confirmed or as scheduled. Invite the customer to share any additional detail that would help assessment.',
  'Historical Reference': 'Let the customer know a similar report exists in the historical record but shows no current engineering activity. Avoid implying it is being actively worked or that it was resolved. Ask the customer for current evidence of the behaviour before treating it as confirmed.',
  'Historical Reference (Revalidate)': 'Let the customer know a similar report exists but is old and has no recorded discussion. Ask the customer for current evidence before treating the match as confirmed. Avoid implying this is an active or resolved issue either way.',
  Unlabelled: 'Let the customer know their report resembles an existing entry that has not yet been categorised internally. Avoid stating what will happen to it. Flag it internally for triage rather than making any commitment to the customer.',
};

// ---- Status label extraction -------------------------------------------------------
const KNOWN_STATUSES = [
  'prioritized',
  'urgent',
  'wip',
  'queued',
  'triage',
  'freezer',
  'users notified',
];

function extractStatuses(labels) {
  const lower = (labels || []).map((l) => l.trim().toLowerCase());
  const found = new Set();
  for (const status of KNOWN_STATUSES) {
    if (lower.includes(status) || lower.includes(`status: ${status}`)) {
      found.add(status);
    }
  }
  return found;
}

// ---- Verdict resolution -------------------------------------------------------
function resolveVerdict(issue, now) {
  const statuses = extractStatuses(issue.labels);

  for (const rule of STATUS_TO_VERDICT) {
    if (rule.statuses.some((s) => statuses.has(s))) {
      return rule.verdict;
    }
  }

  if (statuses.has('freezer')) {
    const sinceUpdate = daysBetween(issue.updated_at, now);
    if (
      issue.comments === FREEZER_REVALIDATE_MAX_COMMENTS &&
      sinceUpdate > FREEZER_REVALIDATE_MIN_DAYS_SINCE_UPDATE
    ) {
      return FREEZER_REVALIDATE_VERDICT;
    }
    return FREEZER_VERDICT;
  }

  return UNLABELLED_VERDICT;
}

// ---- Confidence signals -------------------------------------------------------
function engineTokensOf(queryEngine) {
  if (!queryEngine) return new Set();
  return new Set(queryEngine.split(' ').filter(Boolean));
}

function computeConfidenceSignals({ results, queryEngine }) {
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

  // d. The top three results share the same engine
  let topThreeShareEngine = false;
  let topThreeReason;
  if (results.length < 3) {
    topThreeReason = `only ${results.length} result(s) returned, need 3 to compare`;
  } else {
    const [r1, r2, r3] = results;
    if (r1.doc.engine === null) {
      topThreeReason = 'top result has no engine prefix';
    } else if (r1.doc.engine === r2.doc.engine && r2.doc.engine === r3.doc.engine) {
      topThreeShareEngine = true;
      topThreeReason = `all three resolve to "${r1.doc.engine}"`;
    } else {
      topThreeReason = `engines differ: "${r1.doc.engine}", "${r2.doc.engine}", "${r3.doc.engine}"`;
    }
  }
  signals.push({
    label: 'The top three results share the same engine',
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

function printVerdict(verdict) {
  console.log('\n=== 2. VERDICT ===\n');
  console.log(verdict);
  console.log(VERDICT_DIAGNOSIS[verdict] ?? '(no diagnosis defined for this verdict)');
}

function printRepositoryActivity(issue, verdict, now) {
  console.log('\n=== 2b. REPOSITORY ACTIVITY ===\n');
  const state = activityState(issue, now);
  console.log(state);
  console.log(
    `last update ${daysBetween(issue.updated_at, now).toFixed(1)} days ago, ${issue.comments} comment(s)`
  );

  const statuses = extractStatuses(issue.labels);
  if (statuses.has('users notified')) {
    console.log('Customers affected by this issue have already been notified. Check what they were told before replying.');
  }

  const contradiction = activityContradiction(verdict, state, issue, now);
  if (contradiction) {
    console.log(`\nNOTE: ${contradiction}`);
  }
  return { state, contradiction };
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

function printNextBestAction(verdict, contradiction) {
  console.log('\n=== 5. NEXT BEST ACTION ===\n');
  if (contradiction) {
    console.log('- Reconcile the label against the record before anything else, see Repository Activity above');
  }
  const items = NEXT_BEST_ACTION[verdict];
  if (!items) {
    console.log('(no checklist defined for this verdict)');
    return;
  }
  items.forEach((item) => console.log(`- ${item}`));
}

function printCommunicationStrategy(verdict) {
  console.log('\n=== 6. CUSTOMER COMMUNICATION STRATEGY ===\n');
  console.log(CUSTOMER_COMMUNICATION_STRATEGY[verdict] ?? '(no guidance defined for this verdict)');
}

async function printFooter() {
  console.log('\n---');
  try {
    const st = await stat(DATA_PATH);
    console.log(`Corpus pulled: ${st.mtime.toString()}`);
  } catch (err) {
    console.log(`Corpus pulled: unknown (${err.message})`);
  }
  console.log('This tool ranks candidates. The Customer Success Engineer decides.');
}

// ---- Main -------------------------------------------------------
async function main() {
  const queryText = process.argv.slice(2).join(' ').trim();

  if (!queryText) {
    console.error('Usage: node scripts/verdict.mjs "customer complaint text"');
    process.exit(1);
  }

  const raw = await readFile(DATA_PATH, 'utf8');
  const issues = JSON.parse(raw);

  const idx = buildIndex(issues);
  const knownEngines = await loadKnownEngines();
  const { results, queryEngine } = search(idx, queryText, knownEngines);

  console.log(`Query: "${queryText}"\n`);

  if (results.length === 0) {
    console.log('No issues matched this query above the evidence floor. No verdict to produce.');
    return;
  }

  const now = new Date();
  const top = results[0];
  const issue = top.doc.issue;

  printTopMatch(issue, now);

  const verdict = resolveVerdict(issue, now);
  printVerdict(verdict);

  const { contradiction } = printRepositoryActivity(issue, verdict, now);

  printConfidence(computeConfidenceSignals({ results, queryEngine }));

  // Block 4 is printed by rerun.mjs, which owns both the four states and the
  // reproducibility rules. Keeping that logic in one file means the state a
  // verdict reports and the state the re-run acts on can never disagree.
  const rerun = await rerunForIssue(issue, top.doc.engine, {
    apiKey: process.env.SERPAPI_KEY,
    now,
  });
  printRerun(rerun);

  printNextBestAction(verdict, contradiction);
  printCommunicationStrategy(verdict);

  await printFooter();
}

main().catch((err) => {
  console.error('Fatal error:', err.message || err);
  process.exit(1);
});