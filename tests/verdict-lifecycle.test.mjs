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

import {
  assertLegalVerdictTimelinePhase,
  CANONICAL_VERDICT_TIMELINE_STEP_IDS,
  NO_EXECUTABLE_OBSERVATIONS_REASON,
  NO_MATCH_REASON,
  VERDICT_PHASE_FINALIZED,
  VERDICT_PHASE_RELEVANCE_COMPLETE,
} from '../scripts/verdict-timeline.mjs';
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
    path.join(tmpdir(), `supportloop-slice-5-${name}-`)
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
    VERDICT_PHASE_RELEVANCE_COMPLETE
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
    /must be in awaiting_relevance phase before relevance can be persisted; current phase is relevance_complete/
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
    finalized.timeline[9].inputs.playgroundEvidenceRelevance,
    {
      stepId: 'playground_evidence_relevance',
      status: 'completed',
    }
  );
  assert.deepEqual(
    finalized.timeline[10].inputs.playgroundEvidenceRelevance,
    {
      stepId: 'playground_evidence_relevance',
      status: 'completed',
    }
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
    /--resume requires relevance_complete phase; current phase is finalized/
  );
  assert.equal(await readFile(investigationPath, 'utf8'), beforeSecondResume);
  await assertPathAbsent(path.join(workingDirectory, 'data'));
});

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

test('fresh Guided Intake reaches canonical no-match finalization against an isolated empty corpus', async (t) => {
  const { workingDirectory, investigationPath } = await makeTempCase(
    t,
    'fresh-no-match'
  );
  const dataDirectory = path.join(workingDirectory, 'data');
  const cacheDirectory = path.join(dataDirectory, 'cache');
  const budgetPath = path.join(dataDirectory, 'budget.json');
  await mkdir(dataDirectory, { recursive: true });
  await writeJson(path.join(dataDirectory, 'issues.json'), []);
  await writeFile(path.join(dataDirectory, 'prefixes.txt'), '', 'utf8');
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
