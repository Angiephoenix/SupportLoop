#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  createRequestAdmission,
  loadRequestAdmission,
  replayRequestAdmission,
  requestRefForAdmission,
  resolveRequestAdmission,
} from './request-admission.mjs';
import { loadFinalizedV3Investigation } from './continuation.mjs';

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

function requireArg(args, key) {
  if (!args[key]) throw new Error(`--${key} is required`);
  return args[key];
}

async function readJson(filePath) {
  return JSON.parse(await readFile(path.resolve(filePath), 'utf8'));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const investigationPath = requireArg(args, 'investigation');

  if (args.command === 'create') {
    const spec = await readJson(requireArg(args, 'spec'));
    const created = await createRequestAdmission({
      investigationPath,
      sourceKind: spec.sourceKind,
      exactUrl: spec.exactUrl,
      sourceProvenance: spec.sourceProvenance,
      roleBindings: spec.roleBindings ?? [],
      archiveAssertion: spec.archiveAssertion ?? null,
    });
    console.log(`Request admission created: ${created.artifact.admission.id}`);
    console.log(`Artifact: ${created.filePath}`);
    return;
  }

  const admissionPath = requireArg(args, 'admission');
  if (args.command === 'resolve') {
    await resolveRequestAdmission({ investigationPath, admissionPath });
    console.log('Request admission resolved: admitted');
    return;
  }
  if (args.command === 'replay') {
    await replayRequestAdmission({ investigationPath, admissionPath });
    console.log('Request admission replay valid: true');
    return;
  }
  if (args.command === 'ref') {
    const rootState = await loadFinalizedV3Investigation(investigationPath);
    const admissionState = await loadRequestAdmission(admissionPath);
    const requestRef = await requestRefForAdmission({ rootState, admissionState });
    console.log(JSON.stringify(requestRef, null, 2));
    return;
  }

  throw new Error(
    'usage: request-admission-cli.mjs <create|resolve|replay|ref> --investigation <file> ...'
  );
}

main().catch((error) => {
  console.error(`Request admission error: ${error.message}`);
  process.exitCode = 1;
});
