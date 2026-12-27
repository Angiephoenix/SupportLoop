// scripts/verdict-timeline.mjs
//
// Canonical Timeline phase validation for Verdict orchestration.
//
// The validator recognizes only legal ordered prefixes of the Stage 1
// Timeline. It does not collect evidence, create relevance judgments, infer
// classifications, write the investigation, or produce downstream guidance.

import {
  LEGACY_TIMELINE_CONTRACT_VERSION,
  OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
  ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
  TIMELINE_STATUS_COMPLETED,
  TIMELINE_STATUS_FAILED,
  TIMELINE_STATUS_SKIPPED,
} from './investigation.mjs';
import {
  STATE_RERAN,
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
  STATE_FAILED,
} from './rerun.mjs';
import {
  assemblePlaygroundObservations,
  assertValidPlaygroundEvidenceRelevanceResult,
} from './playground-evidence-relevance.mjs';
import {
  assertValidRootCauseExplorerTimelineStep,
  ROOT_CAUSE_EXPLORER_STEP_ID,
} from './root-cause-explorer-lifecycle.mjs';
import { assertEngineCatalogProvenanceShape } from './match.mjs';

export const GUIDED_INTAKE_STEP_ID = 'guided_intake';
export const ISSUE_MATCHING_STEP_ID = 'issue_matching';
export const REPOSITORY_STATE_STEP_ID = 'repository_state';
export const MATCH_CONFIDENCE_STEP_ID = 'match_confidence';
export const REPORTED_RERUN_STEP_ID = 'reported_search_rerun';
export const CUSTOMER_RERUN_STEP_ID = 'customer_search_rerun';
export const REQUEST_COMPARISON_STEP_ID = 'request_comparison';
export const RESPONSE_COMPARISON_STEP_ID = 'response_shape_comparison';
export const PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID =
  'playground_evidence_relevance';
export const NEXT_BEST_ACTION_STEP_ID = 'next_best_action';
export const CUSTOMER_COMMUNICATION_STEP_ID =
  'customer_communication_strategy';

export const NO_MATCH_REASON =
  'No issue matched above the evidence floor';
export const NO_EXECUTABLE_OBSERVATIONS_REASON =
  'No successful Playground re-run observations were available for relevance judgment';

export const VERDICT_PHASE_FRESH_EVIDENCE_COLLECTION =
  'fresh_evidence_collection';
export const VERDICT_PHASE_NO_MATCH_FINALIZING =
  'no_match_finalizing';
export const VERDICT_PHASE_AWAITING_RELEVANCE =
  'awaiting_relevance';
export const VERDICT_PHASE_RELEVANCE_NOT_REQUIRED =
  'relevance_not_required';
export const VERDICT_PHASE_RELEVANCE_COMPLETE =
  'relevance_complete';
export const VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER =
  'awaiting_root_cause_explorer';
export const VERDICT_PHASE_ROOT_CAUSE_EXPLORER_COMPLETE =
  'root_cause_explorer_complete';
export const VERDICT_PHASE_FINALIZED = 'finalized';

const EVIDENCE_AND_RELEVANCE_STEP_IDS = [
  GUIDED_INTAKE_STEP_ID,
  ISSUE_MATCHING_STEP_ID,
  REPOSITORY_STATE_STEP_ID,
  MATCH_CONFIDENCE_STEP_ID,
  REPORTED_RERUN_STEP_ID,
  CUSTOMER_RERUN_STEP_ID,
  REQUEST_COMPARISON_STEP_ID,
  RESPONSE_COMPARISON_STEP_ID,
  PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
];

export const LEGACY_CANONICAL_VERDICT_TIMELINE_STEP_IDS = Object.freeze([
  ...EVIDENCE_AND_RELEVANCE_STEP_IDS,
  NEXT_BEST_ACTION_STEP_ID,
  CUSTOMER_COMMUNICATION_STEP_ID,
]);

export const ROOT_CAUSE_EXPLORER_V2_CANONICAL_VERDICT_TIMELINE_STEP_IDS =
  Object.freeze([
    ...LEGACY_CANONICAL_VERDICT_TIMELINE_STEP_IDS,
    ROOT_CAUSE_EXPLORER_STEP_ID,
  ]);

export const CANONICAL_VERDICT_TIMELINE_STEP_IDS = Object.freeze([
  ...EVIDENCE_AND_RELEVANCE_STEP_IDS,
  ROOT_CAUSE_EXPLORER_STEP_ID,
  NEXT_BEST_ACTION_STEP_ID,
  CUSTOMER_COMMUNICATION_STEP_ID,
]);

const TERMINAL_TIMELINE_STATUSES = new Set([
  TIMELINE_STATUS_COMPLETED,
  TIMELINE_STATUS_SKIPPED,
  TIMELINE_STATUS_FAILED,
]);

const RERUN_STATES = new Set([
  STATE_RERAN,
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
  STATE_FAILED,
]);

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

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function resolveTimelineContractVersion(artifact) {
  const version = artifact.timelineContractVersion;
  if (version === undefined) {
    return LEGACY_TIMELINE_CONTRACT_VERSION;
  }
  if (
    version !== LEGACY_TIMELINE_CONTRACT_VERSION &&
    version !== ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION &&
    version !==
      OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION
  ) {
    throw new Error(`unsupported Timeline contract version: ${version}`);
  }
  return version;
}

function canonicalStepIdsForContract(version) {
  if (version === LEGACY_TIMELINE_CONTRACT_VERSION) {
    return LEGACY_CANONICAL_VERDICT_TIMELINE_STEP_IDS;
  }
  if (version === ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION) {
    return ROOT_CAUSE_EXPLORER_V2_CANONICAL_VERDICT_TIMELINE_STEP_IDS;
  }
  return CANONICAL_VERDICT_TIMELINE_STEP_IDS;
}

function assertTerminalStep(step, index, canonicalStepIds) {
  const label = `investigation artifact.timeline[${index}]`;
  assertPlainObject(step, label);

  const expectedId = canonicalStepIds[index];
  if (step.id !== expectedId) {
    throw new Error(
      `${label}.id must be ${expectedId}; Timeline gaps, duplicates, and reordering are not legal`
    );
  }
  if (step.sequence !== index + 1) {
    throw new Error(`${label}.sequence must be ${index + 1}`);
  }
  if (!TERMINAL_TIMELINE_STATUSES.has(step.status)) {
    throw new Error(`${label}.status is not a terminal Timeline status`);
  }
  requireNonEmptyString(step.reason, `${label}.reason`);
}

function selectedIssueFromMatching(step) {
  if (step.status !== TIMELINE_STATUS_COMPLETED) {
    throw new Error('issue_matching must be completed');
  }
  if (!isPlainObject(step.result)) {
    throw new Error('issue_matching.result must be a plain object');
  }
  if (!Object.prototype.hasOwnProperty.call(step.result, 'selectedIssue')) {
    throw new Error('issue_matching.result.selectedIssue is required');
  }

  const selectedIssue = step.result.selectedIssue;
  if (selectedIssue === null) return null;

  assertPlainObject(selectedIssue, 'issue_matching.result.selectedIssue');
  if (!Number.isInteger(selectedIssue.number) || selectedIssue.number <= 0) {
    throw new Error(
      'issue_matching.result.selectedIssue.number must be a positive integer'
    );
  }

  return selectedIssue;
}

// Engine catalog provenance is optional: artifacts written before it existed
// carry neither record and keep their original meaning. A record that is
// present must have its exact approved shape, issue_matching's record must
// name the corpus already recorded beside it, and when both records exist they
// must name the same vocabulary. fileSha256 may differ, because raw catalog
// files can carry the same vocabulary. Nothing here reads a current catalog or
// reruns matching. An absent record cannot show whether an artifact predates
// this provenance or had it removed, and the records are not authenticated.
function assertOptionalEngineCatalogProvenance(timeline) {
  const intakeProvenance = timeline[0].provenance;
  const intakeCatalog =
    isPlainObject(intakeProvenance) &&
    Object.prototype.hasOwnProperty.call(intakeProvenance, 'engineCatalog')
      ? intakeProvenance.engineCatalog
      : undefined;
  if (intakeCatalog !== undefined) {
    assertEngineCatalogProvenanceShape(
      intakeCatalog,
      'guided_intake',
      'guided_intake.provenance.engineCatalog'
    );
  }

  if (timeline.length < 2) return;
  const matchingProvenance = timeline[1].provenance;
  if (
    !isPlainObject(matchingProvenance) ||
    !Object.prototype.hasOwnProperty.call(matchingProvenance, 'engineCatalog')
  ) {
    return;
  }
  const matchingCatalog = matchingProvenance.engineCatalog;
  assertEngineCatalogProvenanceShape(
    matchingCatalog,
    'issue_matching',
    'issue_matching.provenance.engineCatalog'
  );
  if (matchingCatalog.checkedAgainstCorpusSha256 !== matchingProvenance.corpus?.sha256) {
    throw new Error(
      'issue_matching.provenance.engineCatalog.checkedAgainstCorpusSha256 must equal issue_matching.provenance.corpus.sha256'
    );
  }
  if (
    intakeCatalog !== undefined &&
    (intakeCatalog.engineEntriesSha256 !== matchingCatalog.engineEntriesSha256 ||
      intakeCatalog.engineEntryCount !== matchingCatalog.engineEntryCount)
  ) {
    throw new Error(
      'guided_intake and issue_matching engine catalog provenance name different engine vocabularies'
    );
  }
}

function assertNoMatchPrefix(timeline) {
  for (let index = 2; index < timeline.length; index += 1) {
    const step = timeline[index];
    if (step.status !== TIMELINE_STATUS_SKIPPED) {
      throw new Error(
        `${step.id} must be skipped after issue_matching selected no issue`
      );
    }
    if (step.reason !== NO_MATCH_REASON) {
      throw new Error(
        `${step.id}.reason must preserve the existing no-match reason`
      );
    }
    if (step.result !== null) {
      throw new Error(`${step.id}.result must be null after no match`);
    }
  }
}

function assertCompleted(step, id) {
  if (step.status !== TIMELINE_STATUS_COMPLETED) {
    throw new Error(`${id} must be completed for a matched investigation`);
  }
}

function assertRerunStep(step, { mayBeSkipped }) {
  if (step.status === TIMELINE_STATUS_SKIPPED) {
    if (!mayBeSkipped) {
      throw new Error(`${step.id} cannot be skipped for a matched issue`);
    }
    if (step.result !== null) {
      throw new Error(`${step.id}.result must be null when the step is skipped`);
    }
    return;
  }

  assertPlainObject(step.result, `${step.id}.result`);
  const state = requireNonEmptyString(
    step.result.state,
    `${step.id}.result.state`
  );
  if (!RERUN_STATES.has(state)) {
    throw new Error(`${step.id}.result.state is not recognized`);
  }

  const expectedStatus =
    state === STATE_FAILED
      ? TIMELINE_STATUS_FAILED
      : TIMELINE_STATUS_COMPLETED;
  if (step.status !== expectedStatus) {
    throw new Error(
      `${step.id}.status must be ${expectedStatus} for re-run state ${state}`
    );
  }
}

function assertComparisonStep(step) {
  if (
    step.status !== TIMELINE_STATUS_COMPLETED &&
    step.status !== TIMELINE_STATUS_SKIPPED
  ) {
    throw new Error(`${step.id} must be completed or skipped`);
  }
  if (step.status === TIMELINE_STATUS_SKIPPED && step.result !== null) {
    throw new Error(`${step.id}.result must be null when the step is skipped`);
  }
}

function assertMatchedEvidenceCheckpoint(timeline) {
  assertCompleted(timeline[2], REPOSITORY_STATE_STEP_ID);
  assertCompleted(timeline[3], MATCH_CONFIDENCE_STEP_ID);
  assertRerunStep(timeline[4], { mayBeSkipped: false });
  assertRerunStep(timeline[5], { mayBeSkipped: true });
  assertComparisonStep(timeline[6]);
  assertComparisonStep(timeline[7]);
}

function assertSkippedRelevance(step) {
  if (step.status !== TIMELINE_STATUS_SKIPPED) {
    throw new Error(
      `${PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID} must be skipped when no successful observation exists`
    );
  }
  if (step.reason !== NO_EXECUTABLE_OBSERVATIONS_REASON) {
    throw new Error(
      `${PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID}.reason must state that no successful observation was available`
    );
  }
  if (step.result !== null) {
    throw new Error(
      `${PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID}.result must be null when skipped`
    );
  }
}

function assertCompletedRelevance(step, observations) {
  if (step.status !== TIMELINE_STATUS_COMPLETED) {
    throw new Error(
      `${PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID} must be completed before Verdict can resume`
    );
  }

  assertValidPlaygroundEvidenceRelevanceResult(observations, step.result);
}

function assertPostRelevancePrefix(timeline, timelineContractVersion) {
  if (
    timelineContractVersion ===
    OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION
  ) {
    const rootCauseExplorerStep = timeline[9] ?? null;
    if (rootCauseExplorerStep) {
      assertValidRootCauseExplorerTimelineStep(
        timeline,
        rootCauseExplorerStep
      );
    }
    if (timeline.length >= 11) {
      assertCompleted(timeline[10], NEXT_BEST_ACTION_STEP_ID);
    }
    if (timeline.length >= 12) {
      assertCompleted(timeline[11], CUSTOMER_COMMUNICATION_STEP_ID);
    }
    return rootCauseExplorerStep;
  }

  if (timeline.length >= 10) {
    assertCompleted(timeline[9], NEXT_BEST_ACTION_STEP_ID);
  }
  if (timeline.length >= 11) {
    assertCompleted(timeline[10], CUSTOMER_COMMUNICATION_STEP_ID);
  }

  const rootCauseExplorerStep = timeline[11] ?? null;
  if (rootCauseExplorerStep) {
    assertValidRootCauseExplorerTimelineStep(
      timeline,
      rootCauseExplorerStep
    );
  }
  return rootCauseExplorerStep;
}

// Returns a factual phase description without changing the artifact. Relevance
// semantics remain owned by Slice 1. A completed result containing deferred
// judgments is therefore a valid completed relevance checkpoint.
export function assertLegalVerdictTimelinePhase(artifact) {
  assertPlainObject(artifact, 'investigation artifact');
  if (!Array.isArray(artifact.timeline)) {
    throw new Error('investigation artifact.timeline must be an array');
  }

  const timeline = artifact.timeline;
  const timelineContractVersion = resolveTimelineContractVersion(artifact);
  const canonicalStepIds = canonicalStepIdsForContract(
    timelineContractVersion
  );
  const phaseMetadata = {
    timelineContractVersion,
    canonicalStepIds,
  };
  if (timeline.length === 0) {
    throw new Error('investigation Timeline must contain guided_intake');
  }
  if (timeline.length > canonicalStepIds.length) {
    throw new Error('investigation Timeline contains steps after finalization');
  }

  timeline.forEach((step, index) =>
    assertTerminalStep(step, index, canonicalStepIds)
  );

  if (timeline[0].status !== TIMELINE_STATUS_COMPLETED) {
    throw new Error('guided_intake must be completed');
  }
  assertOptionalEngineCatalogProvenance(timeline);

  if (timeline.length === 1) {
    return {
      ...phaseMetadata,
      phase: VERDICT_PHASE_FRESH_EVIDENCE_COLLECTION,
      matchedIssue: null,
      observations: [],
      relevanceStep: null,
      rootCauseExplorerStep: null,
    };
  }

  const matchedIssue = selectedIssueFromMatching(timeline[1]);
  if (matchedIssue === null) {
    assertNoMatchPrefix(timeline);

    return {
      ...phaseMetadata,
      phase:
        timeline.length === canonicalStepIds.length
          ? VERDICT_PHASE_FINALIZED
          : VERDICT_PHASE_NO_MATCH_FINALIZING,
      matchedIssue: null,
      observations: [],
      relevanceStep:
        timeline.find(
          (step) => step.id === PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID
        ) ?? null,
      rootCauseExplorerStep:
        timeline.find((step) => step.id === ROOT_CAUSE_EXPLORER_STEP_ID) ??
        null,
    };
  }

  if (timeline.length < 8) {
    throw new Error(
      'matched investigation has an incomplete evidence-collection prefix; Verdict will not rerun historical work'
    );
  }

  assertMatchedEvidenceCheckpoint(timeline);
  const observations = assemblePlaygroundObservations(timeline);

  if (timeline.length === 8) {
    return {
      ...phaseMetadata,
      phase:
        observations.length > 0
          ? VERDICT_PHASE_AWAITING_RELEVANCE
          : VERDICT_PHASE_RELEVANCE_NOT_REQUIRED,
      matchedIssue,
      observations,
      relevanceStep: null,
      rootCauseExplorerStep: null,
    };
  }

  const relevanceStep = timeline[8];
  if (observations.length > 0) {
    assertCompletedRelevance(relevanceStep, observations);
  } else {
    assertSkippedRelevance(relevanceStep);
  }

  const rootCauseExplorerStep = assertPostRelevancePrefix(
    timeline,
    timelineContractVersion
  );

  if (
    timelineContractVersion === LEGACY_TIMELINE_CONTRACT_VERSION &&
    timeline.length === LEGACY_CANONICAL_VERDICT_TIMELINE_STEP_IDS.length
  ) {
    return {
      ...phaseMetadata,
      phase: VERDICT_PHASE_FINALIZED,
      matchedIssue,
      observations,
      relevanceStep,
      rootCauseExplorerStep: null,
    };
  }

  if (
    timelineContractVersion === ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION &&
    timeline.length === 11
  ) {
    return {
      ...phaseMetadata,
      phase: VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER,
      matchedIssue,
      observations,
      relevanceStep,
      rootCauseExplorerStep: null,
    };
  }

  if (
    timelineContractVersion ===
    OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION
  ) {
    if (timeline.length === 9) {
      return {
        ...phaseMetadata,
        phase: VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER,
        matchedIssue,
        observations,
        relevanceStep,
        rootCauseExplorerStep: null,
      };
    }

    return {
      ...phaseMetadata,
      phase:
        timeline.length === canonicalStepIds.length
          ? VERDICT_PHASE_FINALIZED
          : VERDICT_PHASE_ROOT_CAUSE_EXPLORER_COMPLETE,
      matchedIssue,
      observations,
      relevanceStep,
      rootCauseExplorerStep,
    };
  }

  return {
    ...phaseMetadata,
    phase:
      timeline.length === canonicalStepIds.length
        ? VERDICT_PHASE_FINALIZED
        : VERDICT_PHASE_RELEVANCE_COMPLETE,
    matchedIssue,
    observations,
    relevanceStep,
    rootCauseExplorerStep,
  };
}
