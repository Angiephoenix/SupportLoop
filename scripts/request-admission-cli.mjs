#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';

import {
  createRequestAdmission,
  loadRequestAdmission,
  REQUEST_ADMISSION_SOURCE_CSE_EXACT_URL,
  replayRequestAdmission,
  requestRefForAdmission,
  resolveRequestAdmission,
} from './request-admission.mjs';
import { loadFinalizedV3Investigation } from './continuation.mjs';

// The exact URL can carry a SerpApi key, so it never arrives through argv, the
// environment, or the spec file. It comes from a hidden terminal prompt or from
// stdin with --exact-url-stdin, is passed straight to the Slice 15 sanitization
// boundary, and is never printed. Error text never echoes arguments or input.
const EXACT_URL_MAX_BYTES = 16384;

const VALUE_OPTIONS = new Set(['investigation', 'spec', 'admission']);
const FLAG_OPTIONS = new Set(['exact-url-stdin']);
const BRACKETED_PASTE_MARKERS = ['\u001b[200~', '\u001b[201~'];

const sensitiveInputs = new Set();

// File-path options must look like file paths. A value that is URL-shaped or
// names a SerpApi credential carrier is refused before any file access, so a
// URL pasted into the wrong option never reaches a filesystem error message.
function assertFilePathValue(key, value) {
  const normalized = value.toLowerCase().replace(/[-_]/g, '');
  if (value.includes('://') || /(?:^|[^a-z0-9])(?:serp)?apikey=/.test(normalized)) {
    throw new Error(
      `--${key} must be a file path, but its value looks like a URL or carries a credential parameter. The exact URL is never accepted as a command-line argument; use the hidden prompt or --exact-url-stdin`
    );
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command };
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    const position = index + 2;
    if (!token.startsWith('--')) {
      throw new Error(`unexpected positional argument at position ${position}`);
    }
    const key = token.slice(2);
    if (key.startsWith('exact-url') && !FLAG_OPTIONS.has(key)) {
      throw new Error(
        'the exact URL is never accepted as a command-line argument; use the hidden prompt or --exact-url-stdin'
      );
    }
    if (!VALUE_OPTIONS.has(key) && !FLAG_OPTIONS.has(key)) {
      throw new Error(`unsupported option at position ${position}`);
    }
    if (Object.hasOwn(args, key)) throw new Error(`--${key} was supplied more than once`);
    if (FLAG_OPTIONS.has(key)) {
      args[key] = true;
      continue;
    }
    const value = rest[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`missing value for --${key}`);
    sensitiveInputs.add(value);
    sensitiveInputs.add(path.resolve(value));
    assertFilePathValue(key, value);
    args[key] = value;
    index += 1;
  }
  return args;
}

function requireArg(args, key) {
  if (!args[key]) throw new Error(`--${key} is required`);
  return args[key];
}

// JSON.parse errors can quote nearby input, so the spec's parse error is
// replaced with a fixed message.
async function readSpec(filePath) {
  let text;
  try {
    text = await readFile(path.resolve(filePath), 'utf8');
  } catch (error) {
    throw new Error(`the --spec file could not be read (${error?.code ?? 'error'})`);
  }
  let spec;
  try {
    spec = JSON.parse(text);
  } catch {
    throw new Error('request-admission spec is not valid JSON');
  }
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('request-admission spec must be a JSON object');
  }
  if (Object.hasOwn(spec, 'exactUrl')) {
    throw new Error(
      'request-admission spec must not contain exactUrl; a spec file is not a safe place for a URL that may carry an API key. Remove it and supply the URL through the hidden prompt or --exact-url-stdin'
    );
  }
  return spec;
}

function decodeExactUrl(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('exact URL input is not valid UTF-8');
  }
  return text;
}

// Exactly one line. One trailing LF or CRLF is removed and nothing else is
// trimmed, so the request reaching Slice 15 is the request that was supplied.
function singleLine(text) {
  let line = text;
  if (line.endsWith('\r\n')) line = line.slice(0, -2);
  else if (line.endsWith('\n')) line = line.slice(0, -1);
  if (line.length === 0) throw new Error('no exact URL was supplied');
  if (/[\r\n]/.test(line)) throw new Error('exact URL input must be exactly one line');
  return line;
}

async function readExactUrlFromStdin(stdin) {
  if (stdin.isTTY) {
    throw new Error(
      '--exact-url-stdin requires piped input; stdin is a terminal, where typed input would be visible. Omit the flag to use the hidden prompt'
    );
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of stdin) {
    total += chunk.length;
    if (total > EXACT_URL_MAX_BYTES) {
      stdin.destroy();
      throw new Error(`exact URL input exceeds ${EXACT_URL_MAX_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return singleLine(decodeExactUrl(Buffer.concat(chunks)));
}

// Raw mode turns off terminal echo, so typed or pasted characters are never
// displayed and nothing is drawn in their place. The previous terminal mode is
// restored on every exit path: Enter, cancel, invalid input, a signal, or
// process exit. Without a terminal that supports raw mode the prompt is refused
// rather than falling back to visible input.
async function readExactUrlFromHiddenPrompt(stdin, stderr) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new Error(
      'a hidden terminal prompt is not available because stdin is not a terminal; pipe the URL with --exact-url-stdin'
    );
  }

  return new Promise((resolve, reject) => {
    const bytes = [];
    let settled = false;
    let rawModeSet = false;

    const restore = () => {
      if (rawModeSet) {
        rawModeSet = false;
        try {
          stdin.setRawMode(false);
        } catch {
          // The terminal is already gone; there is no mode left to restore.
        }
      }
    };
    const onSignal = (signal) => {
      restore();
      stderr.write('\n');
      process.exit(signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143);
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      for (const signal of signals) process.removeListener(signal, onSignal);
      process.removeListener('exit', restore);
      restore();
      stdin.pause();
      stderr.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onEnd = () => finish(new Error('exact URL input was closed before Enter'));
    const onData = (chunk) => {
      let text = chunk.toString('latin1');
      for (const marker of BRACKETED_PASTE_MARKERS) text = text.split(marker).join('');
      for (const char of text) {
        const code = char.charCodeAt(0);
        if (code === 0x0d || code === 0x0a) {
          if (bytes.length === 0) {
            finish(new Error('no exact URL was supplied'));
            return;
          }
          try {
            finish(null, decodeExactUrl(Buffer.from(bytes)));
          } catch (error) {
            finish(error);
          }
          return;
        }
        if (code === 0x7f || code === 0x08) {
          bytes.pop();
          continue;
        }
        if (code === 0x03 || code === 0x04 || code === 0x1a) {
          finish(new Error('exact URL input cancelled'));
          return;
        }
        if (code < 0x20) {
          finish(new Error('exact URL input contained a control character and was cancelled'));
          return;
        }
        bytes.push(code);
        if (bytes.length > EXACT_URL_MAX_BYTES) {
          finish(new Error(`exact URL input exceeds ${EXACT_URL_MAX_BYTES} bytes`));
          return;
        }
      }
    };

    process.on('exit', restore);
    for (const signal of signals) process.on(signal, onSignal);
    try {
      stdin.setRawMode(true);
      rawModeSet = true;
    } catch {
      finish(
        new Error('the terminal could not disable echo; refusing to read the exact URL visibly')
      );
      return;
    }
    stderr.write('Exact SerpApi request URL (input hidden, press Enter when done): ');
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.resume();
  });
}

// Filesystem and other system errors quote the path they failed on, and every
// path here came from the caller, so their messages are replaced with the
// error code. Other messages have any supplied value and any credential
// carrier value removed as a backstop.
function redact(error) {
  if (typeof error?.code === 'string' && typeof error?.syscall === 'string') {
    return `a supplied file path could not be used (${error.code})`;
  }
  let text = String(error?.message ?? 'unknown error');
  for (const value of sensitiveInputs) {
    if (value) text = text.split(value).join('[redacted]');
  }
  return text.replace(/((?:serp)?[-_]?api[-_]?key=)[^&\s'"]*/gi, '$1[redacted]');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const investigationPath = requireArg(args, 'investigation');

  if (args.command === 'create') {
    if (Object.hasOwn(args, 'admission')) throw new Error('--admission is not used by create');
    const spec = await readSpec(requireArg(args, 'spec'));
    const sourceKind = spec.sourceKind ?? REQUEST_ADMISSION_SOURCE_CSE_EXACT_URL;
    let exactUrl;
    if (sourceKind === REQUEST_ADMISSION_SOURCE_CSE_EXACT_URL) {
      exactUrl = args['exact-url-stdin']
        ? await readExactUrlFromStdin(process.stdin)
        : await readExactUrlFromHiddenPrompt(process.stdin, process.stderr);
      sensitiveInputs.add(exactUrl);
    } else if (args['exact-url-stdin']) {
      throw new Error('--exact-url-stdin applies only to cse_supplied_exact_url admissions');
    }
    const created = await createRequestAdmission({
      investigationPath,
      sourceKind,
      exactUrl,
      sourceProvenance: spec.sourceProvenance,
      roleBindings: spec.roleBindings ?? [],
      archiveAssertion: spec.archiveAssertion ?? null,
    });
    console.log(`Request admission created: ${created.artifact.admission.id}`);
    console.log(`Artifact: ${created.filePath}`);
    return;
  }

  if (args['exact-url-stdin'] || Object.hasOwn(args, 'spec')) {
    throw new Error(`--spec and --exact-url-stdin apply only to create`);
  }
  const admissionPath = requireArg(args, 'admission');
  if (args.command === 'resolve') {
    await resolveRequestAdmission({ investigationPath, admissionPath });
    console.log('Request admission resolved: admitted');
    return;
  }
  if (args.command === 'replay') {
    await replayRequestAdmission({ investigationPath, admissionPath });
    console.log('Request admission replay valid: true');
    return;
  }
  if (args.command === 'ref') {
    const rootState = await loadFinalizedV3Investigation(investigationPath);
    const admissionState = await loadRequestAdmission(admissionPath);
    const requestRef = await requestRefForAdmission({ rootState, admissionState });
    console.log(JSON.stringify(requestRef, null, 2));
    return;
  }

  throw new Error(
    'usage: request-admission-cli.mjs <create|resolve|replay|ref> --investigation <file> ...'
  );
}

main().catch((error) => {
  console.error(`Request admission error: ${redact(error)}`);
  process.exitCode = 1;
});
