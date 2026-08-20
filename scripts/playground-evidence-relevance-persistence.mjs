#!/usr/bin/env node
// scripts/playground-evidence-relevance-persistence.mjs
//
// Persists a CSE submission that has already passed the explicit Slice 2
// capture boundary. Verdict orchestrates around this adapter, while this
// module remains responsible only for validated Timeline persistence.
//
// This module does not create submissions, infer judgments, persist skipped
// relevance steps, run Verdict, or produce downstream guidance.

import { pathToFileURL } from 'node:url';

import {
  displayPath,
  recordTimelineStep,
  TIMELINE_STATUS_COMPLETED,
} from './investigation.mjs';
import {
  loadPlaygroundEvidenceRelevanceSubmission,
} from './playground-evidence-relevance-submission.mjs';
import {
  assertLegalVerdictTimelinePhase,
  PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
  NEXT_BEST_ACTION_STEP_ID,
  CUSTOMER_COMMUNICATION_STEP_ID,
  VERDICT_PHASE_AWAITING_RELEVANCE,
} from './verdict-timeline.mjs';

export {
  PLAYGROUND_EVIDENCE_RELEVANCE_STEP_ID,
  NEXT_BEST_ACTION_STEP_ID,
  CUSTOMER_COMMUNICATION_STEP_ID,
};

function canonicalTimestamp(now) {
  const parsed = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('persistence time must be a valid date');
  }
  return parsed.toISOString();
}

// Validates the append position only. Submission and semantic judgment
// validation remain owned by the Slice 2 loader and Slice 1 validator.
export function assertInvestigationReadyForPlaygroundEvidenceRelevancePersistence(
  artifact
) {
  const state = assertLegalVerdictTimelinePhase(artifact);
  if (state.phase !== VERDICT_PHASE_AWAITING_RELEVANCE) {
    throw new Error(
      `investigation must be in ${VERDICT_PHASE_AWAITING_RELEVANCE} phase before relevance can be persisted; current phase is ${state.phase}`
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
