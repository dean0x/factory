import { alwaysOnRow, at, codeRow } from '../../guards/build.js';
import type { GuardRow } from '../../guards/types.js';
import { commandLines, roles } from '../../names.js';
import { softwareGuardIds } from './guard-parts.js';
import { prWatchCommand } from './words.js';

const { owner, worker } = roles;

/** The rows of the software recipe for the checks of a pull request. The core registry imports nothing from the recipe. */
export const softwareRuleRows: readonly GuardRow[] = [
  alwaysOnRow({
    id: 'pr-watch-reads-only',
    guard: softwareGuardIds.prRules,
    name: 'The watch over a pull request only reads: it never merges, approves or writes, and a pass is a fact about the checks and no approval',
    applies: prWatchCommand,
    harm: false,
    sites: at('src/recipes/software/pr-watch.ts', 'watchPr', 'runWatch', 'outputOf'),
  }),
  alwaysOnRow({
    id: 'pr-watch-head-moved',
    guard: softwareGuardIds.prRules,
    name: 'The watch ends when the pull request has another head, so a pass never counts for a newer head that nobody checked',
    applies: prWatchCommand,
    harm: true,
    sites: at('src/recipes/software/pr-watch.ts', 'loop', 'eventOf'),
  }),
  alwaysOnRow({
    id: 'record-check-gate',
    guard: softwareGuardIds.prRules,
    name: `A merge record checks the setup before it reads the pull request, so a setup with no closed state stops before the network. The record is no proof of the ${owner}.`,
    applies: commandLines.itemRecord,
    harm: false,
    sites: at('src/board/edit.ts', 'checkRecordSetup'),
  }),
  alwaysOnRow({
    id: 'record-item-target',
    guard: softwareGuardIds.prRules,
    name: `A merge record needs the check of the ${roles.recipe}, a known ref, item and project, and a setup with the stage and the closed state that it writes. Only a pass is written.`,
    applies: commandLines.itemRecord,
    harm: true,
    sites: [
      ...at('src/board/record-flow.ts', 'checkInputOf'),
      ...at('src/board/edit.ts', 'checkRecordSetup', 'recordCheckedIn'),
    ],
  }),
  alwaysOnRow({
    id: 'record-default-branch',
    guard: softwareGuardIds.prRules,
    name: 'The base of a merge record is the default branch of the project, else the default branch of the remote, never the current branch',
    applies: commandLines.itemRecord,
    harm: false,
    sites: at('src/recipes/software/record.ts', 'checkMergedPr'),
  }),
  codeRow({
    id: 'record-merged-state',
    guard: softwareGuardIds.prRules,
    name: 'A merge record needs a pull request that is merged and has a merge time, so an open pull request is never recorded as merged',
    applies: commandLines.itemRecord,
    harm: false,
    sites: at('src/recipes/software/github-pr.ts', 'readMergedPr'),
  }),
  alwaysOnRow({
    id: 'record-same-pr',
    guard: softwareGuardIds.prRules,
    name: 'A merge record needs the same pull request number and URL in the same repo, so a pull request from a fork is never recorded',
    applies: commandLines.itemRecord,
    harm: true,
    sites: at('src/recipes/software/github-pr.ts', 'otherPrReason'),
  }),
  codeRow({
    id: 'record-base-branch',
    guard: softwareGuardIds.prRules,
    name: 'A merge record needs a merge into the default branch, so a merge into a side branch is never recorded',
    applies: commandLines.itemRecord,
    harm: false,
    sites: at('src/recipes/software/github-pr.ts', 'readMergedPr'),
  }),
  alwaysOnRow({
    id: 'record-worker-branch',
    guard: softwareGuardIds.prRules,
    name: `The head branch of a recorded pull request is the branch of the ${worker} of the item, or of a former ${worker}, so another pull request cannot close the item`,
    applies: commandLines.itemRecord,
    harm: true,
    sites: [...at('src/recipes/software/github-pr.ts', 'headBranchReason'), ...at('src/board/record-flow.ts', 'branchesOf')],
  }),
];
