// scripts/response-body-evidence.mjs
//
// Deterministic Response Body evidence model and safe-ingestion foundation.
//
// This module has no CLI entry point and does not append Timeline steps. It
// does not unlock Guided Intake, extract observable facts, create diagnostic
// branches or checks, or infer a root cause. Existing re-run response bodies
// remain owned by their persisted Timeline step and are referenced by that
// step plus cache key. Externally supplied bodies are bounded and sanitized in
// memory for a future approved persistence path.

import { createHash } from 'node:crypto';
import { isDeepStrictEqual, TextDecoder } from 'node:util';

import {
  SOURCE_CACHE,
  SOURCE_FIXTURE,
  SOURCE_LIVE,
  STATE_RERAN,
} from './rerun.mjs';

export const RESPONSE_BODY_EVIDENCE_SCHEMA_VERSION = 1;
export const RESPONSE_BODY_EVIDENCE_KIND = 'response_body_evidence';

// The limit is measured on received bytes before decoding or parsing. A 2 MiB
// response can create several transient representations while it is decoded,
// validated, sanitized and parsed. This ceiling keeps that work bounded within
// a conservative tens-of-megabytes CLI memory envelope while allowing a
// substantial API response. Oversized bodies are rejected, never truncated.
export const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_RESPONSE_BODY_JSON_DEPTH = 100;

export const RESPONSE_BODY_INGESTION_POLICY_VERSION =
  'response_body_ingestion_v1';
export const RESPONSE_BODY_SANITIZATION_POLICY_VERSION =
  'response_body_sanitization_v1';

export const RESPONSE_BODY_SOURCE_RERUN_TIMELINE = 'rerun_timeline';
export const RESPONSE_BODY_SOURCE_EXTERNAL = 'external_supplied';
export const RESPONSE_BODY_SOURCE_CONTINUATION_RERUN =
  'continuation_rerun';

export const RESPONSE_BODY_EQUIVALENCE_BASIS_VERSION =
  'canonical_sanitized_json_v1';

export const CONTENT_KIND_JSON = 'json';
export const CONTENT_KIND_NON_JSON = 'non_json';
export const CONTENT_KIND_MALFORMED_JSON = 'malformed_json';

export const REQUEST_BINDING_SYSTEM_ESTABLISHED = 'system_established';
export const REQUEST_BINDING_CSE_CONFIRMED = 'cse_confirmed';
export const REQUEST_BINDING_CLAIMED = 'claimed';
export const REQUEST_BINDING_UNBOUND = 'unbound';

export const CAPTURE_TIME_SYSTEM_ESTABLISHED = 'system_established';
export const CAPTURE_TIME_CSE_CONFIRMED = 'cse_confirmed';
export const CAPTURE_TIME_CLAIMED = 'claimed';
export const CAPTURE_TIME_UNKNOWN = 'unknown';

export const SOURCE_COMPLETENESS_COMPLETE = 'complete';
export const SOURCE_COMPLETENESS_TRUNCATED = 'truncated';
export const SOURCE_COMPLETENESS_UNKNOWN = 'unknown';

export const LOCATOR_JSON_POINTER = 'json_pointer';
export const LOCATOR_UTF8_BYTE_RANGE = 'utf8_byte_range';
export const LOCATOR_WHOLE_BODY = 'whole_body';

const EXTERNAL_REF_KEYS = ['source', 'rawSha256', 'receivedAt'];
const RERUN_REF_KEYS = ['source', 'responseOwnerStepId', 'cacheKey'];
const CONTINUATION_RERUN_REF_KEYS = [
  'source',
  'continuationId',
  'responseOwnerStepId',
  'cacheKey',
];
const TOP_LEVEL_KEYS = [
  'schemaVersion',
  'kind',
  'responseEvidenceRef',
  'provenance',
  'representation',
  'security',
];
const PROVENANCE_KEYS = [
  'receivedAt',
  'providedAt',
  'capturedAt',
  'captureTimeBasis',
  'requestBinding',
  'origin',
];
const REQUEST_BINDING_KEYS = ['status', 'requestReference'];
const LEGACY_REQUEST_REFERENCE_KEYS = ['timelineStepId', 'cacheKey'];
const TYPED_RERUN_REQUEST_REFERENCE_KEYS = [
  'artifactKind',
  'artifactId',
  'stepId',
  'cacheKey',
];
const TYPED_ADMITTED_REQUEST_REFERENCE_KEYS = [
  'artifactKind',
  'artifactId',
  'stepId',
  'requestSubjectId',
  'canonicalRequestSha256',
  'finalizedArtifactSha256',
];
const ORIGIN_KEYS = ['component', 'servedFrom'];
const REPRESENTATION_KEYS = [
  'storage',
  'mediaType',
  'contentKind',
  'persistedBody',
  'raw',
  'persisted',
  'parsing',
  'sanitization',
  'truncation',
];
const RAW_METADATA_KEYS = ['available', 'sha256', 'bytes'];
const PERSISTED_METADATA_KEYS = ['sha256', 'bytes'];
const PARSING_KEYS = ['status', 'errorCode', 'errorOffset'];
const SANITIZATION_KEYS = [
  'policyVersion',
  'manifestComplete',
  'bomRemoved',
  'lineEndingsNormalized',
  'controlCharactersReplaced',
  'redactions',
];
const TRUNCATION_KEYS = ['ingestionTruncated', 'sourceCompleteness'];
const SOURCE_COMPLETENESS_KEYS = ['status', 'basis'];
const SECURITY_KEYS = ['classification', 'embeddedContentTreatment'];

const REQUEST_BINDING_STATUSES = new Set([
  REQUEST_BINDING_SYSTEM_ESTABLISHED,
  REQUEST_BINDING_CSE_CONFIRMED,
  REQUEST_BINDING_CLAIMED,
  REQUEST_BINDING_UNBOUND,
]);
const CAPTURE_TIME_BASES = new Set([
  CAPTURE_TIME_SYSTEM_ESTABLISHED,
  CAPTURE_TIME_CSE_CONFIRMED,
  CAPTURE_TIME_CLAIMED,
  CAPTURE_TIME_UNKNOWN,
]);
const SOURCE_COMPLETENESS_STATUSES = new Set([
  SOURCE_COMPLETENESS_COMPLETE,
  SOURCE_COMPLETENESS_TRUNCATED,
  SOURCE_COMPLETENESS_UNKNOWN,
]);
const SOURCE_COMPLETENESS_BASES = new Set([
  CAPTURE_TIME_SYSTEM_ESTABLISHED,
  CAPTURE_TIME_CSE_CONFIRMED,
  CAPTURE_TIME_CLAIMED,
  CAPTURE_TIME_UNKNOWN,
]);
const CONTENT_KINDS = new Set([
  CONTENT_KIND_JSON,
  CONTENT_KIND_NON_JSON,
  CONTENT_KIND_MALFORMED_JSON,
]);
const RERUN_STEP_IDS = new Set([
  'reported_search_rerun',
  'customer_search_rerun',
]);

const REDACTION_MARKER = '[REDACTED]';
const SENSITIVE_KEY_NAMES = new Set([
  'apikey',
  'serpapikey',
  'authorization',
  'proxyauthorization',
  'xapikey',
  'accesstoken',
  'refreshtoken',
  'clientsecret',
  'password',
  'cookie',
  'setcookie',
]);

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a plain object`);
  }
}

function assertAllowedKeys(value, allowedKeys, label) {
  const allowed = new Set(allowedKeys);
  const unexpected = Object.keys(value).filter((key) => !allowed.has(key));
  if (unexpected.length > 0) {
    throw new Error(
      `${label} contains unsupported field(s): ${unexpected.join(', ')}`
    );
  }
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireNullableString(value, label) {
  if (value === null) return null;
  return requireNonEmptyString(value, label);
}

function canonicalTimestamp(value, label) {
  requireNonEmptyString(value, label);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`${label} must be a canonical UTC timestamp`);
  }
  return value;
}

function nullableCanonicalTimestamp(value, label) {
  if (value === null) return null;
  return canonicalTimestamp(value, label);
}

function sha256(bytesOrText) {
  return createHash('sha256').update(bytesOrText).digest('hex');
}

function assertSha256(value, label) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256`);
  }
}

function normalizeSensitiveKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isSensitiveKey(key) {
  return SENSITIVE_KEY_NAMES.has(normalizeSensitiveKey(key));
}

function jsonPointerFor(parts) {
  if (parts.length === 0) return '';
  return `/${parts
    .map((part) => String(part).replaceAll('~', '~0').replaceAll('/', '~1'))
    .join('/')}`;
}

function replaceWithCount(text, regex, replacement) {
  let count = 0;
  const value = text.replace(regex, (...args) => {
    count += 1;
    return typeof replacement === 'function'
      ? replacement(...args)
      : replacement.replace(/\$(\d+)/g, (_, index) => args[Number(index)] ?? '');
  });
  return { value, count };
}

function redactSensitiveUrlParameters(value) {
  let count = 0;
  const text = value.replace(
    /([?&])([^=&#\s"'<>]+)=([^&#\s"'<>]*)/gi,
    (match, delimiter, encodedName) => {
      let decodedName;
      try {
        decodedName = decodeURIComponent(encodedName.replaceAll('+', ' '));
      } catch {
        return match;
      }

      if (!isSensitiveKey(decodedName)) return match;
      count += 1;
      return `${delimiter}${encodedName}=${REDACTION_MARKER}`;
    }
  );
  return { value: text, count };
}

function redactEmbeddedSecrets(value) {
  let text = value;
  const counts = new Map();

  const urlParameters = redactSensitiveUrlParameters(text);
  text = urlParameters.value;
  if (urlParameters.count > 0) {
    counts.set('secret_url_parameter', urlParameters.count);
  }

  const patterns = [
    {
      kind: 'url_userinfo',
      regex: /(\b[a-z][a-z0-9+.-]*:\/\/)[^\/\s@]+@/gi,
      replacement: `$1${REDACTION_MARKER}@`,
    },
    {
      kind: 'authorization_header',
      regex:
        /(\b(?:authorization|proxy-authorization|x-api-key)\s*:\s*)[^\r\n]+/gi,
      replacement: `$1${REDACTION_MARKER}`,
    },
    {
      kind: 'cookie_header',
      regex: /(\b(?:cookie|set-cookie)\s*:\s*)[^\r\n]+/gi,
      replacement: `$1${REDACTION_MARKER}`,
    },
    {
      kind: 'secret_assignment',
      regex:
        /((?:["']?)\b(?:api[_-]?key|serpapi[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|authorization|proxy[_-]?authorization|x[_-]?api[_-]?key|cookie|set[_-]?cookie)\b(?:["']?)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/gi,
      replacement: `$1${REDACTION_MARKER}`,
    },
  ];

  for (const pattern of patterns) {
    const replaced = replaceWithCount(text, pattern.regex, pattern.replacement);
    text = replaced.value;
    if (replaced.count > 0) {
      counts.set(
        pattern.kind,
        (counts.get(pattern.kind) ?? 0) + replaced.count
      );
    }
  }

  return { text, counts };
}

function sanitizeJsonText(text) {
  // JSON.parse validates the whole document without making its normalized
  // serialization the persisted evidence. The scanner below preserves number
  // lexemes and ordinary formatting, so large integer identifiers are never
  // rounded by a parse and stringify cycle.
  JSON.parse(text);

  let index = 0;
  const output = [];
  const redactions = [];

  function copyWhitespace(emit) {
    const start = index;
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (emit && index > start) output.push(text.slice(start, index));
  }

  function readStringToken() {
    const start = index;
    index += 1;
    while (index < text.length) {
      const char = text[index];
      if (char === '"') {
        index += 1;
        const token = text.slice(start, index);
        return { token, decoded: JSON.parse(token) };
      }
      if (char === '\\') index += 1;
      index += 1;
    }
    throw new Error('validated JSON string ended unexpectedly');
  }

  function parseValue(emit, path, depth, copyLeadingWhitespace = true) {
    if (depth > MAX_RESPONSE_BODY_JSON_DEPTH) {
      throw new Error(
        `response body JSON nesting exceeds ${MAX_RESPONSE_BODY_JSON_DEPTH} levels`
      );
    }

    if (copyLeadingWhitespace) copyWhitespace(emit);
    const char = text[index];

    if (char === '{') {
      if (emit) output.push('{');
      index += 1;
      copyWhitespace(emit);

      if (text[index] === '}') {
        if (emit) output.push('}');
        index += 1;
        return;
      }

      while (index < text.length) {
        const key = readStringToken();
        if (emit) output.push(key.token);
        copyWhitespace(emit);
        if (emit) output.push(':');
        index += 1;
        copyWhitespace(emit);

        const childPath = [...path, key.decoded];
        if (isSensitiveKey(key.decoded)) {
          parseValue(false, childPath, depth + 1, false);
          if (emit) {
            output.push(JSON.stringify(REDACTION_MARKER));
            redactions.push({
              kind: 'sensitive_json_field',
              locator: {
                kind: LOCATOR_JSON_POINTER,
                pointer: jsonPointerFor(childPath),
              },
              occurrences: 1,
            });
          }
        } else {
          parseValue(emit, childPath, depth + 1, false);
        }

        copyWhitespace(emit);
        if (text[index] === '}') {
          if (emit) output.push('}');
          index += 1;
          return;
        }
        if (emit) output.push(',');
        index += 1;
        copyWhitespace(emit);
      }
      throw new Error('validated JSON object ended unexpectedly');
    }

    if (char === '[') {
      if (emit) output.push('[');
      index += 1;
      copyWhitespace(emit);

      if (text[index] === ']') {
        if (emit) output.push(']');
        index += 1;
        return;
      }

      let itemIndex = 0;
      while (index < text.length) {
        parseValue(emit, [...path, itemIndex], depth + 1, false);
        itemIndex += 1;
        copyWhitespace(emit);
        if (text[index] === ']') {
          if (emit) output.push(']');
          index += 1;
          return;
        }
        if (emit) output.push(',');
        index += 1;
        copyWhitespace(emit);
      }
      throw new Error('validated JSON array ended unexpectedly');
    }

    if (char === '"') {
      const stringValue = readStringToken();
      if (!emit) return;

      const redacted = redactEmbeddedSecrets(stringValue.decoded);
      if (redacted.text === stringValue.decoded) {
        output.push(stringValue.token);
        return;
      }

      output.push(JSON.stringify(redacted.text));
      for (const [kind, occurrences] of redacted.counts) {
        redactions.push({
          kind,
          locator: {
            kind: LOCATOR_JSON_POINTER,
            pointer: jsonPointerFor(path),
          },
          occurrences,
        });
      }
      return;
    }

    const remaining = text.slice(index);
    const primitive = remaining.match(
      /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/
    );
    if (!primitive) {
      throw new Error('validated JSON value could not be scanned');
    }
    if (emit) output.push(primitive[0]);
    index += primitive[0].length;
  }

  parseValue(true, [], 0);
  copyWhitespace(true);
  if (index !== text.length) {
    throw new Error('validated JSON contains trailing content');
  }

  return {
    persistedBody: output.join(''),
    redactions,
  };
}

function replaceUnsafeControlCharacters(text) {
  let replaced = 0;
  const value = text.replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    () => {
      replaced += 1;
      return '\ufffd';
    }
  );
  return { value, replaced };
}

function normalizeMediaType(value) {
  if (value === null || value === undefined) return null;
  const normalized = requireNonEmptyString(value, 'mediaType')
    .trim()
    .toLowerCase();
  if (normalized.length > 255) {
    throw new Error('mediaType must not exceed 255 characters');
  }
  return normalized;
}

function mediaTypeIsJson(mediaType) {
  if (!mediaType) return false;
  const essence = mediaType.split(';', 1)[0].trim();
  return (
    essence === 'application/json' ||
    essence === 'text/json' ||
    essence.endsWith('+json')
  );
}

function looksLikeJson(text) {
  const trimmed = text.trimStart();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

function safeJsonErrorOffset(error) {
  const message = String(error?.message ?? '');
  const position = message.match(/(?:at )?position\s+(\d+)/i);
  if (position) return Number(position[1]);
  return null;
}

function normalizeRequestReference(value, label) {
  assertPlainObject(value, label);
  if (hasOwn(value, 'artifactKind')) {
    const artifactKind = requireNonEmptyString(
      value.artifactKind,
      `${label}.artifactKind`
    );
    if (artifactKind === 'request_admission') {
      assertAllowedKeys(value, TYPED_ADMITTED_REQUEST_REFERENCE_KEYS, label);
      if (value.stepId !== 'request_admission_resolution') {
        throw new Error(
          `${label}.stepId must identify request_admission_resolution`
        );
      }
      const canonicalRequestSha256 = requireNonEmptyString(
        value.canonicalRequestSha256,
        `${label}.canonicalRequestSha256`
      );
      const finalizedArtifactSha256 = requireNonEmptyString(
        value.finalizedArtifactSha256,
        `${label}.finalizedArtifactSha256`
      );
      assertSha256(canonicalRequestSha256, `${label}.canonicalRequestSha256`);
      assertSha256(finalizedArtifactSha256, `${label}.finalizedArtifactSha256`);
      return {
        artifactKind,
        artifactId: requireNonEmptyString(
          value.artifactId,
          `${label}.artifactId`
        ),
        stepId: value.stepId,
        requestSubjectId: (() => {
          const requestSubjectId = requireNonEmptyString(
            value.requestSubjectId,
            `${label}.requestSubjectId`
          );
          if (!/^request_[a-f0-9]{64}$/.test(requestSubjectId)) {
            throw new Error(`${label}.requestSubjectId is not canonical`);
          }
          return requestSubjectId;
        })(),
        canonicalRequestSha256,
        finalizedArtifactSha256,
      };
    }

    assertAllowedKeys(value, TYPED_RERUN_REQUEST_REFERENCE_KEYS, label);
    if (artifactKind !== 'investigation' && artifactKind !== 'continuation') {
      throw new Error(
        `${label}.artifactKind must be investigation, continuation, or request_admission`
      );
    }
    return {
      artifactKind,
      artifactId: requireNonEmptyString(
        value.artifactId,
        `${label}.artifactId`
      ),
      stepId: requireNonEmptyString(value.stepId, `${label}.stepId`),
      cacheKey: requireNonEmptyString(value.cacheKey, `${label}.cacheKey`),
    };
  }

  assertAllowedKeys(value, LEGACY_REQUEST_REFERENCE_KEYS, label);
  const timelineStepId = requireNonEmptyString(
    value.timelineStepId,
    `${label}.timelineStepId`
  );
  if (!RERUN_STEP_IDS.has(timelineStepId)) {
    throw new Error(
      `${label}.timelineStepId must identify a persisted re-run request step`
    );
  }
  return {
    timelineStepId,
    cacheKey: requireNonEmptyString(value.cacheKey, `${label}.cacheKey`),
  };
}

function normalizeRequestBinding(value) {
  assertPlainObject(value, 'requestBinding');
  assertAllowedKeys(value, REQUEST_BINDING_KEYS, 'requestBinding');

  const status = requireNonEmptyString(
    value.status,
    'requestBinding.status'
  );
  if (!REQUEST_BINDING_STATUSES.has(status)) {
    throw new Error('requestBinding.status is not recognized');
  }

  if (status === REQUEST_BINDING_UNBOUND) {
    if (value.requestReference !== null) {
      throw new Error(
        'requestBinding.requestReference must be null when status is unbound'
      );
    }
    return { status, requestReference: null };
  }

  return {
    status,
    requestReference: normalizeRequestReference(
      value.requestReference,
      'requestBinding.requestReference'
    ),
  };
}

function normalizeCaptureTime(capturedAt, captureTimeBasis) {
  if (!CAPTURE_TIME_BASES.has(captureTimeBasis)) {
    throw new Error('captureTimeBasis is not recognized');
  }

  if (capturedAt === null) {
    if (captureTimeBasis !== CAPTURE_TIME_UNKNOWN) {
      throw new Error(
        'captureTimeBasis must be unknown when capturedAt is unavailable'
      );
    }
    return { capturedAt: null, captureTimeBasis };
  }

  if (captureTimeBasis === CAPTURE_TIME_UNKNOWN) {
    throw new Error(
      'captureTimeBasis cannot be unknown when capturedAt is present'
    );
  }

  return {
    capturedAt: canonicalTimestamp(capturedAt, 'capturedAt'),
    captureTimeBasis,
  };
}

function assertExternalProvenanceChronology({
  receivedAt,
  providedAt,
  capturedAt,
}) {
  const receivedTime = Date.parse(receivedAt);
  const providedTime = providedAt === null ? null : Date.parse(providedAt);
  const capturedTime = capturedAt === null ? null : Date.parse(capturedAt);

  if (providedTime !== null && providedTime > receivedTime) {
    throw new Error('providedAt cannot be later than receivedAt');
  }
  if (capturedTime !== null && capturedTime > receivedTime) {
    throw new Error('capturedAt cannot be later than receivedAt');
  }
  if (
    capturedTime !== null &&
    providedTime !== null &&
    capturedTime > providedTime
  ) {
    throw new Error('capturedAt cannot be later than providedAt');
  }
}

function normalizeSourceCompleteness(value) {
  const supplied = value ?? {
    status: SOURCE_COMPLETENESS_UNKNOWN,
    basis: CAPTURE_TIME_UNKNOWN,
  };
  assertPlainObject(supplied, 'sourceCompleteness');
  assertAllowedKeys(
    supplied,
    ['status', 'basis'],
    'sourceCompleteness'
  );

  const status = requireNonEmptyString(
    supplied.status,
    'sourceCompleteness.status'
  );
  const basis = requireNonEmptyString(
    supplied.basis,
    'sourceCompleteness.basis'
  );
  if (!SOURCE_COMPLETENESS_STATUSES.has(status)) {
    throw new Error('sourceCompleteness.status is not recognized');
  }
  if (!SOURCE_COMPLETENESS_BASES.has(basis)) {
    throw new Error('sourceCompleteness.basis is not recognized');
  }
  if (
    (status === SOURCE_COMPLETENESS_UNKNOWN) !==
    (basis === CAPTURE_TIME_UNKNOWN)
  ) {
    throw new Error(
      'unknown source completeness and unknown completeness basis must be recorded together'
    );
  }

  return { status, basis };
}

function toBoundedUtf8(body) {
  let bytes;
  if (typeof body === 'string') {
    bytes = Buffer.from(body, 'utf8');
  } else if (body instanceof Uint8Array) {
    bytes = Buffer.from(body);
  } else {
    throw new Error('response body must be a string or Uint8Array');
  }

  if (bytes.length > MAX_RESPONSE_BODY_BYTES) {
    throw new Error(
      `response body exceeds the ${MAX_RESPONSE_BODY_BYTES}-byte ingestion limit`
    );
  }

  let decoded;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('response body must be valid UTF-8');
  }

  return { bytes, decoded };
}

function buildExternalRepresentation(body, mediaType) {
  const received = toBoundedUtf8(body);
  let text = received.decoded;
  const bomRemoved = text.startsWith('\ufeff');
  if (bomRemoved) text = text.slice(1);

  const lineEndingsNormalized = /\r/.test(text);
  if (lineEndingsNormalized) text = text.replace(/\r\n?/g, '\n');

  const normalizedMediaType = normalizeMediaType(mediaType);
  const jsonExpected =
    mediaTypeIsJson(normalizedMediaType) || looksLikeJson(text);

  let contentKind;
  let persistedBody;
  let parsing;
  let redactions;
  let parsedJson = false;
  let jsonParseError = null;

  try {
    JSON.parse(text);
    parsedJson = true;
  } catch (error) {
    jsonParseError = error;
  }

  let controls = { value: text, replaced: 0 };
  if (parsedJson) {
    const sanitized = sanitizeJsonText(text);
    contentKind = CONTENT_KIND_JSON;
    persistedBody = sanitized.persistedBody;
    redactions = sanitized.redactions;
    parsing = {
      status: 'parsed',
      errorCode: null,
      errorOffset: null,
    };
  } else {
    controls = replaceUnsafeControlCharacters(text);
    text = controls.value;
    const redacted = redactEmbeddedSecrets(text);
    persistedBody = redacted.text;
    redactions = [...redacted.counts].map(([kind, occurrences]) => ({
      kind,
      locator: { kind: LOCATOR_WHOLE_BODY },
      occurrences,
    }));

    if (jsonExpected) {
      contentKind = CONTENT_KIND_MALFORMED_JSON;
      parsing = {
        status: 'failed',
        errorCode: 'invalid_json',
        errorOffset: safeJsonErrorOffset(jsonParseError),
      };
    } else {
      contentKind = CONTENT_KIND_NON_JSON;
      parsing = {
        status: 'not_attempted',
        errorCode: null,
        errorOffset: null,
      };
    }
  }

  const persistedBytes = Buffer.byteLength(persistedBody, 'utf8');
  return {
    storage: 'inline_sanitized',
    mediaType: normalizedMediaType,
    contentKind,
    persistedBody,
    raw: {
      available: false,
      sha256: sha256(received.bytes),
      bytes: received.bytes.length,
    },
    persisted: {
      sha256: sha256(persistedBody),
      bytes: persistedBytes,
    },
    parsing,
    sanitization: {
      policyVersion: RESPONSE_BODY_SANITIZATION_POLICY_VERSION,
      manifestComplete: true,
      bomRemoved,
      lineEndingsNormalized,
      controlCharactersReplaced: controls.replaced,
      redactions,
    },
  };
}

function securityBoundary() {
  return {
    classification: 'untrusted_external_content',
    embeddedContentTreatment: 'inert',
  };
}

// Creates a deterministic, sanitized evidence value in memory. The caller
// does not receive the raw body back, and this function performs no write.
export function ingestExternalResponseBody({
  body,
  mediaType = null,
  receivedAt,
  providedAt = null,
  capturedAt = null,
  captureTimeBasis = CAPTURE_TIME_UNKNOWN,
  requestBinding = {
    status: REQUEST_BINDING_UNBOUND,
    requestReference: null,
  },
  sourceCompleteness = undefined,
}) {
  const normalizedReceivedAt = canonicalTimestamp(receivedAt, 'receivedAt');
  const normalizedProvidedAt = nullableCanonicalTimestamp(
    providedAt,
    'providedAt'
  );
  const capture = normalizeCaptureTime(capturedAt, captureTimeBasis);
  assertExternalProvenanceChronology({
    receivedAt: normalizedReceivedAt,
    providedAt: normalizedProvidedAt,
    capturedAt: capture.capturedAt,
  });
  const normalizedBinding = normalizeRequestBinding(requestBinding);
  const representation = buildExternalRepresentation(body, mediaType);

  const evidence = {
    schemaVersion: RESPONSE_BODY_EVIDENCE_SCHEMA_VERSION,
    kind: RESPONSE_BODY_EVIDENCE_KIND,
    responseEvidenceRef: {
      source: RESPONSE_BODY_SOURCE_EXTERNAL,
      rawSha256: representation.raw.sha256,
      receivedAt: normalizedReceivedAt,
    },
    provenance: {
      receivedAt: normalizedReceivedAt,
      providedAt: normalizedProvidedAt,
      capturedAt: capture.capturedAt,
      captureTimeBasis: capture.captureTimeBasis,
      requestBinding: normalizedBinding,
      origin: {
        component: 'scripts/response-body-evidence.mjs',
        servedFrom: null,
      },
    },
    representation: {
      ...representation,
      truncation: {
        ingestionTruncated: false,
        sourceCompleteness: normalizeSourceCompleteness(sourceCompleteness),
      },
    },
    security: securityBoundary(),
  };

  assertValidResponseBodyEvidence(evidence);
  return evidence;
}

// Continuation re-runs are already parsed JSON values produced by the existing
// re-run machinery. The continuation artifact persists only the sanitized JSON
// representation; transport bytes are not retained or inferred.
export function ingestContinuationRerunResponseBody({
  body,
  continuationId,
  cacheKey,
  receivedAt,
  servedFrom = null,
}) {
  const normalizedReceivedAt = canonicalTimestamp(receivedAt, 'receivedAt');
  const representation = buildExternalRepresentation(
    JSON.stringify(body),
    'application/json'
  );

  const evidence = {
    schemaVersion: RESPONSE_BODY_EVIDENCE_SCHEMA_VERSION,
    kind: RESPONSE_BODY_EVIDENCE_KIND,
    responseEvidenceRef: {
      source: RESPONSE_BODY_SOURCE_CONTINUATION_RERUN,
      continuationId: requireNonEmptyString(
        continuationId,
        'continuationId'
      ),
      responseOwnerStepId: 'evidence_acquisition',
      cacheKey: requireNonEmptyString(cacheKey, 'cacheKey'),
    },
    provenance: {
      receivedAt: normalizedReceivedAt,
      providedAt: null,
      capturedAt: null,
      captureTimeBasis: CAPTURE_TIME_UNKNOWN,
      requestBinding: {
        status: REQUEST_BINDING_SYSTEM_ESTABLISHED,
        requestReference: {
          artifactKind: 'continuation',
          artifactId: continuationId,
          stepId: 'evidence_acquisition',
          cacheKey,
        },
      },
      origin: {
        component: 'scripts/rerun.mjs',
        servedFrom,
      },
    },
    representation: {
      ...representation,
      raw: {
        available: false,
        sha256: null,
        bytes: null,
      },
      parsing: {
        status: 'already_parsed_json',
        errorCode: null,
        errorOffset: null,
      },
      truncation: {
        ingestionTruncated: false,
        sourceCompleteness: {
          status: SOURCE_COMPLETENESS_UNKNOWN,
          basis: CAPTURE_TIME_UNKNOWN,
        },
      },
    },
    security: securityBoundary(),
  };

  assertValidResponseBodyEvidence(evidence);
  return evidence;
}

function stableJsonValue(value) {
  if (Array.isArray(value)) return value.map((item) => stableJsonValue(item));
  if (!isPlainObject(value)) return value;
  const normalized = {};
  for (const key of Object.keys(value).sort()) {
    normalized[key] = stableJsonValue(value[key]);
  }
  return normalized;
}

function canonicalSanitizedJsonFromText(text) {
  const value = JSON.parse(text);
  return JSON.stringify(stableJsonValue(value));
}

// This is deliberately not raw-byte equality. It proves equality only under
// the named canonical sanitized JSON representation used by the continuation
// contract. The basis and both digests are persisted whenever identity reuse
// is admitted.
export function canonicalSanitizedJsonSha256ForEvidence(externalEvidence) {
  assertValidResponseBodyEvidence(externalEvidence);
  if (
    externalEvidence.responseEvidenceRef.source !==
      RESPONSE_BODY_SOURCE_EXTERNAL ||
    externalEvidence.representation.contentKind !== CONTENT_KIND_JSON
  ) {
    return null;
  }
  const suppliedCanonical = canonicalSanitizedJsonFromText(
    externalEvidence.representation.persistedBody
  );
  return sha256(suppliedCanonical);
}

export function compareCanonicalSanitizedJsonEquivalence({
  existingValue,
  externalEvidence,
}) {
  assertValidResponseBodyEvidence(externalEvidence);
  if (
    externalEvidence.responseEvidenceRef.source !==
      RESPONSE_BODY_SOURCE_EXTERNAL ||
    externalEvidence.representation.contentKind !== CONTENT_KIND_JSON
  ) {
    return {
      basisVersion: RESPONSE_BODY_EQUIVALENCE_BASIS_VERSION,
      contentKind: externalEvidence.representation.contentKind,
      equivalent: false,
      existingCanonicalSha256: null,
      suppliedCanonicalSha256: null,
    };
  }

  const existingSanitized = buildExternalRepresentation(
    JSON.stringify(existingValue),
    'application/json'
  );
  if (existingSanitized.contentKind !== CONTENT_KIND_JSON) {
    throw new Error('existing response could not be canonicalized as JSON');
  }

  const existingCanonical = canonicalSanitizedJsonFromText(
    existingSanitized.persistedBody
  );
  const suppliedCanonical = canonicalSanitizedJsonFromText(
    externalEvidence.representation.persistedBody
  );
  const existingCanonicalSha256 = sha256(existingCanonical);
  const suppliedCanonicalSha256 = sha256(suppliedCanonical);

  return {
    basisVersion: RESPONSE_BODY_EQUIVALENCE_BASIS_VERSION,
    contentKind: CONTENT_KIND_JSON,
    equivalent: existingCanonicalSha256 === suppliedCanonicalSha256,
    existingCanonicalSha256,
    suppliedCanonicalSha256,
  };
}

function responseOwner(timeline, responseEvidenceRef) {
  if (!Array.isArray(timeline)) {
    throw new Error('timeline must be an array');
  }

  const matches = timeline.filter(
    (step) =>
      isPlainObject(step) &&
      step.id === responseEvidenceRef.responseOwnerStepId
  );
  if (matches.length !== 1) {
    throw new Error(
      'rerun response evidence must resolve to exactly one response-owning Timeline step'
    );
  }

  const owner = matches[0];
  assertPlainObject(owner.result, `${owner.id}.result`);
  if (owner.result.state !== STATE_RERAN) {
    throw new Error('response-owning Timeline step must have rerun state reran');
  }
  if (owner.result.cacheKey !== responseEvidenceRef.cacheKey) {
    throw new Error(
      'response-owning Timeline step cache key does not match the response evidence reference'
    );
  }
  if (hasOwn(owner.result, 'storedResponseReference')) {
    throw new Error(
      'response evidence must reference the owning Timeline step, not a same-cache reference step'
    );
  }
  assertPlainObject(owner.result.result, `${owner.id}.result.result`);
  if (!hasOwn(owner.result.result, 'result')) {
    throw new Error(
      'response-owning Timeline step has no persisted response body'
    );
  }

  return {
    owner,
    body: owner.result.result.result,
  };
}

function persistedRerunText(body) {
  const text = JSON.stringify(body);
  if (text === undefined) {
    throw new Error('persisted rerun response body is not a JSON value');
  }
  return text;
}

// Reuses the existing response identity contract. The evidence value contains
// only the response-owning Timeline step and cache key, never a copied body and
// never a newly invented observation ID.
export function referenceRerunResponseBody(
  timeline,
  { responseOwnerStepId, cacheKey }
) {
  const responseEvidenceRef = {
    source: RESPONSE_BODY_SOURCE_RERUN_TIMELINE,
    responseOwnerStepId: requireNonEmptyString(
      responseOwnerStepId,
      'responseOwnerStepId'
    ),
    cacheKey: requireNonEmptyString(cacheKey, 'cacheKey'),
  };
  const resolved = responseOwner(timeline, responseEvidenceRef);
  const persistedText = persistedRerunText(resolved.body);
  const receivedAt = canonicalTimestamp(
    resolved.owner.completedAt,
    `${resolved.owner.id}.completedAt`
  );

  const evidence = {
    schemaVersion: RESPONSE_BODY_EVIDENCE_SCHEMA_VERSION,
    kind: RESPONSE_BODY_EVIDENCE_KIND,
    responseEvidenceRef,
    provenance: {
      receivedAt,
      providedAt: null,
      capturedAt: null,
      captureTimeBasis: CAPTURE_TIME_UNKNOWN,
      requestBinding: {
        status: REQUEST_BINDING_SYSTEM_ESTABLISHED,
        requestReference: {
          timelineStepId: responseOwnerStepId,
          cacheKey,
        },
      },
      origin: {
        component: 'scripts/rerun.mjs',
        servedFrom:
          typeof resolved.owner.result.servedFrom === 'string'
            ? resolved.owner.result.servedFrom
            : null,
      },
    },
    representation: {
      storage: 'timeline_reference',
      mediaType: 'application/json',
      contentKind: CONTENT_KIND_JSON,
      persistedBody: null,
      raw: {
        available: false,
        sha256: null,
        bytes: null,
      },
      persisted: {
        sha256: sha256(persistedText),
        bytes: Buffer.byteLength(persistedText, 'utf8'),
      },
      parsing: {
        status: 'already_parsed_json',
        errorCode: null,
        errorOffset: null,
      },
      sanitization: {
        policyVersion: 'investigation_persistence_v1',
        manifestComplete: false,
        bomRemoved: false,
        lineEndingsNormalized: false,
        controlCharactersReplaced: 0,
        redactions: null,
      },
      truncation: {
        ingestionTruncated: false,
        sourceCompleteness: {
          status: SOURCE_COMPLETENESS_UNKNOWN,
          basis: CAPTURE_TIME_UNKNOWN,
        },
      },
    },
    security: securityBoundary(),
  };

  assertValidResponseBodyEvidence(evidence);
  return evidence;
}

function responseOwnerReferenceForRequest(timeline, requestReference) {
  if (!Array.isArray(timeline)) {
    throw new Error('timeline must be an array');
  }
  const matches = timeline.filter(
    (step) =>
      isPlainObject(step) && step.id === requestReference.timelineStepId
  );
  if (matches.length !== 1) {
    throw new Error(
      'bound request reference must resolve to exactly one Timeline step'
    );
  }

  const step = matches[0];
  if (!isPlainObject(step.result)) {
    return null;
  }
  if (step.result.cacheKey !== requestReference.cacheKey) {
    throw new Error(
      'bound request reference cache key does not match its Timeline step'
    );
  }
  if (step.result.state !== STATE_RERAN) {
    return null;
  }

  if (hasOwn(step.result, 'storedResponseReference')) {
    const storedReference = step.result.storedResponseReference;
    assertPlainObject(
      storedReference,
      `${step.id}.result.storedResponseReference`
    );
    if (storedReference.cacheKey !== requestReference.cacheKey) {
      throw new Error(
        'same-cache stored response reference does not match the bound request cache key'
      );
    }
    return {
      source: RESPONSE_BODY_SOURCE_RERUN_TIMELINE,
      responseOwnerStepId: requireNonEmptyString(
        storedReference.stepId,
        `${step.id}.result.storedResponseReference.stepId`
      ),
      cacheKey: requireNonEmptyString(
        storedReference.cacheKey,
        `${step.id}.result.storedResponseReference.cacheKey`
      ),
    };
  }

  return {
    source: RESPONSE_BODY_SOURCE_RERUN_TIMELINE,
    responseOwnerStepId: step.id,
    cacheKey: requestReference.cacheKey,
  };
}

// A future external persistence adapter must use this check before creating a
// second body record. Only system-established or CSE-confirmed request binding
// is strong enough to reuse an existing response. Claimed and unbound evidence
// remains separate. Equality is checked against the response already owned by
// the bound re-run step, and a same-cache customer step resolves to its owner.
export function findExistingRerunResponseBodyReference(
  timeline,
  externalEvidence
) {
  assertValidResponseBodyEvidence(externalEvidence);
  if (
    externalEvidence.responseEvidenceRef.source !==
    RESPONSE_BODY_SOURCE_EXTERNAL
  ) {
    throw new Error(
      'existing-body reuse check requires externally supplied response evidence'
    );
  }

  const binding = externalEvidence.provenance.requestBinding;
  if (
    binding.status !== REQUEST_BINDING_SYSTEM_ESTABLISHED &&
    binding.status !== REQUEST_BINDING_CSE_CONFIRMED
  ) {
    return null;
  }
  if (externalEvidence.representation.contentKind !== CONTENT_KIND_JSON) {
    return null;
  }
  if (binding.requestReference?.artifactKind === 'request_admission') {
    // A request-admission artifact owns request identity only. It has no
    // pre-existing rerun response that this Timeline-only helper could reuse.
    return null;
  }

  const ownerReference = responseOwnerReferenceForRequest(
    timeline,
    binding.requestReference
  );
  if (!ownerReference) return null;

  const existing = responseOwner(timeline, ownerReference);
  const equivalence = compareCanonicalSanitizedJsonEquivalence({
    existingValue: existing.body,
    externalEvidence,
  });
  return equivalence.equivalent ? ownerReference : null;
}

function assertResponseReference(value) {
  assertPlainObject(value, 'responseEvidenceRef');
  const source = requireNonEmptyString(
    value.source,
    'responseEvidenceRef.source'
  );

  if (source === RESPONSE_BODY_SOURCE_EXTERNAL) {
    assertAllowedKeys(value, EXTERNAL_REF_KEYS, 'responseEvidenceRef');
    assertSha256(value.rawSha256, 'responseEvidenceRef.rawSha256');
    canonicalTimestamp(value.receivedAt, 'responseEvidenceRef.receivedAt');
    return source;
  }

  if (source === RESPONSE_BODY_SOURCE_RERUN_TIMELINE) {
    assertAllowedKeys(value, RERUN_REF_KEYS, 'responseEvidenceRef');
    requireNonEmptyString(
      value.responseOwnerStepId,
      'responseEvidenceRef.responseOwnerStepId'
    );
    if (!RERUN_STEP_IDS.has(value.responseOwnerStepId)) {
      throw new Error(
        'responseEvidenceRef.responseOwnerStepId must identify a re-run Timeline step'
      );
    }
    requireNonEmptyString(value.cacheKey, 'responseEvidenceRef.cacheKey');
    return source;
  }

  if (source === RESPONSE_BODY_SOURCE_CONTINUATION_RERUN) {
    assertAllowedKeys(
      value,
      CONTINUATION_RERUN_REF_KEYS,
      'responseEvidenceRef'
    );
    requireNonEmptyString(
      value.continuationId,
      'responseEvidenceRef.continuationId'
    );
    if (value.responseOwnerStepId !== 'evidence_acquisition') {
      throw new Error(
        'continuation rerun response owner must be evidence_acquisition'
      );
    }
    requireNonEmptyString(value.cacheKey, 'responseEvidenceRef.cacheKey');
    return source;
  }

  throw new Error('responseEvidenceRef.source is not recognized');
}

function assertProvenance(value, source, responseEvidenceRef) {
  assertPlainObject(value, 'provenance');
  assertAllowedKeys(value, PROVENANCE_KEYS, 'provenance');
  const receivedAt = canonicalTimestamp(
    value.receivedAt,
    'provenance.receivedAt'
  );
  const providedAt = nullableCanonicalTimestamp(
    value.providedAt,
    'provenance.providedAt'
  );
  const capture = normalizeCaptureTime(
    value.capturedAt,
    value.captureTimeBasis
  );
  const requestBinding = normalizeRequestBinding(value.requestBinding);

  assertPlainObject(value.origin, 'provenance.origin');
  assertAllowedKeys(value.origin, ORIGIN_KEYS, 'provenance.origin');
  requireNonEmptyString(value.origin.component, 'provenance.origin.component');
  requireNullableString(value.origin.servedFrom, 'provenance.origin.servedFrom');

  if (source === RESPONSE_BODY_SOURCE_EXTERNAL) {
    assertExternalProvenanceChronology({
      receivedAt,
      providedAt,
      capturedAt: capture.capturedAt,
    });
    if (
      value.origin.component !== 'scripts/response-body-evidence.mjs' ||
      value.origin.servedFrom !== null
    ) {
      throw new Error(
        'external response evidence origin must remain the safe-ingestion foundation'
      );
    }
  } else if (value.origin.component !== 'scripts/rerun.mjs') {
    throw new Error('rerun response evidence origin must remain scripts/rerun.mjs');
  }

  if (
    source === RESPONSE_BODY_SOURCE_EXTERNAL &&
    responseEvidenceRef.receivedAt !== value.receivedAt
  ) {
    throw new Error(
      'external response evidence reference receivedAt must match provenance.receivedAt'
    );
  }
  if (
    source === RESPONSE_BODY_SOURCE_RERUN_TIMELINE &&
    requestBinding.status !== REQUEST_BINDING_SYSTEM_ESTABLISHED
  ) {
    throw new Error('rerun response request binding must be system-established');
  }
  if (source === RESPONSE_BODY_SOURCE_RERUN_TIMELINE) {
    if (
      value.capturedAt !== null ||
      value.captureTimeBasis !== CAPTURE_TIME_UNKNOWN
    ) {
      throw new Error(
        'rerun response capture time must remain unknown until the producer records a capture event'
      );
    }
    if (
      requestBinding.requestReference.timelineStepId !==
        responseEvidenceRef.responseOwnerStepId ||
      requestBinding.requestReference.cacheKey !== responseEvidenceRef.cacheKey
    ) {
      throw new Error(
        'rerun request binding must match the response-owning Timeline step and cache key'
      );
    }
  }
  if (source === RESPONSE_BODY_SOURCE_CONTINUATION_RERUN) {
    if (requestBinding.status !== REQUEST_BINDING_SYSTEM_ESTABLISHED) {
      throw new Error(
        'continuation rerun response request binding must be system-established'
      );
    }
    const reference = requestBinding.requestReference;
    if (
      reference.artifactKind !== 'continuation' ||
      reference.artifactId !== responseEvidenceRef.continuationId ||
      reference.stepId !== responseEvidenceRef.responseOwnerStepId ||
      reference.cacheKey !== responseEvidenceRef.cacheKey
    ) {
      throw new Error(
        'continuation rerun request binding must match its response owner and cache key'
      );
    }
  }
}

function assertRedactionManifest(value) {
  if (value === null) return;

  for (const [index, redaction] of value.entries()) {
    const label = `representation.sanitization.redactions[${index}]`;
    assertPlainObject(redaction, label);
    assertAllowedKeys(
      redaction,
      ['kind', 'locator', 'occurrences'],
      label
    );
    requireNonEmptyString(redaction.kind, `${label}.kind`);
    if (!Number.isInteger(redaction.occurrences) || redaction.occurrences <= 0) {
      throw new Error(`${label}.occurrences must be a positive integer`);
    }
    assertPlainObject(redaction.locator, `${label}.locator`);
    if (redaction.locator.kind === LOCATOR_WHOLE_BODY) {
      assertAllowedKeys(redaction.locator, ['kind'], `${label}.locator`);
      continue;
    }
    if (redaction.locator.kind === LOCATOR_JSON_POINTER) {
      assertAllowedKeys(
        redaction.locator,
        ['kind', 'pointer'],
        `${label}.locator`
      );
      if (
        typeof redaction.locator.pointer !== 'string' ||
        (redaction.locator.pointer !== '' &&
          !redaction.locator.pointer.startsWith('/')) ||
        /~(?:[^01]|$)/.test(redaction.locator.pointer)
      ) {
        throw new Error(`${label}.locator.pointer is not a valid JSON Pointer`);
      }
      continue;
    }
    throw new Error(`${label}.locator.kind is not recognized`);
  }
}

function assertRepresentation(value, source) {
  assertPlainObject(value, 'representation');
  assertAllowedKeys(value, REPRESENTATION_KEYS, 'representation');

  const expectedStorage =
    source === RESPONSE_BODY_SOURCE_EXTERNAL ||
    source === RESPONSE_BODY_SOURCE_CONTINUATION_RERUN
      ? 'inline_sanitized'
      : 'timeline_reference';
  if (value.storage !== expectedStorage) {
    throw new Error(`representation.storage must be ${expectedStorage}`);
  }
  if (value.mediaType !== null) {
    requireNonEmptyString(value.mediaType, 'representation.mediaType');
  }
  if (!CONTENT_KINDS.has(value.contentKind)) {
    throw new Error('representation.contentKind is not recognized');
  }
  if (
    source === RESPONSE_BODY_SOURCE_EXTERNAL ||
    source === RESPONSE_BODY_SOURCE_CONTINUATION_RERUN
  ) {
    if (typeof value.persistedBody !== 'string') {
      throw new Error(
        'external response evidence must contain a sanitized persistedBody string'
      );
    }
  } else if (value.persistedBody !== null) {
    throw new Error(
      'rerun response evidence must reference the Timeline body instead of copying it'
    );
  }

  assertPlainObject(value.raw, 'representation.raw');
  assertAllowedKeys(value.raw, RAW_METADATA_KEYS, 'representation.raw');
  if (value.raw.available !== false) {
    throw new Error('raw response bodies must never be included in evidence values');
  }
  if (source === RESPONSE_BODY_SOURCE_EXTERNAL) {
    assertSha256(value.raw.sha256, 'representation.raw.sha256');
    if (!Number.isInteger(value.raw.bytes) || value.raw.bytes < 0) {
      throw new Error('representation.raw.bytes must be a non-negative integer');
    }
    if (value.raw.bytes > MAX_RESPONSE_BODY_BYTES) {
      throw new Error('representation.raw.bytes exceeds the ingestion limit');
    }
  } else if (value.raw.sha256 !== null || value.raw.bytes !== null) {
    throw new Error(
      'unavailable rerun transport bytes must not acquire inferred raw metadata'
    );
  }

  assertPlainObject(value.persisted, 'representation.persisted');
  assertAllowedKeys(
    value.persisted,
    PERSISTED_METADATA_KEYS,
    'representation.persisted'
  );
  assertSha256(value.persisted.sha256, 'representation.persisted.sha256');
  if (!Number.isInteger(value.persisted.bytes) || value.persisted.bytes < 0) {
    throw new Error(
      'representation.persisted.bytes must be a non-negative integer'
    );
  }
  if (
    (source === RESPONSE_BODY_SOURCE_EXTERNAL ||
      source === RESPONSE_BODY_SOURCE_CONTINUATION_RERUN) &&
    (sha256(value.persistedBody) !== value.persisted.sha256 ||
      Buffer.byteLength(value.persistedBody, 'utf8') !== value.persisted.bytes)
  ) {
    throw new Error(
      'external persisted response body does not match its recorded digest and byte size'
    );
  }

  assertPlainObject(value.parsing, 'representation.parsing');
  assertAllowedKeys(value.parsing, PARSING_KEYS, 'representation.parsing');
  requireNonEmptyString(value.parsing.status, 'representation.parsing.status');
  requireNullableString(
    value.parsing.errorCode,
    'representation.parsing.errorCode'
  );
  if (
    value.parsing.errorOffset !== null &&
    (!Number.isInteger(value.parsing.errorOffset) ||
      value.parsing.errorOffset < 0)
  ) {
    throw new Error(
      'representation.parsing.errorOffset must be null or a non-negative integer'
    );
  }
  const expectedParsingStatus = {
    [CONTENT_KIND_JSON]:
      source === RESPONSE_BODY_SOURCE_EXTERNAL
        ? 'parsed'
        : 'already_parsed_json',
    [CONTENT_KIND_NON_JSON]: 'not_attempted',
    [CONTENT_KIND_MALFORMED_JSON]: 'failed',
  }[value.contentKind];
  if (value.parsing.status !== expectedParsingStatus) {
    throw new Error(
      `representation.parsing.status must be ${expectedParsingStatus} for ${value.contentKind}`
    );
  }
  if (
    value.contentKind === CONTENT_KIND_MALFORMED_JSON &&
    value.parsing.errorCode !== 'invalid_json'
  ) {
    throw new Error(
      'malformed JSON evidence must record errorCode invalid_json'
    );
  }
  if (
    value.contentKind !== CONTENT_KIND_MALFORMED_JSON &&
    (value.parsing.errorCode !== null || value.parsing.errorOffset !== null)
  ) {
    throw new Error(
      'successfully parsed or non-JSON evidence must not record a JSON parse error'
    );
  }

  assertPlainObject(value.sanitization, 'representation.sanitization');
  assertAllowedKeys(
    value.sanitization,
    SANITIZATION_KEYS,
    'representation.sanitization'
  );
  requireNonEmptyString(
    value.sanitization.policyVersion,
    'representation.sanitization.policyVersion'
  );
  if (typeof value.sanitization.manifestComplete !== 'boolean') {
    throw new Error(
      'representation.sanitization.manifestComplete must be boolean'
    );
  }
  if (
    value.sanitization.redactions !== null &&
    !Array.isArray(value.sanitization.redactions)
  ) {
    throw new Error(
      'representation.sanitization.redactions must be an array or null'
    );
  }
  if (
    value.sanitization.manifestComplete &&
    value.sanitization.redactions === null
  ) {
    throw new Error(
      'a complete sanitization manifest must include its redactions array'
    );
  }
  assertRedactionManifest(value.sanitization.redactions);
  for (const field of ['bomRemoved', 'lineEndingsNormalized']) {
    if (typeof value.sanitization[field] !== 'boolean') {
      throw new Error(`representation.sanitization.${field} must be boolean`);
    }
  }
  if (
    !Number.isInteger(value.sanitization.controlCharactersReplaced) ||
    value.sanitization.controlCharactersReplaced < 0
  ) {
    throw new Error(
      'representation.sanitization.controlCharactersReplaced must be a non-negative integer'
    );
  }

  assertPlainObject(value.truncation, 'representation.truncation');
  assertAllowedKeys(value.truncation, TRUNCATION_KEYS, 'representation.truncation');
  if (value.truncation.ingestionTruncated !== false) {
    throw new Error('Response Body ingestion must never truncate input');
  }
  normalizeSourceCompleteness(value.truncation.sourceCompleteness);
}

// Strictly validates an already created evidence value. Unknown fields fail
// closed, so diagnostic conclusions cannot be smuggled into this foundation.
export function assertValidResponseBodyEvidence(value) {
  assertPlainObject(value, 'response body evidence');
  assertAllowedKeys(value, TOP_LEVEL_KEYS, 'response body evidence');
  if (value.schemaVersion !== RESPONSE_BODY_EVIDENCE_SCHEMA_VERSION) {
    throw new Error(
      `response body evidence.schemaVersion must be ${RESPONSE_BODY_EVIDENCE_SCHEMA_VERSION}`
    );
  }
  if (value.kind !== RESPONSE_BODY_EVIDENCE_KIND) {
    throw new Error(
      `response body evidence.kind must be ${RESPONSE_BODY_EVIDENCE_KIND}`
    );
  }

  const source = assertResponseReference(value.responseEvidenceRef);
  assertProvenance(value.provenance, source, value.responseEvidenceRef);
  assertRepresentation(value.representation, source);
  if (
    source === RESPONSE_BODY_SOURCE_EXTERNAL &&
    value.responseEvidenceRef.rawSha256 !== value.representation.raw.sha256
  ) {
    throw new Error(
      'external response evidence reference must match the received raw-body digest'
    );
  }

  assertPlainObject(value.security, 'security');
  assertAllowedKeys(value.security, SECURITY_KEYS, 'security');
  if (
    value.security.classification !== 'untrusted_external_content' ||
    value.security.embeddedContentTreatment !== 'inert'
  ) {
    throw new Error(
      'response body evidence must remain untrusted inert content'
    );
  }

  return value;
}

// Resolves an existing re-run body without copying it into the evidence model.
// External evidence returns its sanitized persisted string because no raw body
// is retained by the model.
export function resolveResponseBodyValue(evidence, { timeline = null } = {}) {
  assertValidResponseBodyEvidence(evidence);
  if (
    evidence.responseEvidenceRef.source === RESPONSE_BODY_SOURCE_EXTERNAL ||
    evidence.responseEvidenceRef.source ===
      RESPONSE_BODY_SOURCE_CONTINUATION_RERUN
  ) {
    return evidence.representation.persistedBody;
  }

  const expected = referenceRerunResponseBody(
    timeline,
    evidence.responseEvidenceRef
  );
  if (!isDeepStrictEqual(evidence, expected)) {
    throw new Error(
      'rerun response evidence does not match its persisted Timeline owner'
    );
  }

  return responseOwner(timeline, evidence.responseEvidenceRef).body;
}

// Slice 8 validates only JSON Pointer syntax and the referenced evidence kind.
// It does not claim that the pointer resolves. A future fact consumer must
// resolve every pointer against the actual response before accepting it as
// observable-fact provenance.
export function assertValidResponseBodyLocator(evidence, locator) {
  assertValidResponseBodyEvidence(evidence);
  assertPlainObject(locator, 'response body locator');
  const kind = requireNonEmptyString(locator.kind, 'response body locator.kind');

  if (kind === LOCATOR_WHOLE_BODY) {
    assertAllowedKeys(locator, ['kind'], 'response body locator');
    return locator;
  }

  if (kind === LOCATOR_JSON_POINTER) {
    assertAllowedKeys(locator, ['kind', 'pointer'], 'response body locator');
    if (evidence.representation.contentKind !== CONTENT_KIND_JSON) {
      throw new Error(
        'JSON Pointer locators require a successfully parsed JSON response body'
      );
    }
    if (
      typeof locator.pointer !== 'string' ||
      (locator.pointer !== '' && !locator.pointer.startsWith('/')) ||
      /~(?:[^01]|$)/.test(locator.pointer)
    ) {
      throw new Error('response body locator.pointer is not a valid JSON Pointer');
    }
    return locator;
  }

  if (kind === LOCATOR_UTF8_BYTE_RANGE) {
    assertAllowedKeys(
      locator,
      ['kind', 'startByte', 'endByte'],
      'response body locator'
    );
    if (
      !Number.isInteger(locator.startByte) ||
      !Number.isInteger(locator.endByte) ||
      locator.startByte < 0 ||
      locator.endByte <= locator.startByte ||
      locator.endByte > evidence.representation.persisted.bytes
    ) {
      throw new Error(
        'response body UTF-8 byte range must be non-empty and within the persisted representation'
      );
    }
    return locator;
  }

  throw new Error('response body locator.kind is not recognized');
}

export const RERUN_RESPONSE_SOURCES = Object.freeze([
  SOURCE_LIVE,
  SOURCE_CACHE,
  SOURCE_FIXTURE,
  `${SOURCE_CACHE} (stale)`,
]);
