#!/usr/bin/env node
// Audits status-label combinations in the current open-issue corpus.
//
// The family definitions intentionally mirror scripts/verdict.mjs:
//   priority/planning, workflow, outcome, customer communication.
//
// This script is analysis tooling, not runtime logic. It reads data/issues.json,
// writes nothing, spends no API searches, and reports examples for manual review.
//
// Important scope limit: fetch-issues.mjs stores OPEN issues only. This audit can
// validate patterns in that snapshot, but it cannot prove that a combination
// does not occur among closed issues.

import { readFileSync } from 'node:fs';

const ISSUES_PATH = 'data/issues.json';

const PRIORITY_LABELS = [
  'status: freezer',
  'status: queued',
  'status: prioritized',
  'status: urgent',
  'status: doom',
];

const WORKFLOW_LABELS = [
  'status: triage',
  'status: wip',
];

const OUTCOME_LABELS = [
  'status: completed',
  'status: wontfix',
];

const COMMUNICATION_LABELS = [
  'status: users notified',
];

const KNOWN_STATUS_LABELS = new Set([
  ...PRIORITY_LABELS,
  ...WORKFLOW_LABELS,
  ...OUTCOME_LABELS,
  ...COMMUNICATION_LABELS,
]);

const EXAMPLE_LIMIT = 8;

function loadIssues() {
  const raw = readFileSync(ISSUES_PATH, 'utf8');
  const parsed = JSON.parse(raw);

  if (!Array.isArray(parsed)) {
    throw new Error(`${ISSUES_PATH} must contain a JSON array`);
  }

  return parsed;
}

function statusLabels(issue) {
  return [...new Set(
    (issue.labels || [])
      .map((label) => String(label).trim().toLowerCase())
      .filter((label) => label.startsWith('status:'))
  )].sort();
}

function labelsFrom(issue, allowedLabels) {
  const allowed = new Set(allowedLabels);
  return statusLabels(issue).filter((label) => allowed.has(label));
}

function combinationKey(labels) {
  return labels.length === 0
    ? '(no status label)'
    : labels.join(' + ');
}

function issueRef(issue) {
  return `#${issue.number}`;
}

function increment(map, key, issue) {
  if (!map.has(key)) {
    map.set(key, {
      count: 0,
      examples: [],
    });
  }

  const entry = map.get(key);
  entry.count += 1;

  if (entry.examples.length < EXAMPLE_LIMIT) {
    entry.examples.push(issueRef(issue));
  }
}

function sortedEntries(map) {
  return [...map.entries()].sort((a, b) => {
    const countDifference = b[1].count - a[1].count;
    if (countDifference !== 0) return countDifference;

    return a[0].localeCompare(b[0]);
  });
}

function printMap(title, map) {
  console.log(`\n${title}`);
  console.log('-'.repeat(title.length));

  const entries = sortedEntries(map);

  if (entries.length === 0) {
    console.log('None');
    return;
  }

  for (const [key, value] of entries) {
    const examples = value.examples.length
      ? ` | examples: ${value.examples.join(', ')}`
      : '';

    console.log(`${String(value.count).padStart(4)} | ${key}${examples}`);
  }
}

function printIssues(title, issues) {
  console.log(`\n${title}`);
  console.log('-'.repeat(title.length));

  if (issues.length === 0) {
    console.log('None');
    return;
  }

  for (const issue of issues) {
    const statuses = statusLabels(issue);

    console.log(
      `${issueRef(issue)} | ${statuses.join(' + ') || '(no status label)'}`
    );
  }
}

function main() {
  const issues = loadIssues();

  const individualStatusCounts = new Map();
  const exactStatusCombinations = new Map();

  const wipCombinations = new Map();
  const triageCombinations = new Map();
  const usersNotifiedCombinations = new Map();

  const multiplePriorityIssues = [];
  const multipleWorkflowIssues = [];
  const multipleOutcomeIssues = [];
  const completedWithOtherStatusIssues = [];
  const wontfixWithOtherStatusIssues = [];

  const unknownStatusCounts = new Map();
  const noStatusIssues = [];

  for (const issue of issues) {
    const statuses = statusLabels(issue);

    if (statuses.length === 0) {
      noStatusIssues.push(issue);
    }

    increment(
      exactStatusCombinations,
      combinationKey(statuses),
      issue
    );

    for (const status of statuses) {
      increment(individualStatusCounts, status, issue);

      if (!KNOWN_STATUS_LABELS.has(status)) {
        increment(unknownStatusCounts, status, issue);
      }
    }

    const priorities = labelsFrom(issue, PRIORITY_LABELS);
    const workflow = labelsFrom(issue, WORKFLOW_LABELS);
    const outcomes = labelsFrom(issue, OUTCOME_LABELS);

    if (priorities.length > 1) {
      multiplePriorityIssues.push(issue);
    }

    if (workflow.length > 1) {
      multipleWorkflowIssues.push(issue);
    }

    if (outcomes.length > 1) {
      multipleOutcomeIssues.push(issue);
    }

    if (statuses.includes('status: wip')) {
      increment(
        wipCombinations,
        combinationKey(statuses),
        issue
      );
    }

    if (statuses.includes('status: triage')) {
      increment(
        triageCombinations,
        combinationKey(statuses),
        issue
      );
    }

    if (statuses.includes('status: users notified')) {
      increment(
        usersNotifiedCombinations,
        combinationKey(statuses),
        issue
      );
    }

    if (
      statuses.includes('status: completed') &&
      statuses.some((label) => label !== 'status: completed')
    ) {
      completedWithOtherStatusIssues.push(issue);
    }

    if (
      statuses.includes('status: wontfix') &&
      statuses.some((label) => label !== 'status: wontfix')
    ) {
      wontfixWithOtherStatusIssues.push(issue);
    }
  }

  const wipByPriority = new Map();

  for (const priority of PRIORITY_LABELS) {
    const matchingIssues = issues.filter((issue) => {
      const statuses = statusLabels(issue);

      return (
        statuses.includes('status: wip') &&
        statuses.includes(priority)
      );
    });

    if (matchingIssues.length > 0) {
      wipByPriority.set(priority, {
        count: matchingIssues.length,
        examples: matchingIssues
          .slice(0, EXAMPLE_LIMIT)
          .map(issueRef),
      });
    }
  }

  const triageByPriority = new Map();

  for (const priority of PRIORITY_LABELS) {
    const matchingIssues = issues.filter((issue) => {
      const statuses = statusLabels(issue);

      return (
        statuses.includes('status: triage') &&
        statuses.includes(priority)
      );
    });

    if (matchingIssues.length > 0) {
      triageByPriority.set(priority, {
        count: matchingIssues.length,
        examples: matchingIssues
          .slice(0, EXAMPLE_LIMIT)
          .map(issueRef),
      });
    }
  }

  console.log('SupportLoop status-combination audit');
  console.log('====================================');
  console.log(`Source: ${ISSUES_PATH}`);
  console.log(`Issues: ${issues.length}`);
  console.log('Scope: this source is the open-issue snapshot produced by fetch-issues.mjs;');
  console.log('      absence here is not evidence about closed issues in the repository.');

  printMap(
    '1. Individual status-label counts',
    individualStatusCounts
  );

  printMap(
    '2. Every exact status-label combination',
    exactStatusCombinations
  );

  printMap(
    '3. All combinations containing status: wip',
    wipCombinations
  );

  printMap(
    '4. WIP combined with SerpApi priority labels',
    wipByPriority
  );

  printMap(
    '5. All combinations containing status: triage',
    triageCombinations
  );

  printMap(
    '6. Triage combined with SerpApi priority labels',
    triageByPriority
  );

  printMap(
    '7. All combinations containing status: users notified',
    usersNotifiedCombinations
  );

  printIssues(
    '8. Issues carrying more than one priority/planning label',
    multiplePriorityIssues
  );

  printIssues(
    '9. Issues carrying more than one workflow label',
    multipleWorkflowIssues
  );

  printIssues(
    '10. Issues carrying more than one outcome label',
    multipleOutcomeIssues
  );

  printIssues(
    '11. Completed issues carrying any additional status label (inspection only)',
    completedWithOtherStatusIssues
  );

  printIssues(
    '12. Wontfix issues carrying any additional status label (inspection only)',
    wontfixWithOtherStatusIssues
  );

  printMap(
    '13. Unrecognized status labels',
    unknownStatusCounts
  );

  console.log('\n14. Issues with no status label');
  console.log('-------------------------------');
  console.log(`${noStatusIssues.length}`);

  if (noStatusIssues.length > 0) {
    console.log(
      `Examples: ${noStatusIssues
        .slice(0, EXAMPLE_LIMIT)
        .map(issueRef)
        .join(', ')}`
    );
  }
}

main();
