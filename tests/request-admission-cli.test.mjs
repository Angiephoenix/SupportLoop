import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createRequestAdmission,
  loadRequestAdmission,
  prepareCseExactUrlForAdmission,
  resolveRequestAdmission,
} from '../scripts/request-admission.mjs';
import {
  createContinuation,
  loadFinalizedV3Investigation,
} from '../scripts/continuation.mjs';
import {
  acquireContinuationEvidence,
  ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
  EVIDENCE_SUBJECT_SINGLE_OBSERVATION,
  replayContinuation,
  resumeContinuation,
} from '../scripts/continuation-lifecycle.mjs';
import { SCOPE_CUSTOMER_REQUEST } from '../scripts/playground-evidence-relevance.mjs';
import { buildDownstreamGuidanceExpectation } from '../scripts/verdict-downstream-consumption.mjs';
import {
  appendCompletedRelevance,
  appendDownstreamGuidance,
  makeMatchedCheckpoint,
} from './support/verdict-fixtures.mjs';

const CLI = fileURLToPath(new URL('../scripts/request-admission-cli.mjs', import.meta.url));

// Synthetic credentials only.
const SECRET = 'SYNTHETIC-r1b-key-7f3a9c';
const SECOND_SECRET = 'SYNTHETIC-r1b-second-41d2';
const SECRET_URL =
  `https://serpapi.com/search.json?engine=google_flights&departure_id=CDG&arrival_id=AUS&api_key=${SECRET}&exclude_airlines=U2&SERPAPI-KEY=${SECOND_SECRET}`;
const SECRETS = [SECRET, SECOND_SECRET];

const SPEC = Object.freeze({
  sourceKind: 'cse_supplied_exact_url',
  sourceProvenance: {
    decisionSource: 'cse_confirmed',
    rationale: 'The CSE copied this exact request representation from the customer report.',
    decidedAt: '2026-09-13T18:45:00.000Z',
    representationBasis: 'verbatim_exact',
  },
  roleBindings: [
    {
      role: SCOPE_CUSTOMER_REQUEST,
      decisionSource: 'cse_confirmed',
      rationale: 'This exact request is the customer request being investigated.',
      decidedAt: '2026-09-13T18:45:01.000Z',
    },
  ],
});

function childEnv() {
  const env = { ...process.env };
  delete env.SERPAPI_KEY;
  return env;
}

async function tempRoot(t, name) {
  const dir = await mkdtemp(path.join(tmpdir(), `supportloop-r1b-${name}-`));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const investigationPath = path.join(dir, 'investigation.json');
  const root = appendDownstreamGuidance(
    appendCompletedRelevance(makeMatchedCheckpoint({ sameCache: true }))
  );
  const expectation = buildDownstreamGuidanceExpectation(root, {
    operationalRootCauseExplorer: true,
  });
  const nba = root.timeline.find((step) => step.id === 'next_best_action');
  const comm = root.timeline.find((step) => step.id === 'customer_communication_strategy');
  Object.assign(nba, expectation.nextBestAction, { sequence: nba.sequence, completedAt: nba.completedAt });
  Object.assign(comm, expectation.customerCommunication, { sequence: comm.sequence, completedAt: comm.completedAt });
  await writeFile(investigationPath, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
  const specPath = path.join(dir, 'spec.json');
  await writeFile(specPath, `${JSON.stringify(SPEC, null, 2)}\n`, 'utf8');
  const admissionsDir = path.join(dir, `${root.investigation.id}.requests`);
  return { dir, investigationPath, specPath, admissionsDir, root };
}

function runCli(args, { input, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function filesUnder(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(full)));
    else out.push(full);
  }
  return out;
}

async function assertNoSecretAnywhere(dir, ...texts) {
  for (const text of texts) {
    for (const secret of SECRETS) assert.ok(!text.includes(secret), 'secret appeared in process output');
  }
  for (const file of await filesUnder(dir)) {
    const bytes = await readFile(file, 'latin1');
    for (const secret of SECRETS) {
      assert.ok(!bytes.includes(secret), `secret appeared in ${path.basename(file)}`);
    }
  }
}

async function admissionCount(admissionsDir) {
  try {
    return (await readdir(admissionsDir)).filter((name) => name.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

function createdAdmissionPath(stdout) {
  const match = stdout.match(/^Artifact: (.+)$/m);
  assert.ok(match, 'create printed the artifact path');
  return match[1];
}

async function programmaticIdentity(t) {
  const state = await tempRoot(t, 'programmatic');
  const created = await createRequestAdmission({
    investigationPath: state.investigationPath,
    exactUrl: SECRET_URL,
    sourceProvenance: SPEC.sourceProvenance,
    roleBindings: SPEC.roleBindings,
    now: new Date('2026-09-13T18:46:00.000Z'),
  });
  await resolveRequestAdmission({
    investigationPath: state.investigationPath,
    admissionPath: created.filePath,
    now: new Date('2026-09-13T18:46:01.000Z'),
  });
  return (await loadRequestAdmission(created.filePath)).artifact;
}

function identityOf(artifact) {
  const result = artifact.timeline[1].result;
  return {
    context: artifact.context,
    canonicalRequestSha256: result.canonicalRequestSha256,
    requestSubjectId: result.requestSubjectId,
    canonicalRequest: result.canonicalRequest,
  };
}

async function createResolveViaStdin(t, name, input = `${SECRET_URL}\n`) {
  const state = await tempRoot(t, name);
  const created = await runCli(
    ['create', '--investigation', state.investigationPath, '--spec', state.specPath, '--exact-url-stdin'],
    { input }
  );
  assert.equal(created.code, 0, created.stderr);
  const admissionPath = createdAdmissionPath(created.stdout);
  const resolved = await runCli(['resolve', '--investigation', state.investigationPath, '--admission', admissionPath]);
  assert.equal(resolved.code, 0, resolved.stderr);
  return { ...state, admissionPath, created, resolved };
}

test('R1b stdin admission sanitizes credentials before persistence and leaks nothing', async (t) => {
  const state = await createResolveViaStdin(t, 'stdin');
  const artifact = (await loadRequestAdmission(state.admissionPath)).artifact;

  assert.deepEqual(
    artifact.context.credentialSanitization.excludedCarriers.map((c) => [c.normalizedName, c.occurrences]),
    [['apikey', 1], ['serpapikey', 1]]
  );
  assert.equal(artifact.context.credentialSanitization.rawInputRetained, false);
  await assertNoSecretAnywhere(
    state.dir,
    state.created.stdout,
    state.created.stderr,
    state.resolved.stdout,
    state.resolved.stderr
  );

  const replay = await runCli(['replay', '--investigation', state.investigationPath, '--admission', state.admissionPath]);
  assert.equal(replay.code, 0, replay.stderr);
  assert.match(replay.stdout, /Request admission replay valid: true/);
});

test('R1b stdin admission has the same canonical identity as the programmatic path', async (t) => {
  const expected = identityOf(await programmaticIdentity(t));
  const prepared = prepareCseExactUrlForAdmission(SECRET_URL);
  assert.equal(expected.requestSubjectId, prepared.requestSubjectId);

  for (const [name, input] of [['lf', `${SECRET_URL}\n`], ['crlf', `${SECRET_URL}\r\n`], ['no-newline', SECRET_URL]]) {
    const state = await createResolveViaStdin(t, `identity-${name}`, input);
    assert.deepEqual(identityOf((await loadRequestAdmission(state.admissionPath)).artifact), expected, name);
  }
});

test('R1b a spec containing exactUrl is rejected without echoing it and nothing is persisted', async (t) => {
  const state = await tempRoot(t, 'spec-url');
  await writeFile(state.specPath, JSON.stringify({ ...SPEC, exactUrl: SECRET_URL }), 'utf8');
  for (const extra of [[], ['--exact-url-stdin']]) {
    const result = await runCli(
      ['create', '--investigation', state.investigationPath, '--spec', state.specPath, ...extra],
      { input: `${SECRET_URL}\n` }
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /spec must not contain exactUrl/);
    for (const secret of SECRETS) assert.ok(!result.stderr.includes(secret));
  }
  await writeFile(state.specPath, JSON.stringify({ ...SPEC, exactUrl: null }), 'utf8');
  const nullUrl = await runCli(['create', '--investigation', state.investigationPath, '--spec', state.specPath, '--exact-url-stdin'], { input: `${SECRET_URL}\n` });
  assert.match(nullUrl.stderr, /spec must not contain exactUrl/);
  assert.equal(await admissionCount(state.admissionsDir), 0);
});

test('R1b malformed spec JSON never quotes the spec text', async (t) => {
  const state = await tempRoot(t, 'spec-json');
  await writeFile(state.specPath, `{"exactUrl": "${SECRET_URL}", }`, 'utf8');
  const result = await runCli(['create', '--investigation', state.investigationPath, '--spec', state.specPath, '--exact-url-stdin'], { input: `${SECRET_URL}\n` });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /request-admission spec is not valid JSON/);
  for (const secret of SECRETS) assert.ok(!result.stderr.includes(secret));
});

test('R1b the URL is never accepted or echoed from command-line arguments', async (t) => {
  const state = await tempRoot(t, 'argv');
  const base = ['create', '--investigation', state.investigationPath, '--spec', state.specPath];
  const cases = [
    [[...base, '--exact-url', SECRET_URL], /never accepted as a command-line argument/],
    [[...base, `--exact-url=${SECRET_URL}`], /never accepted as a command-line argument/],
    [[...base, SECRET_URL], /unexpected positional argument at position 6/],
    [[...base, `--${SECRET}`], /unsupported option at position 6/],
  ];
  for (const [args, message] of cases) {
    const result = await runCli(args, { input: '' });
    assert.equal(result.code, 1);
    assert.match(result.stderr, message);
    for (const secret of SECRETS) assert.ok(!result.stderr.includes(secret) && !result.stdout.includes(secret));
  }
  assert.equal(await admissionCount(state.admissionsDir), 0);
});

test('R1b a credential-bearing URL given as a file-path option is refused without echoing it', async (t) => {
  const state = await tempRoot(t, 'url-as-path');
  const pathRefused = (key) =>
    new RegExp(`--${key} must be a file path, but its value looks like a URL or carries a credential parameter`);
  const cases = [
    // Reproduced by independent review: the URL supplied as --spec.
    ['url as --spec', ['create', '--investigation', state.investigationPath, '--spec', SECRET_URL, '--exact-url-stdin'], pathRefused('spec')],
    // Reproduced by independent review: the URL supplied as --investigation
    // with an otherwise valid spec and stdin request.
    ['url as --investigation', ['create', '--investigation', SECRET_URL, '--spec', state.specPath, '--exact-url-stdin'], pathRefused('investigation')],
    ['url as --admission', ['replay', '--investigation', state.investigationPath, '--admission', SECRET_URL], pathRefused('admission')],
    ['url as --admission for ref', ['ref', '--investigation', state.investigationPath, '--admission', SECRET_URL], pathRefused('admission')],
    ['schemeless carrier as --investigation', ['create', '--investigation', `serpapi.com/search.json?serpapi_key=${SECRET}`, '--spec', state.specPath, '--exact-url-stdin'], pathRefused('investigation')],
  ];
  for (const [name, args, message] of cases) {
    const result = await runCli(args, { input: `${SECRET_URL}\n` });
    assert.equal(result.code, 1, name);
    assert.match(result.stderr, message, name);
    for (const secret of SECRETS) {
      assert.ok(!result.stderr.includes(secret) && !result.stdout.includes(secret), `${name} leaked`);
    }
  }
  assert.equal(await admissionCount(state.admissionsDir), 0);
  await assertNoSecretAnywhere(state.dir);
});

test('R1b filesystem errors never quote the supplied path', async (t) => {
  const state = await tempRoot(t, 'fs-errors');
  const missing = path.join(state.dir, `missing-${SECRET}`, 'file.json');
  const cases = [
    ['missing spec', ['create', '--investigation', state.investigationPath, '--spec', missing, '--exact-url-stdin'], /the --spec file could not be read \(ENOENT\)/],
    ['missing investigation', ['create', '--investigation', missing, '--spec', state.specPath, '--exact-url-stdin'], /a supplied file path could not be used \(ENOENT\)/],
    ['missing admission', ['replay', '--investigation', state.investigationPath, '--admission', missing], /a supplied file path could not be used \(ENOENT\)/],
    ['directory as spec', ['create', '--investigation', state.investigationPath, '--spec', state.dir, '--exact-url-stdin'], /the --spec file could not be read \(EISDIR\)/],
  ];
  for (const [name, args, message] of cases) {
    const result = await runCli(args, { input: `${SECRET_URL}\n` });
    assert.equal(result.code, 1, name);
    assert.match(result.stderr, message, name);
    assert.ok(!result.stderr.includes(state.dir), `${name} quoted the path`);
    for (const secret of SECRETS) {
      assert.ok(!result.stderr.includes(secret) && !result.stdout.includes(secret), `${name} leaked`);
    }
  }
  assert.equal(await admissionCount(state.admissionsDir), 0);
});

test('R1b missing, duplicate, conflicting, malformed, and oversized input fails safely', async (t) => {
  const state = await tempRoot(t, 'bad-input');
  const create = ['create', '--investigation', state.investigationPath, '--spec', state.specPath];
  const cases = [
    ['empty stdin', [...create, '--exact-url-stdin'], '', /no exact URL was supplied/],
    ['blank line', [...create, '--exact-url-stdin'], '\n', /no exact URL was supplied/],
    ['two lines', [...create, '--exact-url-stdin'], `${SECRET_URL}\n${SECRET_URL}\n`, /exactly one line/],
    ['duplicate flag', [...create, '--exact-url-stdin', '--exact-url-stdin'], `${SECRET_URL}\n`, /supplied more than once/],
    ['duplicate spec', [...create, '--spec', state.specPath, '--exact-url-stdin'], `${SECRET_URL}\n`, /--spec was supplied more than once/],
    ['piped without flag', create, `${SECRET_URL}\n`, /stdin is not a terminal; pipe the URL with --exact-url-stdin/],
    ['flag on other command', ['replay', '--investigation', state.investigationPath, '--admission', state.specPath, '--exact-url-stdin'], `${SECRET_URL}\n`, /apply only to create/],
    ['invalid UTF-8', [...create, '--exact-url-stdin'], Buffer.concat([Buffer.from(SECRET_URL), Buffer.from([0xff, 0x0a])]), /not valid UTF-8/],
    ['oversized', [...create, '--exact-url-stdin'], `${SECRET_URL}&q=${'a'.repeat(17000)}\n`, /exceeds 16384 bytes/],
    ['trailing space', [...create, '--exact-url-stdin'], `${SECRET_URL} \n`, /literal ASCII control, DEL, or space/],
    ['not serpapi', [...create, '--exact-url-stdin'], `https://example.com/search.json?api_key=${SECRET}\n`, /host must be serpapi.com/],
  ];
  for (const [name, args, input, message] of cases) {
    const result = await runCli(args, { input });
    assert.equal(result.code, 1, name);
    assert.match(result.stderr, message, name);
    for (const secret of SECRETS) {
      assert.ok(!result.stderr.includes(secret) && !result.stdout.includes(secret), `${name} leaked`);
    }
  }
  assert.equal(await admissionCount(state.admissionsDir), 0);
  await assertNoSecretAnywhere(state.dir);
});

test('R1b previously finalized admissions and Mode B continuations replay unchanged', async (t) => {
  const state = await tempRoot(t, 'historical');
  const created = await createRequestAdmission({
    investigationPath: state.investigationPath,
    exactUrl: SECRET_URL,
    sourceProvenance: SPEC.sourceProvenance,
    roleBindings: SPEC.roleBindings,
    now: new Date('2026-09-13T18:46:00.000Z'),
  });
  await resolveRequestAdmission({
    investigationPath: state.investigationPath,
    admissionPath: created.filePath,
    now: new Date('2026-09-13T18:46:01.000Z'),
  });
  const ref = await runCli(['ref', '--investigation', state.investigationPath, '--admission', created.filePath]);
  assert.equal(ref.code, 0, ref.stderr);
  const requestRef = JSON.parse(ref.stdout);
  const continuation = await createContinuation({
    investigationPath: state.investigationPath,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: path.join(state.dir, 'missing-response.json'),
      mediaType: 'application/json',
      requestRef,
    },
  });
  await acquireContinuationEvidence({ investigationPath: state.investigationPath, continuationPath: continuation.filePath });
  await resumeContinuation({ investigationPath: state.investigationPath, continuationPath: continuation.filePath });

  const before = await Promise.all([state.investigationPath, created.filePath, continuation.filePath].map((p) => readFile(p)));
  const replay = await runCli(['replay', '--investigation', state.investigationPath, '--admission', created.filePath]);
  assert.equal(replay.code, 0, replay.stderr);
  await replayContinuation({ investigationPath: state.investigationPath, continuationPath: continuation.filePath });
  const after = await Promise.all([state.investigationPath, created.filePath, continuation.filePath].map((p) => readFile(p)));
  assert.deepEqual(after, before);
  await loadFinalizedV3Investigation(state.investigationPath);
});

// The hidden prompt is exercised through a real pseudo-terminal. The harness
// records the terminal attributes before the CLI starts, while it waits at the
// prompt, and after it exits, and captures everything the terminal displayed.
const PTY_HARNESS = String.raw`
import json, os, pty, select, signal, subprocess, sys, termios, time
cfg = json.loads(sys.argv[1])
master, slave = pty.openpty()
before = termios.tcgetattr(slave)
proc = subprocess.Popen(cfg['argv'], stdin=slave, stdout=slave, stderr=slave, cwd=cfg['cwd'], env=cfg['env'])
out = b''
def drain(seconds, until=None):
    global out
    end = time.time() + seconds
    while time.time() < end:
        if until is not None and until in out:
            return
        ready, _, _ = select.select([master], [], [], 0.05)
        if ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                return
            if not data:
                return
            out += data
        elif until is None and proc.poll() is not None:
            return
drain(15, b'input hidden')
prompted = b'input hidden' in out
during = termios.tcgetattr(slave)
for action in cfg['actions']:
    if 'write' in action:
        os.write(master, action['write'].encode('latin1'))
        time.sleep(0.05)
    elif 'signal' in action:
        proc.send_signal(getattr(signal, action['signal']))
try:
    code = proc.wait(timeout=20)
except subprocess.TimeoutExpired:
    proc.kill()
    code = 'timeout'
drain(1)
after = termios.tcgetattr(slave)
print(json.dumps({
    'code': code,
    'prompted': prompted,
    'echoDuring': bool(during[3] & termios.ECHO),
    'echoBefore': bool(before[3] & termios.ECHO),
    'restored': before == after,
    'output': out.decode('latin1'),
}))
`;

function ptyAvailable() {
  const probe = spawnSync('python3', ['-I', '-c', 'import pty, termios'], { encoding: 'utf8' });
  return probe.status === 0;
}

function runInPty(args, actions, cwd) {
  const result = spawnSync(
    'python3',
    ['-I', '-c', PTY_HARNESS, JSON.stringify({ argv: [process.execPath, CLI, ...args], actions, cwd, env: childEnv() })],
    { encoding: 'utf8', timeout: 60000 }
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const ptySkip = ptyAvailable()
  ? false
  : 'requires python3 with the POSIX pty and termios modules to drive a real pseudo-terminal';

test('R1b hidden prompt does not echo, restores the terminal, and matches the programmatic identity', { skip: ptySkip }, async (t) => {
  const expected = identityOf(await programmaticIdentity(t));
  const state = await tempRoot(t, 'pty');
  const pasted = `\u001b[200~${SECRET_URL}\u001b[201~`;
  const run = runInPty(
    ['create', '--investigation', state.investigationPath, '--spec', state.specPath],
    [{ write: pasted }, { write: '\r' }],
    state.dir
  );
  assert.equal(run.prompted, true);
  assert.equal(run.echoBefore, true, 'the test terminal starts with echo enabled');
  assert.equal(run.echoDuring, false, 'echo is disabled while the URL is entered');
  assert.equal(run.restored, true, 'terminal attributes are restored after success');
  assert.equal(run.code, 0, run.output);
  for (const secret of SECRETS) assert.ok(!run.output.includes(secret), 'secret was displayed');
  assert.ok(!run.output.includes('exclude_airlines'), 'no part of the URL was displayed');

  const admissionPath = createdAdmissionPath(run.output.replace(/\r/g, ''));
  const resolved = await runCli(['resolve', '--investigation', state.investigationPath, '--admission', admissionPath]);
  assert.equal(resolved.code, 0, resolved.stderr);
  assert.deepEqual(identityOf((await loadRequestAdmission(admissionPath)).artifact), expected);
  await assertNoSecretAnywhere(state.dir, run.output);
});

test('R1b hidden prompt restores the terminal after cancel, invalid input, and signals', { skip: ptySkip }, async (t) => {
  const state = await tempRoot(t, 'pty-fail');
  const create = ['create', '--investigation', state.investigationPath, '--spec', state.specPath];
  const cases = [
    ['ctrl-c', [{ write: SECRET_URL.slice(0, 80) }, { write: '\u0003' }], 1, /input cancelled/],
    ['ctrl-d', [{ write: '\u0004' }], 1, /input cancelled/],
    ['empty enter', [{ write: '\r' }], 1, /no exact URL was supplied/],
    ['invalid url', [{ write: `${SECRET_URL}#fragment` }, { write: '\r' }], 1, /fragments are not admitted/],
    ['sigterm', [{ write: SECRET_URL.slice(0, 80) }, { signal: 'SIGTERM' }], 143, null],
    ['sighup', [{ write: SECRET_URL.slice(0, 80) }, { signal: 'SIGHUP' }], 129, null],
  ];
  for (const [name, actions, code, message] of cases) {
    const run = runInPty(create, actions, state.dir);
    assert.equal(run.prompted, true, name);
    assert.equal(run.echoDuring, false, name);
    assert.equal(run.restored, true, `${name}: terminal attributes restored`);
    assert.equal(run.code, code, `${name}: ${run.output}`);
    if (message) assert.match(run.output, message, name);
    for (const secret of SECRETS) assert.ok(!run.output.includes(secret), `${name} displayed the secret`);
  }
  assert.equal(await admissionCount(state.admissionsDir), 0);
  await assertNoSecretAnywhere(state.dir);
});

test('R1b --exact-url-stdin refuses a terminal so input is never typed visibly', { skip: ptySkip }, async (t) => {
  const state = await tempRoot(t, 'pty-stdin-flag');
  const result = spawnSync(
    'python3',
    ['-I', '-c', PTY_HARNESS.replace("drain(15, b'input hidden')", "drain(15)"), JSON.stringify({
      argv: [process.execPath, CLI, 'create', '--investigation', state.investigationPath, '--spec', state.specPath, '--exact-url-stdin'],
      actions: [],
      cwd: state.dir,
      env: childEnv(),
    })],
    { encoding: 'utf8', timeout: 60000 }
  );
  assert.equal(result.status, 0, result.stderr);
  const run = JSON.parse(result.stdout);
  assert.equal(run.code, 1);
  assert.match(run.output, /--exact-url-stdin requires piped input/);
  assert.equal(run.restored, true);
  assert.equal(await admissionCount(state.admissionsDir), 0);
  assert.ok((await stat(state.dir)).isDirectory());
});
