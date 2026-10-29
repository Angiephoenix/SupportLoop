// scripts/continuation.mjs
// Persistence, lineage, concurrency, and phase validation for Slice 14.
//
// A continuation is a separate child artifact. The finalized v3 investigation
// is never reopened or modified. One continuation contains one bounded evidence
// action and six ordered stages. Successor creation is guarded by a permanent
// atomic single-successor slot so concurrent creators cannot produce siblings.

import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
  parseInvestigationText,
  resolveInvestigationPath,
  sanitizeForPersistence,
} from './investigation.mjs';
import {
  assertLegalVerdictTimelinePhase,
  VERDICT_PHASE_FINALIZED,
} from './verdict-timeline.mjs';
import {
  assertValidRootCauseExplorerTimelineStep,
  ROOT_CAUSE_EXPLORER_STEP_ID,
} from './root-cause-explorer-lifecycle.mjs';
import {
  assertFinalizedV3DownstreamConsumption,
} from './verdict-downstream-consumption.mjs';
import { parsePlaygroundUrl } from './rerun.mjs';

export const CONTINUATION_SCHEMA_VERSION = 1;
export const CONTINUATION_KIND = 'investigation_continuation';
export const CONTINUATION_CONTRACT_VERSION = 1;

export const CONTINUATION_INTAKE_STEP_ID = 'continuation_intake';
export const EVIDENCE_ACQUISITION_STEP_ID = 'evidence_acquisition';
export const CONTINUATION_RELEVANCE_STEP_ID =
  'continuation_evidence_relevance';
export const CONTINUATION_RCE_STEP_ID = 'continuation_root_cause_explorer';
export const CONTINUATION_NEXT_BEST_ACTION_STEP_ID =
  'continuation_next_best_action';
export const CONTINUATION_CUSTOMER_COMMUNICATION_STEP_ID =
  'continuation_customer_communication_strategy';

export const CONTINUATION_STEP_IDS = Object.freeze([
  CONTINUATION_INTAKE_STEP_ID,
  EVIDENCE_ACQUISITION_STEP_ID,
  CONTINUATION_RELEVANCE_STEP_ID,
  CONTINUATION_RCE_STEP_ID,
  CONTINUATION_NEXT_BEST_ACTION_STEP_ID,
  CONTINUATION_CUSTOMER_COMMUNICATION_STEP_ID,
]);

export const CONTINUATION_TERMINAL_COMPLETED = 'completed';
export const CONTINUATION_TERMINAL_FAILED_ACQUISITION =
  'failed_acquisition';

export const CONTINUATION_PHASE_AWAITING_ACQUISITION =
  'awaiting_acquisition';
export const CONTINUATION_PHASE_FAILED_FINALIZING =
  'failed_acquisition_finalizing';
export const CONTINUATION_PHASE_AWAITING_RELEVANCE = 'awaiting_relevance';
export const CONTINUATION_PHASE_AWAITING_RCE = 'awaiting_rce';
export const CONTINUATION_PHASE_RCE_COMPLETE = 'rce_complete';
export const CONTINUATION_PHASE_AWAITING_COMMUNICATION =
  'awaiting_communication';
export const CONTINUATION_PHASE_FINALIZED = 'finalized';

const TERMINAL_STATUSES = new Set(['completed', 'skipped', 'failed']);
const FAILED_SKIP_REASON =
  'Skipped because evidence acquisition failed and no continuation observation exists';
const ALLOWED_TRIGGERS = new Set(['cse_selected', 'rce_check']);
const ALLOWED_TARGET_SCOPES = new Set(['reported_request', 'customer_request']);
const ALLOWED_EVIDENCE_SUBJECTS = new Set([
  'single_observation',
  'cross_observation_relation',
]);
const ALLOWED_ACQUISITION_MODES = new Set([
  'playground_follow_up',
  'external_response_body',
]);
const ALLOWED_SOURCE_COMPLETENESS_STATUSES = new Set([
  'complete',
  'truncated',
  'unknown',
]);
const ALLOWED_PROVENANCE_BASES = new Set([
  'system_established',
  'cse_confirmed',
  'claimed',
  'unknown',
]);

function isoNow(now = new Date()) {
  return now instanceof Date ? now.toISOString() : new Date(now).toISOString();
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireSha256(value, label) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256`);
  }
  return value;
}

function canonicalTimestampOrNull(value, label) {
  if (value === null || value === undefined) return null;
  requireString(value, label);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`${label} must be a canonical UTC timestamp`);
  }
  return value;
}

function normalizeTypedRequestRefForSpec(value, label) {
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
    requireSha256(
      value.canonicalRequestSha256,
      `${label}.canonicalRequestSha256`
    );
    requireSha256(
      value.finalizedArtifactSha256,
      `${label}.finalizedArtifactSha256`
    );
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

export function validateContinuationAuthoringSpecShape({
  trigger,
  targetScopes,
  evidenceSubject,
  requestedEvidenceAction,
  originatingRce,
}) {
  if (!ALLOWED_TRIGGERS.has(trigger)) {
    throw new Error(`unsupported continuation trigger: ${trigger}`);
  }
  if (!Array.isArray(targetScopes) || targetScopes.length === 0) {
    throw new Error('continuation targetScopes must be a non-empty array');
  }
  const uniqueScopes = new Set();
  for (const scope of targetScopes) {
    if (!ALLOWED_TARGET_SCOPES.has(scope)) {
      throw new Error(`unsupported continuation scope: ${scope}`);
    }
    if (uniqueScopes.has(scope)) {
      throw new Error('continuation targetScopes must not contain duplicates');
    }
    uniqueScopes.add(scope);
  }

  if (!isPlainObject(evidenceSubject)) {
    throw new Error('continuation evidenceSubject is required');
  }
  if (!ALLOWED_EVIDENCE_SUBJECTS.has(evidenceSubject.kind)) {
    throw new Error('continuation evidenceSubject.kind is not recognized');
  }
  if (!isPlainObject(requestedEvidenceAction)) {
    throw new Error('continuation requestedEvidenceAction is required');
  }
  if (!ALLOWED_ACQUISITION_MODES.has(requestedEvidenceAction.mode)) {
    throw new Error('continuation acquisition mode is not recognized');
  }

  if (requestedEvidenceAction.mode === 'playground_follow_up') {
    const playgroundUrl = requireString(
      requestedEvidenceAction.playgroundUrl,
      'requestedEvidenceAction.playgroundUrl'
    );
    parsePlaygroundUrl(playgroundUrl);
    if (requestedEvidenceAction.derivedFromRequestRef !== undefined) {
      const derivedRef = normalizeTypedRequestRefForSpec(
        requestedEvidenceAction.derivedFromRequestRef,
        'requestedEvidenceAction.derivedFromRequestRef'
      );
      if (derivedRef.artifactKind === 'request_admission') {
        throw new Error(
          'cross-observation follow-up must derive from a response-owning request, not a request-admission identity without an observation'
        );
      }
    }
  } else {
    requireString(
      requestedEvidenceAction.bodyFilePath,
      'requestedEvidenceAction.bodyFilePath'
    );
    normalizeTypedRequestRefForSpec(
      requestedEvidenceAction.requestRef,
      'requestedEvidenceAction.requestRef'
    );
    if (requestedEvidenceAction.mediaType !== undefined) {
      requireString(
        requestedEvidenceAction.mediaType,
        'requestedEvidenceAction.mediaType'
      );
    }
    if (
      requestedEvidenceAction.sourceCompleteness !== undefined &&
      !isPlainObject(requestedEvidenceAction.sourceCompleteness)
    ) {
      throw new Error('requestedEvidenceAction.sourceCompleteness must be a plain object');
    }
    if (requestedEvidenceAction.sourceCompleteness !== undefined) {
      const keys = Object.keys(requestedEvidenceAction.sourceCompleteness).sort();
      if (!isDeepStrictEqual(keys, ['basis', 'status'])) {
        throw new Error(
          'requestedEvidenceAction.sourceCompleteness must contain only status and basis'
        );
      }
      const status = requireString(
        requestedEvidenceAction.sourceCompleteness.status,
        'requestedEvidenceAction.sourceCompleteness.status'
      );
      const basis = requireString(
        requestedEvidenceAction.sourceCompleteness.basis,
        'requestedEvidenceAction.sourceCompleteness.basis'
      );
      if (!ALLOWED_SOURCE_COMPLETENESS_STATUSES.has(status)) {
        throw new Error('requestedEvidenceAction.sourceCompleteness.status is not recognized');
      }
      if (!ALLOWED_PROVENANCE_BASES.has(basis)) {
        throw new Error('requestedEvidenceAction.sourceCompleteness.basis is not recognized');
      }
      if ((status === 'unknown') !== (basis === 'unknown')) {
        throw new Error(
          'unknown source completeness and unknown completeness basis must be recorded together'
        );
      }
    }
    const providedAt = canonicalTimestampOrNull(
      requestedEvidenceAction.providedAt,
      'requestedEvidenceAction.providedAt'
    );
    const capturedAt = canonicalTimestampOrNull(
      requestedEvidenceAction.capturedAt,
      'requestedEvidenceAction.capturedAt'
    );
    if (
      providedAt !== null &&
      capturedAt !== null &&
      new Date(capturedAt).getTime() > new Date(providedAt).getTime()
    ) {
      throw new Error('requestedEvidenceAction.capturedAt cannot be later than providedAt');
    }
  }

  if (evidenceSubject.kind === 'cross_observation_relation') {
    if (requestedEvidenceAction.mode !== 'playground_follow_up') {
      throw new Error(
        'cross-observation relation evidence requires a follow-up Playground request'
      );
    }
    normalizeTypedRequestRefForSpec(
      requestedEvidenceAction.derivedFromRequestRef,
      'requestedEvidenceAction.derivedFromRequestRef'
    );
  }

  if (trigger === 'cse_selected' && originatingRce !== null) {
    throw new Error('cse_selected continuation must not carry originatingRce provenance');
  }
  if (trigger === 'rce_check' && !isPlainObject(originatingRce)) {
    throw new Error('rce_check continuation requires exact originatingRce provenance');
  }
}

export function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

export async function fileSha256(filePath) {
  return sha256Text(await readFile(filePath));
}

export function continuationDirectory(rootState) {
  return path.join(
    path.dirname(rootState.filePath),
    `${rootState.artifact.investigation.id}.continuations`
  );
}

export function continuationPath(rootState, continuationId) {
  return path.join(continuationDirectory(rootState), `${continuationId}.json`);
}

function successorSlotsDirectory(rootState) {
  return path.join(continuationDirectory(rootState), '.successors');
}

function predecessorSlotKey(predecessorContinuationId) {
  return predecessorContinuationId ?? 'root';
}

function successorSlotPath(rootState, predecessorContinuationId) {
  return path.join(
    successorSlotsDirectory(rootState),
    `${predecessorSlotKey(predecessorContinuationId)}.json`
  );
}

export function assertFinalizedV3RootSemanticReplay(artifact) {
  const phase = assertLegalVerdictTimelinePhase(artifact);
  if (
    phase.timelineContractVersion !==
    OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION
  ) {
    throw new Error('continuations require a Timeline contract v3 investigation');
  }
  if (phase.phase !== VERDICT_PHASE_FINALIZED) {
    throw new Error('continuations require an already-finalized v3 investigation');
  }

  if (phase.matchedIssue !== null) {
    const rootCauseExplorerSteps = artifact.timeline.filter(
      (entry) => entry.id === ROOT_CAUSE_EXPLORER_STEP_ID
    );
    if (rootCauseExplorerSteps.length !== 1) {
      throw new Error(
        'finalized v3 continuation root must contain exactly one persisted Root Cause Explorer step'
      );
    }
    assertValidRootCauseExplorerTimelineStep(
      artifact.timeline,
      rootCauseExplorerSteps[0]
    );
  }

  assertFinalizedV3DownstreamConsumption(artifact);
  return phase;
}

// The finalized root is read once as bytes. Strict UTF-8 decoding (keeping any
// BOM in the text) makes the parsed text a one-to-one view of those bytes, so
// the semantic replay below and the SHA-256 recorded as
// finalizedArtifactSha256 always describe the same root. The hash formula is
// unchanged: SHA-256 over the exact file bytes.
export async function loadFinalizedV3Investigation(filePath) {
  const resolved = resolveInvestigationPath(filePath);
  if (!resolved) throw new Error('investigation file path is required');
  const bytes = await readFile(resolved);
  let raw;
  try {
    raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('finalized v3 root investigation is not valid UTF-8');
  }
  const artifact = parseInvestigationText(raw);
  assertFinalizedV3RootSemanticReplay(artifact);
  return {
    artifact,
    filePath: resolved,
    finalizedArtifactSha256: sha256Text(bytes),
  };
}

// Returns the hash of the bytes that were semantically validated, but only
// after confirming the root on disk still has exactly those bytes. A root that
// changed after validation fails closed instead of being trusted from memory
// or hashed without validation.
export async function assertRootSnapshotCurrent(rootState) {
  const validatedSha256 = rootState?.finalizedArtifactSha256;
  if (typeof validatedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(validatedSha256)) {
    throw new Error('root investigation state carries no validated byte identity');
  }
  if ((await fileSha256(rootState.filePath)) !== validatedSha256) {
    throw new Error('root investigation changed on disk after it was validated');
  }
  return validatedSha256;
}

export async function saveContinuation(filePath, artifact, { now = new Date() } = {}) {
  artifact.continuation.updatedAt = isoNow(now);
  const persisted = sanitizeForPersistence(artifact);
  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`
  );
  try {
    await writeFile(temp, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
    await rename(temp, filePath);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export async function loadContinuation(filePath) {
  const raw = await readFile(filePath, 'utf8');
  const artifact = JSON.parse(raw);
  assertContinuationEnvelope(artifact);
  return { artifact, filePath: path.resolve(filePath), raw };
}

function assertContinuationEnvelope(artifact) {
  if (!isPlainObject(artifact)) throw new Error('continuation artifact must be an object');
  if (artifact.schemaVersion !== CONTINUATION_SCHEMA_VERSION) {
    throw new Error(`unsupported continuation schema version: ${artifact.schemaVersion}`);
  }
  if (artifact.kind !== CONTINUATION_KIND) {
    throw new Error(`continuation artifact.kind must be ${CONTINUATION_KIND}`);
  }
  if (artifact.continuationContractVersion !== CONTINUATION_CONTRACT_VERSION) {
    throw new Error(
      `unsupported continuation contract version: ${artifact.continuationContractVersion}`
    );
  }
  if (!isPlainObject(artifact.continuation)) {
    throw new Error('continuation artifact is missing continuation metadata');
  }
  requireString(artifact.continuation.id, 'continuation.id');
  if (!Number.isInteger(artifact.continuation.ordinal) || artifact.continuation.ordinal <= 0) {
    throw new Error('continuation.ordinal must be a positive integer');
  }
  if (
    artifact.continuation.terminalState !== null &&
    artifact.continuation.terminalState !== CONTINUATION_TERMINAL_COMPLETED &&
    artifact.continuation.terminalState !==
      CONTINUATION_TERMINAL_FAILED_ACQUISITION
  ) {
    throw new Error('continuation.terminalState is not recognized');
  }
  if (!isPlainObject(artifact.lineage)) throw new Error('continuation lineage is required');
  if (!isPlainObject(artifact.lineage.rootInvestigation)) {
    throw new Error('continuation root investigation lineage is required');
  }
  requireString(
    artifact.lineage.rootInvestigation.investigationId,
    'lineage.rootInvestigation.investigationId'
  );
  requireSha256(
    artifact.lineage.rootInvestigation.finalizedArtifactSha256,
    'lineage.rootInvestigation.finalizedArtifactSha256'
  );
  if (!isPlainObject(artifact.context)) throw new Error('continuation context is required');
  if (!Array.isArray(artifact.timeline)) throw new Error('continuation timeline must be an array');
}

export function appendContinuationStep(
  artifact,
  { id, status, reason, inputs = {}, provenance = {}, result = null, completedAt }
) {
  if (!CONTINUATION_STEP_IDS.includes(id)) {
    throw new Error(`unsupported continuation step: ${id}`);
  }
  if (!TERMINAL_STATUSES.has(status)) {
    throw new Error(`continuation step ${id} has a non-terminal status`);
  }
  requireString(reason, `${id}.reason`);
  const timestamp = completedAt ?? isoNow();
  const step = {
    sequence: artifact.timeline.length + 1,
    id,
    status,
    reason,
    startedAt: timestamp,
    completedAt: timestamp,
    inputs,
    provenance,
    result,
  };
  artifact.timeline.push(step);
  artifact.continuation.updatedAt = timestamp;
  return step;
}

function terminalStateForTimeline(timeline) {
  if (timeline.length !== CONTINUATION_STEP_IDS.length) return null;
  if (timeline[1]?.status === 'failed') {
    return CONTINUATION_TERMINAL_FAILED_ACQUISITION;
  }
  return CONTINUATION_TERMINAL_COMPLETED;
}

export function assertLegalContinuationPhase(artifact) {
  assertContinuationEnvelope(artifact);
  const timeline = artifact.timeline;
  if (timeline.length < 1 || timeline.length > CONTINUATION_STEP_IDS.length) {
    throw new Error('continuation timeline must be a legal non-empty prefix');
  }
  timeline.forEach((step, index) => {
    if (!isPlainObject(step)) throw new Error(`continuation timeline[${index}] must be an object`);
    if (step.id !== CONTINUATION_STEP_IDS[index]) {
      throw new Error('continuation Timeline gaps, duplicates, and reordering are not legal');
    }
    if (step.sequence !== index + 1) throw new Error('continuation sequence is not canonical');
    if (!TERMINAL_STATUSES.has(step.status)) {
      throw new Error(`${step.id}.status must be terminal`);
    }
  });
  if (timeline[0].status !== 'completed') {
    throw new Error('continuation_intake must be completed');
  }

  if (timeline.length === 1) {
    if (artifact.continuation.terminalState !== null) {
      throw new Error('partial continuation cannot carry a terminalState');
    }
    return { phase: CONTINUATION_PHASE_AWAITING_ACQUISITION, terminalState: null };
  }

  const acquisition = timeline[1];
  if (acquisition.status === 'failed') {
    for (const step of timeline.slice(2)) {
      if (step.status !== 'skipped' || step.reason !== FAILED_SKIP_REASON || step.result !== null) {
        throw new Error(
          'post-acquisition continuation stages must be factually skipped after failed acquisition'
        );
      }
    }
    const terminalState = terminalStateForTimeline(timeline);
    if (
      artifact.continuation.terminalState !==
      (terminalState ?? null)
    ) {
      throw new Error('continuation terminalState does not match failed-acquisition lifecycle');
    }
    return {
      phase: terminalState
        ? CONTINUATION_PHASE_FINALIZED
        : CONTINUATION_PHASE_FAILED_FINALIZING,
      terminalState,
    };
  }

  if (acquisition.status !== 'completed' || !isPlainObject(acquisition.result)) {
    throw new Error('successful evidence_acquisition must be completed with a result');
  }
  if (timeline.length === 2) {
    if (artifact.continuation.terminalState !== null) throw new Error('partial continuation cannot carry a terminalState');
    return { phase: CONTINUATION_PHASE_AWAITING_RELEVANCE, terminalState: null };
  }
  if (timeline[2].status !== 'completed') {
    throw new Error('continuation relevance must be completed after successful acquisition');
  }
  if (timeline.length === 3) {
    if (artifact.continuation.terminalState !== null) throw new Error('partial continuation cannot carry a terminalState');
    return { phase: CONTINUATION_PHASE_AWAITING_RCE, terminalState: null };
  }
  if (!['completed', 'skipped'].includes(timeline[3].status)) {
    throw new Error('continuation RCE must be completed or skipped');
  }
  if (timeline.length === 4) {
    if (artifact.continuation.terminalState !== null) throw new Error('partial continuation cannot carry a terminalState');
    return { phase: CONTINUATION_PHASE_RCE_COMPLETE, terminalState: null };
  }
  if (timeline[4].status !== 'completed') {
    throw new Error('continuation next best action must be completed');
  }
  if (timeline.length === 5) {
    if (artifact.continuation.terminalState !== null) throw new Error('partial continuation cannot carry a terminalState');
    return { phase: CONTINUATION_PHASE_AWAITING_COMMUNICATION, terminalState: null };
  }
  if (timeline[5].status !== 'completed') {
    throw new Error('continuation customer communication strategy must be completed');
  }
  if (artifact.continuation.terminalState !== CONTINUATION_TERMINAL_COMPLETED) {
    throw new Error('completed continuation must persist terminalState completed');
  }
  return {
    phase: CONTINUATION_PHASE_FINALIZED,
    terminalState: CONTINUATION_TERMINAL_COMPLETED,
  };
}

export function failedAcquisitionSkipStep(id, now = new Date()) {
  return {
    id,
    status: 'skipped',
    reason: FAILED_SKIP_REASON,
    inputs: {},
    provenance: {
      component: 'scripts/continuation.mjs',
      derivation: 'failed_acquisition_terminalization',
    },
    result: null,
    completedAt: isoNow(now),
  };
}

async function acquireSuccessorSlot(rootState, predecessorContinuationId, successorId, now) {
  const slotsDir = successorSlotsDirectory(rootState);
  await mkdir(slotsDir, { recursive: true });
  const slotPath = successorSlotPath(rootState, predecessorContinuationId);
  let handle;
  try {
    handle = await open(slotPath, 'wx', 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new Error(
        'predecessor already has a continuation successor; Continuation Contract v1 forbids siblings'
      );
    }
    throw error;
  }
  const reservation = {
    predecessor: predecessorContinuationId ?? 'root',
    successorId,
    createdAt: isoNow(now),
  };
  try {
    await handle.writeFile(`${JSON.stringify(reservation, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  return slotPath;
}

export async function verifyContinuationLineage(rootState, continuationState) {
  const rootHash = await assertRootSnapshotCurrent(rootState);
  const rootInvestigationId = rootState.artifact.investigation.id;
  const visited = new Set();
  let state = continuationState;

  while (state) {
    const continuationId = state.artifact.continuation.id;
    if (visited.has(continuationId)) {
      throw new Error('continuation lineage contains a cycle');
    }
    visited.add(continuationId);

    const rootLineage = state.artifact.lineage.rootInvestigation;
    if (rootLineage.investigationId !== rootInvestigationId) {
      throw new Error('continuation root investigation identity does not match');
    }
    if (rootLineage.finalizedArtifactSha256 !== rootHash) {
      throw new Error('root investigation changed after continuation creation');
    }

    const predecessor = state.artifact.lineage.predecessorContinuation;
    if (predecessor === null) break;

    const predecessorPath = continuationPath(rootState, predecessor.continuationId);
    const predecessorState = await loadContinuation(predecessorPath);
    const phase = assertLegalContinuationPhase(predecessorState.artifact);
    if (phase.phase !== CONTINUATION_PHASE_FINALIZED) {
      throw new Error('predecessor continuation is not finalized');
    }
    const predecessorHash = sha256Text(predecessorState.raw);
    if (predecessorHash !== predecessor.finalizedArtifactSha256) {
      throw new Error('predecessor continuation changed after successor creation');
    }
    state = predecessorState;
  }

  return true;
}

function rceExplorationsFromArtifact(artifact, artifactKind) {
  const stepId =
    artifactKind === 'investigation'
      ? 'root_cause_explorer'
      : CONTINUATION_RCE_STEP_ID;
  const matches = artifact.timeline.filter((step) => step.id === stepId);
  if (matches.length !== 1) {
    throw new Error(`originating RCE artifact must contain exactly one ${stepId} step`);
  }
  const step = matches[0];
  if (step.status !== 'completed' || !isPlainObject(step.result)) {
    throw new Error('originating RCE step must be completed');
  }
  const explorations =
    artifactKind === 'investigation'
      ? step.result.explorations
      : [step.result.exploration];
  if (!Array.isArray(explorations) || explorations.length === 0) {
    throw new Error('originating RCE step has no completed exploration');
  }
  return { stepId, explorations };
}

function canonicalOriginatingRceProvenance({
  artifact,
  artifactKind,
  artifactId,
  checkId,
}) {
  const { stepId, explorations } = rceExplorationsFromArtifact(
    artifact,
    artifactKind
  );
  const matches = [];
  for (const exploration of explorations) {
    if (!isPlainObject(exploration)) continue;
    for (const check of exploration.discriminatingChecks ?? []) {
      if (check?.checkId === checkId) {
        matches.push({ exploration, check });
      }
    }
  }
  if (matches.length !== 1) {
    throw new Error('originatingRce.checkId must identify exactly one persisted RCE check');
  }
  const { exploration, check } = matches[0];
  const knowledgeById = new Map(
    (exploration.diagnosticKnowledge ?? []).map((record) => [
      record.knowledgeId,
      record,
    ])
  );
  const diagnosticKnowledge = (check.support?.diagnosticKnowledgeRefs ?? []).map(
    (knowledgeId) => {
      const record = knowledgeById.get(knowledgeId);
      if (!record) {
        throw new Error(
          `originating RCE check references unknown diagnostic knowledge ${knowledgeId}`
        );
      }
      return {
        knowledgeId: record.knowledgeId,
        version: record.version,
        approvedContentSha256: record.approval?.approvedContentSha256 ?? null,
      };
    }
  );
  for (const item of diagnosticKnowledge) {
    requireString(item.version, 'originatingRce diagnostic knowledge version');
    requireSha256(
      item.approvedContentSha256,
      'originatingRce diagnostic knowledge approvedContentSha256'
    );
  }
  return {
    artifactKind,
    artifactId,
    stepId,
    responseRef: JSON.parse(JSON.stringify(exploration.responseEvidenceRef)),
    checkId: check.checkId,
    diagnosticKnowledge,
    evidenceGapRefs: JSON.parse(
      JSON.stringify(check.support?.evidenceGapRefs ?? [])
    ),
  };
}

async function findAncestorContinuationState(
  rootState,
  predecessorState,
  continuationId
) {
  let state = predecessorState;
  while (state) {
    if (state.artifact.continuation.id === continuationId) return state;
    const predecessor = state.artifact.lineage.predecessorContinuation;
    if (predecessor === null) break;
    state = await loadContinuation(
      continuationPath(rootState, predecessor.continuationId)
    );
  }
  throw new Error('originatingRce continuation artifact is not in predecessor lineage');
}

export async function validateOriginatingRceProvenance({
  rootState,
  predecessorState,
  trigger,
  originatingRce,
}) {
  if (trigger !== 'rce_check') return;
  if (predecessorState) {
    await verifyContinuationLineage(rootState, predecessorState);
  }
  const artifactKind = requireString(
    originatingRce.artifactKind,
    'originatingRce.artifactKind'
  );
  const artifactId = requireString(
    originatingRce.artifactId,
    'originatingRce.artifactId'
  );
  const checkId = requireString(originatingRce.checkId, 'originatingRce.checkId');
  let sourceArtifact;
  if (artifactKind === 'investigation') {
    if (artifactId !== rootState.artifact.investigation.id) {
      throw new Error('originatingRce investigation identity does not match the root');
    }
    sourceArtifact = rootState.artifact;
  } else if (artifactKind === 'continuation') {
    if (!predecessorState) {
      throw new Error('first continuation cannot cite a continuation RCE source');
    }
    const ancestor = await findAncestorContinuationState(
      rootState,
      predecessorState,
      artifactId
    );
    await verifyContinuationLineage(rootState, ancestor);
    const phase = assertLegalContinuationPhase(ancestor.artifact);
    if (phase.phase !== CONTINUATION_PHASE_FINALIZED) {
      throw new Error('originatingRce continuation source must be finalized');
    }
    sourceArtifact = ancestor.artifact;
  } else {
    throw new Error('originatingRce.artifactKind must be investigation or continuation');
  }

  const expected = canonicalOriginatingRceProvenance({
    artifact: sourceArtifact,
    artifactKind,
    artifactId,
    checkId,
  });
  if (!isDeepStrictEqual(originatingRce, expected)) {
    throw new Error(
      'originatingRce must exactly match persisted response, check, knowledge, and evidence-gap provenance'
    );
  }
}

export async function createContinuation({
  investigationPath,
  predecessorContinuationId = null,
  trigger = 'cse_selected',
  targetScopes,
  evidenceSubject,
  requestedEvidenceAction,
  originatingRce = null,
  now = new Date(),
}) {
  const rootState = await loadFinalizedV3Investigation(investigationPath);
  const rootHash = await assertRootSnapshotCurrent(rootState);

  validateContinuationAuthoringSpecShape({
    trigger,
    targetScopes,
    evidenceSubject,
    requestedEvidenceAction,
    originatingRce,
  });

  let predecessor = null;
  let predecessorState = null;
  let ordinal = 1;
  if (predecessorContinuationId) {
    predecessorState = await loadContinuation(
      continuationPath(rootState, predecessorContinuationId)
    );
    await verifyContinuationLineage(rootState, predecessorState);
    const predecessorPhase = assertLegalContinuationPhase(predecessorState.artifact);
    if (predecessorPhase.phase !== CONTINUATION_PHASE_FINALIZED) {
      throw new Error('only a finalized continuation may receive a successor');
    }
    const { validateFinalizedContinuationSemantics } = await import(
      './continuation-lifecycle.mjs'
    );
    await validateFinalizedContinuationSemantics({
      rootState,
      continuationState: predecessorState,
      validateAncestors: true,
    });
    predecessor = {
      continuationId: predecessorContinuationId,
      finalizedArtifactSha256: sha256Text(predecessorState.raw),
    };
    ordinal = predecessorState.artifact.continuation.ordinal + 1;
  }

  if (
    requestedEvidenceAction.mode === 'external_response_body' &&
    requestedEvidenceAction.requestRef?.artifactKind === 'request_admission'
  ) {
    const { validateRequestAdmissionReference } = await import(
      './request-admission.mjs'
    );
    await validateRequestAdmissionReference({
      rootState,
      requestRef: requestedEvidenceAction.requestRef,
    });
  }

  await validateOriginatingRceProvenance({
    rootState,
    predecessorState,
    trigger,
    originatingRce,
  });

  // The successor slot is permanent, so the root is rechecked immediately
  // before it is reserved rather than only when this call began.
  await assertRootSnapshotCurrent(rootState);
  const id = randomUUID();
  const slotPath = await acquireSuccessorSlot(
    rootState,
    predecessorContinuationId,
    id,
    now
  );
  const filePath = continuationPath(rootState, id);
  const timestamp = isoNow(now);
  const artifact = {
    schemaVersion: CONTINUATION_SCHEMA_VERSION,
    kind: CONTINUATION_KIND,
    continuationContractVersion: CONTINUATION_CONTRACT_VERSION,
    continuation: {
      id,
      ordinal,
      createdAt: timestamp,
      updatedAt: timestamp,
      terminalState: null,
    },
    lineage: {
      rootInvestigation: {
        investigationId: rootState.artifact.investigation.id,
        timelineContractVersion:
          OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
        finalizedArtifactSha256: rootHash,
      },
      predecessorContinuation: predecessor,
    },
    context: sanitizeForPersistence({
      trigger,
      targetScopes,
      evidenceSubject,
      requestedEvidenceAction,
      originatingRce,
    }),
    timeline: [],
  };
  appendContinuationStep(artifact, {
    id: CONTINUATION_INTAKE_STEP_ID,
    status: 'completed',
    reason: 'One bounded continuation evidence action was explicitly opened',
    inputs: artifact.context,
    provenance: {
      component: 'scripts/continuation.mjs',
      successorCreation: 'atomic_exclusive_slot_v1',
    },
    result: {
      continuationId: id,
      ordinal,
    },
    completedAt: timestamp,
  });

  try {
    await saveContinuation(filePath, artifact, { now });
  } catch (error) {
    await rm(slotPath, { force: true }).catch(() => {});
    throw error;
  }

  return { rootState, artifact, filePath };
}
