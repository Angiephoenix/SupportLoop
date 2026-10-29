import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  assertRootSnapshotCurrent,
  createContinuation,
  fileSha256,
  loadContinuation,
  loadFinalizedV3Investigation,
  verifyContinuationLineage,
} from '../scripts/continuation.mjs';
import {
  acquireContinuationEvidence,
  ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
  EVIDENCE_SUBJECT_SINGLE_OBSERVATION,
  replayContinuation,
  resumeContinuation,
} from '../scripts/continuation-lifecycle.mjs';
import {
  createRequestAdmission,
  loadRequestAdmission,
  replayRequestAdmission,
  requestRefForAdmission,
  resolveRequestAdmission,
  validateRequestAdmissionReference,
} from '../scripts/request-admission.mjs';
import { SCOPE_CUSTOMER_REQUEST } from '../scripts/playground-evidence-relevance.mjs';
import { buildDownstreamGuidanceExpectation } from '../scripts/verdict-downstream-consumption.mjs';
import {
  appendCompletedRelevance,
  appendDownstreamGuidance,
  makeMatchedCheckpoint,
} from './support/verdict-fixtures.mjs';

const CSE_SOURCE = Object.freeze({
  decisionSource: 'cse_confirmed',
  rationale: 'The CSE copied this exact request representation from the customer report.',
  decidedAt: '2026-09-13T18:45:00.000Z',
  representationBasis: 'verbatim_exact',
});
const CUSTOMER_ROLE = Object.freeze({
  role: SCOPE_CUSTOMER_REQUEST,
  decisionSource: 'cse_confirmed',
  rationale: 'This exact request is the customer request being investigated.',
  decidedAt: '2026-09-13T18:45:01.000Z',
});
const API_URL =
  'https://serpapi.com/search.json?engine=google_flights&departure_id=CDG&arrival_id=AUS&exclude_airlines=U2';

function bytesSha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function finalizedRoot() {
  const root = appendDownstreamGuidance(
    appendCompletedRelevance(makeMatchedCheckpoint({ sameCache: true }))
  );
  const expectation = buildDownstreamGuidanceExpectation(root, {
    operationalRootCauseExplorer: true,
  });
  const nba = root.timeline.find((step) => step.id === 'next_best_action');
  const comm = root.timeline.find((step) => step.id === 'customer_communication_strategy');
  Object.assign(nba, expectation.nextBestAction, {
    sequence: nba.sequence,
    completedAt: nba.completedAt,
  });
  Object.assign(comm, expectation.customerCommunication, {
    sequence: comm.sequence,
    completedAt: comm.completedAt,
  });
  return root;
}

async function tempRoot(t, name, serialize = (root) => `${JSON.stringify(root, null, 2)}\n`) {
  const dir = await mkdtemp(path.join(tmpdir(), `supportloop-r1a-${name}-`));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const investigationPath = path.join(dir, 'investigation.json');
  const root = finalizedRoot();
  await writeFile(investigationPath, serialize(root), 'utf8');
  return { dir, investigationPath, root };
}

async function finalizedAdmission(t, name) {
  const state = await tempRoot(t, name);
  const created = await createRequestAdmission({
    investigationPath: state.investigationPath,
    exactUrl: API_URL,
    sourceProvenance: CSE_SOURCE,
    roleBindings: [CUSTOMER_ROLE],
    now: new Date('2026-09-13T18:46:00.000Z'),
  });
  await resolveRequestAdmission({
    investigationPath: state.investigationPath,
    admissionPath: created.filePath,
    now: new Date('2026-09-13T18:46:01.000Z'),
  });
  const rootState = await loadFinalizedV3Investigation(state.investigationPath);
  const admissionState = await loadRequestAdmission(created.filePath);
  const requestRef = await requestRefForAdmission({ rootState, admissionState });
  return { ...state, admissionPath: created.filePath, requestRef };
}

async function finalizedFailedModeBContinuation(t, name) {
  const state = await finalizedAdmission(t, name);
  const continuation = await createContinuation({
    investigationPath: state.investigationPath,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: path.join(state.dir, 'missing-response.json'),
      mediaType: 'application/json',
      requestRef: state.requestRef,
    },
  });
  await acquireContinuationEvidence({
    investigationPath: state.investigationPath,
    continuationPath: continuation.filePath,
  });
  await resumeContinuation({
    investigationPath: state.investigationPath,
    continuationPath: continuation.filePath,
  });
  return { ...state, continuationPath: continuation.filePath };
}

// Same root semantics, different bytes: a valid root that is not the root that
// was validated.
function reformatted(bytes) {
  return `${JSON.stringify(JSON.parse(bytes.toString('utf8')))}\n`;
}

test('R1a root validation and lineage hash derive from the same exact file bytes', async (t) => {
  const { investigationPath } = await tempRoot(
    t,
    'same-bytes',
    (root) => `${JSON.stringify(root, null, 4).replace(/\n/g, '\r\n')}\r\n`
  );
  const bytes = await readFile(investigationPath);
  const rootState = await loadFinalizedV3Investigation(investigationPath);

  assert.equal(rootState.finalizedArtifactSha256, bytesSha256(bytes));
  assert.equal(rootState.finalizedArtifactSha256, await fileSha256(investigationPath));
  assert.deepEqual(rootState.artifact, JSON.parse(bytes.toString('utf8')));
  assert.notEqual(
    rootState.finalizedArtifactSha256,
    bytesSha256(`${JSON.stringify(rootState.artifact, null, 2)}\n`),
    'the identity must be the file bytes, never reserialized JSON'
  );
  assert.equal(await assertRootSnapshotCurrent(rootState), bytesSha256(bytes));
});

test('R1a root bytes that are not strict UTF-8 JSON fail before validation', async (t) => {
  const { investigationPath } = await tempRoot(t, 'encoding');
  const bytes = await readFile(investigationPath);

  const invalidUtf8 = Buffer.from(bytes);
  invalidUtf8[invalidUtf8.indexOf(0x22)] = 0xff;
  await writeFile(investigationPath, invalidUtf8);
  await assert.rejects(
    loadFinalizedV3Investigation(investigationPath),
    /finalized v3 root investigation is not valid UTF-8/
  );

  await writeFile(investigationPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]));
  await assert.rejects(loadFinalizedV3Investigation(investigationPath), SyntaxError);
});

test('R1a a root changed on disk after loading fails closed at every lineage consumer', async (t) => {
  const state = await finalizedFailedModeBContinuation(t, 'changed-after-load');
  const originalBytes = await readFile(state.investigationPath);
  const rootState = await loadFinalizedV3Investigation(state.investigationPath);
  const continuationState = await loadContinuation(state.continuationPath);
  const continuationBytes = await readFile(state.continuationPath);
  const admissionBytes = await readFile(state.admissionPath);

  await writeFile(state.investigationPath, reformatted(originalBytes), 'utf8');
  // The changed root is itself a semantically valid finalized v3 root.
  await loadFinalizedV3Investigation(state.investigationPath);

  const changed = /root investigation changed on disk after it was validated/;
  await assert.rejects(assertRootSnapshotCurrent(rootState), changed);
  await assert.rejects(verifyContinuationLineage(rootState, continuationState), changed);
  await assert.rejects(
    validateRequestAdmissionReference({ rootState, requestRef: state.requestRef }),
    changed
  );
  await assert.rejects(
    requestRefForAdmission({
      rootState,
      admissionState: await loadRequestAdmission(state.admissionPath),
    }),
    changed
  );

  assert.deepEqual(await readFile(state.continuationPath), continuationBytes);
  assert.deepEqual(await readFile(state.admissionPath), admissionBytes);
});

test('R1a a root validated from other bytes cannot borrow the recorded hash of the bytes now on disk', async (t) => {
  const state = await finalizedFailedModeBContinuation(t, 'borrowed-hash');
  const recordedBytes = await readFile(state.investigationPath);
  const continuationState = await loadContinuation(state.continuationPath);

  // Validate different bytes, then put the recorded bytes back before use.
  // Before R1a, the in-memory validation of the other bytes was accepted
  // because only the later re-read of the file was hashed.
  await writeFile(state.investigationPath, reformatted(recordedBytes), 'utf8');
  const otherRootState = await loadFinalizedV3Investigation(state.investigationPath);
  await writeFile(state.investigationPath, recordedBytes);

  const changed = /root investigation changed on disk after it was validated/;
  await assert.rejects(verifyContinuationLineage(otherRootState, continuationState), changed);
  await assert.rejects(
    validateRequestAdmissionReference({ rootState: otherRootState, requestRef: state.requestRef }),
    changed
  );
});

test('R1a lineage recorded against other bytes fails closed and restoring the bytes restores trust', async (t) => {
  const state = await finalizedFailedModeBContinuation(t, 'mismatch');
  const originalBytes = await readFile(state.investigationPath);

  await writeFile(state.investigationPath, reformatted(originalBytes), 'utf8');
  await assert.rejects(
    replayContinuation({
      investigationPath: state.investigationPath,
      continuationPath: state.continuationPath,
    }),
    /root investigation changed after continuation creation/
  );
  await assert.rejects(
    replayRequestAdmission({
      investigationPath: state.investigationPath,
      admissionPath: state.admissionPath,
    }),
    /root investigation changed after request admission creation/
  );

  await writeFile(state.investigationPath, originalBytes);
  await replayContinuation({
    investigationPath: state.investigationPath,
    continuationPath: state.continuationPath,
  });
  await replayRequestAdmission({
    investigationPath: state.investigationPath,
    admissionPath: state.admissionPath,
  });
});

test('R1a a root state without a validated byte identity is never trusted', async (t) => {
  const state = await finalizedFailedModeBContinuation(t, 'no-identity');
  const { finalizedArtifactSha256, ...withoutIdentity } =
    await loadFinalizedV3Investigation(state.investigationPath);
  assert.match(finalizedArtifactSha256, /^[0-9a-f]{64}$/);
  const continuationState = await loadContinuation(state.continuationPath);

  const missing = /root investigation state carries no validated byte identity/;
  await assert.rejects(assertRootSnapshotCurrent(withoutIdentity), missing);
  await assert.rejects(verifyContinuationLineage(withoutIdentity, continuationState), missing);
  await assert.rejects(
    validateRequestAdmissionReference({ rootState: withoutIdentity, requestRef: state.requestRef }),
    missing
  );
});

test('R1a persisted lineage identities keep the SHA-256 of the unchanged root file bytes', async (t) => {
  const state = await finalizedFailedModeBContinuation(t, 'identity');
  const rootBytesSha256 = bytesSha256(await readFile(state.investigationPath));
  const admission = JSON.parse(await readFile(state.admissionPath, 'utf8'));
  const continuation = JSON.parse(await readFile(state.continuationPath, 'utf8'));

  assert.equal(admission.lineage.rootInvestigation.finalizedArtifactSha256, rootBytesSha256);
  assert.equal(continuation.lineage.rootInvestigation.finalizedArtifactSha256, rootBytesSha256);
  assert.equal(
    state.requestRef.finalizedArtifactSha256,
    bytesSha256(await readFile(state.admissionPath))
  );

  await replayRequestAdmission({
    investigationPath: state.investigationPath,
    admissionPath: state.admissionPath,
  });
  await replayContinuation({
    investigationPath: state.investigationPath,
    continuationPath: state.continuationPath,
  });
  assert.equal(bytesSha256(await readFile(state.investigationPath)), rootBytesSha256);
});
