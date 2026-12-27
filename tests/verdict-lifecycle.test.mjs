import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { deriveCatalogText } from '../scripts/match.mjs';
import {
  assertLegalVerdictTimelinePhase,
  CANONICAL_VERDICT_TIMELINE_STEP_IDS,
  NO_EXECUTABLE_OBSERVATIONS_REASON,
  NO_MATCH_REASON,
  VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER,
  VERDICT_PHASE_FINALIZED,
} from '../scripts/verdict-timeline.mjs';
import {
  CLASSIFICATION_DIRECT_REPRODUCTION,
  CLASSIFICATION_NON_MATERIAL_CONTEXT,
  CLASSIFICATION_RELEVANT_BASELINE,
  SCOPE_CUSTOMER_REQUEST,
  SCOPE_REPORTED_REQUEST,
} from '../scripts/playground-evidence-relevance.mjs';
import {
  NO_RERUN_RESPONSE_BODY_EVIDENCE_REASON,
  ROOT_CAUSE_EXPLORER_STEP_ID,
} from '../scripts/root-cause-explorer-lifecycle.mjs';
import {
  loadRepositoryDiagnosticKnowledgeRegistry,
} from '../scripts/diagnostic-knowledge-registry.mjs';
import {
  clone,
  guidedIntakeStep,
  makeArtifact,
  makeMatchedCheckpoint,
  makeNoMatchArtifact,
  makeSubmission,
  STATE_FAILED,
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
} from './support/verdict-fixtures.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function noCreditEnvironment() {
  const env = { ...process.env };
  delete env.SERPAPI_KEY;
  return env;
}

function runCli(scriptName, args, { cwd }) {
  assert.ok(cwd, 'an isolated child process working directory is required');
  assert.notEqual(
    path.resolve(cwd),
    path.resolve(REPO_ROOT),
    'lifecycle CLIs must not run from the repository working directory'
  );

  const env = noCreditEnvironment();
  assert.equal(
    Object.prototype.hasOwnProperty.call(env, 'SERPAPI_KEY'),
    false,
    'the child process environment must not expose SERPAPI_KEY'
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
    (err) => err?.code === 'ENOENT',
    `${filePath} must not exist`
  );
}

async function makeTempCase(t, name) {
  const directory = await mkdtemp(
    path.join(tmpdir(), `supportloop-slice-6-${name}-`)
  );
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  return {
    workingDirectory: directory,
    investigationPath: path.join(directory, 'investigation.json'),
    submissionPath: path.join(directory, 'submission.json'),
  };
}

function makeMixedScopeSubmission(checkpoint) {
  const submission = makeSubmission(checkpoint);
  const assessment = submission.result.assessments[0];
  const customerJudgment = assessment.judgments.find((judgment) =>
    judgment.scopes.includes(SCOPE_CUSTOMER_REQUEST)
  );
  customerJudgment.classification = CLASSIFICATION_DIRECT_REPRODUCTION;
  customerJudgment.observedBehaviour =
    'Duplicate result positions appeared across the customer request pages.';
  return submission;
}

async function createProductionPartialNextAction({
  workingDirectory,
  investigationPath,
  submissionPath,
}) {
  const checkpoint = makeMatchedCheckpoint();
  const submission = makeMixedScopeSubmission(checkpoint);
  await writeJson(investigationPath, checkpoint);
  await writeJson(submissionPath, submission);

  const persistence = runCli(
    'playground-evidence-relevance-persistence.mjs',
    [
      '--investigation',
      investigationPath,
      '--submission',
      submissionPath,
    ],
    { cwd: workingDirectory }
  );
  assertSucceeded(persistence);

  const firstResume = runCli(
    'verdict.mjs',
    ['--investigation', investigationPath, '--resume'],
    { cwd: workingDirectory }
  );
  assertSucceeded(firstResume);

  const partial = await readJson(investigationPath);
  const removedCommunication = partial.timeline.pop();
  assert.equal(
    removedCommunication.id,
    'customer_communication_strategy'
  );
  assert.equal(partial.timeline.at(-1).id, 'next_best_action');
  await writeJson(investigationPath, partial);
  return partial;
}

test('an awaiting-relevance Verdict invocation pauses without mutating the artifact', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'pause'
  );
  await writeJson(investigationPath, makeMatchedCheckpoint());
  await assertPathAbsent(path.join(workingDirectory, 'data'));
  const before = await readFile(investigationPath, 'utf8');

  const result = runCli('verdict.mjs', [
    '--investigation',
    investigationPath,
  ], { cwd: workingDirectory });

  assertSucceeded(result);
  assert.match(result.stdout, /Verdict paused after response comparison/);
  assert.match(
    result.stdout,
    /SupportLoop did not create a behaviour under review, a deferred judgment, a classification, or CSE-confirmed provenance/
  );
  assert.equal(await readFile(investigationPath, 'utf8'), before);
  await assertPathAbsent(path.join(workingDirectory, 'data'));
});

test('validate, persist, and resume is read-only then exactly-once and replay-only', async (t) => {
  const {
    workingDirectory,
    investigationPath,
    submissionPath,
  } = await makeTempCase(
    t,
    'lifecycle'
  );
  const checkpoint = makeMatchedCheckpoint();
  const submission = makeSubmission(checkpoint, { deferred: true });
  await writeJson(investigationPath, checkpoint);
  await writeJson(submissionPath, submission);
  await assertPathAbsent(path.join(workingDirectory, 'data'));

  const beforeValidation = await readFile(investigationPath, 'utf8');
  const validation = runCli(
    'playground-evidence-relevance-submission.mjs',
    [
      '--investigation',
      investigationPath,
      '--submission',
      submissionPath,
    ],
    { cwd: workingDirectory }
  );

  assertSucceeded(validation);
  assert.match(validation.stdout, /CSE judgment submission is valid/);
  assert.match(validation.stdout, /Observations: 1/);
  assert.match(validation.stdout, /Scoped judgments: 2/);
  assert.match(validation.stdout, /artifact was not modified/);
  assert.equal(await readFile(investigationPath, 'utf8'), beforeValidation);

  const persistence = runCli(
    'playground-evidence-relevance-persistence.mjs',
    [
      '--investigation',
      investigationPath,
      '--submission',
      submissionPath,
    ],
    { cwd: workingDirectory }
  );

  assertSucceeded(persistence);
  assert.match(persistence.stdout, /submission was persisted/);
  const persisted = await readJson(investigationPath);
  assert.equal(persisted.timeline.length, 9);
  assert.equal(persisted.timeline[8].id, 'playground_evidence_relevance');
  assert.equal(persisted.timeline[8].status, 'completed');
  assert.deepEqual(persisted.timeline[8].result, submission.result);
  assert.ok(
    persisted.timeline[8].result.assessments.every((assessment) =>
      assessment.judgments.every(
        (judgment) =>
          judgment.state === 'deferred' && judgment.classification === null
      )
    )
  );
  assert.equal(
    assertLegalVerdictTimelinePhase(persisted).phase,
    VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER
  );

  const beforeDuplicatePersistence = await readFile(
    investigationPath,
    'utf8'
  );
  const duplicatePersistence = runCli(
    'playground-evidence-relevance-persistence.mjs',
    [
      '--investigation',
      investigationPath,
      '--submission',
      submissionPath,
    ],
    { cwd: workingDirectory }
  );

  assertFailed(
    duplicatePersistence,
    /must be in awaiting_relevance phase before relevance can be persisted; current phase is awaiting_root_cause_explorer/
  );
  assert.equal(
    await readFile(investigationPath, 'utf8'),
    beforeDuplicatePersistence
  );

  const persistedPrefix = clone(persisted.timeline);
  const resume = runCli('verdict.mjs', [
    '--investigation',
    investigationPath,
    '--resume',
  ], { cwd: workingDirectory });

  assertSucceeded(resume);
  assert.match(
    resume.stdout,
    /Resuming from persisted Playground evidence relevance/
  );
  const finalized = await readJson(investigationPath);
  assert.deepEqual(
    finalized.timeline.map((step) => step.id),
    CANONICAL_VERDICT_TIMELINE_STEP_IDS
  );
  assert.deepEqual(finalized.timeline.slice(0, 9), persistedPrefix);
  assert.equal(
    assertLegalVerdictTimelinePhase(finalized).phase,
    VERDICT_PHASE_FINALIZED
  );
  assert.deepEqual(
    finalized.timeline[10].inputs.playgroundEvidenceRelevance,
    {
      stepId: 'playground_evidence_relevance',
      status: 'completed',
    }
  );
  assert.deepEqual(
    finalized.timeline[11].inputs.playgroundEvidenceRelevance,
    {
      stepId: 'playground_evidence_relevance',
      status: 'completed',
    }
  );
  assert.equal(finalized.timeline[10].result.relevanceEffects.length, 2);
  assert.ok(
    finalized.timeline[10].result.relevanceEffects.every(
      (effect) =>
        effect.judgmentState === 'deferred' &&
        effect.classification === null &&
        /Do not rely on/.test(effect.instruction)
    )
  );
  assert.equal(finalized.timeline[11].result.relevanceEffects.length, 2);
  assert.ok(
    finalized.timeline[11].result.relevanceEffects.every(
      (effect) =>
        effect.judgmentState === 'deferred' &&
        /Do not make a customer-facing behavioural claim/.test(
          effect.instruction
      )
    )
  );
  assert.equal(finalized.timeline[9].id, ROOT_CAUSE_EXPLORER_STEP_ID);
  assert.equal(finalized.timeline[9].status, 'completed');
  assert.equal(
    finalized.timeline[9].result.explorations[0].outcome,
    'insufficient_diagnostic_evidence'
  );
  const [activeKnowledge] =
    loadRepositoryDiagnosticKnowledgeRegistry().approvedKnowledge;
  assert.deepEqual(
    finalized.timeline[9].inputs.diagnosticKnowledgeSelection
      .selectedKnowledge,
    [
      {
        knowledgeId: activeKnowledge.knowledgeId,
        version: activeKnowledge.version,
        approvedContentSha256:
          activeKnowledge.approval.approvedContentSha256,
        lifecycleStateAtExecution: 'active',
      },
    ]
  );
  await assertPathAbsent(path.join(workingDirectory, 'data'));

  const beforeSecondResume = await readFile(investigationPath, 'utf8');
  const secondResume = runCli('verdict.mjs', [
    '--investigation',
    investigationPath,
    '--resume',
  ], { cwd: workingDirectory });

  assertFailed(
    secondResume,
    /--resume requires a completed CSE relevance checkpoint ready for downstream work; current phase is finalized/
  );
  assert.equal(await readFile(investigationPath, 'utf8'), beforeSecondResume);
  await assertPathAbsent(path.join(workingDirectory, 'data'));
});

test('persisted mixed-scope classifications drive both downstream CLI consumers', async (t) => {
  const {
    workingDirectory,
    investigationPath,
    submissionPath,
  } = await makeTempCase(t, 'classification-consumption');
  const checkpoint = makeMatchedCheckpoint();
  const submission = makeMixedScopeSubmission(checkpoint);

  await writeJson(investigationPath, checkpoint);
  await writeJson(submissionPath, submission);
  await assertPathAbsent(path.join(workingDirectory, 'data'));

  const persistence = runCli(
    'playground-evidence-relevance-persistence.mjs',
    [
      '--investigation',
      investigationPath,
      '--submission',
      submissionPath,
    ],
    { cwd: workingDirectory }
  );
  assertSucceeded(persistence);

  const resume = runCli(
    'verdict.mjs',
    ['--investigation', investigationPath, '--resume'],
    { cwd: workingDirectory }
  );
  assertSucceeded(resume);
  assert.match(resume.stdout, /Playground evidence relevance:/);
  assert.match(
    resume.stdout,
    /Do not broaden it to a claim that the customer's issue was reproduced/
  );
  assert.match(
    resume.stdout,
    /Complete the remaining behavioural check for the reported request attached to issue #4100/
  );

  const finalized = await readJson(investigationPath);
  const nextEffects = finalized.timeline[10].result.relevanceEffects;
  const communicationEffects =
    finalized.timeline[11].result.relevanceEffects;
  assert.deepEqual(
    nextEffects.map((effect) => [effect.scope, effect.classification]),
    [
      [SCOPE_REPORTED_REQUEST, CLASSIFICATION_RELEVANT_BASELINE],
      [SCOPE_CUSTOMER_REQUEST, CLASSIFICATION_DIRECT_REPRODUCTION],
    ]
  );
  assert.deepEqual(
    communicationEffects.map((effect) => [
      effect.scope,
      effect.classification,
    ]),
    [
      [SCOPE_REPORTED_REQUEST, CLASSIFICATION_RELEVANT_BASELINE],
      [SCOPE_CUSTOMER_REQUEST, CLASSIFICATION_DIRECT_REPRODUCTION],
    ]
  );
  assert.match(
    communicationEffects[0].instruction,
    /remaining behavioural check is still required/
  );
  assert.match(
    communicationEffects[1].instruction,
    /Keep the statement limited to that request and time/
  );
  await assertPathAbsent(path.join(workingDirectory, 'data'));
});

test('the governed spelling branch is rendered and consumed without becoming a root-cause claim', async (t) => {
  const {
    workingDirectory,
    investigationPath,
    submissionPath,
  } = await makeTempCase(t, 'operational-rce-positive');
  const checkpoint = makeMatchedCheckpoint();
  checkpoint.timeline[4].result.result.result = {
    search_information: {
      organic_results_state:
        'Some results for exact spelling but showing fixed spelling',
    },
  };
  await writeJson(investigationPath, checkpoint);
  await writeJson(submissionPath, makeSubmission(checkpoint));

  assertSucceeded(
    runCli(
      'playground-evidence-relevance-persistence.mjs',
      [
        '--investigation',
        investigationPath,
        '--submission',
        submissionPath,
      ],
      { cwd: workingDirectory }
    )
  );
  const resume = runCli(
    'verdict.mjs',
    ['--investigation', investigationPath, '--resume'],
    { cwd: workingDirectory }
  );

  assertSucceeded(resume);
  assert.match(resume.stdout, /ROOT CAUSE EXPLORER/);
  assert.match(
    resume.stdout,
    /JSON Pointer \/search_information\/organic_results_state/
  );
  assert.match(
    resume.stdout,
    /Some results for exact spelling but showing fixed spelling/
  );
  assert.match(resume.stdout, /Response data or shape branch/);
  assert.match(resume.stdout, /Obtain a complete response body/);
  assert.match(resume.stdout, /Root Cause Explorer boundaries:/);

  const finalized = await readJson(investigationPath);
  assert.deepEqual(
    finalized.timeline.map((step) => step.id),
    CANONICAL_VERDICT_TIMELINE_STEP_IDS
  );
  const rootCauseExplorer = finalized.timeline[9];
  const nextBestAction = finalized.timeline[10];
  const communication = finalized.timeline[11];
  assert.equal(
    rootCauseExplorer.result.explorations[0].outcome,
    'branches_identified'
  );
  assert.equal(
    nextBestAction.result.rootCauseExplorerEffects.length,
    2
  );
  assert.equal(
    communication.result.rootCauseExplorerEffects.length,
    2
  );
  assert.ok(
    nextBestAction.result.rootCauseExplorerEffects.every(
      (effect) => !Object.hasOwn(effect, 'rootCause')
    )
  );
  assert.match(
    communication.result.rootCauseExplorerEffects[0].instruction,
    /Do not describe .* as a probable or confirmed cause/
  );
});

test('the nearby governed spelling state stays branch-free throughout downstream consumption', async (t) => {
  const {
    workingDirectory,
    investigationPath,
    submissionPath,
  } = await makeTempCase(t, 'operational-rce-negative');
  const checkpoint = makeMatchedCheckpoint();
  checkpoint.timeline[4].result.result.result = {
    search_information: {
      organic_results_state: 'Results for exact spelling',
    },
  };
  await writeJson(investigationPath, checkpoint);
  await writeJson(submissionPath, makeSubmission(checkpoint));

  assertSucceeded(
    runCli(
      'playground-evidence-relevance-persistence.mjs',
      [
        '--investigation',
        investigationPath,
        '--submission',
        submissionPath,
      ],
      { cwd: workingDirectory }
    )
  );
  const resume = runCli(
    'verdict.mjs',
    ['--investigation', investigationPath, '--resume'],
    { cwd: workingDirectory }
  );

  assertSucceeded(resume);
  assert.match(resume.stdout, /Results for exact spelling/);
  assert.match(resume.stdout, /Diagnostic branches:\n- none/);
  assert.doesNotMatch(resume.stdout, /Response data or shape branch/);
  const finalized = await readJson(investigationPath);
  assert.equal(
    finalized.timeline[9].result.explorations[0].outcome,
    'insufficient_diagnostic_evidence'
  );
  assert.deepEqual(
    finalized.timeline[10].result.rootCauseExplorerEffects,
    []
  );
  assert.deepEqual(
    finalized.timeline[11].result.rootCauseExplorerEffects,
    []
  );
});

test('a valid partial Next Best Action is preserved exactly while resume appends only Customer Communication', async (t) => {
  const paths = await makeTempCase(t, 'valid-partial-next-action');
  const partial = await createProductionPartialNextAction(paths);
  await assertPathAbsent(path.join(paths.workingDirectory, 'data'));
  const preservedPrefix = clone(partial.timeline);
  const preservedNextAction = clone(partial.timeline[10]);

  const resume = runCli(
    'verdict.mjs',
    ['--investigation', paths.investigationPath, '--resume'],
    { cwd: paths.workingDirectory }
  );

  assertSucceeded(resume);
  const finalized = await readJson(paths.investigationPath);
  assert.deepEqual(finalized.timeline.slice(0, 11), preservedPrefix);
  assert.deepEqual(finalized.timeline[10], preservedNextAction);
  assert.equal(finalized.timeline.length, 12);
  assert.equal(
    finalized.timeline[11].id,
    'customer_communication_strategy'
  );
  assert.equal(finalized.timeline[9].id, ROOT_CAUSE_EXPLORER_STEP_ID);
  assert.equal(
    assertLegalVerdictTimelinePhase(finalized).phase,
    VERDICT_PHASE_FINALIZED
  );
  await assertPathAbsent(path.join(paths.workingDirectory, 'data'));
});

const partialNextActionTamperingCases = [
  {
    name: 'missing relevance effects',
    mutate(partial) {
      delete partial.timeline[10].result.relevanceEffects;
    },
    error:
      /result\.relevanceEffects is required when relevance judgments exist/,
  },
  {
    name: 'empty relevance effects',
    mutate(partial) {
      partial.timeline[10].result.relevanceEffects = [];
    },
    error: /relevance effects do not match the persisted relevance judgments/,
  },
  {
    name: 'wrong-scope relevance effects',
    mutate(partial) {
      partial.timeline[10].result.relevanceEffects[0].scope =
        SCOPE_CUSTOMER_REQUEST;
    },
    error: /relevance effects do not match the persisted relevance judgments/,
  },
  {
    name: 'wrong-classification relevance effects',
    mutate(partial) {
      partial.timeline[10].result.relevanceEffects[0].classification =
        CLASSIFICATION_NON_MATERIAL_CONTEXT;
    },
    error: /relevance effects do not match the persisted relevance judgments/,
  },
  {
    name: 'repository-only actions',
    mutate(partial) {
      const result = partial.timeline[10].result;
      result.actions = result.actions.slice(result.relevanceEffects.length);
    },
    error: /actions do not match the relevance-aware downstream output/,
  },
];

for (const tamperingCase of partialNextActionTamperingCases) {
  test(`resume rejects ${tamperingCase.name} in a partial Next Best Action without mutation`, async (t) => {
    const paths = await makeTempCase(
      t,
      `tampered-partial-${tamperingCase.name.replaceAll(' ', '-')}`
    );
    const partial = await createProductionPartialNextAction(paths);
    tamperingCase.mutate(partial);
    await writeJson(paths.investigationPath, partial);
    await assertPathAbsent(path.join(paths.workingDirectory, 'data'));
    const beforeResume = await readFile(paths.investigationPath, 'utf8');

    const resume = runCli(
      'verdict.mjs',
      ['--investigation', paths.investigationPath, '--resume'],
      { cwd: paths.workingDirectory }
    );

    assertFailed(resume, tamperingCase.error);
    assert.equal(
      await readFile(paths.investigationPath, 'utf8'),
      beforeResume
    );
    await assertPathAbsent(path.join(paths.workingDirectory, 'data'));
  });
}

for (const rerunState of [
  STATE_NO_SEARCH,
  STATE_NOT_REPRODUCIBLE,
  STATE_FAILED,
]) {
  test(`a ${rerunState} checkpoint records the factual relevance skip and finalizes without resume`, async (t) => {
    const { workingDirectory, investigationPath } = await makeTempCase(
      t,
      `zero-observation-${rerunState}`
    );
    await writeJson(
      investigationPath,
      makeMatchedCheckpoint({
        reportedState: rerunState,
        customerState: null,
      })
    );
    await assertPathAbsent(path.join(workingDirectory, 'data'));

    const result = runCli('verdict.mjs', [
      '--investigation',
      investigationPath,
    ], { cwd: workingDirectory });

    assertSucceeded(result);
    assert.match(
      result.stdout,
      /No successful Playground re-run observation requires relevance judgment/
    );
    const finalized = await readJson(investigationPath);
    assert.equal(finalized.timeline[4].result.state, rerunState);
    assert.equal(finalized.timeline[8].status, 'skipped');
    assert.equal(
      finalized.timeline[8].reason,
      NO_EXECUTABLE_OBSERVATIONS_REASON
    );
    assert.equal(
      finalized.timeline[10].reason,
      'Next actions consumed the factual Playground relevance skip, operational Root Cause Explorer outcome, repository verdict, and verification notes without manufacturing diagnostic actions'
    );
    assert.equal(
      finalized.timeline[11].reason,
      'Customer communication guidance consumed the factual Playground relevance skip and operational Root Cause Explorer outcome without manufacturing a behavioural or diagnostic claim'
    );
    assert.doesNotMatch(
      finalized.timeline[10].reason,
      /consumed the persisted scoped Playground relevance judgments/
    );
    assert.doesNotMatch(
      finalized.timeline[11].reason,
      /consumed the persisted scoped Playground relevance judgments/
    );
    assert.equal(finalized.timeline[9].id, ROOT_CAUSE_EXPLORER_STEP_ID);
    assert.equal(finalized.timeline[9].status, 'skipped');
    assert.equal(
      finalized.timeline[9].reason,
      NO_RERUN_RESPONSE_BODY_EVIDENCE_REASON
    );
    assert.equal(finalized.timeline[9].result, null);
    assert.deepEqual(
      finalized.timeline[10].result.rootCauseExplorerEffects,
      []
    );
    assert.deepEqual(
      finalized.timeline[11].result.rootCauseExplorerEffects,
      []
    );
    assert.equal(
      assertLegalVerdictTimelinePhase(finalized).phase,
      VERDICT_PHASE_FINALIZED
    );
    await assertPathAbsent(path.join(workingDirectory, 'data'));
  });
}

test('a no-match prefix finalizes every downstream step with the existing reason', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'no-match-recovery'
  );
  await writeJson(investigationPath, makeNoMatchArtifact());
  await assertPathAbsent(path.join(workingDirectory, 'data'));

  const result = runCli('verdict.mjs', [
    '--investigation',
    investigationPath,
  ], { cwd: workingDirectory });

  assertSucceeded(result);
  assert.match(
    result.stdout,
    /Remaining downstream steps were skipped without rerunning historical work/
  );
  const finalized = await readJson(investigationPath);
  assert.ok(
    finalized.timeline.slice(2).every(
      (step) =>
        step.status === 'skipped' &&
        step.reason === NO_MATCH_REASON &&
        step.result === null
    )
  );
  assert.equal(
    assertLegalVerdictTimelinePhase(finalized).phase,
    VERDICT_PHASE_FINALIZED
  );
  await assertPathAbsent(path.join(workingDirectory, 'data'));
});

test('fresh Guided Intake reaches canonical no-match finalization when no corpus issue is a matching candidate', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'fresh-no-match'
  );
  const dataDirectory = path.join(workingDirectory, 'data');
  const cacheDirectory = path.join(dataDirectory, 'cache');
  const budgetPath = path.join(dataDirectory, 'budget.json');
  await mkdir(dataDirectory, { recursive: true });
  // One synthetic issue that shares no query term, so the no-match path is
  // still what this test exercises. The engine catalog is the one derived from
  // this corpus, as R1d requires.
  const unrelatedCorpus = [
    {
      number: 1,
      title: '[Google Shopping API] Currency symbol missing',
      body: 'The price currency symbol is absent in product listings.',
      html_url: 'https://github.com/serpapi/public-roadmap/issues/1',
      state: 'open',
      created_at: '2026-07-01T00:00:00Z',
      updated_at: '2026-07-20T00:00:00Z',
      comments: 0,
      user_login: 'synthetic',
      labels: ['status: queued'],
      reactions: null,
    },
  ];
  await writeJson(path.join(dataDirectory, 'issues.json'), unrelatedCorpus);
  await writeFile(path.join(dataDirectory, 'prefixes.txt'), deriveCatalogText(unrelatedCorpus), 'utf8');
  await writeJson(
    investigationPath,
    makeArtifact([guidedIntakeStep()])
  );
  await assertPathAbsent(cacheDirectory);
  await assertPathAbsent(budgetPath);

  const result = runCli('verdict.mjs', [
    '--investigation',
    investigationPath,
  ], { cwd: workingDirectory });

  assertSucceeded(result);
  assert.match(
    result.stdout,
    /No issues matched this query above the evidence floor. No verdict to produce/
  );
  const finalized = await readJson(investigationPath);
  assert.equal(finalized.timeline[1].id, 'issue_matching');
  assert.equal(finalized.timeline[1].status, 'completed');
  assert.equal(finalized.timeline[1].result.selectedIssue, null);
  assert.ok(
    finalized.timeline.slice(2).every(
      (step) =>
        step.status === 'skipped' &&
        step.reason === NO_MATCH_REASON &&
        step.result === null
    )
  );
  assert.equal(finalized.timeline[8].id, 'playground_evidence_relevance');
  assert.equal(finalized.timeline[8].status, 'skipped');
  assert.equal(finalized.timeline[8].reason, NO_MATCH_REASON);
  assert.equal(
    assertLegalVerdictTimelinePhase(finalized).phase,
    VERDICT_PHASE_FINALIZED
  );
  await assertPathAbsent(cacheDirectory);
  await assertPathAbsent(budgetPath);
});
