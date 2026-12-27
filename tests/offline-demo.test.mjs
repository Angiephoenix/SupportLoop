import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function demo(mode, input) {
  const root = mkdtempSync(join(tmpdir(), 'supportloop-demo-test-'));
  try {
    const script = fileURLToPath(new URL('../scripts/demo.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [script, mode], {
      cwd: root, env: { PATH: process.env.PATH, TMPDIR: root, TEMP: root, TMP: root,
        SERPAPI_KEY: 'demo-test-sentinel' },
      encoding: 'utf8', timeout: 45000, input,
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0, child.stderr);
    assert.doesNotMatch(child.stdout + child.stderr, /demo-test-sentinel/);
    assert.deepEqual(readdirSync(root), []);
    return child.stdout;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('offline sample shows one observation and verifies finalized replay without original inputs', () => {
  const text = demo('--sample', '');
  assert.match(text, /#101 .*Possible/);
  assert.match(text, /one saved response/);
  assert.match(text, /Sample decision/);
  assert.match(text, /12 steps. Read-only replay passed/);
});
test('offline review can explicitly defer the missing page', () => {
  const text = demo('--review', 'defer\n');
  assert.doesNotMatch(text, /Sample decision/);
  assert.match(text, /Read-only replay passed/);
});
test('offline review has no default judgment on Enter', () => {
  const text = demo('--review', '\n');
  assert.match(text, /No decision recorded/);
  assert.doesNotMatch(text, /Support action|Sample decision|replay passed/);
});
