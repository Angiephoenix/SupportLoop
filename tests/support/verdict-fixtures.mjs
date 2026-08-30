import {
  assemblePlaygroundObservations,
  BEHAVIOUR_SOURCE_CUSTOMER_DESCRIPTION,
  BEHAVIOUR_SOURCE_MATCHED_ISSUE,
  CLASSIFICATION_RELEVANT_BASELINE,
  DECISION_SOURCE_CSE_CONFIRMED,
  EVIDENCE_BASIS_STORED_RESPONSE,
  JUDGMENT_STATE_CLASSIFIED,
  JUDGMENT_STATE_DEFERRED,
  SCOPE_CUSTOMER_REQUEST,
} from '../../scripts/playground-evidence-relevance.mjs';
import {
  CURRENT_TIMELINE_CONTRACT_VERSION,
  LEGACY_TIMELINE_CONTRACT_VERSION,
  OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
  ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
} from '../../scripts/investigation.mjs';
import {
  STATE_FAILED,
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
  STATE_RERAN,
} from '../../scripts/rerun.mjs';
import {
  CANONICAL_VERDICT_TIMELINE_STEP_IDS,
  CUSTOMER_COMMUNICATION_STEP_ID,
  LEGACY_CANONICAL_VERDICT_TIMELINE_STEP_IDS,
  NEXT_BEST_ACTION_STEP_ID,
  NO_EXECUTABLE_OBSERVATIONS_REASON,
  NO_MATCH_REASON,
  PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
  ROOT_CAUSE_EXPLORER_V2_CANONICAL_VERDICT_TIMELINE_STEP_IDS,
} from '../../scripts/verdict-timeline.mjs';
import {
  buildRootCauseExplorerTimelineStep,
  ROOT_CAUSE_EXPLORER_STEP_ID,
} from '../../scripts/root-cause-explorer-lifecycle.mjs';

export const TEST_TIME = '2026-08-25T12:00:00.000Z';
export const TEST_INVESTIGATION_ID =
  '00000000-0000-4000-8000-000000000005';
export const TEST_ISSUE_NUMBER = 4100;
export const TEST_CORPUS_SHA256 = 'a'.repeat(64);
export const REPORTED_CACHE_KEY = 'reported-cache-key';
export const CUSTOMER_CACHE_KEY = 'customer-cache-key';

export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function timelineStep(
  id,
  {
    status = 'completed',
    reason = `${id} completed for a synthetic regression artifact`,
    inputs = {},
    provenance = {},
    result = {},
  } = {}
) {
  return {
    sequence: 0,
    id,
    status,
    reason,
    startedAt: TEST_TIME,
    completedAt: TEST_TIME,
    inputs,
    provenance,
    result,
  };
}

function withCanonicalSequences(timeline) {
  return timeline.map((step, index) => ({
    ...clone(step),
    sequence: index + 1,
  }));
}

export function makeArtifact(
  timeline,
  { timelineContractVersion = CURRENT_TIMELINE_CONTRACT_VERSION } = {}
) {
  return {
    schemaVersion: 1,
    timelineContractVersion,
    investigation: {
      id: TEST_INVESTIGATION_ID,
      createdAt: TEST_TIME,
      updatedAt: TEST_TIME,
    },
    context: {
      customerDescription:
        'The customer reports duplicate results across result pages.',
      matcherQueryText: 'duplicate results across result pages',
      evidence: {},
    },
    timeline: withCanonicalSequences(timeline),
  };
}

export function guidedIntakeStep() {
  return timelineStep('guided_intake');
}

export function issueMatchingStep({ matched = true } = {}) {
  return timelineStep('issue_matching', {
    provenance: {
      component: 'scripts/match.mjs',
      corpus: {
        path: 'data/issues.json',
        sha256: TEST_CORPUS_SHA256,
        bytes: 1,
        modifiedAt: TEST_TIME,
        issueCount: 1,
      },
    },
    result: {
      selectedIssue: matched
        ? {
            number: TEST_ISSUE_NUMBER,
            title: '[Google] Duplicate results across pages',
            url: `https://github.com/serpapi/public-roadmap/issues/${TEST_ISSUE_NUMBER}`,
            engine: 'google',
          }
        : null,
      productionRanking: [],
      preMultiplierRanking: [],
    },
  });
}

function repositoryStateStep() {
  return timelineStep('repository_state', {
    result: {
      verdict: 'Ready for Work',
      diagnosis:
        'Repository marks this as ready to work on; work-in-progress state is not indicated',
      repositoryState: {
        statuses: ['queued'],
        priorities: ['queued'],
        workflow: [],
        outcomes: [],
        communication: [],
      },
      stateVerificationNote: null,
      activity: {
        state: 'Recent activity on the record',
        daysSinceUpdate: 1,
        comments: 0,
        verificationNote: null,
      },
    },
  });
}

function matchConfidenceStep() {
  return timelineStep('match_confidence', {
    result: {
      signals: [],
      matched: 0,
      total: 4,
      tier: 'Weak',
    },
  });
}

function rerunStatus(state) {
  return state === STATE_FAILED ? 'failed' : 'completed';
}

function nonReranOutcome(state, subject) {
  const reasons = {
    [STATE_NO_SEARCH]: `no Playground search exists for the ${subject} path`,
    [STATE_NOT_REPRODUCIBLE]: `${subject} path is not reproducible by design`,
    [STATE_FAILED]: `${subject} path failed without making a live request`,
  };

  return {
    state,
    reason: reasons[state],
  };
}

function ownedRerunOutcome(cacheKey) {
  return {
    state: STATE_RERAN,
    cacheKey,
    servedFrom: 'local cache',
    retrievedAt: TEST_TIME,
    parsed: {
      engine: 'google',
      params: {
        engine: 'google',
        q: 'supportloop regression fixture',
      },
      stripped: [],
      engineWasImplicit: false,
    },
    result: {
      retrievedAt: TEST_TIME,
      result: {
        organic_results: [{ position: 1 }],
      },
    },
  };
}

function reportedRerunStep(state) {
  const result =
    state === STATE_RERAN
      ? ownedRerunOutcome(REPORTED_CACHE_KEY)
      : nonReranOutcome(state, 'reported');

  return timelineStep('reported_search_rerun', {
    status: rerunStatus(state),
    reason: result.reason ?? 'Reported search evidence was available locally',
    inputs: {
      issueNumber: TEST_ISSUE_NUMBER,
      issueEngine: 'google',
    },
    provenance: {
      component: 'scripts/rerun.mjs',
    },
    result,
  });
}

function customerRerunStep({ state, sameCache }) {
  if (state === null) {
    return timelineStep('customer_search_rerun', {
      status: 'skipped',
      reason: 'No customer Playground URL was supplied',
      result: null,
    });
  }

  let result;
  if (state !== STATE_RERAN) {
    result = nonReranOutcome(state, 'customer');
  } else if (sameCache) {
    result = {
      state: STATE_RERAN,
      cacheKey: REPORTED_CACHE_KEY,
      servedFrom: 'local cache',
      retrievedAt: TEST_TIME,
      parsed: {
        engine: 'google',
        params: {
          engine: 'google',
          q: 'supportloop regression fixture',
        },
        stripped: [],
        engineWasImplicit: false,
      },
      storedResponseReference: {
        stepId: 'reported_search_rerun',
        cacheKey: REPORTED_CACHE_KEY,
        note: 'The customer path shares the reported response owner',
      },
    };
  } else {
    result = ownedRerunOutcome(CUSTOMER_CACHE_KEY);
  }

  return timelineStep('customer_search_rerun', {
    status: rerunStatus(state),
    reason: result.reason ?? 'Customer search evidence was available locally',
    inputs: {
      playgroundUrl:
        'https://serpapi.com/playground?engine=google&q=supportloop+regression+fixture',
    },
    provenance: {
      component: 'scripts/rerun.mjs',
      evidenceSource: 'customer_description',
    },
    result,
  });
}

function comparisonSteps({ reportedState, customerState, sameCache }) {
  const bothReran =
    reportedState === STATE_RERAN && customerState === STATE_RERAN;

  if (!bothReran) {
    return [
      timelineStep('request_comparison', {
        status: 'skipped',
        reason: 'Both searches must parse before comparison',
        result: null,
      }),
      timelineStep('response_shape_comparison', {
        status: 'skipped',
        reason: 'Both searches must rerun before comparison',
        result: null,
      }),
    ];
  }

  return [
    timelineStep('request_comparison', {
      result: {
        identical: sameCache,
        onlyInFirst: [],
        onlyInSecond: [],
        differing: [],
      },
    }),
    timelineStep('response_shape_comparison', {
      status: sameCache ? 'skipped' : 'completed',
      reason: sameCache
        ? 'Both paths resolve to one stored response'
        : 'Distinct response shapes were compared deterministically',
      result: sameCache
        ? null
        : {
            identical: true,
            shapeA: { organic_results: 1 },
            shapeB: { organic_results: 1 },
            onlyInFirst: [],
            onlyInSecond: [],
            differingCounts: [],
          },
    }),
  ];
}

export function makeMatchedCheckpoint({
  reportedState = STATE_RERAN,
  customerState = STATE_RERAN,
  sameCache = true,
  timelineContractVersion = CURRENT_TIMELINE_CONTRACT_VERSION,
} = {}) {
  const comparisons = comparisonSteps({
    reportedState,
    customerState,
    sameCache,
  });

  return makeArtifact(
    [
      guidedIntakeStep(),
      issueMatchingStep(),
      repositoryStateStep(),
      matchConfidenceStep(),
      reportedRerunStep(reportedState),
      customerRerunStep({ state: customerState, sameCache }),
      ...comparisons,
    ],
    { timelineContractVersion }
  );
}

export function makeNoMatchArtifact({
  finalized = false,
  timelineContractVersion = CURRENT_TIMELINE_CONTRACT_VERSION,
} = {}) {
  const timeline = [guidedIntakeStep(), issueMatchingStep({ matched: false })];

  if (finalized) {
    const canonicalStepIds =
      timelineContractVersion === LEGACY_TIMELINE_CONTRACT_VERSION
        ? LEGACY_CANONICAL_VERDICT_TIMELINE_STEP_IDS
        : timelineContractVersion ===
            ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION
          ? ROOT_CAUSE_EXPLORER_V2_CANONICAL_VERDICT_TIMELINE_STEP_IDS
          : CANONICAL_VERDICT_TIMELINE_STEP_IDS;
    for (const id of canonicalStepIds.slice(2)) {
      timeline.push(
        timelineStep(id, {
          status: 'skipped',
          reason: NO_MATCH_REASON,
          result: null,
        })
      );
    }
  }

  return makeArtifact(timeline, { timelineContractVersion });
}

function classifiedJudgment(role) {
  const customerScope = role.scope === SCOPE_CUSTOMER_REQUEST;

  return {
    scopes: [role.scope],
    state: JUDGMENT_STATE_CLASSIFIED,
    classification: CLASSIFICATION_RELEVANT_BASELINE,
    behaviourUnderReview: customerScope
      ? {
          statement:
            'The customer reports duplicate results across result pages.',
          source: BEHAVIOUR_SOURCE_CUSTOMER_DESCRIPTION,
          reference: {
            artifactPath: 'context.customerDescription',
          },
        }
      : {
          statement: 'The matched issue reports duplicate results across pages.',
          source: BEHAVIOUR_SOURCE_MATCHED_ISSUE,
          reference: {
            stepId: 'issue_matching',
            issueNumber: TEST_ISSUE_NUMBER,
            field: 'body',
            corpusSha256: TEST_CORPUS_SHA256,
          },
        },
    evidenceBasis: [EVIDENCE_BASIS_STORED_RESPONSE],
    rationale:
      'The persisted observation materially informs the scoped behavioural question without directly displaying it.',
    decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
    decidedAt: TEST_TIME,
  };
}

function deferredJudgment(role) {
  return {
    scopes: [role.scope],
    state: JUDGMENT_STATE_DEFERRED,
    classification: null,
    behaviourUnderReview: null,
    observedBehaviour: null,
    evidenceBasis: [],
    rationale:
      'The persisted response does not expose enough semantic evidence for a defensible classification.',
    decisionSource: DECISION_SOURCE_CSE_CONFIRMED,
    decidedAt: TEST_TIME,
  };
}

export function makeRelevanceResult(timeline, { deferred = false } = {}) {
  const observations = assemblePlaygroundObservations(timeline);

  return {
    assessments: observations.map((observation) => ({
      observationRef: clone(observation.observationRef),
      roles: clone(observation.roles),
      judgments: observation.roles.map((role) =>
        deferred ? deferredJudgment(role) : classifiedJudgment(role)
      ),
    })),
  };
}

export function appendCompletedRelevance(
  artifact,
  { deferred = false } = {}
) {
  const next = clone(artifact);
  const result = makeRelevanceResult(next.timeline, { deferred });
  next.timeline.push({
    ...timelineStep(PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID, {
      reason:
        'CSE-confirmed Playground evidence relevance judgments were validated and persisted',
      inputs: {
        submission: {
          schemaVersion: 1,
          kind: 'playground_evidence_relevance_judgment',
          investigationId: next.investigation.id,
        },
      },
      provenance: {
        component:
          'scripts/playground-evidence-relevance-persistence.mjs',
        captureBoundary: 'cse_submission_file',
      },
      result,
    }),
    sequence: next.timeline.length + 1,
  });
  return next;
}

export function appendSkippedRelevance(artifact) {
  const next = clone(artifact);
  next.timeline.push({
    ...timelineStep(PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID, {
      status: 'skipped',
      reason: NO_EXECUTABLE_OBSERVATIONS_REASON,
      inputs: {
        successfulObservationCount: 0,
      },
      provenance: {
        component: 'scripts/playground-evidence-relevance.mjs',
        derivation: 'assemblePlaygroundObservations',
      },
      result: null,
    }),
    sequence: next.timeline.length + 1,
  });
  return next;
}

export function appendDownstreamGuidance(
  artifact,
  { includeCommunication = true } = {}
) {
  const next = clone(artifact);
  const relevanceStep = next.timeline.find(
    (step) => step.id === PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID
  );
  const operationalRootCauseExplorer =
    next.timelineContractVersion ===
    OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION;

  if (operationalRootCauseExplorer) {
    const rootCauseExplorerStep = buildRootCauseExplorerTimelineStep(
      next.timeline
    );
    next.timeline.push({
      ...timelineStep(ROOT_CAUSE_EXPLORER_STEP_ID, rootCauseExplorerStep),
      sequence: next.timeline.length + 1,
    });
  }

  next.timeline.push({
    ...timelineStep(NEXT_BEST_ACTION_STEP_ID, {
      inputs: {
        verdict: 'Ready for Work',
        stateVerificationNote: null,
        activityVerificationNote: null,
        usersNotified: false,
        playgroundEvidenceRelevance: {
          stepId: PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
          status: relevanceStep.status,
        },
        ...(operationalRootCauseExplorer
          ? {
              rootCauseExplorer: {
                stepId: ROOT_CAUSE_EXPLORER_STEP_ID,
                status: next.timeline[9].status,
              },
            }
          : {}),
      },
      result: {
        actions: [
          'Confirm the customer report matches the issue behaviour.',
        ],
        ...(operationalRootCauseExplorer
          ? { rootCauseExplorerEffects: [] }
          : {}),
      },
    }),
    sequence: next.timeline.length + 1,
  });

  if (includeCommunication) {
    next.timeline.push({
      ...timelineStep(CUSTOMER_COMMUNICATION_STEP_ID, {
        inputs: {
          verdict: 'Ready for Work',
          usersNotified: false,
          playgroundEvidenceRelevance: {
            stepId: PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
            status: relevanceStep.status,
          },
          ...(operationalRootCauseExplorer
            ? {
                rootCauseExplorer: {
                  stepId: ROOT_CAUSE_EXPLORER_STEP_ID,
                  status: next.timeline[9].status,
                },
              }
            : {}),
        },
        result: {
          guidance:
            'The repository marks the issue ready for work without indicating that work has started.',
          usersNotifiedNote: null,
          ...(operationalRootCauseExplorer
            ? { rootCauseExplorerEffects: [] }
            : {}),
        },
      }),
      sequence: next.timeline.length + 1,
    });
  }

  return next;
}

export function appendRootCauseExplorer(artifact) {
  const next = clone(artifact);
  const step = buildRootCauseExplorerTimelineStep(next.timeline);
  next.timeline.push({
    ...timelineStep(ROOT_CAUSE_EXPLORER_STEP_ID, step),
    sequence: next.timeline.length + 1,
  });
  return next;
}

export function makeSubmission(artifact, { deferred = false } = {}) {
  return {
    schemaVersion: 1,
    kind: 'playground_evidence_relevance_judgment',
    investigationId: artifact.investigation.id,
    result: makeRelevanceResult(artifact.timeline, { deferred }),
  };
}

export {
  STATE_FAILED,
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
  STATE_RERAN,
};
