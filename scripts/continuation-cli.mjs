#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { createContinuation, loadContinuation } from './continuation.mjs';
import {
  acquireContinuationEvidence,
  persistContinuationRelevance,
  replayContinuation,
  resumeContinuation,
} from './continuation-lifecycle.mjs';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command };
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith('--')) throw new Error(`unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = rest[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`missing value for --${key}`);
    args[key] = value;
    index += 1;
  }
  return args;
}

async function readJson(filePath) {
  return JSON.parse(await readFile(path.resolve(filePath), 'utf8'));
}

function requireArg(args, key) {
  if (!args[key]) throw new Error(`--${key} is required`);
  return args[key];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const investigationPath = requireArg(args, 'investigation');

  if (args.command === 'create') {
    const spec = await readJson(requireArg(args, 'spec'));
    const created = await createContinuation({
      investigationPath,
      predecessorContinuationId: spec.predecessorContinuationId ?? null,
      trigger: spec.trigger ?? 'cse_selected',
      targetScopes: spec.targetScopes,
      evidenceSubject: spec.evidenceSubject,
      requestedEvidenceAction: spec.requestedEvidenceAction,
      originatingRce: spec.originatingRce ?? null,
    });
    console.log(`Continuation created: ${created.artifact.continuation.id}`);
    console.log(`Artifact: ${created.filePath}`);
    return;
  }

  const continuationPath = requireArg(args, 'continuation');
  if (args.command === 'acquire') {
    await acquireContinuationEvidence({ investigationPath, continuationPath });
    const state = await loadContinuation(continuationPath);
    console.log(`Evidence acquisition recorded: ${state.artifact.timeline[1].status}`);
    return;
  }
  if (args.command === 'relevance') {
    const submission = await readJson(requireArg(args, 'submission'));
    await persistContinuationRelevance({
      investigationPath,
      continuationPath,
      submission,
    });
    console.log('Continuation relevance judgment persisted.');
    return;
  }
  if (args.command === 'resume') {
    const state = await resumeContinuation({ investigationPath, continuationPath });
    console.log(`Continuation steps: ${state.artifact.timeline.length}`);
    console.log(`Terminal state: ${state.artifact.continuation.terminalState ?? 'not finalized'}`);
    return;
  }
  if (args.command === 'replay') {
    const result = await replayContinuation({ investigationPath, continuationPath });
    console.log(`Continuation replay valid: ${result.replayed}`);
    console.log(`Terminal state: ${result.terminalState}`);
    return;
  }

  throw new Error(
    'usage: continuation-cli.mjs <create|acquire|relevance|resume|replay> --investigation <file> ...'
  );
}

main().catch((error) => {
  console.error(`Continuation error: ${error.message}`);
  process.exitCode = 1;
});
