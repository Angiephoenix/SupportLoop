// scripts/verdict-downstream-consumption.mjs
//
// Shared deterministic construction and replay validation for persisted Next
// Best Action and Customer Communication Strategy. It consumes only already
// persisted repository, relevance, and optional operational Root Cause
// Explorer evidence. It performs no write and does not reinterpret Timeline
// contract versions 1 or 2.

import { isDeepStrictEqual } from 'node:util';

import {
  OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
} from './investigation.mjs';
import {
  buildPlaygroundEvidenceRelevanceConsumption,
} from './playground-evidence-relevance-consumption.mjs';
import {
  buildRootCauseExplorerConsumption,
} from './root-cause-explorer-consumption.mjs';
import {
  CUSTOMER_COMMUNICATION_STEP_ID,
  NEXT_BEST_ACTION_STEP_ID,
  NO_MATCH_REASON,
  PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
} from './verdict-timeline.mjs';
import {
  ROOT_CAUSE_EXPLORER_STEP_ID,
} from './root-cause-explorer-lifecycle.mjs';

export const NEXT_BEST_ACTION = {
  'Work in Progress': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Check the latest issue context before making any timing claim',
    'Log the customer against the issue for notification if your workflow supports it',
  ],
  'Needs Assessment': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Collect a playground link and a search inspect link if not already present',
    'Flag internally that review and triage are still needed',
  ],
  Completed: [
    "Confirm the customer's current behaviour matches the issue that was marked completed",
    'Check the latest issue context before describing the problem as resolved for this customer',
    'Treat materially different current evidence as a new investigation',
  ],
  "Won't Fix": [
    "Confirm the customer's report matches this issue's described behaviour",
    'Check whether the current evidence materially differs from the issue that was declined',
    'Do not imply future work has been committed',
  ],
  'Immediate Attention': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Check the current repository record before making a time-sensitive claim',
    'Do not infer that implementation has started unless status:wip is also present',
  ],
  Urgent: [
    "Confirm the customer's report matches this issue's described behaviour",
    'Check the current repository record before making a time-sensitive claim',
    'Do not infer that implementation has started unless status:wip is also present',
  ],
  Prioritized: [
    "Confirm the customer's report matches this issue's described behaviour",
    'Treat prioritization as priority evidence, not proof that work has started',
    'Log the customer against the issue for notification if your workflow supports it',
  ],
  'Ready for Work': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Treat the queued label as ready-for-work evidence, not proof that work has started',
    'Log the customer against the issue for notification if your workflow supports it',
  ],
  'Not Planned Yet': [
    "Confirm the customer's report matches this issue's described behaviour",
    'Collect current evidence if the customer is experiencing the behaviour now',
    'Do not imply that work has been scheduled or started',
  ],
  'Repository State Needs Verification': [
    'Inspect the current repository labels before making a state claim',
    "Confirm the customer's report matches the issue's described behaviour",
    'Avoid customer-facing statements about priority or work state until the labels are reconciled',
  ],
  Unlabelled: [
    "Confirm the customer's report matches this issue's described behaviour",
    'Collect a playground link and a search inspect link if not already present',
    'Flag internally that this issue has no recognized status label yet',
  ],
};

export const CUSTOMER_COMMUNICATION_STRATEGY = {
  'Work in Progress': 'Let the customer know their report matches an issue that the repository currently marks as work in progress. Avoid any estimate of when it will be resolved, and check the latest issue context before making a time-sensitive claim.',
  'Needs Assessment': 'Let the customer know their report matches an issue that is marked for review and triage. Do not say engineering has accepted or started work on it. Invite the customer to share any additional evidence that would help assessment.',
  Completed: 'Let the customer know the matching repository issue is marked completed, but verify their current behaviour before describing their case as resolved. If planning or workflow labels still coexist with that outcome, verify the current repository state before treating completion as final. If their evidence materially differs from the completed issue, continue the investigation rather than forcing the old outcome onto the new report.',
  "Won't Fix": 'Let the customer know the matching repository issue records a decision not to work on that report. Do not imply future work has been committed. If planning or workflow labels still coexist with that outcome, verify the current repository state before making a commitment. If the customer has materially different current evidence, treat that evidence on its own merits.',
  'Immediate Attention': 'Let the customer know the matching issue is marked as needing immediate attention. Do not say implementation has started unless the repository also marks the work as in progress, and do not give a timeline.',
  Urgent: 'Let the customer know the matching issue is marked urgent. Do not say implementation has started unless the repository also marks the work as in progress, and do not give a timeline.',
  Prioritized: 'Let the customer know the matching issue is marked prioritized. Prioritization does not by itself mean work has started, so avoid describing it as actively being worked or giving a timeline.',
  'Ready for Work': 'Let the customer know the matching issue is marked ready to work on. Do not describe that as work already being in progress, and avoid any estimate of when work might begin.',
  'Not Planned Yet': 'Let the customer know a matching issue exists, but do not imply that work is scheduled or in progress. Ask for current evidence when it would help establish whether the customer is seeing the same behaviour now.',
  'Repository State Needs Verification': 'Do not make a customer-facing claim about the issue state until the repository labels are reconciled. You can acknowledge the matching report and continue gathering evidence without speculating about priority, ownership, or timing.',
  Unlabelled: 'Let the customer know their report resembles an existing entry that has no recognized status label. Avoid stating what will happen to it. Continue gathering evidence and flag the missing state internally.',
};

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactlyOneStep(artifact, stepId) {
  const matches = artifact.timeline.filter((step) => step.id === stepId);
  if (matches.length !== 1) {
    throw new Error(
      `operational downstream validation requires exactly one ${stepId} step`
    );
  }
  return matches[0];
}

export function requirePersistedGuidanceContext(artifact) {
  const repositoryStep = artifact.timeline[2];
  const result = repositoryStep?.result;

  if (!isPlainObject(result)) {
    throw new Error(
      'repository_state has no persisted result for downstream replay'
    );
  }
  const verdict = result.verdict;
  if (typeof verdict !== 'string' || !NEXT_BEST_ACTION[verdict]) {
    throw new Error(
      'repository_state.result.verdict is not recognized for downstream replay'
    );
  }
  const repositoryState = result.repositoryState;
  if (!isPlainObject(repositoryState)) {
    throw new Error(
      'repository_state.result.repositoryState is required for downstream replay'
    );
  }
  for (const field of [
    'priorities',
    'workflow',
    'outcomes',
    'communication',
  ]) {
    if (!Array.isArray(repositoryState[field])) {
      throw new Error(
        `repository_state.result.repositoryState.${field} must be an array`
      );
    }
  }

  return {
    verdict,
    repositoryState,
    stateVerificationNote: result.stateVerificationNote ?? null,
    verificationNote: result.activity?.verificationNote ?? null,
  };
}

export function buildNextBestActions(
  verdict,
  verificationNote,
  stateVerificationNote,
  repositoryState
) {
  const actions = [];
  if (stateVerificationNote) {
    actions.push(
      'Reconcile the repository state labels before making a customer-facing commitment'
    );
  }
  if (verificationNote) {
    actions.push(
      'Verify the current repository activity before making a time-sensitive claim, see Repository Activity above'
    );
  }
  const usersAlreadyNotified =
    repositoryState.communication.includes('users notified');
  if (usersAlreadyNotified) {
    actions.push(
      'Review what was previously communicated to users before sending a new reply'
    );
  }
  const items = NEXT_BEST_ACTION[verdict];
  if (!items) return actions;
  for (const item of items) {
    if (
      usersAlreadyNotified &&
      item ===
        'Log the customer against the issue for notification if your workflow supports it'
    ) {
      continue;
    }
    actions.push(item);
  }
  return actions;
}

export function buildCommunicationStrategy(verdict, repositoryState) {
  const guidance =
    CUSTOMER_COMMUNICATION_STRATEGY[verdict] ??
    '(no guidance defined for this verdict)';
  const usersNotifiedNote =
    repositoryState.communication.includes('users notified')
      ? 'The repository also indicates users were notified about the change. Review that communication before replying so you do not contradict or duplicate it.'
      : null;
  return { guidance, usersNotifiedNote };
}

function relevanceGateInput(relevanceStep) {
  return {
    stepId: PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
    status: relevanceStep.status,
  };
}

function rootCauseExplorerGateInput(rootCauseExplorerStep) {
  return {
    stepId: ROOT_CAUSE_EXPLORER_STEP_ID,
    status: rootCauseExplorerStep.status,
  };
}

function nextBestActionReason(relevanceStep, operational) {
  if (operational) {
    if (relevanceStep.status === 'skipped') {
      return 'Next actions consumed the factual Playground relevance skip, operational Root Cause Explorer outcome, repository verdict, and verification notes without manufacturing diagnostic actions';
    }
    return 'Next actions consumed the persisted scoped Playground relevance judgments, operational Root Cause Explorer findings, repository verdict, and verification notes without treating a diagnostic branch as root cause';
  }
  if (relevanceStep.status === 'completed') {
    return 'Next actions consumed the persisted scoped Playground relevance judgments together with the repository verdict and verification notes';
  }
  return 'Next actions were selected from the persisted repository verdict and verification notes after Playground evidence relevance recorded no successful observations';
}

function customerCommunicationReason(relevanceStep, operational) {
  if (operational) {
    if (relevanceStep.status === 'skipped') {
      return 'Customer communication guidance consumed the factual Playground relevance skip and operational Root Cause Explorer outcome without manufacturing a behavioural or diagnostic claim';
    }
    return 'Customer communication guidance consumed persisted scoped Playground relevance judgments and operational Root Cause Explorer findings while preserving diagnostic branches as exploratory rather than probable or confirmed causes';
  }
  if (relevanceStep.status === 'completed') {
    return 'Customer communication guidance consumed the persisted scoped Playground relevance judgments together with the repository verdict without adding unsupported commitments';
  }
  return 'Customer communication guidance was derived from the persisted repository verdict after Playground evidence relevance recorded no successful observations, without adding unsupported commitments';
}

export function buildDownstreamGuidanceExpectation(
  artifact,
  { operationalRootCauseExplorer }
) {
  if (artifact.timeline[1]?.result?.selectedIssue === null) {
    const skipped = (id) => ({
      id,
      status: 'skipped',
      reason: NO_MATCH_REASON,
      inputs: {},
      provenance: {},
      result: null,
    });
    return {
      context: {
        verdict: null,
        repositoryState: null,
        stateVerificationNote: null,
        verificationNote: null,
        relevanceStep: exactlyOneStep(
          artifact,
          PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID
        ),
        rootCauseExplorerStep: operationalRootCauseExplorer
          ? exactlyOneStep(artifact, ROOT_CAUSE_EXPLORER_STEP_ID)
          : null,
      },
      nextBestAction: skipped(NEXT_BEST_ACTION_STEP_ID),
      customerCommunication: skipped(
        CUSTOMER_COMMUNICATION_STEP_ID
      ),
    };
  }
  const {
    verdict,
    repositoryState,
    stateVerificationNote,
    verificationNote,
  } = requirePersistedGuidanceContext(artifact);
  const relevanceStep = exactlyOneStep(
    artifact,
    PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID
  );
  const relevanceConsumption =
    buildPlaygroundEvidenceRelevanceConsumption(
      artifact.timeline,
      relevanceStep
    );
  const rootCauseExplorerStep = operationalRootCauseExplorer
    ? exactlyOneStep(artifact, ROOT_CAUSE_EXPLORER_STEP_ID)
    : null;
  const rootCauseExplorerConsumption = operationalRootCauseExplorer
    ? buildRootCauseExplorerConsumption(
        rootCauseExplorerStep,
        relevanceStep
      )
    : {
        nextBestActionEffects: [],
        customerCommunicationEffects: [],
      };
  const usersNotified =
    repositoryState.communication.includes('users notified');
  const actions = [
    ...relevanceConsumption.nextBestActionEffects.map(
      (effect) => effect.instruction
    ),
    ...rootCauseExplorerConsumption.nextBestActionEffects.map(
      (effect) => effect.instruction
    ),
    ...buildNextBestActions(
      verdict,
      verificationNote,
      stateVerificationNote,
      repositoryState
    ),
  ];
  const strategy = {
    ...buildCommunicationStrategy(verdict, repositoryState),
    relevanceEffects:
      relevanceConsumption.customerCommunicationEffects,
    ...(operationalRootCauseExplorer
      ? {
          rootCauseExplorerEffects:
            rootCauseExplorerConsumption.customerCommunicationEffects,
        }
      : {}),
  };

  return {
    context: {
      verdict,
      repositoryState,
      stateVerificationNote,
      verificationNote,
      relevanceStep,
      rootCauseExplorerStep,
    },
    nextBestAction: {
      id: NEXT_BEST_ACTION_STEP_ID,
      status: 'completed',
      reason: nextBestActionReason(
        relevanceStep,
        operationalRootCauseExplorer
      ),
      inputs: {
        verdict,
        stateVerificationNote,
        activityVerificationNote: verificationNote,
        usersNotified,
        playgroundEvidenceRelevance: relevanceGateInput(relevanceStep),
        ...(operationalRootCauseExplorer
          ? {
              rootCauseExplorer:
                rootCauseExplorerGateInput(rootCauseExplorerStep),
            }
          : {}),
      },
      provenance: {
        component: 'scripts/verdict.mjs',
        replaySource: 'investigation_timeline',
      },
      result: {
        actions,
        relevanceEffects:
          relevanceConsumption.nextBestActionEffects,
        ...(operationalRootCauseExplorer
          ? {
              rootCauseExplorerEffects:
                rootCauseExplorerConsumption.nextBestActionEffects,
            }
          : {}),
      },
    },
    customerCommunication: {
      id: CUSTOMER_COMMUNICATION_STEP_ID,
      status: 'completed',
      reason: customerCommunicationReason(
        relevanceStep,
        operationalRootCauseExplorer
      ),
      inputs: {
        verdict,
        usersNotified,
        playgroundEvidenceRelevance: relevanceGateInput(relevanceStep),
        ...(operationalRootCauseExplorer
          ? {
              rootCauseExplorer:
                rootCauseExplorerGateInput(rootCauseExplorerStep),
            }
          : {}),
      },
      provenance: {
        component: 'scripts/verdict.mjs',
        replaySource: 'investigation_timeline',
      },
      result: strategy,
    },
  };
}

function assertEffectArray(
  value,
  label,
  kind,
  { requiredReason = null } = {}
) {
  if (value === undefined && requiredReason) {
    throw new Error(`${label} ${requiredReason}`);
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  for (const [index, effect] of value.entries()) {
    if (!isPlainObject(effect) || typeof effect.instruction !== 'string') {
      throw new Error(`${label}[${index}] is not valid for replay`);
    }
    if (kind === 'relevance' && typeof effect.scope !== 'string') {
      throw new Error(`${label}[${index}] is not valid for replay`);
    }
    if (kind === 'root_cause_explorer' && typeof effect.kind !== 'string') {
      throw new Error(`${label}[${index}] is not valid for replay`);
    }
  }
}

function assertCommonEnvelope(step, expected, label) {
  if (!isPlainObject(step) || step.id !== expected.id) {
    throw new Error(`${label} is missing or has the wrong step id`);
  }
  if (step.status !== expected.status) {
    throw new Error(`${label}.status does not match deterministic guidance`);
  }
  if (step.reason !== expected.reason) {
    throw new Error(`${label}.reason does not match deterministic guidance`);
  }
  if (!isDeepStrictEqual(step.inputs, expected.inputs)) {
    throw new Error(`${label}.inputs do not match persisted investigation context`);
  }
  if (!isDeepStrictEqual(step.provenance, expected.provenance)) {
    throw new Error(`${label}.provenance does not match deterministic guidance`);
  }
}

export function assertPersistedNextBestAction(step, expected) {
  const label = 'persisted next_best_action';
  assertCommonEnvelope(step, expected, label);
  if (expected.result === null) {
    if (step.result !== null) {
      throw new Error(`${label} result does not match deterministic guidance`);
    }
    return [];
  }
  const actions = step.result?.actions;
  if (!Array.isArray(actions) || actions.some((action) => typeof action !== 'string')) {
    throw new Error(`${label} result is not valid for replay`);
  }
  assertEffectArray(
    step.result?.relevanceEffects,
    `${label} result.relevanceEffects`,
    'relevance',
    {
      requiredReason:
        expected.result.relevanceEffects.length > 0
          ? 'is required when relevance judgments exist'
          : null,
    }
  );
  if (Object.hasOwn(expected.result, 'rootCauseExplorerEffects')) {
    assertEffectArray(
      step.result?.rootCauseExplorerEffects,
      `${label} result.rootCauseExplorerEffects`,
      'root_cause_explorer'
    );
  }
  if (!isDeepStrictEqual(step.result, expected.result)) {
    if (
      !isDeepStrictEqual(
        step.result?.rootCauseExplorerEffects,
        expected.result.rootCauseExplorerEffects
      )
    ) {
      throw new Error(
        `${label} Root Cause Explorer effects do not match the persisted diagnostic result`
      );
    }
    if (!isDeepStrictEqual(actions, expected.result.actions)) {
      throw new Error(
        `${label} actions do not match the relevance-aware downstream output`
      );
    }
    throw new Error(
      `${label} relevance effects do not match the persisted relevance judgments`
    );
  }
  return actions;
}

export function assertPersistedCustomerCommunication(step, expected) {
  const label = 'persisted customer_communication_strategy';
  assertCommonEnvelope(step, expected, label);
  if (expected.result === null) {
    if (step.result !== null) {
      throw new Error(`${label} result does not match deterministic guidance`);
    }
    return null;
  }
  if (!isPlainObject(step.result) || typeof step.result.guidance !== 'string') {
    throw new Error(`${label} result is not valid for replay`);
  }
  assertEffectArray(
    step.result.relevanceEffects,
    `${label} result.relevanceEffects`,
    'relevance'
  );
  if (Object.hasOwn(expected.result, 'rootCauseExplorerEffects')) {
    assertEffectArray(
      step.result.rootCauseExplorerEffects,
      `${label} result.rootCauseExplorerEffects`,
      'root_cause_explorer'
    );
  }
  if (!isDeepStrictEqual(step.result, expected.result)) {
    if (
      !isDeepStrictEqual(
        step.result.rootCauseExplorerEffects,
        expected.result.rootCauseExplorerEffects
      )
    ) {
      throw new Error(
        `${label} Root Cause Explorer effects do not match the persisted diagnostic result`
      );
    }
    throw new Error(
      `${label} result does not match persisted relevance, RCE, and repository context`
    );
  }
  return step.result;
}

export function assertFinalizedV3DownstreamConsumption(artifact) {
  if (
    artifact.timelineContractVersion !==
    OPERATIONAL_ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION
  ) {
    throw new Error(
      'operational downstream replay validation applies only to Timeline contract version 3'
    );
  }
  const expectation = buildDownstreamGuidanceExpectation(artifact, {
    operationalRootCauseExplorer: true,
  });
  assertPersistedNextBestAction(
    exactlyOneStep(artifact, NEXT_BEST_ACTION_STEP_ID),
    expectation.nextBestAction
  );
  assertPersistedCustomerCommunication(
    exactlyOneStep(artifact, CUSTOMER_COMMUNICATION_STEP_ID),
    expectation.customerCommunication
  );
  return expectation;
}
