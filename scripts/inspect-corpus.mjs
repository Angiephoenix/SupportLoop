#!/usr/bin/env node
// scripts/inspect-corpus.mjs
// Reads data/issues.json and prints a corpus-completeness / staleness report.
// Time-relative calculations share one explicit report timestamp.
// The only file this script writes is data/prefixes.txt.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DATA_PATH = path.join(process.cwd(), 'data', 'issues.json');
const PREFIXES_PATH = path.join(process.cwd(), 'data', 'prefixes.txt');

const TYPE_LABELS = ['type: bug', 'type: feature', 'type: improvement'];
const STATUS_NAMES = [
  'freezer',
  'queued',
  'prioritized',
  'urgent',
  'doom',
  'triage',
  'wip',
  'completed',
  'wontfix',
  'users notified',
];

function loadIssues() {
  return readFile(DATA_PATH, 'utf8').then((raw) => JSON.parse(raw));
}

function bodyOf(issue) {
  return issue.body == null ? '' : String(issue.body);
}

function checks(body) {
  const b = body.toLowerCase();
  return {
    playground: b.includes('serpapi.com/playground'),
    searchInspect: b.includes('serpapi.com/searches'),
    anySerpapiLink: b.includes('serpapi.com'),
    imageOrScreenshot:
      b.includes('![') ||
      b.includes('user-images.githubusercontent') ||
      b.includes('github.com/user-attachments'),
    fencedCode: b.includes('```'),
  };
}

function pct(count, total) {
  return `${count} (${((count / total) * 100).toFixed(1)}%)`;
}

function matchTypeLabel(labels) {
  const lower = (labels || []).map((l) => l.trim().toLowerCase());
  for (const t of TYPE_LABELS) {
    if (lower.includes(t)) return t;
  }
  return 'no type label';
}

function matchesStatus(labels, name) {
  const lower = (labels || []).map((l) => l.trim().toLowerCase());
  const target = name.toLowerCase();
  return lower.includes(target) || lower.includes(`status: ${target}`);
}

function median(numbers) {
  if (numbers.length === 0) return null;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return sorted[mid];
}

function daysBetween(fromDateStr, toDate) {
  const from = new Date(fromDateStr);
  const ms = toDate.getTime() - from.getTime();
  return ms / (1000 * 60 * 60 * 24);
}

function printReportMetadata(asOf) {
  console.log('=== REPORT METADATA ===\n');
  console.log('Source: data/issues.json');
  console.log('Scope: open-issue snapshot as produced by scripts/fetch-issues.mjs');
  console.log(`Generated at (UTC): ${asOf.toISOString()}`);
  console.log('Age and staleness calculations use this single timestamp.\n');
}

function printEvidenceCompleteness(issues) {
  console.log('=== 1. EVIDENCE COMPLETENESS ===\n');

  const total = issues.length;
  const overall = {
    playground: 0,
    searchInspect: 0,
    anySerpapiLink: 0,
    imageOrScreenshot: 0,
    fencedCode: 0,
  };

  const perIssueChecks = issues.map((issue) => checks(bodyOf(issue)));

  for (const c of perIssueChecks) {
    if (c.playground) overall.playground += 1;
    if (c.searchInspect) overall.searchInspect += 1;
    if (c.anySerpapiLink) overall.anySerpapiLink += 1;
    if (c.imageOrScreenshot) overall.imageOrScreenshot += 1;
    if (c.fencedCode) overall.fencedCode += 1;
  }

  console.log(`Total issues: ${total}`);
  console.log(`Playground link (serpapi.com/playground): ${pct(overall.playground, total)}`);
  console.log(`Search inspect link (serpapi.com/searches): ${pct(overall.searchInspect, total)}`);
  console.log(`Any serpapi.com link: ${pct(overall.anySerpapiLink, total)}`);
  console.log(`Image or screenshot: ${pct(overall.imageOrScreenshot, total)}`);
  console.log(`Fenced code block: ${pct(overall.fencedCode, total)}`);

  console.log('\n--- Cross-tab by type label ---');
  const groups = new Map();
  for (const t of [...TYPE_LABELS, 'no type label']) {
    groups.set(t, { total: 0, playground: 0, searchInspect: 0, anySerpapiLink: 0, imageOrScreenshot: 0, fencedCode: 0 });
  }

  issues.forEach((issue, i) => {
    const key = matchTypeLabel(issue.labels);
    const g = groups.get(key);
    const c = perIssueChecks[i];
    g.total += 1;
    if (c.playground) g.playground += 1;
    if (c.searchInspect) g.searchInspect += 1;
    if (c.anySerpapiLink) g.anySerpapiLink += 1;
    if (c.imageOrScreenshot) g.imageOrScreenshot += 1;
    if (c.fencedCode) g.fencedCode += 1;
  });

  for (const [label, g] of groups) {
    console.log(`\n${label} (n=${g.total})`);
    if (g.total === 0) {
      console.log('  (no issues in this group)');
      continue;
    }
    console.log(`  Playground link: ${pct(g.playground, g.total)}`);
    console.log(`  Search inspect link: ${pct(g.searchInspect, g.total)}`);
    console.log(`  Any serpapi.com link: ${pct(g.anySerpapiLink, g.total)}`);
    console.log(`  Image or screenshot: ${pct(g.imageOrScreenshot, g.total)}`);
    console.log(`  Fenced code block: ${pct(g.fencedCode, g.total)}`);
  }

  const shortOrEmpty = issues.filter((issue) => bodyOf(issue).trim().length < 50).length;
  console.log(`\nBodies empty or under 50 characters: ${pct(shortOrEmpty, total)}`);
}

async function writePrefixList(issues) {
  console.log('\n=== 2. PREFIX LIST ===\n');

  const counts = new Map();
  for (const issue of issues) {
    const match = (issue.title || '').trim().match(/^\[([^\]]+)\]/);
    if (match) {
      const prefix = match[1];
      counts.set(prefix, (counts.get(prefix) || 0) + 1);
    }
  }

  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const lines = sorted.map(([prefix, count]) => `${count}\t${prefix}`).join('\n');
  await writeFile(PREFIXES_PATH, lines + (lines ? '\n' : ''), 'utf8');

  console.log(`Distinct prefixes written to data/prefixes.txt: ${sorted.length}`);
}

function printUnprefixedTitles(issues) {
  console.log('\n=== 3. UNPREFIXED TITLES ===\n');

  const unprefixed = issues.filter((issue) => !(issue.title || '').trim().match(/^\[([^\]]+)\]/));
  console.log(`Count: ${unprefixed.length}\n`);
  unprefixed.forEach((issue, i) => {
    console.log(`${i + 1}. #${issue.number} ${issue.title}`);
  });
}

function printStatusAndAge(issues, asOf) {
  console.log('\n=== 4. STATUS AND AGE ===\n');

  for (const name of STATUS_NAMES) {
    const matching = issues.filter((issue) => matchesStatus(issue.labels, name));
    const count = matching.length;

    if (count === 0) {
      console.log(`${name}: 0 issues`);
      continue;
    }

    const ages = matching.map((issue) => daysBetween(issue.created_at, asOf));
    const updatedAges = matching.map((issue) => daysBetween(issue.updated_at, asOf));
    const zeroComments = matching.filter((issue) => issue.comments === 0).length;

    console.log(`${name}:`);
    console.log(`  count: ${count}`);
    console.log(`  median age (days since created): ${median(ages).toFixed(1)}`);
    console.log(`  median days since updated: ${median(updatedAges).toFixed(1)}`);
    console.log(`  zero comments: ${zeroComments}`);
  }
}

function printStaleness(issues, asOf) {
  console.log('\n=== 5. STALENESS ===\n');

  const stale = issues.filter((issue) => daysBetween(issue.updated_at, asOf) > 365);
  const staleBugs = stale.filter((issue) =>
    (issue.labels || []).some((l) => l.trim().toLowerCase() === 'type: bug')
  );

  console.log(`Issues not updated in over 365 days: ${stale.length}`);
  console.log(`Of those, labelled type: bug: ${staleBugs.length}`);
}

async function main() {
  const asOf = new Date();
  const issues = await loadIssues();

  printReportMetadata(asOf);
  printEvidenceCompleteness(issues);
  await writePrefixList(issues);
  printUnprefixedTitles(issues);
  printStatusAndAge(issues, asOf);
  printStaleness(issues, asOf);
}

main().catch((err) => {
  console.error('Fatal error:', err.message || err);
  process.exit(1);
});