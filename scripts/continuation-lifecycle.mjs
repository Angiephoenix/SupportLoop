// scripts/continuation-lifecycle.mjs
// Slice 14 governed continuation orchestration.

import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  appendContinuationStep,
  assertLegalContinuationPhase,
  continuationPath as continuationArtifactPath,
  CONTINUATION_CUSTOMER_COMMUNICATION_STEP_ID,
  CONTINUATION_NEXT_BEST_ACTION_STEP_ID,
  CONTINUATION_PHASE_AWAITING_ACQUISITION,
  CONTINUATION_PHASE_AWAITING_COMMUNICATION,
  CONTINUATION_PHASE_AWAITING_RCE,
  CONTINUATION_PHASE_AWAITING_RELEVANCE,
  CONTINUATION_PHASE_FAILED_FINALIZING,
  CONTINUATION_PHASE_FINALIZED,
  CONTINUATION_PHASE_RCE_COMPLETE,
  CONTINUATION_RCE_STEP_ID,
  CONTINUATION_RELEVANCE_STEP_ID,
  EVIDENCE_ACQUISITION_STEP_ID,
  failedAcquisitionSkipStep,
  loadContinuation,
  loadFinalizedV3Investigation,
  saveContinuation,
  validateContinuationAuthoringSpecShape,
  validateOriginatingRceProvenance,
  verifyContinuationLineage,
} from './continuation.mjs';
import {
  loadRepositoryDiagnosticKnowledgeRegistry,
  REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID,
  resolveRepositoryDiagnosticKnowledgeVersion,
} from './diagnostic-knowledge-registry.mjs';
import {
  CLASSIFICATION_DIRECT_REPRODUCTION,
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
  CLASSIFICATION_RELEVANT_BASELINE,
  DECISION_SOURCE_CSE_CONFIRMED,
  JUDGMENT_STATE_CLASSIFIED,
  JUDGMENT_STATE_DEFERRED,
  SCOPE_CUSTOMER_REQUEST,
  SCOPE_REPORTED_REQUEST,
} from './playground-evidence-relevance.mjs';
import {
  compareParams,
  compareResultShapes,
  CACHE_MAX_AGE_DAYS,
  cacheKey,
  parsePlaygroundUrl,
  runSearchFromLink,
  SOURCE_CACHE,
  SOURCE_FIXTURE,
  SOURCE_LIVE,
  STATE_RERAN,
} from './rerun.mjs';
import {
  CAPTURE_TIME_CSE_CONFIRMED,
  CAPTURE_TIME_UNKNOWN,
  canonicalSanitizedJsonSha256ForEvidence,
  compareCanonicalSanitizedJsonEquivalence,
  CONTENT_KIND_JSON,
  RESPONSE_BODY_EQUIVALENCE_BASIS_VERSION,
  ingestContinuationRerunResponseBody,
  ingestExternalResponseBody,
  referenceRerunResponseBody,
  REQUEST_BINDING_CSE_CONFIRMED,
  RESPONSE_BODY_SOURCE_RERUN_TIMELINE,
  SOURCE_COMPLETENESS_COMPLETE,
  SOURCE_COMPLETENESS_UNKNOWN,
  assertValidResponseBodyEvidence,
} from './response-body-evidence.mjs';
import {
  assertValidRootCauseExplorerResult,
  exploreRootCause,
} from './root-cause-explorer.mjs';

export const ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP =
  'playground_follow_up';
export const ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY =
  'external_response_body';

export const EVIDENCE_SUBJECT_SINGLE_OBSERVATION = 'single_observation';
export const EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION =
  'cross_observation_relation';
export const CROSS_OBSERVATION_RELATION_KIND =
  'prior_response_new_response_relation';

export const CONTINUATION_RELEVANCE_SCHEMA_VERSION = 1;
export const CONTINUATION_RELEVANCE_KIND =
  'continuation_evidence_relevance_judgment';
export const CONTINUATION_EXTERNAL_RESPONSE_IDENTITY_BASIS =
  'bound_replayable_sanitized_content_v1';
export const CONTINUATION_EXTERNAL_NON_JSON_DIGEST_BASIS =
  'sanitized_persisted_body_v1';

const ALLOWED_SCOPES = new Set([
  SCOPE_REPORTED_REQUEST,
  SCOPE_CUSTOMER_REQUEST,
]);
const ALLOWED_CLASSIFICATIONS = new Set([
  CLASSIFICATION_DIRECT_REPRODUCTION,
  CLASSIFICATION_RELEVANT_BASELINE,
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
]);

function isoNow(now = new Date()) {
  return now instanceof Date ? now.toISOString() : new Date(now).toISOString();
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireCanonicalUtcTimestamp(value, label) {
  requireString(value, label);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`${label} must be a canonical UTC timestamp`);
  }
  return value;
}

function responseIdentityKey(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function freshnessClassification(servedFrom) {
  if (servedFrom === SOURCE_LIVE) return 'live';
  if (servedFrom === SOURCE_CACHE) return 'fresh_cache';
  if (servedFrom === `${SOURCE_CACHE} (stale)`) return 'stale_cache';
  if (servedFrom === SOURCE_FIXTURE) return 'fixture';
  return 'unknown';
}

function evidenceProvenanceSummary(evidence, outcome = null) {
  assertValidResponseBodyEvidence(evidence);
  const servedFrom = evidence.provenance.origin?.servedFrom ?? null;
  const ageDays =
    typeof outcome?.ageDays === 'number' && Number.isFinite(outcome.ageDays)
      ? outcome.ageDays
      : null;
  const stale =
    servedFrom === `${SOURCE_CACHE} (stale)` ||
    (servedFrom !== SOURCE_FIXTURE && ageDays !== null && ageDays > CACHE_MAX_AGE_DAYS);
  const fixture = servedFrom === SOURCE_FIXTURE;
  const observationTime =
    outcome?.retrievedAt ??
    evidence.provenance.capturedAt ??
    evidence.provenance.receivedAt ??
    null;
  return {
    servedFrom,
    retrievedAt: outcome?.retrievedAt ?? null,
    ageDays,
    stale,
    fixture,
    freshnessClassification: freshnessClassification(servedFrom),
    observationTime,
    requestBinding: clone(evidence.provenance.requestBinding),
    sourceCompleteness: clone(
      evidence.representation.truncation.sourceCompleteness
    ),
    capture: {
      receivedAt: evidence.provenance.receivedAt,
      providedAt: evidence.provenance.providedAt,
      capturedAt: evidence.provenance.capturedAt,
      captureTimeBasis: evidence.provenance.captureTimeBasis,
    },
  };
}

function noExistingResponseEquivalence(externalEvidence) {
  const suppliedCanonicalSha256 =
    canonicalSanitizedJsonSha256ForEvidence(externalEvidence);
  return {
    basisVersion: RESPONSE_BODY_EQUIVALENCE_BASIS_VERSION,
    contentKind: externalEvidence.representation.contentKind,
    equivalent: false,
    existingCanonicalSha256: null,
    suppliedCanonicalSha256,
  };
}

function rootRerunStep(rootState, stepId) {
  const matches = rootState.artifact.timeline.filter((step) => step.id === stepId);
  if (matches.length !== 1) {
    throw new Error(`requestRef must resolve to exactly one root ${stepId} step`);
  }
  return matches[0];
}

function rootRoleScopesForCacheKey(rootState, requestCacheKey) {
  const scopes = [];
  for (const [stepId, scope] of [
    ['reported_search_rerun', SCOPE_REPORTED_REQUEST],
    ['customer_search_rerun', SCOPE_CUSTOMER_REQUEST],
  ]) {
    const step = rootRerunStep(rootState, stepId);
    if (
      isPlainObject(step.result) &&
      step.result.state === STATE_RERAN &&
      step.result.cacheKey === requestCacheKey
    ) {
      scopes.push(scope);
    }
  }
  return scopes;
}

function buildDistinctExternalSubjectResponseRef(
  externalEvidence,
  requestRef,
  equivalence
) {
  assertValidResponseBodyEvidence(externalEvidence);
  const normalizedRequestRef = normalizeTypedRequestRef(requestRef);
  const jsonCanonicalDigest =
    externalEvidence.representation.contentKind === CONTENT_KIND_JSON
      ? equivalence.suppliedCanonicalSha256
      : null;
  const digestBasis = jsonCanonicalDigest
    ? RESPONSE_BODY_EQUIVALENCE_BASIS_VERSION
    : CONTINUATION_EXTERNAL_NON_JSON_DIGEST_BASIS;
  const sha256 =
    jsonCanonicalDigest ?? externalEvidence.representation.persisted.sha256;
  requireString(sha256, 'distinct external response replayable digest');
  return {
    source: 'continuation_external_subject',
    identityBasis: CONTINUATION_EXTERNAL_RESPONSE_IDENTITY_BASIS,
    requestRef: normalizedRequestRef,
    contentKind: externalEvidence.representation.contentKind,
    contentDigest: {
      basisVersion: digestBasis,
      sha256,
    },
  };
}

async function ancestorContinuationState(rootState, currentArtifact, continuationId) {
  let predecessor = currentArtifact.lineage.predecessorContinuation;
  while (predecessor !== null) {
    const { continuationPath } = await import('./continuation.mjs');
    const state = await loadContinuation(
      continuationPath(rootState, predecessor.continuationId)
    );
    if (state.artifact.continuation.id === continuationId) return state;
    predecessor = state.artifact.lineage.predecessorContinuation;
  }
  throw new Error('continuation requestRef does not identify an ancestor');
}

async function validateRequestAdmissionDependency(rootState, artifact) {
  const action = artifact?.context?.requestedEvidenceAction;
  if (
    action?.mode !== ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY ||
    action?.requestRef?.artifactKind !== 'request_admission'
  ) {
    return null;
  }
  const { validateRequestAdmissionReference } = await import(
    './request-admission.mjs'
  );
  return validateRequestAdmissionReference({
    rootState,
    requestRef: action.requestRef,
  });
}

async function verifyCurrentContinuationLineage(rootState, currentArtifact) {
  if (!isPlainObject(currentArtifact?.continuation)) return;
  const persisted = await loadContinuation(
    continuationArtifactPath(rootState, currentArtifact.continuation.id)
  );
  if (!isDeepStrictEqual(persisted.artifact.lineage, currentArtifact.lineage)) {
    throw new Error('current continuation lineage does not match its persisted artifact');
  }
  await verifyContinuationLineage(rootState, persisted);
}

export function normalizeTypedRequestRef(value, label = 'requestRef') {
  if (!isPlainObject(value)) throw new Error(`${label} must be a plain object`);
  const artifactKind = requireString(value.artifactKind, `${label}.artifactKind`);
  if (artifactKind === 'request_admission') {
    const expectedKeys = [
      'artifactId',
      'artifactKind',
      'canonicalRequestSha256',
      'finalizedArtifactSha256',
      'requestSubjectId',
      'stepId',
    ].sort();
    if (!isDeepStrictEqual(Object.keys(value).sort(), expectedKeys)) {
      throw new Error(`${label} request_admission reference contains unsupported fields`);
    }
    if (value.stepId !== 'request_admission_resolution') {
      throw new Error(`${label}.stepId must identify request_admission_resolution`);
    }
    for (const [field, fieldValue] of [
      ['canonicalRequestSha256', value.canonicalRequestSha256],
      ['finalizedArtifactSha256', value.finalizedArtifactSha256],
    ]) {
      if (typeof fieldValue !== 'string' || !/^[a-f0-9]{64}$/.test(fieldValue)) {
        throw new Error(`${label}.${field} must be a lowercase SHA-256`);
      }
    }
    return {
      artifactKind,
      artifactId: requireString(value.artifactId, `${label}.artifactId`),
      stepId: value.stepId,
      requestSubjectId: (() => {
        const requestSubjectId = requireString(
          value.requestSubjectId,
          `${label}.requestSubjectId`
        );
        if (!/^request_[a-f0-9]{64}$/.test(requestSubjectId)) {
          throw new Error(`${label}.requestSubjectId is not canonical`);
        }
        return requestSubjectId;
      })(),
      canonicalRequestSha256: value.canonicalRequestSha256,
      finalizedArtifactSha256: value.finalizedArtifactSha256,
    };
  }
  if (artifactKind !== 'investigation' && artifactKind !== 'continuation') {
    throw new Error(
      `${label}.artifactKind must be investigation, continuation, or request_admission`
    );
  }
  return {
    artifactKind,
    artifactId: requireString(value.artifactId, `${label}.artifactId`),
    stepId: requireString(value.stepId, `${label}.stepId`),
    cacheKey: requireString(value.cacheKey, `${label}.cacheKey`),
  };
}

export async function resolveOwnedRequest(rootState, currentArtifact, rawRequestRef) {
  await verifyCurrentContinuationLineage(rootState, currentArtifact);
  const requestRef = normalizeTypedRequestRef(rawRequestRef);
  if (requestRef.artifactKind === 'request_admission') {
    const { resolveAdmittedRequestReference } = await import(
      './request-admission.mjs'
    );
    return resolveAdmittedRequestReference({ rootState, requestRef });
  }
  if (requestRef.artifactKind === 'investigation') {
    if (requestRef.artifactId !== rootState.artifact.investigation.id) {
      throw new Error('requestRef investigation identity does not match the root investigation');
    }
    if (!['reported_search_rerun', 'customer_search_rerun'].includes(requestRef.stepId)) {
      throw new Error('root requestRef must identify a persisted rerun step');
    }
    const step = rootRerunStep(rootState, requestRef.stepId);
    if (!isPlainObject(step.result) || step.result.state !== STATE_RERAN) {
      throw new Error('requestRef does not identify a successful root rerun');
    }
    if (step.result.cacheKey !== requestRef.cacheKey) {
      throw new Error('requestRef cache key does not match the root request');
    }
    let ownerStepId = step.id;
    if (isPlainObject(step.result.storedResponseReference)) {
      ownerStepId = step.result.storedResponseReference.stepId;
    }
    const ownerStep = rootRerunStep(rootState, ownerStepId);
    const responseEvidence = referenceRerunResponseBody(rootState.artifact.timeline, {
      responseOwnerStepId: ownerStepId,
      cacheKey: requestRef.cacheKey,
    });
    return {
      requestRef,
      params: clone(step.result.parsed?.params ?? {}),
      body: clone(ownerStep.result.result.result),
      responseEvidence,
      responseIdentity: clone(responseEvidence.responseEvidenceRef),
      evidenceProvenance: evidenceProvenanceSummary(
        responseEvidence,
        ownerStep.result
      ),
      roleScopes: rootRoleScopesForCacheKey(rootState, requestRef.cacheKey),
    };
  }

  const state = await ancestorContinuationState(
    rootState,
    currentArtifact,
    requestRef.artifactId
  );
  const phase = assertLegalContinuationPhase(state.artifact);
  if (phase.phase !== CONTINUATION_PHASE_FINALIZED) {
    throw new Error('continuation requestRef must identify a finalized ancestor');
  }
  if (requestRef.stepId !== EVIDENCE_ACQUISITION_STEP_ID) {
    throw new Error('continuation requestRef must identify evidence_acquisition');
  }
  const acquisition = state.artifact.timeline[1];
  if (
    acquisition.status !== 'completed' ||
    acquisition.result?.mode !== ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP ||
    acquisition.result?.state !== STATE_RERAN
  ) {
    throw new Error('continuation requestRef does not identify a successful follow-up rerun');
  }
  if (acquisition.result.requestRef.cacheKey !== requestRef.cacheKey) {
    throw new Error('requestRef cache key does not match the continuation request');
  }
  const evidence = acquisition.result.diagnosticEvidence;
  assertValidResponseBodyEvidence(evidence);
  return {
    requestRef,
    params: clone(acquisition.result.outcome.parsed?.params ?? {}),
    body: JSON.parse(evidence.representation.persistedBody),
    responseEvidence: clone(evidence),
    responseIdentity: clone(acquisition.result.subjectResponseRef),
    evidenceProvenance: evidenceProvenanceSummary(
      evidence,
      acquisition.result.outcome
    ),
    roleScopes: clone(acquisition.result.roleScopes ?? []),
  };
}

function validateContinuationContext(artifact) {
  const context = artifact.context;
  validateContinuationAuthoringSpecShape(context);
  if (!Array.isArray(context.targetScopes) || context.targetScopes.length === 0) {
    throw new Error('continuation targetScopes must be a non-empty array');
  }
  for (const scope of context.targetScopes) {
    if (!ALLOWED_SCOPES.has(scope)) throw new Error(`unsupported continuation scope: ${scope}`);
  }
  if (new Set(context.targetScopes).size !== context.targetScopes.length) {
    throw new Error('continuation targetScopes must not contain duplicates');
  }
  if (!isPlainObject(context.evidenceSubject)) {
    throw new Error('continuation evidenceSubject is required');
  }
  if (
    context.evidenceSubject.kind !== EVIDENCE_SUBJECT_SINGLE_OBSERVATION &&
    context.evidenceSubject.kind !== EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION
  ) {
    throw new Error('continuation evidenceSubject.kind is not recognized');
  }
  const action = context.requestedEvidenceAction;
  if (!isPlainObject(action)) throw new Error('continuation requestedEvidenceAction is required');
  if (
    action.mode !== ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP &&
    action.mode !== ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY
  ) {
    throw new Error('continuation acquisition mode is not recognized');
  }
  if (context.evidenceSubject.kind === EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION) {
    if (action.mode !== ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP) {
      throw new Error('cross-observation relation evidence requires a follow-up Playground request');
    }
    normalizeTypedRequestRef(action.derivedFromRequestRef, 'derivedFromRequestRef');
  }
  return context;
}

function buildRelationEvidence(prior, current) {
  const value = {
    schemaVersion: 1,
    kind: CROSS_OBSERVATION_RELATION_KIND,
    priorRequestRef: clone(prior.requestRef),
    newRequestRef: clone(current.requestRef),
    priorResponseRef: clone(prior.responseIdentity),
    newResponseRef: clone(current.responseIdentity),
    priorEvidenceProvenance: clone(prior.evidenceProvenance),
    newEvidenceProvenance: clone(current.evidenceProvenance),
    requestComparison: compareParams(prior.params, current.params),
    responseShapeComparison: compareResultShapes(prior.body, current.body),
    scopeEligibility: clone(prior.roleScopes ?? []),
    semanticConclusion: null,
  };
  return {
    ...value,
    relationId: responseIdentityKey(value),
  };
}

async function persistAcquisitionFailure(continuationState, reason, now) {
  appendContinuationStep(continuationState.artifact, {
    id: EVIDENCE_ACQUISITION_STEP_ID,
    status: 'failed',
    reason,
    inputs: {
      mode: continuationState.artifact.context.requestedEvidenceAction.mode,
    },
    provenance: {
      component: 'scripts/continuation-lifecycle.mjs',
    },
    result: null,
    completedAt: isoNow(now),
  });
  await saveContinuation(continuationState.filePath, continuationState.artifact, { now });
}

export async function acquireContinuationEvidence({
  investigationPath,
  continuationPath,
  apiKey = process.env.SERPAPI_KEY,
  now = new Date(),
}) {
  const rootState = await loadFinalizedV3Investigation(investigationPath);
  const continuationState = await loadContinuation(continuationPath);
  await verifyContinuationLineage(rootState, continuationState);
  await validateFinalizedAncestorSemantics(rootState, continuationState);
  const context = validateImmutableContinuationIntake(continuationState.artifact);
  const phase = assertLegalContinuationPhase(continuationState.artifact);
  if (phase.phase !== CONTINUATION_PHASE_AWAITING_ACQUISITION) {
    throw new Error(`evidence acquisition requires ${CONTINUATION_PHASE_AWAITING_ACQUISITION}; current phase is ${phase.phase}`);
  }
  const action = context.requestedEvidenceAction;
  const completedAt = isoNow(now);

  // Admission semantics are a pre-mutation trust gate. A corrupted admitted
  // request must fail before body ingestion or failed-acquisition persistence.
  await validateRequestAdmissionDependency(rootState, continuationState.artifact);

  try {
    if (action.mode === ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP) {
      const outcome = await runSearchFromLink(action.playgroundUrl, {
        apiKey,
        now,
        reranLabel: 'Re-ran the CSE-selected follow-up search',
      });
      if (outcome.state !== STATE_RERAN) {
        await persistAcquisitionFailure(
          continuationState,
          outcome.reason ?? 'follow-up Playground request failed',
          now
        );
        return continuationState;
      }

      const requestRef = {
        artifactKind: 'continuation',
        artifactId: continuationState.artifact.continuation.id,
        stepId: EVIDENCE_ACQUISITION_STEP_ID,
        cacheKey: outcome.cacheKey,
      };
      const body = outcome.result.result;
      const diagnosticEvidence = ingestContinuationRerunResponseBody({
        body,
        continuationId: continuationState.artifact.continuation.id,
        cacheKey: outcome.cacheKey,
        receivedAt: completedAt,
        servedFrom: outcome.servedFrom ?? null,
      });
      const current = {
        requestRef,
        params: clone(outcome.parsed.params),
        body: clone(body),
        responseEvidence: diagnosticEvidence,
        responseIdentity: clone(diagnosticEvidence.responseEvidenceRef),
        evidenceProvenance: evidenceProvenanceSummary(
          diagnosticEvidence,
          outcome
        ),
      };

      let relationEvidence = null;
      let judgmentSubjectRef = {
        kind: 'response_observation',
        responseRef: clone(current.responseIdentity),
      };
      if (context.evidenceSubject.kind === EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION) {
        const prior = await resolveOwnedRequest(
          rootState,
          continuationState.artifact,
          action.derivedFromRequestRef
        );
        relationEvidence = buildRelationEvidence(prior, current);
        judgmentSubjectRef = {
          kind: CROSS_OBSERVATION_RELATION_KIND,
          relationId: relationEvidence.relationId,
        };
      }

      appendContinuationStep(continuationState.artifact, {
        id: EVIDENCE_ACQUISITION_STEP_ID,
        status: 'completed',
        reason: 'The one CSE-selected follow-up Playground request produced a bounded continuation observation',
        inputs: {
          mode: action.mode,
          targetScopes: clone(context.targetScopes),
          derivedFromRequestRef: action.derivedFromRequestRef ?? null,
        },
        provenance: {
          component: 'scripts/rerun.mjs',
          servedFrom: outcome.servedFrom ?? null,
          freshness: {
            retrievedAt: outcome.retrievedAt ?? null,
            ageDays: outcome.ageDays ?? null,
          },
        },
        result: {
          mode: action.mode,
          state: outcome.state,
          requestRef,
          outcome,
          subjectResponseRef: clone(current.responseIdentity),
          diagnosticEvidence,
          evidenceProvenance: clone(current.evidenceProvenance),
          roleScopes: rootRoleScopesForCacheKey(rootState, outcome.cacheKey),
          relationEvidence,
          judgmentSubjectRef,
        },
        completedAt,
      });
      await saveContinuation(continuationState.filePath, continuationState.artifact, { now });
      return continuationState;
    }

    const owned = await resolveOwnedRequest(rootState, continuationState.artifact, action.requestRef);
    const body = await readFile(action.bodyFilePath);
    const externalEvidence = ingestExternalResponseBody({
      body,
      mediaType: action.mediaType ?? 'application/json',
      receivedAt: completedAt,
      providedAt: action.providedAt ?? null,
      capturedAt: action.capturedAt ?? null,
      captureTimeBasis:
        action.capturedAt === null || action.capturedAt === undefined
          ? CAPTURE_TIME_UNKNOWN
          : CAPTURE_TIME_CSE_CONFIRMED,
      requestBinding: {
        status: REQUEST_BINDING_CSE_CONFIRMED,
        requestReference: normalizeTypedRequestRef(action.requestRef),
      },
      sourceCompleteness: action.sourceCompleteness ?? {
        status: SOURCE_COMPLETENESS_UNKNOWN,
        basis: CAPTURE_TIME_UNKNOWN,
      },
    });
    const equivalence = owned.responseIdentity === null
      ? noExistingResponseEquivalence(externalEvidence)
      : compareCanonicalSanitizedJsonEquivalence({
          existingValue: owned.body,
          externalEvidence,
        });
    const subjectResponseRef = equivalence.equivalent
      ? clone(owned.responseIdentity)
      : buildDistinctExternalSubjectResponseRef(
          externalEvidence,
          action.requestRef,
          equivalence
        );

    appendContinuationStep(continuationState.artifact, {
      id: EVIDENCE_ACQUISITION_STEP_ID,
      status: 'completed',
      reason: equivalence.equivalent
        ? 'External evidence was strongly bound and canonically equivalent to an existing response identity'
        : 'External evidence was strongly bound but did not satisfy exact canonical identity reuse',
      inputs: {
        mode: action.mode,
        requestRef: clone(action.requestRef),
        targetScopes: clone(context.targetScopes),
      },
      provenance: {
        component: 'scripts/response-body-evidence.mjs',
        bindingStrength: REQUEST_BINDING_CSE_CONFIRMED,
      },
      result: {
        mode: action.mode,
        state: 'ingested',
        requestRef: clone(action.requestRef),
        subjectResponseRef,
        diagnosticEvidence: externalEvidence,
        evidenceProvenance: evidenceProvenanceSummary(externalEvidence),
        roleScopes: clone(owned.roleScopes ?? []),
        identityReuse: {
          reusedExistingResponseIdentity: equivalence.equivalent,
          equivalenceBasis: equivalence,
        },
        relationEvidence: null,
        judgmentSubjectRef: {
          kind: 'response_observation',
          responseRef: clone(subjectResponseRef),
        },
      },
      completedAt,
    });
    await saveContinuation(continuationState.filePath, continuationState.artifact, { now });
    return continuationState;
  } catch (error) {
    if (continuationState.artifact.timeline.length === 1) {
      await persistAcquisitionFailure(continuationState, error.message, now);
      return continuationState;
    }
    throw error;
  }
}

function validateRelevanceSubmission(artifact, submission) {
  if (!isPlainObject(submission)) throw new Error('continuation relevance submission must be an object');
  if (submission.schemaVersion !== CONTINUATION_RELEVANCE_SCHEMA_VERSION) {
    throw new Error('continuation relevance submission schema version is not supported');
  }
  if (submission.kind !== CONTINUATION_RELEVANCE_KIND) {
    throw new Error(`continuation relevance submission kind must be ${CONTINUATION_RELEVANCE_KIND}`);
  }
  if (submission.continuationId !== artifact.continuation.id) {
    throw new Error('continuation relevance submission targets a different continuation');
  }
  const acquisition = artifact.timeline[1];
  if (!isDeepStrictEqual(submission.subjectRef, acquisition.result.judgmentSubjectRef)) {
    throw new Error('continuation relevance subject must exactly match the acquisition judgment subject');
  }
  if (!Array.isArray(submission.judgments) || submission.judgments.length === 0) {
    throw new Error('continuation relevance submission must contain judgments');
  }
  const targetScopes = new Set(artifact.context.targetScopes);
  const seenScopes = new Set();
  const roleEligibleScopes = new Set(
    artifact.context.evidenceSubject.kind ===
    EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION
      ? acquisition.result.relationEvidence?.scopeEligibility ?? []
      : acquisition.result.roleScopes ?? []
  );
  const directProvenanceValues =
    artifact.context.evidenceSubject.kind ===
    EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION
      ? [
          acquisition.result.relationEvidence?.priorEvidenceProvenance,
          acquisition.result.relationEvidence?.newEvidenceProvenance,
        ]
      : [acquisition.result.evidenceProvenance];
  for (const [index, judgment] of submission.judgments.entries()) {
    if (!isPlainObject(judgment)) throw new Error(`judgments[${index}] must be an object`);
    if (!Array.isArray(judgment.scopes) || judgment.scopes.length === 0) {
      throw new Error(`judgments[${index}].scopes must be non-empty`);
    }
    for (const scope of judgment.scopes) {
      if (!targetScopes.has(scope)) {
        throw new Error(`judgments[${index}] scope ${scope} was not targeted by continuation_intake`);
      }
      if (seenScopes.has(scope)) throw new Error(`scope ${scope} has duplicate continuation judgments`);
      seenScopes.add(scope);
    }
    if (judgment.decisionSource !== DECISION_SOURCE_CSE_CONFIRMED) {
      throw new Error('continuation relevance decisions must be CSE-confirmed');
    }
    requireString(judgment.rationale, `judgments[${index}].rationale`);
    requireCanonicalUtcTimestamp(
      judgment.decidedAt,
      `judgments[${index}].decidedAt`
    );
    if (judgment.state === JUDGMENT_STATE_DEFERRED) {
      if (judgment.classification !== null || judgment.observedBehaviour !== null) {
        throw new Error('deferred continuation judgment cannot carry a classification or observed behaviour');
      }
      continue;
    }
    if (judgment.state !== JUDGMENT_STATE_CLASSIFIED) {
      throw new Error('continuation relevance judgment state is not recognized');
    }
    if (!ALLOWED_CLASSIFICATIONS.has(judgment.classification)) {
      throw new Error('continuation relevance classification is not recognized');
    }
    if (
      (judgment.classification === CLASSIFICATION_DIRECT_REPRODUCTION ||
        judgment.classification === CLASSIFICATION_RELEVANT_BASELINE) &&
      judgment.scopes.some((scope) => !roleEligibleScopes.has(scope))
    ) {
      throw new Error(
        'continuation evidence cannot be admitted for a scope not owned by its persisted request/evidence relationship'
      );
    }
    if (judgment.classification === CLASSIFICATION_DIRECT_REPRODUCTION) {
      requireString(judgment.observedBehaviour, 'direct reproduction observedBehaviour');
      for (const provenance of directProvenanceValues) {
        if (!isPlainObject(provenance)) {
          throw new Error(
            'direct reproduction evidence requires persisted evidence provenance'
          );
        }
        if (provenance.fixture) {
          throw new Error(
            'committed fixtures cannot be consumed as direct reproduction evidence'
          );
        }
        requireString(
          provenance.observationTime,
          'direct reproduction evidence observation time'
        );
      }
      if (
        artifact.context.evidenceSubject.kind === EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION &&
        submission.subjectRef.kind !== CROSS_OBSERVATION_RELATION_KIND
      ) {
        throw new Error(
          'cross-observation behavior may be classified only against the deterministic relation evidence subject'
        );
      }
    }
  }
  if (seenScopes.size !== targetScopes.size) {
    const missing = [...targetScopes].filter((scope) => !seenScopes.has(scope));
    throw new Error(
      `continuation relevance does not cover every targeted scope: missing ${missing.join(', ')}`
    );
  }
  return clone(submission);
}

export async function persistContinuationRelevance({
  investigationPath,
  continuationPath,
  submission,
  now = new Date(),
}) {
  const rootState = await loadFinalizedV3Investigation(investigationPath);
  const continuationState = await loadContinuation(continuationPath);
  await verifyContinuationLineage(rootState, continuationState);
  await validateFinalizedAncestorSemantics(rootState, continuationState);
  validateImmutableContinuationIntake(continuationState.artifact);
  await validateRequestAdmissionDependency(rootState, continuationState.artifact);
  const phase = assertLegalContinuationPhase(continuationState.artifact);
  if (phase.phase !== CONTINUATION_PHASE_AWAITING_RELEVANCE) {
    throw new Error(`continuation relevance requires ${CONTINUATION_PHASE_AWAITING_RELEVANCE}; current phase is ${phase.phase}`);
  }
  const result = validateRelevanceSubmission(continuationState.artifact, submission);
  appendContinuationStep(continuationState.artifact, {
    id: CONTINUATION_RELEVANCE_STEP_ID,
    status: 'completed',
    reason: 'CSE-confirmed continuation relevance judgments were validated and persisted',
    inputs: {
      subjectRef: clone(submission.subjectRef),
    },
    provenance: {
      component: 'scripts/continuation-lifecycle.mjs',
      decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
    },
    result,
    completedAt: isoNow(now),
  });
  await saveContinuation(continuationState.filePath, continuationState.artifact, { now });
  return continuationState;
}

function diagnosticScopeAdmission(relevanceResult) {
  const admittedScopes = [];
  const excludedScopes = [];
  for (const judgment of relevanceResult.judgments) {
    for (const scope of judgment.scopes) {
      const admitted =
        judgment.state === JUDGMENT_STATE_CLASSIFIED &&
        (judgment.classification === CLASSIFICATION_DIRECT_REPRODUCTION ||
          judgment.classification === CLASSIFICATION_RELEVANT_BASELINE);
      if (admitted) {
        admittedScopes.push(scope);
      } else {
        excludedScopes.push({
          scope,
          judgmentState: judgment.state,
          classification: judgment.classification,
          reason:
            judgment.state === JUDGMENT_STATE_DEFERRED
              ? 'deferred_relevance_judgment'
              : 'non_material_relevance_judgment',
        });
      }
    }
  }
  return { admittedScopes, excludedScopes };
}

function admittedForDiagnosis(relevanceResult) {
  return diagnosticScopeAdmission(relevanceResult).admittedScopes.length > 0;
}

function responseBodyRceRequired(artifact) {
  return (
    artifact.context.evidenceSubject.kind === EVIDENCE_SUBJECT_SINGLE_OBSERVATION &&
    admittedForDiagnosis(artifact.timeline[2].result)
  );
}

function continuationOperationalEvidenceProvenance(evidence, acquisitionProvenance) {
  assertValidResponseBodyEvidence(evidence);
  const freshnessClassificationValue =
    acquisitionProvenance?.freshnessClassification ?? 'unknown';
  return {
    responseProvenance: clone(evidence.provenance),
    sourceCompleteness: clone(
      evidence.representation.truncation.sourceCompleteness
    ),
    freshness: {
      classification: freshnessClassificationValue,
      historicalLimitation:
        freshnessClassificationValue === 'stale_cache' ||
        freshnessClassificationValue === 'fixture',
    },
  };
}

function diagnosticKnowledgeForRefs(exploration, refs, label) {
  if (!Array.isArray(refs)) {
    throw new Error(`${label} must be an array`);
  }
  const byId = new Map(
    (exploration.diagnosticKnowledge ?? []).map((record) => [
      record.knowledgeId,
      record,
    ])
  );
  return refs.map((knowledgeId) => {
    const record = byId.get(knowledgeId);
    if (!record) {
      throw new Error(`${label} references unknown diagnostic knowledge ${knowledgeId}`);
    }
    return clone(record);
  });
}

function continuationRceEvidenceContext(artifact, exploration, scopeAdmission) {
  const acquisition = artifact.timeline[1].result;
  const evidence = acquisition.diagnosticEvidence;
  assertValidResponseBodyEvidence(evidence);
  return {
    subjectResponseRef: clone(acquisition.subjectResponseRef),
    responseEvidenceRef: clone(exploration.responseEvidenceRef),
    evidenceProvenance: continuationOperationalEvidenceProvenance(
      evidence,
      acquisition.evidenceProvenance
    ),
    continuationEvidenceRelevance: {
      subjectRef: clone(artifact.timeline[2].result.subjectRef),
      judgments: clone(artifact.timeline[2].result.judgments),
      scopeAdmission: clone(scopeAdmission),
    },
  };
}

function provenanceValuesForSubject(artifact) {
  const acquisition = artifact.timeline[1];
  if (
    artifact.context.evidenceSubject.kind ===
    EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION
  ) {
    return {
      kind: CROSS_OBSERVATION_RELATION_KIND,
      values: [
        clone(acquisition.result.relationEvidence.priorEvidenceProvenance),
        clone(acquisition.result.relationEvidence.newEvidenceProvenance),
      ],
    };
  }
  return {
    kind: 'response_observation',
    values: [clone(acquisition.result.evidenceProvenance)],
  };
}

function provenanceQualifier(subjectProvenance) {
  const values = subjectProvenance.values;
  const qualifiers = [];
  if (values.some((value) => value.fixture)) {
    qualifiers.push(
      'The supporting observation includes committed fixture provenance and may be used only as test or demo evidence, not customer-facing empirical reproduction evidence.'
    );
  }
  if (values.some((value) => value.stale)) {
    qualifiers.push(
      'The supporting observation includes stale evidence, so any behavioural claim remains historical and time-scoped until current evidence is obtained.'
    );
  }
  if (
    values.some(
      (value) => value.sourceCompleteness?.status !== SOURCE_COMPLETENESS_COMPLETE
    )
  ) {
    qualifiers.push(
      'Do not strengthen source-completeness beyond the persisted evidence provenance.'
    );
  }
  return qualifiers.join(' ');
}

function continuationRelevanceEffects(artifact) {
  const relevance = artifact.timeline[2].result;
  const subjectProvenance = provenanceValuesForSubject(artifact);
  const qualifier = provenanceQualifier(subjectProvenance);
  const effects = [];
  for (const judgment of relevance.judgments) {
    for (const scope of judgment.scopes) {
      const scopeBoundary =
        scope === SCOPE_CUSTOMER_REQUEST
          ? 'This scope applies only to the customer request.'
          : 'This scope applies only to the reported request and must not be transferred to the customer request.';
      let instruction;
      if (judgment.state === JUDGMENT_STATE_DEFERRED) {
        instruction = `Do not use this evidence for a behavioural claim while the CSE judgment is deferred. ${scopeBoundary}`;
      } else if (judgment.classification === CLASSIFICATION_DIRECT_REPRODUCTION) {
        const times = subjectProvenance.values
          .map((value) => value.observationTime)
          .filter(Boolean);
        instruction =
          `Use direct reproduction evidence only for the exact persisted subject and recorded observation time${times.length === 1 ? ` ${times[0]}` : `s ${times.join(' and ')}`}. ` +
          `${scopeBoundary}`;
      } else if (judgment.classification === CLASSIFICATION_RELEVANT_BASELINE) {
        instruction = `Treat this as relevant baseline evidence, not reproduction evidence. ${scopeBoundary}`;
      } else {
        instruction = `Exclude this non-material evidence from behavioural support. ${scopeBoundary}`;
      }
      if (qualifier) instruction = `${instruction} ${qualifier}`;
      effects.push({
        scope,
        judgmentState: judgment.state,
        classification: judgment.classification,
        observedBehaviour: judgment.observedBehaviour ?? null,
        evidenceSubjectKind: subjectProvenance.kind,
        evidenceProvenance: clone(subjectProvenance.values),
        instruction,
      });
    }
  }
  return effects;
}

function selectedKnowledge(registry) {
  return registry.approvedKnowledge.map((record) => ({
    knowledgeId: record.knowledgeId,
    version: record.version,
    approvedContentSha256: record.approval.approvedContentSha256,
    lifecycleStateAtExecution: 'active',
  }));
}

function buildContinuationRceStep(
  artifact,
  { approvedKnowledge = null, diagnosticKnowledgeSelection = null } = {}
) {
  const acquisition = artifact.timeline[1];
  const relevance = artifact.timeline[2].result;
  const scopeAdmission = diagnosticScopeAdmission(relevance);
  const relationSubject =
    artifact.context.evidenceSubject.kind ===
    EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION;

  if (scopeAdmission.admittedScopes.length === 0 || relationSubject) {
    return {
      status: 'skipped',
      reason: relationSubject
        ? 'Cross-observation relation relevance does not independently admit a constituent Response Body for Root Cause Explorer evaluation'
        : 'CSE relevance did not admit the continuation observation for diagnostic continuation',
      inputs: {
        evidenceSubjectRef: clone(acquisition.result.judgmentSubjectRef),
        subjectResponseRef: relationSubject
          ? null
          : clone(acquisition.result.subjectResponseRef),
        scopeAdmission: clone(scopeAdmission),
        diagnosticKnowledgeSelection: null,
      },
      provenance: {
        component: 'scripts/continuation-lifecycle.mjs',
        replayPolicy: 'exact_persisted_continuation_evidence_and_knowledge_versions',
      },
      result: null,
    };
  }

  const registry = approvedKnowledge
    ? null
    : loadRepositoryDiagnosticKnowledgeRegistry();
  const knowledge = approvedKnowledge ?? registry.approvedKnowledge;
  const selection = diagnosticKnowledgeSelection ?? {
    registryId: REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID,
    selectionBasis: 'active_at_continuation_execution',
    selectedKnowledge: selectedKnowledge(registry),
  };
  const evidence = acquisition.result.diagnosticEvidence;
  assertValidResponseBodyEvidence(evidence);
  const exploration = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: knowledge,
  });
  const sharedContext = continuationRceEvidenceContext(
    artifact,
    exploration,
    scopeAdmission
  );
  const diagnosticBranchEffects = exploration.diagnosticBranches.map(
    (branch, branchIndex) => ({
      kind: 'diagnostic_branch',
      ...clone(sharedContext),
      branchId: branch.branchId,
      title: branch.title,
      observableFactRefs: clone(branch.observableFactRefs),
      diagnosticKnowledgeRefs: clone(branch.diagnosticKnowledgeRefs),
      diagnosticKnowledge: diagnosticKnowledgeForRefs(
        exploration,
        branch.diagnosticKnowledgeRefs,
        `continuation diagnosticBranches[${branchIndex}].diagnosticKnowledgeRefs`
      ),
      scopes: clone(scopeAdmission.admittedScopes),
    })
  );
  const discriminatingCheckEffects = exploration.discriminatingChecks.map(
    (check, checkIndex) => ({
      kind: 'discriminating_check',
      ...clone(sharedContext),
      checkId: check.checkId,
      distinguishesBranchIds: clone(check.distinguishesBranchIds),
      evidenceGapRefs: clone(check.support?.evidenceGapRefs ?? []),
      diagnosticKnowledgeRefs: clone(
        check.support?.diagnosticKnowledgeRefs ?? []
      ),
      diagnosticKnowledge: diagnosticKnowledgeForRefs(
        exploration,
        check.support?.diagnosticKnowledgeRefs ?? [],
        `continuation discriminatingChecks[${checkIndex}].diagnosticKnowledgeRefs`
      ),
      scopes: clone(scopeAdmission.admittedScopes),
    })
  );
  return {
    status: 'completed',
    reason: 'Root Cause Explorer evaluated only the newly admitted continuation response observation',
    inputs: {
      evidenceSubjectRef: clone(acquisition.result.judgmentSubjectRef),
      subjectResponseRef: clone(acquisition.result.subjectResponseRef),
      diagnosticEvidenceRef: clone(evidence.responseEvidenceRef),
      scopeAdmission: clone(scopeAdmission),
      diagnosticKnowledgeSelection: clone(selection),
    },
    provenance: {
      component: 'scripts/continuation-lifecycle.mjs',
      replayPolicy: 'exact_persisted_continuation_evidence_and_knowledge_versions',
    },
    result: {
      subjectResponseRef: clone(acquisition.result.subjectResponseRef),
      responseEvidenceRef: clone(exploration.responseEvidenceRef),
      evidenceProvenance: clone(sharedContext.evidenceProvenance),
      continuationEvidenceRelevance: clone(
        sharedContext.continuationEvidenceRelevance
      ),
      scopeAdmission: clone(scopeAdmission),
      diagnosticBranchEffects,
      discriminatingCheckEffects,
      exploration,
    },
  };
}

function buildContinuationNextBestAction(artifact) {
  const relevance = artifact.timeline[2].result;
  const rceStep = artifact.timeline[3];
  const relevanceEffects = continuationRelevanceEffects(artifact);
  const checksById = new Map(
    rceStep.status === 'completed'
      ? rceStep.result.exploration.discriminatingChecks.map((check) => [
          check.checkId,
          check,
        ])
      : []
  );
  const checks =
    rceStep.status === 'completed'
      ? rceStep.result.discriminatingCheckEffects.map((effect) => ({
          ...clone(effect),
          instruction: checksById.get(effect.checkId)?.instruction ?? null,
        }))
      : [];
  return {
    status: 'completed',
    reason: 'Continuation next action was regenerated only from the new relevance and continuation RCE checkpoint',
    inputs: {
      predecessorGuidancePreserved: true,
      relevanceStepId: CONTINUATION_RELEVANCE_STEP_ID,
      rceStepId: CONTINUATION_RCE_STEP_ID,
    },
    provenance: {
      component: 'scripts/continuation-lifecycle.mjs',
    },
    result: {
      relevanceJudgments: clone(relevance.judgments),
      relevanceEffects,
      diagnosticBranchEffects:
        rceStep.status === 'completed'
          ? clone(rceStep.result.diagnosticBranchEffects)
          : [],
      discriminatingChecks: checks,
      autonomousActionAuthorized: false,
    },
  };
}

function buildContinuationCommunicationStrategy(artifact) {
  const rceStep = artifact.timeline[3];
  const rce = rceStep.status === 'completed' ? rceStep.result.exploration : null;
  const relevanceEffects = continuationRelevanceEffects(artifact);
  return {
    status: 'completed',
    reason: 'Continuation communication strategy was regenerated as bounded claim guidance, not a customer reply',
    inputs: {
      predecessorGuidancePreserved: true,
      relevanceStepId: CONTINUATION_RELEVANCE_STEP_ID,
      rceStepId: CONTINUATION_RCE_STEP_ID,
    },
    provenance: {
      component: 'scripts/continuation-lifecycle.mjs',
    },
    result: {
      allowedEvidenceClaims: relevanceEffects,
      diagnosticOutcome: rce?.outcome ?? null,
      scopeAdmission:
        rceStep.status === 'completed'
          ? clone(rceStep.result.scopeAdmission)
          : clone(rceStep.inputs.scopeAdmission ?? { admittedScopes: [], excludedScopes: [] }),
      diagnosticBranchEffects:
        rceStep.status === 'completed'
          ? clone(rceStep.result.diagnosticBranchEffects)
          : [],
      discriminatingCheckEffects:
        rceStep.status === 'completed'
          ? clone(rceStep.result.discriminatingCheckEffects)
          : [],
      confirmedRootCause: false,
      draftedCustomerReply: false,
    },
  };
}

async function persistRceAndGuidance(continuationState, { fromPhase, now }) {
  if (fromPhase === CONTINUATION_PHASE_AWAITING_RCE) {
    const rce = buildContinuationRceStep(continuationState.artifact);
    appendContinuationStep(continuationState.artifact, {
      id: CONTINUATION_RCE_STEP_ID,
      ...rce,
      completedAt: isoNow(now),
    });
    await saveContinuation(continuationState.filePath, continuationState.artifact, { now });
    fromPhase = CONTINUATION_PHASE_RCE_COMPLETE;
  }
  if (fromPhase === CONTINUATION_PHASE_RCE_COMPLETE) {
    const next = buildContinuationNextBestAction(continuationState.artifact);
    appendContinuationStep(continuationState.artifact, {
      id: CONTINUATION_NEXT_BEST_ACTION_STEP_ID,
      ...next,
      completedAt: isoNow(now),
    });
    await saveContinuation(continuationState.filePath, continuationState.artifact, { now });
    fromPhase = CONTINUATION_PHASE_AWAITING_COMMUNICATION;
  }
  if (fromPhase === CONTINUATION_PHASE_AWAITING_COMMUNICATION) {
    const communication = buildContinuationCommunicationStrategy(continuationState.artifact);
    appendContinuationStep(continuationState.artifact, {
      id: CONTINUATION_CUSTOMER_COMMUNICATION_STEP_ID,
      ...communication,
      completedAt: isoNow(now),
    });
    continuationState.artifact.continuation.terminalState = 'completed';
    await saveContinuation(continuationState.filePath, continuationState.artifact, { now });
  }
  return continuationState;
}

export async function resumeContinuation({
  investigationPath,
  continuationPath,
  apiKey = process.env.SERPAPI_KEY,
  now = new Date(),
}) {
  const rootState = await loadFinalizedV3Investigation(investigationPath);
  let continuationState = await loadContinuation(continuationPath);
  await verifyContinuationLineage(rootState, continuationState);
  await validateFinalizedAncestorSemantics(rootState, continuationState);
  validateImmutableContinuationIntake(continuationState.artifact);
  await validateRequestAdmissionDependency(rootState, continuationState.artifact);
  let phase = assertLegalContinuationPhase(continuationState.artifact);

  if (phase.phase === CONTINUATION_PHASE_FINALIZED) {
    throw new Error('finalized continuation rejects resume');
  }
  if (phase.phase === CONTINUATION_PHASE_FAILED_FINALIZING) {
    for (const id of [
      CONTINUATION_RELEVANCE_STEP_ID,
      CONTINUATION_RCE_STEP_ID,
      CONTINUATION_NEXT_BEST_ACTION_STEP_ID,
      CONTINUATION_CUSTOMER_COMMUNICATION_STEP_ID,
    ]) {
      appendContinuationStep(
        continuationState.artifact,
        failedAcquisitionSkipStep(id, now)
      );
    }
    continuationState.artifact.continuation.terminalState =
      'failed_acquisition';
    await saveContinuation(continuationState.filePath, continuationState.artifact, { now });
    return continuationState;
  }
  if (phase.phase === CONTINUATION_PHASE_AWAITING_ACQUISITION) {
    await acquireContinuationEvidence({ investigationPath, continuationPath, apiKey, now });
    continuationState = await loadContinuation(continuationPath);
    phase = assertLegalContinuationPhase(continuationState.artifact);
    if (phase.phase === CONTINUATION_PHASE_FAILED_FINALIZING) {
      return resumeContinuation({ investigationPath, continuationPath, apiKey, now });
    }
  }
  if (phase.phase === CONTINUATION_PHASE_AWAITING_RELEVANCE) {
    return continuationState;
  }
  return persistRceAndGuidance(continuationState, { fromPhase: phase.phase, now });
}

function resolveHistoricalKnowledge(selection) {
  return selection.map((item) => {
    const resolved = resolveRepositoryDiagnosticKnowledgeVersion({
      knowledgeId: item.knowledgeId,
      version: item.version,
    });
    if (
      resolved.approvedKnowledge.approval.approvedContentSha256 !==
      item.approvedContentSha256
    ) {
      throw new Error('historical continuation diagnostic knowledge digest changed');
    }
    return resolved.approvedKnowledge;
  });
}

function stepCore(step) {
  return {
    status: step.status,
    reason: step.reason,
    inputs: clone(step.inputs),
    provenance: clone(step.provenance),
    result: clone(step.result),
  };
}

function assertStepCoreEqual(actual, expected, label) {
  if (!isDeepStrictEqual(stepCore(actual), stepCore(expected))) {
    throw new Error(`${label} does not replay exactly`);
  }
}

export function assertIntakeReplay(artifact) {
  const intake = artifact.timeline[0];
  const expected = {
    status: 'completed',
    reason: 'One bounded continuation evidence action was explicitly opened',
    inputs: clone(artifact.context),
    provenance: {
      component: 'scripts/continuation.mjs',
      successorCreation: 'atomic_exclusive_slot_v1',
    },
    result: {
      continuationId: artifact.continuation.id,
      ordinal: artifact.continuation.ordinal,
    },
  };
  assertStepCoreEqual(intake, expected, 'continuation_intake');
}

export function validateImmutableContinuationIntake(artifact) {
  const context = validateContinuationContext(artifact);
  assertIntakeReplay(artifact);
  return context;
}

async function validateFinalizedAncestorSemantics(rootState, continuationState) {
  const predecessorState = await immediatePredecessorState(
    rootState,
    continuationState
  );
  if (predecessorState === null) return;
  await validateFinalizedContinuationSemantics({
    rootState,
    continuationState: predecessorState,
    validateAncestors: true,
  });
}

async function validateAcquisitionReplay(rootState, continuationState, context) {
  const artifact = continuationState.artifact;
  const acquisition = artifact.timeline[1];
  const action = context.requestedEvidenceAction;

  // Request admission is part of the immutable historical claim even when
  // evidence acquisition failed. Validate the dependency before either the
  // completed or failed acquisition branch can return so replay, predecessor
  // validation, and ancestor validation all preserve the same request identity.
  await validateRequestAdmissionDependency(rootState, artifact);

  if (acquisition.status === 'failed') {
    if (!isDeepStrictEqual(acquisition.inputs, { mode: action.mode })) {
      throw new Error('failed evidence acquisition is not bound to continuation_intake');
    }
    if (
      acquisition.result !== null ||
      !isDeepStrictEqual(acquisition.provenance, {
        component: 'scripts/continuation-lifecycle.mjs',
      })
    ) {
      throw new Error('failed evidence acquisition terminal record changed');
    }
    return;
  }

  if (!isPlainObject(acquisition.result)) {
    throw new Error('completed evidence acquisition must persist a result');
  }
  if (acquisition.result.mode !== action.mode) {
    throw new Error('evidence acquisition mode changed from continuation_intake');
  }

  if (action.mode === ACQUISITION_MODE_PLAYGROUND_FOLLOW_UP) {
    const parsed = parsePlaygroundUrl(action.playgroundUrl);
    const expectedCacheKey = cacheKey(parsed.params);
    const expectedRequestRef = {
      artifactKind: 'continuation',
      artifactId: artifact.continuation.id,
      stepId: EVIDENCE_ACQUISITION_STEP_ID,
      cacheKey: expectedCacheKey,
    };
    if (!isDeepStrictEqual(acquisition.result.requestRef, expectedRequestRef)) {
      throw new Error('persisted follow-up request identity does not match continuation_intake');
    }
    if (
      acquisition.result.outcome?.link !== action.playgroundUrl ||
      acquisition.result.outcome?.cacheKey !== expectedCacheKey ||
      !isDeepStrictEqual(acquisition.result.outcome?.parsed, parsed)
    ) {
      throw new Error('persisted follow-up acquisition does not match the requested Playground action');
    }
    const expectedInputs = {
      mode: action.mode,
      targetScopes: clone(context.targetScopes),
      derivedFromRequestRef: action.derivedFromRequestRef ?? null,
    };
    if (!isDeepStrictEqual(acquisition.inputs, expectedInputs)) {
      throw new Error('follow-up acquisition inputs changed from continuation_intake');
    }
    const expectedEvidence = ingestContinuationRerunResponseBody({
      body: acquisition.result.outcome.result.result,
      continuationId: artifact.continuation.id,
      cacheKey: expectedCacheKey,
      receivedAt: acquisition.completedAt,
      servedFrom: acquisition.result.outcome.servedFrom ?? null,
    });
    if (!isDeepStrictEqual(expectedEvidence, acquisition.result.diagnosticEvidence)) {
      throw new Error('follow-up diagnostic evidence does not replay from persisted acquisition outcome');
    }
    assertValidResponseBodyEvidence(acquisition.result.diagnosticEvidence);
    if (
      !isDeepStrictEqual(
        acquisition.result.subjectResponseRef,
        acquisition.result.diagnosticEvidence.responseEvidenceRef
      )
    ) {
      throw new Error('follow-up response identity does not match diagnostic evidence');
    }
    const expectedProvenance = evidenceProvenanceSummary(
      acquisition.result.diagnosticEvidence,
      acquisition.result.outcome
    );
    if (!isDeepStrictEqual(expectedProvenance, acquisition.result.evidenceProvenance)) {
      throw new Error('follow-up evidence provenance does not replay');
    }
    const expectedRoleScopes = rootRoleScopesForCacheKey(
      rootState,
      expectedCacheKey
    );
    if (!isDeepStrictEqual(expectedRoleScopes, acquisition.result.roleScopes)) {
      throw new Error('follow-up request-role scope ownership does not replay');
    }
    const expectedStepProvenance = {
      component: 'scripts/rerun.mjs',
      servedFrom: acquisition.result.outcome.servedFrom ?? null,
      freshness: {
        retrievedAt: acquisition.result.outcome.retrievedAt ?? null,
        ageDays: acquisition.result.outcome.ageDays ?? null,
      },
    };
    if (
      acquisition.reason !==
        'The one CSE-selected follow-up Playground request produced a bounded continuation observation' ||
      !isDeepStrictEqual(acquisition.provenance, expectedStepProvenance)
    ) {
      throw new Error('follow-up acquisition step metadata does not replay');
    }
    if (
      context.evidenceSubject.kind === EVIDENCE_SUBJECT_CROSS_OBSERVATION_RELATION
    ) {
      const prior = await resolveOwnedRequest(
        rootState,
        artifact,
        action.derivedFromRequestRef
      );
      const current = {
        requestRef: acquisition.result.requestRef,
        params: acquisition.result.outcome.parsed.params,
        body: JSON.parse(
          acquisition.result.diagnosticEvidence.representation.persistedBody
        ),
        responseIdentity: acquisition.result.subjectResponseRef,
        evidenceProvenance: acquisition.result.evidenceProvenance,
      };
      const expectedRelation = buildRelationEvidence(prior, current);
      if (!isDeepStrictEqual(expectedRelation, acquisition.result.relationEvidence)) {
        throw new Error('persisted cross-observation relation does not replay');
      }
      const expectedSubject = {
        kind: CROSS_OBSERVATION_RELATION_KIND,
        relationId: expectedRelation.relationId,
      };
      if (!isDeepStrictEqual(expectedSubject, acquisition.result.judgmentSubjectRef)) {
        throw new Error('cross-observation judgment subject does not replay');
      }
    } else {
      if (acquisition.result.relationEvidence !== null) {
        throw new Error('single-observation acquisition cannot carry relation evidence');
      }
      const expectedSubject = {
        kind: 'response_observation',
        responseRef: clone(acquisition.result.subjectResponseRef),
      };
      if (!isDeepStrictEqual(expectedSubject, acquisition.result.judgmentSubjectRef)) {
        throw new Error('single-observation judgment subject does not replay');
      }
    }
    return;
  }

  const expectedInputs = {
    mode: action.mode,
    requestRef: clone(action.requestRef),
    targetScopes: clone(context.targetScopes),
  };
  if (!isDeepStrictEqual(acquisition.inputs, expectedInputs)) {
    throw new Error('external acquisition inputs changed from continuation_intake');
  }
  const owned = await resolveOwnedRequest(rootState, artifact, action.requestRef);
  assertValidResponseBodyEvidence(acquisition.result.diagnosticEvidence);
  if (
    !isDeepStrictEqual(
      acquisition.result.diagnosticEvidence.provenance.requestBinding.requestReference,
      normalizeTypedRequestRef(action.requestRef)
    )
  ) {
    throw new Error('external evidence request binding changed from continuation_intake');
  }
  if (
    acquisition.result.diagnosticEvidence.provenance.providedAt !==
      (action.providedAt ?? null) ||
    acquisition.result.diagnosticEvidence.provenance.capturedAt !==
      (action.capturedAt ?? null)
  ) {
    throw new Error('external evidence capture provenance changed from continuation_intake');
  }
  if (
    action.sourceCompleteness !== undefined &&
    !isDeepStrictEqual(
      acquisition.result.diagnosticEvidence.representation.truncation.sourceCompleteness,
      action.sourceCompleteness
    )
  ) {
    throw new Error('external evidence source completeness changed from continuation_intake');
  }
  const equivalence = owned.responseIdentity === null
    ? noExistingResponseEquivalence(acquisition.result.diagnosticEvidence)
    : compareCanonicalSanitizedJsonEquivalence({
        existingValue: owned.body,
        externalEvidence: acquisition.result.diagnosticEvidence,
      });
  if (!isDeepStrictEqual(equivalence, acquisition.result.identityReuse.equivalenceBasis)) {
    throw new Error('persisted external-response equivalence basis does not replay');
  }
  if (
    acquisition.result.identityReuse.reusedExistingResponseIdentity !==
    equivalence.equivalent
  ) {
    throw new Error('external response identity-reuse decision changed');
  }
  const expectedSubjectResponseRef = equivalence.equivalent
    ? owned.responseIdentity
    : buildDistinctExternalSubjectResponseRef(
        acquisition.result.diagnosticEvidence,
        action.requestRef,
        equivalence
      );
  if (!isDeepStrictEqual(expectedSubjectResponseRef, acquisition.result.subjectResponseRef)) {
    throw new Error('external response identity does not replay from bound persisted content');
  }
  if (!isDeepStrictEqual(clone(owned.roleScopes ?? []), acquisition.result.roleScopes)) {
    throw new Error('external request-role scope ownership does not replay');
  }
  const expectedProvenance = evidenceProvenanceSummary(
    acquisition.result.diagnosticEvidence
  );
  if (!isDeepStrictEqual(expectedProvenance, acquisition.result.evidenceProvenance)) {
    throw new Error('external evidence provenance does not replay');
  }
  const expectedReason = equivalence.equivalent
    ? 'External evidence was strongly bound and canonically equivalent to an existing response identity'
    : 'External evidence was strongly bound but did not satisfy exact canonical identity reuse';
  const expectedStepProvenance = {
    component: 'scripts/response-body-evidence.mjs',
    bindingStrength: REQUEST_BINDING_CSE_CONFIRMED,
  };
  if (
    acquisition.reason !== expectedReason ||
    !isDeepStrictEqual(acquisition.provenance, expectedStepProvenance)
  ) {
    throw new Error('external acquisition step metadata does not replay');
  }
}

async function immediatePredecessorState(rootState, continuationState) {
  const predecessor = continuationState.artifact.lineage.predecessorContinuation;
  if (predecessor === null) return null;
  return loadContinuation(
    continuationArtifactPath(rootState, predecessor.continuationId)
  );
}

export async function validateFinalizedContinuationSemantics({
  rootState,
  continuationState,
  validateAncestors = true,
  visited = new Set(),
}) {
  await verifyContinuationLineage(rootState, continuationState);
  const phase = assertLegalContinuationPhase(continuationState.artifact);
  if (phase.phase !== CONTINUATION_PHASE_FINALIZED) {
    throw new Error('continuation semantic validation requires a finalized continuation');
  }

  const continuationId = continuationState.artifact.continuation.id;
  if (visited.has(continuationId)) {
    throw new Error('continuation semantic validation contains a cycle');
  }
  const nextVisited = new Set(visited);
  nextVisited.add(continuationId);

  const predecessorState = await immediatePredecessorState(
    rootState,
    continuationState
  );
  if (validateAncestors && predecessorState !== null) {
    await validateFinalizedContinuationSemantics({
      rootState,
      continuationState: predecessorState,
      validateAncestors: true,
      visited: nextVisited,
    });
  }

  const context = validateImmutableContinuationIntake(
    continuationState.artifact
  );
  await validateOriginatingRceProvenance({
    rootState,
    predecessorState,
    trigger: context.trigger,
    originatingRce: context.originatingRce,
  });
  await validateAcquisitionReplay(rootState, continuationState, context);

  if (phase.terminalState === 'failed_acquisition') {
    const failedStageIds = [
      CONTINUATION_RELEVANCE_STEP_ID,
      CONTINUATION_RCE_STEP_ID,
      CONTINUATION_NEXT_BEST_ACTION_STEP_ID,
      CONTINUATION_CUSTOMER_COMMUNICATION_STEP_ID,
    ];
    failedStageIds.forEach((id, index) => {
      const expected = failedAcquisitionSkipStep(
        id,
        continuationState.artifact.timeline[index + 2].completedAt
      );
      assertStepCoreEqual(
        continuationState.artifact.timeline[index + 2],
        expected,
        `${id} failed-acquisition terminal skip`
      );
    });
    return { terminalState: phase.terminalState, replayed: true };
  }

  const acquisition = continuationState.artifact.timeline[1];
  validateRelevanceSubmission(
    continuationState.artifact,
    continuationState.artifact.timeline[2].result
  );
  const persistedRce = continuationState.artifact.timeline[3];
  const rceRequired = responseBodyRceRequired(continuationState.artifact);
  if (rceRequired && persistedRce.status !== 'completed') {
    throw new Error(
      'continuation RCE execution decision does not replay: admitted evidence requires completed RCE'
    );
  }
  if (!rceRequired && persistedRce.status !== 'skipped') {
    throw new Error(
      'continuation RCE execution decision does not replay: non-admitted evidence requires skipped RCE'
    );
  }
  let historicalKnowledge = null;
  let historicalSelection = null;
  if (persistedRce.status === 'completed') {
    historicalSelection = persistedRce.inputs?.diagnosticKnowledgeSelection;
    if (!isPlainObject(historicalSelection)) {
      throw new Error('completed continuation RCE is missing historical knowledge selection');
    }
    historicalKnowledge = resolveHistoricalKnowledge(
      historicalSelection.selectedKnowledge
    );
  }
  const expectedRce = buildContinuationRceStep(continuationState.artifact, {
    approvedKnowledge: historicalKnowledge,
    diagnosticKnowledgeSelection: historicalSelection,
  });
  assertStepCoreEqual(
    persistedRce,
    expectedRce,
    'continuation_root_cause_explorer'
  );
  if (expectedRce.status === 'completed') {
    assertValidRootCauseExplorerResult(expectedRce.result.exploration, {
      responseBodyEvidence: acquisition.result.diagnosticEvidence,
      approvedKnowledge: historicalKnowledge,
    });
  }

  const replayArtifact = clone(continuationState.artifact);
  replayArtifact.timeline[3] = {
    ...replayArtifact.timeline[3],
    ...clone(expectedRce),
  };
  const expectedNext = buildContinuationNextBestAction(replayArtifact);
  assertStepCoreEqual(
    continuationState.artifact.timeline[4],
    expectedNext,
    'continuation_next_best_action'
  );
  replayArtifact.timeline[4] = {
    ...replayArtifact.timeline[4],
    ...clone(expectedNext),
  };
  const expectedCommunication = buildContinuationCommunicationStrategy(replayArtifact);
  assertStepCoreEqual(
    continuationState.artifact.timeline[5],
    expectedCommunication,
    'continuation_customer_communication_strategy'
  );

  return { terminalState: phase.terminalState, replayed: true };
}

export async function replayContinuation({ investigationPath, continuationPath }) {
  const rootState = await loadFinalizedV3Investigation(investigationPath);
  const continuationState = await loadContinuation(continuationPath);
  return validateFinalizedContinuationSemantics({
    rootState,
    continuationState,
    validateAncestors: true,
  });
}

export function completeSourceCompleteness() {
  return {
    status: SOURCE_COMPLETENESS_COMPLETE,
    basis: CAPTURE_TIME_CSE_CONFIRMED,
  };
}

export const CONTINUATION_RELEVANCE_CONSTANTS = Object.freeze({
  SCOPE_REPORTED_REQUEST,
  SCOPE_CUSTOMER_REQUEST,
  JUDGMENT_STATE_CLASSIFIED,
  JUDGMENT_STATE_DEFERRED,
  CLASSIFICATION_DIRECT_REPRODUCTION,
  CLASSIFICATION_RELEVANT_BASELINE,
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
  DECISION_SOURCE_CSE_CONFIRMED,
});
