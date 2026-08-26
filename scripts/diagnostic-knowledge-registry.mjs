// scripts/diagnostic-knowledge-registry.mjs
//
// Repository-owned trust boundary for Root Cause Explorer diagnostic knowledge.
//
// The committed registry file is the runtime trust root. This module validates
// authorized approvers, exact trusted sources, authorization windows, terminal
// lifecycle decisions, compiled-content digests, and the whole-registry digest.
// Repository-owned source bytes are verified beneath one fixed root. Registry
// authoring has no free-text branch descriptions or check instructions. Those
// values are generated from fixed diagnostic templates before the existing
// Slice 9 validator receives them.
//
// This module does not collect Response Body evidence, run Root Cause Explorer,
// append a Timeline step, persist an investigation, or unlock Guided Intake.

import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIAGNOSTIC_KNOWLEDGE_APPROVED,
  DIAGNOSTIC_KNOWLEDGE_DECISION_SOURCE,
  DIAGNOSTIC_KNOWLEDGE_KIND,
  GAP_SOURCE_COMPLETENESS,
  KNOWLEDGE_SOURCE_APPROVED_REFERENCE,
  KNOWLEDGE_SOURCE_APPROVED_RULE,
  KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION,
  diagnosticKnowledgeContentSha256,
  validateApprovedDiagnosticKnowledge,
} from './root-cause-explorer.mjs';

export const REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_SCHEMA_VERSION = 1;
export const REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_KIND =
  'repository_diagnostic_knowledge_registry';
export const REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID =
  'supportloop_repository_diagnostic_knowledge';

export const DIAGNOSTIC_KNOWLEDGE_APPROVER_AUTHORITY =
  'diagnostic_knowledge_approver';

export const KNOWLEDGE_LIFECYCLE_ACTIVE = 'active';
export const KNOWLEDGE_RECORD_RETIRED = 'retired';
export const KNOWLEDGE_RECORD_REVOKED = 'revoked';

export const KNOWLEDGE_RETIREMENT_SUPERSEDED = 'superseded';
export const KNOWLEDGE_RETIREMENT_OBSOLETE = 'obsolete';
export const KNOWLEDGE_REVOCATION_SOURCE_WITHDRAWN = 'source_withdrawn';
export const KNOWLEDGE_REVOCATION_CONTENT_INVALIDATED =
  'content_invalidated';
export const KNOWLEDGE_REVOCATION_APPROVAL_WITHDRAWN =
  'approval_withdrawn';

export const BRANCH_TEMPLATE_AUTHENTICATION_OR_AUTHORIZATION =
  'authentication_or_authorization';
export const BRANCH_TEMPLATE_REQUEST_VALIDATION_OR_PARAMETER =
  'request_validation_or_parameter';
export const BRANCH_TEMPLATE_UPSTREAM_SERVICE_OR_DEPENDENCY =
  'upstream_service_or_dependency';
export const BRANCH_TEMPLATE_RESPONSE_DATA_OR_SHAPE =
  'response_data_or_shape';

export const CHECK_TEMPLATE_COMPARE_NAMED_BRANCHES =
  'compare_named_branches';
export const CHECK_TEMPLATE_CAPTURE_BRANCH_FACTS =
  'capture_branch_facts';
export const CHECK_TEMPLATE_CAPTURE_COMPLETE_RESPONSE =
  'capture_complete_response';

const REPOSITORY_REGISTRY_URL = new URL(
  '../knowledge/diagnostic-knowledge-registry.json',
  import.meta.url
);
const REPOSITORY_SOURCE_ROOT_URL = new URL(
  '../knowledge/sources/',
  import.meta.url
);
const REPOSITORY_SOURCE_REFERENCE_PREFIX = 'repo://knowledge/sources/';

const REGISTRY_KEYS = [
  'schemaVersion',
  'kind',
  'registryId',
  'registryVersion',
  'governance',
  'records',
  'lifecycle',
  'registryContentSha256',
];
const GOVERNANCE_KEYS = ['policyVersion', 'approvers', 'sources'];
const APPROVER_KEYS = [
  'approverId',
  'authority',
  'authorizedFrom',
  'authorizedUntil',
];
const SOURCE_KEYS = [
  'sourceId',
  'kind',
  'reference',
  'sha256',
  'trustedFrom',
  'trustedUntil',
];
const RECORD_KEYS = [
  'knowledgeId',
  'version',
  'sourceId',
  'approval',
  'factRules',
  'branchRules',
  'checkRules',
];
const APPROVAL_KEYS = [
  'approvedBy',
  'approvedAt',
  'approvedContentSha256',
];
const FACT_RULE_KEYS = ['factId', 'locator'];
const BRANCH_RULE_KEYS = ['branchId', 'template', 'conditions'];
const CONDITION_KEYS = ['factId', 'operator', 'expected'];
const CHECK_RULE_KEYS = [
  'checkId',
  'template',
  'distinguishesBranchIds',
  'evidenceGapRefs',
];
const LIFECYCLE_KEYS = [
  'knowledgeId',
  'version',
  'state',
  'reason',
  'decidedBy',
  'decidedAt',
];
const KNOWLEDGE_VERSION_SELECTOR_KEYS = ['knowledgeId', 'version'];

const SOURCE_KINDS = new Set([
  KNOWLEDGE_SOURCE_APPROVED_RULE,
  KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION,
  KNOWLEDGE_SOURCE_APPROVED_REFERENCE,
]);
const TERMINAL_STATES = new Set([
  KNOWLEDGE_RECORD_RETIRED,
  KNOWLEDGE_RECORD_REVOKED,
]);
const RETIREMENT_REASONS = new Set([
  KNOWLEDGE_RETIREMENT_SUPERSEDED,
  KNOWLEDGE_RETIREMENT_OBSOLETE,
]);
const REVOCATION_REASONS = new Set([
  KNOWLEDGE_REVOCATION_SOURCE_WITHDRAWN,
  KNOWLEDGE_REVOCATION_CONTENT_INVALIDATED,
  KNOWLEDGE_REVOCATION_APPROVAL_WITHDRAWN,
]);
const BRANCH_TEMPLATES = new Set([
  BRANCH_TEMPLATE_AUTHENTICATION_OR_AUTHORIZATION,
  BRANCH_TEMPLATE_REQUEST_VALIDATION_OR_PARAMETER,
  BRANCH_TEMPLATE_UPSTREAM_SERVICE_OR_DEPENDENCY,
  BRANCH_TEMPLATE_RESPONSE_DATA_OR_SHAPE,
]);
const CHECK_TEMPLATES = new Set([
  CHECK_TEMPLATE_COMPARE_NAMED_BRANCHES,
  CHECK_TEMPLATE_CAPTURE_BRANCH_FACTS,
  CHECK_TEMPLATE_CAPTURE_COMPLETE_RESPONSE,
]);

const OPAQUE_ID_PATTERN = /^[a-z]+_[0-9a-f]{16}$/;
const VERSION_PATTERN = /^[1-9][0-9]*$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const FIXED_KNOWLEDGE_TITLE = 'Repository-governed diagnostic knowledge';
const BRANCH_PRESENTATION = Object.freeze({
  [BRANCH_TEMPLATE_AUTHENTICATION_OR_AUTHORIZATION]: Object.freeze({
    title: 'Authentication or authorization branch',
    description:
      'The observed response facts support investigating an authentication or authorization condition.',
  }),
  [BRANCH_TEMPLATE_REQUEST_VALIDATION_OR_PARAMETER]: Object.freeze({
    title: 'Request validation or parameter branch',
    description:
      'The observed response facts support investigating request validation or parameter handling.',
  }),
  [BRANCH_TEMPLATE_UPSTREAM_SERVICE_OR_DEPENDENCY]: Object.freeze({
    title: 'Upstream service or dependency branch',
    description:
      'The observed response facts support investigating an upstream service or dependency condition.',
  }),
  [BRANCH_TEMPLATE_RESPONSE_DATA_OR_SHAPE]: Object.freeze({
    title: 'Response data or shape branch',
    description:
      'The observed response facts support investigating a response data or shape condition.',
  }),
});
const CHECK_INSTRUCTIONS = Object.freeze({
  [CHECK_TEMPLATE_COMPARE_NAMED_BRANCHES]:
    'Compare the response facts associated with the named diagnostic branches.',
  [CHECK_TEMPLATE_CAPTURE_BRANCH_FACTS]:
    "Obtain the missing response facts required by the named diagnostic branches while preserving the response evidence's existing request-binding provenance.",
  [CHECK_TEMPLATE_CAPTURE_COMPLETE_RESPONSE]:
    "Obtain a complete response body while preserving the response evidence's existing request-binding provenance.",
});

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a plain object`);
  }
}

function assertAllowedKeys(value, allowed, label) {
  const unsupported = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unsupported.length > 0) {
    throw new Error(
      `${label} has unsupported field(s): ${unsupported.sort().join(', ')}`
    );
  }
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function requireVersion(value, label) {
  const version = requireNonEmptyString(value, label);
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`${label} must be a positive integer string`);
  }
  return version;
}

function requireOpaqueId(value, prefix, label) {
  const id = requireNonEmptyString(value, label);
  if (!OPAQUE_ID_PATTERN.test(id) || !id.startsWith(`${prefix}_`)) {
    throw new Error(`${label} must be an opaque ${prefix}_ identifier`);
  }
  return id;
}

function requireSha256(value, label) {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function requireTimestamp(value, label) {
  const timestamp = requireNonEmptyString(value, label);
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== timestamp) {
    throw new Error(`${label} must be a canonical ISO-8601 timestamp`);
  }
  return timestamp;
}

function requireOptionalTimestamp(value, label) {
  if (value === null) return null;
  return requireTimestamp(value, label);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreezeJson(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  for (const nested of Object.values(value)) {
    deepFreezeJson(nested);
  }
  return Object.freeze(value);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function uniqueSortedStrings(value, label, { allowEmpty = true } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(
      `${label} must be ${allowEmpty ? 'an' : 'a non-empty'} array`
    );
  }
  const normalized = value.map((entry, index) =>
    requireNonEmptyString(entry, `${label}[${index}]`)
  );
  if (new Set(normalized).size !== normalized.length) {
    throw new Error(`${label} must not contain duplicates`);
  }
  return normalized.sort();
}

function assertUnique(items, field, label) {
  const values = items.map((item) => item[field]);
  if (new Set(values).size !== values.length) {
    throw new Error(`${label} contains duplicate ${field} values`);
  }
}

function assertWindow(start, end, label) {
  if (end !== null && Date.parse(end) <= Date.parse(start)) {
    throw new Error(`${label} end must be later than its start`);
  }
}

function timestampWithin(timestamp, start, end) {
  const value = Date.parse(timestamp);
  return value >= Date.parse(start) && (end === null || value < Date.parse(end));
}

function normalizeApprover(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, APPROVER_KEYS, label);
  const normalized = {
    approverId: requireOpaqueId(
      value.approverId,
      'approver',
      `${label}.approverId`
    ),
    authority: requireNonEmptyString(value.authority, `${label}.authority`),
    authorizedFrom: requireTimestamp(
      value.authorizedFrom,
      `${label}.authorizedFrom`
    ),
    authorizedUntil: requireOptionalTimestamp(
      value.authorizedUntil,
      `${label}.authorizedUntil`
    ),
  };
  if (normalized.authority !== DIAGNOSTIC_KNOWLEDGE_APPROVER_AUTHORITY) {
    throw new Error(
      `${label}.authority must be ${DIAGNOSTIC_KNOWLEDGE_APPROVER_AUTHORITY}`
    );
  }
  assertWindow(
    normalized.authorizedFrom,
    normalized.authorizedUntil,
    `${label} authorization window`
  );
  return normalized;
}

function normalizeHttpsReference(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be an absolute HTTPS URL`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new Error(`${label} must be an absolute HTTPS URL without userinfo`);
  }
  return value;
}

function normalizeSourceReference(kind, value, label) {
  const reference = requireNonEmptyString(value, label);
  if (kind === KNOWLEDGE_SOURCE_APPROVED_RULE) {
    if (!/^repo:\/\/knowledge\/sources\/[a-z0-9/_-]+\.(?:json|md|txt)$/.test(reference)) {
      throw new Error(
        `${label} must be a repo://knowledge/sources/ reference for an approved rule`
      );
    }
    return reference;
  }
  return normalizeHttpsReference(reference, label);
}

function normalizeSource(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, SOURCE_KEYS, label);
  const kind = requireNonEmptyString(value.kind, `${label}.kind`);
  if (!SOURCE_KINDS.has(kind)) {
    throw new Error(`${label}.kind is not recognized`);
  }
  const normalized = {
    sourceId: requireOpaqueId(value.sourceId, 'source', `${label}.sourceId`),
    kind,
    reference: normalizeSourceReference(
      kind,
      value.reference,
      `${label}.reference`
    ),
    sha256: requireSha256(value.sha256, `${label}.sha256`),
    trustedFrom: requireTimestamp(value.trustedFrom, `${label}.trustedFrom`),
    trustedUntil: requireOptionalTimestamp(
      value.trustedUntil,
      `${label}.trustedUntil`
    ),
  };
  assertWindow(
    normalized.trustedFrom,
    normalized.trustedUntil,
    `${label} trust window`
  );
  return normalized;
}

function normalizeFactRule(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, FACT_RULE_KEYS, label);
  assertPlainObject(value.locator, `${label}.locator`);
  return {
    factId: requireOpaqueId(value.factId, 'fact', `${label}.factId`),
    locator: cloneJson(value.locator),
  };
}

function normalizeCondition(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, CONDITION_KEYS, label);
  const normalized = {
    factId: requireOpaqueId(value.factId, 'fact', `${label}.factId`),
    operator: requireNonEmptyString(value.operator, `${label}.operator`),
  };
  if (hasOwn(value, 'expected')) normalized.expected = cloneJson(value.expected);
  return normalized;
}

function normalizeBranchRule(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, BRANCH_RULE_KEYS, label);
  const template = requireNonEmptyString(value.template, `${label}.template`);
  if (!BRANCH_TEMPLATES.has(template)) {
    throw new Error(`${label}.template is not recognized`);
  }
  if (!Array.isArray(value.conditions) || value.conditions.length === 0) {
    throw new Error(`${label}.conditions must be a non-empty array`);
  }
  return {
    branchId: requireOpaqueId(value.branchId, 'branch', `${label}.branchId`),
    template,
    conditions: value.conditions
      .map((condition, index) =>
        normalizeCondition(condition, `${label}.conditions[${index}]`)
      )
      .sort((left, right) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right))
      ),
  };
}

function normalizeCheckRule(value, label, branchById) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, CHECK_RULE_KEYS, label);
  const template = requireNonEmptyString(value.template, `${label}.template`);
  if (!CHECK_TEMPLATES.has(template)) {
    throw new Error(`${label}.template is not recognized`);
  }
  const distinguishesBranchIds = uniqueSortedStrings(
    value.distinguishesBranchIds,
    `${label}.distinguishesBranchIds`,
    { allowEmpty: false }
  );
  for (const branchId of distinguishesBranchIds) {
    requireOpaqueId(branchId, 'branch', `${label}.distinguishesBranchIds`);
    if (!branchById.has(branchId)) {
      throw new Error(`${label} references unknown branch ${branchId}`);
    }
  }
  const evidenceGapRefs = uniqueSortedStrings(
    value.evidenceGapRefs,
    `${label}.evidenceGapRefs`
  );

  if (template === CHECK_TEMPLATE_COMPARE_NAMED_BRANCHES) {
    if (distinguishesBranchIds.length < 2 || evidenceGapRefs.length !== 0) {
      throw new Error(
        `${label} compare_named_branches requires at least two branches and no evidence gaps`
      );
    }
  }

  if (template === CHECK_TEMPLATE_CAPTURE_COMPLETE_RESPONSE) {
    if (
      evidenceGapRefs.length !== 1 ||
      evidenceGapRefs[0] !== GAP_SOURCE_COMPLETENESS
    ) {
      throw new Error(
        `${label} capture_complete_response requires only the source completeness gap`
      );
    }
  }

  if (template === CHECK_TEMPLATE_CAPTURE_BRANCH_FACTS) {
    if (evidenceGapRefs.length === 0) {
      throw new Error(
        `${label} capture_branch_facts requires at least one fact evidence gap`
      );
    }
    const relevantFactIds = new Set(
      distinguishesBranchIds.flatMap((branchId) =>
        branchById.get(branchId).conditions.map((condition) => condition.factId)
      )
    );
    for (const gapRef of evidenceGapRefs) {
      if (!gapRef.startsWith('fact:')) {
        throw new Error(
          `${label} capture_branch_facts accepts only fact evidence gaps`
        );
      }
      const factId = gapRef.slice('fact:'.length);
      requireOpaqueId(factId, 'fact', `${label}.evidenceGapRefs`);
      if (!relevantFactIds.has(factId)) {
        throw new Error(
          `${label} evidence gap ${gapRef} is unrelated to its named branches`
        );
      }
    }
  }

  return {
    checkId: requireOpaqueId(value.checkId, 'check', `${label}.checkId`),
    template,
    distinguishesBranchIds,
    evidenceGapRefs,
  };
}

function normalizeApproval(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, APPROVAL_KEYS, label);
  return {
    approvedBy: requireOpaqueId(
      value.approvedBy,
      'approver',
      `${label}.approvedBy`
    ),
    approvedAt: requireTimestamp(value.approvedAt, `${label}.approvedAt`),
    approvedContentSha256: requireSha256(
      value.approvedContentSha256,
      `${label}.approvedContentSha256`
    ),
  };
}

function normalizeRecord(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, RECORD_KEYS, label);
  if (!Array.isArray(value.factRules) || value.factRules.length === 0) {
    throw new Error(`${label}.factRules must be a non-empty array`);
  }
  if (!Array.isArray(value.branchRules) || value.branchRules.length === 0) {
    throw new Error(`${label}.branchRules must be a non-empty array`);
  }
  if (!Array.isArray(value.checkRules)) {
    throw new Error(`${label}.checkRules must be an array`);
  }

  const factRules = value.factRules
    .map((rule, index) =>
      normalizeFactRule(rule, `${label}.factRules[${index}]`)
    )
    .sort((left, right) => left.factId.localeCompare(right.factId));
  assertUnique(factRules, 'factId', `${label}.factRules`);

  const branchRules = value.branchRules
    .map((rule, index) =>
      normalizeBranchRule(rule, `${label}.branchRules[${index}]`)
    )
    .sort((left, right) => left.branchId.localeCompare(right.branchId));
  assertUnique(branchRules, 'branchId', `${label}.branchRules`);

  const factIds = new Set(factRules.map((rule) => rule.factId));
  for (const branch of branchRules) {
    for (const condition of branch.conditions) {
      if (!factIds.has(condition.factId)) {
        throw new Error(
          `${label} branch ${branch.branchId} references unknown fact ${condition.factId}`
        );
      }
    }
  }

  const branchById = new Map(
    branchRules.map((branch) => [branch.branchId, branch])
  );
  const checkRules = value.checkRules
    .map((rule, index) =>
      normalizeCheckRule(
        rule,
        `${label}.checkRules[${index}]`,
        branchById
      )
    )
    .sort((left, right) => left.checkId.localeCompare(right.checkId));
  assertUnique(checkRules, 'checkId', `${label}.checkRules`);

  const normalized = {
    knowledgeId: requireOpaqueId(
      value.knowledgeId,
      'knowledge',
      `${label}.knowledgeId`
    ),
    version: requireVersion(value.version, `${label}.version`),
    sourceId: requireOpaqueId(value.sourceId, 'source', `${label}.sourceId`),
    approval: normalizeApproval(value.approval, `${label}.approval`),
    factRules,
    branchRules,
    checkRules,
  };
  return normalized;
}

function normalizeLifecycleDecision(value, label) {
  assertPlainObject(value, label);
  assertAllowedKeys(value, LIFECYCLE_KEYS, label);
  const state = requireNonEmptyString(value.state, `${label}.state`);
  if (!TERMINAL_STATES.has(state)) {
    throw new Error(`${label}.state must be retired or revoked`);
  }
  const reason = requireNonEmptyString(value.reason, `${label}.reason`);
  const allowedReasons =
    state === KNOWLEDGE_RECORD_RETIRED
      ? RETIREMENT_REASONS
      : REVOCATION_REASONS;
  if (!allowedReasons.has(reason)) {
    throw new Error(`${label}.reason is not valid for ${state}`);
  }
  return {
    knowledgeId: requireOpaqueId(
      value.knowledgeId,
      'knowledge',
      `${label}.knowledgeId`
    ),
    version: requireVersion(value.version, `${label}.version`),
    state,
    reason,
    decidedBy: requireOpaqueId(
      value.decidedBy,
      'approver',
      `${label}.decidedBy`
    ),
    decidedAt: requireTimestamp(value.decidedAt, `${label}.decidedAt`),
  };
}

function compileRecord(record, approverById, sourceById, label) {
  const approver = approverById.get(record.approval.approvedBy);
  if (!approver) {
    throw new Error(
      `${label} references unauthorized approver ${record.approval.approvedBy}`
    );
  }
  const source = sourceById.get(record.sourceId);
  if (!source) {
    throw new Error(`${label} references untrusted source ${record.sourceId}`);
  }
  if (
    !timestampWithin(
      record.approval.approvedAt,
      approver.authorizedFrom,
      approver.authorizedUntil
    )
  ) {
    throw new Error(`${label} approval is outside the approver authorization window`);
  }
  if (
    !timestampWithin(
      record.approval.approvedAt,
      source.trustedFrom,
      source.trustedUntil
    )
  ) {
    throw new Error(`${label} approval is outside the source trust window`);
  }

  return {
    schemaVersion: 1,
    kind: DIAGNOSTIC_KNOWLEDGE_KIND,
    knowledgeId: record.knowledgeId,
    version: record.version,
    title: FIXED_KNOWLEDGE_TITLE,
    source: {
      kind: source.kind,
      reference: source.reference,
      sha256: source.sha256,
    },
    approval: {
      status: DIAGNOSTIC_KNOWLEDGE_APPROVED,
      decisionSource: DIAGNOSTIC_KNOWLEDGE_DECISION_SOURCE,
      approvedBy: record.approval.approvedBy,
      approvedAt: record.approval.approvedAt,
      approvedContentSha256: record.approval.approvedContentSha256,
    },
    factRules: cloneJson(record.factRules),
    branchRules: record.branchRules.map((branch) => {
      const presentation = BRANCH_PRESENTATION[branch.template];
      return {
        branchId: branch.branchId,
        title: presentation.title,
        description: presentation.description,
        conditions: cloneJson(branch.conditions),
      };
    }),
    checkRules: record.checkRules.map((check) => ({
      checkId: check.checkId,
      instruction: CHECK_INSTRUCTIONS[check.template],
      distinguishesBranchIds: cloneJson(check.distinguishesBranchIds),
      evidenceGapRefs: cloneJson(check.evidenceGapRefs),
    })),
  };
}

function registryContent(normalized) {
  return {
    schemaVersion: normalized.schemaVersion,
    kind: normalized.kind,
    registryId: normalized.registryId,
    registryVersion: normalized.registryVersion,
    governance: normalized.governance,
    records: normalized.records,
    lifecycle: normalized.lifecycle,
  };
}

function registryContentSha256(normalized) {
  return sha256(JSON.stringify(registryContent(normalized)));
}

function pathIsWithin(rootPath, candidatePath) {
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
  return candidatePath.startsWith(prefix);
}

function verifyRepositoryOwnedSources(normalized, sourceRootUrl) {
  const repositorySources = normalized.governance.sources.filter(
    (source) => source.kind === KNOWLEDGE_SOURCE_APPROVED_RULE
  );
  if (repositorySources.length === 0) return;

  let rootPath;
  let rootRealPath;
  try {
    rootPath = fileURLToPath(sourceRootUrl);
    const rootMetadata = lstatSync(rootPath);
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
      throw new Error('source root is not a real directory');
    }
    rootRealPath = realpathSync(rootPath);
  } catch (error) {
    throw new Error(
      `repository diagnostic knowledge source root is unavailable: ${error.message}`
    );
  }

  for (const source of repositorySources) {
    const relativePath = source.reference.slice(
      REPOSITORY_SOURCE_REFERENCE_PREFIX.length
    );
    const candidatePath = resolve(rootRealPath, relativePath);
    if (!pathIsWithin(rootRealPath, candidatePath)) {
      throw new Error(
        `repository diagnostic knowledge source ${source.sourceId} escapes the fixed source root`
      );
    }

    let candidateRealPath;
    let bytes;
    try {
      const metadata = lstatSync(candidatePath);
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new Error('referenced path is not a regular file');
      }
      candidateRealPath = realpathSync(candidatePath);
      if (!pathIsWithin(rootRealPath, candidateRealPath)) {
        throw new Error('referenced file resolves outside the source root');
      }
      bytes = readFileSync(candidateRealPath);
    } catch (error) {
      throw new Error(
        `repository diagnostic knowledge source ${source.sourceId} could not be verified: ${error.message}`
      );
    }

    const actualSha256 = sha256(bytes);
    if (actualSha256 !== source.sha256) {
      throw new Error(
        `repository diagnostic knowledge source ${source.sourceId} SHA-256 does not match its repository bytes`
      );
    }
  }
}

function normalizeRegistry(
  value,
  { verifyApprovalDigests = true, verifyRegistryDigest = true } = {}
) {
  assertPlainObject(value, 'diagnostic knowledge registry');
  assertAllowedKeys(value, REGISTRY_KEYS, 'diagnostic knowledge registry');
  if (
    value.schemaVersion !==
    REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_SCHEMA_VERSION
  ) {
    throw new Error(
      `diagnostic knowledge registry.schemaVersion must be ${REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_SCHEMA_VERSION}`
    );
  }
  if (value.kind !== REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_KIND) {
    throw new Error(
      `diagnostic knowledge registry.kind must be ${REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_KIND}`
    );
  }
  if (value.registryId !== REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID) {
    throw new Error(
      `diagnostic knowledge registry.registryId must be ${REPOSITORY_DIAGNOSTIC_KNOWLEDGE_REGISTRY_ID}`
    );
  }
  assertPlainObject(value.governance, 'diagnostic knowledge registry.governance');
  assertAllowedKeys(
    value.governance,
    GOVERNANCE_KEYS,
    'diagnostic knowledge registry.governance'
  );
  if (!Array.isArray(value.governance.approvers)) {
    throw new Error('diagnostic knowledge registry.governance.approvers must be an array');
  }
  if (!Array.isArray(value.governance.sources)) {
    throw new Error('diagnostic knowledge registry.governance.sources must be an array');
  }
  if (!Array.isArray(value.records)) {
    throw new Error('diagnostic knowledge registry.records must be an array');
  }
  if (!Array.isArray(value.lifecycle)) {
    throw new Error('diagnostic knowledge registry.lifecycle must be an array');
  }

  const approvers = value.governance.approvers
    .map((approver, index) =>
      normalizeApprover(
        approver,
        `diagnostic knowledge registry.governance.approvers[${index}]`
      )
    )
    .sort((left, right) => left.approverId.localeCompare(right.approverId));
  assertUnique(
    approvers,
    'approverId',
    'diagnostic knowledge registry.governance.approvers'
  );

  const sources = value.governance.sources
    .map((source, index) =>
      normalizeSource(
        source,
        `diagnostic knowledge registry.governance.sources[${index}]`
      )
    )
    .sort((left, right) => left.sourceId.localeCompare(right.sourceId));
  assertUnique(
    sources,
    'sourceId',
    'diagnostic knowledge registry.governance.sources'
  );

  const records = value.records
    .map((record, index) =>
      normalizeRecord(record, `diagnostic knowledge registry.records[${index}]`)
    )
    .sort((left, right) =>
      `${left.knowledgeId}:${left.version}`.localeCompare(
        `${right.knowledgeId}:${right.version}`
      )
    );
  const recordKeys = records.map(
    (record) => `${record.knowledgeId}:${record.version}`
  );
  if (new Set(recordKeys).size !== recordKeys.length) {
    throw new Error(
      'diagnostic knowledge registry.records contains duplicate knowledge ID and version pairs'
    );
  }

  const lifecycle = value.lifecycle
    .map((decision, index) =>
      normalizeLifecycleDecision(
        decision,
        `diagnostic knowledge registry.lifecycle[${index}]`
      )
    )
    .sort((left, right) =>
      `${left.knowledgeId}:${left.version}`.localeCompare(
        `${right.knowledgeId}:${right.version}`
      )
    );
  const lifecycleKeys = lifecycle.map(
    (decision) => `${decision.knowledgeId}:${decision.version}`
  );
  if (new Set(lifecycleKeys).size !== lifecycleKeys.length) {
    throw new Error(
      'diagnostic knowledge registry.lifecycle contains more than one terminal decision for a knowledge version'
    );
  }

  const normalized = {
    schemaVersion: value.schemaVersion,
    kind: value.kind,
    registryId: value.registryId,
    registryVersion: requireVersion(
      value.registryVersion,
      'diagnostic knowledge registry.registryVersion'
    ),
    governance: {
      policyVersion: requireVersion(
        value.governance.policyVersion,
        'diagnostic knowledge registry.governance.policyVersion'
      ),
      approvers,
      sources,
    },
    records,
    lifecycle,
    registryContentSha256: requireSha256(
      value.registryContentSha256,
      'diagnostic knowledge registry.registryContentSha256'
    ),
  };

  const approverById = new Map(
    approvers.map((approver) => [approver.approverId, approver])
  );
  const sourceById = new Map(
    sources.map((source) => [source.sourceId, source])
  );
  const recordByKey = new Map(
    records.map((record) => [
      `${record.knowledgeId}:${record.version}`,
      record,
    ])
  );
  for (const decision of lifecycle) {
    const key = `${decision.knowledgeId}:${decision.version}`;
    const record = recordByKey.get(key);
    if (!record) {
      throw new Error(
        `diagnostic knowledge registry lifecycle decision references unknown record ${key}`
      );
    }
    const approver = approverById.get(decision.decidedBy);
    if (!approver) {
      throw new Error(
        `diagnostic knowledge registry lifecycle decision ${key} references unauthorized approver ${decision.decidedBy}`
      );
    }
    if (
      !timestampWithin(
        decision.decidedAt,
        approver.authorizedFrom,
        approver.authorizedUntil
      )
    ) {
      throw new Error(
        `diagnostic knowledge registry lifecycle decision ${key} is outside the approver authorization window`
      );
    }
    if (Date.parse(decision.decidedAt) < Date.parse(record.approval.approvedAt)) {
      throw new Error(
        `diagnostic knowledge registry lifecycle decision ${key} cannot precede approval`
      );
    }
  }
  const compiledAll = records.map((record, index) => {
    const compiled = compileRecord(
      record,
      approverById,
      sourceById,
      `diagnostic knowledge registry.records[${index}]`
    );
    const expectedDigest = diagnosticKnowledgeContentSha256(compiled);
    if (
      verifyApprovalDigests &&
      compiled.approval.approvedContentSha256 !== expectedDigest
    ) {
      throw new Error(
        `diagnostic knowledge registry record ${record.knowledgeId}:${record.version} approval digest does not match compiled content`
      );
    }
    return verifyApprovalDigests
      ? validateApprovedDiagnosticKnowledge(compiled)
      : compiled;
  });

  const terminalByRecordKey = new Map(
    lifecycle.map((decision) => [
      `${decision.knowledgeId}:${decision.version}`,
      decision,
    ])
  );
  const activeRecordsByKnowledgeId = new Map();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const recordKey = `${record.knowledgeId}:${record.version}`;
    if (terminalByRecordKey.has(recordKey)) continue;
    const knowledgeId = record.knowledgeId;
    if (activeRecordsByKnowledgeId.has(knowledgeId)) {
      throw new Error(
        `diagnostic knowledge registry has more than one active version for ${knowledgeId}`
      );
    }
    activeRecordsByKnowledgeId.set(knowledgeId, {
      compiled: compiledAll[index],
      record,
    });
  }

  for (const [knowledgeId, active] of activeRecordsByKnowledgeId) {
    const earlierTerminalDecisions = lifecycle.filter(
      (decision) => decision.knowledgeId === knowledgeId
    );
    for (const decision of earlierTerminalDecisions) {
      if (BigInt(active.record.version) <= BigInt(decision.version)) {
        throw new Error(
          `diagnostic knowledge registry active version for ${knowledgeId} must be higher than every terminal version`
        );
      }
      if (
        Date.parse(active.record.approval.approvedAt) <=
        Date.parse(decision.decidedAt)
      ) {
        throw new Error(
          `diagnostic knowledge registry active version for ${knowledgeId} requires a fresh approval after every terminal decision`
        );
      }
    }
  }

  const activeCompiled = [...activeRecordsByKnowledgeId.values()]
    .map((entry) => entry.compiled)
    .sort((left, right) =>
      left.knowledgeId.localeCompare(right.knowledgeId)
    );
  for (const [field, label] of [
    ['factRules', 'factId'],
    ['branchRules', 'branchId'],
    ['checkRules', 'checkId'],
  ]) {
    const values = activeCompiled.flatMap((record) =>
      record[field].map((entry) => entry[label])
    );
    if (new Set(values).size !== values.length) {
      throw new Error(
        `diagnostic knowledge registry active records contain duplicate ${label} values`
      );
    }
  }

  if (
    verifyRegistryDigest &&
    normalized.registryContentSha256 !== registryContentSha256(normalized)
  ) {
    throw new Error(
      'diagnostic knowledge registry.registryContentSha256 does not match normalized registry content'
    );
  }

  return { normalized, compiledAll, activeCompiled };
}

export function repositoryDiagnosticKnowledgeApprovalContentSha256(
  value,
  { knowledgeId, version }
) {
  const { normalized, compiledAll } = normalizeRegistry(value, {
    verifyApprovalDigests: false,
    verifyRegistryDigest: false,
  });
  const index = normalized.records.findIndex(
    (record) =>
      record.knowledgeId === knowledgeId && record.version === version
  );
  if (index === -1) {
    throw new Error(
      `diagnostic knowledge registry has no record ${knowledgeId}:${version}`
    );
  }
  return diagnosticKnowledgeContentSha256(compiledAll[index]);
}

export function repositoryDiagnosticKnowledgeRegistryContentSha256(value) {
  const { normalized } = normalizeRegistry(value, {
    verifyApprovalDigests: true,
    verifyRegistryDigest: false,
  });
  return registryContentSha256(normalized);
}

export function assertValidRepositoryDiagnosticKnowledgeRegistry(value) {
  return cloneJson(normalizeRegistry(value).normalized);
}

function validatedRegistryForConsumption(value, repositorySourceRootUrl) {
  const validated = normalizeRegistry(value);
  if (repositorySourceRootUrl !== null) {
    verifyRepositoryOwnedSources(
      validated.normalized,
      repositorySourceRootUrl
    );
  }
  return validated;
}

function resolveExactKnowledgeVersion(validated, selector) {
  assertPlainObject(selector, 'diagnostic knowledge version selector');
  assertAllowedKeys(
    selector,
    KNOWLEDGE_VERSION_SELECTOR_KEYS,
    'diagnostic knowledge version selector'
  );
  const knowledgeId = requireOpaqueId(
    selector.knowledgeId,
    'knowledge',
    'diagnostic knowledge version selector.knowledgeId'
  );
  const version = requireVersion(
    selector.version,
    'diagnostic knowledge version selector.version'
  );
  const recordIndex = validated.normalized.records.findIndex(
    (record) =>
      record.knowledgeId === knowledgeId && record.version === version
  );
  if (recordIndex === -1) {
    throw new Error(
      `repository diagnostic knowledge registry has no exact record ${knowledgeId}:${version}`
    );
  }

  const terminalDecision = validated.normalized.lifecycle.find(
    (decision) =>
      decision.knowledgeId === knowledgeId && decision.version === version
  );
  return deepFreezeJson({
    registryId: validated.normalized.registryId,
    registryVersion: validated.normalized.registryVersion,
    policyVersion: validated.normalized.governance.policyVersion,
    registryContentSha256: validated.normalized.registryContentSha256,
    approvedKnowledge: cloneJson(validated.compiledAll[recordIndex]),
    lifecycle: {
      state: terminalDecision?.state ?? KNOWLEDGE_LIFECYCLE_ACTIVE,
      terminalDecision: terminalDecision ? cloneJson(terminalDecision) : null,
    },
    eligibleForNewExploration: terminalDecision === undefined,
  });
}

// This in-memory compiler supports repository review, authoring tools, and
// tests. Supplying an object here does not establish repository trust. A live
// consumer must use loadRepositoryDiagnosticKnowledgeRegistry(), which reads
// only the fixed committed registry path.
export function compileRepositoryDiagnosticKnowledgeRegistry(
  value,
  { repositorySourceRootUrl = null } = {}
) {
  const { normalized, activeCompiled } = validatedRegistryForConsumption(
    value,
    repositorySourceRootUrl
  );
  return {
    registryId: normalized.registryId,
    registryVersion: normalized.registryVersion,
    policyVersion: normalized.governance.policyVersion,
    registryContentSha256: normalized.registryContentSha256,
    approvedKnowledge: cloneJson(activeCompiled),
  };
}

// This review helper exercises exact-version resolution against an authoring
// object. It does not establish repository trust. Live historical replay must
// use resolveRepositoryDiagnosticKnowledgeVersion(), which reads the fixed
// committed registry and verifies repository-owned source bytes.
export function resolveRepositoryDiagnosticKnowledgeVersionForReview(
  value,
  selector,
  { repositorySourceRootUrl = null } = {}
) {
  const validated = validatedRegistryForConsumption(
    value,
    repositorySourceRootUrl
  );
  return resolveExactKnowledgeVersion(validated, selector);
}

function readRepositoryDiagnosticKnowledgeRegistry() {
  try {
    return JSON.parse(readFileSync(REPOSITORY_REGISTRY_URL, 'utf8'));
  } catch (error) {
    throw new Error(
      `repository diagnostic knowledge registry could not be loaded: ${error.message}`
    );
  }
}

export function loadRepositoryDiagnosticKnowledgeRegistry() {
  return compileRepositoryDiagnosticKnowledgeRegistry(
    readRepositoryDiagnosticKnowledgeRegistry(),
    {
      repositorySourceRootUrl: REPOSITORY_SOURCE_ROOT_URL,
    }
  );
}

// Historical replay resolves one exact governed knowledge version. Terminal
// lifecycle state is returned as provenance only and never changes active-only
// eligibility for new exploration.
export function resolveRepositoryDiagnosticKnowledgeVersion(selector) {
  const validated = validatedRegistryForConsumption(
    readRepositoryDiagnosticKnowledgeRegistry(),
    REPOSITORY_SOURCE_ROOT_URL
  );
  return resolveExactKnowledgeVersion(validated, selector);
}
