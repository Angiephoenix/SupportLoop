import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  assertCatalogMatchesCorpus,
  deriveCatalogEntries,
  deriveCatalogText,
  ENGINE_CATALOG_DERIVATION_RULE,
  ENGINE_CATALOG_PROVENANCE_CONTRACT,
  engineVocabularySha256,
  loadEngineCatalog,
  loadKnownEngines,
} from '../scripts/match.mjs';
import { assertLegalVerdictTimelinePhase } from '../scripts/verdict-timeline.mjs';
import { assertValidPlaygroundEvidenceRelevanceSubmission } from '../scripts/playground-evidence-relevance-submission.mjs';
import { loadFinalizedV3Investigation } from '../scripts/continuation.mjs';
import { createRequestAdmission } from '../scripts/request-admission.mjs';
import { buildDownstreamGuidanceExpectation } from '../scripts/verdict-downstream-consumption.mjs';
import {
  appendCompletedRelevance,
  appendDownstreamGuidance,
  guidedIntakeStep,
  makeArtifact,
  makeMatchedCheckpoint,
  makeNoMatchArtifact,
  makeSubmission,
  TEST_CORPUS_SHA256,
} from './support/verdict-fixtures.mjs';

const SCRIPTS = path.resolve(fileURLToPath(new URL('../scripts/', import.meta.url)));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const clone = (value) => JSON.parse(JSON.stringify(value));

function issue(number, title, body = 'Synthetic issue body.') {
  return {
    number,
    title,
    body,
    html_url: `https://github.com/serpapi/public-roadmap/issues/${number}`,
    state: 'open',
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-20T00:00:00Z',
    comments: 1,
    user_login: 'synthetic',
    labels: ['status: queued'],
    reactions: null,
  };
}

// Two 2-token engines of equal length ("google maps", "google lens") make the
// tie order observable, and duplicate spellings collapse to one engine.
const CORPUS = [
  issue(1, '[Google Maps API] Duplicate places across pages', 'Paginated map results repeat duplicate places.'),
  issue(2, '[Google Lens API] Empty visual matches'),
  issue(3, '[Google Maps API] Missing reviews'),
  issue(4, '[google maps api] Wrong coordinates'),
  issue(5, '[Yahoo! Search API] Empty results'),
  issue(6, '[Yahoo Search API] Missing ads'),
  issue(7, '[New API] Please add a new engine'),
  issue(8, '[Bing API] Duplicate results', 'Duplicate organic results across pages.'),
  issue(9, '[eBay API] Prices missing'),
  issue(10, 'Billing question without a prefix'),
];

// The writer's algorithm before R1d, kept verbatim as the reference for
// byte-identical output.
function referenceCatalogText(issues) {
  const counts = new Map();
  for (const issue of issues) {
    const match = (issue.title || '').trim().match(/^\[([^\]]+)\]/);
    if (match) {
      const prefix = match[1];
      counts.set(prefix, (counts.get(prefix) || 0) + 1);
    }
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const lines = sorted.map(([prefix, count]) => `${count}\t${prefix}`).join('\n');
  return lines + (lines ? '\n' : '');
}

async function tempDir(t, name) {
  const dir = await mkdtemp(path.join(tmpdir(), `supportloop-r1d-${name}-`));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeCase(t, name, { corpus = CORPUS, catalog } = {}) {
  const dir = await tempDir(t, name);
  const dataDir = path.join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
  const corpusText = `${JSON.stringify(corpus, null, 2)}`;
  await writeFile(path.join(dataDir, 'issues.json'), corpusText, 'utf8');
  const catalogPath = path.join(dataDir, 'prefixes.txt');
  await writeFile(catalogPath, catalog ?? deriveCatalogText(corpus));
  return { dir, dataDir, catalogPath, corpusSha256: sha256(corpusText) };
}

async function writeCatalog(t, name, content) {
  const dir = await tempDir(t, name);
  const catalogPath = path.join(dir, 'prefixes.txt');
  await writeFile(catalogPath, content);
  return catalogPath;
}

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!Object.hasOwn(extra, 'SERPAPI_KEY')) delete env.SERPAPI_KEY;
  return env;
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

async function catalogFor(t, name, content) {
  return loadEngineCatalog(await writeCatalog(t, name, content));
}

const MISMATCH = /does not match the engine vocabulary derived from the corpus being ranked/;

function freshInvestigation(intakeProvenance) {
  const artifact = makeArtifact([guidedIntakeStep()]);
  if (intakeProvenance !== undefined) artifact.timeline[0].provenance = { ...artifact.timeline[0].provenance, engineCatalog: intakeProvenance };
  return artifact;
}

function intakeRecord(catalog) {
  return {
    contract: ENGINE_CATALOG_PROVENANCE_CONTRACT,
    fileSha256: catalog.fileSha256,
    engineEntriesSha256: catalog.engineEntriesSha256,
    engineEntryCount: catalog.engineEntryCount,
  };
}

function matchingRecord(catalog, corpusSha256) {
  return {
    ...intakeRecord(catalog),
    derivationRule: ENGINE_CATALOG_DERIVATION_RULE,
    checkedAgainstCorpusSha256: corpusSha256,
  };
}

// ---- Derivation and identity ---------------------------------------------

test('R1d shared derivation is byte-identical to the previous writer, and inspect-corpus still writes it', async (t) => {
  const corpora = [
    CORPUS,
    [...CORPUS].reverse(),
    [],
    [issue(1, 'No prefix here'), issue(2, '  [Spaced API]  title  '), { number: 3, title: null }, issue(4, '[Bad] x'), issue(5, '[Bad] y')],
    [issue(1, '[A] x'), issue(2, '[B] x'), issue(3, '[B] x'), issue(4, '[A] x'), issue(5, '[C] x')],
  ];
  for (const corpus of corpora) {
    assert.equal(deriveCatalogText(corpus), referenceCatalogText(corpus));
    assert.equal(deriveCatalogEntries(corpus).length, deriveCatalogText(corpus).split('\n').filter(Boolean).length);
  }

  const state = await makeCase(t, 'writer');
  await rm(state.catalogPath);
  const result = run('inspect-corpus.mjs', [], { cwd: state.dir });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(state.catalogPath, 'utf8'), referenceCatalogText(CORPUS));
  // Eight distinct raw prefixes, including the case variant of Google Maps.
  assert.match(result.stdout, /Distinct prefixes written to data\/prefixes\.txt: 8/);
});

test('R1d engineEntriesSha256 follows the exact approved digest formula', async (t) => {
  const engines = ['google shopping', 'google search', 'yahoo search', 'ebay search', 'ebay'].map((normalized) => ({
    normalized,
    tokens: normalized.split(' '),
  }));
  assert.equal(
    engineVocabularySha256(engines),
    '85ee8ca40684c0444873be8a8f7b15fae091f2f406a9b3850c9ba1a976169356'
  );
  assert.equal(
    engineVocabularySha256(engines),
    sha256(Buffer.from(`SupportLoop:engine_vocabulary:v1\0${JSON.stringify(engines.map((e) => e.normalized))}`, 'utf8'))
  );

  const catalogText = deriveCatalogText(CORPUS);
  const catalog = await catalogFor(t, 'identity', catalogText);
  assert.equal(catalog.fileSha256, sha256(Buffer.from(catalogText, 'utf8')));
  assert.deepEqual(catalog.engines, await loadKnownEngines(await writeCatalog(t, 'identity-2', catalogText)));
  assert.equal(catalog.engineEntryCount, catalog.engines.length);
  assert.equal(catalog.engineEntriesSha256, engineVocabularySha256(catalog.engines));
  assert.deepEqual(catalog.engines.map((e) => e.normalized), ['yahoo search', 'google maps', 'google lens', 'bing', 'ebay']);
});

test('R1d catalog bytes are decoded as strict UTF-8 and a byte-order mark keeps the old behaviour', async (t) => {
  const valid = Buffer.from(deriveCatalogText(CORPUS), 'utf8');
  const invalid = Buffer.concat([valid, Buffer.from([0x31, 0x09, 0xff, 0xfe, 0x0a])]);
  await assert.rejects(
    loadEngineCatalog(await writeCatalog(t, 'invalid-utf8', invalid)),
    /engine catalog unavailable: data\/prefixes\.txt is not valid UTF-8/
  );
  const truncatedMultibyte = Buffer.concat([valid, Buffer.from('1\tCafé API\n', 'utf8').subarray(0, 6)]);
  await assert.rejects(loadEngineCatalog(await writeCatalog(t, 'cut-utf8', truncatedMultibyte)), /is not valid UTF-8/);

  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]);
  const bomCatalog = await loadEngineCatalog(await writeCatalog(t, 'bom', withBom));
  const plainCatalog = await loadEngineCatalog(await writeCatalog(t, 'plain', valid));
  assert.deepEqual(bomCatalog.engines, plainCatalog.engines);
  assert.equal(bomCatalog.engineEntriesSha256, plainCatalog.engineEntriesSha256);
  assert.notEqual(bomCatalog.fileSha256, plainCatalog.fileSha256);
});

// ---- Functional equivalence -------------------------------------------------

test('R1d different raw catalogs and corpus generations can carry the same effective vocabulary', async (t) => {
  const derived = await catalogFor(t, 'derived', deriveCatalogText(CORPUS));

  // Same order, different counts and trailing formatting.
  const recounted = await catalogFor(
    t,
    'recounted',
    deriveCatalogText(CORPUS).replace(/^\d+\t/gm, '99\t').replace(/\n$/, '')
  );
  // A later corpus generation with one more issue under an existing prefix.
  const nextGeneration = [...CORPUS, issue(11, '[Google Maps API] Another report')];
  const regenerated = await catalogFor(t, 'regenerated', deriveCatalogText(nextGeneration));

  for (const catalog of [recounted, regenerated]) {
    assert.notEqual(catalog.fileSha256, derived.fileSha256, 'the raw catalog bytes differ');
    assert.equal(catalog.engineEntriesSha256, derived.engineEntriesSha256, 'the effective vocabulary is the same');
    assert.doesNotThrow(() => assertCatalogMatchesCorpus(catalog, CORPUS));
  }
  // Equivalence is about the vocabulary, so the regenerated catalog also
  // passes against the older corpus generation. It proves nothing about which
  // corpus produced the file.
  assert.doesNotThrow(() => assertCatalogMatchesCorpus(regenerated, CORPUS));
  assert.doesNotThrow(() => assertCatalogMatchesCorpus(derived, nextGeneration));
});

test('R1d a changed effective vocabulary or order fails the corpus check', async (t) => {
  const base = deriveCatalogText(CORPUS);
  const lines = base.trimEnd().split('\n');
  const cases = [
    ['engine added', `${base}1\tGoogle Shopping API\n`],
    ['engine removed', `${lines.filter((line) => !line.endsWith('Bing API')).join('\n')}\n`],
    ['engine renamed', base.replace('Bing API', 'Bing Search API')],
    // google maps and google lens tie on token count and length, so their
    // file order decides detection order.
    ['tie reordered', `${[lines[1], lines[0], ...lines.slice(2)].join('\n')}\n`],
    ['truncated catalog', `${lines.slice(0, 2).join('\n')}\n`],
    ['catalog from another corpus', deriveCatalogText([issue(1, '[Google Shopping API] x'), issue(2, '[Bing API] y')])],
  ];
  for (const [name, content] of cases) {
    const catalog = await catalogFor(t, name.replace(/\W+/g, '-'), content);
    assert.throws(() => assertCatalogMatchesCorpus(catalog, CORPUS), MISMATCH, name);
  }
  // A corpus with no usable prefixes cannot vouch for any catalog.
  const derived = await catalogFor(t, 'unprefixed-corpus', base);
  assert.throws(() => assertCatalogMatchesCorpus(derived, [issue(1, 'No prefix'), issue(2, '[New API] x')]), MISMATCH);
});

test('R1d a mismatched vocabulary is refused before ranking, persistence, or network activity', async (t) => {
  const stale = deriveCatalogText([...CORPUS, issue(20, '[Google Shopping API] Extra engine')]);
  const query = 'duplicate results across pages on Bing';

  const matchCase = await makeCase(t, 'cli-match', { catalog: stale });
  const matched = run('match.mjs', [query], { cwd: matchCase.dir });
  assert.equal(matched.code, 1);
  assert.match(matched.stderr, MISMATCH);
  assert.equal(matched.stdout, '');

  const rerunCorpus = [issue(30, '[Bing API] Duplicate results', 'Duplicate results across pages. Playground: https://serpapi.com/playground?engine=bing&q=r1d+synthetic+check'), ...CORPUS.filter((entry) => entry.number !== 8)];
  async function rerunAttempt(name, catalog) {
    const state = await makeCase(t, name, { corpus: rerunCorpus, catalog });
    const marker = path.join(state.dir, 'fetch-calls.log');
    const preload = path.join(state.dir, 'no-network.mjs');
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';\nglobalThis.fetch = async () => { appendFileSync(${JSON.stringify(marker)}, 'fetch\\n'); throw new Error('network disabled in test'); };\n`,
      'utf8'
    );
    const result = run('rerun.mjs', [query], {
      cwd: state.dir,
      env: childEnv({ SERPAPI_KEY: 'SYNTHETIC-r1d-not-a-real-key' }),
      nodeArgs: ['--import', pathToFileURL(preload).href],
    });
    const calls = await readFile(marker, 'utf8').then((text) => text.split('\n').filter(Boolean).length, () => 0);
    return { result, calls, entries: await readdir(state.dataDir) };
  }
  const control = await rerunAttempt('rerun-control', undefined);
  assert.equal(control.calls, 1, 'with a matching vocabulary the recorder sees the attempt');
  const refused = await rerunAttempt('rerun-stale', deriveCatalogText([...rerunCorpus, issue(40, '[Google Shopping API] Extra')]));
  assert.equal(refused.result.code, 1);
  assert.match(refused.result.stderr, MISMATCH);
  assert.equal(refused.calls, 0);
  assert.ok(!refused.entries.includes('budget.json') && !refused.entries.includes('cache'));

  const verdictCase = await makeCase(t, 'verdict-stale', { catalog: stale });
  const investigationPath = path.join(verdictCase.dir, 'investigation.json');
  await writeFile(investigationPath, `${JSON.stringify(freshInvestigation(), null, 2)}\n`);
  const before = await readFile(investigationPath);
  const verdict = run('verdict.mjs', ['--investigation', investigationPath], { cwd: verdictCase.dir });
  assert.equal(verdict.code, 1);
  assert.match(verdict.stderr, MISMATCH);
  assert.deepEqual(await readFile(investigationPath), before);
});

// ---- Persisted provenance -----------------------------------------------------

test('R1d Verdict records exact engine catalog provenance beside the unchanged corpus record', async (t) => {
  const state = await makeCase(t, 'verdict-record');
  const catalog = await loadEngineCatalog(state.catalogPath);
  const investigationPath = path.join(state.dir, 'investigation.json');
  await writeFile(investigationPath, `${JSON.stringify(freshInvestigation(), null, 2)}\n`);

  const result = run('verdict.mjs', ['--investigation', investigationPath], { cwd: state.dir });
  assert.equal(result.code, 0, result.stderr);
  const artifact = JSON.parse(await readFile(investigationPath, 'utf8'));
  const matching = artifact.timeline[1];
  assert.equal(matching.id, 'issue_matching');
  assert.deepEqual(Object.keys(matching.provenance), ['component', 'corpus', 'engineCatalog']);
  assert.deepEqual(Object.keys(matching.provenance.corpus), ['path', 'sha256', 'bytes', 'modifiedAt', 'issueCount']);
  assert.equal(matching.provenance.corpus.sha256, state.corpusSha256);
  assert.deepEqual(matching.provenance.engineCatalog, {
    contract: 'engine_catalog_provenance_v1',
    fileSha256: sha256(await readFile(state.catalogPath)),
    engineEntriesSha256: catalog.engineEntriesSha256,
    engineEntryCount: 5,
    derivationRule: 'title_prefix_catalog_v1',
    checkedAgainstCorpusSha256: state.corpusSha256,
  });
  assert.match(result.stdout, /Engine vocabulary: 5 engines, [0-9a-f]{12}, checked against corpus [0-9a-f]{12}/);
  assertLegalVerdictTimelinePhase(artifact);
});

test('R1d Guided Intake records the catalog snapshot it used even if the file changes before finalization', async (t) => {
  const state = await makeCase(t, 'intake-snapshot');
  const used = await loadEngineCatalog(state.catalogPath);
  const child = spawn(process.execPath, [path.join(SCRIPTS, 'intake.mjs'), 'results look wrong when paging'], {
    cwd: state.dir,
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  // Intake reads one answer per prompt, so each answer is sent only after its
  // prompt appears.
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    for (const waiter of waiters) if (stdout.includes(waiter.text)) waiter.resolve();
  });
  const promptFor = (text) =>
    new Promise((resolve) => {
      if (stdout.includes(text)) resolve();
      else waiters.push({ text, resolve });
    });
  const exited = new Promise((resolve) => child.on('close', resolve));
  await promptFor('Which SerpApi engine are you using?');
  // Replace the catalog mid-session with a different vocabulary.
  await writeFile(state.catalogPath, deriveCatalogText([issue(1, '[Google Shopping API] x')]), 'utf8');
  child.stdin.write('skip\n');
  await promptFor('Could you share the SerpApi playground link');
  child.stdin.write('skip\n');
  child.stdin.end();
  assert.equal(await exited, 0, stderr);

  const investigations = path.join(state.dataDir, 'investigations');
  const [file] = (await readdir(investigations)).filter((name) => name.endsWith('.json'));
  const artifact = JSON.parse(await readFile(path.join(investigations, file), 'utf8'));
  assert.deepEqual(artifact.timeline[0].provenance.engineCatalog, intakeRecord(used));
  assert.deepEqual(artifact.timeline[0].provenance.askOrder, ['engine', 'request']);
  assertLegalVerdictTimelinePhase(artifact);
});

test('R1d Verdict compares Guided Intake vocabulary and refuses a mismatched or malformed record', async (t) => {
  const state = await makeCase(t, 'verdict-intake');
  const catalog = await loadEngineCatalog(state.catalogPath);
  const otherVocabulary = await catalogFor(t, 'other-vocabulary', deriveCatalogText([issue(1, '[Google Shopping API] x')]));
  const sameVocabularyOtherFile = await catalogFor(t, 'same-vocabulary', deriveCatalogText(CORPUS).replace(/^\d+\t/gm, '7\t'));

  async function attempt(name, provenance) {
    const investigationPath = path.join(state.dir, `${name}.json`);
    await writeFile(investigationPath, `${JSON.stringify(freshInvestigation(provenance), null, 2)}\n`);
    const before = await readFile(investigationPath);
    const result = run('verdict.mjs', ['--investigation', investigationPath], { cwd: state.dir });
    return { result, before, after: await readFile(investigationPath), investigationPath };
  }

  const mismatch = await attempt('vocabulary-mismatch', intakeRecord(otherVocabulary));
  assert.equal(mismatch.result.code, 1);
  assert.match(mismatch.result.stderr, /Guided Intake used a different engine vocabulary/);
  assert.deepEqual(mismatch.after, mismatch.before);

  const countOnly = await attempt('count-mismatch', { ...intakeRecord(catalog), engineEntryCount: catalog.engineEntryCount + 1 });
  assert.equal(countOnly.result.code, 1);
  assert.match(countOnly.result.stderr, /Guided Intake used a different engine vocabulary/);

  const { engineEntryCount, ...partial } = intakeRecord(catalog);
  assert.equal(engineEntryCount, 5);
  for (const [name, record] of [
    ['partial', partial],
    ['null', null],
    ['extra-key', { ...intakeRecord(catalog), derivationRule: ENGINE_CATALOG_DERIVATION_RULE }],
    ['wrong-contract', { ...intakeRecord(catalog), contract: 'engine_catalog_provenance_v2' }],
  ]) {
    const malformed = await attempt(`malformed-${name}`, record);
    assert.equal(malformed.result.code, 1, name);
    assert.match(malformed.result.stderr, /guided_intake\.provenance\.engineCatalog/, name);
    assert.deepEqual(malformed.after, malformed.before, name);
  }

  // A different raw file with the same vocabulary is accepted.
  const sameVocabulary = await attempt('same-vocabulary', intakeRecord(sameVocabularyOtherFile));
  assert.equal(sameVocabulary.result.code, 0, sameVocabulary.result.stderr);
  const recorded = JSON.parse(sameVocabulary.after.toString('utf8'));
  assert.notEqual(recorded.timeline[0].provenance.engineCatalog.fileSha256, recorded.timeline[1].provenance.engineCatalog.fileSha256);

  // A legacy Guided Intake step without a record proceeds on Verdict's own check.
  const legacy = await attempt('legacy-intake', undefined);
  assert.equal(legacy.result.code, 0, legacy.result.stderr);
  const legacyArtifact = JSON.parse(legacy.after.toString('utf8'));
  assert.equal(Object.hasOwn(legacyArtifact.timeline[0].provenance ?? {}, 'engineCatalog'), false);
  assert.equal(legacyArtifact.timeline[1].provenance.engineCatalog.checkedAgainstCorpusSha256, state.corpusSha256);
});

// ---- Optional validation in the shared phase validator -------------------------

function withProvenance(artifact, { intake, matching } = {}) {
  const copy = clone(artifact);
  if (intake !== undefined) copy.timeline[0].provenance = { ...(copy.timeline[0].provenance ?? {}), engineCatalog: intake };
  if (matching !== undefined) copy.timeline[1].provenance = { ...copy.timeline[1].provenance, engineCatalog: matching };
  return copy;
}

function finalizedV3Root() {
  const root = appendDownstreamGuidance(appendCompletedRelevance(makeMatchedCheckpoint({ sameCache: true })));
  const expectation = buildDownstreamGuidanceExpectation(root, { operationalRootCauseExplorer: true });
  const nba = root.timeline.find((step) => step.id === 'next_best_action');
  const comm = root.timeline.find((step) => step.id === 'customer_communication_strategy');
  Object.assign(nba, expectation.nextBestAction, { sequence: nba.sequence, completedAt: nba.completedAt });
  Object.assign(comm, expectation.customerCommunication, { sequence: comm.sequence, completedAt: comm.completedAt });
  return root;
}

test('R1d the phase validator accepts legacy artifacts and valid records in every combination', async (t) => {
  const catalog = await catalogFor(t, 'phase-valid', deriveCatalogText(CORPUS));
  const recounted = await catalogFor(t, 'phase-recounted', deriveCatalogText(CORPUS).replace(/^\d+\t/gm, '3\t'));
  const intake = intakeRecord(catalog);
  const matching = matchingRecord(recounted, TEST_CORPUS_SHA256);

  const legacyArtifacts = [
    makeArtifact([guidedIntakeStep()]),
    makeMatchedCheckpoint(),
    makeNoMatchArtifact(),
    makeNoMatchArtifact({ timelineContractVersion: 1 }),
    makeNoMatchArtifact({ timelineContractVersion: 2 }),
    finalizedV3Root(),
  ];
  for (const artifact of legacyArtifacts) {
    const phase = assertLegalVerdictTimelinePhase(artifact).phase;
    assert.equal(assertLegalVerdictTimelinePhase(withProvenance(artifact, { intake })).phase, phase);
    if (artifact.timeline.length > 1) {
      assert.equal(assertLegalVerdictTimelinePhase(withProvenance(artifact, { matching })).phase, phase);
      // fileSha256 differs between the two records; the vocabulary does not.
      assert.equal(assertLegalVerdictTimelinePhase(withProvenance(artifact, { intake, matching })).phase, phase);
    }
  }
});

test('R1d the phase validator rejects malformed records and cross-record mismatches', async (t) => {
  const catalog = await catalogFor(t, 'phase-invalid', deriveCatalogText(CORPUS));
  const other = await catalogFor(t, 'phase-other', deriveCatalogText([issue(1, '[Google Shopping API] x')]));
  const intake = intakeRecord(catalog);
  const matching = matchingRecord(catalog, TEST_CORPUS_SHA256);
  const base = makeMatchedCheckpoint();
  const { derivationRule, ...missingRule } = matching;
  assert.equal(derivationRule, ENGINE_CATALOG_DERIVATION_RULE);

  const cases = [
    ['intake null', { intake: null }, /guided_intake\.provenance\.engineCatalog must be a plain object/],
    ['intake missing key', { intake: { ...intake, fileSha256: undefined } }, /approved engine_catalog_provenance_v1 fields/],
    ['intake matching-only key', { intake: { ...intake, checkedAgainstCorpusSha256: TEST_CORPUS_SHA256 } }, /approved engine_catalog_provenance_v1 fields/],
    ['intake uppercase hash', { intake: { ...intake, fileSha256: intake.fileSha256.toUpperCase() } }, /fileSha256 must be a lowercase SHA-256/],
    ['intake zero count', { intake: { ...intake, engineEntryCount: 0 } }, /engineEntryCount must be a positive integer/],
    ['matching array', { matching: [] }, /issue_matching\.provenance\.engineCatalog must be a plain object/],
    ['matching missing rule', { matching: missingRule }, /approved engine_catalog_provenance_v1 fields/],
    ['matching wrong rule', { matching: { ...matching, derivationRule: 'other_rule' } }, /derivationRule is not title_prefix_catalog_v1/],
    ['matching wrong contract', { matching: { ...matching, contract: 'x' } }, /contract is not engine_catalog_provenance_v1/],
    ['matching bad entries hash', { matching: { ...matching, engineEntriesSha256: 'abc' } }, /engineEntriesSha256 must be a lowercase SHA-256/],
    ['checked against another corpus', { matching: { ...matching, checkedAgainstCorpusSha256: 'b'.repeat(64) } }, /must equal issue_matching\.provenance\.corpus\.sha256/],
    ['different vocabularies', { intake: intakeRecord(other), matching }, /name different engine vocabularies/],
    ['different counts', { intake: { ...intake, engineEntryCount: intake.engineEntryCount + 1 }, matching }, /name different engine vocabularies/],
  ];
  for (const [name, records, message] of cases) {
    const artifact = withProvenance(base, records);
    if (records.intake && Object.hasOwn(records.intake, 'fileSha256') && records.intake.fileSha256 === undefined) {
      delete artifact.timeline[0].provenance.engineCatalog.fileSha256;
    }
    assert.throws(() => assertLegalVerdictTimelinePhase(artifact), message, name);
  }
});

test('R1d finalized roots, continuations, and admissions keep replaying, and malformed records fail closed', async (t) => {
  const dir = await tempDir(t, 'replay');
  const catalog = await catalogFor(t, 'replay-catalog', deriveCatalogText(CORPUS));
  const root = finalizedV3Root();
  const withRecords = withProvenance(root, {
    intake: intakeRecord(catalog),
    matching: matchingRecord(catalog, root.timeline[1].provenance.corpus.sha256),
  });

  for (const [name, artifact] of [['legacy', root], ['recorded', withRecords]]) {
    const investigationPath = path.join(dir, `${name}.json`);
    await writeFile(investigationPath, `${JSON.stringify(artifact, null, 2)}\n`);
    await loadFinalizedV3Investigation(investigationPath);
    const replay = run('root-cause-explorer-cli.mjs', ['--investigation', investigationPath, '--replay'], { cwd: dir });
    assert.equal(replay.code, 0, `${name}: ${replay.stderr}`);
  }

  const malformed = withProvenance(root, { matching: { ...matchingRecord(catalog, 'c'.repeat(64)) } });
  const malformedPath = path.join(dir, 'malformed.json');
  await writeFile(malformedPath, `${JSON.stringify(malformed, null, 2)}\n`);
  await assert.rejects(loadFinalizedV3Investigation(malformedPath), /must equal issue_matching\.provenance\.corpus\.sha256/);
  const replay = run('root-cause-explorer-cli.mjs', ['--investigation', malformedPath, '--replay'], { cwd: dir });
  assert.equal(replay.code, 1);
  await assert.rejects(
    createRequestAdmission({
      investigationPath: malformedPath,
      exactUrl: 'https://serpapi.com/search.json?engine=google',
      sourceProvenance: { decisionSource: 'cse_confirmed', rationale: 'exact', decidedAt: '2026-09-13T18:45:00.000Z', representationBasis: 'verbatim_exact' },
      roleBindings: [],
    }),
    /must equal issue_matching\.provenance\.corpus\.sha256/
  );
  assert.deepEqual(await readdir(dir), ['legacy.json', 'malformed.json', 'recorded.json']);
});

test('R1d relevance submission still resolves the existing corpus SHA-256 reference', async (t) => {
  const catalog = await catalogFor(t, 'relevance', deriveCatalogText(CORPUS));
  const checkpoint = withProvenance(makeMatchedCheckpoint(), {
    intake: intakeRecord(catalog),
    matching: matchingRecord(catalog, TEST_CORPUS_SHA256),
  });
  const submission = makeSubmission(checkpoint);
  const references = JSON.stringify(submission).match(/"corpusSha256":"[0-9a-f]{64}"/g) ?? [];
  assert.ok(references.length > 0, 'the fixture submission carries a matched_issue reference');
  assert.doesNotThrow(() => assertValidPlaygroundEvidenceRelevanceSubmission(checkpoint, submission));
  assert.equal(checkpoint.timeline[1].provenance.corpus.sha256, TEST_CORPUS_SHA256);

  const wrong = clone(submission);
  const text = JSON.stringify(wrong).replace(/"corpusSha256":"[0-9a-f]{64}"/, `"corpusSha256":"${catalog.engineEntriesSha256}"`);
  assert.throws(
    () => assertValidPlaygroundEvidenceRelevanceSubmission(checkpoint, JSON.parse(text)),
    /does not match the investigation corpus/
  );
});

test('R1d an explicitly undefined intake catalog is not legacy absence', () => {
  const artifact = makeArtifact([guidedIntakeStep()]);
  artifact.timeline[0].provenance = { engineCatalog: undefined };
  assert.throws(() => assertLegalVerdictTimelinePhase(artifact), /engineCatalog must be a plain object/);
});

test('R1d only plain catalog records are valid, including on the matching side', async (t) => {
  const catalog = await catalogFor(t, 'class', deriveCatalogText(CORPUS));
  for (const index of [0, 1]) {
    const artifact = makeMatchedCheckpoint();
    const record = index ? matchingRecord(catalog, TEST_CORPUS_SHA256) : intakeRecord(catalog);
    const step = artifact.timeline[index];
    step.provenance = { ...step.provenance, engineCatalog: Object.assign(new Date(), record) };
    assert.throws(() => assertLegalVerdictTimelinePhase(artifact), /must be a plain object/);
    step.provenance.engineCatalog = Object.assign(Object.create(null), record);
    assert.doesNotThrow(() => assertLegalVerdictTimelinePhase(artifact));
  }
});

test('R1d impossible vocabulary sizes cannot survive JSON replay', async (t) => {
  const catalog = await catalogFor(t, 'oversize', deriveCatalogText(CORPUS));
  for (const count of [2 ** 32, Number.MAX_SAFE_INTEGER + 1, 1e100]) {
    for (const side of ['intake', 'matching']) {
      const record = side === 'intake' ? intakeRecord(catalog) : matchingRecord(catalog, TEST_CORPUS_SHA256);
      record.engineEntryCount = count;
      const artifact = withProvenance(makeMatchedCheckpoint(), { [side]: record });
      assert.throws(() => assertLegalVerdictTimelinePhase(artifact), /engineEntryCount/);
    }
  }
});
