import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  BRANCH_TEMPLATE_AUTHENTICATION_OR_AUTHORIZATION,
  BRANCH_TEMPLATE_REQUEST_VALIDATION_OR_PARAMETER,
  BRANCH_TEMPLATE_RESPONSE_DATA_OR_SHAPE,
  BRANCH_TEMPLATE_UPSTREAM_SERVICE_OR_DEPENDENCY,
  CHECK_TEMPLATE_CAPTURE_BRANCH_FACTS,
  CHECK_TEMPLATE_CAPTURE_COMPLETE_RESPONSE,
  CHECK_TEMPLATE_COMPARE_NAMED_BRANCHES,
  compileRepositoryDiagnosticKnowledgeRegistry,
  DIAGNOSTIC_KNOWLEDGE_APPROVER_AUTHORITY,
  KNOWLEDGE_LIFECYCLE_ACTIVE,
  KNOWLEDGE_RECORD_RETIRED,
  KNOWLEDGE_RECORD_REVOKED,
  KNOWLEDGE_RETIREMENT_OBSOLETE,
  KNOWLEDGE_RETIREMENT_SUPERSEDED,
  KNOWLEDGE_REVOCATION_APPROVAL_WITHDRAWN,
  KNOWLEDGE_REVOCATION_CONTENT_INVALIDATED,
  loadRepositoryDiagnosticKnowledgeRegistry,
  repositoryDiagnosticKnowledgeApprovalContentSha256,
  repositoryDiagnosticKnowledgeRegistryContentSha256,
  resolveRepositoryDiagnosticKnowledgeVersion,
  resolveRepositoryDiagnosticKnowledgeVersionForReview,
} from '../scripts/diagnostic-knowledge-registry.mjs';
import {
  CAPTURE_TIME_CLAIMED,
  ingestExternalResponseBody,
  LOCATOR_JSON_POINTER,
  SOURCE_COMPLETENESS_COMPLETE,
} from '../scripts/response-body-evidence.mjs';
import {
  GAP_SOURCE_COMPLETENESS,
  KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION,
  OUTCOME_BRANCHES_IDENTIFIED,
  PREDICATE_TEXT_INCLUDES,
  exploreRootCause,
} from '../scripts/root-cause-explorer.mjs';

const APPROVED_AT = '2026-08-26T10:00:00.000Z';
const TERMINAL_AT = '2026-08-26T11:00:00.000Z';
const FRESH_APPROVAL_AT = '2026-08-26T12:00:00.000Z';
const WINDOW_START = '2026-08-01T00:00:00.000Z';
const WINDOW_END = '2026-09-01T00:00:00.000Z';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function opaque(prefix, character) {
  return `${prefix}_${character.repeat(16)}`;
}

function record({
  character = '3',
  version = '1',
  sourceId = opaque('source', '2'),
  approvedBy = opaque('approver', '1'),
  approvedAt = APPROVED_AT,
  factId = opaque('fact', '4'),
  branchId = opaque('branch', '5'),
  branchTemplate = BRANCH_TEMPLATE_AUTHENTICATION_OR_AUTHORIZATION,
  checkId = opaque('check', '6'),
  checkTemplate = CHECK_TEMPLATE_CAPTURE_BRANCH_FACTS,
  distinguishesBranchIds = [branchId],
  evidenceGapRefs = [`fact:${factId}`],
} = {}) {
  return {
    knowledgeId: opaque('knowledge', character),
    version,
    sourceId,
    approval: {
      approvedBy,
      approvedAt,
      approvedContentSha256: '0'.repeat(64),
    },
    factRules: [
      {
        factId,
        locator: {
          kind: LOCATOR_JSON_POINTER,
          pointer: '/error',
        },
      },
    ],
    branchRules: [
      {
        branchId,
        template: branchTemplate,
        conditions: [
          {
            factId,
            operator: PREDICATE_TEXT_INCLUDES,
            expected: 'Invalid API key',
          },
        ],
      },
    ],
    checkRules: [
      {
        checkId,
        template: checkTemplate,
        distinguishesBranchIds,
        evidenceGapRefs,
      },
    ],
  };
}

function terminalDecision({
  knowledgeId = opaque('knowledge', '3'),
  version = '1',
  state = KNOWLEDGE_RECORD_RETIRED,
  reason = KNOWLEDGE_RETIREMENT_SUPERSEDED,
  decidedBy = opaque('approver', '1'),
  decidedAt = TERMINAL_AT,
} = {}) {
  return {
    knowledgeId,
    version,
    state,
    reason,
    decidedBy,
    decidedAt,
  };
}

function registry({ approvers, sources, records, lifecycle } = {}) {
  return {
    schemaVersion: 1,
    kind: 'repository_diagnostic_knowledge_registry',
    registryId: 'supportloop_repository_diagnostic_knowledge',
    registryVersion: '1',
    governance: {
      policyVersion: '1',
      approvers: approvers ?? [
        {
          approverId: opaque('approver', '1'),
          authority: DIAGNOSTIC_KNOWLEDGE_APPROVER_AUTHORITY,
          authorizedFrom: WINDOW_START,
          authorizedUntil: WINDOW_END,
        },
      ],
      sources: sources ?? [
        {
          sourceId: opaque('source', '2'),
          kind: KNOWLEDGE_SOURCE_OFFICIAL_DOCUMENTATION,
          reference: 'https://docs.example.test/authentication-errors',
          sha256: 'b'.repeat(64),
          trustedFrom: WINDOW_START,
          trustedUntil: WINDOW_END,
        },
      ],
    },
    records: records ?? [record()],
    lifecycle: lifecycle ?? [],
    registryContentSha256: '0'.repeat(64),
  };
}

function seal(value) {
  for (const knowledgeRecord of value.records) {
    knowledgeRecord.approval.approvedContentSha256 =
      repositoryDiagnosticKnowledgeApprovalContentSha256(value, {
        knowledgeId: knowledgeRecord.knowledgeId,
        version: knowledgeRecord.version,
      });
  }
  value.registryContentSha256 =
    repositoryDiagnosticKnowledgeRegistryContentSha256(value);
  return value;
}

function completeEvidence(body) {
  return ingestExternalResponseBody({
    body,
    receivedAt: '2026-08-26T13:00:00.000Z',
    mediaType: 'application/json',
    sourceCompleteness: {
      status: SOURCE_COMPLETENESS_COMPLETE,
      basis: CAPTURE_TIME_CLAIMED,
    },
  });
}

function withTemporarySourceRoot(callback) {
  const root = mkdtempSync(join(tmpdir(), 'supportloop-sources-'));
  try {
    return callback({ root, rootUrl: pathToFileURL(`${root}/`) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function repositorySourceRegistry(bytes, reference = 'rules/authentication.txt') {
  const value = registry();
  value.governance.sources[0].kind = 'approved_rule';
  value.governance.sources[0].reference =
    `repo://knowledge/sources/${reference}`;
  value.governance.sources[0].sha256 = sha256(bytes);
  return seal(value);
}

function governedHistoryRegistry() {
  const retiredVersion = record({ version: '1' });
  const activeVersion = record({
    version: '2',
    approvedAt: FRESH_APPROVAL_AT,
  });
  const revokedVersion = record({
    character: '7',
    factId: opaque('fact', '8'),
    branchId: opaque('branch', '9'),
    checkId: opaque('check', 'a'),
  });
  return seal(registry({
    records: [retiredVersion, revokedVersion, activeVersion],
    lifecycle: [
      terminalDecision(),
      terminalDecision({
        knowledgeId: opaque('knowledge', '7'),
        state: KNOWLEDGE_RECORD_REVOKED,
        reason: KNOWLEDGE_REVOCATION_CONTENT_INVALIDATED,
      }),
    ],
  }));
}

test('loads only the committed first governed record from an isolated cwd', () => {
  const direct = loadRepositoryDiagnosticKnowledgeRegistry();
  assert.equal(direct.registryVersion, '2');
  assert.equal(direct.approvedKnowledge.length, 1);

  const [approved] = direct.approvedKnowledge;
  assert.equal(approved.knowledgeId, 'knowledge_8c1e4f7a2d9b3056');
  assert.equal(approved.version, '1');
  assert.deepEqual(approved.source, {
    kind: 'approved_rule',
    reference:
      'repo://knowledge/sources/serpapi-spelling-fix-result-state-v1.md',
    sha256:
      'd64b5bf27f98820651776bbb20d8f0db8c548ee0c4651f8689b008a7e49155ab',
  });
  assert.deepEqual(approved.factRules, [
    {
      factId: 'fact_6d2a9f1c8e4b5073',
      locator: {
        kind: LOCATOR_JSON_POINTER,
        pointer: '/search_information/organic_results_state',
      },
    },
  ]);
  assert.deepEqual(approved.branchRules[0].conditions, [
    {
      factId: 'fact_6d2a9f1c8e4b5073',
      operator: 'text_equals',
      expected:
        'Some results for exact spelling but showing fixed spelling',
    },
  ]);
  assert.equal(
    approved.branchRules[0].title,
    'Response data or shape branch'
  );
  assert.deepEqual(approved.checkRules[0].evidenceGapRefs, [
    GAP_SOURCE_COMPLETENESS,
  ]);

  const isolated = mkdtempSync(join(tmpdir(), 'supportloop-registry-'));
  const moduleUrl = new URL(
    '../scripts/diagnostic-knowledge-registry.mjs',
    import.meta.url
  ).href;
  const environment = { ...process.env };
  delete environment.SERPAPI_KEY;

  try {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { loadRepositoryDiagnosticKnowledgeRegistry as load } from ${JSON.stringify(moduleUrl)}; process.stdout.write(JSON.stringify(load()));`,
      ],
      {
        cwd: isolated,
        encoding: 'utf8',
        env: environment,
      }
    );
    assert.deepEqual(JSON.parse(output), direct);
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
});

test('fixed historical resolution is cwd-independent for the first governed version', () => {
  const isolated = mkdtempSync(join(tmpdir(), 'supportloop-history-'));
  const moduleUrl = new URL(
    '../scripts/diagnostic-knowledge-registry.mjs',
    import.meta.url
  ).href;
  const environment = { ...process.env };
  delete environment.SERPAPI_KEY;
  const selector = {
    knowledgeId: 'knowledge_8c1e4f7a2d9b3056',
    version: '1',
  };
  const direct = resolveRepositoryDiagnosticKnowledgeVersion(selector);

  try {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { resolveRepositoryDiagnosticKnowledgeVersion as resolve } from ${JSON.stringify(moduleUrl)}; process.stdout.write(JSON.stringify(resolve(${JSON.stringify(selector)})));`,
      ],
      {
        cwd: isolated,
        encoding: 'utf8',
        env: environment,
      }
    );
    assert.deepEqual(JSON.parse(output), direct);
    assert.equal(direct.approvedKnowledge.knowledgeId, selector.knowledgeId);
    assert.equal(direct.approvedKnowledge.version, selector.version);
    assert.equal(direct.lifecycle.state, KNOWLEDGE_LIFECYCLE_ACTIVE);
    assert.equal(direct.lifecycle.terminalDecision, null);
    assert.equal(direct.eligibleForNewExploration, true);
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
});

test('compiles bounded branch semantics into Slice 9 knowledge', () => {
  const compiled = compileRepositoryDiagnosticKnowledgeRegistry(
    seal(registry())
  );
  assert.equal(compiled.approvedKnowledge.length, 1);

  const approved = compiled.approvedKnowledge[0];
  assert.equal(
    approved.title,
    'Repository-governed diagnostic knowledge'
  );
  assert.equal(
    approved.branchRules[0].title,
    'Authentication or authorization branch'
  );
  assert.equal(
    approved.branchRules[0].description,
    'The observed response facts support investigating an authentication or authorization condition.'
  );
  assert.equal(
    approved.checkRules[0].instruction,
    "Obtain the missing response facts required by the named diagnostic branches while preserving the response evidence's existing request-binding provenance."
  );
});

test('uses binding-neutral fixed text for evidence-acquisition checks', () => {
  const branchFacts = compileRepositoryDiagnosticKnowledgeRegistry(
    seal(registry())
  ).approvedKnowledge[0].checkRules[0].instruction;

  const complete = registry();
  complete.records[0].checkRules[0] = {
    checkId: opaque('check', '6'),
    template: CHECK_TEMPLATE_CAPTURE_COMPLETE_RESPONSE,
    distinguishesBranchIds: [opaque('branch', '5')],
    evidenceGapRefs: [GAP_SOURCE_COMPLETENESS],
  };
  const completeBody = compileRepositoryDiagnosticKnowledgeRegistry(
    seal(complete)
  ).approvedKnowledge[0].checkRules[0].instruction;

  for (const instruction of [branchFacts, completeBody]) {
    assert.doesNotMatch(instruction, /same bound request/i);
    assert.match(
      instruction,
      /preserving the response evidence's existing request-binding provenance/
    );
  }
});

test('provides distinct fixed diagnostic text for every branch template', () => {
  const expected = new Map([
    [
      BRANCH_TEMPLATE_AUTHENTICATION_OR_AUTHORIZATION,
      'Authentication or authorization branch',
    ],
    [
      BRANCH_TEMPLATE_REQUEST_VALIDATION_OR_PARAMETER,
      'Request validation or parameter branch',
    ],
    [
      BRANCH_TEMPLATE_UPSTREAM_SERVICE_OR_DEPENDENCY,
      'Upstream service or dependency branch',
    ],
    [
      BRANCH_TEMPLATE_RESPONSE_DATA_OR_SHAPE,
      'Response data or shape branch',
    ],
  ]);

  for (const [template, title] of expected) {
    const value = registry({
      records: [record({ branchTemplate: template })],
    });
    const compiled = compileRepositoryDiagnosticKnowledgeRegistry(seal(value));
    assert.equal(compiled.approvedKnowledge[0].branchRules[0].title, title);
  }
});

test('governed knowledge drives the isolated Root Cause Explorer consumer', () => {
  const { approvedKnowledge } = compileRepositoryDiagnosticKnowledgeRegistry(
    seal(registry())
  );
  const result = exploreRootCause({
    responseBodyEvidence: completeEvidence(
      '{"error":"Invalid API key supplied"}'
    ),
    approvedKnowledge,
  });

  assert.equal(result.outcome, OUTCOME_BRANCHES_IDENTIFIED);
  assert.deepEqual(
    result.diagnosticBranches.map((branch) => branch.title),
    ['Authentication or authorization branch']
  );
  assert.equal(result.claimBoundary.explorationOnly, true);
  assert.equal(result.claimBoundary.cseDeterminesRootCause, true);
});

test('rejects author-controlled branch and check prose', () => {
  for (const mutate of [
    (value) => {
      value.records[0].title = 'Likely root cause';
    },
    (value) => {
      value.records[0].branchRules[0].description = 'Apply this workaround';
    },
    (value) => {
      value.records[0].checkRules[0].instruction = 'Promise a fix';
    },
  ]) {
    const value = registry();
    mutate(value);
    assert.throws(
      () => compileRepositoryDiagnosticKnowledgeRegistry(value),
      /unsupported field/
    );
  }
});

test('requires an authorized approver and an exact trusted source record', () => {
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(
      registry({ approvers: [] })
    ),
    /unauthorized approver/
  );
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(
      registry({ sources: [] })
    ),
    /untrusted source/
  );
});

test('requires approval inside authorization and source trust windows', () => {
  const approverExpired = registry();
  approverExpired.governance.approvers[0].authorizedUntil =
    '2026-08-26T09:00:00.000Z';
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(approverExpired),
    /approver authorization window/
  );

  const sourceExpired = registry();
  sourceExpired.governance.sources[0].trustedUntil =
    '2026-08-26T09:00:00.000Z';
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(sourceExpired),
    /source trust window/
  );
});

test('binds approvals to the source, rules, and chosen branch template', () => {
  const changedSource = seal(registry());
  changedSource.governance.sources[0].sha256 = 'c'.repeat(64);
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(changedSource),
    /approval digest does not match compiled content/
  );

  const changedRule = seal(registry());
  changedRule.records[0].branchRules[0].conditions[0].expected =
    'Different response';
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(changedRule),
    /approval digest does not match compiled content/
  );

  const changedTemplate = seal(registry());
  changedTemplate.records[0].branchRules[0].template =
    BRANCH_TEMPLATE_RESPONSE_DATA_OR_SHAPE;
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(changedTemplate),
    /approval digest does not match compiled content/
  );
});

test('binds governance, lifecycle, and approvals to the registry digest', () => {
  const value = seal(registry());
  value.governance.policyVersion = '2';
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(value),
    /registryContentSha256 does not match/
  );
});

test('accepts only bounded repository or HTTPS source reference forms', () => {
  const userinfo = registry();
  userinfo.governance.sources[0].reference =
    'https://name:secret@docs.example.test/rules';
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(userinfo),
    /without userinfo/
  );

  const insecure = registry();
  insecure.governance.sources[0].reference =
    'http://docs.example.test/rules';
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(insecure),
    /absolute HTTPS URL/
  );

  const escaping = registry();
  escaping.governance.sources[0].kind = 'approved_rule';
  escaping.governance.sources[0].reference =
    'repo://knowledge/sources/../outside.json';
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(escaping),
    /repo:\/\/knowledge\/sources\//
  );
});

test('verifies repository-owned source bytes under an explicit source root', () => {
  withTemporarySourceRoot(({ root, rootUrl }) => {
    const bytes = Buffer.from('approved diagnostic source\n', 'utf8');
    mkdirSync(join(root, 'rules'));
    writeFileSync(join(root, 'rules', 'authentication.txt'), bytes);
    const value = repositorySourceRegistry(bytes);

    assert.doesNotThrow(() =>
      compileRepositoryDiagnosticKnowledgeRegistry(value, {
        repositorySourceRootUrl: rootUrl,
      })
    );
  });
});

test('rejects missing or tampered repository-owned source bytes', () => {
  withTemporarySourceRoot(({ root, rootUrl }) => {
    mkdirSync(join(root, 'rules'));
    const bytes = Buffer.from('approved diagnostic source\n', 'utf8');
    const value = repositorySourceRegistry(bytes);

    assert.throws(
      () => compileRepositoryDiagnosticKnowledgeRegistry(value, {
        repositorySourceRootUrl: rootUrl,
      }),
      /could not be verified/
    );

    writeFileSync(join(root, 'rules', 'authentication.txt'), 'tampered\n');
    assert.throws(
      () => compileRepositoryDiagnosticKnowledgeRegistry(value, {
        repositorySourceRootUrl: rootUrl,
      }),
      /SHA-256 does not match/
    );
  });
});

test('historical resolution verifies repository-owned source bytes', () => {
  withTemporarySourceRoot(({ root, rootUrl }) => {
    const bytes = Buffer.from('historical approved diagnostic source\n', 'utf8');
    mkdirSync(join(root, 'rules'));
    writeFileSync(join(root, 'rules', 'authentication.txt'), bytes);
    const value = repositorySourceRegistry(bytes);
    value.lifecycle = [terminalDecision()];
    seal(value);

    const resolved = resolveRepositoryDiagnosticKnowledgeVersionForReview(
      value,
      { knowledgeId: opaque('knowledge', '3'), version: '1' },
      { repositorySourceRootUrl: rootUrl }
    );
    assert.equal(resolved.lifecycle.state, KNOWLEDGE_RECORD_RETIRED);

    writeFileSync(join(root, 'rules', 'authentication.txt'), 'tampered\n');
    assert.throws(
      () => resolveRepositoryDiagnosticKnowledgeVersionForReview(
        value,
        { knowledgeId: opaque('knowledge', '3'), version: '1' },
        { repositorySourceRootUrl: rootUrl }
      ),
      /SHA-256 does not match/
    );
  });
});

test('rejects repository source directories, symlinks, and root escape', () => {
  withTemporarySourceRoot(({ root, rootUrl }) => {
    mkdirSync(join(root, 'rules'));
    const escapingValue = repositorySourceRegistry(
      Buffer.from('outside\n'),
      '/outside.txt'
    );
    assert.throws(
      () => compileRepositoryDiagnosticKnowledgeRegistry(escapingValue, {
        repositorySourceRootUrl: rootUrl,
      }),
      /escapes the fixed source root/
    );

    mkdirSync(join(root, 'rules', 'directory.txt'));
    const directoryValue = repositorySourceRegistry(
      Buffer.from('not a file'),
      'rules/directory.txt'
    );
    assert.throws(
      () => compileRepositoryDiagnosticKnowledgeRegistry(directoryValue, {
        repositorySourceRootUrl: rootUrl,
      }),
      /not a regular file/
    );

    const outside = join(root, '..', 'outside-source.txt');
    writeFileSync(outside, 'outside\n');
    symlinkSync(outside, join(root, 'rules', 'linked.txt'));
    const linkedValue = repositorySourceRegistry(
      Buffer.from('outside\n'),
      'rules/linked.txt'
    );
    assert.throws(
      () => compileRepositoryDiagnosticKnowledgeRegistry(linkedValue, {
        repositorySourceRootUrl: rootUrl,
      }),
      /not a regular file/
    );
    rmSync(outside, { force: true });
  });
});

test('does not fetch HTTPS sources during deterministic compilation', () => {
  assert.doesNotThrow(() =>
    compileRepositoryDiagnosticKnowledgeRegistry(seal(registry()), {
      repositorySourceRootUrl: new URL('file:///path/that/does/not/exist/'),
    })
  );
});

test('requires opaque governance and knowledge identifiers', () => {
  const value = registry();
  value.records[0].branchRules[0].branchId =
    'root_cause_is_invalid_credentials';
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(value),
    /opaque branch_ identifier/
  );
});

test('enforces fixed check-template semantics', () => {
  const branchA = opaque('branch', '5');
  const branchB = opaque('branch', '7');
  const factId = opaque('fact', '4');

  const compare = registry();
  compare.records[0].branchRules.push({
    branchId: branchB,
    template: BRANCH_TEMPLATE_RESPONSE_DATA_OR_SHAPE,
    conditions: [
      {
        factId,
        operator: PREDICATE_TEXT_INCLUDES,
        expected: 'API key',
      },
    ],
  });
  compare.records[0].checkRules[0] = {
    checkId: opaque('check', '6'),
    template: CHECK_TEMPLATE_COMPARE_NAMED_BRANCHES,
    distinguishesBranchIds: [branchA, branchB],
    evidenceGapRefs: [],
  };
  assert.doesNotThrow(() => seal(compare));

  const oneBranch = registry();
  oneBranch.records[0].checkRules[0].template =
    CHECK_TEMPLATE_COMPARE_NAMED_BRANCHES;
  oneBranch.records[0].checkRules[0].evidenceGapRefs = [];
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(oneBranch),
    /at least two branches/
  );

  const unrelated = registry();
  unrelated.records[0].checkRules[0].evidenceGapRefs = [
    `fact:${opaque('fact', '9')}`,
  ];
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(unrelated),
    /unrelated to its named branches/
  );

  const completeness = registry();
  completeness.records[0].checkRules[0] = {
    checkId: opaque('check', '6'),
    template: CHECK_TEMPLATE_CAPTURE_COMPLETE_RESPONSE,
    distinguishesBranchIds: [branchA],
    evidenceGapRefs: [GAP_SOURCE_COMPLETENESS],
  };
  assert.doesNotThrow(() => seal(completeness));
});

test('active-only compilation excludes terminal knowledge versions', () => {
  const compiled = compileRepositoryDiagnosticKnowledgeRegistry(
    governedHistoryRegistry()
  );

  assert.deepEqual(
    compiled.approvedKnowledge.map((entry) => [
      entry.knowledgeId,
      entry.version,
    ]),
    [[opaque('knowledge', '3'), '2']]
  );
});

test('resolves an exact retired version for historical replay provenance', () => {
  const resolved = resolveRepositoryDiagnosticKnowledgeVersionForReview(
    governedHistoryRegistry(),
    { knowledgeId: opaque('knowledge', '3'), version: '1' }
  );

  assert.equal(resolved.approvedKnowledge.knowledgeId, opaque('knowledge', '3'));
  assert.equal(resolved.approvedKnowledge.version, '1');
  assert.equal(resolved.lifecycle.state, KNOWLEDGE_RECORD_RETIRED);
  assert.deepEqual(resolved.lifecycle.terminalDecision, terminalDecision());
  assert.equal(resolved.eligibleForNewExploration, false);
  assert.equal(Object.isFrozen(resolved), true);
  assert.equal(Object.isFrozen(resolved.approvedKnowledge), true);
});

test('resolves an exact revoked version with its current revoked state', () => {
  const resolved = resolveRepositoryDiagnosticKnowledgeVersionForReview(
    governedHistoryRegistry(),
    { knowledgeId: opaque('knowledge', '7'), version: '1' }
  );

  assert.equal(resolved.approvedKnowledge.knowledgeId, opaque('knowledge', '7'));
  assert.equal(resolved.approvedKnowledge.version, '1');
  assert.equal(resolved.lifecycle.state, KNOWLEDGE_RECORD_REVOKED);
  assert.equal(
    resolved.lifecycle.terminalDecision.reason,
    KNOWLEDGE_REVOCATION_CONTENT_INVALIDATED
  );
  assert.equal(resolved.eligibleForNewExploration, false);
});

test('fails closed when an exact knowledge ID or version is unknown', () => {
  const value = governedHistoryRegistry();
  assert.throws(
    () => resolveRepositoryDiagnosticKnowledgeVersionForReview(
      value,
      { knowledgeId: opaque('knowledge', '9'), version: '1' }
    ),
    /has no exact record/
  );
  assert.throws(
    () => resolveRepositoryDiagnosticKnowledgeVersionForReview(
      value,
      { knowledgeId: opaque('knowledge', '3'), version: '9' }
    ),
    /has no exact record/
  );
  assert.throws(
    () => resolveRepositoryDiagnosticKnowledgeVersion({
      knowledgeId: opaque('knowledge', '3'),
      version: '1',
    }),
    /has no exact record/
  );
});

test('historical resolution does not change active-only eligibility', () => {
  const value = governedHistoryRegistry();
  const before = compileRepositoryDiagnosticKnowledgeRegistry(value);
  const active = resolveRepositoryDiagnosticKnowledgeVersionForReview(
    value,
    { knowledgeId: opaque('knowledge', '3'), version: '2' }
  );
  resolveRepositoryDiagnosticKnowledgeVersionForReview(
    value,
    { knowledgeId: opaque('knowledge', '3'), version: '1' }
  );
  const after = compileRepositoryDiagnosticKnowledgeRegistry(value);

  assert.deepEqual(after, before);
  assert.equal(active.lifecycle.state, KNOWLEDGE_LIFECYCLE_ACTIVE);
  assert.equal(active.lifecycle.terminalDecision, null);
  assert.equal(active.eligibleForNewExploration, true);
  assert.deepEqual(
    after.approvedKnowledge.map((entry) => [entry.knowledgeId, entry.version]),
    [[opaque('knowledge', '3'), '2']]
  );
});

test('never substitutes a higher active version for the exact historical version', () => {
  const resolved = resolveRepositoryDiagnosticKnowledgeVersionForReview(
    governedHistoryRegistry(),
    { knowledgeId: opaque('knowledge', '3'), version: '1' }
  );

  assert.equal(resolved.approvedKnowledge.version, '1');
  assert.equal(resolved.lifecycle.state, KNOWLEDGE_RECORD_RETIRED);
  assert.notEqual(resolved.approvedKnowledge.version, '2');
});

test('makes reactivation of a terminal version unrepresentable', () => {
  const value = registry({ lifecycle: [terminalDecision()] });
  assert.deepEqual(
    compileRepositoryDiagnosticKnowledgeRegistry(seal(value))
      .approvedKnowledge,
    []
  );

  const activeTransition = registry({
    lifecycle: [terminalDecision({ state: 'active' })],
  });
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(activeTransition),
    /must be retired or revoked/
  );

  const mutableStatus = registry();
  mutableStatus.records[0].status = 'active';
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(mutableStatus),
    /unsupported field/
  );
});

test('requires a higher version and fresh approval after terminal state', () => {
  const staleApproval = registry({
    records: [record({ version: '1' }), record({ version: '2' })],
    lifecycle: [terminalDecision()],
  });
  assert.throws(
    () => repositoryDiagnosticKnowledgeApprovalContentSha256(staleApproval, {
      knowledgeId: opaque('knowledge', '3'),
      version: '1',
    }),
    /fresh approval after every terminal decision/
  );

  const lowerVersion = registry({
    records: [
      record({ version: '2' }),
      record({ version: '1', approvedAt: FRESH_APPROVAL_AT }),
    ],
    lifecycle: [terminalDecision({ version: '2' })],
  });
  assert.throws(
    () => repositoryDiagnosticKnowledgeApprovalContentSha256(lowerVersion, {
      knowledgeId: opaque('knowledge', '3'),
      version: '2',
    }),
    /must be higher than every terminal version/
  );
});

test('enforces bounded retirement and revocation reasons', () => {
  const wrongRetirementReason = registry({
    lifecycle: [
      terminalDecision({
        state: KNOWLEDGE_RECORD_RETIRED,
        reason: KNOWLEDGE_REVOCATION_APPROVAL_WITHDRAWN,
      }),
    ],
  });
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(wrongRetirementReason),
    /reason is not valid for retired/
  );

  const wrongRevocationReason = registry({
    lifecycle: [
      terminalDecision({
        state: KNOWLEDGE_RECORD_REVOKED,
        reason: KNOWLEDGE_RETIREMENT_OBSOLETE,
      }),
    ],
  });
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(wrongRevocationReason),
    /reason is not valid for revoked/
  );
});

test('requires authorized and chronological terminal decisions', () => {
  const unauthorized = registry({
    lifecycle: [terminalDecision({ decidedBy: opaque('approver', '9') })],
  });
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(unauthorized),
    /references unauthorized approver/
  );

  const beforeApproval = registry({
    lifecycle: [
      terminalDecision({ decidedAt: '2026-08-26T09:00:00.000Z' }),
    ],
  });
  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(beforeApproval),
    /cannot precede approval/
  );
});

test('rejects multiple active versions of one knowledge record', () => {
  const value = registry({
    records: [
      record({ version: '1' }),
      record({ version: '2', approvedAt: FRESH_APPROVAL_AT }),
    ],
    lifecycle: [terminalDecision({ version: '1' })],
  });
  const sealed = seal(value);
  sealed.lifecycle = [];

  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(sealed),
    /more than one active version/
  );
});

test('rejects duplicate active fact, branch, or check identities', () => {
  const first = record({ character: '3' });
  const second = record({
    character: '7',
    branchId: opaque('branch', '8'),
    checkId: opaque('check', '9'),
  });
  const value = registry({
    records: [first, second],
    lifecycle: [
      terminalDecision({
        knowledgeId: opaque('knowledge', '7'),
      }),
    ],
  });
  const sealed = seal(value);
  sealed.lifecycle = [];

  assert.throws(
    () => compileRepositoryDiagnosticKnowledgeRegistry(sealed),
    /duplicate factId/
  );
});

test('does not mutate registry authoring input', () => {
  const value = seal(registry());
  const before = clone(value);
  compileRepositoryDiagnosticKnowledgeRegistry(value);
  assert.deepEqual(value, before);
});
