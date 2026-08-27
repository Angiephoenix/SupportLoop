#!/usr/bin/env node
// scripts/root-cause-explorer-cli.mjs
//
// Recovers an interrupted canonical Root Cause Explorer step or validates a
// persisted historical result in replay mode. Both paths consume only the
// investigation artifact and the fixed repository knowledge registry.

import { pathToFileURL } from 'node:url';

import {
  displayPath,
  loadInvestigation,
  printTimelineView,
} from './investigation.mjs';
import {
  assertValidRootCauseExplorerTimelineStep,
  printRootCauseExplorerTimelineResult,
  recordRootCauseExplorerTimelineStep,
  ROOT_CAUSE_EXPLORER_STEP_ID,
} from './root-cause-explorer-lifecycle.mjs';
import {
  assertLegalVerdictTimelinePhase,
  VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER,
  VERDICT_PHASE_FINALIZED,
} from './verdict-timeline.mjs';

function parseArgs(argv) {
  let investigationPath = null;
  let replay = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--investigation') {
      if (investigationPath !== null) {
        throw new Error('--investigation may be supplied only once');
      }
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--investigation requires a file path');
      }
      investigationPath = value;
      index += 1;
      continue;
    }
    if (arg === '--replay') {
      if (replay) throw new Error('--replay may be supplied only once');
      replay = true;
      continue;
    }
    throw new Error(`unsupported argument: ${arg}`);
  }

  if (!investigationPath) {
    throw new Error(
      'usage: node scripts/root-cause-explorer-cli.mjs --investigation <artifact.json> [--replay]'
    );
  }
  return { investigationPath, replay };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const investigationState = await loadInvestigation(args.investigationPath);
  const phase = assertLegalVerdictTimelinePhase(investigationState.artifact);

  if (args.replay) {
    if (phase.phase !== VERDICT_PHASE_FINALIZED) {
      throw new Error(
        `--replay requires ${VERDICT_PHASE_FINALIZED} phase; current phase is ${phase.phase}`
      );
    }
    const step = investigationState.artifact.timeline.at(-1);
    if (step.id !== ROOT_CAUSE_EXPLORER_STEP_ID) {
      throw new Error(
        'finalized legacy Timeline has no persisted Root Cause Explorer result; replay requires a separate explicit migration or re-analysis contract'
      );
    }
    const replay =
      phase.matchedIssue === null
        ? {
            historicalKnowledge: [],
          }
        : assertValidRootCauseExplorerTimelineStep(
            investigationState.artifact.timeline,
            step
          );
    printRootCauseExplorerTimelineResult(step);
    console.log('\nHistorical replay validation passed.');
    console.log(`Investigation: ${displayPath(investigationState.filePath)}`);
    console.log(
      `Exact historical knowledge versions: ${replay.historicalKnowledge.length}`
    );
    for (const knowledge of replay.historicalKnowledge) {
      console.log(
        `- ${knowledge.knowledgeId}:${knowledge.version} | used as ${knowledge.lifecycleStateAtExecution} | current state ${knowledge.currentLifecycleState} | eligible for new exploration: ${knowledge.eligibleForNewExploration}`
      );
    }
    console.log(
      'The persisted investigation was not modified and no historical search was rerun.'
    );
    return;
  }

  if (phase.phase !== VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER) {
    throw new Error(
      `Root Cause Explorer execution requires ${VERDICT_PHASE_AWAITING_ROOT_CAUSE_EXPLORER} phase; current phase is ${phase.phase}`
    );
  }

  const entry = await recordRootCauseExplorerTimelineStep(
    investigationState
  );
  const finalized = assertLegalVerdictTimelinePhase(
    investigationState.artifact
  );
  if (finalized.phase !== VERDICT_PHASE_FINALIZED) {
    throw new Error(
      'Root Cause Explorer did not reach the finalized Timeline phase'
    );
  }

  printRootCauseExplorerTimelineResult(entry);
  console.log(`\nInvestigation: ${displayPath(investigationState.filePath)}`);
  console.log(
    `Timeline step: ${entry.sequence}. ${entry.id} | ${entry.status}`
  );
  printTimelineView(investigationState.artifact, {
    filePath: investigationState.filePath,
  });
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((error) => {
    console.error('Fatal error:', error.message || error);
    process.exit(1);
  });
}
