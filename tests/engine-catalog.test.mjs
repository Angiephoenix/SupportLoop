import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  deriveCatalogText,
  detectEngineInQuery,
  EngineCatalogUnavailableError,
  loadKnownEngines,
} from '../scripts/match.mjs';
import {
  createRequestAdmission,
  resolveRequestAdmission,
  requestRefForAdmission,
  loadRequestAdmission,
} from '../scripts/request-admission.mjs';
import {
  createContinuation,
  loadFinalizedV3Investigation,
} from '../scripts/continuation.mjs';
import {
  acquireContinuationEvidence,
  ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
  EVIDENCE_SUBJECT_SINGLE_OBSERVATION,
  resumeContinuation,
} from '../scripts/continuation-lifecycle.mjs';
import { assertLegalVerdictTimelinePhase } from '../scripts/verdict-timeline.mjs';
import { SCOPE_CUSTOMER_REQUEST } from '../scripts/playground-evidence-relevance.mjs';
import { buildDownstreamGuidanceExpectation } from '../scripts/verdict-downstream-consumption.mjs';
import {
  appendCompletedRelevance,
  appendDownstreamGuidance,
  guidedIntakeStep,
  makeArtifact,
  makeMatchedCheckpoint,
} from './support/verdict-fixtures.mjs';

const SCRIPTS = path.resolve(fileURLToPath(new URL('../scripts/', import.meta.url)));
const UNAVAILABLE = /engine catalog unavailable: data\/prefixes\.txt/;
const REGENERATE = /Regenerate it from the local corpus with: node scripts\/inspect-corpus\.mjs/;

// Synthetic catalog in the inspect-corpus format: count, tab, raw prefix.
// It deliberately mixes valid entries with the tolerated noise the loader has
// always skipped: duplicates by case and punctuation, non-engine categories,
// a line without a tab, and blank lines.
const VALID_CATALOG = [
  '12\tGoogle Search API',
  '9\tGoogle Shopping API',
  '4\tYahoo! Search API',
  '3\tYahoo Search API',
  '2\tgoogle shopping api',
  '5\tNew API',
  '2\tCache',
  'malformed line without a tab',
  '',
  '1\teBay Search API',
  '1\teBay API',
  '',
].join('\n');

// The exact value the loader has always produced for VALID_CATALOG.
const VALID_ENGINES = [
  { normalized: 'google shopping', tokens: ['google', 'shopping'] },
  { normalized: 'google search', tokens: ['google', 'search'] },
  { normalized: 'yahoo search', tokens: ['yahoo', 'search'] },
  { normalized: 'ebay search', tokens: ['ebay', 'search'] },
  { normalized: 'ebay', tokens: ['ebay'] },
];

function issue(number, title, body, labels = ['status: queued']) {
  return {
    number,
    title,
    body,
    html_url: `https://github.com/serpapi/public-roadmap/issues/${number}`,
    state: 'open',
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-20T00:00:00Z',
    comments: 2,
    user_login: 'synthetic',
    labels,
    reactions: null,
  };
}

// No issue body carries a Playground link, so a successful run never needs
// SerpApi. The re-run network test adds one deliberately.
const CORPUS = [
  issue(1, '[Google Shopping API] Duplicate results across pages', 'Paginated shopping results repeat the same duplicate products across pages.'),
  issue(2, '[DuckDuckGo Search API] Duplicate results', 'Duplicate organic results appear when paging duplicate duplicate.'),
  issue(3, '[Yahoo Search API] Empty results', 'Yahoo search returns empty results for common queries.'),
];

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!Object.hasOwn(extra, 'SERPAPI_KEY')) delete env.SERPAPI_KEY;
  return env;
}

// Since R1d, a catalog used against a corpus must carry the vocabulary
// derived from that corpus, so the default catalog is derived from it.
// Loader-level tests pass VALID_CATALOG explicitly.
async function makeCase(t, name, { catalog = 'derived', corpus = CORPUS } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), `supportloop-r1c-${name}-`));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'issues.json'), `${JSON.stringify(corpus, null, 2)}\n`, 'utf8');
  const catalogPath = path.join(dataDir, 'prefixes.txt');
  if (catalog === 'derived') await writeFile(catalogPath, deriveCatalogText(corpus), 'utf8');
  else if (catalog === 'directory') await mkdir(catalogPath);
  else if (catalog !== null) await writeFile(catalogPath, catalog, 'utf8');
  return { dir, dataDir, catalogPath };
}

function run(script, args, { cwd, env = childEnv(), input = '', nodeArgs = [] }) {
  const result = spawnSync(process.execPath, [...nodeArgs, path.join(SCRIPTS, script), ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 60000,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function assertCatalogFailure(result, cwd, reason) {
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stderr, UNAVAILABLE);
  assert.match(result.stderr, reason);
  assert.match(result.stderr, REGENERATE);
  assert.ok(!result.stderr.includes(cwd), 'the error does not quote the absolute path');
  assert.ok(!/\n\s+at /.test(result.stderr), 'no stack trace is printed');
}

test('R1c a missing catalog is an explicit failure, never an empty catalog', async (t) => {
  const { dir, catalogPath } = await makeCase(t, 'missing', { catalog: null });
  await assert.rejects(loadKnownEngines(catalogPath), (error) => {
    assert.ok(error instanceof EngineCatalogUnavailableError);
    assert.match(error.message, /could not be read \(ENOENT\)/);
    assert.match(error.message, REGENERATE);
    assert.ok(!error.message.includes(dir));
    return true;
  });
});

test('R1c an unreadable catalog fails safely', async (t) => {
  // A directory at the catalog path cannot be read by any user, including
  // root, which a permission-bit test cannot guarantee.
  const { catalogPath } = await makeCase(t, 'unreadable', { catalog: 'directory' });
  await assert.rejects(loadKnownEngines(catalogPath), /could not be read \(EISDIR\)/);
});

test('R1c an empty or entirely unusable catalog cannot silently disable engine matching', async (t) => {
  const cases = [
    ['empty', ''],
    ['blank lines', '\n\n   \n'],
    ['no tab-separated entries', 'Google Search API\nGoogle Shopping API\n'],
    ['only non-engine prefixes', '159\tNew API\n12\tTeam\n4\tCache\n3\tAccount\n'],
    ['only empty prefixes', '3\t\n2\t!!!\n'],
  ];
  for (const [name, catalog] of cases) {
    const { catalogPath } = await makeCase(t, `unusable-${name.replace(/\W+/g, '-')}`, { catalog });
    await assert.rejects(
      loadKnownEngines(catalogPath),
      /contains no usable engine prefix entries/,
      name
    );
  }
});

test('R1c a valid catalog keeps the exact engine list, exclusions, and detection', async (t) => {
  const { catalogPath } = await makeCase(t, 'valid', { catalog: VALID_CATALOG });
  const engines = await loadKnownEngines(catalogPath);
  assert.deepEqual(engines, VALID_ENGINES);

  assert.equal(detectEngineInQuery('getting duplicate results across pages on Google Shopping', engines), 'google shopping');
  assert.equal(detectEngineInQuery('empty results from Yahoo search', engines), 'yahoo search');
  assert.equal(detectEngineInQuery('eBay search results missing prices', engines), 'ebay search');
  assert.equal(detectEngineInQuery('my ebay listing looks wrong', engines), 'ebay');
  // Excluded categories and missing engine evidence are normal outcomes.
  assert.equal(detectEngineInQuery('no_cache parameter is being ignored', engines), null);
  assert.equal(detectEngineInQuery('how do I bill separate team members separately', engines), null);
  assert.equal(detectEngineInQuery('results look wrong today', engines), null);
});

test('R1c Issue Matching ranks with the valid catalog and fails safely without it', async (t) => {
  const query = 'getting duplicate results across pages on Google Shopping';
  const valid = await makeCase(t, 'match-valid');
  const ranked = run('match.mjs', [query], { cwd: valid.dir });
  assert.equal(ranked.code, 0, ranked.stderr);
  const order = [...ranked.stdout.matchAll(/^\d+\. #(\d+)/gm)].map((m) => Number(m[1]));
  assert.equal(order[0], 1, 'the Google Shopping issue ranks first');
  assert.ok(order.indexOf(2) > order.indexOf(1), 'the wrong-engine issue ranks below it');
  assert.match(ranked.stdout, /multiplier 0\.16/);

  for (const [name, catalog, reason] of [
    ['match-missing', null, /could not be read \(ENOENT\)/],
    ['match-empty', '', /contains no usable engine prefix entries/],
  ]) {
    const state = await makeCase(t, name, { catalog });
    const result = run('match.mjs', [query], { cwd: state.dir });
    assertCatalogFailure(result, state.dir, reason);
    assert.equal(result.stdout, '', `${name} printed no ranking`);
  }
});

test('R1c Guided Intake still asks for a missing engine with a valid catalog and refuses without one', async (t) => {
  const description = 'results look wrong when paging through searches';
  const valid = await makeCase(t, 'intake-valid');
  const dry = run('intake.mjs', [description, '--dry'], { cwd: valid.dir });
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /=== WOULD ASK ===\s+Which SerpApi engine are you using\?/);

  for (const [name, catalog] of [['intake-missing', null], ['intake-empty', '']]) {
    const state = await makeCase(t, name, { catalog });
    for (const args of [[description, '--dry'], [description]]) {
      const result = run('intake.mjs', args, { cwd: state.dir, input: 'skip\nskip\n' });
      assert.equal(result.code, 1, `${name} ${args.join(' ')}`);
      assert.match(result.stderr, UNAVAILABLE);
      assert.ok(!result.stdout.includes('WOULD ASK'));
    }
    assert.deepEqual(await readdir(state.dataDir), catalog === null ? ['issues.json'] : ['issues.json', 'prefixes.txt']);
  }
});

test('R1c standalone Re-run makes no SerpApi request when the catalog is unavailable', async (t) => {
  const corpus = [
    issue(10, '[Google Shopping API] Duplicate results across pages', 'Duplicate results across pages. Playground: https://serpapi.com/playground?engine=google_shopping&q=r1c+synthetic+duplicate+check&gl=us'),
    ...CORPUS.slice(1),
  ];
  const query = 'duplicate results across pages on Google Shopping';
  const env = childEnv({ SERPAPI_KEY: 'SYNTHETIC-r1c-not-a-real-key' });

  async function attempt(name, catalog) {
    const state = await makeCase(t, name, { catalog, corpus });
    const marker = path.join(state.dir, 'fetch-calls.log');
    const preload = path.join(state.dir, 'no-network.mjs');
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';\n` +
        `globalThis.fetch = async () => { appendFileSync(${JSON.stringify(marker)}, 'fetch\\n'); throw new Error('network disabled in test'); };\n`,
      'utf8'
    );
    const result = run('rerun.mjs', [query], {
      cwd: state.dir,
      env,
      nodeArgs: ['--import', pathToFileURL(preload).href],
    });
    let calls = 0;
    try {
      calls = (await readFile(marker, 'utf8')).split('\n').filter(Boolean).length;
    } catch {
      calls = 0;
    }
    return { state, result, calls, dataEntries: await readdir(state.dataDir) };
  }

  // Negative control: with a valid catalog the same setup does reach fetch,
  // so the recorder would see a request if one were made.
  const control = await attempt('rerun-valid', 'derived');
  assert.equal(control.calls, 1, 'the network recorder observes a real attempt');

  for (const [name, catalog] of [['rerun-missing', null], ['rerun-empty', '']]) {
    const { state, result, calls, dataEntries } = await attempt(name, catalog);
    assertCatalogFailure(result, state.dir, catalog === null ? /ENOENT/ : /no usable engine prefix entries/);
    assert.equal(calls, 0, `${name} attempted a SerpApi request`);
    assert.ok(!dataEntries.includes('budget.json'), `${name} touched the budget ledger`);
    assert.ok(!dataEntries.includes('cache'), `${name} wrote a cache entry`);
    assert.ok(!result.stderr.includes('SYNTHETIC-r1c-not-a-real-key'));
  }
});

test('R1c Verdict leaves a fresh investigation untouched when the catalog is unavailable', async (t) => {
  for (const [name, catalog, reason] of [
    ['verdict-missing', null, /could not be read \(ENOENT\)/],
    ['verdict-empty', '', /contains no usable engine prefix entries/],
    ['verdict-directory', 'directory', /could not be read \(EISDIR\)/],
  ]) {
    const state = await makeCase(t, name, { catalog });
    const investigationPath = path.join(state.dir, 'investigation.json');
    await writeFile(investigationPath, `${JSON.stringify(makeArtifact([guidedIntakeStep()]), null, 2)}\n`, 'utf8');
    const before = await readFile(investigationPath);

    const result = run('verdict.mjs', ['--investigation', investigationPath], { cwd: state.dir });
    assertCatalogFailure(result, state.dir, reason);
    assert.deepEqual(await readFile(investigationPath), before, `${name} mutated the investigation`);
    const artifact = JSON.parse(before.toString('utf8'));
    assert.equal(artifact.timeline.length, 1);
    assert.equal(assertLegalVerdictTimelinePhase(artifact).phase, 'fresh_evidence_collection');
    assert.deepEqual((await readdir(path.dirname(investigationPath))).sort(), ['data', 'investigation.json']);
  }

  // Negative control: the same fresh investigation completes matching with a
  // valid catalog, so the failure above is the catalog and nothing else.
  const valid = await makeCase(t, 'verdict-valid');
  const investigationPath = path.join(valid.dir, 'investigation.json');
  await writeFile(investigationPath, `${JSON.stringify(makeArtifact([guidedIntakeStep()]), null, 2)}\n`, 'utf8');
  const ok = run('verdict.mjs', ['--investigation', investigationPath], { cwd: valid.dir });
  assert.equal(ok.code, 0, ok.stderr);
  const matched = JSON.parse(await readFile(investigationPath, 'utf8'));
  assert.equal(matched.timeline[1].id, 'issue_matching');
  assert.equal(matched.timeline[1].status, 'completed');
});

function finalizedRoot() {
  const root = appendDownstreamGuidance(appendCompletedRelevance(makeMatchedCheckpoint({ sameCache: true })));
  const expectation = buildDownstreamGuidanceExpectation(root, { operationalRootCauseExplorer: true });
  const nba = root.timeline.find((step) => step.id === 'next_best_action');
  const comm = root.timeline.find((step) => step.id === 'customer_communication_strategy');
  Object.assign(nba, expectation.nextBestAction, { sequence: nba.sequence, completedAt: nba.completedAt });
  Object.assign(comm, expectation.customerCommunication, { sequence: comm.sequence, completedAt: comm.completedAt });
  return root;
}

test('R1c historical replay never needs a current engine catalog', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'supportloop-r1c-replay-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const investigationPath = path.join(dir, 'investigation.json');
  await writeFile(investigationPath, `${JSON.stringify(finalizedRoot(), null, 2)}\n`, 'utf8');
  const created = await createRequestAdmission({
    investigationPath,
    exactUrl: 'https://serpapi.com/search.json?engine=google_flights&exclude_airlines=U2',
    sourceProvenance: {
      decisionSource: 'cse_confirmed',
      rationale: 'The CSE copied this exact request representation from the customer report.',
      decidedAt: '2026-09-13T18:45:00.000Z',
      representationBasis: 'verbatim_exact',
    },
    roleBindings: [],
    now: new Date('2026-09-13T18:46:00.000Z'),
  });
  await resolveRequestAdmission({ investigationPath, admissionPath: created.filePath, now: new Date('2026-09-13T18:46:01.000Z') });
  const requestRef = await requestRefForAdmission({
    rootState: await loadFinalizedV3Investigation(investigationPath),
    admissionState: await loadRequestAdmission(created.filePath),
  });
  const continuation = await createContinuation({
    investigationPath,
    targetScopes: [SCOPE_CUSTOMER_REQUEST],
    evidenceSubject: { kind: EVIDENCE_SUBJECT_SINGLE_OBSERVATION },
    requestedEvidenceAction: {
      mode: ACQUISITION_MODE_EXTERNAL_RESPONSE_BODY,
      bodyFilePath: path.join(dir, 'missing-response.json'),
      mediaType: 'application/json',
      requestRef,
    },
  });
  await acquireContinuationEvidence({ investigationPath, continuationPath: continuation.filePath });
  await resumeContinuation({ investigationPath, continuationPath: continuation.filePath });

  // The working directory has no data/ directory at all, so no catalog.
  const before = await Promise.all([investigationPath, created.filePath, continuation.filePath].map((p) => readFile(p)));
  const replays = [
    ['root-cause-explorer-cli.mjs', ['--investigation', investigationPath, '--replay']],
    ['request-admission-cli.mjs', ['replay', '--investigation', investigationPath, '--admission', created.filePath]],
    ['continuation-cli.mjs', ['replay', '--investigation', investigationPath, '--continuation', continuation.filePath]],
  ];
  for (const [script, args] of replays) {
    const result = run(script, args, { cwd: dir });
    assert.equal(result.code, 0, `${script}: ${result.stderr}`);
    assert.ok(!UNAVAILABLE.test(result.stderr), `${script} needed the catalog`);
  }
  const resumed = run('verdict.mjs', ['--investigation', investigationPath, '--resume'], { cwd: dir });
  assert.equal(resumed.code, 1);
  assert.match(resumed.stderr, /current phase is finalized/);
  assert.ok(!UNAVAILABLE.test(resumed.stderr), 'finalized resume refusal does not consult the catalog');
  const after = await Promise.all([investigationPath, created.filePath, continuation.filePath].map((p) => readFile(p)));
  assert.deepEqual(after, before);
  assert.deepEqual((await readdir(dir)).includes('data'), false);
});
