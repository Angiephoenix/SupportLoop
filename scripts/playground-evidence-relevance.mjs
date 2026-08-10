// scripts/playground-evidence-relevance.mjs
//
// Slice 1 implements two pure contracts:
//   1. assemble unique executable Playground observations from persisted
//      re-run Timeline facts;
//   2. validate relevance judgments that were supplied elsewhere.
//
// This module does not create CSE judgments, extract behaviours, classify
// evidence, write Timeline steps, or produce downstream guidance.

import {
  STATE_RERAN,
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
  STATE_FAILED,
} from './rerun.mjs';

export const REPORTED_RERUN_STEP_ID = 'reported_search_rerun';
export const CUSTOMER_RERUN_STEP_ID = 'customer_search_rerun';

export const SCOPE_REPORTED_REQUEST = 'reported_request';
export const SCOPE_CUSTOMER_REQUEST = 'customer_request';

export const JUDGMENT_STATE_CLASSIFIED = 'classified';
export const JUDGMENT_STATE_DEFERRED = 'deferred';

export const CLASSIFICATION_DIRECT_REPRODUCTION =
  'direct_reproduction_evidence';
export const CLASSIFICATION_RELEVANT_BASELINE =
  'relevant_baseline_evidence';
export const CLASSIFICATION_NON_MATERIAL_CONTEXT =
  'non_material_executable_context';

export const DECISION_SOURCE_CSE_CONFIRMED = 'cse_confirmed';

export const BEHAVIOUR_SOURCE_CUSTOMER_DESCRIPTION =
  'customer_description';
export const BEHAVIOUR_SOURCE_MATCHED_ISSUE = 'matched_issue';

export const EVIDENCE_BASIS_REQUEST_PARAMETERS = 'request_parameters';
export const EVIDENCE_BASIS_RESPONSE_SHAPE = 'response_shape';
export const EVIDENCE_BASIS_STORED_RESPONSE = 'stored_response';

export const RELEVANCE_CLASSIFICATIONS = Object.freeze([
  CLASSIFICATION_DIRECT_REPRODUCTION,
  CLASSIFICATION_RELEVANT_BASELINE,
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
]);

export const EVIDENCE_BASES = Object.freeze([
  EVIDENCE_BASIS_REQUEST_PARAMETERS,
  EVIDENCE_BASIS_RESPONSE_SHAPE,
  EVIDENCE_BASIS_STORED_RESPONSE,
]);

const RERUN_STATES = new Set([
  STATE_RERAN,
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
  STATE_FAILED,
]);

const RELEVANCE_CLASSIFICATION_SET = new Set(RELEVANCE_CLASSIFICATIONS);
const EVIDENCE_BASIS_SET = new Set(EVIDENCE_BASES);

const STEP_CONTRACTS = new Map([
  [
    REPORTED_RERUN_STEP_ID,
    {
      scope: SCOPE_REPORTED_REQUEST,
      roleKeys: ['scope', 'sourceStepId', 'issueNumber'],
    },
  ],
  [
    CUSTOMER_RERUN_STEP_ID,
    {
      scope: SCOPE_CUSTOMER_REQUEST,
      roleKeys: ['scope', 'sourceStepId', 'evidenceSource'],
    },
  ],
]);

const RESULT_KEYS = ['assessments'];
const ASSESSMENT_KEYS = ['observationRef', 'roles', 'judgments'];
const OBSERVATION_KEYS = ['observationRef', 'roles'];
const OBSERVATION_REF_KEYS = ['responseOwnerStepId', 'cacheKey'];
const JUDGMENT_KEYS = [
  'scopes',
  'state',
  'classification',
  'behaviourUnderReview',
  'observedBehaviour',
  'evidenceBasis',
  'rationale',
  'decisionSource',
  'decidedAt',
];
const BEHAVIOUR_KEYS = ['statement', 'source', 'reference'];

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

function assertArray(value, label) {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
}

function assertAllowedKeys(value, allowedKeys, label) {
  const allowed = new Set(allowedKeys);
  const unexpected = Object.keys(value).filter((key) => !allowed.has(key));

  if (unexpected.length > 0) {
    throw new Error(
      `${label} contains unsupported field(s): ${unexpected.join(', ')}`
    );
  }
}

function requireField(value, key, label) {
  if (!hasOwn(value, key)) {
    throw new Error(`${label}.${key} is required`);
  }
  return value[key];
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requirePositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function assertCanonicalUtcTimestamp(value, label) {
  requireNonEmptyString(value, label);
  const parsed = new Date(value);

  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(
      `${label} must be a canonical UTC timestamp such as 2026-08-10T12:34:56.000Z`
    );
  }
}

function observationIdentity(observationRef) {
  return `${observationRef.responseOwnerStepId}\u0000${observationRef.cacheKey}`;
}

function timelineRerunSteps(timeline) {
  assertArray(timeline, 'timeline');

  const steps = [];
  const seenIds = new Set();

  for (const [index, step] of timeline.entries()) {
    if (!isPlainObject(step) || !STEP_CONTRACTS.has(step.id)) continue;

    if (seenIds.has(step.id)) {
      throw new Error(`timeline contains duplicate ${step.id} steps`);
    }

    seenIds.add(step.id);
    steps.push({ step, index });
  }

  return steps;
}

function requireKnownRerunOutcome(step) {
  if (step.result === null || step.result === undefined) {
    if (step.status === 'skipped') return null;
    throw new Error(`${step.id} has no persisted re-run result`);
  }

  if (step.status === 'skipped') {
    throw new Error(`${step.id} is skipped but still carries a re-run result`);
  }

  assertPlainObject(step.result, `${step.id}.result`);
  const state = requireNonEmptyString(
    requireField(step.result, 'state', `${step.id}.result`),
    `${step.id}.result.state`
  );

  if (!RERUN_STATES.has(state)) {
    throw new Error(`${step.id}.result.state is not a recognized re-run state`);
  }

  return step.result;
}

function requireReranCacheKey(step, outcome) {
  return requireNonEmptyString(
    requireField(outcome, 'cacheKey', `${step.id}.result`),
    `${step.id}.result.cacheKey`
  );
}

function resolveResponseOwner(step, stepsById, visiting = new Set()) {
  if (visiting.has(step.id)) {
    throw new Error(`stored response references contain a cycle at ${step.id}`);
  }

  const nextVisiting = new Set(visiting);
  nextVisiting.add(step.id);

  const outcome = requireKnownRerunOutcome(step);
  if (!outcome || outcome.state !== STATE_RERAN) {
    throw new Error(`${step.id} cannot own or reference a non-reran observation`);
  }

  const cacheKey = requireReranCacheKey(step, outcome);

  if (hasOwn(outcome, 'storedResponseReference')) {
    if (hasOwn(outcome, 'result') && outcome.result !== null) {
      throw new Error(
        `${step.id} cannot both own and reference a stored response`
      );
    }

    const reference = outcome.storedResponseReference;
    assertPlainObject(reference, `${step.id}.result.storedResponseReference`);

    const referencedStepId = requireNonEmptyString(
      requireField(
        reference,
        'stepId',
        `${step.id}.result.storedResponseReference`
      ),
      `${step.id}.result.storedResponseReference.stepId`
    );
    const referencedCacheKey = requireNonEmptyString(
      requireField(
        reference,
        'cacheKey',
        `${step.id}.result.storedResponseReference`
      ),
      `${step.id}.result.storedResponseReference.cacheKey`
    );

    if (referencedCacheKey !== cacheKey) {
      throw new Error(
        `${step.id} stored response reference cache key does not match its re-run cache key`
      );
    }

    const referencedStep = stepsById.get(referencedStepId);
    if (!referencedStep) {
      throw new Error(
        `${step.id} references missing response owner ${referencedStepId}`
      );
    }

    const resolved = resolveResponseOwner(
      referencedStep,
      stepsById,
      nextVisiting
    );

    if (resolved.cacheKey !== cacheKey) {
      throw new Error(
        `${step.id} resolves to a response owner with a different cache key`
      );
    }

    return resolved;
  }

  if (
    !hasOwn(outcome, 'result') ||
    outcome.result === null ||
    outcome.result === undefined
  ) {
    throw new Error(
      `${step.id} is marked reran but neither owns a stored response nor references one`
    );
  }

  assertPlainObject(outcome.result, `${step.id}.result.result`);

  return {
    responseOwnerStepId: step.id,
    cacheKey,
  };
}

function roleForStep(step) {
  const contract = STEP_CONTRACTS.get(step.id);
  const base = {
    scope: contract.scope,
    sourceStepId: step.id,
  };

  if (step.id === REPORTED_RERUN_STEP_ID) {
    assertPlainObject(step.inputs, `${step.id}.inputs`);
    return {
      ...base,
      issueNumber: requirePositiveInteger(
        requireField(step.inputs, 'issueNumber', `${step.id}.inputs`),
        `${step.id}.inputs.issueNumber`
      ),
    };
  }

  assertPlainObject(step.provenance, `${step.id}.provenance`);
  return {
    ...base,
    evidenceSource: requireNonEmptyString(
      requireField(step.provenance, 'evidenceSource', `${step.id}.provenance`),
      `${step.id}.provenance.evidenceSource`
    ),
  };
}

// Returns only deterministic observation identity and role facts. It never
// creates relevance judgments or semantic behaviour fields.
export function assemblePlaygroundObservations(timeline) {
  const rerunSteps = timelineRerunSteps(timeline);
  const stepsById = new Map(rerunSteps.map(({ step }) => [step.id, step]));
  const observations = [];
  const observationsByCacheKey = new Map();

  for (const { step } of rerunSteps) {
    const outcome = requireKnownRerunOutcome(step);
    if (!outcome || outcome.state !== STATE_RERAN) continue;

    const resolvedOwner = resolveResponseOwner(step, stepsById);
    const role = roleForStep(step);
    const existing = observationsByCacheKey.get(resolvedOwner.cacheKey);

    if (existing) {
      if (
        existing.observationRef.responseOwnerStepId !==
        resolvedOwner.responseOwnerStepId
      ) {
        throw new Error(
          `cache key ${resolvedOwner.cacheKey} resolves to conflicting response owners`
        );
      }

      existing.roles.push(role);
      continue;
    }

    const observation = {
      observationRef: {
        responseOwnerStepId: resolvedOwner.responseOwnerStepId,
        cacheKey: resolvedOwner.cacheKey,
      },
      roles: [role],
    };

    observations.push(observation);
    observationsByCacheKey.set(resolvedOwner.cacheKey, observation);
  }

  return observations;
}

function assertObservationRef(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, OBSERVATION_REF_KEYS, label);

  return {
    responseOwnerStepId: requireNonEmptyString(
      requireField(value, 'responseOwnerStepId', label),
      `${label}.responseOwnerStepId`
    ),
    cacheKey: requireNonEmptyString(
      requireField(value, 'cacheKey', label),
      `${label}.cacheKey`
    ),
  };
}

function assertRole(value, label) {
  assertPlainObject(value, label);
  const scope = requireNonEmptyString(
    requireField(value, 'scope', label),
    `${label}.scope`
  );

  const stepIdByScope = {
    [SCOPE_REPORTED_REQUEST]: REPORTED_RERUN_STEP_ID,
    [SCOPE_CUSTOMER_REQUEST]: CUSTOMER_RERUN_STEP_ID,
  };
  const expectedStepId = stepIdByScope[scope];

  if (!expectedStepId) {
    throw new Error(`${label}.scope is not recognized`);
  }

  const contract = STEP_CONTRACTS.get(expectedStepId);
  assertAllowedKeys(value, contract.roleKeys, label);

  const sourceStepId = requireNonEmptyString(
    requireField(value, 'sourceStepId', label),
    `${label}.sourceStepId`
  );

  if (sourceStepId !== expectedStepId) {
    throw new Error(
      `${label}.sourceStepId must be ${expectedStepId} for scope ${scope}`
    );
  }

  if (scope === SCOPE_REPORTED_REQUEST) {
    requirePositiveInteger(
      requireField(value, 'issueNumber', label),
      `${label}.issueNumber`
    );
  } else {
    requireNonEmptyString(
      requireField(value, 'evidenceSource', label),
      `${label}.evidenceSource`
    );
  }

  return value;
}

function assertObservationList(observations) {
  assertArray(observations, 'observations');

  const byIdentity = new Map();
  const cacheKeys = new Set();

  observations.forEach((observation, observationIndex) => {
    const label = `observations[${observationIndex}]`;
    assertPlainObject(observation, label);
    assertAllowedKeys(observation, OBSERVATION_KEYS, label);

    const observationRef = assertObservationRef(
      requireField(observation, 'observationRef', label),
      `${label}.observationRef`
    );
    const identity = observationIdentity(observationRef);

    if (byIdentity.has(identity)) {
      throw new Error(`${label} duplicates an existing observation`);
    }
    if (cacheKeys.has(observationRef.cacheKey)) {
      throw new Error(
        `${label} duplicates cache key ${observationRef.cacheKey} with another observation`
      );
    }

    const roles = requireField(observation, 'roles', label);
    assertArray(roles, `${label}.roles`);
    if (roles.length === 0) {
      throw new Error(`${label}.roles must contain at least one role`);
    }

    const scopes = new Set();
    roles.forEach((role, roleIndex) => {
      assertRole(role, `${label}.roles[${roleIndex}]`);
      if (scopes.has(role.scope)) {
        throw new Error(`${label}.roles contains duplicate scope ${role.scope}`);
      }
      scopes.add(role.scope);
    });

    byIdentity.set(identity, observation);
    cacheKeys.add(observationRef.cacheKey);
  });

  return byIdentity;
}

function sameRole(actual, expected) {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();

  if (actualKeys.length !== expectedKeys.length) return false;
  if (actualKeys.some((key, index) => key !== expectedKeys[index])) return false;

  return actualKeys.every((key) => actual[key] === expected[key]);
}

function assertRolesMatch(actualRoles, expectedRoles, label) {
  assertArray(actualRoles, label);

  if (actualRoles.length !== expectedRoles.length) {
    throw new Error(`${label} does not match the assembled observation roles`);
  }

  actualRoles.forEach((role, index) => {
    assertRole(role, `${label}[${index}]`);
    if (!sameRole(role, expectedRoles[index])) {
      throw new Error(
        `${label}[${index}] does not match the assembled observation role`
      );
    }
  });
}

function assertCustomerDescriptionReference(reference, label) {
  assertPlainObject(reference, label);
  assertAllowedKeys(reference, ['artifactPath'], label);

  const artifactPath = requireNonEmptyString(
    requireField(reference, 'artifactPath', label),
    `${label}.artifactPath`
  );

  if (artifactPath !== 'context.customerDescription') {
    throw new Error(
      `${label}.artifactPath must be context.customerDescription`
    );
  }
}

function assertMatchedIssueReference(reference, label) {
  assertPlainObject(reference, label);
  assertAllowedKeys(
    reference,
    ['stepId', 'issueNumber', 'field', 'corpusSha256'],
    label
  );

  const stepId = requireNonEmptyString(
    requireField(reference, 'stepId', label),
    `${label}.stepId`
  );
  if (stepId !== 'issue_matching') {
    throw new Error(`${label}.stepId must be issue_matching`);
  }

  requirePositiveInteger(
    requireField(reference, 'issueNumber', label),
    `${label}.issueNumber`
  );

  const field = requireNonEmptyString(
    requireField(reference, 'field', label),
    `${label}.field`
  );
  if (field !== 'title' && field !== 'body') {
    throw new Error(`${label}.field must be title or body`);
  }

  const corpusSha256 = requireNonEmptyString(
    requireField(reference, 'corpusSha256', label),
    `${label}.corpusSha256`
  );
  if (!/^[a-f0-9]{64}$/.test(corpusSha256)) {
    throw new Error(`${label}.corpusSha256 must be a lowercase SHA-256`);
  }
}

function assertBehaviourUnderReview(value, label, { allowNull }) {
  if (value === null) {
    if (!allowNull) {
      throw new Error(`${label} cannot be null for a classified judgment`);
    }
    return;
  }

  assertPlainObject(value, label);
  assertAllowedKeys(value, BEHAVIOUR_KEYS, label);

  requireNonEmptyString(
    requireField(value, 'statement', label),
    `${label}.statement`
  );
  const source = requireNonEmptyString(
    requireField(value, 'source', label),
    `${label}.source`
  );
  const reference = requireField(value, 'reference', label);

  if (source === BEHAVIOUR_SOURCE_CUSTOMER_DESCRIPTION) {
    assertCustomerDescriptionReference(reference, `${label}.reference`);
    return;
  }

  if (source === BEHAVIOUR_SOURCE_MATCHED_ISSUE) {
    assertMatchedIssueReference(reference, `${label}.reference`);
    return;
  }

  throw new Error(`${label}.source is not recognized`);
}

function assertOptionalObservedBehaviour(judgment, label) {
  if (!hasOwn(judgment, 'observedBehaviour')) return;
  if (judgment.observedBehaviour === null) return;

  requireNonEmptyString(
    judgment.observedBehaviour,
    `${label}.observedBehaviour`
  );
}

function assertEvidenceBasis(value, label, { requireEvidence, requireResponse }) {
  assertArray(value, label);

  if (requireEvidence && value.length === 0) {
    throw new Error(`${label} must contain at least one evidence basis`);
  }

  const seen = new Set();
  for (const [index, basis] of value.entries()) {
    requireNonEmptyString(basis, `${label}[${index}]`);
    if (!EVIDENCE_BASIS_SET.has(basis)) {
      throw new Error(`${label}[${index}] is not a recognized evidence basis`);
    }
    if (seen.has(basis)) {
      throw new Error(`${label} contains duplicate evidence basis ${basis}`);
    }
    seen.add(basis);
  }

  if (requireResponse && !seen.has(EVIDENCE_BASIS_STORED_RESPONSE)) {
    throw new Error(
      `${label} must include ${EVIDENCE_BASIS_STORED_RESPONSE} for direct reproduction evidence`
    );
  }
}

function assertJudgments(judgments, observation, label) {
  assertArray(judgments, label);
  if (judgments.length === 0) {
    throw new Error(`${label} must contain at least one scoped judgment`);
  }

  const availableScopes = new Set(observation.roles.map((role) => role.scope));
  const coveredScopes = new Set();

  judgments.forEach((judgment, judgmentIndex) => {
    const judgmentLabel = `${label}[${judgmentIndex}]`;
    assertPlainObject(judgment, judgmentLabel);
    assertAllowedKeys(judgment, JUDGMENT_KEYS, judgmentLabel);

    const scopes = requireField(judgment, 'scopes', judgmentLabel);
    assertArray(scopes, `${judgmentLabel}.scopes`);
    if (scopes.length === 0) {
      throw new Error(`${judgmentLabel}.scopes must not be empty`);
    }

    const localScopes = new Set();
    scopes.forEach((scope, scopeIndex) => {
      requireNonEmptyString(scope, `${judgmentLabel}.scopes[${scopeIndex}]`);
      if (!availableScopes.has(scope)) {
        throw new Error(
          `${judgmentLabel}.scopes[${scopeIndex}] is not a role of this observation`
        );
      }
      if (localScopes.has(scope)) {
        throw new Error(`${judgmentLabel}.scopes contains duplicate ${scope}`);
      }
      if (coveredScopes.has(scope)) {
        throw new Error(`${scope} is covered by more than one judgment`);
      }
      localScopes.add(scope);
      coveredScopes.add(scope);
    });

    const state = requireNonEmptyString(
      requireField(judgment, 'state', judgmentLabel),
      `${judgmentLabel}.state`
    );
    if (
      state !== JUDGMENT_STATE_CLASSIFIED &&
      state !== JUDGMENT_STATE_DEFERRED
    ) {
      throw new Error(`${judgmentLabel}.state is not recognized`);
    }

    const classification = requireField(
      judgment,
      'classification',
      judgmentLabel
    );
    const behaviourUnderReview = requireField(
      judgment,
      'behaviourUnderReview',
      judgmentLabel
    );

    if (state === JUDGMENT_STATE_DEFERRED) {
      if (classification !== null) {
        throw new Error(
          `${judgmentLabel}.classification must be null when judgment state is deferred`
        );
      }
      assertBehaviourUnderReview(
        behaviourUnderReview,
        `${judgmentLabel}.behaviourUnderReview`,
        { allowNull: true }
      );
      assertOptionalObservedBehaviour(judgment, judgmentLabel);
    } else {
      if (!RELEVANCE_CLASSIFICATION_SET.has(classification)) {
        throw new Error(`${judgmentLabel}.classification is not recognized`);
      }
      assertBehaviourUnderReview(
        behaviourUnderReview,
        `${judgmentLabel}.behaviourUnderReview`,
        { allowNull: false }
      );

      if (classification === CLASSIFICATION_DIRECT_REPRODUCTION) {
        requireNonEmptyString(
          requireField(judgment, 'observedBehaviour', judgmentLabel),
          `${judgmentLabel}.observedBehaviour`
        );
      } else {
        assertOptionalObservedBehaviour(judgment, judgmentLabel);
      }
    }

    assertEvidenceBasis(
      requireField(judgment, 'evidenceBasis', judgmentLabel),
      `${judgmentLabel}.evidenceBasis`,
      {
        requireEvidence: state === JUDGMENT_STATE_CLASSIFIED,
        requireResponse:
          classification === CLASSIFICATION_DIRECT_REPRODUCTION,
      }
    );

    requireNonEmptyString(
      requireField(judgment, 'rationale', judgmentLabel),
      `${judgmentLabel}.rationale`
    );

    const decisionSource = requireNonEmptyString(
      requireField(judgment, 'decisionSource', judgmentLabel),
      `${judgmentLabel}.decisionSource`
    );
    if (decisionSource !== DECISION_SOURCE_CSE_CONFIRMED) {
      throw new Error(
        `${judgmentLabel}.decisionSource must be ${DECISION_SOURCE_CSE_CONFIRMED}`
      );
    }

    assertCanonicalUtcTimestamp(
      requireField(judgment, 'decidedAt', judgmentLabel),
      `${judgmentLabel}.decidedAt`
    );
  });

  for (const scope of availableScopes) {
    if (!coveredScopes.has(scope)) {
      throw new Error(`${label} does not cover observation scope ${scope}`);
    }
  }
}

// Validates an already supplied result and returns the exact same object.
// It never supplies defaults, creates deferred judgments, or derives semantic
// content from the investigation.
export function assertValidPlaygroundEvidenceRelevanceResult(
  observations,
  result
) {
  const observationsByIdentity = assertObservationList(observations);

  assertPlainObject(result, 'result');
  assertAllowedKeys(result, RESULT_KEYS, 'result');

  const assessments = requireField(result, 'assessments', 'result');
  assertArray(assessments, 'result.assessments');

  if (assessments.length !== observations.length) {
    throw new Error(
      'result.assessments must contain exactly one assessment per observation'
    );
  }

  const assessedIdentities = new Set();

  assessments.forEach((assessment, assessmentIndex) => {
    const label = `result.assessments[${assessmentIndex}]`;
    assertPlainObject(assessment, label);
    assertAllowedKeys(assessment, ASSESSMENT_KEYS, label);

    const observationRef = assertObservationRef(
      requireField(assessment, 'observationRef', label),
      `${label}.observationRef`
    );
    const identity = observationIdentity(observationRef);
    const observation = observationsByIdentity.get(identity);

    if (!observation) {
      throw new Error(`${label} references an unknown observation`);
    }
    if (assessedIdentities.has(identity)) {
      throw new Error(`${label} duplicates an existing observation assessment`);
    }

    assertRolesMatch(
      requireField(assessment, 'roles', label),
      observation.roles,
      `${label}.roles`
    );
    assertJudgments(
      requireField(assessment, 'judgments', label),
      observation,
      `${label}.judgments`
    );

    assessedIdentities.add(identity);
  });

  for (const identity of observationsByIdentity.keys()) {
    if (!assessedIdentities.has(identity)) {
      throw new Error('result is missing an assembled observation assessment');
    }
  }

  return result;
}
