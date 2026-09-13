import assert from 'node:assert/strict';
import {
  access,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createRequestAdmission,
  loadRequestAdmission,
  prepareCseExactUrlForAdmission,
  replayRequestAdmission,
  requestAdmissionPath,
  requestRefForAdmission,
  REQUEST_ADMISSION_SOURCE_SYSTEM_ARCHIVE,
  resolveRequestAdmission,
  TRUSTED_ARCHIVE_ADAPTER_REGISTRY,
  validateTrustedArchiveAdapterAssertion,
} from '../scripts/request-admission.mjs';
import {
  createContinuation,
  loadFinalizedV3Investigation,
  sha256Text,
} from '../scripts/continuation.mjs';
import {
  acquireContinuationEvidence,
  ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
  ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
  EVIDENCE_SUBJECT_SINGLE_OBSERVATION,
  persistContinuationRelevance,
  replayContinuation,
  resumeContinuation,
  CONTINUATION_RELEVANCE_KIND,
  CONTINUATION_RELEVANCE_SCHEMA_VERSION,
} from '../scripts/continuation-lifecycle.mjs';
import {
  CLASSIFICATION_RELEVANT_BASELINE,
  DECISION_SOURCE_CSE_CONFIRMED,
  JUDGMENT_STATE_CLASSIFIED,
  SCOPE_CUSTOMER_REQUEST,
  SCOPE_REPORTED_REQUEST,
} from '../scripts/playground-evidence-relevance.mjs';
import {
  buildDownstreamGuidanceExpectation,
} from '../scripts/verdict-downstream-consumption.mjs';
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
const REPORTED_ROLE = Object.freeze({
  role: SCOPE_REPORTED_REQUEST,
  decisionSource: 'cse_confirmed',
  rationale: 'This exact request is the reported request being investigated.',
  decidedAt: '2026-09-13T18:45:02.000Z',
});
const API_4081 =
  'https://serpapi.com/search.json?engine=google_flights&departure_id=CDG&arrival_id=AUS&gl=us&hl=en&currency=USD&outbound_date=2026-07-29&return_date=2026-08-04&exclude_airlines=U2';

async function tempRoot(t, name) {
  const dir = await mkdtemp(path.join(tmpdir(), `supportloop-s15-${name}-`));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const investigationPath = path.join(dir, 'investigation.json');
  const root = appendDownstreamGuidance(
    appendCompletedRelevance(makeMatchedCheckpoint({ sameCache: true }))
  );
  const expectation = buildDownstreamGuidanceExpectation(root, {
    operationalRootCauseExplorer: true,
  });
  const nba = root.timeline.find((step) => step.id === 'next_best_action');
  const comm = root.timeline.find(
    (step) => step.id === 'customer_communication_strategy'
  );
  Object.assign(nba, expectation.nextBestAction, {
    sequence: nba.sequence,
    completedAt: nba.completedAt,
  });
  Object.assign(comm, expectation.customerCommunication, {
    sequence: comm.sequence,
    completedAt: comm.completedAt,
  });
  await writeFile(investigationPath, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  return { dir, investigationPath, root };
}

async function finalizedAdmission(t, name, { url = API_4081, roles = [CUSTOMER_ROLE] } = {}) {
  const state = await tempRoot(t, name);
  const created = await createRequestAdmission({
    investigationPath: state.investigationPath,
    exactUrl: url,
    sourceProvenance: CSE_SOURCE,
    roleBindings: roles,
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
  return { ...state, filePath: created.filePath, rootState, admissionState, requestRef };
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
  const finalized = JSON.parse(await readFile(continuation.filePath, 'utf8'));
  assert.equal(finalized.continuation.terminalState, 'failed_acquisition');
  return { ...state, continuationPath: continuation.filePath, continuation: finalized };
}

async function tamperAdmissionSubjectId(admissionPath) {
  const validBytes = await readFile(admissionPath, 'utf8');
  const tampered = JSON.parse(validBytes);
  tampered.timeline[1].result.requestSubjectId = `request_${'f'.repeat(64)}`;
  await writeFile(admissionPath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');
  return validBytes;
}

test('secret-bearing CSE URL is sanitized before request_admission_intake persistence', async (t) => {
  const { investigationPath } = await tempRoot(t, 'secret-free');
  const secret = 'DO_NOT_PERSIST_123';
  const created = await createRequestAdmission({
    investigationPath,
    exactUrl: `${API_4081}&api_key=${secret}&SERPAPI-KEY=second-secret`,
    sourceProvenance: CSE_SOURCE,
    roleBindings: [CUSTOMER_ROLE],
  });
  const raw = await readFile(created.filePath, 'utf8');
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes('second-secret'), false);
  assert.equal(raw.includes('api_key='), false);
  assert.equal(raw.includes('SERPAPI-KEY='), false);
  const artifact = JSON.parse(raw);
  assert.equal(artifact.timeline.length, 1);
  assert.equal(artifact.context.representation.querySegments.includes('exclude_airlines=U2'), true);
  assert.deepEqual(artifact.context.credentialSanitization.excludedCarriers, [
    { carrier: 'query_parameter', normalizedName: 'apikey', occurrences: 1 },
    { carrier: 'query_parameter', normalizedName: 'serpapikey', occurrences: 1 },
  ]);
});

test('unsafe or reconstructed CSE input fails before a request-admission artifact exists', async (t) => {
  const { investigationPath, root } = await tempRoot(t, 'pre-persist-fail');
  await assert.rejects(
    createRequestAdmission({
      investigationPath,
      exactUrl: 'https://serpapi.com/search.json?q=%ZZ&api_key=secret',
      sourceProvenance: CSE_SOURCE,
    }),
    /malformed percent escape/
  );
  const requestDir = path.join(
    path.dirname(investigationPath),
    `${root.investigation.id}.requests`
  );
  await assert.rejects(access(requestDir));

  await assert.rejects(
    createRequestAdmission({
      investigationPath,
      exactUrl: API_4081,
      sourceProvenance: { ...CSE_SOURCE, representationBasis: 'reconstructed' },
    }),
    /verbatim_exact/
  );
  await assert.rejects(access(requestDir));
});

test('serpapi_search_request_v1 has a byte-deterministic golden identity', () => {
  const prepared = prepareCseExactUrlForAdmission(
    'HTTPS://SERPAPI.COM:443/search.json?b=2&a=hello+world&a=x%2By&api_key=secret&empty=&flag&=blank'
  );
  assert.equal(
    prepared.canonicalRequest.canonicalQuery,
    '=blank&a=hello%20world&a=x%2By&b=2&empty=&flag'
  );
  assert.equal(
    prepared.canonicalRequestSha256,
    'c13e3fd2a0a27298ea470612ec5923543b6be577c255f492069b073046628281'
  );
  assert.equal(
    prepared.requestSubjectId,
    'request_efce305338003db44c15084a94aef859c939b4453737359e478dd16b789c662f'
  );
});

test('canonicalization preserves conservative identity boundaries', () => {
  const base = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?b=2&a=hello+world&a=x%2By'
  );
  const reordered = prepareCseExactUrlForAdmission(
    'https://SERPAPI.com:443/search.json?a=hello%20world&a=x%2By&b=2'
  );
  assert.equal(base.requestSubjectId, reordered.requestSubjectId);

  const differentDuplicateOrder = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?a=x%2By&a=hello%20world&b=2'
  );
  assert.notEqual(base.requestSubjectId, differentDuplicateOrder.requestSubjectId);

  const plusLiteral = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?a=hello+world'
  );
  const percentSpace = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?a=hello%20world'
  );
  const encodedPlus = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?a=hello%2Bworld'
  );
  assert.equal(plusLiteral.requestSubjectId, percentSpace.requestSubjectId);
  assert.notEqual(plusLiteral.requestSubjectId, encodedPlus.requestSubjectId);

  const unicodeLiteral = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?q=café'
  );
  const unicodePercent = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?q=caf%C3%A9'
  );
  const decomposed = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?q=cafe%CC%81'
  );
  assert.equal(unicodeLiteral.requestSubjectId, unicodePercent.requestSubjectId);
  assert.notEqual(unicodeLiteral.requestSubjectId, decomposed.requestSubjectId);
});

test('api key is credential-neutral while no_cache and omitted engine remain identity-bearing', () => {
  const firstKey = prepareCseExactUrlForAdmission(`${API_4081}&api_key=one`);
  const secondKey = prepareCseExactUrlForAdmission(`${API_4081}&api_key=two`);
  assert.equal(firstKey.requestSubjectId, secondKey.requestSubjectId);

  const noCache = prepareCseExactUrlForAdmission(`${API_4081}&no_cache=true`);
  assert.notEqual(firstKey.requestSubjectId, noCache.requestSubjectId);

  const omitted = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?q=pizza'
  );
  const explicit = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?engine=google&q=pizza'
  );
  assert.notEqual(omitted.requestSubjectId, explicit.requestSubjectId);

  const absentQuery = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json'
  );
  const emptyQuery = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?'
  );
  const oneEmptyPair = prepareCseExactUrlForAdmission(
    'https://serpapi.com/search.json?&api_key=secret'
  );
  assert.notEqual(absentQuery.requestSubjectId, emptyQuery.requestSubjectId);
  assert.notEqual(emptyQuery.requestSubjectId, oneEmptyPair.requestSubjectId);
});

test('unsupported fragments, path spellings, invalid UTF-8, and non-default ports fail closed', () => {
  assert.throws(
    () => prepareCseExactUrlForAdmission('https://serpapi.com/search.json?q=x#frag'),
    /fragments/
  );
  assert.throws(
    () => prepareCseExactUrlForAdmission('https://serpapi.com/%73earch.json?q=x'),
    /literal \/search\.json/
  );
  assert.throws(
    () => prepareCseExactUrlForAdmission('https://serpapi.com/search.json?q=%C3%28'),
    /valid UTF-8/
  );
  assert.throws(
    () => prepareCseExactUrlForAdmission('https://serpapi.com:8443/search.json?q=x'),
    /port/
  );
});

test('finalized admission replays semantically and root tampering invalidates it', async (t) => {
  const state = await finalizedAdmission(t, 'replay');
  await replayRequestAdmission({
    investigationPath: state.investigationPath,
    admissionPath: state.filePath,
  });

  const root = JSON.parse(await readFile(state.investigationPath, 'utf8'));
  root.timeline.find((step) => step.id === 'next_best_action').result.actions = [
    { kind: 'tampered' },
  ];
  await writeFile(state.investigationPath, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  await assert.rejects(
    replayRequestAdmission({
      investigationPath: state.investigationPath,
      admissionPath: state.filePath,
    })
  );
});

test('#4081 external API request becomes its own Mode B request owner and never the Playground request', async (t) => {
  const state = await finalizedAdmission(t, '4081');
  assert.equal(state.requestRef.artifactKind, 'request_admission');
  assert.equal(state.admissionState.artifact.timeline[1].result.roleBindings[0].role, SCOPE_CUSTOMER_REQUEST);

  const bodyPath = path.join(state.dir, 'api-response.json');
  await writeFile(bodyPath, JSON.stringify({ flights: [{ airline: 'U2' }] }), 'utf8');
  const continuation = await createContinuation({
    investigationPath: state.investigationPath,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: bodyPath,
      mediaType: 'application/json',
      requestRef: state.requestRef,
    },
  });
  await acquireContinuationEvidence({
    investigationPath: state.investigationPath,
    continuationPath: continuation.filePath,
  });
  const artifact = JSON.parse(await readFile(continuation.filePath, 'utf8'));
  const acquisition = artifact.timeline[1].result;
  assert.deepEqual(acquisition.requestRef, state.requestRef);
  assert.deepEqual(acquisition.roleScopes, [SCOPE_CUSTOMER_REQUEST]);
  assert.equal(acquisition.identityReuse.reusedExistingResponseIdentity, false);
  assert.equal(acquisition.subjectResponseRef.requestRef.artifactKind, 'request_admission');
  assert.deepEqual(
    acquisition.diagnosticEvidence.provenance.requestBinding.requestReference,
    state.requestRef
  );
});

test('semantically corrupted admission fails before continuation successor reservation', async (t) => {
  const state = await finalizedAdmission(t, 'pre-canonize-corrupt');
  const validBytes = await readFile(state.filePath, 'utf8');
  const tampered = JSON.parse(validBytes);
  tampered.timeline[1].provenance.sourceTrust = 'system_established';
  const tamperedBytes = `${JSON.stringify(tampered, null, 2)}\n`;
  await writeFile(state.filePath, tamperedBytes, 'utf8');
  const recanonizedRef = {
    ...state.requestRef,
    finalizedArtifactSha256: sha256Text(tamperedBytes),
  };

  await assert.rejects(
    createContinuation({
      investigationPath: state.investigationPath,
      targetScopes: [SCOPE_CUSTOMER_REQUEST],
      evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
      requestedEvidenceAction: {
        mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
        bodyFilePath: path.join(state.dir, 'later.json'),
        requestRef: recanonizedRef,
      },
    }),
    /resolution provenance|semantically valid|replay/i
  );

  await writeFile(state.filePath, validBytes, 'utf8');
  const valid = await createContinuation({
    investigationPath: state.investigationPath,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: path.join(state.dir, 'later.json'),
      requestRef: state.requestRef,
    },
  });
  assert.equal(valid.artifact.timeline.length, 1);
});

test('admission corruption after continuation creation fails acquisition before body read or continuation mutation', async (t) => {
  const state = await finalizedAdmission(t, 'pre-ingest-corrupt');
  const continuation = await createContinuation({
    investigationPath: state.investigationPath,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: path.join(state.dir, 'does-not-exist.json'),
      requestRef: state.requestRef,
    },
  });
  const before = await readFile(continuation.filePath, 'utf8');
  const tampered = JSON.parse(await readFile(state.filePath, 'utf8'));
  tampered.context.roleBindings[0].role = SCOPE_REPORTED_REQUEST;
  await writeFile(state.filePath, `${JSON.stringify(tampered, null, 2)}\n`, 'utf8');

  await assert.rejects(
    acquireContinuationEvidence({
      investigationPath: state.investigationPath,
      continuationPath: continuation.filePath,
    }),
    /request admission|immutable|ref|replay/i
  );
  assert.equal(await readFile(continuation.filePath, 'utf8'), before);
});



test('admission dependency is revalidated before relevance persistence and resume', async (t) => {
  const state = await finalizedAdmission(t, 'later-consumers');
  const bodyPath = path.join(state.dir, 'response.json');
  await writeFile(bodyPath, JSON.stringify({ result: 'external' }), 'utf8');
  const continuation = await createContinuation({
    investigationPath: state.investigationPath,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: bodyPath,
      mediaType: 'application/json',
      requestRef: state.requestRef,
    },
  });
  await acquireContinuationEvidence({
    investigationPath: state.investigationPath,
    continuationPath: continuation.filePath,
  });
  const afterAcquisition = await readFile(continuation.filePath, 'utf8');
  const artifact = JSON.parse(afterAcquisition);
  const submission = {
    schemaVersion: CONTINUATION_RELEVANCE_SCHEMA_VERSION,
    kind: CONTINUATION_RELEVANCE_KIND,
    continuationId: artifact.continuation.id,
    subjectRef: artifact.timeline[1].result.judgmentSubjectRef,
    judgments: [{
      scopes: [SCOPE_CUSTOMER_REQUEST],
      state: JUDGMENT_STATE_CLASSIFIED,
      classification: CLASSIFICATION_RELEVANT_BASELINE,
      observedBehaviour: null,
      rationale: 'The externally bound response is relevant baseline evidence.',
      decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
      decidedAt: '2026-09-13T18:55:00.000Z',
    }],
  };

  const tampered = JSON.parse(await readFile(state.filePath, 'utf8'));
  tampered.timeline[1].result.requestSubjectId = `request_${'f'.repeat(64)}`;
  await writeFile(state.filePath, `${JSON.stringify(tampered, null, 2)}
`, 'utf8');

  await assert.rejects(
    persistContinuationRelevance({
      investigationPath: state.investigationPath,
      continuationPath: continuation.filePath,
      submission,
    })
  );
  assert.equal(await readFile(continuation.filePath, 'utf8'), afterAcquisition);

  await assert.rejects(
    resumeContinuation({
      investigationPath: state.investigationPath,
      continuationPath: continuation.filePath,
    })
  );
  assert.equal(await readFile(continuation.filePath, 'utf8'), afterAcquisition);
});

test('request admission resolution is race-safe and exactly one concurrent resolver wins', async (t) => {
  const state = await tempRoot(t, 'resolution-race');
  const created = await createRequestAdmission({
    investigationPath: state.investigationPath,
    exactUrl: API_4081,
    sourceProvenance: CSE_SOURCE,
    roleBindings: [CUSTOMER_ROLE],
    now: new Date('2026-09-13T18:47:00.000Z'),
  });

  const attempts = await Promise.allSettled([
    resolveRequestAdmission({
      investigationPath: state.investigationPath,
      admissionPath: created.filePath,
      now: new Date('2026-09-13T18:47:01.000Z'),
    }),
    resolveRequestAdmission({
      investigationPath: state.investigationPath,
      admissionPath: created.filePath,
      now: new Date('2026-09-13T18:47:01.000Z'),
    }),
  ]);

  assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter((x) => x.status === 'rejected').length, 1);
  assert.match(
    attempts.find((x) => x.status === 'rejected').reason.message,
    /resolution has already been claimed/
  );

  const replayed = await replayRequestAdmission({
    investigationPath: state.investigationPath,
    admissionPath: created.filePath,
  });
  assert.equal(replayed.artifact.admission.terminalState, 'admitted');
  assert.equal(replayed.artifact.timeline.length, 2);
});

test('same admitted request identity never merges independent provenance or role bindings', async (t) => {
  const state = await tempRoot(t, 'multiple-attestations');
  const first = await createRequestAdmission({
    investigationPath: state.investigationPath,
    exactUrl: API_4081,
    sourceProvenance: CSE_SOURCE,
    roleBindings: [CUSTOMER_ROLE],
  });
  await resolveRequestAdmission({ investigationPath: state.investigationPath, admissionPath: first.filePath });
  const second = await createRequestAdmission({
    investigationPath: state.investigationPath,
    exactUrl: `${API_4081}&api_key=another`,
    sourceProvenance: { ...CSE_SOURCE, rationale: 'A second independent exact copy of the same request.' },
    roleBindings: [REPORTED_ROLE],
  });
  await resolveRequestAdmission({ investigationPath: state.investigationPath, admissionPath: second.filePath });
  const a = await loadRequestAdmission(first.filePath), b = await loadRequestAdmission(second.filePath);
  assert.equal(a.artifact.timeline[1].result.requestSubjectId, b.artifact.timeline[1].result.requestSubjectId);
  assert.equal(a.artifact.timeline[1].result.canonicalRequestSha256, b.artifact.timeline[1].result.canonicalRequestSha256);
  assert.notEqual(a.artifact.admission.id, b.artifact.admission.id);
  assert.deepEqual(a.artifact.timeline[1].result.roleBindings.map((x) => x.role), [SCOPE_CUSTOMER_REQUEST]);
  assert.deepEqual(b.artifact.timeline[1].result.roleBindings.map((x) => x.role), [SCOPE_REPORTED_REQUEST]);
});

test('#4078 Inspect locator is not a request and production archive provenance remains disabled', async (t) => {
  const { investigationPath } = await tempRoot(t, '4078');
  await assert.rejects(
    createRequestAdmission({
      investigationPath,
      exactUrl: 'https://serpapi.com/searches/6a685b09974bbba677d9e6b5/inspect',
      sourceProvenance: CSE_SOURCE,
    }),
    /path must be the literal \/search\.json/
  );
  assert.deepEqual(TRUSTED_ARCHIVE_ADAPTER_REGISTRY, []);

  const assertion = {
    contractVersion: 1,
    adapterId: 'search_inspect_test_contract',
    adapterVersion: '1',
    sourceLocator: 'searches/6a685b09974bbba677d9e6b5',
    exactRequestUrl: API_4081,
    retrievedAt: '2026-09-13T18:50:00.000Z',
    requestCapturedAt: '2026-07-28T07:40:00.000Z',
    sourceAssertionSha256: '1'.repeat(64),
    responseAssociation: {
      recordId: '6a685b09974bbba677d9e6b5',
      responseCapturedAt: '2026-07-28T07:40:01.000Z',
    },
  };
  assert.deepEqual(validateTrustedArchiveAdapterAssertion(assertion), assertion);
  await assert.rejects(
    createRequestAdmission({
      investigationPath,
      sourceKind: REQUEST_ADMISSION_SOURCE_SYSTEM_ARCHIVE,
      archiveAssertion: assertion,
    }),
    /disabled until a trusted registered adapter/
  );
});

test('failed Mode B continuation replay still validates its finalized request-admission dependency', async (t) => {
  const state = await finalizedFailedModeBContinuation(t, 'failed-dependency-replay');
  await replayContinuation({
    investigationPath: state.investigationPath,
    continuationPath: state.continuationPath,
  });

  await tamperAdmissionSubjectId(state.filePath);
  await assert.rejects(
    replayRequestAdmission({
      investigationPath: state.investigationPath,
      admissionPath: state.filePath,
    })
  );
  await assert.rejects(
    replayContinuation({
      investigationPath: state.investigationPath,
      continuationPath: state.continuationPath,
    }),
    /request admission|request subject|replay|semantic/i
  );
});

test('tampered admission blocks successor creation from a failed Mode B predecessor without consuming its slot', async (t) => {
  const state = await finalizedFailedModeBContinuation(t, 'failed-dependency-successor');
  const validAdmissionBytes = await tamperAdmissionSubjectId(state.filePath);

  const successorSpec = {
    investigationPath: state.investigationPath,
    predecessorContinuationId: state.continuation.continuation.id,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP,
      playgroundUrl: 'https://serpapi.com/playground?engine=google&q=pizza',
    },
  };

  await assert.rejects(
    createContinuation(successorSpec),
    /request admission|request subject|replay|semantic/i
  );

  await writeFile(state.filePath, validAdmissionBytes, 'utf8');
  const successor = await createContinuation(successorSpec);
  assert.equal(successor.artifact.continuation.ordinal, 2);
  assert.equal(
    successor.artifact.lineage.predecessorContinuation.continuationId,
    state.continuation.continuation.id
  );
});

test('restoring the original admission restores failed-continuation replay validity', async (t) => {
  const state = await finalizedFailedModeBContinuation(t, 'failed-dependency-restore');
  const validAdmissionBytes = await tamperAdmissionSubjectId(state.filePath);

  await assert.rejects(
    replayContinuation({
      investigationPath: state.investigationPath,
      continuationPath: state.continuationPath,
    })
  );

  await writeFile(state.filePath, validAdmissionBytes, 'utf8');
  const replayed = await replayContinuation({
    investigationPath: state.investigationPath,
    continuationPath: state.continuationPath,
  });
  assert.equal(replayed.terminalState, 'failed_acquisition');
  assert.equal(replayed.replayed, true);
});
