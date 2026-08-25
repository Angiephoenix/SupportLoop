// scripts/playground-evidence-relevance-consumption.mjs
//
// Pure downstream consumption of already validated Playground evidence
// relevance judgments. This module does not assemble new evidence, create or
// change judgments, infer classifications, persist Timeline steps, or alter
// relevance semantics.

import {
  assemblePlaygroundObservations,
  assertValidPlaygroundEvidenceRelevanceResult,
  CLASSIFICATION_DIRECT_REPRODUCTION,
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
  CLASSIFICATION_RELEVANT_BASELINE,
  JUDGMENT_STATE_DEFERRED,
  SCOPE_CUSTOMER_REQUEST,
  SCOPE_REPORTED_REQUEST,
} from './playground-evidence-relevance.mjs';
import {
  CACHE_MAX_AGE_DAYS,
  SOURCE_CACHE,
  SOURCE_FIXTURE,
} from './rerun.mjs';
import {
  PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
} from './verdict-timeline.mjs';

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

function canonicalTimestamp(value, label) {
  requireNonEmptyString(value, label);
  const parsed = new Date(value);

  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`${label} must be a canonical UTC timestamp`);
  }

  return value;
}

function observationOwner(timeline, observationRef) {
  const owners = timeline.filter(
    (step) =>
      isPlainObject(step) &&
      step.id === observationRef.responseOwnerStepId
  );

  if (owners.length !== 1) {
    throw new Error(
      'Playground relevance consumption requires exactly one response-owning Timeline step'
    );
  }

  const owner = owners[0];
  assertPlainObject(owner.result, `${owner.id}.result`);

  if (owner.result.cacheKey !== observationRef.cacheKey) {
    throw new Error(
      'Playground relevance consumption found a response owner with a different cache key'
    );
  }

  return owner;
}

function evidenceProvenance(owner) {
  const outcome = owner.result;
  const servedFrom =
    typeof outcome.servedFrom === 'string' &&
    outcome.servedFrom.trim() !== ''
      ? outcome.servedFrom
      : null;
  const retrievedAt =
    typeof outcome.retrievedAt === 'string' &&
    outcome.retrievedAt.trim() !== ''
      ? outcome.retrievedAt
      : null;
  const ageDays =
    typeof outcome.ageDays === 'number' && Number.isFinite(outcome.ageDays)
      ? outcome.ageDays
      : null;
  const stale =
    servedFrom === `${SOURCE_CACHE} (stale)` ||
    (typeof outcome.staleNote === 'string' &&
      outcome.staleNote.trim() !== '') ||
    (servedFrom !== SOURCE_FIXTURE &&
      ageDays !== null &&
      ageDays > CACHE_MAX_AGE_DAYS);

  return {
    servedFrom,
    retrievedAt,
    ageDays,
    stale,
    fixture: servedFrom === SOURCE_FIXTURE,
  };
}

function scopeLabel(role) {
  if (role.scope === SCOPE_CUSTOMER_REQUEST) {
    return 'customer request';
  }

  if (role.scope === SCOPE_REPORTED_REQUEST) {
    return `reported request attached to issue #${role.issueNumber}`;
  }

  throw new Error(`unsupported relevance judgment scope ${role.scope}`);
}

function behaviourStatement(judgment) {
  return judgment.behaviourUnderReview?.statement ?? null;
}

function fixtureActionQualifier(provenance) {
  if (!provenance.fixture) return '';
  return ' Treat this committed fixture only as test or demo provenance; it cannot support customer-facing empirical reproduction language.';
}

function fixtureCommunicationQualifier(provenance) {
  if (!provenance.fixture) return '';
  return ' This observation came from a committed fixture and cannot support customer-facing empirical reproduction language.';
}

function staleActionQualifier(provenance) {
  if (!provenance.stale) return '';
  return ' Because the observation is stale, obtain current evidence before describing the behaviour as current.';
}

function staleCommunicationQualifier(provenance) {
  if (!provenance.stale) return '';
  return ' The observation is stale, so do not describe the behaviour as current without a fresh check.';
}

function directInstructions(role, judgment, provenance) {
  if (provenance.fixture) {
    throw new Error(
      'committed fixtures cannot be consumed as direct reproduction evidence'
    );
  }
  requireNonEmptyString(
    provenance.servedFrom,
    'direct reproduction evidence response source'
  );

  const retrievedAt = canonicalTimestamp(
    provenance.retrievedAt,
    'direct reproduction evidence retrieval time'
  );
  const observedBehaviour = requireNonEmptyString(
    judgment.observedBehaviour,
    'direct reproduction evidence observedBehaviour'
  );

  if (role.scope === SCOPE_CUSTOMER_REQUEST) {
    return {
      nextBestAction:
        `Use the customer-request observation only for the exact behaviour it displayed at ${retrievedAt}: "${observedBehaviour}". ` +
        `Do not broaden it to a claim that the customer's issue was reproduced.` +
        staleActionQualifier(provenance),
      customerCommunication:
        `If the customer-request observation is mentioned, say only that this request displayed "${observedBehaviour}" at ${retrievedAt}. ` +
        `Keep the statement limited to that request and time; do not say the customer's issue was reproduced.` +
        staleCommunicationQualifier(provenance),
    };
  }

  return {
    nextBestAction:
      `Use the issue-attached reported-request observation only for the exact behaviour it displayed at ${retrievedAt}: "${observedBehaviour}". ` +
      `Do not transfer this conclusion to the customer request.` +
      staleActionQualifier(provenance),
    customerCommunication:
      `The issue-attached reported request displayed "${observedBehaviour}" at ${retrievedAt}. ` +
      `Do not present it as evidence of what the customer's request displayed.` +
      staleCommunicationQualifier(provenance),
  };
}

function baselineInstructions(role, judgment, provenance) {
  const label = scopeLabel(role);
  const statement = requireNonEmptyString(
    behaviourStatement(judgment),
    'relevant baseline behaviourUnderReview.statement'
  );

  return {
    nextBestAction:
      `Complete the remaining behavioural check for the ${label}: "${statement}". ` +
      `Treat the observation as relevant baseline evidence, not reproduction evidence.` +
      fixtureActionQualifier(provenance),
    customerCommunication:
      `Do not describe the ${label} observation as reproduction evidence. ` +
      `It is relevant baseline evidence for "${statement}", and the remaining behavioural check is still required.` +
      fixtureCommunicationQualifier(provenance),
  };
}

function nonMaterialInstructions(role, judgment, provenance) {
  const label = scopeLabel(role);
  const statement = requireNonEmptyString(
    behaviourStatement(judgment),
    'non-material behaviourUnderReview.statement'
  );

  return {
    nextBestAction:
      `Exclude the ${label} observation from evidence supporting "${statement}". ` +
      `It does not materially test or answer that behaviour.` +
      fixtureActionQualifier(provenance),
    customerCommunication:
      `Do not rely on the ${label} observation when describing "${statement}" to the customer; ` +
      `the CSE classified it as non-material executable context.` +
      fixtureCommunicationQualifier(provenance),
  };
}

function deferredInstructions(role, judgment, provenance) {
  const label = scopeLabel(role);
  const statement = behaviourStatement(judgment);
  const target = statement ? ` about "${statement}"` : '';

  return {
    nextBestAction:
      `Do not rely on the ${label} observation for a behavioural claim${target} until sufficient semantic evidence exists for a CSE classification.` +
      fixtureActionQualifier(provenance),
    customerCommunication:
      `Do not make a customer-facing behavioural claim${target} that relies on the ${label} observation until sufficient semantic evidence exists.` +
      fixtureCommunicationQualifier(provenance),
  };
}

function instructionsFor(role, judgment, provenance) {
  if (judgment.state === JUDGMENT_STATE_DEFERRED) {
    return deferredInstructions(role, judgment, provenance);
  }

  if (
    judgment.classification === CLASSIFICATION_DIRECT_REPRODUCTION
  ) {
    return directInstructions(role, judgment, provenance);
  }

  if (judgment.classification === CLASSIFICATION_RELEVANT_BASELINE) {
    return baselineInstructions(role, judgment, provenance);
  }

  if (judgment.classification === CLASSIFICATION_NON_MATERIAL_CONTEXT) {
    return nonMaterialInstructions(role, judgment, provenance);
  }

  throw new Error(
    `unsupported relevance classification ${judgment.classification}`
  );
}

function effectFor({
  assessment,
  role,
  judgment,
  provenance,
  instruction,
}) {
  return {
    observationRef: {
      responseOwnerStepId:
        assessment.observationRef.responseOwnerStepId,
      cacheKey: assessment.observationRef.cacheKey,
    },
    scope: role.scope,
    judgmentState: judgment.state,
    classification: judgment.classification,
    evidenceProvenance: {
      servedFrom: provenance.servedFrom,
      retrievedAt: provenance.retrievedAt,
      ageDays: provenance.ageDays,
      stale: provenance.stale,
      fixture: provenance.fixture,
    },
    instruction,
  };
}

function emptyConsumption() {
  return {
    nextBestActionEffects: [],
    customerCommunicationEffects: [],
  };
}

// Expands every already validated scoped judgment into one effect for each of
// the two existing downstream consumers. Scope and classification are copied
// unchanged into the derived effect for traceability.
export function buildPlaygroundEvidenceRelevanceConsumption(
  timeline,
  relevanceStep
) {
  if (!Array.isArray(timeline)) {
    throw new Error('timeline must be an array');
  }
  assertPlainObject(relevanceStep, 'Playground evidence relevance step');

  if (relevanceStep.id !== PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID) {
    throw new Error(
      `Playground evidence relevance step id must be ${PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID}`
    );
  }

  if (relevanceStep.status === 'skipped') {
    return emptyConsumption();
  }
  if (relevanceStep.status !== 'completed') {
    throw new Error(
      'Playground evidence relevance consumption requires a completed or skipped relevance step'
    );
  }

  const observations = assemblePlaygroundObservations(timeline);
  assertValidPlaygroundEvidenceRelevanceResult(
    observations,
    relevanceStep.result
  );

  const nextBestActionEffects = [];
  const customerCommunicationEffects = [];

  for (const assessment of relevanceStep.result.assessments) {
    const owner = observationOwner(timeline, assessment.observationRef);
    const provenance = evidenceProvenance(owner);
    const rolesByScope = new Map(
      assessment.roles.map((role) => [role.scope, role])
    );

    for (const judgment of assessment.judgments) {
      for (const scope of judgment.scopes) {
        const role = rolesByScope.get(scope);
        if (!role) {
          throw new Error(
            `relevance judgment scope ${scope} has no matching observation role`
          );
        }

        const instructions = instructionsFor(
          role,
          judgment,
          provenance
        );
        nextBestActionEffects.push(
          effectFor({
            assessment,
            role,
            judgment,
            provenance,
            instruction: instructions.nextBestAction,
          })
        );
        customerCommunicationEffects.push(
          effectFor({
            assessment,
            role,
            judgment,
            provenance,
            instruction: instructions.customerCommunication,
          })
        );
      }
    }
  }

  return {
    nextBestActionEffects,
    customerCommunicationEffects,
  };
}
