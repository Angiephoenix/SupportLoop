#!/usr/bin/env node
// scripts/playground-evidence-relevance-submission.mjs
//
// Slice 2 is the explicit CSE judgment-capture boundary. It accepts a
// CSE-authored JSON submission, binds it to one persisted investigation, and
// delegates relevance validation to the Slice 1 contract.
//
// This module does not create judgments, supply defaults, infer behaviours,
// classify evidence, persist submissions, or write Timeline steps.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  displayPath,
  loadInvestigation,
} from './investigation.mjs';
import {
  assemblePlaygroundObservations,
  assertValidPlaygroundEvidenceRelevanceResult,
  BEHAVIOUR_SOURCE_CUSTOMER_DESCRIPTION,
  BEHAVIOUR_SOURCE_MATCHED_ISSUE,
  CLASSIFICATION_DIRECT_REPRODUCTION,
} from './playground-evidence-relevance.mjs';
import { SOURCE_FIXTURE } from './rerun.mjs';

export const RELEVANCE_SUBMISSION_SCHEMA_VERSION = 1;
export const RELEVANCE_SUBMISSION_KIND =
  'playground_evidence_relevance_judgment';

const SUBMISSION_KEYS = [
  'schemaVersion',
  'kind',
  'investigationId',
  'result',
];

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

function requireField(value, key, label) {
  if (!hasOwn(value, key)) {
    throw new Error(`${label}.${key} is required`);
  }
  return value[key];
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function assertArtifact(artifact) {
  assertPlainObject(artifact, 'investigation artifact');
  assertPlainObject(artifact.investigation, 'investigation artifact.investigation');

  const investigationId = requireNonEmptyString(
    requireField(
      artifact.investigation,
      'id',
      'investigation artifact.investigation'
    ),
    'investigation artifact.investigation.id'
  );

  if (!Array.isArray(artifact.timeline)) {
    throw new Error('investigation artifact.timeline must be an array');
  }
  if (!isPlainObject(artifact.context)) {
    throw new Error('investigation artifact.context must be a plain object');
  }

  return investigationId;
}

function matchedIssueFact(artifact) {
  const matchingSteps = artifact.timeline.filter(
    (step) => isPlainObject(step) && step.id === 'issue_matching'
  );

  if (matchingSteps.length !== 1) {
    throw new Error(
      'investigation must contain exactly one issue_matching step to resolve a matched_issue reference'
    );
  }

  const step = matchingSteps[0];
  if (step.status !== 'completed') {
    throw new Error(
      'issue_matching must be completed to resolve a matched_issue reference'
    );
  }

  const issueNumber = step.result?.selectedIssue?.number;
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    throw new Error(
      'issue_matching has no selected issue for a matched_issue reference'
    );
  }

  const corpusSha256 = step.provenance?.corpus?.sha256;
  if (
    typeof corpusSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(corpusSha256)
  ) {
    throw new Error(
      'issue_matching has no valid corpus SHA-256 for a matched_issue reference'
    );
  }

  return { issueNumber, corpusSha256 };
}

function assertCustomerDescriptionReferenceResolves(artifact) {
  if (
    typeof artifact.context.customerDescription !== 'string' ||
    artifact.context.customerDescription.trim() === ''
  ) {
    throw new Error(
      'customer_description reference does not resolve to a non-empty context.customerDescription'
    );
  }
}

function assertMatchedIssueReferenceResolves(artifact, reference) {
  const fact = matchedIssueFact(artifact);

  if (reference.issueNumber !== fact.issueNumber) {
    throw new Error(
      'matched_issue reference issueNumber does not match the investigation selected issue'
    );
  }
  if (reference.corpusSha256 !== fact.corpusSha256) {
    throw new Error(
      'matched_issue reference corpusSha256 does not match the investigation corpus'
    );
  }
}

function assertBehaviourReferencesResolve(artifact, result) {
  for (const assessment of result.assessments) {
    for (const judgment of assessment.judgments) {
      const behaviour = judgment.behaviourUnderReview;
      if (behaviour === null) continue;

      if (behaviour.source === BEHAVIOUR_SOURCE_CUSTOMER_DESCRIPTION) {
        assertCustomerDescriptionReferenceResolves(artifact);
        continue;
      }

      if (behaviour.source === BEHAVIOUR_SOURCE_MATCHED_ISSUE) {
        assertMatchedIssueReferenceResolves(artifact, behaviour.reference);
      }
    }
  }
}

function isCanonicalUtcTimestamp(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;

  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function responseOwnerStep(artifact, observationRef) {
  const owners = artifact.timeline.filter(
    (step) =>
      isPlainObject(step) &&
      step.id === observationRef.responseOwnerStepId
  );

  if (owners.length !== 1) {
    throw new Error(
      'direct reproduction evidence must resolve to exactly one response-owning Timeline step'
    );
  }

  return owners[0];
}

function assertDirectEvidenceProvenance(artifact, result) {
  for (const assessment of result.assessments) {
    const hasDirectJudgment = assessment.judgments.some(
      (judgment) =>
        judgment.classification === CLASSIFICATION_DIRECT_REPRODUCTION
    );
    if (!hasDirectJudgment) continue;

    const owner = responseOwnerStep(artifact, assessment.observationRef);
    const servedFrom = owner.result?.servedFrom;
    if (typeof servedFrom !== 'string' || servedFrom.trim() === '') {
      throw new Error(
        'direct reproduction evidence requires a recorded response source'
      );
    }
    if (servedFrom === SOURCE_FIXTURE) {
      throw new Error(
        'committed fixtures cannot support direct reproduction evidence'
      );
    }
    if (!isCanonicalUtcTimestamp(owner.result?.retrievedAt)) {
      throw new Error(
        'direct reproduction evidence requires a canonical recorded retrieval time'
      );
    }
  }
}

function validateSubmission(artifact, submission) {
  const investigationId = assertArtifact(artifact);

  assertPlainObject(submission, 'submission');
  assertAllowedKeys(submission, SUBMISSION_KEYS, 'submission');

  const schemaVersion = requireField(submission, 'schemaVersion', 'submission');
  if (schemaVersion !== RELEVANCE_SUBMISSION_SCHEMA_VERSION) {
    throw new Error(
      `submission.schemaVersion must be ${RELEVANCE_SUBMISSION_SCHEMA_VERSION}`
    );
  }

  const kind = requireNonEmptyString(
    requireField(submission, 'kind', 'submission'),
    'submission.kind'
  );
  if (kind !== RELEVANCE_SUBMISSION_KIND) {
    throw new Error(`submission.kind must be ${RELEVANCE_SUBMISSION_KIND}`);
  }

  const submittedInvestigationId = requireNonEmptyString(
    requireField(submission, 'investigationId', 'submission'),
    'submission.investigationId'
  );
  if (submittedInvestigationId !== investigationId) {
    throw new Error(
      'submission.investigationId does not match the investigation artifact'
    );
  }

  const observations = assemblePlaygroundObservations(artifact.timeline);
  if (observations.length === 0) {
    throw new Error(
      'investigation contains no executable re-run observation to judge'
    );
  }

  const result = requireField(submission, 'result', 'submission');
  assertValidPlaygroundEvidenceRelevanceResult(observations, result);
  assertDirectEvidenceProvenance(artifact, result);
  assertBehaviourReferencesResolve(artifact, result);

  return { observations, result };
}

// Validates a submission already supplied by a CSE and returns that exact
// object. It never fills missing fields or changes the investigation artifact.
export function assertValidPlaygroundEvidenceRelevanceSubmission(
  artifact,
  submission
) {
  validateSubmission(artifact, submission);
  return submission;
}

function resolveInputPath(filePath, label) {
  const supplied = requireNonEmptyString(filePath, label);
  return path.isAbsolute(supplied)
    ? supplied
    : path.resolve(process.cwd(), supplied);
}

function parseJson(raw, label) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} is not valid JSON: ${err.message}`);
  }
}

// Loads both explicit inputs and returns validated state for a future Timeline
// persistence adapter. This function performs no writes.
export async function loadPlaygroundEvidenceRelevanceSubmission({
  investigationPath,
  submissionPath,
}) {
  const loadedInvestigation = await loadInvestigation(investigationPath);
  const resolvedSubmissionPath = resolveInputPath(
    submissionPath,
    'submission file path'
  );
  const raw = await readFile(resolvedSubmissionPath, 'utf8');
  const submission = parseJson(raw, 'submission file');
  const validated = validateSubmission(
    loadedInvestigation.artifact,
    submission
  );

  return {
    artifact: loadedInvestigation.artifact,
    investigationPath: loadedInvestigation.filePath,
    submission,
    submissionPath: resolvedSubmissionPath,
    observations: validated.observations,
    result: validated.result,
  };
}

function parseArgs(argv) {
  const parsed = {
    investigationPath: null,
    submissionPath: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg !== '--investigation' && arg !== '--submission') {
      throw new Error(`unsupported argument: ${arg}`);
    }

    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`${arg} requires a file path`);
    }

    const key =
      arg === '--investigation' ? 'investigationPath' : 'submissionPath';
    if (parsed[key] !== null) {
      throw new Error(`${arg} may be supplied only once`);
    }

    parsed[key] = value;
    index += 1;
  }

  if (!parsed.investigationPath || !parsed.submissionPath) {
    throw new Error(
      'usage: node scripts/playground-evidence-relevance-submission.mjs --investigation <artifact.json> --submission <cse-judgment.json>'
    );
  }

  return parsed;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const loaded = await loadPlaygroundEvidenceRelevanceSubmission(args);
  const judgmentCount = loaded.result.assessments.reduce(
    (total, assessment) => total + assessment.judgments.length,
    0
  );

  console.log('CSE judgment submission is valid.');
  console.log(`Investigation: ${displayPath(loaded.investigationPath)}`);
  console.log(`Submission: ${displayPath(loaded.submissionPath)}`);
  console.log(`Observations: ${loaded.observations.length}`);
  console.log(`Scoped judgments: ${judgmentCount}`);
  console.log('Investigation artifact was not modified.');
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error('Fatal error:', err.message || err);
    process.exit(1);
  });
}
