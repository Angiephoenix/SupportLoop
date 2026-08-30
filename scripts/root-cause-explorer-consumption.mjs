// scripts/root-cause-explorer-consumption.mjs
//
// Pure, deterministic composition of an already persisted Root Cause Explorer
// result with the persisted CSE-confirmed Playground relevance assessment for
// the same response identity. This module does not run exploration, add
// knowledge, infer a root cause, collect evidence, write an investigation, or
// draft a reply.

import {
  OUTCOME_BRANCHES_IDENTIFIED,
  OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE,
} from './root-cause-explorer.mjs';
import { ROOT_CAUSE_EXPLORER_STEP_ID } from './root-cause-explorer-lifecycle.mjs';
import {
  REQUEST_BINDING_CLAIMED,
  REQUEST_BINDING_UNBOUND,
  SOURCE_COMPLETENESS_COMPLETE,
} from './response-body-evidence.mjs';
import {
  SOURCE_CACHE,
  SOURCE_FIXTURE,
  SOURCE_LIVE,
} from './rerun.mjs';
import {
  CLASSIFICATION_DIRECT_REPRODUCTION,
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
  CLASSIFICATION_RELEVANT_BASELINE,
  JUDGMENT_STATE_CLASSIFIED,
  JUDGMENT_STATE_DEFERRED,
  SCOPE_CUSTOMER_REQUEST,
  SCOPE_REPORTED_REQUEST,
} from './playground-evidence-relevance.mjs';

export const ROOT_CAUSE_EFFECT_DIAGNOSTIC_BRANCH =
  'diagnostic_branch';
export const ROOT_CAUSE_EFFECT_DISCRIMINATING_CHECK =
  'discriminating_check';

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function emptyConsumption() {
  return {
    nextBestActionEffects: [],
    customerCommunicationEffects: [],
  };
}

function responseReference(exploration, label) {
  if (!isPlainObject(exploration.responseEvidenceRef)) {
    throw new Error(`${label}.responseEvidenceRef must be a plain object`);
  }
  return cloneJson(exploration.responseEvidenceRef);
}

function responseReferenceKey(reference) {
  return `${reference.source}\u0000${reference.responseOwnerStepId ?? ''}\u0000${reference.cacheKey ?? ''}\u0000${reference.evidenceId ?? ''}`;
}

function observationReferenceKey(reference) {
  return `${reference.responseOwnerStepId ?? ''}\u0000${reference.cacheKey ?? ''}`;
}

function relevanceAssessmentForExploration(
  relevanceStep,
  exploration,
  label
) {
  if (!isPlainObject(relevanceStep)) {
    throw new Error(
      'Root Cause Explorer consumption requires the persisted Playground evidence relevance step'
    );
  }
  if (relevanceStep.id !== 'playground_evidence_relevance') {
    throw new Error(
      'Root Cause Explorer consumption received the wrong relevance step'
    );
  }
  if (relevanceStep.status !== 'completed') {
    throw new Error(
      'completed Root Cause Explorer consumption requires completed Playground evidence relevance'
    );
  }
  if (!Array.isArray(relevanceStep.result?.assessments)) {
    throw new Error(
      'Playground evidence relevance result.assessments must be an array'
    );
  }

  const expectedKey = observationReferenceKey(
    exploration.responseEvidenceRef
  );
  const matches = relevanceStep.result.assessments.filter(
    (assessment) =>
      isPlainObject(assessment) &&
      isPlainObject(assessment.observationRef) &&
      observationReferenceKey(assessment.observationRef) === expectedKey
  );
  if (matches.length !== 1) {
    throw new Error(
      `${label} must resolve to exactly one persisted Playground relevance assessment`
    );
  }
  return matches[0];
}

function scopedRelevanceJudgments(assessment, label) {
  if (!Array.isArray(assessment.roles) || assessment.roles.length === 0) {
    throw new Error(`${label}.roles must be a non-empty array`);
  }
  if (
    !Array.isArray(assessment.judgments) ||
    assessment.judgments.length === 0
  ) {
    throw new Error(`${label}.judgments must be a non-empty array`);
  }

  const roleScopes = new Set();
  for (const [index, role] of assessment.roles.entries()) {
    if (!isPlainObject(role)) {
      throw new Error(`${label}.roles[${index}] must be a plain object`);
    }
    const scope = requireNonEmptyString(
      role.scope,
      `${label}.roles[${index}].scope`
    );
    if (
      scope !== SCOPE_CUSTOMER_REQUEST &&
      scope !== SCOPE_REPORTED_REQUEST
    ) {
      throw new Error(`${label}.roles[${index}].scope is not recognized`);
    }
    if (roleScopes.has(scope)) {
      throw new Error(`${label}.roles contains duplicate scope ${scope}`);
    }
    roleScopes.add(scope);
  }

  const scoped = [];
  const coveredScopes = new Set();
  for (const [judgmentIndex, judgment] of assessment.judgments.entries()) {
    const judgmentLabel = `${label}.judgments[${judgmentIndex}]`;
    if (!isPlainObject(judgment)) {
      throw new Error(`${judgmentLabel} must be a plain object`);
    }
    if (!Array.isArray(judgment.scopes) || judgment.scopes.length === 0) {
      throw new Error(`${judgmentLabel}.scopes must be a non-empty array`);
    }
    for (const scope of judgment.scopes) {
      if (!roleScopes.has(scope)) {
        throw new Error(
          `${judgmentLabel} references scope ${scope} without an observation role`
        );
      }
      if (coveredScopes.has(scope)) {
        throw new Error(
          `${label} covers relevance scope ${scope} more than once`
        );
      }
      coveredScopes.add(scope);

      if (judgment.state === JUDGMENT_STATE_DEFERRED) {
        scoped.push({
          scope,
          judgmentState: judgment.state,
          classification: null,
          operationallyEligible: false,
        });
        continue;
      }
      if (judgment.state !== JUDGMENT_STATE_CLASSIFIED) {
        throw new Error(
          `${judgmentLabel}.state is not recognized for operational consumption`
        );
      }
      if (
        judgment.classification !== CLASSIFICATION_DIRECT_REPRODUCTION &&
        judgment.classification !== CLASSIFICATION_RELEVANT_BASELINE &&
        judgment.classification !== CLASSIFICATION_NON_MATERIAL_CONTEXT
      ) {
        throw new Error(
          `${judgmentLabel}.classification is not recognized for operational consumption`
        );
      }
      scoped.push({
        scope,
        judgmentState: judgment.state,
        classification: judgment.classification,
        operationallyEligible:
          judgment.classification === CLASSIFICATION_DIRECT_REPRODUCTION ||
          judgment.classification === CLASSIFICATION_RELEVANT_BASELINE,
      });
    }
  }

  if (coveredScopes.size !== roleScopes.size) {
    throw new Error(`${label} does not cover every observation role scope`);
  }
  return scoped;
}

function scopeLabel(scope) {
  if (scope === SCOPE_CUSTOMER_REQUEST) return 'customer-request scope';
  if (scope === SCOPE_REPORTED_REQUEST) return 'reported-request scope';
  throw new Error(`unsupported relevance scope ${scope}`);
}

function eligibleScopeDescription(scopedJudgment) {
  const label = scopeLabel(scopedJudgment.scope);
  if (
    scopedJudgment.classification === CLASSIFICATION_DIRECT_REPRODUCTION
  ) {
    return `${label} as direct reproduction evidence limited to that exact request and recorded time`;
  }
  return `${label} as relevant baseline evidence, not reproduction evidence`;
}

function excludedScopeDescription(scopedJudgment) {
  const label = scopeLabel(scopedJudgment.scope);
  if (
    scopedJudgment.classification === CLASSIFICATION_NON_MATERIAL_CONTEXT
  ) {
    return `${label} is excluded because the CSE classified it as non-material executable context`;
  }
  return `${label} remains deferred and cannot support operational diagnostic guidance`;
}

function relevanceBoundary(assessment, label) {
  const scopedJudgments = scopedRelevanceJudgments(assessment, label);
  const eligible = scopedJudgments.filter(
    (judgment) => judgment.operationallyEligible
  );
  const excluded = scopedJudgments.filter(
    (judgment) => !judgment.operationallyEligible
  );
  const customerJudgment = scopedJudgments.find(
    (judgment) => judgment.scope === SCOPE_CUSTOMER_REQUEST
  );
  return {
    scopedJudgments,
    eligible,
    excluded,
    customerJudgment,
    customerEligible: Boolean(customerJudgment?.operationallyEligible),
  };
}

function actionWithRelevanceBoundary(
  positiveInstruction,
  findingLabel,
  boundary,
  evidenceQualifier
) {
  const exclusions = boundary.excluded.map(excludedScopeDescription);
  if (boundary.eligible.length === 0) {
    return (
      `Do not operationalize ${findingLabel} for the scoped investigation. ` +
      `${exclusions.join('. ')}.` +
      evidenceQualifier +
      (boundary.customerEligible
        ? ''
        : ' Do not transfer it into the customer case.')
    );
  }

  const eligible = boundary.eligible.map(eligibleScopeDescription);
  return (
    positiveInstruction +
    evidenceQualifier +
    ` Apply it only to ${eligible.join('; ')}.` +
    (exclusions.length > 0 ? ` ${exclusions.join('. ')}.` : '') +
    (boundary.customerEligible
      ? ''
      : ' Do not transfer it into the customer case.')
  );
}

function communicationWithRelevanceBoundary(
  baseInstruction,
  boundary
) {
  const exclusions = boundary.excluded.map(excludedScopeDescription);
  let customerBoundary;
  if (!boundary.customerEligible) {
    customerBoundary =
      'Do not use this finding as customer-case guidance.';
  } else if (
    boundary.customerJudgment.classification ===
    CLASSIFICATION_DIRECT_REPRODUCTION
  ) {
    customerBoundary =
      'Any customer-case use remains limited to the exact customer request and recorded time.';
  } else {
    customerBoundary =
      'For the customer request it remains relevant baseline evidence, not reproduction evidence.';
  }

  return (
    `${baseInstruction} ${customerBoundary}` +
    (exclusions.length > 0 ? ` ${exclusions.join('. ')}.` : '')
  );
}

function freshnessClassification(servedFrom) {
  if (servedFrom === SOURCE_LIVE) return 'live';
  if (servedFrom === SOURCE_CACHE) return 'fresh_cache';
  if (servedFrom === `${SOURCE_CACHE} (stale)`) return 'stale_cache';
  if (servedFrom === SOURCE_FIXTURE) return 'fixture';
  return 'unknown';
}

function evidenceForExploration(rootCauseExplorerStep, exploration, label) {
  const evidence = rootCauseExplorerStep.inputs?.responseBodyEvidence;
  if (!Array.isArray(evidence)) {
    throw new Error(
      'Root Cause Explorer consumption requires persisted responseBodyEvidence inputs'
    );
  }
  const expectedKey = responseReferenceKey(exploration.responseEvidenceRef);
  const matches = evidence.filter(
    (item) =>
      isPlainObject(item) &&
      isPlainObject(item.responseEvidenceRef) &&
      responseReferenceKey(item.responseEvidenceRef) === expectedKey
  );
  if (matches.length !== 1) {
    throw new Error(
      `${label} must resolve to exactly one persisted Response Body evidence input`
    );
  }
  return matches[0];
}

function operationalEvidenceProvenance(evidence, label) {
  if (!isPlainObject(evidence.provenance)) {
    throw new Error(`${label}.provenance must be a plain object`);
  }
  const sourceCompleteness =
    evidence.representation?.truncation?.sourceCompleteness;
  if (!isPlainObject(sourceCompleteness)) {
    throw new Error(
      `${label}.representation.truncation.sourceCompleteness must be a plain object`
    );
  }
  const servedFrom = evidence.provenance.origin?.servedFrom ?? null;
  const classification = freshnessClassification(servedFrom);

  return {
    responseProvenance: cloneJson(evidence.provenance),
    sourceCompleteness: cloneJson(sourceCompleteness),
    freshness: {
      classification,
      historicalLimitation:
        classification === 'stale_cache' || classification === 'fixture',
    },
  };
}

function knowledgeForRefs(exploration, refs, label) {
  if (!Array.isArray(refs)) {
    throw new Error(`${label} must be an array`);
  }
  if (!Array.isArray(exploration.diagnosticKnowledge)) {
    throw new Error(
      'Root Cause Explorer exploration.diagnosticKnowledge must be an array'
    );
  }
  const byId = new Map(
    exploration.diagnosticKnowledge.map((knowledge) => [
      knowledge.knowledgeId,
      knowledge,
    ])
  );
  return refs.map((knowledgeId) => {
    const knowledge = byId.get(knowledgeId);
    if (!knowledge) {
      throw new Error(`${label} references unknown diagnostic knowledge ${knowledgeId}`);
    }
    return cloneJson(knowledge);
  });
}

function evidenceActionQualifier(provenance) {
  const qualifiers = [];
  if (provenance.freshness.classification === 'stale_cache') {
    qualifiers.push(
      'The supporting response came from a stale cache, so keep this diagnostic finding historical and obtain current evidence before treating it as current.'
    );
  }
  if (provenance.freshness.classification === 'fixture') {
    qualifiers.push(
      'The supporting response came from a committed fixture; treat it only as test or demo provenance, not customer-facing empirical evidence.'
    );
  }
  const binding = provenance.responseProvenance.requestBinding?.status;
  if (binding === REQUEST_BINDING_UNBOUND) {
    qualifiers.push(
      'The evidence is unbound to a request; do not transfer the finding to a customer request.'
    );
  } else if (binding === REQUEST_BINDING_CLAIMED) {
    qualifiers.push(
      'The request binding is claimed rather than established; do not strengthen it.'
    );
  }
  if (
    provenance.sourceCompleteness.status !== SOURCE_COMPLETENESS_COMPLETE
  ) {
    qualifiers.push(
      `Response source completeness remains ${provenance.sourceCompleteness.status}; do not infer facts from unavailable content.`
    );
  }
  return qualifiers.length > 0 ? ` ${qualifiers.join(' ')}` : '';
}

function evidenceCommunicationQualifier(provenance) {
  const qualifiers = [];
  if (provenance.freshness.classification === 'stale_cache') {
    qualifiers.push(
      'The supporting response is stale historical evidence; do not describe the diagnostic observation as current without fresh evidence.'
    );
  }
  if (provenance.freshness.classification === 'fixture') {
    qualifiers.push(
      'The supporting response is committed-fixture test or demo provenance and cannot support customer-facing empirical language.'
    );
  }
  const binding = provenance.responseProvenance.requestBinding?.status;
  if (binding === REQUEST_BINDING_UNBOUND) {
    qualifiers.push(
      'The evidence is not bound to the customer request.'
    );
  } else if (binding === REQUEST_BINDING_CLAIMED) {
    qualifiers.push(
      'Its claimed request binding must not be presented as established.'
    );
  }
  if (
    provenance.sourceCompleteness.status !== SOURCE_COMPLETENESS_COMPLETE
  ) {
    qualifiers.push(
      `Response source completeness remains ${provenance.sourceCompleteness.status}.`
    );
  }
  return qualifiers.length > 0 ? ` ${qualifiers.join(' ')}` : '';
}

function explorationEffects(
  rootCauseExplorerStep,
  relevanceStep,
  exploration,
  explorationIndex,
  { includeBranches }
) {
  const label = `root_cause_explorer.result.explorations[${explorationIndex}]`;
  const responseEvidenceRef = responseReference(exploration, label);
  const evidence = evidenceForExploration(
    rootCauseExplorerStep,
    exploration,
    label
  );
  const evidenceProvenance = operationalEvidenceProvenance(
    evidence,
    `${label} Response Body evidence`
  );
  const actionQualifier = evidenceActionQualifier(evidenceProvenance);
  const communicationQualifier =
    evidenceCommunicationQualifier(evidenceProvenance);
  const relevanceAssessment = relevanceAssessmentForExploration(
    relevanceStep,
    exploration,
    label
  );
  const boundary = relevanceBoundary(
    relevanceAssessment,
    `${label} Playground relevance assessment`
  );
  const nextBestActionEffects = [];
  const customerCommunicationEffects = [];

  const branches = includeBranches
    ? exploration.diagnosticBranches
    : [];
  for (const [branchIndex, branch] of branches.entries()) {
    if (!isPlainObject(branch)) {
      throw new Error(`${label}.diagnosticBranches[${branchIndex}] must be a plain object`);
    }
    const branchId = requireNonEmptyString(
      branch.branchId,
      `${label}.diagnosticBranches[${branchIndex}].branchId`
    );
    const title = requireNonEmptyString(
      branch.title,
      `${label}.diagnosticBranches[${branchIndex}].title`
    );
    const description = requireNonEmptyString(
      branch.description,
      `${label}.diagnosticBranches[${branchIndex}].description`
    );

    const shared = {
      kind: ROOT_CAUSE_EFFECT_DIAGNOSTIC_BRANCH,
      responseEvidenceRef: cloneJson(responseEvidenceRef),
      evidenceProvenance: cloneJson(evidenceProvenance),
      playgroundEvidenceRelevance: cloneJson(relevanceAssessment),
      branchId,
      title,
      observableFactRefs: cloneJson(branch.observableFactRefs),
      diagnosticKnowledgeRefs: cloneJson(branch.diagnosticKnowledgeRefs),
      diagnosticKnowledge: knowledgeForRefs(
        exploration,
        branch.diagnosticKnowledgeRefs,
        `${label}.diagnosticBranches[${branchIndex}].diagnosticKnowledgeRefs`
      ),
    };

    nextBestActionEffects.push({
      ...shared,
      instruction: actionWithRelevanceBoundary(
        `Investigate the bounded diagnostic branch "${title}": ${description} ` +
          'Treat it as an evidence-backed direction, not a probable or confirmed root cause.',
        `the bounded diagnostic branch "${title}"`,
        boundary,
        actionQualifier
      ),
    });
    customerCommunicationEffects.push({
      ...shared,
      instruction: communicationWithRelevanceBoundary(
        `Do not describe "${title}" as a probable or confirmed cause. ` +
          'It remains an evidence-backed diagnostic branch, and the CSE determines the root cause.' +
          communicationQualifier,
        boundary
      ),
    });
  }

  for (const [checkIndex, check] of exploration.discriminatingChecks.entries()) {
    if (!isPlainObject(check)) {
      throw new Error(`${label}.discriminatingChecks[${checkIndex}] must be a plain object`);
    }
    const checkId = requireNonEmptyString(
      check.checkId,
      `${label}.discriminatingChecks[${checkIndex}].checkId`
    );
    const checkInstruction = requireNonEmptyString(
      check.instruction,
      `${label}.discriminatingChecks[${checkIndex}].instruction`
    );
    const shared = {
      kind: ROOT_CAUSE_EFFECT_DISCRIMINATING_CHECK,
      responseEvidenceRef: cloneJson(responseEvidenceRef),
      evidenceProvenance: cloneJson(evidenceProvenance),
      playgroundEvidenceRelevance: cloneJson(relevanceAssessment),
      checkId,
      distinguishesBranchIds: cloneJson(check.distinguishesBranchIds),
      evidenceGapRefs: cloneJson(check.support?.evidenceGapRefs ?? []),
      diagnosticKnowledgeRefs: cloneJson(
        check.support?.diagnosticKnowledgeRefs ?? []
      ),
      diagnosticKnowledge: knowledgeForRefs(
        exploration,
        check.support?.diagnosticKnowledgeRefs ?? [],
        `${label}.discriminatingChecks[${checkIndex}].support.diagnosticKnowledgeRefs`
      ),
    };

    nextBestActionEffects.push({
      ...shared,
      instruction: actionWithRelevanceBoundary(
        `Complete the bounded diagnostic check: ${checkInstruction}`,
        `the bounded diagnostic check "${checkInstruction}"`,
        boundary,
        actionQualifier
      ),
    });
    customerCommunicationEffects.push({
      ...shared,
      instruction: communicationWithRelevanceBoundary(
        `Treat "${checkInstruction}" only as the next evidence check. ` +
          'Do not present the check as evidence that a cause has been established.' +
          communicationQualifier,
        boundary
      ),
    });
  }

  return { nextBestActionEffects, customerCommunicationEffects };
}

// Branch effects require branches_identified and remain bounded by the scoped
// relevance judgments for their exact response identity. A successful
// insufficient_diagnostic_evidence outcome can carry only a bounded check that
// already exists in the persisted result. It never creates a branch, invents a
// check, or becomes generic troubleshooting advice.
export function buildRootCauseExplorerConsumption(
  rootCauseExplorerStep,
  relevanceStep
) {
  if (!isPlainObject(rootCauseExplorerStep)) {
    throw new Error('Root Cause Explorer step must be a plain object');
  }
  if (rootCauseExplorerStep.id !== ROOT_CAUSE_EXPLORER_STEP_ID) {
    throw new Error(
      `Root Cause Explorer step id must be ${ROOT_CAUSE_EXPLORER_STEP_ID}`
    );
  }
  if (rootCauseExplorerStep.status === 'skipped') {
    if (
      !isPlainObject(relevanceStep) ||
      relevanceStep.id !== 'playground_evidence_relevance' ||
      (relevanceStep.status !== 'completed' &&
        relevanceStep.status !== 'skipped')
    ) {
      throw new Error(
        'skipped Root Cause Explorer consumption requires the persisted Playground evidence relevance boundary'
      );
    }
    return emptyConsumption();
  }
  if (rootCauseExplorerStep.status !== 'completed') {
    throw new Error('Root Cause Explorer consumption requires a completed or skipped step');
  }
  if (!isPlainObject(rootCauseExplorerStep.result)) {
    throw new Error('Root Cause Explorer step result must be a plain object');
  }
  if (!Array.isArray(rootCauseExplorerStep.result.explorations)) {
    throw new Error('Root Cause Explorer result.explorations must be an array');
  }

  const consumption = emptyConsumption();
  for (const [index, exploration] of rootCauseExplorerStep.result.explorations.entries()) {
    if (!isPlainObject(exploration)) {
      throw new Error(`root_cause_explorer.result.explorations[${index}] must be a plain object`);
    }
    if (
      exploration.outcome !== OUTCOME_BRANCHES_IDENTIFIED &&
      exploration.outcome !== OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
    ) {
      throw new Error(`root_cause_explorer.result.explorations[${index}].outcome is not recognized`);
    }
    if (!Array.isArray(exploration.diagnosticBranches) || !Array.isArray(exploration.discriminatingChecks)) {
      throw new Error(`root_cause_explorer.result.explorations[${index}] has invalid diagnostic collections`);
    }
    const includeBranches =
      exploration.outcome === OUTCOME_BRANCHES_IDENTIFIED;
    if (!includeBranches && exploration.diagnosticBranches.length > 0) {
      throw new Error(
        `root_cause_explorer.result.explorations[${index}] cannot contain diagnostic branches for ${OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE}`
      );
    }
    const effects = explorationEffects(
      rootCauseExplorerStep,
      relevanceStep,
      exploration,
      index,
      { includeBranches }
    );
    consumption.nextBestActionEffects.push(...effects.nextBestActionEffects);
    consumption.customerCommunicationEffects.push(...effects.customerCommunicationEffects);
  }
  return consumption;
}
