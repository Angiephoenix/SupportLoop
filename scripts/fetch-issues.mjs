#!/usr/bin/env node
// scripts/fetch-issues.mjs
// Pulls every OPEN issue (excluding PRs) from serpapi/public-roadmap and
// saves a trimmed-down JSON array to data/issues.json, then prints a summary.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const OWNER = 'serpapi';
const REPO = 'public-roadmap';
const PER_PAGE = 100;
const API_BASE = `https://api.github.com/repos/${OWNER}/${REPO}/issues`;

const token = process.env.GITHUB_TOKEN;

function headers() {
  const h = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'SupportLoop-fetch-issues-script',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function formatResetTime(headerValue) {
  if (!headerValue) return 'unknown';
  const resetEpochSeconds = Number(headerValue);
  if (!Number.isFinite(resetEpochSeconds)) return 'unknown';
  return new Date(resetEpochSeconds * 1000).toString();
}

async function fetchPage(page) {
  const url = `${API_BASE}?state=open&per_page=${PER_PAGE}&page=${page}`;
  const res = await fetch(url, { headers: headers() });

  if (res.status === 403) {
    const reset = res.headers.get('x-ratelimit-reset');
    console.error('Rate limited by GitHub (403).');
    console.error(`Rate limit resets at: ${formatResetTime(reset)}`);
    process.exit(1);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GitHub API request failed: ${res.status} ${res.statusText}\n${body}`);
  }

  return res.json();
}

function trimIssue(raw) {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body,
    html_url: raw.html_url,
    state: raw.state,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    comments: raw.comments,
    user_login: raw.user?.login ?? null,
    labels: (raw.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
    reactions: raw.reactions ?? null,
  };
}

async function fetchAllOpenIssues() {
  const allIssues = [];
  const seen = new Set();
  let page = 1;

  while (true) {
    console.log(`Fetching page ${page}...`);
    const pageData = await fetchPage(page);

    const issuesOnly = pageData.filter((item) => !('pull_request' in item));
    for (const raw of issuesOnly) {
      if (seen.has(raw.number)) continue;
      seen.add(raw.number);
      allIssues.push(trimIssue(raw));
    }

    if (pageData.length < PER_PAGE) break;
    page += 1;
  }

  return allIssues;
}

function buildSummary(issues) {
  const labelCounts = new Map();
  const prefixCounts = new Map();
  let zeroComments = 0;
  let withPrefix = 0;
  let oldest = null;
  let newest = null;

  for (const issue of issues) {
    for (const label of issue.labels) {
      labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
    }

    const match = issue.title?.trim().match(/^\[([^\]]+)\]/);
    if (match) {
      withPrefix += 1;
      const prefix = `[${match[1]}]`;
      prefixCounts.set(prefix, (prefixCounts.get(prefix) || 0) + 1);
    }

    if (issue.comments === 0) zeroComments += 1;

    if (issue.created_at) {
      if (!oldest || issue.created_at < oldest) oldest = issue.created_at;
      if (!newest || issue.created_at > newest) newest = issue.created_at;
    }
  }

  const sortedLabels = [...labelCounts.entries()].sort((a, b) => b[1] - a[1]);
  const sortedPrefixes = [...prefixCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15);

  return {
    sortedLabels,
    sortedPrefixes,
    distinctPrefixes: prefixCounts.size,
    withPrefix,
    zeroComments,
    oldest,
    newest,
  };
}

function printSummary(issues, summary) {
  console.log('\n=== Summary ===');
  console.log(`Total open issues saved: ${issues.length}`);

  console.log('\nCount per label (descending):');
  if (summary.sortedLabels.length === 0) {
    console.log('  (no labels found)');
  } else {
    for (const [label, count] of summary.sortedLabels) {
      console.log(`  ${label}: ${count}`);
    }
  }

  const pct = issues.length
    ? ((summary.withPrefix / issues.length) * 100).toFixed(1)
    : '0.0';
  console.log(
    `\nIssues with a bracketed title prefix: ${summary.withPrefix} of ${issues.length} (${pct}%)`
  );
  console.log(`Distinct bracketed prefixes: ${summary.distinctPrefixes}`);

  console.log('\nTop 15 bracketed title prefixes (descending):');
  if (summary.sortedPrefixes.length === 0) {
    console.log('  (no bracketed prefixes found)');
  } else {
    for (const [prefix, count] of summary.sortedPrefixes) {
      console.log(`  ${prefix}: ${count}`);
    }
  }

  console.log(`\nOldest created_at: ${summary.oldest}`);
  console.log(`Newest created_at: ${summary.newest}`);
  console.log(`\nIssues with zero comments: ${summary.zeroComments}`);
}

async function main() {
  const issues = await fetchAllOpenIssues();

  const dataDir = path.join(process.cwd(), 'data');
  await mkdir(dataDir, { recursive: true });

  const outPath = path.join(dataDir, 'issues.json');
  await writeFile(outPath, JSON.stringify(issues, null, 2), 'utf8');

  console.log(`\nSaved ${issues.length} issues to ${outPath}`);

  const summary = buildSummary(issues);
  printSummary(issues, summary);
}

main().catch((err) => {
  console.error('Fatal error:', err.message || err);
  process.exit(1);
});