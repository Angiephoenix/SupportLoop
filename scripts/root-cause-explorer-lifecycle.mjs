// scripts/root-cause-explorer-lifecycle.mjs
//
// Canonical persistence and replay boundary for Root Cause Explorer.
//
// New exploration consumes only Response Body evidence already owned by a
// successful re-run Timeline step and only active diagnostic knowledge loaded
// from the fixed repository registry. Historical replay uses the exact
// persisted knowledge ID and version selectors. It never substitutes current
// active knowledge, reruns a search, collects an external body, or changes the
// persisted Timeline step.

import { isDeepStrictEqual } from 'node:util';

import {
  recordTimelineStep,
  TIMELINE_STATUS_COMPLETED,
  TIMELINE_STATUS_SKIPPED,
} from './investigation.mjs';
import {
  loadRepositoryDiagnosticKnowledgeRegistry,
  REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID,
  resolveRepositoryDiagnosticKnowledgeVersion,
} from './diagnostic-knowledge-registry.mjs';
import {
  assertValidResponseBodyEvidence,
  referenceRerunResponseBody,
  RESPONSE_BODY_SOURCE_RERUN_TIMELINE,
} from './response-body-evidence.mjs';
import {
  assertValidRootCauseExplorerResult,
  exploreRootCause,
  OUTCOME_BRANCHES_IDENTIFIED,
  OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE,
  validateApprovedDiagnosticKnowledge,
} from './root-cause-explorer.mjs';
import {
  SOURCE_CACHE,
  SOURCE_FIXTURE,
  SOURCE_LIVE,
  STATE_RERAN,
} from './rerun.mjs';

export const ROOT_CAUSE_EXPLORER_STEP_ID = 'root_cause_explorer';
export const ROOT_CAUSE_EXPLORER_TIMELINE_SCHEMA_VERSION = 1;
export const ROOT_CAUSE_EXPLORER_TIMELINE_RESULT_KIND =
  'root_cause_explorer_timeline_result';
export const ROOT_CAUSE_EXPLORER_SELECTION_BASIS =
  'active_at_execution';
export const ROOT_CAUSE_EXPLORER_REPLAY_POLICY =
  'exact_persisted_evidence_and_knowledge_versions';
export const NO_RERUN_RESPONSE_BODY_EVIDENCE_REASON =
  'No successful rerun-owned Response Body evidence was available for Root Cause Explorer';

const RERUN_STEP_IDS = [
  'reported_search_rerun',
  'customer_search_rerun',
];
const INPUT_KEYS = [
  'responseBodyEvidence',
  'diagnosticKnowledgeSelection',
];
const REGISTRY_SELECTION_KEYS = [
  'registryId',
  'selectionBasis',
  'selectedKnowledge',
];
const SELECTED_KNOWLEDGE_KEYS = [
  'knowledgeId',
  'version',
  'approvedContentSha256',
  'lifecycleStateAtExecution',
];
const PROVENANCE_KEYS = ['component', 'replayPolicy'];
const RESULT_KEYS = ['schemaVersion', 'kind', 'explorations', 'summary'];
const SUMMARY_KEYS = [
  'responseEvidenceCount',
  'branchesIdentifiedCount',
  'insufficientDiagnosticEvidenceCount',
  'diagnosticBranchCount',
  'discriminatingCheckCount',
];

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a plain object`);
  }
}

function assertAllowedKeys(value, allowedKeys, label) {
  const allowed = new Set(allowedKeys);
  const unsupported = Object.keys(value).filter((key) => !allowed.has(key));
  if (unsupported.length > 0) {
    throw new Error(
      `${label} contains unsupported field(s): ${unsupported.sort().join(', ')}`
    );
  }
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireVersion(value, label) {
  const version = requireNonEmptyString(value, label);
  if (!/^[1-9][0-9]*$/.test(version)) {
    throw new Error(`${label} must be a positive integer string`);
  }
  return version;
}

function requireSha256(value, label) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256`);
  }
  return value;
}

function requireNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function responseReferenceKey(reference) {
  return `${reference.responseOwnerStepId}\u0000${reference.cacheKey}`;
}

function responseOwnerReference(step) {
  if (!isPlainObject(step?.result) || step.result.state !== STATE_RERAN) {
    return null;
  }

  if (hasOwn(step.result, 'storedResponseReference')) {
    const stored = step.result.storedResponseReference;
    assertPlainObject(stored, `${step.id}.result.storedResponseReference`);
    if (stored.cacheKey !== step.result.cacheKey) {
      throw new Error(
        `${step.id} stored response reference must preserve its re-run cache key`
      );
    }
    return {
      responseOwnerStepId: requireNonEmptyString(
        stored.stepId,
        `${step.id}.result.storedResponseReference.stepId`
      ),
      cacheKey: requireNonEmptyString(
        stored.cacheKey,
        `${step.id}.result.storedResponseReference.cacheKey`
      ),
    };
  }

  return {
    responseOwnerStepId: step.id,
    cacheKey: requireNonEmptyString(
      step.result.cacheKey,
      `${step.id}.result.cacheKey`
    ),
  };
}

// Returns one evidence value for each distinct response owner. Same-cache
// request roles remain one response identity, while distinct cache keys remain
// distinct. The returned evidence values reference bodies in the Timeline and
// never copy those bodies.
export function collectOwnedRerunResponseBodyEvidence(timeline) {
  if (!Array.isArray(timeline)) {
    throw new Error('Timeline must be an array');
  }

  const evidence = [];
  const seen = new Set();
  for (const stepId of RERUN_STEP_IDS) {
    const matches = timeline.filter(
      (step) => isPlainObject(step) && step.id === stepId
    );
    if (matches.length !== 1) {
      throw new Error(
        `Root Cause Explorer requires exactly one ${stepId} Timeline step`
      );
    }

    const ownerReference = responseOwnerReference(matches[0]);
    if (!ownerReference) continue;
    const key = responseReferenceKey(ownerReference);
    if (seen.has(key)) continue;
    seen.add(key);
    evidence.push(referenceRerunResponseBody(timeline, ownerReference));
  }

  return evidence;
}

function normalizeSelectedKnowledge(value, label) {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  const normalized = value.map((selection, index) => {
    const itemLabel = `${label}[${index}]`;
    assertPlainObject(selection, itemLabel);
    assertAllowedKeys(selection, SELECTED_KNOWLEDGE_KEYS, itemLabel);
    if (selection.lifecycleStateAtExecution !== 'active') {
      throw new Error(
        `${itemLabel}.lifecycleStateAtExecution must be active`
      );
    }
    return {
      knowledgeId: requireNonEmptyString(
        selection.knowledgeId,
        `${itemLabel}.knowledgeId`
      ),
      version: requireVersion(selection.version, `${itemLabel}.version`),
      approvedContentSha256: requireSha256(
        selection.approvedContentSha256,
        `${itemLabel}.approvedContentSha256`
      ),
      lifecycleStateAtExecution: 'active',
    };
  });

  const keys = normalized.map(
    (selection) => `${selection.knowledgeId}:${selection.version}`
  );
  if (new Set(keys).size !== keys.length) {
    throw new Error(`${label} must not contain duplicate knowledge versions`);
  }
  const sorted = [...normalized].sort((left, right) =>
    `${left.knowledgeId}:${left.version}`.localeCompare(
      `${right.knowledgeId}:${right.version}`
    )
  );
  if (!isDeepStrictEqual(normalized, sorted)) {
    throw new Error(`${label} must use canonical knowledge-version order`);
  }
  return normalized;
}

function normalizeRegistrySelection(value) {
  assertPlainObject(value, 'Root Cause Explorer knowledge selection');
  assertAllowedKeys(
    value,
    REGISTRY_SELECTION_KEYS,
    'Root Cause Explorer knowledge selection'
  );
  if (value.registryId !== REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID) {
    throw new Error(
      `Root Cause Explorer knowledge selection.registryId must be ${REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID}`
    );
  }
  if (value.selectionBasis !== ROOT_CAUSE_EXPLORER_SELECTION_BASIS) {
    throw new Error(
      `Root Cause Explorer knowledge selection.selectionBasis must be ${ROOT_CAUSE_EXPLORER_SELECTION_BASIS}`
    );
  }
  return {
    registryId: value.registryId,
    selectionBasis: value.selectionBasis,
    selectedKnowledge: normalizeSelectedKnowledge(
      value.selectedKnowledge,
      'Root Cause Explorer knowledge selection.selectedKnowledge'
    ),
  };
}

function normalizeTrustedRegistryForNewRun(value) {
  assertPlainObject(value, 'trusted diagnostic knowledge registry');
  assertAllowedKeys(
    value,
    [
      'registryId',
      'registryVersion',
      'policyVersion',
      'registryContentSha256',
      'approvedKnowledge',
    ],
    'trusted diagnostic knowledge registry'
  );
  if (!Array.isArray(value.approvedKnowledge)) {
    throw new Error(
      'trusted diagnostic knowledge registry.approvedKnowledge must be an array'
    );
  }
  if (value.registryId !== REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID) {
    throw new Error(
      `trusted diagnostic knowledge registry.registryId must be ${REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID}`
    );
  }
  requireVersion(
    value.registryVersion,
    'trusted diagnostic knowledge registry.registryVersion'
  );
  requireVersion(
    value.policyVersion,
    'trusted diagnostic knowledge registry.policyVersion'
  );
  requireSha256(
    value.registryContentSha256,
    'trusted diagnostic knowledge registry.registryContentSha256'
  );
  const approvedKnowledge = value.approvedKnowledge
    .map((record) => cloneJson(validateApprovedDiagnosticKnowledge(record)))
    .sort((left, right) =>
      `${left.knowledgeId}:${left.version}`.localeCompare(
        `${right.knowledgeId}:${right.version}`
      )
    );
  const recordKeys = approvedKnowledge.map(
    (record) => `${record.knowledgeId}:${record.version}`
  );
  if (new Set(recordKeys).size !== recordKeys.length) {
    throw new Error(
      'trusted diagnostic knowledge registry contains duplicate active knowledge versions'
    );
  }

  const knowledgeSelection = normalizeRegistrySelection({
    registryId: value.registryId,
    selectionBasis: ROOT_CAUSE_EXPLORER_SELECTION_BASIS,
    selectedKnowledge: approvedKnowledge.map((record) => ({
      knowledgeId: record.knowledgeId,
      version: record.version,
      approvedContentSha256: record.approval.approvedContentSha256,
      lifecycleStateAtExecution: 'active',
    })),
  });

  return { knowledgeSelection, approvedKnowledge };
}

function resultSummary(explorations) {
  return {
    responseEvidenceCount: explorations.length,
    branchesIdentifiedCount: explorations.filter(
      (result) => result.outcome === OUTCOME_BRANCHES_IDENTIFIED
    ).length,
    insufficientDiagnosticEvidenceCount: explorations.filter(
      (result) =>
        result.outcome === OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
    ).length,
    diagnosticBranchCount: explorations.reduce(
      (count, result) => count + result.diagnosticBranches.length,
      0
    ),
    discriminatingCheckCount: explorations.reduce(
      (count, result) => count + result.discriminatingChecks.length,
      0
    ),
  };
}

function completedReason(responseCount, knowledgeCount) {
  return `Root Cause Explorer evaluated ${responseCount} already-owned rerun Response Body evidence value(s) against ${knowledgeCount} active repository-governed diagnostic knowledge record(s)`;
}

function buildCompletedResult(timeline, evidence, trustedRegistry) {
  const { knowledgeSelection, approvedKnowledge } =
    normalizeTrustedRegistryForNewRun(trustedRegistry);
  const explorations = evidence.map((responseBodyEvidence) =>
    exploreRootCause({
      responseBodyEvidence,
      timeline,
      approvedKnowledge,
    })
  );

  return {
    status: TIMELINE_STATUS_COMPLETED,
    reason: completedReason(evidence.length, approvedKnowledge.length),
    inputs: {
      responseBodyEvidence: cloneJson(evidence),
      diagnosticKnowledgeSelection: knowledgeSelection,
    },
    provenance: {
      component: 'scripts/root-cause-explorer-lifecycle.mjs',
      replayPolicy: ROOT_CAUSE_EXPLORER_REPLAY_POLICY,
    },
    result: {
      schemaVersion: ROOT_CAUSE_EXPLORER_TIMELINE_SCHEMA_VERSION,
      kind: ROOT_CAUSE_EXPLORER_TIMELINE_RESULT_KIND,
      explorations,
      summary: resultSummary(explorations),
    },
  };
}

function buildSkippedStep() {
  return {
    status: TIMELINE_STATUS_SKIPPED,
    reason: NO_RERUN_RESPONSE_BODY_EVIDENCE_REASON,
    inputs: {
      responseBodyEvidence: [],
      diagnosticKnowledgeSelection: null,
    },
    provenance: {
      component: 'scripts/root-cause-explorer-lifecycle.mjs',
      replayPolicy: ROOT_CAUSE_EXPLORER_REPLAY_POLICY,
    },
    result: null,
  };
}

function buildStepWithTrustedRegistry(timeline, trustedRegistry) {
  const evidence = collectOwnedRerunResponseBodyEvidence(timeline);
  if (evidence.length === 0) return buildSkippedStep();
  return buildCompletedResult(timeline, evidence, trustedRegistry);
}

// Production new-run orchestration has no caller-selected registry path or
// knowledge injection point. The fixed Slice 10 loader is the only source.
export function buildRootCauseExplorerTimelineStep(timeline) {
  const evidence = collectOwnedRerunResponseBodyEvidence(timeline);
  if (evidence.length === 0) return buildSkippedStep();
  return buildCompletedResult(
    timeline,
    evidence,
    loadRepositoryDiagnosticKnowledgeRegistry()
  );
}

// This helper supports review fixtures only. Supplying a compiled object here
// does not establish repository trust. Live orchestration must call the
// no-argument production builder above.
export function buildRootCauseExplorerTimelineStepForReview(
  timeline,
  trustedRegistry
) {
  return buildStepWithTrustedRegistry(timeline, trustedRegistry);
}

function normalizeInputs(value) {
  assertPlainObject(value, 'root_cause_explorer.inputs');
  assertAllowedKeys(value, INPUT_KEYS, 'root_cause_explorer.inputs');
  if (!Array.isArray(value.responseBodyEvidence)) {
    throw new Error(
      'root_cause_explorer.inputs.responseBodyEvidence must be an array'
    );
  }
  const evidence = value.responseBodyEvidence.map((item) => {
    assertValidResponseBodyEvidence(item);
    if (
      item.responseEvidenceRef.source !==
      RESPONSE_BODY_SOURCE_RERUN_TIMELINE
    ) {
      throw new Error(
        'root_cause_explorer may persist only rerun-owned Response Body evidence'
      );
    }
    return cloneJson(item);
  });
  return {
    responseBodyEvidence: evidence,
    diagnosticKnowledgeSelection:
      value.diagnosticKnowledgeSelection === null
        ? null
        : normalizeRegistrySelection(value.diagnosticKnowledgeSelection),
  };
}

function assertProvenance(value) {
  assertPlainObject(value, 'root_cause_explorer.provenance');
  assertAllowedKeys(value, PROVENANCE_KEYS, 'root_cause_explorer.provenance');
  if (value.component !== 'scripts/root-cause-explorer-lifecycle.mjs') {
    throw new Error(
      'root_cause_explorer.provenance.component must identify the canonical lifecycle boundary'
    );
  }
  if (value.replayPolicy !== ROOT_CAUSE_EXPLORER_REPLAY_POLICY) {
    throw new Error(
      `root_cause_explorer.provenance.replayPolicy must be ${ROOT_CAUSE_EXPLORER_REPLAY_POLICY}`
    );
  }
}

function assertSummary(value, expected) {
  assertPlainObject(value, 'root_cause_explorer.result.summary');
  assertAllowedKeys(value, SUMMARY_KEYS, 'root_cause_explorer.result.summary');
  for (const key of SUMMARY_KEYS) {
    requireNonNegativeInteger(
      value[key],
      `root_cause_explorer.result.summary.${key}`
    );
  }
  if (!isDeepStrictEqual(value, expected)) {
    throw new Error(
      'root_cause_explorer result summary does not match its explorations'
    );
  }
}

function assertResultEnvelope(value) {
  assertPlainObject(value, 'root_cause_explorer.result');
  assertAllowedKeys(value, RESULT_KEYS, 'root_cause_explorer.result');
  if (
    value.schemaVersion !== ROOT_CAUSE_EXPLORER_TIMELINE_SCHEMA_VERSION
  ) {
    throw new Error(
      `root_cause_explorer.result.schemaVersion must be ${ROOT_CAUSE_EXPLORER_TIMELINE_SCHEMA_VERSION}`
    );
  }
  if (value.kind !== ROOT_CAUSE_EXPLORER_TIMELINE_RESULT_KIND) {
    throw new Error(
      `root_cause_explorer.result.kind must be ${ROOT_CAUSE_EXPLORER_TIMELINE_RESULT_KIND}`
    );
  }
  if (!Array.isArray(value.explorations) || value.explorations.length === 0) {
    throw new Error(
      'root_cause_explorer.result.explorations must be a non-empty array'
    );
  }
  assertSummary(value.summary, resultSummary(value.explorations));
}

function normalizeResolvedKnowledge(value, selection) {
  assertPlainObject(value, 'resolved historical diagnostic knowledge');
  const approvedKnowledge = cloneJson(
    validateApprovedDiagnosticKnowledge(value.approvedKnowledge)
  );
  if (
    approvedKnowledge.knowledgeId !== selection.knowledgeId ||
    approvedKnowledge.version !== selection.version
  ) {
    throw new Error(
      `historical replay did not resolve exact diagnostic knowledge ${selection.knowledgeId}:${selection.version}`
    );
  }
  if (
    approvedKnowledge.approval.approvedContentSha256 !==
    selection.approvedContentSha256
  ) {
    throw new Error(
      `historical diagnostic knowledge ${selection.knowledgeId}:${selection.version} no longer matches its persisted approval digest`
    );
  }
  if (value.registryId !== REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID) {
    throw new Error(
      'historical diagnostic knowledge did not resolve from the repository registry'
    );
  }
  assertPlainObject(value.lifecycle, 'resolved historical knowledge lifecycle');
  const lifecycleState = requireNonEmptyString(
    value.lifecycle.state,
    'resolved historical knowledge lifecycle.state'
  );
  if (!['active', 'retired', 'revoked'].includes(lifecycleState)) {
    throw new Error(
      'resolved historical knowledge lifecycle.state is not recognized'
    );
  }
  const eligible = value.eligibleForNewExploration;
  if (typeof eligible !== 'boolean') {
    throw new Error(
      'resolved historical knowledge eligibleForNewExploration must be boolean'
    );
  }
  if ((lifecycleState === 'active') !== eligible) {
    throw new Error(
      'resolved historical knowledge lifecycle and active eligibility disagree'
    );
  }
  if (
    (lifecycleState === 'active' && value.lifecycle.terminalDecision !== null) ||
    (lifecycleState !== 'active' && !isPlainObject(value.lifecycle.terminalDecision))
  ) {
    throw new Error(
      'resolved historical knowledge terminal decision does not match its lifecycle state'
    );
  }
  return {
    approvedKnowledge,
    replayProvenance: {
      knowledgeId: selection.knowledgeId,
      version: selection.version,
      lifecycleStateAtExecution: selection.lifecycleStateAtExecution,
      currentLifecycleState: lifecycleState,
      terminalDecision: cloneJson(value.lifecycle.terminalDecision),
      eligibleForNewExploration: eligible,
    },
  };
}

function assertStepWithResolver(timeline, step, resolveKnowledgeVersion) {
  assertPlainObject(step, 'root_cause_explorer Timeline step');
  if (step.id !== ROOT_CAUSE_EXPLORER_STEP_ID) {
    throw new Error(
      `Root Cause Explorer Timeline step.id must be ${ROOT_CAUSE_EXPLORER_STEP_ID}`
    );
  }
  const inputs = normalizeInputs(step.inputs);
  assertProvenance(step.provenance);

  const expectedEvidence = collectOwnedRerunResponseBodyEvidence(timeline);
  if (!isDeepStrictEqual(inputs.responseBodyEvidence, expectedEvidence)) {
    throw new Error(
      'root_cause_explorer persisted Response Body evidence does not match the exact rerun-owned evidence identities'
    );
  }

  if (expectedEvidence.length === 0) {
    if (
      step.status !== TIMELINE_STATUS_SKIPPED ||
      step.reason !== NO_RERUN_RESPONSE_BODY_EVIDENCE_REASON ||
      inputs.diagnosticKnowledgeSelection !== null ||
      step.result !== null
    ) {
      throw new Error(
        'root_cause_explorer must be factually skipped when no rerun-owned Response Body evidence exists'
      );
    }
    return {
      status: TIMELINE_STATUS_SKIPPED,
      result: null,
      historicalKnowledge: [],
    };
  }

  if (step.status !== TIMELINE_STATUS_COMPLETED) {
    throw new Error(
      'root_cause_explorer must be completed when rerun-owned Response Body evidence exists'
    );
  }
  if (inputs.diagnosticKnowledgeSelection === null) {
    throw new Error(
      'completed root_cause_explorer inputs require a diagnostic knowledge selection'
    );
  }
  assertResultEnvelope(step.result);

  const selected = inputs.diagnosticKnowledgeSelection.selectedKnowledge;
  if (step.reason !== completedReason(expectedEvidence.length, selected.length)) {
    throw new Error(
      'root_cause_explorer.reason does not match its persisted evidence and knowledge counts'
    );
  }

  const resolved = selected.map((selection) =>
    normalizeResolvedKnowledge(
      resolveKnowledgeVersion({
        knowledgeId: selection.knowledgeId,
        version: selection.version,
      }),
      selection
    )
  );
  const approvedKnowledge = resolved.map((entry) => entry.approvedKnowledge);

  if (step.result.explorations.length !== expectedEvidence.length) {
    throw new Error(
      'root_cause_explorer must persist exactly one exploration per distinct rerun-owned response'
    );
  }
  for (let index = 0; index < expectedEvidence.length; index += 1) {
    assertValidRootCauseExplorerResult(step.result.explorations[index], {
      responseBodyEvidence: inputs.responseBodyEvidence[index],
      timeline,
      approvedKnowledge,
    });
  }
  assertSummary(
    step.result.summary,
    resultSummary(step.result.explorations)
  );

  return {
    status: TIMELINE_STATUS_COMPLETED,
    result: step.result,
    historicalKnowledge: resolved.map((entry) => entry.replayProvenance),
  };
}

// Production validation and replay always resolve historical knowledge from
// the fixed Slice 10 registry. An empty historical selection intentionally
// performs no active-registry substitution.
export function assertValidRootCauseExplorerTimelineStep(timeline, step) {
  return assertStepWithResolver(
    timeline,
    step,
    resolveRepositoryDiagnosticKnowledgeVersion
  );
}

// Review-only helper for lifecycle fixtures that exercise terminal knowledge
// states without modifying the committed registry. It does not establish a
// live trust source.
export function assertValidRootCauseExplorerTimelineStepForReview(
  timeline,
  step,
  resolveKnowledgeVersion
) {
  if (typeof resolveKnowledgeVersion !== 'function') {
    throw new Error('review knowledge resolver must be a function');
  }
  return assertStepWithResolver(timeline, step, resolveKnowledgeVersion);
}

export async function recordRootCauseExplorerTimelineStep(
  investigationState
) {
  assertPlainObject(investigationState, 'investigation state');
  if (!isPlainObject(investigationState.artifact)) {
    throw new Error('investigation state.artifact must be a plain object');
  }
  const {
    assertLegalVerdictTimelinePhase,
    VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER,
  } = await import('./verdict-timeline.mjs');
  const phaseState = assertLegalVerdictTimelinePhase(
    investigationState.artifact
  );
  if (
    phaseState.phase !== VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER
  ) {
    throw new Error(
      `Root Cause Explorer persistence requires ${VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER} phase; current phase is ${phaseState.phase}`
    );
  }

  const timeline = investigationState.artifact.timeline;
  const step = buildRootCauseExplorerTimelineStep(timeline);
  return recordTimelineStep(
    investigationState.filePath,
    investigationState.artifact,
    {
      id: ROOT_CAUSE_EXPLORER_STEP_ID,
      ...step,
    }
  );
}

const MAX_RENDERED_FACT_CHARACTERS = 500;

function boundedDisplay(value) {
  const text = String(value);
  if (text.length <= MAX_RENDERED_FACT_CHARACTERS) return text;
  return `${text.slice(0, MAX_RENDERED_FACT_CHARACTERS)}… [display truncated; exact fact remains persisted]`;
}

function renderLocator(locator) {
  if (locator?.kind === 'json_pointer') {
    return `JSON Pointer ${locator.pointer}`;
  }
  if (locator?.kind === 'utf8_byte_range') {
    return `UTF-8 bytes ${locator.startByte}-${locator.endByte}`;
  }
  if (locator?.kind === 'whole_body') return 'whole response body';
  return 'unknown locator';
}

function renderObservedValue(observedValue) {
  if (observedValue?.kind === 'json_value') {
    return boundedDisplay(observedValue.exactJson);
  }
  if (observedValue?.kind === 'text') {
    return boundedDisplay(JSON.stringify(observedValue.text));
  }
  return '(unavailable)';
}

function renderResponseEvidenceRef(reference) {
  if (reference?.source === 'rerun_timeline') {
    return `${reference.responseOwnerStepId} | cache ${reference.cacheKey}`;
  }
  if (reference?.source === 'external') {
    return `external evidence ${reference.evidenceId}`;
  }
  return 'unknown response evidence';
}

function renderedFreshness(servedFrom) {
  if (servedFrom === SOURCE_LIVE) return 'live response';
  if (servedFrom === SOURCE_CACHE) return 'fresh local cache';
  if (servedFrom === `${SOURCE_CACHE} (stale)`) {
    return 'stale local cache; historical limitation applies';
  }
  if (servedFrom === SOURCE_FIXTURE) {
    return 'committed fixture; test or demo provenance only';
  }
  return 'unknown freshness';
}

function evidenceForRenderedExploration(step, exploration) {
  const expected = responseReferenceKey(exploration.responseEvidenceRef);
  const matches = step.inputs.responseBodyEvidence.filter(
    (evidence) =>
      responseReferenceKey(evidence.responseEvidenceRef) === expected
  );
  if (matches.length !== 1) {
    throw new Error(
      'Root Cause Explorer rendering requires one persisted evidence value per exploration'
    );
  }
  return matches[0];
}

function renderRequestBinding(binding) {
  const reference = binding.requestReference;
  if (!reference) return binding.status;
  return `${binding.status} | ${reference.timelineStepId} | cache ${reference.cacheKey}`;
}

function printExplorationProvenance(step, exploration) {
  const evidence = evidenceForRenderedExploration(step, exploration);
  const provenance = evidence.provenance;
  const completeness =
    evidence.representation.truncation.sourceCompleteness;
  console.log('Evidence provenance:');
  console.log(
    `- source: ${provenance.origin.servedFrom ?? 'unknown'} | ${renderedFreshness(provenance.origin.servedFrom)}`
  );
  console.log(
    `- received: ${provenance.receivedAt} | captured: ${provenance.capturedAt ?? 'unknown'} (${provenance.captureTimeBasis})`
  );
  console.log(
    `- request binding: ${renderRequestBinding(provenance.requestBinding)}`
  );
  console.log(
    `- source completeness: ${completeness.status} (${completeness.basis})`
  );

  console.log('Diagnostic knowledge provenance:');
  if (exploration.diagnosticKnowledge.length === 0) {
    console.log('- none');
    return;
  }
  for (const knowledge of exploration.diagnosticKnowledge) {
    console.log(
      `- ${knowledge.knowledgeId}:${knowledge.version} | ${knowledge.source.kind} ${knowledge.source.reference} | approved ${knowledge.approval.approvedAt} by ${knowledge.approval.approvedBy}`
    );
  }
}

export function printRootCauseExplorerTimelineResult(step) {
  console.log('\n=== ROOT CAUSE EXPLORER ===\n');
  if (step.status === TIMELINE_STATUS_SKIPPED) {
    console.log(step.reason);
    return;
  }

  const summary = step.result.summary;
  console.log(
    `Response evidence values: ${summary.responseEvidenceCount}`
  );
  console.log(
    `Branches identified: ${summary.diagnosticBranchCount}`
  );
  console.log(
    `Discriminating checks: ${summary.discriminatingCheckCount}`
  );
  if (summary.branchesIdentifiedCount === 0) {
    console.log(
      `Outcome: ${OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE}`
    );
  } else {
    console.log(`Outcome: ${OUTCOME_BRANCHES_IDENTIFIED}`);
  }

  for (const [index, exploration] of step.result.explorations.entries()) {
    console.log(`\nResponse evidence ${index + 1}: ${renderResponseEvidenceRef(exploration.responseEvidenceRef)}`);
    console.log(`Outcome: ${exploration.outcome}`);
    printExplorationProvenance(step, exploration);

    console.log('Observable facts:');
    if (exploration.observableFacts.length === 0) {
      console.log('- none');
    } else {
      for (const fact of exploration.observableFacts) {
        console.log(
          `- ${fact.factId} | ${renderLocator(fact.locator)} | ${renderObservedValue(fact.observedValue)}`
        );
      }
    }

    console.log('Evidence gaps:');
    if (exploration.evidenceGaps.length === 0) {
      console.log('- none');
    } else {
      for (const gap of exploration.evidenceGaps) {
        console.log(
          `- ${gap.gapId} | ${renderLocator(gap.locator)} | ${gap.reason}`
        );
      }
    }

    console.log('Diagnostic branches:');
    if (exploration.diagnosticBranches.length === 0) {
      console.log('- none');
    } else {
      for (const branch of exploration.diagnosticBranches) {
        console.log(`- ${branch.title} (${branch.branchId})`);
        console.log(`  ${branch.description}`);
        console.log(
          `  facts: ${branch.observableFactRefs.join(', ')} | knowledge: ${branch.diagnosticKnowledgeRefs.join(', ')}`
        );
      }
    }

    console.log('Discriminating checks:');
    if (exploration.discriminatingChecks.length === 0) {
      console.log('- none');
    } else {
      for (const check of exploration.discriminatingChecks) {
        console.log(`- ${check.instruction} (${check.checkId})`);
        console.log(
          `  branches: ${check.distinguishesBranchIds.join(', ')} | evidence gaps: ${check.support.evidenceGapRefs.join(', ') || 'none'}`
        );
      }
    }
  }

  console.log('Root Cause Explorer proposes diagnostic branches. The CSE determines the root cause.');
}
