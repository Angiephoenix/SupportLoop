// This is a scripted training case. All inputs, including the sample review,
// are synthetic. No operator judgment is generated for a real investigation.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { cacheKey, parsePlaygroundUrl } from './rerun.mjs';
import { assemblePlaygroundObservations } from './playground-evidence-relevance.mjs';
import { assertLegalVerdictTimelinePhase, VERDICT_PHASE_FINALIZED, VERDICT_PHASE_AWAITING_RELEVANCE } from './verdict-timeline.mjs';

const args = process.argv.slice(2);
if (args.length > 1 || args.some(arg => !['--sample', '--review'].includes(arg))) {
  throw new Error('Usage: node scripts/demo.mjs [--sample | --review]');
}
const dir = mkdtempSync(path.join(tmpdir(), 'supportloop-demo-'));
const save = (file, obj) => writeFileSync(path.join(dir, file), JSON.stringify(obj, null, 2));
const load = file => readFileSync(path.join(dir, file), 'utf8');
function run(name, ...args) {
  const file = fileURLToPath(new URL(name + '.mjs', import.meta.url));
  // Never inherit API credentials, live data, caches or Node preload settings.
  const guard = 'data:text/javascript,' +
    encodeURIComponent('globalThis.fetch = () => { throw Error("Offline demo"); };');
  const p = spawnSync(process.execPath, ['--import', guard, file, ...args], {
    cwd: dir, env: { PATH: process.env.PATH }, encoding: 'utf8',
    timeout: 15000, input: '', maxBuffer: 2 ** 21,
  });
  if (p.error) throw p.error;
  assert.equal(p.status, 0, name + ' failed. ' + p.stderr);
  return p.stdout;
}

const complaint = 'Google Shopping pagination returns duplicate products across pages';
const link = 'https://serpapi.com/playground?engine=google_shopping&q=demo+shoes&start=0';
const issue = (number, title, body) => ({
  number, title, body, html_url: 'https://example.invalid/issues/' + number,
  state: 'open', created_at: '2026-07-01T00:00:00Z', updated_at: '2026-07-02T00:00:00Z',
  comments: 1, user_login: 'demo', labels: ['status: prioritized', 'type: bug'], reactions: null,
});
async function demonstrate() {
  mkdirSync(path.join(dir, 'data'));
  mkdirSync(path.join(dir, 'fixtures'));
  save('data/issues.json', [
    issue(101, '[Google Shopping API] Pagination returns duplicate products across pages', 'Repetition on page two. ' + link),
    issue(102, '[Google Maps API] Missing place reviews', 'Reviews missing from maps'),
    issue(103, '[Google Shopping API] Currency missing', 'Missing price field on product cards'),
  ]);
  const { engine, params } = parsePlaygroundUrl(link);
  save('fixtures/' + cacheKey(params) + '.json', {
    sourceIssue: 101, sourceLink: link, engine, params, retrievedAt: '2026-07-02T12:00:00Z',
    result: { search_metadata: { status: 'Success' }, shopping_results: [
      { product_id: 'A', title: 'Trail shoe' }, { product_id: 'B', title: 'Court shoe' },
    ] },
  });
  console.log('SUPPORTLOOP  /  Offline training case  /  3 synthetic issues');
  console.log('1. Customer report  |  ' + complaint);
  run('inspect-corpus');
  run('intake', complaint + ' ' + link);
  const files = readdirSync(path.join(dir, 'data/investigations'));
  assert.equal(files.length, 1);
  const file = path.join('data/investigations', files[0]);
  const source = ['--investigation', file];
  const log = run('verdict', ...source);
  const a = JSON.parse(load(file));
  const phase = assertLegalVerdictTimelinePhase(a);
  assert.equal(phase.phase, VERDICT_PHASE_AWAITING_RELEVANCE);
  assert.equal(phase.matchedIssue.number, 101);
  const observations = assemblePlaygroundObservations(a.timeline);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].roles.length, 2);
  assert.equal(a.timeline[4].result.servedFrom, 'committed fixture');
  assert.match(log, /Saved demonstration only/);
  assert.match(log, /no second independent observation/);
  assert.doesNotMatch(log, /LIVE RE-RUN|It ran once/);
  const result = i => a.timeline[i].result;
  console.log('2. Candidate        |  #' + phase.matchedIssue.number + ' / ' + result(2).verdict + ' / match tier ' + result(3).tier);
  console.log('3. Compare          |  The report and customer links resolve to one saved response.');
  console.log('   Page one         |  ' + result(4).result.result.shopping_results.map(item => item.title).join(', '));
  console.log('   Page two         |  Missing. No independent reproduction.');
  console.log('4. Human review     |  ' + phase.phase);
  if (args.includes('--review')) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let input;
    try {
      input = await rl.question('Defer both judgments because page two is missing? Type defer to continue, or Enter to stop. ');
    } finally { rl.close(); }
    if (input.trim().toLowerCase() !== 'defer') {
      console.log('Stopped before judgment. No decision recorded.');
      return;
    }
  } else {
    console.log('   Sample decision  |  Defer both judgments. One page cannot prove overlap.');
  }
  const assessments = observations.map(({ observationRef, roles }) => ({
    observationRef, roles, judgments: roles.map(({ scope }) => ({
      scopes: [scope], state: 'deferred', classification: null, behaviourUnderReview: null,
      observedBehaviour: null, evidenceBasis: [], decisionSource: 'cse_confirmed',
      rationale: 'Training case. A single page cannot establish overlap across pages.',
      decidedAt: new Date().toISOString(),
    })),
  }));
  save('decision.json', { schemaVersion: 1, kind: 'playground_evidence_relevance_judgment',
    investigationId: a.investigation.id, result: { assessments } });
  const submit = [...source, '--submission', 'decision.json'];
  const checkpoint = load(file);
  run('playground-evidence-relevance-submission', ...submit);
  assert.equal(load(file), checkpoint);
  run('playground-evidence-relevance-persistence', ...submit);
  run('verdict', ...source, '--resume');
  const bytes = load(file);
  const final = JSON.parse(bytes);
  assert.equal(assertLegalVerdictTimelinePhase(final).phase, VERDICT_PHASE_FINALIZED);
  assert.equal(final.timeline.length, 12);
  assert.equal(final.timeline[9].result.summary.diagnosticBranchCount, 0);
  const action = final.timeline[10].result.actions.find(line => line.startsWith('Confirm '));
  assert.ok(action);
  assert.match(final.timeline[11].result.guidance, /avoid.*timeline/);
  console.log('5. Support action   |  ' + action);
  console.log('6. Guidance         |  ' + final.timeline[11].result.guidance);
  console.log('   Presenter note   |  Ask for both sanitized page requests, timestamps and overlapping product IDs.');
  // Remove the inputs before replay to prove that the saved case stands alone.
  for (const file of ['data/issues.json', 'data/prefixes.txt', 'decision.json']) rmSync(path.join(dir, file));
  rmSync(path.join(dir, 'fixtures'), {recursive: true});
  const replay = run('root-cause-explorer-cli', ...source, '--replay');
  assert.match(replay, /Operational downstream consumption validation passed/);
  assert.equal(load(file), bytes);
  console.log('7. Verified         |  ' + final.timeline.length + ' steps. Read-only replay passed. No network calls.');
}
try { await demonstrate(); } finally { rmSync(dir, {recursive: true, force: true}); }
