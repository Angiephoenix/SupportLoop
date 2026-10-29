#!/usr/bin/env node
// scripts/investigation.mjs
// Shared persistence and Timeline helpers for a SupportLoop investigation.
//
// The JSON artifact is the source of truth. CLI output is only a view.
// Evidence-producing modules return facts; this module owns investigation
// identity, persistence, file provenance, and Timeline step envelopes.

import {
  readFile,
  writeFile,
  mkdir,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

export const SCHEMA_VERSION = 1;
export const LEGACY_TIMELINE_CONTRACT_VERSION = 1;
export const ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION = 2;
export const OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION = 3;
export const CURRENT_TIMELINE_CONTRACT_VERSION =
  OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION;
export const INVESTIGATIONS_DIR = path.join(
  process.cwd(),
  'data',
  'investigations'
);

export const TIMELINE_STATUS_COMPLETED = 'completed';
export const TIMELINE_STATUS_SKIPPED = 'skipped';
export const TIMELINE_STATUS_FAILED = 'failed';

const TIMELINE_STATUSES = new Set([
  TIMELINE_STATUS_COMPLETED,
  TIMELINE_STATUS_SKIPPED,
  TIMELINE_STATUS_FAILED,
]);


const URL_WITH_QUERY = /https?:\/\/[^\s`"'<>]+/gi;

function isSecretKeyName(key) {
  const normalized = String(key || '')
    .toLowerCase()
    .replace(/[-\s]/g, '_');

  return (
    normalized === 'api_key' ||
    normalized === 'apikey' ||
    normalized === 'serpapi_key' ||
    normalized === 'serpapikey'
  );
}

function splitUnmatchedTrailingClosers(rawUrl) {
  let core = rawUrl;
  let suffix = '';

  while (core.endsWith(')') || core.endsWith(']')) {
    const closer = core.at(-1);
    const opener = closer === ')' ? '(' : '[';
    const openCount = [...core].filter((ch) => ch === opener).length;
    const closeCount = [...core].filter((ch) => ch === closer).length;

    if (closeCount <= openCount) break;

    suffix = closer + suffix;
    core = core.slice(0, -1);
  }

  return { core, suffix };
}

// Customer text is evidence, but credentials are not. Remove API-key query
// parameters from URLs before they become durable investigation provenance.
// The rest of the URL remains available for matching, re-run, and replay.
export function sanitizeSensitiveText(value) {
  const text = String(value ?? '');

  return text.replace(URL_WITH_QUERY, (rawUrl) => {
    const { core, suffix } = splitUnmatchedTrailingClosers(rawUrl);

    try {
      const url = new URL(core);
      if (!url.searchParams.has('api_key')) return rawUrl;
      url.searchParams.delete('api_key');
      return `${url.toString()}${suffix}`;
    } catch {
      // If a malformed URL cannot be parsed, fail closed for the secret value.
      const sanitized = core
        .replace(/([?&]|\\&)?api_key=[^&#\\s`"'<>]*/gi, '')
        .replace('?&', '?')
        .replace(/\?$/, '');
      return `${sanitized}${suffix}`;
    }
  });
}

// Defense in depth for every investigation write. Besides sanitizing URL
// strings, omit secret-named object properties if a future producer ever
// returns one directly.
export function sanitizeForPersistence(value) {
  if (typeof value === 'string') {
    return sanitizeSensitiveText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForPersistence(item));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }

  const safe = {};
  for (const [key, child] of Object.entries(value)) {
    if (isSecretKeyName(key)) continue;
    safe[key] = sanitizeForPersistence(child);
  }
  return safe;
}

function isoNow(now = new Date()) {
  return now instanceof Date ? now.toISOString() : new Date(now).toISOString();
}

export function displayPath(filePath) {
  const relative = path.relative(process.cwd(), filePath);
  return relative || path.basename(filePath);
}

export function resolveInvestigationPath(filePath) {
  if (!filePath) return null;
  return path.isAbsolute(filePath)
    ? filePath
    : path.resolve(process.cwd(), filePath);
}

export function createInvestigation({ context, now = new Date() }) {
  const id = randomUUID();
  const timestamp = isoNow(now);

  return {
    filePath: path.join(INVESTIGATIONS_DIR, `${id}.json`),
    artifact: {
      schemaVersion: SCHEMA_VERSION,
      timelineContractVersion: CURRENT_TIMELINE_CONTRACT_VERSION,
      investigation: {
        id,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      context: sanitizeForPersistence(context),
      timeline: [],
    },
  };
}

export function appendTimelineStep(
  artifact,
  {
    id,
    status,
    reason,
    startedAt,
    completedAt,
    inputs = {},
    provenance = {},
    result = null,
  }
) {
  if (!artifact || !Array.isArray(artifact.timeline)) {
    throw new Error('investigation artifact has no timeline array');
  }
  if (!id) {
    throw new Error('timeline step id is required');
  }
  if (!TIMELINE_STATUSES.has(status)) {
    throw new Error(
      `timeline status must be one of: ${[...TIMELINE_STATUSES].join(', ')}`
    );
  }
  if (!reason) {
    throw new Error('timeline step reason is required');
  }

  const completed = completedAt || isoNow();
  const entry = {
    sequence: artifact.timeline.length + 1,
    id,
    status,
    reason,
    startedAt: startedAt || completed,
    completedAt: completed,
    inputs,
    provenance,
    result,
  };

  artifact.timeline.push(entry);
  artifact.investigation.updatedAt = completed;
  return entry;
}

export async function saveInvestigation(
  filePath,
  artifact,
  { now = new Date() } = {}
) {
  const resolved = resolveInvestigationPath(filePath);
  if (!resolved) throw new Error('investigation file path is required');

  artifact.investigation.updatedAt = isoNow(now);
  const persistedArtifact = sanitizeForPersistence(artifact);

  const dir = path.dirname(resolved);
  await mkdir(dir, { recursive: true });

  // The investigation is repeatedly updated and is the replay source of truth.
  // Write a complete sibling temp file, then replace the target in one rename
  // so an interrupted write does not leave a truncated JSON artifact.
  const temp = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${randomUUID()}.tmp`
  );

  try {
    await writeFile(
      temp,
      `${JSON.stringify(persistedArtifact, null, 2)}\n`,
      'utf8'
    );
    await rename(temp, resolved);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }

  return resolved;
}

export async function recordTimelineStep(
  filePath,
  artifact,
  step,
  { now = new Date() } = {}
) {
  const completedAt = step.completedAt || isoNow(now);
  const entry = appendTimelineStep(artifact, {
    ...step,
    completedAt,
  });
  await saveInvestigation(filePath, artifact, { now: completedAt });
  return entry;
}

export async function loadInvestigation(filePath) {
  const resolved = resolveInvestigationPath(filePath);
  if (!resolved) throw new Error('investigation file path is required');

  const raw = await readFile(resolved, 'utf8');
  return { artifact: parseInvestigationText(raw), filePath: resolved };
}

// Parses and envelope-checks investigation JSON text. Shared by
// loadInvestigation and by loaders that must read the file bytes themselves.
export function parseInvestigationText(raw) {
  const artifact = JSON.parse(raw);

  if (artifact?.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `unsupported investigation schema version: ${artifact?.schemaVersion ?? 'missing'}`
    );
  }
  if (
    artifact.timelineContractVersion !== undefined &&
    artifact.timelineContractVersion !== LEGACY_TIMELINE_CONTRACT_VERSION &&
    artifact.timelineContractVersion !==
      ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION &&
    artifact.timelineContractVersion !==
      OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION
  ) {
    throw new Error(
      `unsupported Timeline contract version: ${artifact.timelineContractVersion}`
    );
  }
  if (!artifact?.investigation?.id) {
    throw new Error('investigation artifact is missing investigation.id');
  }
  if (!artifact?.context || typeof artifact.context !== 'object') {
    throw new Error('investigation artifact is missing context');
  }
  if (!Array.isArray(artifact.timeline)) {
    throw new Error('investigation artifact is missing timeline');
  }

  return artifact;
}

export async function buildFileProvenance(
  filePath,
  raw,
  { issueCount = null } = {}
) {
  const resolved = path.resolve(filePath);
  const st = await stat(resolved);

  const provenance = {
    path: displayPath(resolved),
    sha256: createHash('sha256').update(raw).digest('hex'),
    bytes: Buffer.byteLength(raw, 'utf8'),
    modifiedAt: st.mtime.toISOString(),
  };

  if (issueCount !== null) provenance.issueCount = issueCount;
  return provenance;
}

export function printTimelineView(artifact, { filePath = null } = {}) {
  console.log('\n=== 7. INVESTIGATION TIMELINE ===\n');

  if (!artifact.timeline.length) {
    console.log('No Timeline steps recorded.');
  } else {
    for (const step of artifact.timeline) {
      console.log(
        `${step.sequence}. ${step.id} | ${step.status} | ${step.reason}`
      );
    }
  }

  console.log('\nJSON artifact is the source of truth.');
  if (filePath) {
    console.log(`Investigation artifact: ${displayPath(filePath)}`);
  }
}
