import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  access,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertValidRootCauseExplorerTimelineStepForReview,
  buildRootCauseExplorerTimelineStep,
  buildRootCauseExplorerTimelineStepForReview,
  collectOwnedRerunResponseBodyEvidence,
  NO_RERUN_RESPONSE_BODY_EVIDENCE_REASON,
  recordRootCauseExplorerTimelineStep,
  ROOT_CAUSE_EXPLORER_STEP_ID,
} from '../scripts/root-cause-explorer-lifecycle.mjs';
import {
  diagnosticKnowledgeContentSha256,
  DIAGNOSTIC_KNOWLEDGE_APPROVED,
  DIAGNOSTIC_KNOWLEDGE_DECISION_SOURCE,
  DIAGNOSTIC_KNOWLEDGE_KIND,
  DIAGNOSTIC_KNOWLEDGE_SCHEMA_VERSION,
  GAP_SOURCE_COMPLETENESS,
  KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION,
  OUTCOME_BRANCHES_IDENTIFIED,
  OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE,
  PREDICATE_EXISTS,
} from '../scripts/root-cause-explorer.mjs';
import {
  LOCATOR_JSON_POINTER,
  RESPONSE_BODY_SOURCE_RERUN_TIMELINE,
} from '../scripts/response-body-evidence.mjs';
import {
  loadRepositoryDiagnosticKnowledgeRegistry,
  REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID,
} from '../scripts/diagnostic-knowledge-registry.mjs';
import {
  assertLegalVerdictTimelinePhase,
  CANONICAL_VERDICT_TIMELINE_STEP_IDS,
  ROOT_CAUSE_EXPLORER_V2_CANONICAL_VERDICT_TIMELINE_STEP_IDS,
  VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER,
  VERDICT_PHASE_FINALIZED,
  VERDICT_PHASE_ROOT_CAUSE_EXPLORER_COMPLETE,
} from '../scripts/verdict-timeline.mjs';
import {
  ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
} from '../scripts/investigation.mjs';
import {
  appendCompletedRelevance,
  appendDownstreamGuidance,
  appendSkippedRelevance,
  clone,
  makeMatchedCheckpoint,
  makeNoMatchArtifact,
  STATE_NO_SEARCH,
  timelineStep,
} from './support/verdict-fixtures.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REGISTRY_SHA256 = '8'.repeat(64);
const SPELLING_FIX_RESULT_STATE =
  'Some results for exact spelling but showing fixed spelling';
const EXACT_SPELLING_RESULT_STATE = 'Results for exact spelling';

function selectedKnowledgeEntry(record) {
  return {
    knowledgeId: record.knowledgeId,
    version: record.version,
    approvedContentSha256: record.approval.approvedContentSha256,
    lifecycleStateAtExecution: 'active',
  };
}

function noCreditEnvironment() {
  const env = { ...process.env };
  delete env.SERPAPI_KEY;
  return env;
}

function runCli(scriptName, args, { cwd }) {
  assert.ok(cwd, 'an isolated child process working directory is required');
  assert.notEqual(path.resolve(cwd), path.resolve(REPO_ROOT));
  const env = noCreditEnvironment();
  assert.equal(
    Object.prototype.hasOwnProperty.call(env, 'SERPAPI_KEY'),
    false
  );
  return spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', scriptName), ...args],
    {
      cwd,
      env,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    }
  );
}

function assertSucceeded(result) {
  assert.equal(
    result.status,
    0,
    `command failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
  );
}

function assertFailed(result, pattern) {
  assert.notEqual(
    result.status,
    0,
    `command unexpectedly succeeded\nstdout:\n${result.stdout}`
  );
  assert.match(`${result.stdout}\n${result.stderr}`, pattern);
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

async function assertPathAbsent(filePath) {
  await assert.rejects(
    access(filePath),
    (error) => error?.code === 'ENOENT',
    `${filePath} must not exist`
  );
}

async function makeTempCase(t, name) {
  const workingDirectory = await mkdtemp(
    path.join(tmpdir(), `supportloop-slice-12-${name}-`)
  );
  t.after(async () => {
    await rm(workingDirectory, { recursive: true, force: true });
  });
  return {
    workingDirectory,
    investigationPath: path.join(workingDirectory, 'investigation.json'),
  };
}

async function makeFinalizedOperationalSpellingCase(t, name) {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    name
  );
  const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
  artifact.timeline[4].result.result.result = {
    search_metadata: { status: 'Success' },
    search_information: {
      organic_results_state: SPELLING_FIX_RESULT_STATE,
    },
    organic_results: [{ position: 1 }],
  };
  await writeJson(investigationPath, artifact);
  const verdict = runCli(
    'verdict.mjs',
    ['--investigation', investigationPath, '--resume'],
    { cwd: workingDirectory }
  );
  assertSucceeded(verdict);
  return {
    workingDirectory,
    investigationPath,
    finalized: await readJson(investigationPath),
  };
}

function awaitingRootCauseArtifact({ sameCache = true } = {}) {
  return appendDownstreamGuidance(
    appendCompletedRelevance(
      makeMatchedCheckpoint({
        sameCache,
        timelineContractVersion:
          ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
      })
    )
  );
}

function legacyFinalizedMatchedArtifact() {
  const artifact = awaitingRootCauseArtifact();
  delete artifact.timelineContractVersion;
  return artifact;
}

function legacyFinalizedNoMatchArtifact() {
  const artifact = makeNoMatchArtifact({
    finalized: true,
    timelineContractVersion: 1,
  });
  delete artifact.timelineContractVersion;
  return artifact;
}

function appendBuiltStep(artifact, builtStep) {
  const next = clone(artifact);
  next.timeline.push({
    ...timelineStep(ROOT_CAUSE_EXPLORER_STEP_ID, builtStep),
    sequence: next.timeline.length + 1,
  });
  return next;
}

function approvedKnowledge({ version = '1' } = {}) {
  const record = {
    schemaVersion: DIAGNOSTIC_KNOWLEDGE_SCHEMA_VERSION,
    kind: DIAGNOSTIC_KNOWLEDGE_KIND,
    knowledgeId: 'knowledge_1111111111111111',
    version,
    title: 'Repository-governed diagnostic knowledge',
    source: {
      kind: KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION,
      reference: 'https://example.com/diagnostic-source',
      sha256: 'a'.repeat(64),
    },
    approval: {
      status: DIAGNOSTIC_KNOWLEDGE_APPROVED,
      decisionSource: DIAGNOSTIC_KNOWLEDGE_DECISION_SOURCE,
      approvedBy: 'approver_1111111111111111',
      approvedAt: '2026-08-26T10:00:00.000Z',
      approvedContentSha256: '0'.repeat(64),
    },
    factRules: [
      {
        factId: 'fact_1111111111111111',
        locator: {
          kind: LOCATOR_JSON_POINTER,
          pointer: '/organic_results',
        },
      },
    ],
    branchRules: [
      {
        branchId: 'branch_1111111111111111',
        title: 'Response data or shape branch',
        description:
          'The observed response facts support investigating a response data or shape condition.',
        conditions: [
          {
            factId: 'fact_1111111111111111',
            operator: PREDICATE_EXISTS,
          },
        ],
      },
    ],
    checkRules: [],
  };
  record.approval.approvedContentSha256 =
    diagnosticKnowledgeContentSha256(record);
  return record;
}

function trustedRegistry(approvedKnowledgeRecords = []) {
  return {
    registryId: REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID,
    registryVersion: '1',
    policyVersion: '1',
    registryContentSha256: REGISTRY_SHA256,
    approvedKnowledge: approvedKnowledgeRecords,
  };
}

function resolvedKnowledge(record, state) {
  const active = state === 'active';
  return {
    registryId: REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID,
    registryVersion: '2',
    policyVersion: '1',
    registryContentSha256: '9'.repeat(64),
    approvedKnowledge: clone(record),
    lifecycle: {
      state,
      terminalDecision: active
        ? null
        : {
            knowledgeId: record.knowledgeId,
            version: record.version,
            state,
            reason: state === 'retired' ? 'superseded' : 'content_invalidated',
            decidedBy: 'approver_1111111111111111',
            decidedAt: '2026-08-26T11:00:00.000Z',
          },
    },
    eligibleForNewExploration: active,
  };
}

test('Verdict persists the first governed selection for a non-matching response and replays read-only from an isolated cwd', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'governed-non-match-replay'
  );
  const [activeKnowledge] =
    loadRepositoryDiagnosticKnowledgeRegistry().approvedKnowledge;
  await writeJson(
    investigationPath,
    appendCompletedRelevance(makeMatchedCheckpoint())
  );
  await assertPathAbsent(path.join(workingDirectory, 'data'));
  await assertPathAbsent(path.join(workingDirectory, 'knowledge'));

  const verdict = runCli(
    'verdict.mjs',
    ['--investigation', investigationPath, '--resume'],
    { cwd: workingDirectory }
  );
  assertSucceeded(verdict);
  assert.match(verdict.stdout, /ROOT CAUSE EXPLORER/);
  assert.match(verdict.stdout, /insufficient_diagnostic_evidence/);

  const finalized = await readJson(investigationPath);
  assert.deepEqual(
    finalized.timeline.map((step) => step.id),
    CANONICAL_VERDICT_TIMELINE_STEP_IDS
  );
  assert.equal(
    assertLegalVerdictTimelinePhase(finalized).phase,
    VERDICT_PHASE_FINALIZED
  );
  const step = finalized.timeline.find(
    (entry) => entry.id === ROOT_CAUSE_EXPLORER_STEP_ID
  );
  assert.equal(step.status, 'completed');
  assert.equal(step.inputs.responseBodyEvidence.length, 1);
  assert.equal(
    step.inputs.responseBodyEvidence[0].responseEvidenceRef.source,
    RESPONSE_BODY_SOURCE_RERUN_TIMELINE
  );
  assert.equal(
    step.inputs.responseBodyEvidence[0].responseEvidenceRef
      .responseOwnerStepId,
    'reported_search_rerun'
  );
  assert.equal(
    step.inputs.responseBodyEvidence[0].representation.persistedBody,
    null
  );
  assert.deepEqual(
    step.inputs.diagnosticKnowledgeSelection.selectedKnowledge,
    [selectedKnowledgeEntry(activeKnowledge)]
  );
  assert.deepEqual(
    Object.keys(step.inputs.diagnosticKnowledgeSelection),
    ['registryId', 'selectionBasis', 'selectedKnowledge']
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      step.inputs.diagnosticKnowledgeSelection,
      'registryContentSha256'
    ),
    false
  );
  assert.equal(
    step.result.explorations[0].outcome,
    OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
  );
  assert.equal(
    step.result.explorations[0].diagnosticKnowledge[0].knowledgeId,
    activeKnowledge.knowledgeId
  );
  assert.deepEqual(step.result.explorations[0].diagnosticBranches, []);
  assert.deepEqual(step.result.explorations[0].discriminatingChecks, []);
  assert.doesNotMatch(JSON.stringify(step), /rootCause|likelyRootCause/);

  const beforeReplay = await readFile(investigationPath, 'utf8');
  const replay = runCli(
    'root-cause-explorer-cli.mjs',
    ['--investigation', investigationPath, '--replay'],
    { cwd: workingDirectory }
  );
  assertSucceeded(replay);
  assert.match(replay.stdout, /Historical replay validation passed/);
  assert.match(
    replay.stdout,
    /Operational downstream consumption validation passed/
  );
  assert.match(replay.stdout, /Exact historical knowledge versions: 1/);
  assert.match(replay.stdout, /was not modified/);
  assert.equal(await readFile(investigationPath, 'utf8'), beforeReplay);
  await assertPathAbsent(path.join(workingDirectory, 'data'));
  await assertPathAbsent(path.join(workingDirectory, 'knowledge'));
});

test('the first governed spelling-fix rule flows through the canonical lifecycle, rejects a nearby success response, and replays exact version 1', async (t) => {
  const registry = loadRepositoryDiagnosticKnowledgeRegistry();
  assert.equal(registry.approvedKnowledge.length, 1);
  const [activeKnowledge] = registry.approvedKnowledge;
  const [factRule] = activeKnowledge.factRules;
  const [branchRule] = activeKnowledge.branchRules;
  const [checkRule] = activeKnowledge.checkRules;

  async function runCase(name, organicResultsState) {
    const { workingDirectory, investigationPath } = await makeTempCase(
      t,
      name
    );
    const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
    artifact.timeline[4].result.result.result = {
      search_metadata: { status: 'Success' },
      search_information: {
        organic_results_state: organicResultsState,
      },
      organic_results: [{ position: 1 }],
    };
    await writeJson(investigationPath, artifact);

    const verdict = runCli(
      'verdict.mjs',
      ['--investigation', investigationPath, '--resume'],
      { cwd: workingDirectory }
    );
    assertSucceeded(verdict);

    const finalized = await readJson(investigationPath);
    const step = finalized.timeline.find(
      (entry) => entry.id === ROOT_CAUSE_EXPLORER_STEP_ID
    );
    assert.deepEqual(
      step.inputs.diagnosticKnowledgeSelection.selectedKnowledge,
      [selectedKnowledgeEntry(activeKnowledge)]
    );
    assert.equal(step.result.explorations.length, 1);
    const [exploration] = step.result.explorations;
    assert.equal(exploration.observableFacts.length, 1);
    assert.equal(exploration.observableFacts[0].factId, factRule.factId);
    assert.equal(
      exploration.observableFacts[0].observedValue.scalar,
      organicResultsState
    );
    assert.equal(
      exploration.diagnosticKnowledge[0].knowledgeId,
      activeKnowledge.knowledgeId
    );
    assert.equal(
      exploration.diagnosticKnowledge[0].version,
      activeKnowledge.version
    );
    return { finalized, investigationPath, workingDirectory, exploration };
  }

  const matching = await runCase(
    'spelling-fix-state-match',
    SPELLING_FIX_RESULT_STATE
  );
  assert.equal(matching.exploration.outcome, OUTCOME_BRANCHES_IDENTIFIED);
  assert.deepEqual(
    matching.exploration.diagnosticBranches.map((branch) => branch.branchId),
    [branchRule.branchId]
  );
  assert.deepEqual(
    matching.exploration.discriminatingChecks.map((check) => check.checkId),
    [checkRule.checkId]
  );
  assert.deepEqual(
    matching.exploration.discriminatingChecks[0].support.evidenceGapRefs,
    [GAP_SOURCE_COMPLETENESS]
  );
  assert.equal(
    matching.finalized.timeline[9].result.summary.diagnosticBranchCount,
    1
  );
  assert.equal(
    matching.finalized.timeline[9].result.summary.discriminatingCheckCount,
    1
  );

  const beforeReplay = await readFile(matching.investigationPath, 'utf8');
  const replay = runCli(
    'root-cause-explorer-cli.mjs',
    ['--investigation', matching.investigationPath, '--replay'],
    { cwd: matching.workingDirectory }
  );
  assertSucceeded(replay);
  assert.match(replay.stdout, /Historical replay validation passed/);
  assert.match(replay.stdout, /Exact historical knowledge versions: 1/);
  assert.match(replay.stdout, /was not modified/);
  assert.equal(
    await readFile(matching.investigationPath, 'utf8'),
    beforeReplay
  );

  const nearby = await runCase(
    'exact-spelling-state-non-match',
    EXACT_SPELLING_RESULT_STATE
  );
  assert.equal(
    nearby.exploration.outcome,
    OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
  );
  assert.deepEqual(nearby.exploration.diagnosticBranches, []);
  assert.deepEqual(nearby.exploration.discriminatingChecks, []);
  assert.doesNotMatch(
    JSON.stringify(nearby.finalized.timeline[9]),
    /rootCause|likelyRootCause/
  );
});

for (const tampering of [
  {
    name: 'missing Next Best Action Root Cause Explorer effects',
    mutate(artifact) {
      delete artifact.timeline[10].result.rootCauseExplorerEffects;
    },
    error: /next_best_action result\.rootCauseExplorerEffects must be an array/,
  },
  {
    name: 'changed Root Cause Explorer-derived Next Best Action',
    mutate(artifact) {
      const step = artifact.timeline[10];
      const [effect] = step.result.rootCauseExplorerEffects;
      const actionIndex = step.result.actions.indexOf(effect.instruction);
      assert.notEqual(actionIndex, -1);
      step.result.actions[actionIndex] =
        'Tampered diagnostic action that was not deterministically derived';
    },
    error: /next_best_action actions do not match the relevance-aware downstream output/,
  },
  {
    name: 'changed Customer Communication Root Cause Explorer effects',
    mutate(artifact) {
      artifact.timeline[11].result.rootCauseExplorerEffects[0]
        .instruction =
        'Tampered diagnostic communication effect without evidence limits';
    },
    error: /customer_communication_strategy Root Cause Explorer effects do not match/,
  },
]) {
  test(`finalized v3 replay rejects ${tampering.name} read-only`, async (t) => {
    const {
      workingDirectory,
      investigationPath,
      finalized,
    } = await makeFinalizedOperationalSpellingCase(
      t,
      `v3-${tampering.name.replaceAll(' ', '-')}`
    );
    assert.equal(
      assertLegalVerdictTimelinePhase(finalized).phase,
      VERDICT_PHASE_FINALIZED
    );
    tampering.mutate(finalized);
    await writeJson(investigationPath, finalized);
    const beforeReplay = await readFile(investigationPath, 'utf8');

    const replay = runCli(
      'root-cause-explorer-cli.mjs',
      ['--investigation', investigationPath, '--replay'],
      { cwd: workingDirectory }
    );

    assertFailed(replay, tampering.error);
    assert.equal(
      await readFile(investigationPath, 'utf8'),
      beforeReplay
    );
  });
}

test('the lifecycle CLI recovers an interrupted 11-step prefix by appending only Root Cause Explorer', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'interrupted-prefix'
  );
  const artifact = awaitingRootCauseArtifact();
  const preservedPrefix = clone(artifact.timeline);
  assert.equal(
    assertLegalVerdictTimelinePhase(artifact).phase,
    VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER
  );
  await writeJson(investigationPath, artifact);

  const result = runCli(
    'root-cause-explorer-cli.mjs',
    ['--investigation', investigationPath],
    { cwd: workingDirectory }
  );
  assertSucceeded(result);

  const finalized = await readJson(investigationPath);
  assert.deepEqual(finalized.timeline.slice(0, 11), preservedPrefix);
  assert.equal(finalized.timeline.length, 12);
  assert.equal(finalized.timeline[11].id, ROOT_CAUSE_EXPLORER_STEP_ID);
  assert.equal(
    assertLegalVerdictTimelinePhase(finalized).phase,
    VERDICT_PHASE_FINALIZED
  );
});

test('the lifecycle CLI records v3 Root Cause Explorer before downstream guidance and hands back to Verdict', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'operational-interrupted-prefix'
  );
  const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
  const preservedPrefix = clone(artifact.timeline);
  assert.equal(
    assertLegalVerdictTimelinePhase(artifact).phase,
    VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER
  );
  await writeJson(investigationPath, artifact);

  const exploration = runCli(
    'root-cause-explorer-cli.mjs',
    ['--investigation', investigationPath],
    { cwd: workingDirectory }
  );
  assertSucceeded(exploration);
  assert.match(exploration.stdout, /ROOT CAUSE EXPLORER/);
  assert.match(
    exploration.stdout,
    /Continue the investigation with:[\s\S]*verdict\.mjs[\s\S]*--resume/
  );

  const explored = await readJson(investigationPath);
  assert.deepEqual(explored.timeline.slice(0, 9), preservedPrefix);
  assert.equal(explored.timeline.length, 10);
  assert.equal(explored.timeline[9].id, ROOT_CAUSE_EXPLORER_STEP_ID);
  assert.equal(
    assertLegalVerdictTimelinePhase(explored).phase,
    VERDICT_PHASE_ROOT_CAUSE_EXPLORER_COMPLETE
  );

  const resume = runCli(
    'verdict.mjs',
    ['--investigation', investigationPath, '--resume'],
    { cwd: workingDirectory }
  );
  assertSucceeded(resume);
  const finalized = await readJson(investigationPath);
  assert.deepEqual(finalized.timeline.slice(0, 10), explored.timeline);
  assert.equal(
    assertLegalVerdictTimelinePhase(finalized).phase,
    VERDICT_PHASE_FINALIZED
  );
});

for (const legacyCase of [
  {
    name: 'matched',
    artifact: legacyFinalizedMatchedArtifact,
  },
  {
    name: 'no-match',
    artifact: legacyFinalizedNoMatchArtifact,
  },
]) {
  test(`ordinary recovery preserves a legacy finalized ${legacyCase.name} Timeline without mutation`, async (t) => {
    const { workingDirectory, investigationPath } = await makeTempCase(
      t,
      `legacy-${legacyCase.name}`
    );
    await writeJson(investigationPath, legacyCase.artifact());
    const before = await readFile(investigationPath, 'utf8');

    const recovery = runCli(
      'root-cause-explorer-cli.mjs',
      ['--investigation', investigationPath],
      { cwd: workingDirectory }
    );

    assertFailed(
      recovery,
      /execution requires awaiting_root_cause_explorer phase; current phase is finalized/
    );
    assert.equal(await readFile(investigationPath, 'utf8'), before);

    const replay = runCli(
      'root-cause-explorer-cli.mjs',
      ['--investigation', investigationPath, '--replay'],
      { cwd: workingDirectory }
    );
    assertFailed(
      replay,
      /finalized legacy Timeline has no persisted Root Cause Explorer result/
    );
    assert.equal(await readFile(investigationPath, 'utf8'), before);
  });
}

test('legacy relevance-complete resume reaches the historical 11-step final state without Root Cause Explorer', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'legacy-relevance-resume'
  );
  const artifact = appendCompletedRelevance(makeMatchedCheckpoint());
  delete artifact.timelineContractVersion;
  const preservedPrefix = clone(artifact.timeline);
  await writeJson(investigationPath, artifact);

  const resume = runCli(
    'verdict.mjs',
    ['--investigation', investigationPath, '--resume'],
    { cwd: workingDirectory }
  );

  assertSucceeded(resume);
  assert.doesNotMatch(resume.stdout, /ROOT CAUSE EXPLORER/);
  const finalized = await readJson(investigationPath);
  assert.deepEqual(finalized.timeline.slice(0, 9), preservedPrefix);
  assert.equal(finalized.timeline.length, 11);
  assert.equal(
    finalized.timeline.at(-1).id,
    'customer_communication_strategy'
  );
  const phase = assertLegalVerdictTimelinePhase(finalized);
  assert.equal(phase.phase, VERDICT_PHASE_FINALIZED);
  assert.equal(phase.timelineContractVersion, 1);
  await assertPathAbsent(path.join(workingDirectory, 'knowledge'));
});

test('version 2 resume preserves guidance-before-Root-Cause-Explorer meaning and shape', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'version-2-relevance-resume'
  );
  const artifact = appendCompletedRelevance(
    makeMatchedCheckpoint({
      timelineContractVersion:
        ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
    })
  );
  await writeJson(investigationPath, artifact);

  const resume = runCli(
    'verdict.mjs',
    ['--investigation', investigationPath, '--resume'],
    { cwd: workingDirectory }
  );
  assertSucceeded(resume);

  const finalized = await readJson(investigationPath);
  assert.deepEqual(
    finalized.timeline.map((step) => step.id),
    ROOT_CAUSE_EXPLORER_V2_CANONICAL_VERDICT_TIMELINE_STEP_IDS
  );
  assert.equal(finalized.timeline[9].id, 'next_best_action');
  assert.equal(
    Object.hasOwn(
      finalized.timeline[9].result,
      'rootCauseExplorerEffects'
    ),
    false
  );
  assert.equal(
    finalized.timeline[10].id,
    'customer_communication_strategy'
  );
  assert.equal(
    Object.hasOwn(
      finalized.timeline[10].result,
      'rootCauseExplorerEffects'
    ),
    false
  );
  assert.equal(finalized.timeline[11].id, ROOT_CAUSE_EXPLORER_STEP_ID);
  assert.equal(
    assertLegalVerdictTimelinePhase(finalized).phase,
    VERDICT_PHASE_FINALIZED
  );
});

test('replay accepts the canonical no-match Root Cause Explorer skip read-only', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'no-match-replay'
  );
  await writeJson(
    investigationPath,
    makeNoMatchArtifact({ finalized: true })
  );
  const before = await readFile(investigationPath, 'utf8');

  const replay = runCli(
    'root-cause-explorer-cli.mjs',
    ['--investigation', investigationPath, '--replay'],
    { cwd: workingDirectory }
  );
  assertSucceeded(replay);
  assert.match(replay.stdout, /Historical replay validation passed/);
  assert.match(replay.stdout, /No issue matched above the evidence floor/);
  assert.equal(await readFile(investigationPath, 'utf8'), before);
});

test('same-cache request roles remain one Root Cause Explorer response identity', () => {
  const timeline = awaitingRootCauseArtifact().timeline;
  const evidence = collectOwnedRerunResponseBodyEvidence(timeline);
  const step = buildRootCauseExplorerTimelineStep(timeline);

  assert.equal(evidence.length, 1);
  assert.equal(step.inputs.responseBodyEvidence.length, 1);
  assert.equal(step.result.explorations.length, 1);
  assert.equal(
    evidence[0].responseEvidenceRef.responseOwnerStepId,
    'reported_search_rerun'
  );
});

test('distinct rerun responses remain two exact Root Cause Explorer response identities', () => {
  const timeline = awaitingRootCauseArtifact({ sameCache: false }).timeline;
  const evidence = collectOwnedRerunResponseBodyEvidence(timeline);
  const step = buildRootCauseExplorerTimelineStep(timeline);

  assert.equal(evidence.length, 2);
  assert.deepEqual(
    evidence.map((item) => [
      item.responseEvidenceRef.responseOwnerStepId,
      item.responseEvidenceRef.cacheKey,
    ]),
    [
      ['reported_search_rerun', 'reported-cache-key'],
      ['customer_search_rerun', 'customer-cache-key'],
    ]
  );
  assert.equal(step.inputs.responseBodyEvidence.length, 2);
  assert.equal(step.result.explorations.length, 2);
  assert.equal(step.result.summary.responseEvidenceCount, 2);
  assert.equal(step.result.summary.insufficientDiagnosticEvidenceCount, 2);
});

test('a matched zero-observation path records a factual Root Cause Explorer skip without loading knowledge', () => {
  const artifact = appendDownstreamGuidance(
    appendSkippedRelevance(
      makeMatchedCheckpoint({
        reportedState: STATE_NO_SEARCH,
        customerState: null,
        timelineContractVersion:
          ROOT_CAUSE_EXPLORER_TIMELINE_CONTRACT_VERSION,
      })
    )
  );

  const step = buildRootCauseExplorerTimelineStep(artifact.timeline);
  assert.equal(step.status, 'skipped');
  assert.equal(step.reason, NO_RERUN_RESPONSE_BODY_EVIDENCE_REASON);
  assert.deepEqual(step.inputs.responseBodyEvidence, []);
  assert.equal(step.inputs.diagnosticKnowledgeSelection, null);
  assert.equal(step.result, null);
});

for (const tampering of [
  {
    name: 'unverifiable whole-registry metadata',
    mutate(artifact) {
      artifact.timeline[11].inputs.diagnosticKnowledgeSelection
        .registryContentSha256 = 'f'.repeat(64);
    },
    error: /knowledge selection contains unsupported field/,
  },
  {
    name: 'persisted response evidence digest',
    mutate(artifact) {
      artifact.timeline[11].inputs.responseBodyEvidence[0]
        .representation.persisted.sha256 = 'f'.repeat(64);
    },
    error: /does not match the exact rerun-owned evidence identities|does not match its persisted Timeline owner/,
  },
  {
    name: 'response-owning Timeline body',
    mutate(artifact) {
      artifact.timeline[4].result.result.result.organic_results[0].position = 2;
    },
    error: /does not match the exact rerun-owned evidence identities/,
  },
  {
    name: 'Root Cause Explorer semantic result',
    mutate(artifact) {
      artifact.timeline[11].result.explorations[0].claimBoundary
        .rootCauseConfirmed = true;
    },
    error: /does not match recomputed response evidence|unsupported field/,
  },
]) {
  test(`replay rejects a tampered ${tampering.name} without mutation`, async (t) => {
    const { workingDirectory, investigationPath } = await makeTempCase(
      t,
      `tampered-${tampering.name.replaceAll(' ', '-')}`
    );
    const awaiting = awaitingRootCauseArtifact();
    const finalized = appendBuiltStep(
      awaiting,
      buildRootCauseExplorerTimelineStep(awaiting.timeline)
    );
    tampering.mutate(finalized);
    await writeJson(investigationPath, finalized);
    const before = await readFile(investigationPath, 'utf8');

    const replay = runCli(
      'root-cause-explorer-cli.mjs',
      ['--investigation', investigationPath, '--replay'],
      { cwd: workingDirectory }
    );
    assertFailed(replay, tampering.error);
    assert.equal(await readFile(investigationPath, 'utf8'), before);
  });
}

test('the persistence API rejects an illegal 11-step prefix without mutation', async (t) => {
  const { investigationPath } = await makeTempCase(
    t,
    'illegal-direct-persistence'
  );
  const artifact = awaitingRootCauseArtifact();
  artifact.timeline[5].sequence = 99;
  const before = clone(artifact);

  await assert.rejects(
    recordRootCauseExplorerTimelineStep({
      artifact,
      filePath: investigationPath,
    }),
    /sequence must be 6/
  );

  assert.deepEqual(artifact, before);
  await assertPathAbsent(investigationPath);
});

test('historical zero-knowledge replay never substitutes newly active knowledge', () => {
  const artifact = awaitingRootCauseArtifact();
  const built = buildRootCauseExplorerTimelineStepForReview(
    artifact.timeline,
    trustedRegistry([])
  );
  const finalized = appendBuiltStep(artifact, built);
  const before = clone(finalized.timeline[11]);
  let resolverCalls = 0;

  const replay = assertValidRootCauseExplorerTimelineStepForReview(
    finalized.timeline,
    finalized.timeline[11],
    () => {
      resolverCalls += 1;
      return resolvedKnowledge(approvedKnowledge(), 'active');
    }
  );

  assert.equal(resolverCalls, 0);
  assert.deepEqual(replay.historicalKnowledge, []);
  assert.deepEqual(finalized.timeline[11], before);
  assert.deepEqual(
    finalized.timeline[11].result.explorations[0].diagnosticKnowledge,
    []
  );
});

for (const lifecycleState of ['retired', 'revoked']) {
  test(`historical replay resolves the exact ${lifecycleState} knowledge version without reactivation`, () => {
    const artifact = awaitingRootCauseArtifact();
    const record = approvedKnowledge();
    const built = buildRootCauseExplorerTimelineStepForReview(
      artifact.timeline,
      trustedRegistry([record])
    );
    const finalized = appendBuiltStep(artifact, built);
    const before = clone(finalized.timeline[11]);
    const requested = [];

    const replay = assertValidRootCauseExplorerTimelineStepForReview(
      finalized.timeline,
      finalized.timeline[11],
      (selector) => {
        requested.push(clone(selector));
        return resolvedKnowledge(record, lifecycleState);
      }
    );

    assert.deepEqual(requested, [
      { knowledgeId: record.knowledgeId, version: record.version },
    ]);
    assert.equal(replay.historicalKnowledge.length, 1);
    assert.equal(
      replay.historicalKnowledge[0].lifecycleStateAtExecution,
      'active'
    );
    assert.equal(
      replay.historicalKnowledge[0].currentLifecycleState,
      lifecycleState
    );
    assert.equal(
      replay.historicalKnowledge[0].eligibleForNewExploration,
      false
    );
    assert.equal(
      replay.historicalKnowledge[0].terminalDecision.state,
      lifecycleState
    );
    assert.deepEqual(finalized.timeline[11], before);
  });
}

test('historical replay fails closed when an exact knowledge version is unavailable', () => {
  const artifact = awaitingRootCauseArtifact();
  const record = approvedKnowledge();
  const built = buildRootCauseExplorerTimelineStepForReview(
    artifact.timeline,
    trustedRegistry([record])
  );
  const finalized = appendBuiltStep(artifact, built);

  assert.throws(
    () =>
      assertValidRootCauseExplorerTimelineStepForReview(
        finalized.timeline,
        finalized.timeline[11],
        ({ knowledgeId, version }) => {
          throw new Error(`no exact record ${knowledgeId}:${version}`);
        }
      ),
    /no exact record knowledge_1111111111111111:1/
  );
});

test('historical replay rejects a higher knowledge version as a substitute', () => {
  const artifact = awaitingRootCauseArtifact();
  const original = approvedKnowledge({ version: '1' });
  const replacement = approvedKnowledge({ version: '2' });
  const built = buildRootCauseExplorerTimelineStepForReview(
    artifact.timeline,
    trustedRegistry([original])
  );
  const finalized = appendBuiltStep(artifact, built);

  assert.throws(
    () =>
      assertValidRootCauseExplorerTimelineStepForReview(
        finalized.timeline,
        finalized.timeline[11],
        () => resolvedKnowledge(replacement, 'active')
      ),
    /did not resolve exact diagnostic knowledge knowledge_1111111111111111:1/
  );
});

test('historical replay rejects a changed exact knowledge approval binding', () => {
  const artifact = awaitingRootCauseArtifact();
  const record = approvedKnowledge();
  const built = buildRootCauseExplorerTimelineStepForReview(
    artifact.timeline,
    trustedRegistry([record])
  );
  const finalized = appendBuiltStep(artifact, built);
  finalized.timeline[11].inputs.diagnosticKnowledgeSelection
    .selectedKnowledge[0].approvedContentSha256 = 'b'.repeat(64);

  assert.throws(
    () =>
      assertValidRootCauseExplorerTimelineStepForReview(
        finalized.timeline,
        finalized.timeline[11],
        () => resolvedKnowledge(record, 'active')
      ),
    /no longer matches its persisted approval digest/
  );
});

test('a second Root Cause Explorer execution is rejected without mutating the finalized artifact', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'duplicate-execution'
  );
  const artifact = awaitingRootCauseArtifact();
  const finalized = appendBuiltStep(
    artifact,
    buildRootCauseExplorerTimelineStep(artifact.timeline)
  );
  await writeJson(investigationPath, finalized);
  const before = await readFile(investigationPath, 'utf8');

  const duplicate = runCli(
    'root-cause-explorer-cli.mjs',
    ['--investigation', investigationPath],
    { cwd: workingDirectory }
  );
  assertFailed(
    duplicate,
    /execution requires awaiting_root_cause_explorer phase; current phase is finalized/
  );
  assert.equal(await readFile(investigationPath, 'utf8'), before);
});
