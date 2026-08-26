import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ASK_ORDER,
  EVIDENCE_CATEGORIES,
} from '../scripts/intake.mjs';
import {
  assemblePlaygroundObservations,
} from '../scripts/playground-evidence-relevance.mjs';
import {
  assertValidResponseBodyEvidence,
  CAPTURE_TIME_CLAIMED,
  CAPTURE_TIME_UNKNOWN,
  ingestExternalResponseBody,
  LOCATOR_JSON_POINTER,
  LOCATOR_UTF8_BYTE_RANGE,
  LOCATOR_WHOLE_BODY,
  referenceRerunResponseBody,
  REQUEST_BINDING_UNBOUND,
  SOURCE_COMPLETENESS_COMPLETE,
  SOURCE_COMPLETENESS_TRUNCATED,
} from '../scripts/response-body-evidence.mjs';
import {
  assertValidRootCauseExplorerResult,
  DIAGNOSTIC_KNOWLEDGE_APPROVED,
  DIAGNOSTIC_KNOWLEDGE_DECISION_SOURCE,
  DIAGNOSTIC_KNOWLEDGE_KIND,
  GAP_REASON_AMBIGUOUS_JSON_POINTER,
  GAP_REASON_BYTE_RANGE_UNAVAILABLE,
  GAP_REASON_CONTENT_REDACTED,
  GAP_REASON_LOCATOR_NOT_APPLICABLE,
  GAP_REASON_LOCATOR_NOT_FOUND,
  GAP_REASON_SOURCE_COMPLETENESS_UNKNOWN,
  GAP_REASON_SOURCE_REPORTED_TRUNCATED,
  GAP_SOURCE_COMPLETENESS,
  KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION,
  OUTCOME_BRANCHES_IDENTIFIED,
  OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE,
  PREDICATE_EXACT_JSON,
  PREDICATE_EXISTS,
  PREDICATE_JSON_TYPE_IS,
  PREDICATE_TEXT_EQUALS,
  PREDICATE_TEXT_INCLUDES,
  diagnosticKnowledgeContentSha256,
  exploreRootCause,
  validateApprovedDiagnosticKnowledge,
} from '../scripts/root-cause-explorer.mjs';
import {
  CANONICAL_VERDICT_TIMELINE_STEP_IDS,
} from '../scripts/verdict-timeline.mjs';
import {
  clone,
  makeMatchedCheckpoint,
} from './support/verdict-fixtures.mjs';

const RECEIVED_AT = '2026-08-25T15:00:00.000Z';
const APPROVED_AT = '2026-08-25T12:00:00.000Z';
const KNOWLEDGE_SHA256 = 'b'.repeat(64);

function ingest(body, overrides = {}) {
  return ingestExternalResponseBody({
    body,
    receivedAt: RECEIVED_AT,
    ...overrides,
  });
}

function completeEvidence(body, overrides = {}) {
  return ingest(body, {
    sourceCompleteness: {
      status: SOURCE_COMPLETENESS_COMPLETE,
      basis: CAPTURE_TIME_CLAIMED,
    },
    ...overrides,
  });
}

function knowledge({
  knowledgeId = 'authentication-response-v1',
  title = 'Authentication response rules',
  factRules = [
    {
      factId: 'response_error',
      locator: { kind: LOCATOR_JSON_POINTER, pointer: '/error' },
    },
  ],
  branchRules = [
    {
      branchId: 'authentication_related_response',
      title: 'Authentication-related response branch',
      description:
        'The observed response matches the approved authentication response rule.',
      conditions: [
        {
          factId: 'response_error',
          operator: PREDICATE_TEXT_INCLUDES,
          expected: 'Invalid API key',
        },
      ],
    },
  ],
  checkRules = [],
  source = {},
  approval = {},
} = {}) {
  const record = {
    schemaVersion: 1,
    kind: DIAGNOSTIC_KNOWLEDGE_KIND,
    knowledgeId,
    version: '1',
    title,
    source: {
      kind: KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION,
      reference: 'docs.example.test/authentication-errors',
      sha256: KNOWLEDGE_SHA256,
      ...source,
    },
    approval: {
      status: DIAGNOSTIC_KNOWLEDGE_APPROVED,
      decisionSource: DIAGNOSTIC_KNOWLEDGE_DECISION_SOURCE,
      approvedBy: 'support-engineering',
      approvedAt: APPROVED_AT,
      approvedContentSha256: '0'.repeat(64),
    },
    factRules,
    branchRules,
    checkRules,
  };
  record.approval.approvedContentSha256 =
    diagnosticKnowledgeContentSha256(record);
  Object.assign(record.approval, approval);
  return record;
}

test('keeps Response Body locked and leaves the canonical Timeline unchanged', () => {
  const response = EVIDENCE_CATEGORIES.find(
    (category) => category.id === 'response'
  );

  assert.ok(response);
  assert.equal(response.live, false);
  assert.equal(ASK_ORDER.includes('response'), false);
  assert.equal(CANONICAL_VERDICT_TIMELINE_STEP_IDS.length, 11);
  assert.equal(
    CANONICAL_VERDICT_TIMELINE_STEP_IDS.some((id) =>
      id.includes('root_cause')
    ),
    false
  );
});

test('resolves exact JSON facts and opens only a knowledge-supported branch', () => {
  const evidence = completeEvidence(
    '{"error":"Invalid API key","search_id":9007199254740993}',
    { mediaType: 'application/json' }
  );
  const approved = knowledge({
    factRules: [
      {
        factId: 'response_error',
        locator: { kind: LOCATOR_JSON_POINTER, pointer: '/error' },
      },
      {
        factId: 'search_id',
        locator: { kind: LOCATOR_JSON_POINTER, pointer: '/search_id' },
      },
    ],
  });

  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [approved],
  });

  assert.equal(result.outcome, OUTCOME_BRANCHES_IDENTIFIED);
  assert.equal(result.observableFacts.length, 2);
  assert.equal(
    result.observableFacts.find((fact) => fact.factId === 'search_id')
      .observedValue.exactJson,
    '9007199254740993'
  );
  assert.deepEqual(result.diagnosticBranches, [
    {
      branchId: 'authentication_related_response',
      title: 'Authentication-related response branch',
      description:
        'The observed response matches the approved authentication response rule.',
      observableFactRefs: ['response_error'],
      diagnosticKnowledgeRefs: ['authentication-response-v1'],
    },
  ]);
  assert.equal(
    result.diagnosticKnowledge[0].source.sha256,
    KNOWLEDGE_SHA256
  );
  assert.equal(result.claimBoundary.cseDeterminesRootCause, true);
  assert.equal(result.claimBoundary.currentBehaviorEstablished, false);
  assert.equal(result.claimBoundary.reproductionEstablished, false);
  assert.equal(result.claimBoundary.faultEstablished, false);
});

test('resolves escaped JSON Pointer tokens against the actual body', () => {
  const evidence = completeEvidence('{"a/b":{"~key":true}}');
  const approved = knowledge({
    factRules: [
      {
        factId: 'escaped_value',
        locator: {
          kind: LOCATOR_JSON_POINTER,
          pointer: '/a~1b/~0key',
        },
      },
    ],
    branchRules: [
      {
        branchId: 'escaped_pointer_branch',
        title: 'Escaped pointer branch',
        description: 'The escaped JSON Pointer resolved to a boolean value.',
        conditions: [
          {
            factId: 'escaped_value',
            operator: PREDICATE_JSON_TYPE_IS,
            expected: 'boolean',
          },
        ],
      },
    ],
  });

  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [approved],
  });
  assert.equal(result.observableFacts[0].observedValue.scalar, true);
  assert.equal(result.outcome, OUTCOME_BRANCHES_IDENTIFIED);
});

test('turns a nonexistent JSON Pointer into a gap, never a fact', () => {
  const evidence = completeEvidence('{"error":"Invalid API key"}');
  const approved = knowledge({
    factRules: [
      {
        factId: 'missing_code',
        locator: { kind: LOCATOR_JSON_POINTER, pointer: '/code' },
      },
    ],
    branchRules: [
      {
        branchId: 'code_branch',
        title: 'Code branch',
        description: 'The response contains the approved diagnostic code.',
        conditions: [
          { factId: 'missing_code', operator: PREDICATE_EXISTS },
        ],
      },
    ],
  });

  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [approved],
  });
  assert.equal(result.observableFacts.length, 0);
  assert.deepEqual(
    result.evidenceGaps.map((gap) => [gap.gapId, gap.reason]),
    [['fact:missing_code', GAP_REASON_LOCATOR_NOT_FOUND]]
  );
  assert.equal(
    result.outcome,
    OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
  );
  assert.deepEqual(result.diagnosticBranches, []);
});

test('rejects ambiguous duplicate-key JSON as fact provenance', () => {
  const evidence = completeEvidence('{"error":"one","error":"two"}');
  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [knowledge()],
  });

  assert.equal(result.observableFacts.length, 0);
  assert.equal(result.evidenceGaps[0].reason, GAP_REASON_AMBIGUOUS_JSON_POINTER);
  assert.equal(
    result.outcome,
    OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
  );
});

test('never extracts a redacted field or an ancestor containing it', () => {
  const evidence = completeEvidence(
    '{"credentials":{"api_key":"SECRET"},"error":"Invalid API key"}'
  );
  const approved = knowledge({
    factRules: [
      {
        factId: 'redacted_key',
        locator: {
          kind: LOCATOR_JSON_POINTER,
          pointer: '/credentials/api_key',
        },
      },
      {
        factId: 'redacted_parent',
        locator: {
          kind: LOCATOR_JSON_POINTER,
          pointer: '/credentials',
        },
      },
    ],
    branchRules: [
      {
        branchId: 'credential_value_branch',
        title: 'Credential value branch',
        description: 'This branch requires visible credential content.',
        conditions: [
          { factId: 'redacted_key', operator: PREDICATE_EXISTS },
        ],
      },
    ],
  });

  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [approved],
  });
  assert.equal(result.observableFacts.length, 0);
  assert.deepEqual(
    result.evidenceGaps.map((gap) => gap.reason),
    [GAP_REASON_CONTENT_REDACTED, GAP_REASON_CONTENT_REDACTED]
  );
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
});

test('does not reconstruct a missing fact from a source-reported truncated body', () => {
  const evidence = ingest('{"partial":true}', {
    sourceCompleteness: {
      status: SOURCE_COMPLETENESS_TRUNCATED,
      basis: CAPTURE_TIME_CLAIMED,
    },
  });
  const approved = knowledge({
    factRules: [
      {
        factId: 'missing_error',
        locator: { kind: LOCATOR_JSON_POINTER, pointer: '/error' },
      },
    ],
    branchRules: [
      {
        branchId: 'missing_error_branch',
        title: 'Missing error branch',
        description: 'This branch requires a visible error value.',
        conditions: [
          { factId: 'missing_error', operator: PREDICATE_EXISTS },
        ],
      },
    ],
  });

  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [approved],
  });
  assert.equal(result.observableFacts.length, 0);
  assert.deepEqual(
    new Set(result.evidenceGaps.map((gap) => gap.reason)),
    new Set([
      GAP_REASON_LOCATOR_NOT_FOUND,
      GAP_REASON_SOURCE_REPORTED_TRUNCATED,
    ])
  );
  assert.equal(
    result.outcome,
    OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
  );
});

test('extracts present facts while preserving an unknown-completeness gap', () => {
  const evidence = ingest('{"error":"Invalid API key"}');
  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [knowledge()],
  });

  assert.equal(result.observableFacts.length, 1);
  assert.equal(result.observableFacts[0].provenance.sourceCompleteness.status, 'unknown');
  assert.deepEqual(
    result.evidenceGaps.map((gap) => [gap.gapId, gap.reason]),
    [[GAP_SOURCE_COMPLETENESS, GAP_REASON_SOURCE_COMPLETENESS_UNKNOWN]]
  );
});

test('extracts malformed and non-JSON facts through UTF-8 byte ranges', () => {
  const malformedText = '{"error":"Invalid API key"';
  const start = Buffer.from(malformedText).indexOf(Buffer.from('Invalid'));
  const locator = {
    kind: LOCATOR_UTF8_BYTE_RANGE,
    startByte: start,
    endByte: start + Buffer.byteLength('Invalid API key'),
  };
  const approved = knowledge({
    factRules: [{ factId: 'error_text', locator }],
    branchRules: [
      {
        branchId: 'malformed_auth_branch',
        title: 'Malformed authentication response branch',
        description: 'The malformed response contains the approved error text.',
        conditions: [
          {
            factId: 'error_text',
            operator: PREDICATE_TEXT_EQUALS,
            expected: 'Invalid API key',
          },
        ],
      },
    ],
  });
  const malformed = completeEvidence(malformedText, {
    mediaType: 'application/json',
  });
  const malformedResult = exploreRootCause({
    responseBodyEvidence: malformed,
    approvedKnowledge: [approved],
  });
  assert.equal(malformedResult.observableFacts[0].observedValue.text, 'Invalid API key');
  assert.equal(malformedResult.outcome, OUTCOME_BRANCHES_IDENTIFIED);

  const plain = completeEvidence('HTTP/1.1 401 Invalid API key', {
    mediaType: 'text/plain',
  });
  const plainStart = Buffer.from('HTTP/1.1 401 Invalid API key').indexOf(
    Buffer.from('Invalid')
  );
  const plainKnowledge = knowledge({
    factRules: [
      {
        factId: 'error_text',
        locator: {
          kind: LOCATOR_UTF8_BYTE_RANGE,
          startByte: plainStart,
          endByte: plainStart + Buffer.byteLength('Invalid API key'),
        },
      },
    ],
    branchRules: [
      {
        branchId: 'plain_auth_branch',
        title: 'Plain authentication response branch',
        description: 'The plain response contains the approved error text.',
        conditions: [
          {
            factId: 'error_text',
            operator: PREDICATE_TEXT_EQUALS,
            expected: 'Invalid API key',
          },
        ],
      },
    ],
  });
  const plainResult = exploreRootCause({
    responseBodyEvidence: plain,
    approvedKnowledge: [plainKnowledge],
  });
  assert.equal(plainResult.observableFacts[0].observedValue.text, 'Invalid API key');
});

test('records a JSON Pointer as not applicable to non-JSON evidence', () => {
  const evidence = completeEvidence('HTTP/1.1 401 Unauthorized', {
    mediaType: 'text/plain',
  });
  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [knowledge()],
  });

  assert.equal(result.observableFacts.length, 0);
  assert.equal(result.evidenceGaps[0].reason, GAP_REASON_LOCATOR_NOT_APPLICABLE);
  assert.equal(
    result.outcome,
    OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
  );
});

test('records an unavailable byte range as a gap and rejects split UTF-8 boundaries', () => {
  const unavailable = knowledge({
    factRules: [
      {
        factId: 'later_text',
        locator: {
          kind: LOCATOR_UTF8_BYTE_RANGE,
          startByte: 20,
          endByte: 30,
        },
      },
    ],
    branchRules: [
      {
        branchId: 'later_text_branch',
        title: 'Later text branch',
        description: 'This branch requires the selected later text.',
        conditions: [
          { factId: 'later_text', operator: PREDICATE_EXISTS },
        ],
      },
    ],
  });
  const short = completeEvidence('short', { mediaType: 'text/plain' });
  const result = exploreRootCause({
    responseBodyEvidence: short,
    approvedKnowledge: [unavailable],
  });
  assert.equal(result.evidenceGaps[0].reason, GAP_REASON_BYTE_RANGE_UNAVAILABLE);

  const split = knowledge({
    factRules: [
      {
        factId: 'split_character',
        locator: {
          kind: LOCATOR_UTF8_BYTE_RANGE,
          startByte: 1,
          endByte: 2,
        },
      },
    ],
    branchRules: [
      {
        branchId: 'split_branch',
        title: 'Split branch',
        description: 'This branch requires a valid selected character.',
        conditions: [
          { factId: 'split_character', operator: PREDICATE_EXISTS },
        ],
      },
    ],
  });
  assert.throws(
    () =>
      exploreRootCause({
        responseBodyEvidence: completeEvidence('éx', {
          mediaType: 'text/plain',
        }),
        approvedKnowledge: [split],
      }),
    /splits a character boundary/
  );
});

test('supports whole-body facts only from the persisted visible body', () => {
  const evidence = completeEvidence('plain visible response', {
    mediaType: 'text/plain',
  });
  const approved = knowledge({
    factRules: [
      {
        factId: 'visible_body',
        locator: { kind: LOCATOR_WHOLE_BODY },
      },
    ],
    branchRules: [
      {
        branchId: 'visible_text_branch',
        title: 'Visible text branch',
        description: 'The visible body contains the approved text.',
        conditions: [
          {
            factId: 'visible_body',
            operator: PREDICATE_TEXT_INCLUDES,
            expected: 'visible response',
          },
        ],
      },
    ],
  });
  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [approved],
  });
  assert.equal(result.observableFacts[0].observedValue.text, 'plain visible response');
  assert.equal(result.outcome, OUTCOME_BRANCHES_IDENTIFIED);
});

test('returns successful insufficient evidence when no approved knowledge is supplied', () => {
  const evidence = completeEvidence('{"error":"Invalid API key"}');
  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [],
  });

  assert.equal(
    result.outcome,
    OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
  );
  assert.deepEqual(result.observableFacts, []);
  assert.deepEqual(result.diagnosticBranches, []);
  assert.deepEqual(result.discriminatingChecks, []);
});

test('returns successful insufficient evidence when approved rules do not match', () => {
  const evidence = completeEvidence('{"error":"Rate limit exceeded"}');
  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [knowledge()],
  });

  assert.equal(result.observableFacts.length, 1);
  assert.equal(
    result.outcome,
    OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
  );
  assert.deepEqual(result.diagnosticBranches, []);
  assert.deepEqual(result.discriminatingChecks, []);
});

test('does not infer a defect from empty results or correctness from HTTP 200', () => {
  const empty = completeEvidence('{"organic_results":[]}');
  const http = completeEvidence('HTTP/1.1 200 OK\n{}', {
    mediaType: 'text/plain',
  });

  for (const evidence of [empty, http]) {
    const result = exploreRootCause({
      responseBodyEvidence: evidence,
      approvedKnowledge: [],
    });
    assert.equal(
      result.outcome,
      OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE
    );
    assert.deepEqual(result.diagnosticBranches, []);
    assert.equal(result.claimBoundary.semanticCorrectnessEstablished, false);
    assert.equal(result.claimBoundary.defectEstablished, false);
  }
});

test('rejects unapproved or untraceable diagnostic knowledge', () => {
  const unapproved = knowledge({
    approval: { status: 'draft' },
  });
  assert.throws(
    () => validateApprovedDiagnosticKnowledge(unapproved),
    /status must be approved/
  );

  const noDigest = knowledge();
  noDigest.source.sha256 = 'not-a-digest';
  assert.throws(
    () => validateApprovedDiagnosticKnowledge(noDigest),
    /must be a lowercase SHA-256/
  );

  const intuition = knowledge({
    approval: { decisionSource: 'model_inference' },
  });
  assert.throws(
    () => validateApprovedDiagnosticKnowledge(intuition),
    /decisionSource must be approved_diagnostic_knowledge/
  );

  const changedAfterApproval = knowledge();
  changedAfterApproval.branchRules[0].description =
    'This rule content changed after approval.';
  assert.throws(
    () => validateApprovedDiagnosticKnowledge(changedAfterApproval),
    /approvedContentSha256 must match/
  );
});

test('rejects a branch without response-fact conditions or with an unknown fact', () => {
  const noFacts = knowledge();
  noFacts.branchRules[0].conditions = [];
  assert.throws(
    () => validateApprovedDiagnosticKnowledge(noFacts),
    /conditions must be a non-empty array/
  );

  const unknown = knowledge();
  unknown.branchRules[0].conditions = [
    { factId: 'invented_fact', operator: PREDICATE_EXISTS },
  ];
  assert.throws(
    () => validateApprovedDiagnosticKnowledge(unknown),
    /references unknown fact invented_fact/
  );
});

test('opens multiple supported branches and emits a bounded distinguishing check', () => {
  const approved = knowledge({
    factRules: [
      {
        factId: 'response_error',
        locator: { kind: LOCATOR_JSON_POINTER, pointer: '/error' },
      },
    ],
    branchRules: [
      {
        branchId: 'credential_configuration',
        title: 'Credential configuration branch',
        description: 'The response matches the credential configuration rule.',
        conditions: [
          {
            factId: 'response_error',
            operator: PREDICATE_TEXT_INCLUDES,
            expected: 'Invalid API key',
          },
        ],
      },
      {
        branchId: 'credential_permission',
        title: 'Credential permission branch',
        description: 'The response matches the credential permission rule.',
        conditions: [
          {
            factId: 'response_error',
            operator: PREDICATE_TEXT_INCLUDES,
            expected: 'permission',
          },
        ],
      },
    ],
    checkRules: [
      {
        checkId: 'distinguish_credential_branches',
        instruction:
          'Compare the credential scope recorded for the request with the approved permission requirements.',
        distinguishesBranchIds: [
          'credential_permission',
          'credential_configuration',
        ],
        evidenceGapRefs: [],
      },
    ],
  });
  const evidence = completeEvidence(
    '{"error":"Invalid API key or insufficient permission"}'
  );
  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [approved],
  });

  assert.equal(result.diagnosticBranches.length, 2);
  assert.deepEqual(result.discriminatingChecks, [
    {
      checkId: 'distinguish_credential_branches',
      instruction:
        'Compare the credential scope recorded for the request with the approved permission requirements.',
      distinguishesBranchIds: [
        'credential_configuration',
        'credential_permission',
      ],
      support: {
        diagnosticKnowledgeRefs: ['authentication-response-v1'],
        evidenceGapRefs: [],
      },
    },
  ]);
});

test('emits a one-branch check only when it closes a real evidence gap', () => {
  const approved = knowledge({
    checkRules: [
      {
        checkId: 'confirm_complete_capture',
        instruction:
          'Obtain a complete response capture for the same bound request.',
        distinguishesBranchIds: ['authentication_related_response'],
        evidenceGapRefs: [GAP_SOURCE_COMPLETENESS],
      },
    ],
  });
  const unknown = ingest('{"error":"Invalid API key"}');
  const result = exploreRootCause({
    responseBodyEvidence: unknown,
    approvedKnowledge: [approved],
  });

  assert.equal(result.discriminatingChecks.length, 1);
  assert.deepEqual(result.discriminatingChecks[0].support.evidenceGapRefs, [
    GAP_SOURCE_COMPLETENESS,
  ]);

  const complete = completeEvidence('{"error":"Invalid API key"}');
  const completeResult = exploreRootCause({
    responseBodyEvidence: complete,
    approvedKnowledge: [approved],
  });
  assert.deepEqual(completeResult.discriminatingChecks, []);
});

test('emits a bounded check when a missing branch fact creates an actual gap', () => {
  const approved = knowledge({
    checkRules: [
      {
        checkId: 'capture_missing_error',
        instruction:
          'Capture the response error field for the same bound request.',
        distinguishesBranchIds: ['authentication_related_response'],
        evidenceGapRefs: ['fact:response_error'],
      },
    ],
  });
  const result = exploreRootCause({
    responseBodyEvidence: completeEvidence(
      '{"message":"Authentication failed"}'
    ),
    approvedKnowledge: [approved],
  });

  assert.equal(result.outcome, OUTCOME_INSUFFICIENT_DIAGNOSTIC_EVIDENCE);
  assert.deepEqual(result.observableFacts, []);
  assert.deepEqual(
    result.evidenceGaps.map((gap) => [gap.gapId, gap.reason]),
    [['fact:response_error', GAP_REASON_LOCATOR_NOT_FOUND]]
  );
  assert.deepEqual(result.diagnosticBranches, []);
  assert.deepEqual(result.discriminatingChecks, [
    {
      checkId: 'capture_missing_error',
      instruction:
        'Capture the response error field for the same bound request.',
      distinguishesBranchIds: ['authentication_related_response'],
      support: {
        diagnosticKnowledgeRefs: ['authentication-response-v1'],
        evidenceGapRefs: ['fact:response_error'],
      },
    },
  ]);
});

test('omits a resolved gap check unless open branches independently support discrimination', () => {
  const oneBranch = knowledge({
    checkRules: [
      {
        checkId: 'capture_missing_error',
        instruction:
          'Capture the response error field for the same bound request.',
        distinguishesBranchIds: ['authentication_related_response'],
        evidenceGapRefs: ['fact:response_error'],
      },
    ],
  });
  const evidence = completeEvidence('{"error":"Invalid API key"}');
  const resolved = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [oneBranch],
  });
  assert.equal(resolved.outcome, OUTCOME_BRANCHES_IDENTIFIED);
  assert.deepEqual(resolved.discriminatingChecks, []);

  const twoBranches = knowledge({
    branchRules: [
      {
        branchId: 'credential_configuration',
        title: 'Credential configuration branch',
        description: 'The visible response matches the configuration rule.',
        conditions: [
          {
            factId: 'response_error',
            operator: PREDICATE_TEXT_INCLUDES,
            expected: 'Invalid API key',
          },
        ],
      },
      {
        branchId: 'credential_authentication',
        title: 'Credential authentication branch',
        description: 'The visible response matches the authentication rule.',
        conditions: [
          {
            factId: 'response_error',
            operator: PREDICATE_TEXT_INCLUDES,
            expected: 'API key',
          },
        ],
      },
    ],
    checkRules: [
      {
        checkId: 'distinguish_open_credential_branches',
        instruction:
          'Compare the request credential type with the two approved response branches.',
        distinguishesBranchIds: [
          'credential_configuration',
          'credential_authentication',
        ],
        evidenceGapRefs: ['fact:response_error'],
      },
    ],
  });
  const discriminated = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [twoBranches],
  });
  assert.equal(discriminated.diagnosticBranches.length, 2);
  assert.equal(discriminated.discriminatingChecks.length, 1);
  assert.deepEqual(
    discriminated.discriminatingChecks[0].support.evidenceGapRefs,
    []
  );
});

test('does not use an unrelated evidence gap to justify a check', () => {
  const approved = knowledge({
    factRules: [
      {
        factId: 'response_error',
        locator: { kind: LOCATOR_JSON_POINTER, pointer: '/error' },
      },
      {
        factId: 'missing_detail',
        locator: { kind: LOCATOR_JSON_POINTER, pointer: '/detail' },
      },
    ],
    checkRules: [
      {
        checkId: 'unrelated_detail_check',
        instruction: 'Capture the unrelated detail field.',
        distinguishesBranchIds: ['authentication_related_response'],
        evidenceGapRefs: ['fact:missing_detail'],
      },
    ],
  });
  const result = exploreRootCause({
    responseBodyEvidence: completeEvidence('{"error":"Invalid API key"}'),
    approvedKnowledge: [approved],
  });

  assert.deepEqual(
    result.evidenceGaps.map((gap) => gap.gapId),
    ['fact:missing_detail']
  );
  assert.deepEqual(
    result.diagnosticBranches.map((branch) => branch.branchId),
    ['authentication_related_response']
  );
  assert.deepEqual(result.discriminatingChecks, []);
});

test('rejects generic troubleshooting advice disguised as a check', () => {
  const generic = knowledge();
  generic.checkRules = [
    {
      checkId: 'try_again',
      instruction: 'Try the request again.',
      distinguishesBranchIds: ['authentication_related_response'],
      evidenceGapRefs: [],
    },
  ];

  assert.throws(
    () => validateApprovedDiagnosticKnowledge(generic),
    /distinguish at least two branches or close a declared evidence gap/
  );
});

test('omits open-branch discrimination unless every named branch is open', () => {
  const approved = knowledge({
    branchRules: [
      {
        branchId: 'matching_branch',
        title: 'Matching branch',
        description: 'This branch matches the visible error.',
        conditions: [
          {
            factId: 'response_error',
            operator: PREDICATE_TEXT_INCLUDES,
            expected: 'Invalid API key',
          },
        ],
      },
      {
        branchId: 'nonmatching_branch',
        title: 'Nonmatching branch',
        description: 'This branch requires a different visible error.',
        conditions: [
          {
            factId: 'response_error',
            operator: PREDICATE_TEXT_EQUALS,
            expected: 'Rate limit exceeded',
          },
        ],
      },
    ],
    checkRules: [
      {
        checkId: 'compare_open_branches',
        instruction: 'Compare the two named response branches.',
        distinguishesBranchIds: ['matching_branch', 'nonmatching_branch'],
        evidenceGapRefs: [],
      },
    ],
  });
  const result = exploreRootCause({
    responseBodyEvidence: completeEvidence(
      '{"error":"Invalid API key"}'
    ),
    approvedKnowledge: [approved],
  });

  assert.deepEqual(
    result.diagnosticBranches.map((branch) => branch.branchId),
    ['matching_branch']
  );
  assert.deepEqual(result.discriminatingChecks, []);
});

test('supports exact JSON predicates without normalizing response lexemes', () => {
  const approved = knowledge({
    factRules: [
      {
        factId: 'large_identifier',
        locator: { kind: LOCATOR_JSON_POINTER, pointer: '/id' },
      },
    ],
    branchRules: [
      {
        branchId: 'exact_identifier_branch',
        title: 'Exact identifier branch',
        description: 'The exact response identifier matches the approved rule.',
        conditions: [
          {
            factId: 'large_identifier',
            operator: PREDICATE_EXACT_JSON,
            expected: '9007199254740993',
          },
        ],
      },
    ],
  });
  const result = exploreRootCause({
    responseBodyEvidence: completeEvidence('{"id":9007199254740993}'),
    approvedKnowledge: [approved],
  });
  assert.equal(result.outcome, OUTCOME_BRANCHES_IDENTIFIED);
  assert.equal(
    result.observableFacts[0].observedValue.scalar,
    '9007199254740993'
  );
});

test('recomputes the complete result and rejects persisted tampering', () => {
  const evidence = completeEvidence('{"error":"Invalid API key"}');
  const approved = knowledge();
  const options = {
    responseBodyEvidence: evidence,
    approvedKnowledge: [approved],
  };
  const result = exploreRootCause(options);

  assert.strictEqual(
    assertValidRootCauseExplorerResult(result, options),
    result
  );

  const tamperedFact = clone(result);
  tamperedFact.observableFacts[0].observedValue.scalar = 'Different value';
  assert.throws(
    () => assertValidRootCauseExplorerResult(tamperedFact, options),
    /does not match recomputed response evidence/
  );

  const tamperedKnowledge = clone(result);
  tamperedKnowledge.diagnosticBranches[0].diagnosticKnowledgeRefs = [];
  assert.throws(
    () => assertValidRootCauseExplorerResult(tamperedKnowledge, options),
    /does not match recomputed response evidence/
  );
});

test('rejects machine-produced root-cause conclusion fields', () => {
  const evidence = completeEvidence('{"error":"Invalid API key"}');
  const approved = knowledge();
  const options = {
    responseBodyEvidence: evidence,
    approvedKnowledge: [approved],
  };
  const result = exploreRootCause(options);

  assert.equal(Object.hasOwn(result, 'rootCause'), false);
  assert.equal(Object.hasOwn(result, 'likelyRootCause'), false);

  const rootCause = clone(result);
  rootCause.rootCause = 'invalid credential';
  assert.throws(
    () => assertValidRootCauseExplorerResult(rootCause, options),
    /unsupported field\(s\): rootCause/
  );

  const likely = clone(result);
  likely.likelyRootCause = 'permission mismatch';
  assert.throws(
    () => assertValidRootCauseExplorerResult(likely, options),
    /unsupported field\(s\): likelyRootCause/
  );
});

test('preserves rerun response ownership and same-cache identity', () => {
  const artifact = makeMatchedCheckpoint();
  const [observation] = assemblePlaygroundObservations(artifact.timeline);
  const evidence = referenceRerunResponseBody(
    artifact.timeline,
    observation.observationRef
  );
  const approved = knowledge({
    factRules: [
      {
        factId: 'first_position',
        locator: {
          kind: LOCATOR_JSON_POINTER,
          pointer: '/organic_results/0/position',
        },
      },
    ],
    branchRules: [
      {
        branchId: 'position_present_branch',
        title: 'Position present branch',
        description: 'The response contains the approved position field.',
        conditions: [
          { factId: 'first_position', operator: PREDICATE_EXISTS },
        ],
      },
    ],
  });
  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    timeline: artifact.timeline,
    approvedKnowledge: [approved],
  });

  assert.deepEqual(result.responseEvidenceRef, {
    source: 'rerun_timeline',
    responseOwnerStepId: 'reported_search_rerun',
    cacheKey: observation.observationRef.cacheKey,
  });
  assert.equal(
    Object.hasOwn(result.responseEvidenceRef, 'observationId'),
    false
  );
  assert.equal(
    result.observableFacts[0].provenance.responseProvenance.capturedAt,
    null
  );
  assert.equal(
    result.observableFacts[0].provenance.responseProvenance.captureTimeBasis,
    CAPTURE_TIME_UNKNOWN
  );
});

test('keeps distinct rerun bodies distinct through Root Cause Explorer', () => {
  const artifact = makeMatchedCheckpoint({ sameCache: false });
  const observations = assemblePlaygroundObservations(artifact.timeline);
  const approved = knowledge({
    factRules: [
      {
        factId: 'first_position',
        locator: {
          kind: LOCATOR_JSON_POINTER,
          pointer: '/organic_results/0/position',
        },
      },
    ],
    branchRules: [
      {
        branchId: 'position_present_branch',
        title: 'Position present branch',
        description: 'The response contains the approved position field.',
        conditions: [
          { factId: 'first_position', operator: PREDICATE_EXISTS },
        ],
      },
    ],
  });
  const results = observations.map((observation) => {
    const evidence = referenceRerunResponseBody(
      artifact.timeline,
      observation.observationRef
    );
    return exploreRootCause({
      responseBodyEvidence: evidence,
      timeline: artifact.timeline,
      approvedKnowledge: [approved],
    });
  });

  assert.deepEqual(
    results.map((result) => result.responseEvidenceRef.responseOwnerStepId),
    ['reported_search_rerun', 'customer_search_rerun']
  );
  assert.equal(
    new Set(results.map((result) => result.responseEvidenceRef.cacheKey)).size,
    2
  );
});

test('preserves fixture and stale provenance without stronger claims', () => {
  for (const servedFrom of ['fixture', 'local cache (stale)']) {
    const artifact = makeMatchedCheckpoint();
    artifact.timeline[4].result.servedFrom = servedFrom;
    const [observation] = assemblePlaygroundObservations(artifact.timeline);
    const evidence = referenceRerunResponseBody(
      artifact.timeline,
      observation.observationRef
    );
    const approved = knowledge({
      factRules: [
        {
          factId: 'first_position',
          locator: {
            kind: LOCATOR_JSON_POINTER,
            pointer: '/organic_results/0/position',
          },
        },
      ],
      branchRules: [
        {
          branchId: 'position_present_branch',
          title: 'Position present branch',
          description: 'The response contains the approved position field.',
          conditions: [
            { factId: 'first_position', operator: PREDICATE_EXISTS },
          ],
        },
      ],
    });
    const result = exploreRootCause({
      responseBodyEvidence: evidence,
      timeline: artifact.timeline,
      approvedKnowledge: [approved],
    });

    assert.equal(
      result.observableFacts[0].provenance.responseProvenance.origin.servedFrom,
      servedFrom
    );
    assert.equal(result.claimBoundary.currentBehaviorEstablished, false);
    assert.equal(result.claimBoundary.reproductionEstablished, false);
  }
});

test('preserves an unbound external response instead of inventing request binding', () => {
  const evidence = completeEvidence('{"error":"Invalid API key"}');
  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    approvedKnowledge: [knowledge()],
  });

  assert.deepEqual(
    result.observableFacts[0].provenance.responseProvenance.requestBinding,
    {
      status: REQUEST_BINDING_UNBOUND,
      requestReference: null,
    }
  );
});

test('does not mutate response evidence, Timeline, or approved knowledge', () => {
  const artifact = makeMatchedCheckpoint();
  const [observation] = assemblePlaygroundObservations(artifact.timeline);
  const evidence = referenceRerunResponseBody(
    artifact.timeline,
    observation.observationRef
  );
  const approved = knowledge({
    factRules: [
      {
        factId: 'first_position',
        locator: {
          kind: LOCATOR_JSON_POINTER,
          pointer: '/organic_results/0/position',
        },
      },
    ],
    branchRules: [
      {
        branchId: 'position_present_branch',
        title: 'Position present branch',
        description: 'The response contains the approved position field.',
        conditions: [
          { factId: 'first_position', operator: PREDICATE_EXISTS },
        ],
      },
    ],
  });
  const beforeEvidence = clone(evidence);
  const beforeTimeline = clone(artifact.timeline);
  const beforeKnowledge = clone(approved);

  const result = exploreRootCause({
    responseBodyEvidence: evidence,
    timeline: artifact.timeline,
    approvedKnowledge: [approved],
  });
  assertValidResponseBodyEvidence(evidence);
  assert.equal(result.outcome, OUTCOME_BRANCHES_IDENTIFIED);
  assert.deepEqual(evidence, beforeEvidence);
  assert.deepEqual(artifact.timeline, beforeTimeline);
  assert.deepEqual(approved, beforeKnowledge);
});
