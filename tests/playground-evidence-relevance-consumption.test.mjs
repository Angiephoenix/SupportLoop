import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildPlaygroundEvidenceRelevanceConsumption,
} from '../scripts/playground-evidence-relevance-consumption.mjs';
import {
  CLASSIFICATION_DIRECT_REPRODUCTION,
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
  SCOPE_CUSTOMER_REQUEST,
  SCOPE_REPORTED_REQUEST,
} from '../scripts/playground-evidence-relevance.mjs';
import { SOURCE_FIXTURE } from '../scripts/rerun.mjs';
import {
  appendCompletedRelevance,
  appendSkippedRelevance,
  CUSTOMER_CACHE_KEY,
  makeMatchedCheckpoint,
  REPORTED_CACHE_KEY,
  STATE_NO_SEARCH,
  TEST_TIME,
} from './support/verdict-fixtures.mjs';

function consumptionFor(artifact) {
  return buildPlaygroundEvidenceRelevanceConsumption(
    artifact.timeline,
    artifact.timeline[8]
  );
}

function judgmentForScope(artifact, scope) {
  for (const assessment of artifact.timeline[8].result.assessments) {
    const judgment = assessment.judgments.find((candidate) =>
      candidate.scopes.includes(scope)
    );
    if (judgment) return judgment;
  }

  throw new Error(`no judgment found for ${scope}`);
}

function classifyDirect(judgment, observedBehaviour) {
  judgment.classification = CLASSIFICATION_DIRECT_REPRODUCTION;
  judgment.observedBehaviour = observedBehaviour;
}

function effectForScope(effects, scope) {
  const effect = effects.find((candidate) => candidate.scope === scope);
  assert.ok(effect, `expected an effect for ${scope}`);
  return effect;
}

test('preserves same-cache scopes while consuming customer direct and reported baseline judgments', () => {
  const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
  classifyDirect(
    judgmentForScope(artifact, SCOPE_CUSTOMER_REQUEST),
    'Duplicate result positions appeared across the customer request pages.'
  );

  const consumption = consumptionFor(artifact);
  assert.equal(consumption.nextBestActionEffects.length, 2);
  assert.equal(consumption.customerCommunicationEffects.length, 2);

  const customerAction = effectForScope(
    consumption.nextBestActionEffects,
    SCOPE_CUSTOMER_REQUEST
  );
  assert.equal(
    customerAction.classification,
    CLASSIFICATION_DIRECT_REPRODUCTION
  );
  assert.match(
    customerAction.instruction,
    /only for the exact behaviour it displayed at 2026-08-25T12:00:00.000Z/
  );
  assert.match(
    customerAction.instruction,
    /Do not broaden it to a claim that the customer's issue was reproduced/
  );

  const reportedAction = effectForScope(
    consumption.nextBestActionEffects,
    SCOPE_REPORTED_REQUEST
  );
  assert.match(
    reportedAction.instruction,
    /Complete the remaining behavioural check for the reported request attached to issue #4100/
  );
  assert.doesNotMatch(
    reportedAction.instruction,
    /customer's issue was reproduced/
  );
});

test('preserves two distinct observations through both downstream consumers', () => {
  const artifact = appendCompletedRelevance(
    makeMatchedCheckpoint({ sameCache: false })
  );
  const consumption = consumptionFor(artifact);
  const expectedRefs = [
    {
      responseOwnerStepId: 'reported_search_rerun',
      cacheKey: REPORTED_CACHE_KEY,
    },
    {
      responseOwnerStepId: 'customer_search_rerun',
      cacheKey: CUSTOMER_CACHE_KEY,
    },
  ];

  assert.deepEqual(
    consumption.nextBestActionEffects.map(
      (effect) => effect.observationRef
    ),
    expectedRefs
  );
  assert.deepEqual(
    consumption.customerCommunicationEffects.map(
      (effect) => effect.observationRef
    ),
    expectedRefs
  );
  assert.equal(
    new Set(
      consumption.nextBestActionEffects.map(
        (effect) => effect.observationRef.cacheKey
      )
    ).size,
    2
  );
  assert.equal(
    new Set(
      consumption.customerCommunicationEffects.map(
        (effect) => effect.observationRef.cacheKey
      )
    ).size,
    2
  );
});

test('keeps direct reported-request evidence from transferring to the customer request', () => {
  const artifact = appendCompletedRelevance(
    makeMatchedCheckpoint({ customerState: null })
  );
  classifyDirect(
    judgmentForScope(artifact, SCOPE_REPORTED_REQUEST),
    'Duplicate result positions appeared in the issue-attached request.'
  );

  const consumption = consumptionFor(artifact);
  assert.equal(consumption.nextBestActionEffects.length, 1);
  assert.match(
    consumption.nextBestActionEffects[0].instruction,
    /Do not transfer this conclusion to the customer request/
  );
  assert.match(
    consumption.customerCommunicationEffects[0].instruction,
    /Do not present it as evidence of what the customer's request displayed/
  );
});

test('directs the remaining behavioural check for relevant baseline evidence', () => {
  const artifact = appendCompletedRelevance(
    makeMatchedCheckpoint({ customerState: null })
  );
  const consumption = consumptionFor(artifact);

  assert.match(
    consumption.nextBestActionEffects[0].instruction,
    /Complete the remaining behavioural check/
  );
  assert.match(
    consumption.nextBestActionEffects[0].instruction,
    /relevant baseline evidence, not reproduction evidence/
  );
  assert.match(
    consumption.customerCommunicationEffects[0].instruction,
    /Do not describe .* as reproduction evidence/
  );
});

test('excludes non-material executable context from support for the behaviour', () => {
  const artifact = appendCompletedRelevance(
    makeMatchedCheckpoint({ customerState: null })
  );
  judgmentForScope(
    artifact,
    SCOPE_REPORTED_REQUEST
  ).classification = CLASSIFICATION_NON_MATERIAL_CONTEXT;

  const consumption = consumptionFor(artifact);
  assert.match(
    consumption.nextBestActionEffects[0].instruction,
    /^Exclude .* from evidence supporting/
  );
  assert.match(
    consumption.customerCommunicationEffects[0].instruction,
    /Do not rely on .* observation/
  );
});

test('prevents deferred observations from supporting behavioural claims', () => {
  const artifact = appendCompletedRelevance(
    makeMatchedCheckpoint({ customerState: null }),
    { deferred: true }
  );
  const consumption = consumptionFor(artifact);

  assert.match(
    consumption.nextBestActionEffects[0].instruction,
    /Do not rely on .* until sufficient semantic evidence exists for a CSE classification/
  );
  assert.match(
    consumption.customerCommunicationEffects[0].instruction,
    /Do not make a customer-facing behavioural claim/
  );
});

test('time-scopes stale direct evidence and requires a fresh current-behaviour check', () => {
  const checkpoint = makeMatchedCheckpoint({ customerState: null });
  checkpoint.timeline[4].result.servedFrom = 'local cache (stale)';
  checkpoint.timeline[4].result.ageDays = 12;
  checkpoint.timeline[4].result.staleNote =
    'cache entry is 12 days old and was not refreshed';
  const artifact = appendCompletedRelevance(checkpoint);
  classifyDirect(
    judgmentForScope(artifact, SCOPE_REPORTED_REQUEST),
    'Duplicate result positions appeared in the stored response.'
  );

  const consumption = consumptionFor(artifact);
  const effect = consumption.customerCommunicationEffects[0];
  assert.equal(effect.evidenceProvenance.stale, true);
  assert.match(effect.instruction, new RegExp(TEST_TIME));
  assert.match(
    effect.instruction,
    /do not describe the behaviour as current without a fresh check/
  );
});

test('marks non-direct fixture observations as test provenance, not empirical customer evidence', () => {
  const checkpoint = makeMatchedCheckpoint({ customerState: null });
  checkpoint.timeline[4].result.servedFrom = SOURCE_FIXTURE;
  const artifact = appendCompletedRelevance(checkpoint);

  const consumption = consumptionFor(artifact);
  assert.equal(
    consumption.customerCommunicationEffects[0].evidenceProvenance.fixture,
    true
  );
  assert.match(
    consumption.customerCommunicationEffects[0].instruction,
    /cannot support customer-facing empirical reproduction language/
  );
});

test('fails closed if direct evidence is ever paired with fixture provenance', () => {
  const checkpoint = makeMatchedCheckpoint({ customerState: null });
  checkpoint.timeline[4].result.servedFrom = SOURCE_FIXTURE;
  const artifact = appendCompletedRelevance(checkpoint);
  classifyDirect(
    judgmentForScope(artifact, SCOPE_REPORTED_REQUEST),
    'A fixture displayed duplicate positions.'
  );

  assert.throws(
    () => consumptionFor(artifact),
    /committed fixtures cannot be consumed as direct reproduction evidence/
  );
});

test('leaves downstream guidance unchanged for a factual zero-observation relevance skip', () => {
  const checkpoint = makeMatchedCheckpoint({
    reportedState: STATE_NO_SEARCH,
    customerState: null,
  });
  const artifact = appendSkippedRelevance(checkpoint);

  assert.deepEqual(consumptionFor(artifact), {
    nextBestActionEffects: [],
    customerCommunicationEffects: [],
  });
});
