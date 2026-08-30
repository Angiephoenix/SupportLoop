import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createInvestigation,
  CURRENT_TIMELINE_CONTRACT_VERSION,
  ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
} from '../scripts/investigation.mjs';
import {
  assertLegalVerdictTimelinePhase,
  CANONICAL_VERDICT_TIMELINE_STEP_IDS,
  LEGACY_CANONICAL_VERDICT_TIMELINE_STEP_IDS,
  NO_MATCH_REASON,
  ROOT_CAUSE_EXPLORER_V2_CANONICAL_VERDICT_TIMELINE_STEP_IDS,
  VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER,
  VERDICT_PHASE_AWAITING_RELEVANCE,
  VERDICT_PHASE_FINALIZED,
  VERDICT_PHASE_FRESH_EVIDENCE_COLLECTION,
  VERDICT_PHASE_NO_MATCH_FINALIZING,
  VERDICT_PHASE_RELEVANCE_COMPLETE,
  VERDICT_PHASE_RELEVANCE_NOT_REQUIRED,
  VERDICT_PHASE_ROOT_CAUSE_EXPLORER_COMPLETE,
} from '../scripts/verdict-timeline.mjs';
import {
  appendCompletedRelevance,
  appendDownstreamGuidance,
  appendRootCauseExplorer,
  appendSkippedRelevance,
  clone,
  guidedIntakeStep,
  makeArtifact,
  makeMatchedCheckpoint,
  makeNoMatchArtifact,
  STATE_FAILED,
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
} from './support/verdict-fixtures.mjs';

test('new investigations persist the current Timeline contract version', () => {
  const { artifact } = createInvestigation({
    context: {
      customerDescription: 'Synthetic contract-version regression',
    },
    now: '2026-08-26T12:00:00.000Z',
  });

  assert.equal(
    artifact.timelineContractVersion,
    CURRENT_TIMELINE_CONTRACT_VERSION
  );
  assert.equal(artifact.timelineContractVersion, 3);
});

test('recognizes the fresh evidence-collection prefix', () => {
  const artifact = makeArtifact([guidedIntakeStep()]);
  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(state.phase, VERDICT_PHASE_FRESH_EVIDENCE_COLLECTION);
  assert.equal(state.matchedIssue, null);
  assert.deepEqual(state.observations, []);
  assert.equal(state.relevanceStep, null);
});

test('recognizes a partial no-match prefix without rerunning matching', () => {
  const state = assertLegalVerdictTimelinePhase(makeNoMatchArtifact());

  assert.equal(state.phase, VERDICT_PHASE_NO_MATCH_FINALIZING);
  assert.equal(state.matchedIssue, null);
});

test('recognizes a fully skipped no-match Timeline as finalized', () => {
  const artifact = makeNoMatchArtifact({ finalized: true });
  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(state.phase, VERDICT_PHASE_FINALIZED);
  assert.ok(
    artifact.timeline.slice(2).every(
      (step) =>
        step.status === 'skipped' &&
        step.reason === NO_MATCH_REASON &&
        step.result === null
    )
  );
});

test('recognizes an awaiting-relevance checkpoint and preserves same-cache roles', () => {
  const state = assertLegalVerdictTimelinePhase(makeMatchedCheckpoint());

  assert.equal(state.phase, VERDICT_PHASE_AWAITING_RELEVANCE);
  assert.equal(state.observations.length, 1);
  assert.deepEqual(
    state.observations[0].roles.map((role) => role.scope),
    ['reported_request', 'customer_request']
  );
});

test('keeps distinct successful cache keys as distinct observations', () => {
  const artifact = makeMatchedCheckpoint({ sameCache: false });
  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(state.phase, VERDICT_PHASE_AWAITING_RELEVANCE);
  assert.equal(state.observations.length, 2);
  assert.notEqual(
    state.observations[0].observationRef.cacheKey,
    state.observations[1].observationRef.cacheKey
  );
});

for (const rerunState of [
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
  STATE_FAILED,
]) {
  test(`recognizes ${rerunState} as a zero-observation relevance checkpoint`, () => {
    const artifact = makeMatchedCheckpoint({
      reportedState: rerunState,
      customerState: null,
    });
    const state = assertLegalVerdictTimelinePhase(artifact);

    assert.equal(state.phase, VERDICT_PHASE_RELEVANCE_NOT_REQUIRED);
    assert.deepEqual(state.observations, []);
  });
}

test('accepts a valid classified relevance step as awaiting operational Root Cause Explorer', () => {
  const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(state.phase, VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER);
  assert.equal(state.relevanceStep.status, 'completed');
});

test('accepts valid all-deferred judgments before operational Root Cause Explorer', () => {
  const artifact = appendCompletedRelevance(makeMatchedCheckpoint(), {
    deferred: true,
  });
  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(state.phase, VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER);
  assert.ok(
    state.relevanceStep.result.assessments.every((assessment) =>
      assessment.judgments.every(
        (judgment) =>
          judgment.state === 'deferred' && judgment.classification === null
      )
    )
  );
});

test('accepts the factual zero-observation relevance skip before operational Root Cause Explorer', () => {
  const checkpoint = makeMatchedCheckpoint({
    reportedState: STATE_NO_SEARCH,
    customerState: null,
  });
  const state = assertLegalVerdictTimelinePhase(
    appendSkippedRelevance(checkpoint)
  );

  assert.equal(state.phase, VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER);
  assert.equal(state.relevanceStep.status, 'skipped');
});

test('recognizes a legal v3 partial downstream prefix after Root Cause Explorer', () => {
  const artifact = appendDownstreamGuidance(
    appendCompletedRelevance(makeMatchedCheckpoint()),
    { includeCommunication: false }
  );
  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(state.phase, VERDICT_PHASE_ROOT_CAUSE_EXPLORER_COMPLETE);
  assert.equal(artifact.timeline.at(-1).id, 'next_best_action');
});

test('preserves the complete v2 11-step Verdict prefix as awaiting Root Cause Explorer', () => {
  const artifact = appendDownstreamGuidance(
    appendCompletedRelevance(
      makeMatchedCheckpoint({
        timelineContractVersion:
          ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
      })
    )
  );
  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(
    state.phase,
    VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER
  );
  assert.equal(
    state.timelineContractVersion,
    ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION
  );
  assert.deepEqual(
    state.canonicalStepIds,
    ROOT_CAUSE_EXPLORER_V2_CANONICAL_VERDICT_TIMELINE_STEP_IDS
  );
  assert.equal(artifact.timeline.length, 11);
});

test('preserves a legacy matched 11-step Timeline as historically finalized', () => {
  const artifact = appendDownstreamGuidance(
    appendCompletedRelevance(
      makeMatchedCheckpoint({ timelineContractVersion: 1 })
    )
  );
  delete artifact.timelineContractVersion;

  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(state.phase, VERDICT_PHASE_FINALIZED);
  assert.equal(state.timelineContractVersion, 1);
  assert.deepEqual(
    state.canonicalStepIds,
    LEGACY_CANONICAL_VERDICT_TIMELINE_STEP_IDS
  );
  assert.equal(state.rootCauseExplorerStep, null);
  assert.equal(artifact.timeline.length, 11);
});

test('preserves a legacy no-match 11-step Timeline as historically finalized', () => {
  const artifact = makeNoMatchArtifact({
    finalized: true,
    timelineContractVersion: 1,
  });
  delete artifact.timelineContractVersion;

  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(state.phase, VERDICT_PHASE_FINALIZED);
  assert.equal(state.timelineContractVersion, 1);
  assert.deepEqual(
    state.canonicalStepIds,
    LEGACY_CANONICAL_VERDICT_TIMELINE_STEP_IDS
  );
  assert.equal(state.rootCauseExplorerStep, null);
  assert.equal(artifact.timeline.length, 11);
});

test('recognizes all 12 canonical v3 matched steps as finalized', () => {
  const artifact = appendDownstreamGuidance(
    appendCompletedRelevance(makeMatchedCheckpoint())
  );
  const state = assertLegalVerdictTimelinePhase(artifact);

  assert.equal(state.phase, VERDICT_PHASE_FINALIZED);
  assert.equal(artifact.timeline.length, 12);
  assert.deepEqual(
    artifact.timeline.map((step) => step.id),
    CANONICAL_VERDICT_TIMELINE_STEP_IDS
  );
  assert.equal(state.rootCauseExplorerStep.status, 'completed');
});

test('rejects a matched evidence prefix that stops before comparisons', () => {
  const artifact = makeMatchedCheckpoint();
  artifact.timeline.pop();

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /incomplete evidence-collection prefix/
  );
});

test('rejects duplicate, gapped, or reordered canonical step IDs', () => {
  const artifact = makeMatchedCheckpoint();
  artifact.timeline[4].id = 'match_confidence';

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /must be reported_search_rerun; Timeline gaps, duplicates, and reordering are not legal/
  );
});

test('rejects an invalid Timeline sequence number', () => {
  const artifact = makeMatchedCheckpoint();
  artifact.timeline[5].sequence = 99;

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /sequence must be 6/
  );
});

test('rejects a non-terminal Timeline status', () => {
  const artifact = makeMatchedCheckpoint();
  artifact.timeline[3].status = 'pending';

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /status is not a terminal Timeline status/
  );
});

test('rejects a rerun domain failure persisted with completed Timeline status', () => {
  const artifact = makeMatchedCheckpoint({
    reportedState: STATE_FAILED,
    customerState: null,
  });
  artifact.timeline[4].status = 'completed';

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /status must be failed for re-run state failed/
  );
});

test('rejects an unknown rerun domain state', () => {
  const artifact = makeMatchedCheckpoint({
    reportedState: STATE_NO_SEARCH,
    customerState: null,
  });
  artifact.timeline[4].result.state = 'unknown';

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /result.state is not recognized/
  );
});

test('rejects a non-skipped downstream step after no match', () => {
  const artifact = makeNoMatchArtifact({ finalized: true });
  artifact.timeline[6].status = 'completed';

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /request_comparison must be skipped after issue_matching selected no issue/
  );
});

test('rejects a changed no-match reason', () => {
  const artifact = makeNoMatchArtifact({ finalized: true });
  artifact.timeline[8].reason = 'No match';

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /reason must preserve the existing no-match reason/
  );
});

test('rejects a skipped relevance step when successful observations exist', () => {
  const artifact = appendSkippedRelevance(makeMatchedCheckpoint());

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /playground_evidence_relevance must be completed before Verdict can resume/
  );
});

test('rejects a completed relevance step when no successful observation exists', () => {
  const checkpoint = makeMatchedCheckpoint({
    reportedState: STATE_NO_SEARCH,
    customerState: null,
  });
  const artifact = appendCompletedRelevance(checkpoint);

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /playground_evidence_relevance must be skipped when no successful observation exists/
  );
});

test('rejects an invalid completed relevance result', () => {
  const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
  artifact.timeline[8].result.assessments = [];

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /exactly one assessment per observation/
  );
});

test('rejects historical relevance insertion before response comparison', () => {
  const artifact = makeMatchedCheckpoint();
  artifact.timeline[7].id = 'playground_evidence_relevance';

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /must be response_shape_comparison/
  );
});

test('rejects steps appended after finalization', () => {
  const artifact = appendDownstreamGuidance(
    appendCompletedRelevance(makeMatchedCheckpoint())
  );
  const extra = clone(artifact.timeline.at(-1));
  extra.sequence = 13;
  artifact.timeline.push(extra);

  assert.throws(
    () => assertLegalVerdictTimelinePhase(artifact),
    /contains steps after finalization/
  );
});
