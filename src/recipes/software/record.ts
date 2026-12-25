import { usageError, type CliResult } from '../../cli/errors.js';
import type { Deps } from '../../core/deps.js';
import { ok } from '../../core/result.js';
import { toolNames } from '../../core/tools.js';
import { flags, flagText, program } from '../../names.js';
import type { CheckedRecord, RecordCheck, RecordCheckInput } from '../entry.js';
import { softwareRequestPoints } from './request-points.js';
import { mergedStage } from './board.js';
import { githubRepoOf, mergeCheck, parsePrNumber, readMergedPr, RECORD_READER } from './github-pr.js';

/**
 * Check a merged PR on GitHub and give the record that the core writes. The repo comes from the URL of the project.
 * The PR number is checked first, so a bad number is a usage error (exit 2) before any call of `gh`. Every other fault is a
 * failure (exit 1). This is the only place that makes a `CheckedRecord` for the software recipe.
 */
const checkMergedPr = async (deps: Deps, input: RecordCheckInput): Promise<CliResult<CheckedRecord>> => {
  const number = parsePrNumber(input.ref, flagText(flags.ref));
  if (!number.ok) return number;
  const repo = githubRepoOf(input.project.url ?? '', RECORD_READER);
  if (!repo.ok) return repo;
  const read = await readMergedPr(deps, { repo: repo.value, number: number.value });
  if (!read.ok) return read;
  const pr = read.value;
  return ok({
    stage: mergedStage,
    ref: String(pr.number),
    head: pr.prHead,
    summary: pr.mergeCommit === null ? `PR ${pr.number}, no merge commit` : `PR ${pr.number}, merge commit ${pr.mergeCommit}`,
  } as CheckedRecord);
};

/** The record check of the software recipe: a PR of the project that is merged. */
export const softwareRecordCheck: RecordCheck = {
  point: softwareRequestPoints[0].id,
  summary: 'record a merged PR',
  refHelp:
    `the number of the PR. ${program} reads the PR with ${toolNames.gh} and records the merge only when the PR is merged. ` +
    'It never merges a PR.',
  parseRef: (text) => {
    const number = parsePrNumber(text, flagText(flags.ref));
    return number.ok ? ok(String(number.value)) : number;
  },
  parseHead: (text) => (mergeCheck.shaPattern.test(text) ? ok(text) : usageError('the head must be 40 lowercase hex digits')),
  check: checkMergedPr,
};
