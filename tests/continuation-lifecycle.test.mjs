import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createContinuation,
  assertLegalContinuationPhase,
  CONTINUATION_PHASE_FINALIZED,
  fileSha256,
} from '../scripts/continuation.mjs';
import {
  acquireContinuationEvidence,
  ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
  ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
  CONTINUATION_RELEVANCE_KIND,
  CONTINUATION_RELEVANCE_SCHEMA_VERSION,
  CROSS_OBSERVATION_RELATION_KIND,
  EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION,
  EVIDENCE_SUBJECT_SINGLE_OBSERVATION,
  persistContinuationRelevance,
  replayContinuation,
  resumeContinuation,
} from '../scripts/continuation-lifecycle.mjs';
import {
  CLASSIFICATION_DIRECT_REPRODUCTION,
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
  CLASSIFICATION_RELEVANT_BASELINE,
  DECISION_SOURCE_CSE_CONFIRMED,
  JUDGMENT_STATE_CLASSIFIED,
  JUDGMENT_STATE_DEFERRED,
  SCOPE_CUSTOMER_REQUEST,
  SCOPE_REPORTED_REQUEST,
} from '../scripts/playground-evidence-relevance.mjs';
import {
  CACHE_DIR,
  cacheKey,
  parsePlaygroundUrl,
  SOURCE_CACHE,
  SOURCE_FIXTURE,
} from '../scripts/rerun.mjs';
import {
  RESPONSE_BODY_EQUIVALENCE_BASIS_VERSION,
  RESPONSE_BODY_SOURCE_RERUN_TIMELINE,
} from '../scripts/response-body-evidence.mjs';
import {
  buildDownstreamGuidanceExpectation,
} from '../scripts/verdict-downstream-consumption.mjs';
import {
  appendCompletedRelevance,
  appendDownstreamGuidance,
  appendSkippedRelevance,
  makeMatchedCheckpoint,
  STATE_NO_SEARCH,
} from './support/verdict-fixtures.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PAGE1_URL =
  'https://serpapi.com/playground?engine=google_shopping&q=white+t-shirt+men&location=United+Kingdom&google_domain=google.co.uk&gl=uk&hl=en&device=desktop';
const PAGE2_URL = `${PAGE1_URL}&start=10`;
const PAGE1_FIXTURE_PATH = path.join(
  REPO_ROOT,
  'fixtures',
  '9d47b07c9bb484c17347197d8f3448e391ba305419a82df8d556f5fb5a7a41d0.json'
);

async function tempCase(t, name) {
  const dir = await mkdtemp(path.join(tmpdir(), `supportloop-s14-${name}-`));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    investigationPath: path.join(dir, 'investigation.json'),
  };
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function canonicalizeFinalizedV3Downstream(root) {
  const expectation = buildDownstreamGuidanceExpectation(root, {
    operationalRootCauseExplorer: true,
  });
  const nextBestAction = root.timeline.find(
    (step) => step.id === 'next_best_action'
  );
  const customerCommunication = root.timeline.find(
    (step) => step.id === 'customer_communication_strategy'
  );
  Object.assign(nextBestAction, expectation.nextBestAction, {
    sequence: nextBestAction.sequence,
    completedAt: nextBestAction.completedAt,
  });
  Object.assign(customerCommunication, expectation.customerCommunication, {
    sequence: customerCommunication.sequence,
    completedAt: customerCommunication.completedAt,
  });
  return root;
}

function finalizeRoot(checkpoint) {
  return canonicalizeFinalizedV3Downstream(
    appendDownstreamGuidance(appendCompletedRelevance(checkpoint))
  );
}

async function makeShoppingRoot(t, name) {
  const state = await tempCase(t, name);
  const fixture = JSON.parse(await readFile(PAGE1_FIXTURE_PATH, 'utf8'));
  const parsed = parsePlaygroundUrl(PAGE1_URL);
  const key = cacheKey(parsed.params);
  const checkpoint = makeMatchedCheckpoint({ sameCache: true });
  const reported = checkpoint.timeline[4];
  reported.result.cacheKey = key;
  reported.result.parsed = parsed;
  reported.result.servedFrom = SOURCE_FIXTURE;
  reported.result.retrievedAt = fixture.retrievedAt;
  reported.result.result = fixture;
  const customer = checkpoint.timeline[5];
  customer.result.cacheKey = key;
  customer.result.parsed = parsed;
  customer.result.storedResponseReference.cacheKey = key;
  checkpoint.timeline[6].result.identical = true;

  const root = finalizeRoot(checkpoint);
  await writeJson(state.investigationPath, root);
  return { ...state, root, key };
}

async function installSyntheticPage2Fixture(t) {
  const parsed = parsePlaygroundUrl(PAGE2_URL);
  const key = cacheKey(parsed.params);
  const fixturePath = path.join(REPO_ROOT, 'fixtures', `${key}.json`);
  const fixture = {
    sourceIssue: 3906,
    sourceLink: PAGE2_URL,
    engine: 'google_shopping',
    params: parsed.params,
    retrievedAt: '2026-09-13T08:00:00.000Z',
    result: {
      search_metadata: { status: 'Success' },
      shopping_results: [
        { position: 1, product_id: '3840455297216928711', title: 'Repeated page-one product' },
        { position: 2, product_id: 'page-two-only', title: 'Page two product' },
      ],
    },
  };
  await writeJson(fixturePath, fixture);
  t.after(async () => rm(fixturePath, { force: true }));
  return { key, fixturePath };
}

async function installStaleCache(t, playgroundUrl) {
  const parsed = parsePlaygroundUrl(playgroundUrl);
  const key = cacheKey(parsed.params);
  const cachePath = path.join(CACHE_DIR, `${key}.json`);
  await mkdir(CACHE_DIR, { recursive: true });
  await writeJson(cachePath, {
    sourceIssue: 3906,
    sourceLink: playgroundUrl,
    engine: parsed.engine,
    params: parsed.params,
    retrievedAt: '2026-08-01T00:00:00.000Z',
    result: {
      search_metadata: { status: 'Success' },
      organic_results: [{ position: 1, title: 'Historical stale result' }],
    },
  });
  t.after(async () => rm(cachePath, { force: true }));
  return { key, cachePath };
}

function relationSubmission(artifact) {
  return {
    schemaVersion: CONTINUATION_RELEVANCE_SCHEMA_VERSION,
    kind: CONTINUATION_RELEVANCE_KIND,
    continuationId: artifact.continuation.id,
    subjectRef: artifact.timeline[1].result.judgmentSubjectRef,
    judgments: [
      {
        scopes: [SCOPE_REPORTED_REQUEST],
        state: JUDGMENT_STATE_CLASSIFIED,
        classification: CLASSIFICATION_RELEVANT_BASELINE,
        observedBehaviour: null,
        rationale:
          'The persisted two-response relation is relevant to the pagination report, but fixture evidence cannot establish empirical reproduction.',
        decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
        decidedAt: '2026-09-13T08:02:00.000Z',
      },
    ],
  };
}

function originatingRceForRoot(root) {
  const step = root.timeline.find((item) => item.id === 'root_cause_explorer');
  const exploration = step.result.explorations.find(
    (item) => item.discriminatingChecks.length > 0
  );
  const check = exploration.discriminatingChecks[0];
  const knowledgeById = new Map(
    exploration.diagnosticKnowledge.map((item) => [item.knowledgeId, item])
  );
  return {
    artifactKind: 'investigation',
    artifactId: root.investigation.id,
    stepId: 'root_cause_explorer',
    responseRef: exploration.responseEvidenceRef,
    checkId: check.checkId,
    diagnosticKnowledge: check.support.diagnosticKnowledgeRefs.map((knowledgeId) => {
      const item = knowledgeById.get(knowledgeId);
      return {
        knowledgeId: item.knowledgeId,
        version: item.version,
        approvedContentSha256: item.approval.approvedContentSha256,
      };
    }),
    evidenceGapRefs: check.support.evidenceGapRefs,
  };
}

function singleObservationSubmission(
  artifact,
  {
    scopes = [SCOPE_REPORTED_REQUEST],
    classification = CLASSIFICATION_RELEVANT_BASELINE,
    observedBehaviour = null,
    rationale = 'The bounded continuation observation is relevant to this scope.',
  } = {}
) {
  return {
    schemaVersion: CONTINUATION_RELEVANCE_SCHEMA_VERSION,
    kind: CONTINUATION_RELEVANCE_KIND,
    continuationId: artifact.continuation.id,
    subjectRef: artifact.timeline[1].result.judgmentSubjectRef,
    judgments: [
      {
        scopes,
        state: JUDGMENT_STATE_CLASSIFIED,
        classification,
        observedBehaviour,
        rationale,
        decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
        decidedAt: '2026-09-13T08:20:00.000Z',
      },
    ],
  };
}

async function finalizeFixtureContinuation(t, name = 'finalized-fixture') {
  const { investigationPath } = await makeShoppingRoot(t, name);
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  let artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  await persistContinuationRelevance({
    investigationPath,
    continuationPath: created.filePath,
    submission: singleObservationSubmission(artifact),
  });
  await resumeContinuation({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  return { investigationPath, continuationPath: created.filePath, artifact };
}

test('page-2 continuation admits an explicit cross-observation relation and preserves scope vs request identity', async (t) => {
  const { investigationPath, root, key: page1Key } = await makeShoppingRoot(t, 'relation');
  await installSyntheticPage2Fixture(t);
  const parentBefore = await readFile(investigationPath, 'utf8');

  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE2_URL,
      derivedFromRequestRef: {
        artifactKind: 'investigation',
        artifactId: root.investigation.id,
        stepId: 'reported_search_rerun',
        cacheKey: page1Key,
      },
    },
    now: new Date('2026-09-13T08:01:00.000Z'),
  });

  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T08:01:30.000Z'),
  });
  let continuation = JSON.parse(await readFile(created.filePath, 'utf8'));
  const acquisition = continuation.timeline[1].result;

  assert.equal(acquisition.relationEvidence.kind, CROSS_OBSERVATION_RELATION_KIND);
  assert.equal(acquisition.relationEvidence.priorRequestRef.stepId, 'reported_search_rerun');
  assert.equal(acquisition.relationEvidence.newRequestRef.stepId, 'evidence_acquisition');
  assert.equal(acquisition.relationEvidence.newRequestRef.artifactKind, 'continuation');
  assert.deepEqual(continuation.context.targetScopes, [SCOPE_REPORTED_REQUEST]);
  assert.equal(acquisition.judgmentSubjectRef.kind, CROSS_OBSERVATION_RELATION_KIND);
  assert.equal(acquisition.relationEvidence.semanticConclusion, null);

  const wrongSubject = relationSubmission(continuation);
  wrongSubject.subjectRef = {
    kind: 'response_observation',
    responseRef: acquisition.subjectResponseRef,
  };
  await assert.rejects(
    persistContinuationRelevance({
      investigationPath,
      continuationPath: created.filePath,
      submission: wrongSubject,
    }),
    /subject must exactly match/
  );

  await persistContinuationRelevance({
    investigationPath,
    continuationPath: created.filePath,
    submission: relationSubmission(continuation),
    now: new Date('2026-09-13T08:02:00.000Z'),
  });
  await resumeContinuation({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T08:03:00.000Z'),
  });
  continuation = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(assertLegalContinuationPhase(continuation).phase, CONTINUATION_PHASE_FINALIZED);
  assert.equal(await readFile(investigationPath, 'utf8'), parentBefore);
  assert.deepEqual(await replayContinuation({ investigationPath, continuationPath: created.filePath }), {
    terminalState: 'completed',
    replayed: true,
  });
});

test('fixture-backed continuation evidence cannot be consumed as direct reproduction evidence', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'fixture-direct-rejected');
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  const artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(artifact.timeline[1].result.evidenceProvenance.fixture, true);
  await assert.rejects(
    persistContinuationRelevance({
      investigationPath,
      continuationPath: created.filePath,
      submission: singleObservationSubmission(artifact, {
        classification: CLASSIFICATION_DIRECT_REPRODUCTION,
        observedBehaviour: 'The response displayed the reported behavior.',
      }),
    }),
    /committed fixtures cannot be consumed as direct reproduction evidence/
  );
});

test('stale direct continuation evidence remains historical and time-scoped downstream', async (t) => {
  const state = await tempCase(t, 'stale-direct');
  const staleUrl =
    'https://serpapi.com/playground?engine=google&q=s14-stale-direct-provenance';
  const staleParsed = parsePlaygroundUrl(staleUrl);
  const staleKey = cacheKey(staleParsed.params);
  const checkpoint = makeMatchedCheckpoint({ sameCache: true });
  checkpoint.timeline[4].result.cacheKey = staleKey;
  checkpoint.timeline[4].result.parsed = staleParsed;
  checkpoint.timeline[5].result.cacheKey = staleKey;
  checkpoint.timeline[5].result.parsed = staleParsed;
  checkpoint.timeline[5].result.storedResponseReference.cacheKey = staleKey;
  checkpoint.timeline[6].result.identical = true;
  const root = finalizeRoot(checkpoint);
  await writeJson(state.investigationPath, root);
  const investigationPath = state.investigationPath;
  await installStaleCache(t, staleUrl);
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: staleUrl,
    },
    now: new Date('2026-09-13T08:19:00.000Z'),
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T08:20:00.000Z'),
  });
  let artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(artifact.timeline[1].result.evidenceProvenance.stale, true);
  assert.equal(artifact.timeline[1].result.evidenceProvenance.fixture, false);
  await persistContinuationRelevance({
    investigationPath,
    continuationPath: created.filePath,
    submission: singleObservationSubmission(artifact, {
      classification: CLASSIFICATION_DIRECT_REPRODUCTION,
      observedBehaviour: 'The stale response displayed the bounded behavior.',
    }),
    now: new Date('2026-09-13T08:21:00.000Z'),
  });
  await resumeContinuation({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T08:22:00.000Z'),
  });
  artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  const effect = artifact.timeline[4].result.relevanceEffects[0];
  assert.equal(effect.evidenceProvenance[0].freshnessClassification, 'stale_cache');
  assert.match(effect.instruction, /historical and time-scoped/);
  assert.match(
    artifact.timeline[5].result.allowedEvidenceClaims[0].instruction,
    /reported request and must not be transferred to the customer request/
  );
  assert.deepEqual(
    await replayContinuation({ investigationPath, continuationPath: created.filePath }),
    { terminalState: 'completed', replayed: true }
  );
});

test('continuation relevance must explicitly cover every targeted scope', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'scope-coverage');
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST, SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  const artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  await assert.rejects(
    persistContinuationRelevance({
      investigationPath,
      continuationPath: created.filePath,
      submission: singleObservationSubmission(artifact, {
        scopes: [SCOPE_REPORTED_REQUEST],
      }),
    }),
    /does not cover every targeted scope: missing customer_request/
  );
});

test('finalized replay rejects continuation-intake action tampering and acquisition identity changes', async (t) => {
  const first = await finalizeFixtureContinuation(t, 'replay-intake-tamper');
  let tampered = JSON.parse(await readFile(first.continuationPath, 'utf8'));
  const changedUrl = `${PAGE1_URL}&start=99`;
  tampered.context.requestedEvidenceAction.playgroundUrl = changedUrl;
  tampered.timeline[0].inputs.requestedEvidenceAction.playgroundUrl = changedUrl;
  await writeJson(first.continuationPath, tampered);
  await assert.rejects(
    replayContinuation({
      investigationPath: first.investigationPath,
      continuationPath: first.continuationPath,
    }),
    /request identity|requested Playground action/
  );

  const second = await finalizeFixtureContinuation(t, 'replay-acquisition-tamper');
  tampered = JSON.parse(await readFile(second.continuationPath, 'utf8'));
  tampered.timeline[1].result.requestRef.cacheKey = 'tampered-cache-key';
  await writeJson(second.continuationPath, tampered);
  await assert.rejects(
    replayContinuation({
      investigationPath: second.investigationPath,
      continuationPath: second.continuationPath,
    }),
    /request identity does not match continuation_intake/
  );
});

test('finalized replay rejects a required continuation RCE changed to skipped', async (t) => {
  const { investigationPath, continuationPath } = await finalizeFixtureContinuation(
    t,
    'replay-rce-skip-tamper'
  );
  const tampered = JSON.parse(await readFile(continuationPath, 'utf8'));
  tampered.timeline[3].status = 'skipped';
  tampered.timeline[3].reason =
    'CSE relevance did not admit the continuation observation for diagnostic continuation';
  tampered.timeline[3].inputs = {
    subjectResponseRef: tampered.timeline[1].result.subjectResponseRef,
    diagnosticKnowledgeSelection: null,
  };
  tampered.timeline[3].result = null;
  await writeJson(continuationPath, tampered);
  await assert.rejects(
    replayContinuation({ investigationPath, continuationPath }),
    /admitted evidence requires completed RCE/
  );
});

test('fake or incomplete rce_check provenance fails before successor reservation', async (t) => {
  const { investigationPath, root } = await makeSpellingRoot(t, 'rce-origin-provenance');
  const validOrigin = originatingRceForRoot(root);
  await assert.rejects(
    createContinuation({
      investigationPath,
      trigger: 'rce_check',
      targetScopes: [SCOPE_REPORTED_REQUEST],
      evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
      requestedEvidenceAction: {
        mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
        playgroundUrl: PAGE1_URL,
      },
      originatingRce: {
        artifactKind: validOrigin.artifactKind,
        artifactId: validOrigin.artifactId,
        checkId: validOrigin.checkId,
      },
    }),
    /must exactly match persisted response, check, knowledge, and evidence-gap provenance/
  );

  const valid = await createContinuation({
    investigationPath,
    trigger: 'rce_check',
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
    originatingRce: validOrigin,
  });
  assert.equal(valid.artifact.continuation.ordinal, 1);
});

test('invalid continuation authoring spec creates neither successor slot nor child artifact', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'invalid-spec-slot');
  await assert.rejects(
    createContinuation({
      investigationPath,
      targetScopes: ['not_a_scope'],
      evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
      requestedEvidenceAction: {
        mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
        playgroundUrl: PAGE1_URL,
      },
    }),
    /unsupported continuation scope/
  );

  const valid = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  assert.equal(valid.artifact.continuation.ordinal, 1);
});

test('failed acquisition finalizes deterministically and an explicit retry is a successor, never a resume', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'failure');
  const first = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: 'https://serpapi.com/playground?engine=google&q=s14-no-cache-fixture',
    },
  });

  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: first.filePath,
    apiKey: null,
  });
  let failed = JSON.parse(await readFile(first.filePath, 'utf8'));
  assert.equal(failed.timeline[1].status, 'failed');
  assert.equal(failed.timeline.length, 2);

  await resumeContinuation({
    investigationPath,
    continuationPath: first.filePath,
    apiKey: null,
  });
  failed = JSON.parse(await readFile(first.filePath, 'utf8'));
  const phase = assertLegalContinuationPhase(failed);
  assert.equal(phase.phase, CONTINUATION_PHASE_FINALIZED);
  assert.equal(phase.terminalState, 'failed_acquisition');
  assert.deepEqual(failed.timeline.slice(2).map((step) => step.status), [
    'skipped',
    'skipped',
    'skipped',
    'skipped',
  ]);
  await assert.rejects(
    resumeContinuation({ investigationPath, continuationPath: first.filePath, apiKey: null }),
    /finalized continuation rejects resume/
  );

  const retry = await createContinuation({
    investigationPath,
    predecessorContinuationId: failed.continuation.id,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  assert.equal(retry.artifact.continuation.ordinal, 2);
  assert.equal(
    retry.artifact.lineage.predecessorContinuation.continuationId,
    failed.continuation.id
  );
});

test('atomic predecessor slot prevents concurrent sibling continuation creation', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'race');
  const args = () => ({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  const results = await Promise.allSettled([
    createContinuation(args()),
    createContinuation(args()),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.match(
    results.find((result) => result.status === 'rejected').reason.message,
    /forbids siblings/
  );
});

async function makeSpellingRoot(t, name) {
  const state = await tempCase(t, name);
  const checkpoint = makeMatchedCheckpoint({ sameCache: true });
  const body = {
    search_information: {
      organic_results_state:
        'Some results for exact spelling but showing fixed spelling',
    },
    z: 2,
    a: 1,
  };
  checkpoint.timeline[4].result.result.result = body;
  checkpoint.timeline[5].result.storedResponseReference.cacheKey =
    checkpoint.timeline[4].result.cacheKey;
  const root = finalizeRoot(checkpoint);
  await writeJson(state.investigationPath, root);
  return {
    ...state,
    root,
    cacheKey: checkpoint.timeline[4].result.cacheKey,
    body,
  };
}

test('Mode B reuses response identity only under persisted canonical sanitized equivalence', async (t) => {
  const { investigationPath, root, cacheKey } = await makeSpellingRoot(t, 'equivalence');
  const externalPath = path.join(path.dirname(investigationPath), 'complete-response.json');
  await writeFile(
    externalPath,
    '{\n  "a": 1,\n  "search_information": {"organic_results_state":"Some results for exact spelling but showing fixed spelling"},\n  "z": 2\n}\n',
    'utf8'
  );

  const created = await createContinuation({
    investigationPath,
    trigger: 'rce_check',
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: externalPath,
      mediaType: 'application/json',
      capturedAt: '2026-09-13T08:10:00.000Z',
      providedAt: '2026-09-13T08:11:00.000Z',
      sourceCompleteness: {
        status: 'complete',
        basis: 'cse_confirmed',
      },
      requestRef: {
        artifactKind: 'investigation',
        artifactId: root.investigation.id,
        stepId: 'reported_search_rerun',
        cacheKey,
      },
    },
    originatingRce: originatingRceForRoot(root),
    now: new Date('2026-09-13T08:12:00.000Z'),
  });

  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T08:12:30.000Z'),
  });
  let continuation = JSON.parse(await readFile(created.filePath, 'utf8'));
  const result = continuation.timeline[1].result;
  assert.equal(result.identityReuse.reusedExistingResponseIdentity, true);
  assert.equal(
    result.identityReuse.equivalenceBasis.basisVersion,
    RESPONSE_BODY_EQUIVALENCE_BASIS_VERSION
  );
  assert.equal(
    result.identityReuse.equivalenceBasis.existingCanonicalSha256,
    result.identityReuse.equivalenceBasis.suppliedCanonicalSha256
  );
  assert.equal(result.subjectResponseRef.source, RESPONSE_BODY_SOURCE_RERUN_TIMELINE);
  assert.notEqual(
    result.diagnosticEvidence.responseEvidenceRef.source,
    result.subjectResponseRef.source,
    'the external attestation is diagnostic evidence about the preserved response identity, not a duplicate response record'
  );

  const submission = {
    schemaVersion: CONTINUATION_RELEVANCE_SCHEMA_VERSION,
    kind: CONTINUATION_RELEVANCE_KIND,
    continuationId: continuation.continuation.id,
    subjectRef: result.judgmentSubjectRef,
    judgments: [
      {
        scopes: [SCOPE_REPORTED_REQUEST],
        state: JUDGMENT_STATE_CLASSIFIED,
        classification: CLASSIFICATION_RELEVANT_BASELINE,
        observedBehaviour: null,
        rationale: 'The complete response is relevant to the reported request and closes the source-completeness gap.',
        decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
        decidedAt: '2026-09-13T08:13:00.000Z',
      },
    ],
  };
  await persistContinuationRelevance({
    investigationPath,
    continuationPath: created.filePath,
    submission,
    now: new Date('2026-09-13T08:13:00.000Z'),
  });
  await resumeContinuation({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T08:14:00.000Z'),
  });
  continuation = JSON.parse(await readFile(created.filePath, 'utf8'));
  const rce = continuation.timeline[3].result.exploration;
  assert.equal(
    rce.evidenceGaps.some((gap) => gap.gapId === 'source_completeness'),
    false
  );
  assert.equal(rce.diagnosticBranches.length > 0, true);
  assert.equal(continuation.timeline[5].result.confirmedRootCause, false);
  assert.deepEqual(await replayContinuation({ investigationPath, continuationPath: created.filePath }), {
    terminalState: 'completed',
    replayed: true,
  });
});

test('root investigation bytes remain unchanged after a continuation lifecycle', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'immutability');
  const before = await fileSha256(investigationPath);
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  assert.equal(await fileSha256(investigationPath), before);
});

test('#4078-style archive body fails closed when no exact owned request identity exists', async (t) => {
  const state = await tempCase(t, 'archive-boundary');
  const checkpoint = makeMatchedCheckpoint({
    reportedState: STATE_NO_SEARCH,
    customerState: null,
  });
  const root = canonicalizeFinalizedV3Downstream(
    appendDownstreamGuidance(appendSkippedRelevance(checkpoint))
  );
  await writeJson(state.investigationPath, root);
  const bodyPath = path.join(state.dir, 'search-inspect-body.json');
  await writeJson(bodyPath, { search_metadata: { status: 'Success' } });

  const created = await createContinuation({
    investigationPath: state.investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: bodyPath,
      mediaType: 'application/json',
      requestRef: {
        artifactKind: 'investigation',
        artifactId: root.investigation.id,
        stepId: 'reported_search_rerun',
        cacheKey: 'archive-request-not-owned-by-supportloop',
      },
    },
  });

  await acquireContinuationEvidence({
    investigationPath: state.investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  let continuation = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(continuation.timeline[1].status, 'failed');
  assert.match(continuation.timeline[1].reason, /successful root rerun|cache key/);

  await resumeContinuation({
    investigationPath: state.investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  continuation = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(continuation.continuation.terminalState, 'failed_acquisition');
  assert.equal(continuation.timeline[3].status, 'skipped');
});

test('reported-bound external evidence cannot become customer direct evidence without customer request ownership', async (t) => {
  const state = await tempCase(t, 'role-scope-direct');
  const root = finalizeRoot(makeMatchedCheckpoint({ sameCache: false }));
  await writeJson(state.investigationPath, root);
  const externalPath = path.join(state.dir, 'reported-bound-external.json');
  await writeJson(externalPath, {
    search_metadata: { status: 'Success' },
    organic_results: [{ position: 1, title: 'External reported-bound result' }],
  });

  const created = await createContinuation({
    investigationPath: state.investigationPath,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: externalPath,
      mediaType: 'application/json',
      capturedAt: '2026-09-13T08:30:00.000Z',
      providedAt: '2026-09-13T08:31:00.000Z',
      sourceCompleteness: { status: 'complete', basis: 'cse_confirmed' },
      requestRef: {
        artifactKind: 'investigation',
        artifactId: root.investigation.id,
        stepId: 'reported_search_rerun',
        cacheKey: root.timeline[4].result.cacheKey,
      },
    },
    now: new Date('2026-09-13T08:32:00.000Z'),
  });
  await acquireContinuationEvidence({
    investigationPath: state.investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T08:32:30.000Z'),
  });
  const artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.deepEqual(artifact.timeline[1].result.roleScopes, [SCOPE_REPORTED_REQUEST]);

  await assert.rejects(
    persistContinuationRelevance({
      investigationPath: state.investigationPath,
      continuationPath: created.filePath,
      submission: singleObservationSubmission(artifact, {
        scopes: [SCOPE_CUSTOMER_REQUEST],
        classification: CLASSIFICATION_DIRECT_REPRODUCTION,
        observedBehaviour: 'The response displayed the customer-reported behavior.',
      }),
    }),
    /cannot be admitted for a scope not owned/
  );
});

test('mixed-scope relevance keeps RCE branches and checks inside admitted scopes', async (t) => {
  const { investigationPath, root, cacheKey, body } = await makeSpellingRoot(t, 'mixed-scope-rce');
  const externalPath = path.join(path.dirname(investigationPath), 'mixed-scope-complete.json');
  await writeJson(externalPath, body);
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST, SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: externalPath,
      mediaType: 'application/json',
      capturedAt: '2026-09-13T08:40:00.000Z',
      providedAt: '2026-09-13T08:41:00.000Z',
      sourceCompleteness: { status: 'complete', basis: 'cse_confirmed' },
      requestRef: {
        artifactKind: 'investigation',
        artifactId: root.investigation.id,
        stepId: 'reported_search_rerun',
        cacheKey,
      },
    },
    now: new Date('2026-09-13T08:42:00.000Z'),
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T08:42:30.000Z'),
  });
  let artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.deepEqual(artifact.timeline[1].result.roleScopes, [
    SCOPE_REPORTED_REQUEST,
    SCOPE_CUSTOMER_REQUEST,
  ]);
  await persistContinuationRelevance({
    investigationPath,
    continuationPath: created.filePath,
    submission: {
      schemaVersion: CONTINUATION_RELEVANCE_SCHEMA_VERSION,
      kind: CONTINUATION_RELEVANCE_KIND,
      continuationId: artifact.continuation.id,
      subjectRef: artifact.timeline[1].result.judgmentSubjectRef,
      judgments: [
        {
          scopes: [SCOPE_REPORTED_REQUEST],
          state: JUDGMENT_STATE_CLASSIFIED,
          classification: CLASSIFICATION_RELEVANT_BASELINE,
          observedBehaviour: null,
          rationale: 'The reported scope admits this complete response as relevant baseline diagnostic evidence.',
          decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
          decidedAt: '2026-09-13T08:43:00.000Z',
        },
        {
          scopes: [SCOPE_CUSTOMER_REQUEST],
          state: JUDGMENT_STATE_CLASSIFIED,
          classification: CLASSIFICATION_NON_MATERIAL_CONTEXT,
          observedBehaviour: null,
          rationale: 'The customer scope is explicitly excluded because this evidence does not materially answer the customer behavior.',
          decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
          decidedAt: '2026-09-13T08:43:00.000Z',
        },
      ],
    },
    now: new Date('2026-09-13T08:43:00.000Z'),
  });
  await resumeContinuation({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T08:44:00.000Z'),
  });
  artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  const rce = artifact.timeline[3];
  assert.equal(rce.status, 'completed');
  assert.deepEqual(rce.result.scopeAdmission.admittedScopes, [SCOPE_REPORTED_REQUEST]);
  assert.deepEqual(rce.result.scopeAdmission.excludedScopes, [
    {
      scope: SCOPE_CUSTOMER_REQUEST,
      judgmentState: JUDGMENT_STATE_CLASSIFIED,
      classification: CLASSIFICATION_NON_MATERIAL_CONTEXT,
      reason: 'non_material_relevance_judgment',
    },
  ]);
  assert.equal(rce.result.diagnosticBranchEffects.length > 0, true);
  for (const effect of rce.result.diagnosticBranchEffects) {
    assert.deepEqual(effect.scopes, [SCOPE_REPORTED_REQUEST]);
  }
  for (const effect of rce.result.discriminatingCheckEffects) {
    assert.deepEqual(effect.scopes, [SCOPE_REPORTED_REQUEST]);
  }
  const communication = artifact.timeline[5].result;
  assert.equal('diagnosticBranchIds' in communication, false);
  for (const effect of communication.diagnosticBranchEffects) {
    assert.deepEqual(effect.scopes, [SCOPE_REPORTED_REQUEST]);
  }
  assert.deepEqual(communication.scopeAdmission.excludedScopes, rce.result.scopeAdmission.excludedScopes);
  assert.deepEqual(
    await replayContinuation({ investigationPath, continuationPath: created.filePath }),
    { terminalState: 'completed', replayed: true }
  );
});

test('deferred continuation judgments require rationale and canonical decidedAt provenance', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'deferred-provenance');
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  const artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  const base = {
    schemaVersion: CONTINUATION_RELEVANCE_SCHEMA_VERSION,
    kind: CONTINUATION_RELEVANCE_KIND,
    continuationId: artifact.continuation.id,
    subjectRef: artifact.timeline[1].result.judgmentSubjectRef,
    judgments: [
      {
        scopes: [SCOPE_REPORTED_REQUEST],
        state: JUDGMENT_STATE_DEFERRED,
        classification: null,
        observedBehaviour: null,
        decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
      },
    ],
  };
  await assert.rejects(
    persistContinuationRelevance({
      investigationPath,
      continuationPath: created.filePath,
      submission: base,
    }),
    /rationale must be a non-empty string/
  );
  const nonCanonical = structuredClone(base);
  nonCanonical.judgments[0].rationale = 'The CSE explicitly defers this scope pending sufficient semantic evidence.';
  nonCanonical.judgments[0].decidedAt = '2026-09-13T08:50:00Z';
  await assert.rejects(
    persistContinuationRelevance({
      investigationPath,
      continuationPath: created.filePath,
      submission: nonCanonical,
    }),
    /decidedAt must be a canonical UTC timestamp/
  );
});

test('distinct Mode B subject identity is replay-verifiable from bound persisted content, not raw hash metadata', async (t) => {
  const { investigationPath, root, cacheKey } = await makeSpellingRoot(t, 'distinct-external-identity');
  const externalPath = path.join(path.dirname(investigationPath), 'distinct-response.json');
  await writeFile(
    externalPath,
    '\ufeff{\r\n  "different": true,\r\n  "search_metadata": {"status": "Success"}\r\n}\r\n',
    'utf8'
  );
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: externalPath,
      mediaType: 'application/json',
      capturedAt: '2026-09-13T09:00:00.000Z',
      providedAt: '2026-09-13T09:01:00.000Z',
      sourceCompleteness: { status: 'complete', basis: 'cse_confirmed' },
      requestRef: {
        artifactKind: 'investigation',
        artifactId: root.investigation.id,
        stepId: 'reported_search_rerun',
        cacheKey,
      },
    },
    now: new Date('2026-09-13T09:02:00.000Z'),
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T09:02:30.000Z'),
  });
  let artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  const acquisition = artifact.timeline[1].result;
  assert.equal(acquisition.identityReuse.reusedExistingResponseIdentity, false);
  assert.equal(acquisition.subjectResponseRef.source, 'continuation_external_subject');
  assert.equal(acquisition.subjectResponseRef.identityBasis, 'bound_replayable_sanitized_content_v1');
  assert.equal(
    acquisition.subjectResponseRef.contentDigest.sha256,
    acquisition.identityReuse.equivalenceBasis.suppliedCanonicalSha256
  );
  const replayableIdentityBefore = structuredClone(acquisition.subjectResponseRef);
  const rawHashBefore = acquisition.diagnosticEvidence.responseEvidenceRef.rawSha256;
  assert.notEqual(rawHashBefore, replayableIdentityBefore.contentDigest.sha256);

  await persistContinuationRelevance({
    investigationPath,
    continuationPath: created.filePath,
    submission: singleObservationSubmission(artifact, {
      classification: CLASSIFICATION_RELEVANT_BASELINE,
      rationale: 'The distinct strongly bound response is relevant baseline evidence for the reported scope.',
    }),
    now: new Date('2026-09-13T09:03:00.000Z'),
  });
  await resumeContinuation({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date('2026-09-13T09:04:00.000Z'),
  });
  artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.deepEqual(
    await replayContinuation({ investigationPath, continuationPath: created.filePath }),
    { terminalState: 'completed', replayed: true }
  );

  const replacementRawHash = 'f'.repeat(64) === rawHashBefore ? 'e'.repeat(64) : 'f'.repeat(64);
  const serialized = JSON.stringify(artifact).split(rawHashBefore).join(replacementRawHash);
  const tamperedOnlyRawMetadata = JSON.parse(serialized);
  assert.deepEqual(
    tamperedOnlyRawMetadata.timeline[1].result.subjectResponseRef,
    replayableIdentityBefore,
    'raw transport-hash metadata is not the continuation subject-response identity'
  );
  await writeJson(created.filePath, tamperedOnlyRawMetadata);
  assert.deepEqual(
    await replayContinuation({ investigationPath, continuationPath: created.filePath }),
    { terminalState: 'completed', replayed: true }
  );
});

async function installSpellingFixture(t, playgroundUrl, retrievedAt = '2026-09-13T09:10:00.000Z') {
  const parsed = parsePlaygroundUrl(playgroundUrl);
  const key = cacheKey(parsed.params);
  const fixturePath = path.join(REPO_ROOT, 'fixtures', `${key}.json`);
  await writeJson(fixturePath, {
    sourceIssue: 2265,
    sourceLink: playgroundUrl,
    engine: parsed.engine,
    params: parsed.params,
    retrievedAt,
    result: {
      search_information: {
        organic_results_state:
          'Some results for exact spelling but showing fixed spelling',
      },
      organic_results: [{ position: 1, title: 'Bounded spelling fixture result' }],
    },
  });
  t.after(async () => rm(fixturePath, { force: true }));
  return { parsed, key, fixturePath };
}

async function makeRootForExactRequest(t, name, playgroundUrl, { sameCache = true, servedFrom = SOURCE_FIXTURE } = {}) {
  const state = await tempCase(t, name);
  const parsed = parsePlaygroundUrl(playgroundUrl);
  const key = cacheKey(parsed.params);
  const checkpoint = makeMatchedCheckpoint({ sameCache });
  checkpoint.timeline[4].result.cacheKey = key;
  checkpoint.timeline[4].result.parsed = parsed;
  checkpoint.timeline[4].result.servedFrom = servedFrom;
  checkpoint.timeline[4].result.result.result = {
    search_metadata: { status: 'Success' },
  };
  if (sameCache) {
    checkpoint.timeline[5].result.cacheKey = key;
    checkpoint.timeline[5].result.parsed = parsed;
    checkpoint.timeline[5].result.storedResponseReference.cacheKey = key;
    checkpoint.timeline[6].result.identical = true;
  }
  const root = finalizeRoot(checkpoint);
  await writeJson(state.investigationPath, root);
  return { ...state, root, key, parsed };
}

async function finalizePlaygroundChild({
  investigationPath,
  predecessorContinuationId = null,
  playgroundUrl,
  scope = SCOPE_REPORTED_REQUEST,
  nowBase = '2026-09-13T09:20:00.000Z',
}) {
  const created = await createContinuation({
    investigationPath,
    predecessorContinuationId,
    targetScopes: [scope],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl,
    },
    now: new Date(nowBase),
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date(new Date(nowBase).getTime() + 1000),
  });
  let artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  await persistContinuationRelevance({
    investigationPath,
    continuationPath: created.filePath,
    submission: singleObservationSubmission(artifact, {
      scopes: [scope],
      classification: CLASSIFICATION_RELEVANT_BASELINE,
      rationale: 'The exact request-owned continuation response is relevant baseline evidence for this scope.',
    }),
    now: new Date(new Date(nowBase).getTime() + 2000),
  });
  await resumeContinuation({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
    now: new Date(new Date(nowBase).getTime() + 3000),
  });
  artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  return { ...created, artifact };
}

test('continuation RCE effects preserve response, fixture provenance, relevance boundary, and exact diagnostic knowledge downstream', async (t) => {
  const url = 'https://serpapi.com/playground?engine=google&q=s14-rce-fixture-provenance&nfpr=1';
  await installSpellingFixture(t, url);
  const { investigationPath } = await makeRootForExactRequest(
    t,
    'fixture-rce-provenance',
    url,
    { sameCache: true, servedFrom: SOURCE_FIXTURE }
  );
  const finalized = await finalizePlaygroundChild({
    investigationPath,
    playgroundUrl: url,
    nowBase: '2026-09-13T09:21:00.000Z',
  });
  const rce = finalized.artifact.timeline[3];
  assert.equal(rce.status, 'completed');
  assert.equal(rce.result.diagnosticBranchEffects.length > 0, true);
  const effect = rce.result.diagnosticBranchEffects[0];
  assert.deepEqual(effect.subjectResponseRef, finalized.artifact.timeline[1].result.subjectResponseRef);
  assert.deepEqual(effect.responseEvidenceRef, rce.result.exploration.responseEvidenceRef);
  assert.equal(effect.evidenceProvenance.freshness.classification, 'fixture');
  assert.equal(effect.evidenceProvenance.freshness.historicalLimitation, true);
  assert.equal(effect.evidenceProvenance.responseProvenance.origin.servedFrom, SOURCE_FIXTURE);
  assert.deepEqual(
    effect.evidenceProvenance.sourceCompleteness,
    finalized.artifact.timeline[1].result.diagnosticEvidence.representation.truncation.sourceCompleteness
  );
  assert.deepEqual(
    effect.continuationEvidenceRelevance.scopeAdmission,
    rce.result.scopeAdmission
  );
  assert.equal(effect.diagnosticKnowledge.length > 0, true);
  assert.equal(
    effect.diagnosticKnowledge[0].approval.approvedContentSha256,
    rce.result.exploration.diagnosticKnowledge[0].approval.approvedContentSha256
  );
  assert.deepEqual(
    finalized.artifact.timeline[4].result.diagnosticBranchEffects[0],
    effect
  );
  assert.deepEqual(
    finalized.artifact.timeline[5].result.diagnosticBranchEffects[0],
    effect
  );
  assert.deepEqual(
    await replayContinuation({ investigationPath, continuationPath: finalized.filePath }),
    { terminalState: 'completed', replayed: true }
  );
});

test('continuation RCE effects preserve stale historical provenance through downstream guidance', async (t) => {
  const url = 'https://serpapi.com/playground?engine=google&q=s14-rce-stale-provenance&nfpr=1';
  const { investigationPath } = await makeRootForExactRequest(
    t,
    'stale-rce-provenance',
    url,
    { sameCache: true, servedFrom: SOURCE_CACHE }
  );
  const parsed = parsePlaygroundUrl(url);
  const key = cacheKey(parsed.params);
  const cachePath = path.join(CACHE_DIR, `${key}.json`);
  await mkdir(CACHE_DIR, { recursive: true });
  await writeJson(cachePath, {
    sourceIssue: 2265,
    sourceLink: url,
    engine: parsed.engine,
    params: parsed.params,
    retrievedAt: '2026-08-01T00:00:00.000Z',
    result: {
      search_information: {
        organic_results_state:
          'Some results for exact spelling but showing fixed spelling',
      },
    },
  });
  t.after(async () => rm(cachePath, { force: true }));

  const finalized = await finalizePlaygroundChild({
    investigationPath,
    playgroundUrl: url,
    nowBase: '2026-09-13T09:22:00.000Z',
  });
  const effect = finalized.artifact.timeline[3].result.diagnosticBranchEffects[0];
  assert.equal(effect.evidenceProvenance.freshness.classification, 'stale_cache');
  assert.equal(effect.evidenceProvenance.freshness.historicalLimitation, true);
  assert.equal(
    finalized.artifact.timeline[4].result.diagnosticBranchEffects[0].evidenceProvenance.freshness.classification,
    'stale_cache'
  );
  assert.equal(
    finalized.artifact.timeline[5].result.diagnosticBranchEffects[0].evidenceProvenance.freshness.classification,
    'stale_cache'
  );
  assert.deepEqual(
    await replayContinuation({ investigationPath, continuationPath: finalized.filePath }),
    { terminalState: 'completed', replayed: true }
  );
});

test('cross-observation relation relevance never authorizes Response Body RCE for an unrelated constituent response fact', async (t) => {
  const { investigationPath, root, key: priorKey } = await makeShoppingRoot(t, 'relation-rce-subject');
  const followUpUrl = 'https://serpapi.com/playground?engine=google&q=s14-relation-unrelated-spelling&nfpr=1';
  await installSpellingFixture(t, followUpUrl, '2026-09-13T09:23:00.000Z');
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: followUpUrl,
      derivedFromRequestRef: {
        artifactKind: 'investigation',
        artifactId: root.investigation.id,
        stepId: 'reported_search_rerun',
        cacheKey: priorKey,
      },
    },
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  let artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(
    JSON.parse(artifact.timeline[1].result.diagnosticEvidence.representation.persistedBody)
      .search_information.organic_results_state,
    'Some results for exact spelling but showing fixed spelling'
  );
  await persistContinuationRelevance({
    investigationPath,
    continuationPath: created.filePath,
    submission: relationSubmission(artifact),
  });
  await resumeContinuation({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(artifact.timeline[3].status, 'skipped');
  assert.match(artifact.timeline[3].reason, /relation relevance does not independently admit/);
  assert.equal(artifact.timeline[3].inputs.subjectResponseRef, null);
  assert.deepEqual(artifact.timeline[4].result.diagnosticBranchEffects, []);
  assert.deepEqual(artifact.timeline[4].result.discriminatingChecks, []);
  assert.deepEqual(artifact.timeline[5].result.diagnosticBranchEffects, []);
  assert.deepEqual(artifact.timeline[5].result.discriminatingCheckEffects, []);
  assert.deepEqual(
    await replayContinuation({ investigationPath, continuationPath: created.filePath }),
    { terminalState: 'completed', replayed: true }
  );
});

test('transitive lineage verification rejects an older ancestor tamper before descendant evidence persistence', async (t) => {
  const state = await tempCase(t, 'transitive-lineage');
  const fixture = JSON.parse(await readFile(PAGE1_FIXTURE_PATH, 'utf8'));
  const parsed = parsePlaygroundUrl(PAGE1_URL);
  const key = cacheKey(parsed.params);
  const checkpoint = makeMatchedCheckpoint({ sameCache: false });
  checkpoint.timeline[4].result.cacheKey = key;
  checkpoint.timeline[4].result.parsed = parsed;
  checkpoint.timeline[4].result.servedFrom = SOURCE_FIXTURE;
  checkpoint.timeline[4].result.retrievedAt = fixture.retrievedAt;
  checkpoint.timeline[4].result.result = fixture;
  const root = finalizeRoot(checkpoint);
  await writeJson(state.investigationPath, root);

  const c1 = await finalizePlaygroundChild({
    investigationPath: state.investigationPath,
    playgroundUrl: PAGE1_URL,
    nowBase: '2026-09-13T09:30:00.000Z',
  });
  assert.deepEqual(c1.artifact.timeline[1].result.roleScopes, [SCOPE_REPORTED_REQUEST]);
  const c2 = await finalizePlaygroundChild({
    investigationPath: state.investigationPath,
    predecessorContinuationId: c1.artifact.continuation.id,
    playgroundUrl: PAGE1_URL,
    nowBase: '2026-09-13T09:31:00.000Z',
  });

  const bodyPath = path.join(state.dir, 'c3-external.json');
  await writeJson(bodyPath, { search_metadata: { status: 'Success' }, distinct: true });
  const c3 = await createContinuation({
    investigationPath: state.investigationPath,
    predecessorContinuationId: c2.artifact.continuation.id,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: bodyPath,
      mediaType: 'application/json',
      capturedAt: '2026-09-13T09:32:00.000Z',
      providedAt: '2026-09-13T09:32:30.000Z',
      sourceCompleteness: { status: 'complete', basis: 'cse_confirmed' },
      requestRef: {
        artifactKind: 'continuation',
        artifactId: c1.artifact.continuation.id,
        stepId: 'evidence_acquisition',
        cacheKey: c1.artifact.timeline[1].result.requestRef.cacheKey,
      },
    },
    now: new Date('2026-09-13T09:33:00.000Z'),
  });

  const tamperedC1 = JSON.parse(await readFile(c1.filePath, 'utf8'));
  tamperedC1.timeline[1].result.roleScopes = [
    SCOPE_REPORTED_REQUEST,
    SCOPE_CUSTOMER_REQUEST,
  ];
  await writeJson(c1.filePath, tamperedC1);

  await assert.rejects(
    acquireContinuationEvidence({
      investigationPath: state.investigationPath,
      continuationPath: c3.filePath,
      apiKey: null,
    }),
    /predecessor continuation changed after successor creation/
  );
  const untouchedC3 = JSON.parse(await readFile(c3.filePath, 'utf8'));
  assert.equal(untouchedC3.timeline.length, 1);
});

test('immutable intake rejects requested-action drift before acquisition can produce evidence', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'immutable-intake-acquire');
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });

  const tampered = JSON.parse(await readFile(created.filePath, 'utf8'));
  tampered.context.requestedEvidenceAction.playgroundUrl = PAGE2_URL;
  await writeJson(created.filePath, tampered);

  await assert.rejects(
    acquireContinuationEvidence({
      investigationPath,
      continuationPath: created.filePath,
      apiKey: null,
    }),
    /continuation_intake does not replay exactly/
  );
  const after = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(after.timeline.length, 1);
});

test('immutable intake rejects target-scope drift before relevance persistence', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'immutable-intake-relevance');
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });

  const tampered = JSON.parse(await readFile(created.filePath, 'utf8'));
  tampered.context.targetScopes = [SCOPE_CUSTOMER_REQUEST];
  await writeJson(created.filePath, tampered);

  await assert.rejects(
    persistContinuationRelevance({
      investigationPath,
      continuationPath: created.filePath,
      submission: singleObservationSubmission(tampered, {
        scopes: [SCOPE_CUSTOMER_REQUEST],
      }),
    }),
    /continuation_intake does not replay exactly/
  );
  const after = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(after.timeline.length, 2);
});

test('immutable intake rejects context drift before resume mutates the lifecycle', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'immutable-intake-resume');
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  await acquireContinuationEvidence({
    investigationPath,
    continuationPath: created.filePath,
    apiKey: null,
  });
  let artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  await persistContinuationRelevance({
    investigationPath,
    continuationPath: created.filePath,
    submission: singleObservationSubmission(artifact),
  });

  artifact = JSON.parse(await readFile(created.filePath, 'utf8'));
  artifact.context.requestedEvidenceAction.playgroundUrl = PAGE2_URL;
  await writeJson(created.filePath, artifact);

  await assert.rejects(
    resumeContinuation({
      investigationPath,
      continuationPath: created.filePath,
      apiKey: null,
    }),
    /continuation_intake does not replay exactly/
  );
  const after = JSON.parse(await readFile(created.filePath, 'utf8'));
  assert.equal(after.timeline.length, 3);
});

test('successor creation rejects a finalized predecessor that already fails semantic replay without consuming its slot', async (t) => {
  const c1 = await finalizeFixtureContinuation(t, 'semantic-predecessor-create');
  const validRaw = await readFile(c1.continuationPath, 'utf8');
  const corrupted = JSON.parse(validRaw);
  corrupted.context.requestedEvidenceAction.playgroundUrl = PAGE2_URL;
  await writeJson(c1.continuationPath, corrupted);

  await assert.rejects(
    createContinuation({
      investigationPath: c1.investigationPath,
      predecessorContinuationId: c1.artifact.continuation.id,
      targetScopes: [SCOPE_REPORTED_REQUEST],
      evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
      requestedEvidenceAction: {
        mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
        playgroundUrl: PAGE1_URL,
      },
    }),
    /continuation_intake does not replay exactly/
  );

  await writeFile(c1.continuationPath, validRaw, 'utf8');
  const validChild = await createContinuation({
    investigationPath: c1.investigationPath,
    predecessorContinuationId: c1.artifact.continuation.id,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  assert.equal(validChild.artifact.continuation.ordinal, 2);
});

test('descendant replay rejects semantically invalid ancestor even when descendant records the corrupted ancestor hash', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'semantic-ancestor-replay');
  const c1 = await finalizePlaygroundChild({
    investigationPath,
    playgroundUrl: PAGE1_URL,
    nowBase: '2026-09-13T10:00:00.000Z',
  });
  const c2 = await finalizePlaygroundChild({
    investigationPath,
    predecessorContinuationId: c1.artifact.continuation.id,
    playgroundUrl: PAGE1_URL,
    nowBase: '2026-09-13T10:01:00.000Z',
  });

  const corruptedC1 = JSON.parse(await readFile(c1.filePath, 'utf8'));
  corruptedC1.context.requestedEvidenceAction.playgroundUrl = PAGE2_URL;
  await writeJson(c1.filePath, corruptedC1);
  const corruptedC1Hash = await fileSha256(c1.filePath);

  const descendant = JSON.parse(await readFile(c2.filePath, 'utf8'));
  descendant.lineage.predecessorContinuation.finalizedArtifactSha256 =
    corruptedC1Hash;
  await writeJson(c2.filePath, descendant);

  await assert.rejects(
    replayContinuation({
      investigationPath,
      continuationPath: c2.filePath,
    }),
    /continuation_intake does not replay exactly/
  );
});

test('valid finalized v3 root is admitted as continuation lineage authority', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'root-semantic-valid');
  const created = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  assert.equal(created.artifact.continuation.ordinal, 1);
});

test('tampered finalized v3 downstream guidance is rejected before C1 and consumes no root successor slot', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'root-downstream-tamper');
  const validRaw = await readFile(investigationPath, 'utf8');
  const corrupted = JSON.parse(validRaw);
  const nextBestAction = corrupted.timeline.find(
    (step) => step.id === 'next_best_action'
  );
  nextBestAction.result.actions = [
    ...nextBestAction.result.actions,
    'Tampered downstream action',
  ];
  await writeJson(investigationPath, corrupted);

  await assert.rejects(
    createContinuation({
      investigationPath,
      targetScopes: [SCOPE_REPORTED_REQUEST],
      evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
      requestedEvidenceAction: {
        mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
        playgroundUrl: PAGE1_URL,
      },
    }),
    /persisted next_best_action.*(?:does not match|actions do not match)|Root Cause Explorer effects do not match|result does not match persisted relevance/i
  );

  await writeFile(investigationPath, validRaw, 'utf8');
  const validChild = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_REPORTED_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: PAGE1_URL,
    },
  });
  assert.equal(validChild.artifact.continuation.ordinal, 1);
});

test('tampered finalized v3 Root Cause Explorer semantics are rejected before C1 creation', async (t) => {
  const { investigationPath } = await makeShoppingRoot(t, 'root-rce-tamper');
  const corrupted = JSON.parse(await readFile(investigationPath, 'utf8'));
  const rce = corrupted.timeline.find((step) => step.id === 'root_cause_explorer');
  rce.provenance.replayPolicy = 'tampered_replay_policy';
  await writeJson(investigationPath, corrupted);

  await assert.rejects(
    createContinuation({
      investigationPath,
      targetScopes: [SCOPE_REPORTED_REQUEST],
      evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
      requestedEvidenceAction: {
        mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
        playgroundUrl: PAGE1_URL,
      },
    }),
    /root_cause_explorer\.provenance\.replayPolicy|Root Cause Explorer/i
  );
});

test('descendant replay rejects a byte-matching but semantically invalid finalized v3 root', async (t) => {
  const c1 = await finalizeFixtureContinuation(t, 'root-semantic-descendant-replay');

  const corruptedRoot = JSON.parse(
    await readFile(c1.investigationPath, 'utf8')
  );
  const nextBestAction = corruptedRoot.timeline.find(
    (step) => step.id === 'next_best_action'
  );
  nextBestAction.result.actions = [
    ...nextBestAction.result.actions,
    'Corrupted historical guidance',
  ];
  await writeJson(c1.investigationPath, corruptedRoot);
  const corruptedRootHash = await fileSha256(c1.investigationPath);

  const descendant = JSON.parse(await readFile(c1.continuationPath, 'utf8'));
  descendant.lineage.rootInvestigation.finalizedArtifactSha256 =
    corruptedRootHash;
  await writeJson(c1.continuationPath, descendant);

  await assert.rejects(
    replayContinuation({
      investigationPath: c1.investigationPath,
      continuationPath: c1.continuationPath,
    }),
    /persisted next_best_action.*(?:does not match|actions do not match)|Root Cause Explorer effects do not match|result does not match persisted relevance/i
  );
});
