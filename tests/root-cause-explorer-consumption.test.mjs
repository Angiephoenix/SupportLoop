import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildRootCauseExplorerConsumption,
  ROOT_CAUSE_EFFECT_DIAGNOSTIC_BRANCH,
  ROOT_CAUSE_EFFECT_DISCRIMINATING_CHECK,
} from '../scripts/root-cause-explorer-consumption.mjs';
import {
  printRootCauseExplorerTimelineResult,
} from '../scripts/root-cause-explorer-lifecycle.mjs';
import {
  appendCompletedRelevance,
  appendRootCauseExplorer,
  makeMatchedCheckpoint,
} from './support/verdict-fixtures.mjs';
import {
  SOURCE_CACHE,
  SOURCE_FIXTURE,
  SOURCE_LIVE,
} from '../scripts/rerun.mjs';
import {
  REQUEST_BINDING_CLAIMED,
  REQUEST_BINDING_UNBOUND,
  SOURCE_COMPLETENESS_COMPLETE,
} from '../scripts/response-body-evidence.mjs';
import {
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
  SCOPE_REPORTED_REQUEST,
} from '../scripts/playground-evidence-relevance.mjs';
import {
  buildDownstreamGuidanceExpectation,
} from '../scripts/verdict-downstream-consumption.mjs';

const SPELLING_FIX_RESULT = {
  search_information: {
    organic_results_state:
      'Some results for exact spelling but showing fixed spelling',
  },
};

function operationalRootCauseExplorerCase(responseBody) {
  const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
  artifact.timeline[4].result.result.result = responseBody;
  const completed = appendRootCauseExplorer(artifact);
  return {
    artifact: completed,
    relevanceStep: completed.timeline[8],
    step: completed.timeline[9],
  };
}

function renderRootCauseExplorer(step) {
  const lines = [];
  const originalLog = console.log;
  console.log = (...values) => lines.push(values.join(' '));
  try {
    printRootCauseExplorerTimelineResult(step);
  } finally {
    console.log = originalLog;
  }
  return lines.join('\n');
}

function assessmentForOwner(artifact, responseOwnerStepId) {
  const assessment = artifact.timeline[8].result.assessments.find(
    (candidate) =>
      candidate.observationRef.responseOwnerStepId === responseOwnerStepId
  );
  assert.ok(assessment, `expected assessment for ${responseOwnerStepId}`);
  return assessment;
}

function classifyReportedAsNonMaterial(artifact) {
  const assessment = artifact.timeline[8].result.assessments.find(
    (candidate) =>
      candidate.roles.some(
        (role) => role.scope === SCOPE_REPORTED_REQUEST
      )
  );
  assert.ok(assessment, 'expected a reported-request assessment');
  const judgment = assessment.judgments.find((candidate) =>
    candidate.scopes.includes(SCOPE_REPORTED_REQUEST)
  );
  assert.ok(judgment, 'expected a reported-request judgment');
  judgment.classification = CLASSIFICATION_NON_MATERIAL_CONTEXT;
}

function operationalGuidance(artifact) {
  return buildDownstreamGuidanceExpectation(artifact, {
    operationalRootCauseExplorer: true,
  });
}

test('a governed branch and check become bounded downstream effects', () => {
  const { step, relevanceStep } = operationalRootCauseExplorerCase({
    search_information: {
      organic_results_state:
        'Some results for exact spelling but showing fixed spelling',
    },
  });
  const consumption = buildRootCauseExplorerConsumption(
    step,
    relevanceStep
  );

  assert.deepEqual(
    consumption.nextBestActionEffects.map((effect) => effect.kind),
    [
      ROOT_CAUSE_EFFECT_DIAGNOSTIC_BRANCH,
      ROOT_CAUSE_EFFECT_DISCRIMINATING_CHECK,
    ]
  );
  assert.match(
    consumption.nextBestActionEffects[0].instruction,
    /evidence-backed direction, not a probable or confirmed root cause/
  );
  assert.match(
    consumption.nextBestActionEffects[1].instruction,
    /Obtain a complete response body/
  );
  assert.match(
    consumption.customerCommunicationEffects[0].instruction,
    /Do not describe .* as a probable or confirmed cause/
  );
  assert.match(
    consumption.customerCommunicationEffects[1].instruction,
    /only as the next evidence check/
  );
  assert.equal(
    Object.hasOwn(
      consumption.nextBestActionEffects[0],
      'rootCause'
    ),
    false
  );
});

test('the nearby negative spelling state remains branch-free and action-free', () => {
  const { step, relevanceStep } = operationalRootCauseExplorerCase({
    search_information: {
      organic_results_state: 'Results for exact spelling',
    },
  });

  assert.equal(
    step.result.explorations[0].outcome,
    'insufficient_diagnostic_evidence'
  );
  assert.deepEqual(buildRootCauseExplorerConsumption(step, relevanceStep), {
    nextBestActionEffects: [],
    customerCommunicationEffects: [],
  });
});

test('insufficient diagnostic evidence does not manufacture generic diagnostic actions', () => {
  const { step, relevanceStep } = operationalRootCauseExplorerCase({
    organic_results: [{ position: 1 }],
  });

  assert.deepEqual(buildRootCauseExplorerConsumption(step, relevanceStep), {
    nextBestActionEffects: [],
    customerCommunicationEffects: [],
  });
});

test('insufficient diagnostic evidence preserves only an already persisted bounded gap-closing check', () => {
  const { step, relevanceStep } = operationalRootCauseExplorerCase({
    search_information: {
      organic_results_state:
        'Some results for exact spelling but showing fixed spelling',
    },
  });
  step.result.explorations[0].outcome =
    'insufficient_diagnostic_evidence';
  step.result.explorations[0].diagnosticBranches = [];
  const consumption = buildRootCauseExplorerConsumption(
    step,
    relevanceStep
  );

  assert.deepEqual(
    consumption.nextBestActionEffects.map((effect) => effect.kind),
    [ROOT_CAUSE_EFFECT_DISCRIMINATING_CHECK]
  );
  assert.equal(
    consumption.nextBestActionEffects.some(
      (effect) => effect.kind === ROOT_CAUSE_EFFECT_DIAGNOSTIC_BRANCH
    ),
    false
  );
  assert.match(
    consumption.customerCommunicationEffects[0].instruction,
    /only as the next evidence check/
  );
});

for (const sourceCase of [
  {
    name: 'live response',
    servedFrom: SOURCE_LIVE,
    freshness: 'live',
    renderedFreshness: 'live response',
    limitation: null,
  },
  {
    name: 'fresh cache',
    servedFrom: SOURCE_CACHE,
    freshness: 'fresh_cache',
    renderedFreshness: 'fresh local cache',
    limitation: null,
  },
  {
    name: 'stale cache',
    servedFrom: `${SOURCE_CACHE} (stale)`,
    freshness: 'stale_cache',
    renderedFreshness:
      'stale local cache; historical limitation applies',
    limitation: /stale historical evidence/,
  },
  {
    name: 'committed fixture',
    servedFrom: SOURCE_FIXTURE,
    freshness: 'fixture',
    renderedFreshness:
      'committed fixture; test or demo provenance only',
    limitation: /test or demo provenance/,
  },
]) {
  test(`${sourceCase.name} diagnostic effects preserve response and knowledge provenance`, () => {
    const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
    artifact.timeline[4].result.servedFrom = sourceCase.servedFrom;
    artifact.timeline[4].result.result.result = {
      search_information: {
        organic_results_state:
          'Some results for exact spelling but showing fixed spelling',
      },
    };
    const step = appendRootCauseExplorer(artifact).timeline[9];
    const exploration = step.result.explorations[0];
    const persistedEvidence = step.inputs.responseBodyEvidence[0];
    const consumption = buildRootCauseExplorerConsumption(
      step,
      artifact.timeline[8]
    );
    const rendered = renderRootCauseExplorer(step);

    for (const effect of [
      ...consumption.nextBestActionEffects,
      ...consumption.customerCommunicationEffects,
    ]) {
      assert.deepEqual(
        effect.evidenceProvenance.responseProvenance,
        persistedEvidence.provenance
      );
      assert.deepEqual(
        effect.evidenceProvenance.sourceCompleteness,
        persistedEvidence.representation.truncation.sourceCompleteness
      );
      assert.equal(
        effect.evidenceProvenance.freshness.classification,
        sourceCase.freshness
      );
      assert.deepEqual(
        effect.evidenceProvenance.responseProvenance.requestBinding,
        persistedEvidence.provenance.requestBinding
      );
      assert.equal(
        effect.evidenceProvenance.responseProvenance.requestBinding.status,
        'system_established'
      );
      assert.deepEqual(
        effect.diagnosticKnowledge,
        exploration.diagnosticKnowledge
      );
    }

    const checkEffect = consumption.nextBestActionEffects.find(
      (effect) =>
        effect.kind === ROOT_CAUSE_EFFECT_DISCRIMINATING_CHECK
    );
    assert.deepEqual(
      checkEffect.diagnosticKnowledgeRefs,
      exploration.discriminatingChecks[0].support
        .diagnosticKnowledgeRefs
    );
    assert.ok(
      rendered.includes(
        `source: ${sourceCase.servedFrom} | ${sourceCase.renderedFreshness}`
      )
    );
    assert.match(rendered, /request binding: system_established/);
    assert.match(rendered, /source completeness:/);
    assert.match(rendered, /Diagnostic knowledge provenance:/);
    assert.ok(rendered.includes(exploration.diagnosticKnowledge[0].knowledgeId));
    if (
      persistedEvidence.representation.truncation.sourceCompleteness
        .status !== SOURCE_COMPLETENESS_COMPLETE
    ) {
      assert.match(
        consumption.nextBestActionEffects[0].instruction,
        /source completeness remains/i
      );
      assert.match(
        consumption.customerCommunicationEffects[0].instruction,
        /source completeness remains/i
      );
    }

    if (sourceCase.limitation) {
      assert.match(
        consumption.customerCommunicationEffects[0].instruction,
        sourceCase.limitation
      );
    } else {
      assert.doesNotMatch(
        consumption.customerCommunicationEffects[0].instruction,
        /stale historical evidence|test or demo provenance/
      );
    }
  });
}

for (const bindingCase of [
  {
    status: REQUEST_BINDING_CLAIMED,
    requestReference: {
      timelineStepId: 'reported_search_rerun',
      cacheKey: 'reported-cache-key',
    },
    limitation: /claimed request binding must not be presented as established/,
  },
  {
    status: REQUEST_BINDING_UNBOUND,
    requestReference: null,
    limitation: /not bound to the customer request/,
  },
]) {
  test(`${bindingCase.status} request binding is preserved without strengthening`, () => {
    const { step, relevanceStep } = operationalRootCauseExplorerCase({
      search_information: {
        organic_results_state:
          'Some results for exact spelling but showing fixed spelling',
      },
    });
    step.inputs.responseBodyEvidence[0].provenance.requestBinding = {
      status: bindingCase.status,
      requestReference: bindingCase.requestReference,
    };
    const consumption = buildRootCauseExplorerConsumption(
      step,
      relevanceStep
    );

    for (const effect of [
      ...consumption.nextBestActionEffects,
      ...consumption.customerCommunicationEffects,
    ]) {
      assert.deepEqual(
        effect.evidenceProvenance.responseProvenance.requestBinding,
        {
          status: bindingCase.status,
          requestReference: bindingCase.requestReference,
        }
      );
    }
    assert.match(
      consumption.customerCommunicationEffects[0].instruction,
      bindingCase.limitation
    );
  });
}

test('distinct reported and customer RCE findings retain their separate relevance scopes', () => {
  const artifact = appendCompletedRelevance(
    makeMatchedCheckpoint({ sameCache: false })
  );
  artifact.timeline[4].result.result.result = SPELLING_FIX_RESULT;
  artifact.timeline[5].result.result.result = SPELLING_FIX_RESULT;
  classifyReportedAsNonMaterial(artifact);
  const completed = appendRootCauseExplorer(artifact);
  const guidance = operationalGuidance(completed);
  const nextEffects =
    guidance.nextBestAction.result.rootCauseExplorerEffects;
  const communicationEffects =
    guidance.customerCommunication.result.rootCauseExplorerEffects;

  assert.equal(nextEffects.length, 4);
  assert.equal(communicationEffects.length, 4);
  const reportedAssessment = assessmentForOwner(
    completed,
    'reported_search_rerun'
  );
  const customerAssessment = assessmentForOwner(
    completed,
    'customer_search_rerun'
  );
  const reportedEffects = nextEffects.filter(
    (effect) =>
      effect.responseEvidenceRef.responseOwnerStepId ===
      'reported_search_rerun'
  );
  const customerEffects = nextEffects.filter(
    (effect) =>
      effect.responseEvidenceRef.responseOwnerStepId ===
      'customer_search_rerun'
  );

  assert.equal(reportedEffects.length, 2);
  assert.equal(customerEffects.length, 2);
  for (const effect of reportedEffects) {
    assert.deepEqual(
      effect.playgroundEvidenceRelevance,
      reportedAssessment
    );
    assert.match(effect.instruction, /Do not operationalize/);
    assert.match(effect.instruction, /non-material executable context/);
    assert.match(effect.instruction, /Do not transfer it into the customer case/);
  }
  for (const effect of customerEffects) {
    assert.deepEqual(
      effect.playgroundEvidenceRelevance,
      customerAssessment
    );
    assert.match(
      effect.instruction,
      /Apply it only to customer-request scope as relevant baseline evidence/
    );
    assert.doesNotMatch(
      effect.instruction,
      /reported-request scope is excluded/
    );
  }
  for (const effect of communicationEffects.filter(
    (candidate) =>
      candidate.responseEvidenceRef.responseOwnerStepId ===
      'reported_search_rerun'
  )) {
    assert.match(
      effect.instruction,
      /Do not use this finding as customer-case guidance/
    );
  }
});

test('same-cache RCE effects remain one response identity with separate customer and reported judgments', () => {
  const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
  artifact.timeline[4].result.result.result = SPELLING_FIX_RESULT;
  classifyReportedAsNonMaterial(artifact);
  const completed = appendRootCauseExplorer(artifact);
  const guidance = operationalGuidance(completed);
  const assessment = completed.timeline[8].result.assessments[0];
  const nextEffects =
    guidance.nextBestAction.result.rootCauseExplorerEffects;
  const communicationEffects =
    guidance.customerCommunication.result.rootCauseExplorerEffects;

  assert.equal(completed.timeline[9].result.explorations.length, 1);
  assert.equal(nextEffects.length, 2);
  assert.equal(communicationEffects.length, 2);
  assert.deepEqual(
    new Set(
      nextEffects.map(
        (effect) =>
          `${effect.responseEvidenceRef.responseOwnerStepId}:${effect.responseEvidenceRef.cacheKey}`
      )
    ).size,
    1
  );
  assert.deepEqual(
    assessment.roles.map((role) => role.scope),
    ['reported_request', 'customer_request']
  );
  for (const effect of [
    ...nextEffects,
    ...communicationEffects,
  ]) {
    assert.deepEqual(effect.playgroundEvidenceRelevance, assessment);
    assert.match(effect.instruction, /reported-request scope is excluded/);
  }
  for (const effect of nextEffects) {
    assert.match(
      effect.instruction,
      /Apply it only to customer-request scope as relevant baseline evidence/
    );
  }
  for (const effect of communicationEffects) {
    assert.match(
      effect.instruction,
      /For the customer request it remains relevant baseline evidence/
    );
  }
});

test('reported-only RCE findings cannot become customer-case guidance', () => {
  const artifact = appendCompletedRelevance(
    makeMatchedCheckpoint({ customerState: null })
  );
  artifact.timeline[4].result.result.result = SPELLING_FIX_RESULT;
  const completed = appendRootCauseExplorer(artifact);
  const guidance = operationalGuidance(completed);
  const assessment = completed.timeline[8].result.assessments[0];
  const nextEffects =
    guidance.nextBestAction.result.rootCauseExplorerEffects;
  const communicationEffects =
    guidance.customerCommunication.result.rootCauseExplorerEffects;

  assert.deepEqual(
    assessment.roles.map((role) => role.scope),
    [SCOPE_REPORTED_REQUEST]
  );
  for (const effect of nextEffects) {
    assert.deepEqual(effect.playgroundEvidenceRelevance, assessment);
    assert.match(
      effect.instruction,
      /Apply it only to reported-request scope as relevant baseline evidence/
    );
    assert.match(
      effect.instruction,
      /Do not transfer it into the customer case/
    );
  }
  for (const effect of communicationEffects) {
    assert.deepEqual(effect.playgroundEvidenceRelevance, assessment);
    assert.match(
      effect.instruction,
      /Do not use this finding as customer-case guidance/
    );
  }
});

test('RCE operational consumption fails closed without an exact relevance observation join', () => {
  const { step, relevanceStep } = operationalRootCauseExplorerCase(
    SPELLING_FIX_RESULT
  );
  relevanceStep.result.assessments[0].observationRef.cacheKey =
    'different-response-identity';

  assert.throws(
    () => buildRootCauseExplorerConsumption(step, relevanceStep),
    /must resolve to exactly one persisted Playground relevance assessment/
  );
});

test('a factual Root Cause Explorer skip has no downstream effects', () => {
  const step = {
    id: 'root_cause_explorer',
    status: 'skipped',
    result: null,
  };

  const relevanceStep = {
    id: 'playground_evidence_relevance',
    status: 'skipped',
    result: null,
  };

  assert.deepEqual(buildRootCauseExplorerConsumption(step, relevanceStep), {
    nextBestActionEffects: [],
    customerCommunicationEffects: [],
  });
});
