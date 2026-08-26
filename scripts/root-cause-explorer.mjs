// scripts/root-cause-explorer.mjs
//
// Deterministic Root Cause Explorer evidence consumer.
//
// This module consumes an already valid Response Body evidence value. It does
// not collect or persist a body, append a Timeline step, unlock Guided Intake,
// decide a root cause, generate a workaround, or make a resolution commitment.
// Observable facts are resolved from the persisted response representation.
// Diagnostic branches and checks can come only from records carrying
// internally consistent approval metadata and content-addressed diagnostic
// knowledge sources. Repository authorization and governance remain outside
// this module.

import { createHash } from 'node:crypto';
import { isDeepStrictEqual, TextDecoder } from 'node:util';

import {
  assertValidResponseBodyEvidence,
  assertValidResponseBodyLocator,
  CONTENT_KIND_JSON,
  LOCATOR_JSON_POINTER,
  LOCATOR_UTF8_BYTE_RANGE,
  LOCATOR_WHOLE_BODY,
  RESPONSE_BODY_SOURCE_EXTERNAL,
  resolveResponseBodyValue,
  SOURCE_COMPLETENESS_COMPLETE,
  SOURCE_COMPLETENESS_TRUNCATED,
} from './response-body-evidence.mjs';

export const ROOT_CAUSE_EXPLORER_SCHEMA_VERSION = 1;
export const ROOT_CAUSE_EXPLORER_RESULT_KIND =
  'root_cause_explorer_result';

export const DIAGNOSTIC_KNOWLEDGE_SCHEMA_VERSION = 1;
export const DIAGNOSTIC_KNOWLEDGE_KIND =
  'approved_diagnostic_knowledge';
export const DIAGNOSTIC_KNOWLEDGE_APPROVED = 'approved';
export const DIAGNOSTIC_KNOWLEDGE_DECISION_SOURCE =
  'approved_diagnostic_knowledge';

export const KNOWLEDGE_SOURCE_APPROVED_RULE = 'approved_rule';
export const KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION =
  'official_documentation';
export const KNOWLEDGE_SOURCE_APPROVED_REFERENCE = 'approved_reference';

export const OUTCOME_BRANCHES_IDENTIFIED = 'branches_identified';
export const OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE =
  'insufficient_diagnostic_evidence';

export const FACT_VALUE_JSON = 'json_value';
export const FACT_VALUE_TEXT = 'text';

export const PREDICATE_EXISTS = 'exists';
export const PREDICATE_TEXT_EQUALS = 'text_equals';
export const PREDICATE_TEXT_INCLUDES = 'text_includes';
export const PREDICATE_EXACT_JSON = 'exact_json';
export const PREDICATE_JSON_TYPE_IS = 'json_type_is';

export const GAP_SOURCE_COMPLETENESS = 'source_completeness';
export const GAP_REASON_SOURCE_COMPLETENESS_UNKNOWN =
  'source_completeness_unknown';
export const GAP_REASON_SOURCE_REPORTED_TRUNCATED =
  'source_reported_truncated';
export const GAP_REASON_LOCATOR_NOT_FOUND = 'locator_not_found';
export const GAP_REASON_LOCATOR_NOT_APPLICABLE =
  'locator_not_applicable';
export const GAP_REASON_BYTE_RANGE_UNAVAILABLE =
  'byte_range_unavailable';
export const GAP_REASON_AMBIGUOUS_JSON_POINTER =
  'ambiguous_json_pointer';
export const GAP_REASON_CONTENT_REDACTED = 'content_redacted';

const KNOWLEDGE_SOURCE_KINDS = new Set([
  KNOWLEDGE_SOURCE_APPROVED_RULE,
  KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION,
  KNOWLEDGE_SOURCE_APPROVED_REFERENCE,
]);
const OUTCOMES = new Set([
  OUTCOME_BRANCHES_IDENTIFIED,
  OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE,
]);
const PREDICATES = new Set([
  PREDICATE_EXISTS,
  PREDICATE_TEXT_EQUALS,
  PREDICATE_TEXT_INCLUDES,
  PREDICATE_EXACT_JSON,
  PREDICATE_JSON_TYPE_IS,
]);
const JSON_TYPES = new Set([
  'array',
  'boolean',
  'null',
  'number',
  'object',
  'string',
]);

const KNOWLEDGE_KEYS = [
  'schemaVersion',
  'kind',
  'knowledgeId',
  'version',
  'title',
  'source',
  'approval',
  'factRules',
  'branchRules',
  'checkRules',
];
const KNOWLEDGE_SOURCE_KEYS = ['kind', 'reference', 'sha256'];
const KNOWLEDGE_APPROVAL_KEYS = [
  'status',
  'decisionSource',
  'approvedBy',
  'approvedAt',
  'approvedContentSha256',
];
const FACT_RULE_KEYS = ['factId', 'locator'];
const BRANCH_RULE_KEYS = [
  'branchId',
  'title',
  'description',
  'conditions',
];
const CONDITION_KEYS = ['factId', 'operator', 'expected'];
const CHECK_RULE_KEYS = [
  'checkId',
  'instruction',
  'distinguishesBranchIds',
  'evidenceGapRefs',
];
const RESULT_KEYS = [
  'schemaVersion',
  'kind',
  'outcome',
  'responseEvidenceRef',
  'observableFacts',
  'evidenceGaps',
  'diagnosticKnowledge',
  'diagnosticBranches',
  'discriminatingChecks',
  'claimBoundary',
];

const REDACTION_MARKER = '[REDACTED]';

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

function canonicalTimestamp(value, label) {
  requireNonEmptyString(value, label);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`${label} must be a canonical UTC timestamp`);
  }
  return value;
}

function assertSha256(value, label) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256`);
  }
  return value;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function uniqueStrings(value, label, { allowEmpty = true } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(
      `${label} must be ${allowEmpty ? 'an array' : 'a non-empty array'}`
    );
  }
  const normalized = value.map((item, index) =>
    requireNonEmptyString(item, `${label}[${index}]`)
  );
  if (new Set(normalized).size !== normalized.length) {
    throw new Error(`${label} must not contain duplicates`);
  }
  return [...normalized].sort();
}

function jsonPointerFor(parts) {
  if (parts.length === 0) return '';
  return `/${parts
    .map((part) => String(part).replaceAll('~', '~0').replaceAll('/', '~1'))
    .join('/')}`;
}

function normalizeLocator(value, label) {
  assertPlainObject(value, label);
  const kind = requireNonEmptyString(value.kind, `${label}.kind`);

  if (kind === LOCATOR_WHOLE_BODY) {
    assertAllowedKeys(value, ['kind'], label);
    return { kind };
  }

  if (kind === LOCATOR_JSON_POINTER) {
    assertAllowedKeys(value, ['kind', 'pointer'], label);
    if (
      typeof value.pointer !== 'string' ||
      (value.pointer !== '' && !value.pointer.startsWith('/')) ||
      /~(?:[^01]|$)/.test(value.pointer)
    ) {
      throw new Error(`${label}.pointer is not a valid JSON Pointer`);
    }
    return { kind, pointer: value.pointer };
  }

  if (kind === LOCATOR_UTF8_BYTE_RANGE) {
    assertAllowedKeys(value, ['kind', 'startByte', 'endByte'], label);
    if (
      !Number.isInteger(value.startByte) ||
      !Number.isInteger(value.endByte) ||
      value.startByte < 0 ||
      value.endByte <= value.startByte
    ) {
      throw new Error(
        `${label} UTF-8 byte range must contain non-negative ordered integers`
      );
    }
    return {
      kind,
      startByte: value.startByte,
      endByte: value.endByte,
    };
  }

  throw new Error(`${label}.kind is not recognized`);
}

function normalizeKnowledgeSource(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, KNOWLEDGE_SOURCE_KEYS, label);
  const kind = requireNonEmptyString(value.kind, `${label}.kind`);
  if (!KNOWLEDGE_SOURCE_KINDS.has(kind)) {
    throw new Error(`${label}.kind is not an approved source kind`);
  }
  return {
    kind,
    reference: requireNonEmptyString(
      value.reference,
      `${label}.reference`
    ),
    sha256: assertSha256(value.sha256, `${label}.sha256`),
  };
}

function normalizeKnowledgeApproval(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, KNOWLEDGE_APPROVAL_KEYS, label);
  if (value.status !== DIAGNOSTIC_KNOWLEDGE_APPROVED) {
    throw new Error(`${label}.status must be approved`);
  }
  if (value.decisionSource !== DIAGNOSTIC_KNOWLEDGE_DECISION_SOURCE) {
    throw new Error(
      `${label}.decisionSource must be approved_diagnostic_knowledge`
    );
  }
  return {
    status: value.status,
    decisionSource: value.decisionSource,
    approvedBy: requireNonEmptyString(
      value.approvedBy,
      `${label}.approvedBy`
    ),
    approvedAt: canonicalTimestamp(
      value.approvedAt,
      `${label}.approvedAt`
    ),
    approvedContentSha256: assertSha256(
      value.approvedContentSha256,
      `${label}.approvedContentSha256`
    ),
  };
}

function normalizeFactRule(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, FACT_RULE_KEYS, label);
  return {
    factId: requireNonEmptyString(value.factId, `${label}.factId`),
    locator: normalizeLocator(value.locator, `${label}.locator`),
  };
}

function normalizeCondition(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, CONDITION_KEYS, label);
  const operator = requireNonEmptyString(value.operator, `${label}.operator`);
  if (!PREDICATES.has(operator)) {
    throw new Error(`${label}.operator is not recognized`);
  }

  const condition = {
    factId: requireNonEmptyString(value.factId, `${label}.factId`),
    operator,
  };

  if (operator === PREDICATE_EXISTS) {
    if (hasOwn(value, 'expected')) {
      throw new Error(`${label}.expected is not allowed for exists`);
    }
    return condition;
  }

  const expected = requireNonEmptyString(value.expected, `${label}.expected`);
  if (operator === PREDICATE_JSON_TYPE_IS && !JSON_TYPES.has(expected)) {
    throw new Error(`${label}.expected is not a recognized JSON type`);
  }
  if (operator === PREDICATE_EXACT_JSON) {
    try {
      JSON.parse(expected);
    } catch {
      throw new Error(`${label}.expected must be valid JSON for exact_json`);
    }
  }
  return { ...condition, expected };
}

function normalizeBranchRule(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, BRANCH_RULE_KEYS, label);
  if (!Array.isArray(value.conditions) || value.conditions.length === 0) {
    throw new Error(`${label}.conditions must be a non-empty array`);
  }
  return {
    branchId: requireNonEmptyString(value.branchId, `${label}.branchId`),
    title: requireNonEmptyString(value.title, `${label}.title`),
    description: requireNonEmptyString(
      value.description,
      `${label}.description`
    ),
    conditions: value.conditions
      .map((condition, index) =>
        normalizeCondition(condition, `${label}.conditions[${index}]`)
      )
      .sort((left, right) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right))
      ),
  };
}

function normalizeCheckRule(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, CHECK_RULE_KEYS, label);
  const distinguishesBranchIds = uniqueStrings(
    value.distinguishesBranchIds,
    `${label}.distinguishesBranchIds`,
    { allowEmpty: false }
  );
  const evidenceGapRefs = uniqueStrings(
    value.evidenceGapRefs,
    `${label}.evidenceGapRefs`
  );
  if (distinguishesBranchIds.length < 2 && evidenceGapRefs.length === 0) {
    throw new Error(
      `${label} must distinguish at least two branches or close a declared evidence gap`
    );
  }
  return {
    checkId: requireNonEmptyString(value.checkId, `${label}.checkId`),
    instruction: requireNonEmptyString(
      value.instruction,
      `${label}.instruction`
    ),
    distinguishesBranchIds,
    evidenceGapRefs,
  };
}

function knowledgeContent(value) {
  return {
    schemaVersion: value.schemaVersion,
    kind: value.kind,
    knowledgeId: value.knowledgeId,
    version: value.version,
    title: value.title,
    source: value.source,
    factRules: value.factRules,
    branchRules: value.branchRules,
    checkRules: value.checkRules,
  };
}

function knowledgeContentSha256(value) {
  return sha256(JSON.stringify(knowledgeContent(value)));
}

function normalizeKnowledgeRecord(
  value,
  label,
  { verifyApprovalDigest = true } = {}
) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, KNOWLEDGE_KEYS, label);
  if (value.schemaVersion !== DIAGNOSTIC_KNOWLEDGE_SCHEMA_VERSION) {
    throw new Error(
      `${label}.schemaVersion must be ${DIAGNOSTIC_KNOWLEDGE_SCHEMA_VERSION}`
    );
  }
  if (value.kind !== DIAGNOSTIC_KNOWLEDGE_KIND) {
    throw new Error(`${label}.kind must be ${DIAGNOSTIC_KNOWLEDGE_KIND}`);
  }
  if (!Array.isArray(value.factRules) || value.factRules.length === 0) {
    throw new Error(`${label}.factRules must be a non-empty array`);
  }
  if (!Array.isArray(value.branchRules) || value.branchRules.length === 0) {
    throw new Error(`${label}.branchRules must be a non-empty array`);
  }
  if (!Array.isArray(value.checkRules)) {
    throw new Error(`${label}.checkRules must be an array`);
  }

  const normalized = {
    schemaVersion: value.schemaVersion,
    kind: value.kind,
    knowledgeId: requireNonEmptyString(
      value.knowledgeId,
      `${label}.knowledgeId`
    ),
    version: requireNonEmptyString(value.version, `${label}.version`),
    title: requireNonEmptyString(value.title, `${label}.title`),
    source: normalizeKnowledgeSource(value.source, `${label}.source`),
    approval: normalizeKnowledgeApproval(
      value.approval,
      `${label}.approval`
    ),
    factRules: value.factRules
      .map((rule, index) =>
        normalizeFactRule(rule, `${label}.factRules[${index}]`)
      )
      .sort((left, right) => left.factId.localeCompare(right.factId)),
    branchRules: value.branchRules
      .map((rule, index) =>
        normalizeBranchRule(rule, `${label}.branchRules[${index}]`)
      )
      .sort((left, right) => left.branchId.localeCompare(right.branchId)),
    checkRules: value.checkRules
      .map((rule, index) =>
        normalizeCheckRule(rule, `${label}.checkRules[${index}]`)
      )
      .sort((left, right) => left.checkId.localeCompare(right.checkId)),
  };

  const factIds = new Set(normalized.factRules.map((rule) => rule.factId));
  if (factIds.size !== normalized.factRules.length) {
    throw new Error(`${label}.factRules contains duplicate factId values`);
  }
  const branchIds = new Set(
    normalized.branchRules.map((rule) => rule.branchId)
  );
  if (branchIds.size !== normalized.branchRules.length) {
    throw new Error(`${label}.branchRules contains duplicate branchId values`);
  }
  const checkIds = new Set(
    normalized.checkRules.map((rule) => rule.checkId)
  );
  if (checkIds.size !== normalized.checkRules.length) {
    throw new Error(`${label}.checkRules contains duplicate checkId values`);
  }

  for (const branch of normalized.branchRules) {
    for (const condition of branch.conditions) {
      if (!factIds.has(condition.factId)) {
        throw new Error(
          `${label} branch ${branch.branchId} references unknown fact ${condition.factId}`
        );
      }
    }
  }
  for (const check of normalized.checkRules) {
    for (const branchId of check.distinguishesBranchIds) {
      if (!branchIds.has(branchId)) {
        throw new Error(
          `${label} check ${check.checkId} references unknown branch ${branchId}`
        );
      }
    }
    const allowedGapRefs = new Set([
      GAP_SOURCE_COMPLETENESS,
      ...normalized.factRules.map((rule) => `fact:${rule.factId}`),
    ]);
    for (const gapRef of check.evidenceGapRefs) {
      if (!allowedGapRefs.has(gapRef)) {
        throw new Error(
          `${label} check ${check.checkId} references unknown evidence gap ${gapRef}`
        );
      }
    }
  }

  if (
    verifyApprovalDigest &&
    normalized.approval.approvedContentSha256 !==
      knowledgeContentSha256(normalized)
  ) {
    throw new Error(
      `${label}.approval.approvedContentSha256 must match the normalized diagnostic knowledge content`
    );
  }

  return normalized;
}

function normalizeKnowledgeRegistry(value) {
  if (!Array.isArray(value)) {
    throw new Error('approvedKnowledge must be an array');
  }
  const records = value
    .map((record, index) =>
      normalizeKnowledgeRecord(record, `approvedKnowledge[${index}]`)
    )
    .sort((left, right) => left.knowledgeId.localeCompare(right.knowledgeId));

  const unique = (items, key, label) => {
    const values = items.flatMap((item) => item[key].map((entry) => entry[label]));
    if (new Set(values).size !== values.length) {
      throw new Error(`approvedKnowledge contains duplicate ${label} values`);
    }
  };

  if (new Set(records.map((record) => record.knowledgeId)).size !== records.length) {
    throw new Error('approvedKnowledge contains duplicate knowledgeId values');
  }
  unique(records, 'factRules', 'factId');
  unique(records, 'branchRules', 'branchId');
  unique(records, 'checkRules', 'checkId');
  return records;
}

export function validateApprovedDiagnosticKnowledge(value) {
  return normalizeKnowledgeRecord(value, 'diagnostic knowledge');
}

// Governance tooling can use this deterministic digest before an approver
// records approvedContentSha256. The approval decision itself remains outside
// this module.
export function diagnosticKnowledgeContentSha256(value) {
  const normalized = normalizeKnowledgeRecord(
    value,
    'diagnostic knowledge',
    { verifyApprovalDigest: false }
  );
  return knowledgeContentSha256(normalized);
}

function indexJsonValues(text) {
  JSON.parse(text);
  let index = 0;
  const nodes = new Map();
  const ambiguousPrefixes = new Set();

  function skipWhitespace() {
    while (index < text.length && /\s/.test(text[index])) index += 1;
  }

  function readString() {
    const start = index;
    index += 1;
    while (index < text.length) {
      if (text[index] === '"') {
        index += 1;
        const exact = text.slice(start, index);
        return { exact, decoded: JSON.parse(exact) };
      }
      if (text[index] === '\\') index += 1;
      index += 1;
    }
    throw new Error('validated JSON string ended unexpectedly');
  }

  function record(path, node) {
    const pointer = jsonPointerFor(path);
    if (nodes.has(pointer)) ambiguousPrefixes.add(pointer);
    nodes.set(pointer, node);
  }

  function parseValue(path) {
    skipWhitespace();
    const start = index;
    const char = text[index];

    if (char === '{') {
      index += 1;
      skipWhitespace();
      const seenKeys = new Set();
      if (text[index] !== '}') {
        while (index < text.length) {
          const key = readString();
          const childPath = [...path, key.decoded];
          const childPointer = jsonPointerFor(childPath);
          if (seenKeys.has(key.decoded)) ambiguousPrefixes.add(childPointer);
          seenKeys.add(key.decoded);
          skipWhitespace();
          index += 1;
          parseValue(childPath);
          skipWhitespace();
          if (text[index] === '}') break;
          index += 1;
          skipWhitespace();
        }
      }
      index += 1;
      record(path, {
        jsonType: 'object',
        exact: text.slice(start, index),
        scalar: null,
      });
      return;
    }

    if (char === '[') {
      index += 1;
      skipWhitespace();
      let itemIndex = 0;
      if (text[index] !== ']') {
        while (index < text.length) {
          parseValue([...path, itemIndex]);
          itemIndex += 1;
          skipWhitespace();
          if (text[index] === ']') break;
          index += 1;
          skipWhitespace();
        }
      }
      index += 1;
      record(path, {
        jsonType: 'array',
        exact: text.slice(start, index),
        scalar: null,
      });
      return;
    }

    if (char === '"') {
      const string = readString();
      record(path, {
        jsonType: 'string',
        exact: string.exact,
        scalar: string.decoded,
      });
      return;
    }

    const primitive = text.slice(index).match(
      /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/
    );
    if (!primitive) {
      throw new Error('validated JSON value could not be indexed');
    }
    index += primitive[0].length;
    const jsonType =
      primitive[0] === 'null'
        ? 'null'
        : primitive[0] === 'true' || primitive[0] === 'false'
          ? 'boolean'
          : 'number';
    record(path, {
      jsonType,
      exact: primitive[0],
      scalar:
        jsonType === 'boolean'
          ? primitive[0] === 'true'
          : jsonType === 'null'
            ? null
            : primitive[0],
    });
  }

  parseValue([]);
  skipWhitespace();
  if (index !== text.length) {
    throw new Error('validated JSON contains trailing content');
  }
  return { nodes, ambiguousPrefixes };
}

function pointerTouchesPrefix(pointer, prefix) {
  if (pointer === prefix) return true;
  if (pointer === '' || prefix === '') return true;
  return pointer.startsWith(`${prefix}/`) || prefix.startsWith(`${pointer}/`);
}

function responseText(evidence, timeline) {
  const value = resolveResponseBodyValue(evidence, { timeline });
  if (evidence.representation.contentKind === CONTENT_KIND_JSON) {
    if (evidence.responseEvidenceRef.source === RESPONSE_BODY_SOURCE_EXTERNAL) {
      return value;
    }
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new Error('rerun Response Body is not a serializable JSON value');
    }
    return serialized;
  }
  if (typeof value !== 'string') {
    throw new Error('non-JSON Response Body representation must resolve to text');
  }
  return value;
}

function markerByteRanges(text) {
  const bytes = Buffer.from(text, 'utf8');
  const marker = Buffer.from(REDACTION_MARKER, 'utf8');
  const ranges = [];
  let from = 0;
  while (from <= bytes.length - marker.length) {
    const start = bytes.indexOf(marker, from);
    if (start === -1) break;
    ranges.push({ startByte: start, endByte: start + marker.length });
    from = start + marker.length;
  }
  return ranges;
}

function locatorTouchesRedaction(evidence, locator, text) {
  const redactions = evidence.representation.sanitization.redactions ?? [];
  if (locator.kind === LOCATOR_WHOLE_BODY) {
    return redactions.length > 0 || text.includes(REDACTION_MARKER);
  }
  if (locator.kind === LOCATOR_JSON_POINTER) {
    for (const redaction of redactions) {
      if (redaction.locator.kind === LOCATOR_WHOLE_BODY) return true;
      if (
        redaction.locator.kind === LOCATOR_JSON_POINTER &&
        pointerTouchesPrefix(locator.pointer, redaction.locator.pointer)
      ) {
        return true;
      }
    }
    return false;
  }
  return markerByteRanges(text).some(
    (range) =>
      locator.startByte < range.endByte && locator.endByte > range.startByte
  );
}

function factGap(rule, reason, evidence) {
  return {
    gapId: `fact:${rule.factId}`,
    factId: rule.factId,
    locator: cloneJson(rule.locator),
    reason,
    responseEvidenceRef: cloneJson(evidence.responseEvidenceRef),
  };
}

function factProvenance(evidence) {
  return {
    responseEvidenceRef: cloneJson(evidence.responseEvidenceRef),
    persistedRepresentation: {
      sha256: evidence.representation.persisted.sha256,
      bytes: evidence.representation.persisted.bytes,
      contentKind: evidence.representation.contentKind,
    },
    responseProvenance: cloneJson(evidence.provenance),
    sourceCompleteness: cloneJson(
      evidence.representation.truncation.sourceCompleteness
    ),
  };
}

function extractFact(rule, evidence, text, jsonIndex) {
  const locator = rule.locator;
  if (locatorTouchesRedaction(evidence, locator, text)) {
    return {
      fact: null,
      gap: factGap(rule, GAP_REASON_CONTENT_REDACTED, evidence),
    };
  }

  if (locator.kind === LOCATOR_JSON_POINTER) {
    if (evidence.representation.contentKind !== CONTENT_KIND_JSON) {
      return {
        fact: null,
        gap: factGap(rule, GAP_REASON_LOCATOR_NOT_APPLICABLE, evidence),
      };
    }
    assertValidResponseBodyLocator(evidence, locator);
    for (const prefix of jsonIndex.ambiguousPrefixes) {
      if (pointerTouchesPrefix(locator.pointer, prefix)) {
        return {
          fact: null,
          gap: factGap(
            rule,
            GAP_REASON_AMBIGUOUS_JSON_POINTER,
            evidence
          ),
        };
      }
    }
    const node = jsonIndex.nodes.get(locator.pointer);
    if (!node) {
      return {
        fact: null,
        gap: factGap(rule, GAP_REASON_LOCATOR_NOT_FOUND, evidence),
      };
    }
    if (node.exact.includes(REDACTION_MARKER)) {
      return {
        fact: null,
        gap: factGap(rule, GAP_REASON_CONTENT_REDACTED, evidence),
      };
    }
    return {
      gap: null,
      fact: {
        factId: rule.factId,
        locator: cloneJson(locator),
        observedValue: {
          kind: FACT_VALUE_JSON,
          jsonType: node.jsonType,
          exactJson: node.exact,
          scalar: node.scalar,
        },
        provenance: factProvenance(evidence),
      },
    };
  }

  if (locator.kind === LOCATOR_UTF8_BYTE_RANGE) {
    if (locator.endByte > evidence.representation.persisted.bytes) {
      return {
        fact: null,
        gap: factGap(rule, GAP_REASON_BYTE_RANGE_UNAVAILABLE, evidence),
      };
    }
    assertValidResponseBodyLocator(evidence, locator);
    const bytes = Buffer.from(text, 'utf8').subarray(
      locator.startByte,
      locator.endByte
    );
    let selected;
    try {
      selected = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error(
        `fact ${rule.factId} UTF-8 byte range splits a character boundary`
      );
    }
    if (selected.includes(REDACTION_MARKER)) {
      return {
        fact: null,
        gap: factGap(rule, GAP_REASON_CONTENT_REDACTED, evidence),
      };
    }
    return {
      gap: null,
      fact: {
        factId: rule.factId,
        locator: cloneJson(locator),
        observedValue: {
          kind: FACT_VALUE_TEXT,
          text: selected,
          utf8Bytes: bytes.length,
        },
        provenance: factProvenance(evidence),
      },
    };
  }

  assertValidResponseBodyLocator(evidence, locator);
  return {
    gap: null,
    fact: {
      factId: rule.factId,
      locator: cloneJson(locator),
      observedValue: {
        kind: FACT_VALUE_TEXT,
        text,
        utf8Bytes: Buffer.byteLength(text, 'utf8'),
      },
      provenance: factProvenance(evidence),
    },
  };
}

function observedText(observedValue) {
  if (observedValue.kind === FACT_VALUE_TEXT) return observedValue.text;
  if (observedValue.jsonType === 'string') return observedValue.scalar;
  if (observedValue.jsonType === 'boolean') {
    return String(observedValue.scalar);
  }
  if (observedValue.jsonType === 'null') return 'null';
  if (observedValue.jsonType === 'number') return observedValue.scalar;
  return observedValue.exactJson;
}

function conditionMatches(condition, fact) {
  if (!fact) return false;
  if (condition.operator === PREDICATE_EXISTS) return true;
  if (condition.operator === PREDICATE_TEXT_EQUALS) {
    return observedText(fact.observedValue) === condition.expected;
  }
  if (condition.operator === PREDICATE_TEXT_INCLUDES) {
    return observedText(fact.observedValue).includes(condition.expected);
  }
  if (condition.operator === PREDICATE_EXACT_JSON) {
    return (
      fact.observedValue.kind === FACT_VALUE_JSON &&
      fact.observedValue.exactJson === condition.expected
    );
  }
  return (
    fact.observedValue.kind === FACT_VALUE_JSON &&
    fact.observedValue.jsonType === condition.expected
  );
}

function evaluateBranchRule(rule, factById, actualGapIds) {
  const blockingGapIds = new Set();
  let resolvedConditionsMatch = true;

  for (const condition of rule.conditions) {
    const fact = factById.get(condition.factId);
    if (fact) {
      if (!conditionMatches(condition, fact)) {
        resolvedConditionsMatch = false;
      }
      continue;
    }

    const gapId = `fact:${condition.factId}`;
    if (actualGapIds.has(gapId)) {
      blockingGapIds.add(gapId);
    } else {
      resolvedConditionsMatch = false;
    }
  }

  return {
    open: resolvedConditionsMatch && blockingGapIds.size === 0,
    gapBlocked: resolvedConditionsMatch && blockingGapIds.size > 0,
    blockingGapIds,
  };
}

function knowledgeReference(record) {
  return {
    knowledgeId: record.knowledgeId,
    version: record.version,
    title: record.title,
    source: cloneJson(record.source),
    approval: cloneJson(record.approval),
  };
}

function completenessGap(evidence) {
  const completeness = evidence.representation.truncation.sourceCompleteness;
  if (completeness.status === SOURCE_COMPLETENESS_COMPLETE) return null;
  return {
    gapId: GAP_SOURCE_COMPLETENESS,
    factId: null,
    locator: { kind: LOCATOR_WHOLE_BODY },
    reason:
      completeness.status === SOURCE_COMPLETENESS_TRUNCATED
        ? GAP_REASON_SOURCE_REPORTED_TRUNCATED
        : GAP_REASON_SOURCE_COMPLETENESS_UNKNOWN,
    responseEvidenceRef: cloneJson(evidence.responseEvidenceRef),
  };
}

function claimBoundary() {
  return {
    explorationOnly: true,
    cseDeterminesRootCause: true,
    currentBehaviorEstablished: false,
    reproductionEstablished: false,
    faultEstablished: false,
    semanticCorrectnessEstablished: false,
    defectEstablished: false,
    workaroundProvided: false,
    resolutionCommitted: false,
  };
}

function buildRootCauseExplorerResult({
  responseBodyEvidence,
  timeline = null,
  approvedKnowledge = [],
}) {
  assertValidResponseBodyEvidence(responseBodyEvidence);
  const knowledge = normalizeKnowledgeRegistry(approvedKnowledge);
  const text = responseText(responseBodyEvidence, timeline);
  const jsonIndex =
    responseBodyEvidence.representation.contentKind === CONTENT_KIND_JSON
      ? indexJsonValues(text)
      : null;

  const observableFacts = [];
  const evidenceGaps = [];
  const sourceGap = completenessGap(responseBodyEvidence);
  if (sourceGap) evidenceGaps.push(sourceGap);

  for (const record of knowledge) {
    for (const rule of record.factRules) {
      const extracted = extractFact(
        rule,
        responseBodyEvidence,
        text,
        jsonIndex
      );
      if (extracted.fact) observableFacts.push(extracted.fact);
      if (extracted.gap) evidenceGaps.push(extracted.gap);
    }
  }

  observableFacts.sort((left, right) => left.factId.localeCompare(right.factId));
  evidenceGaps.sort((left, right) => left.gapId.localeCompare(right.gapId));
  const factById = new Map(
    observableFacts.map((fact) => [fact.factId, fact])
  );
  const actualGapIds = new Set(evidenceGaps.map((gap) => gap.gapId));
  const branchEvaluationById = new Map();

  const diagnosticBranches = [];
  for (const record of knowledge) {
    for (const rule of record.branchRules) {
      const evaluation = evaluateBranchRule(rule, factById, actualGapIds);
      branchEvaluationById.set(rule.branchId, evaluation);
      if (!evaluation.open) {
        continue;
      }
      diagnosticBranches.push({
        branchId: rule.branchId,
        title: rule.title,
        description: rule.description,
        observableFactRefs: [
          ...new Set(rule.conditions.map((condition) => condition.factId)),
        ].sort(),
        diagnosticKnowledgeRefs: [record.knowledgeId],
      });
    }
  }
  diagnosticBranches.sort((left, right) =>
    left.branchId.localeCompare(right.branchId)
  );

  const openBranchIds = new Set(
    diagnosticBranches.map((branch) => branch.branchId)
  );
  const discriminatingChecks = [];
  for (const record of knowledge) {
    for (const rule of record.checkRules) {
      const branchEvaluations = rule.distinguishesBranchIds.map((branchId) =>
        branchEvaluationById.get(branchId)
      );
      const allNamedBranchesOpen = rule.distinguishesBranchIds.every(
        (branchId) => openBranchIds.has(branchId)
      );
      const openBranchDiscrimination =
        rule.distinguishesBranchIds.length >= 2 && allNamedBranchesOpen;

      const branchRequiredGapIds = new Set(
        branchEvaluations.flatMap((evaluation) => [
          ...evaluation.blockingGapIds,
        ])
      );
      const actualEvidenceGapRefs = rule.evidenceGapRefs.filter(
        (gapId) =>
          actualGapIds.has(gapId) &&
          (gapId === GAP_SOURCE_COMPLETENESS ||
            branchRequiredGapIds.has(gapId))
      );
      const declaredActualGapIds = new Set(actualEvidenceGapRefs);
      const gapClosing =
        actualEvidenceGapRefs.length > 0 &&
        branchEvaluations.every(
          (evaluation) =>
            evaluation.open ||
            (evaluation.gapBlocked &&
              [...evaluation.blockingGapIds].some((gapId) =>
                declaredActualGapIds.has(gapId)
              ))
        );

      if (!openBranchDiscrimination && !gapClosing) {
        continue;
      }
      discriminatingChecks.push({
        checkId: rule.checkId,
        instruction: rule.instruction,
        distinguishesBranchIds: cloneJson(rule.distinguishesBranchIds),
        support: {
          diagnosticKnowledgeRefs: [record.knowledgeId],
          evidenceGapRefs: actualEvidenceGapRefs,
        },
      });
    }
  }
  discriminatingChecks.sort((left, right) =>
    left.checkId.localeCompare(right.checkId)
  );

  return {
    schemaVersion: ROOT_CAUSE_EXPLORER_SCHEMA_VERSION,
    kind: ROOT_CAUSE_EXPLORER_RESULT_KIND,
    outcome:
      diagnosticBranches.length > 0
        ? OUTCOME_BRANCHES_IDENTIFIED
        : OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE,
    responseEvidenceRef: cloneJson(
      responseBodyEvidence.responseEvidenceRef
    ),
    observableFacts,
    evidenceGaps,
    diagnosticKnowledge: knowledge.map(knowledgeReference),
    diagnosticBranches,
    discriminatingChecks,
    claimBoundary: claimBoundary(),
  };
}

export function exploreRootCause(options) {
  return buildRootCauseExplorerResult(options);
}

// Replay validation requires the original Response Body evidence, its Timeline
// when it is a rerun reference, and the approved knowledge registry. The whole
// expected result is recomputed, so persisted facts, branches, checks, gaps,
// knowledge provenance, and claim boundaries cannot be edited independently.
export function assertValidRootCauseExplorerResult(value, options) {
  assertPlainObject(value, 'Root Cause Explorer result');
  assertAllowedKeys(value, RESULT_KEYS, 'Root Cause Explorer result');
  if (value.schemaVersion !== ROOT_CAUSE_EXPLORER_SCHEMA_VERSION) {
    throw new Error(
      `Root Cause Explorer result.schemaVersion must be ${ROOT_CAUSE_EXPLORER_SCHEMA_VERSION}`
    );
  }
  if (value.kind !== ROOT_CAUSE_EXPLORER_RESULT_KIND) {
    throw new Error(
      `Root Cause Explorer result.kind must be ${ROOT_CAUSE_EXPLORER_RESULT_KIND}`
    );
  }
  if (!OUTCOMES.has(value.outcome)) {
    throw new Error('Root Cause Explorer result.outcome is not recognized');
  }

  const expected = buildRootCauseExplorerResult(options);
  if (!isDeepStrictEqual(value, expected)) {
    throw new Error(
      'Root Cause Explorer result does not match recomputed response evidence and approved diagnostic knowledge'
    );
  }
  return value;
}
