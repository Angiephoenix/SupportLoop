#!/usr/bin/env node
// scripts/playground-evidence-relevance-persistence.mjs
//
// Slice 3 persists a CSE submission that has already passed the Slice 2
// capture boundary. It is intentionally non-orchestrated foundation work.
// The current Verdict flow does not pause at the required checkpoint.
//
// This module does not create submissions, infer judgments, persist skipped
// relevance steps, run Verdict, or produce downstream guidance.

import { pathToFileURL } from 'node:url';

import {
  displayPath,
  recordTimelineStep,
  TIMELINE_STATUS_COMPLETED,
  TIMELINE_STATUS_FAILED,
  TIMELINE_STATUS_SKIPPED,
} from './investigation.mjs';
import {
  loadPlaygroundEvidenceRelevanceSubmission,
} from './playground-evidence-relevance-submission.mjs';

export const PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID =
  'playground_evidence_relevance';

export const NEXT_BEST_ACTION_STEP_ID = 'next_best_action';
export const CUSTOMER_COMMUNICATION_STEP_ID =
  'customer_communication_strategy';

const GUIDED_INTAKE_STEP_ID = 'guided_intake';
const ISSUE_MATCHING_STEP_ID = 'issue_matching';
const REPORTED_RERUN_STEP_ID = 'reported_search_rerun';
const CUSTOMER_RERUN_STEP_ID = 'customer_search_rerun';
const REQUEST_COMPARISON_STEP_ID = 'request_comparison';
const RESPONSE_COMPARISON_STEP_ID = 'response_shape_comparison';

const TERMINAL_TIMELINE_STATUSES = new Set([
  TIMELINE_STATUS_COMPLETED,
  TIMELINE_STATUS_SKIPPED,
  TIMELINE_STATUS_FAILED,
]);

const DOWNSTREAM_STEP_IDS = new Set([
  NEXT_BEST_ACTION_STEP_ID,
  CUSTOMER_COMMUNICATION_STEP_ID,
]);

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

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function canonicalTimestamp(now) {
  const parsed = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('persistence time must be a valid date');
  }
  return parsed.toISOString();
}

function assertTimelineStructure(timeline) {
  if (!Array.isArray(timeline)) {
    throw new Error('investigation artifact.timeline must be an array');
  }
  if (timeline.length === 0) {
    throw new Error('investigation artifact.timeline must not be empty');
  }

  const indexesById = new Map();

  timeline.forEach((step, index) => {
    const label = `investigation artifact.timeline[${index}]`;
    assertPlainObject(step, label);

    const id = requireNonEmptyString(step.id, `${label}.id`);
    if (indexesById.has(id)) {
      throw new Error(`investigation Timeline contains duplicate step ${id}`);
    }
    indexesById.set(id, index);

    if (step.sequence !== index + 1) {
      throw new Error(
        `${label}.sequence must be ${index + 1} before a new step can be appended`
      );
    }
    if (!TERMINAL_TIMELINE_STATUSES.has(step.status)) {
      throw new Error(`${label}.status is not a terminal Timeline status`);
    }
  });

  return indexesById;
}

function requireStep(indexesById, id) {
  const index = indexesById.get(id);
  if (index === undefined) {
    throw new Error(`investigation Timeline is missing required step ${id}`);
  }
  return index;
}

function assertCompletedStep(timeline, index, id) {
  if (timeline[index].status !== TIMELINE_STATUS_COMPLETED) {
    throw new Error(`${id} must be completed before relevance can be persisted`);
  }
}

// Validates the append position only. Submission and semantic judgment
// validation remain owned by the Slice 2 loader and Slice 1 validator.
export function assertInvestigationReadyForPlaygroundEvidenceRelevancePersistence(
  artifact
) {
  assertPlainObject(artifact, 'investigation artifact');
  const indexesById = assertTimelineStructure(artifact.timeline);

  if (indexesById.has(PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID)) {
    throw new Error(
      'investigation already contains a playground_evidence_relevance step'
    );
  }

  for (const id of DOWNSTREAM_STEP_IDS) {
    if (indexesById.has(id)) {
      throw new Error(
        `investigation already contains downstream step ${id}; relevance cannot be inserted into historical Timeline entries`
      );
    }
  }

  const guidedIntakeIndex = requireStep(
    indexesById,
    GUIDED_INTAKE_STEP_ID
  );
  const issueMatchingIndex = requireStep(
    indexesById,
    ISSUE_MATCHING_STEP_ID
  );
  const reportedRerunIndex = requireStep(
    indexesById,
    REPORTED_RERUN_STEP_ID
  );
  const customerRerunIndex = requireStep(
    indexesById,
    CUSTOMER_RERUN_STEP_ID
  );
  const requestComparisonIndex = requireStep(
    indexesById,
    REQUEST_COMPARISON_STEP_ID
  );
  const responseComparisonIndex = requireStep(
    indexesById,
    RESPONSE_COMPARISON_STEP_ID
  );

  if (guidedIntakeIndex !== 0) {
    throw new Error('guided_intake must be the first Timeline step');
  }
  assertCompletedStep(
    artifact.timeline,
    guidedIntakeIndex,
    GUIDED_INTAKE_STEP_ID
  );
  assertCompletedStep(
    artifact.timeline,
    issueMatchingIndex,
    ISSUE_MATCHING_STEP_ID
  );

  const checkpointIndexes = [
    guidedIntakeIndex,
    issueMatchingIndex,
    reportedRerunIndex,
    customerRerunIndex,
    requestComparisonIndex,
    responseComparisonIndex,
  ];

  for (let index = 1; index < checkpointIndexes.length; index += 1) {
    if (checkpointIndexes[index] <= checkpointIndexes[index - 1]) {
      throw new Error(
        'investigation rerun and comparison steps are not in canonical order'
      );
    }
  }

  if (responseComparisonIndex !== artifact.timeline.length - 1) {
    throw new Error(
      'response_shape_comparison must be the final current Timeline step before relevance is persisted'
    );
  }

  return artifact;
}

export async function persistPlaygroundEvidenceRelevanceSubmission({
  investigationPath,
  submissionPath,
  now = new Date(),
}) {
  const loaded = await loadPlaygroundEvidenceRelevanceSubmission({
    investigationPath,
    submissionPath,
  });

  assertInvestigationReadyForPlaygroundEvidenceRelevancePersistence(
    loaded.artifact
  );

  const persistedAt = canonicalTimestamp(now);
  const entry = await recordTimelineStep(
    loaded.investigationPath,
    loaded.artifact,
    {
      id: PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
      status: TIMELINE_STATUS_COMPLETED,
      reason:
        'CSE-confirmed Playground evidence relevance judgments were validated and persisted',
      startedAt: persistedAt,
      completedAt: persistedAt,
      inputs: {
        submission: {
          schemaVersion: loaded.submission.schemaVersion,
          kind: loaded.submission.kind,
          investigationId: loaded.submission.investigationId,
        },
      },
      provenance: {
        component:
          'scripts/playground-evidence-relevance-persistence.mjs',
        captureBoundary: 'cse_submission_file',
      },
      result: loaded.result,
    },
    { now: persistedAt }
  );

  return {
    ...loaded,
    entry,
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
      'usage: node scripts/playground-evidence-relevance-persistence.mjs --investigation <artifact.json> --submission <cse-judgment.json>'
    );
  }

  return parsed;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const persisted = await persistPlaygroundEvidenceRelevanceSubmission(args);
  const judgmentCount = persisted.result.assessments.reduce(
    (total, assessment) => total + assessment.judgments.length,
    0
  );

  console.log('CSE judgment submission was persisted.');
  console.log(`Investigation: ${displayPath(persisted.investigationPath)}`);
  console.log(
    `Timeline step: ${persisted.entry.sequence}. ${persisted.entry.id} | ${persisted.entry.status}`
  );
  console.log(`Observations: ${persisted.observations.length}`);
  console.log(`Scoped judgments: ${judgmentCount}`);
  console.log('No downstream guidance was produced.');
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
