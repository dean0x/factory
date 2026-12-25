import { alwaysOnRow, at, codeRow, guardOf } from '../../guards/build.js';
import type { GuardDefinition, GuardRow } from '../../guards/types.js';
import { capitalize, guardIds, keys, roles } from '../../names.js';
import { softwareApprovalPoints } from './approval.js';
import { CONFIG_FILE, softwareGuardIds } from './guard-parts.js';
import { softwareRuleRows } from './rule-rows.js';

export { softwareGuardIds } from './guard-parts.js';

/**
 * The guards of the software recipe and the rows of the registry that cite a file of it. A guard for each approval point, and the
 * rules for a push and a pull request. The recipe also holds the rows of a guard of the core that cite a config
 * parser of the recipe, because the core registry imports nothing from it.
 */

const { coordinator, owner } = roles;
const [mergePoint, releasePoint] = softwareApprovalPoints;
const PR_MERGE_FILE = 'src/recipes/software/pr-merge.ts';

export const softwareGuards: readonly GuardDefinition[] = [
  guardOf(
    softwareGuardIds.adminMerge,
    `${capitalize(owner)} proof for an admin merge`,
    `A merge that skips the branch rules of GitHub needs the admin flag and an ${owner} decision for that PR and head.`,
  ),
  guardOf(
    softwareGuardIds.approvalMerge,
    'Approval of a merge',
    `A merge waits for the go of the ${owner}.`,
    [`${keys.root.approval}.${mergePoint.id}`],
  ),
  guardOf(
    softwareGuardIds.approvalRelease,
    'Approval of a release',
    `A release waits for the go of the ${owner}.`,
    [`${keys.root.approval}.${releasePoint.id}`],
  ),
  guardOf(
    softwareGuardIds.mergeQuality,
    'Quality checks before a merge',
    'A merge uses the checked head SHA, green CI there and a posted review of a releasable change.',
  ),
  guardOf(
    softwareGuardIds.prRules,
    'Push and pull request rules',
    'A push, a pull request and a merge report follow the rules of the project.',
    [`${keys.root.recipe}.${keys.recipe.projects}[].${keys.project.defaultBranch}`],
  ),
];

export const softwareGuardRows: readonly GuardRow[] = [
  // Pull request merge checks.
  codeRow({
    id: 'merge-caller',
    guard: guardIds.sessionChecks,
    name: `Only the ${coordinator} pane or an ${owner} terminal can call the merge command`,
    applies: 'Pull request merge',
    harm: true,
    sites: at(PR_MERGE_FILE, 'requireMergeCaller'),
  }),
  codeRow({
    id: 'merge-owner-proof',
    guard: guardIds.ownerGo,
    name: 'When the merge approval rule applies, the command needs a go for this PR and head',
    applies: 'Pull request merge',
    harm: true,
    sites: at(PR_MERGE_FILE, 'proofNeedOf', 'mergeProofOf'),
  }),
  codeRow({
    id: 'merge-approval-point',
    guard: softwareGuardIds.approvalMerge,
    name: 'The merge approval point uses the proof rule of its mode',
    applies: 'Pull request merge',
    harm: true,
    sites: at(PR_MERGE_FILE, 'proofNeedOf', 'mergeProofOf'),
  }),
  codeRow({
    id: 'admin-merge-proof',
    guard: softwareGuardIds.adminMerge,
    name: `An admin merge needs an ${owner} store go for this PR and head`,
    applies: 'Admin merge of a pull request',
    harm: true,
    sites: at(PR_MERGE_FILE, 'proofNeedOf', 'mergeProofOf'),
  }),

  // Clone and project rules that the config parser of the recipe applies.
  alwaysOnRow({
    id: 'clone-url',
    guard: guardIds.cloneRules,
    name: 'A clone URL has a safe form: a short text with no control character, no credential, no helper program and a listed scheme',
    applies: 'Project add, init with a clone and config parse',
    harm: true,
    sites: [
      ...at('src/core/clone-url.ts', 'reasons', 'parseCloneUrl'),
      ...at('src/commands/init-clone.ts', 'parseProjectUrl'),
      ...at(CONFIG_FILE, 'cloneUrlSchema'),
    ],
  }),
  alwaysOnRow({
    id: 'clone-project-path',
    guard: guardIds.cloneRules,
    name: 'A project folder is one plain name, not reserved and not the folder itself, and it stays inside the folder',
    applies: 'Config parse, project add, init with a clone and scan of the folder',
    harm: true,
    sites: [
      ...at('src/core/project-path.ts', 'projectPathIssue'),
      ...at('src/commands/init-clone.ts', 'checkPlainName'),
      ...at('src/commands/root-content.ts', 'scanProjects'),
      ...at(CONFIG_FILE, 'projectPathSchema'),
    ],
  }),
  alwaysOnRow({
    id: 'clone-unique-targets',
    guard: guardIds.cloneRules,
    name: 'Two projects cannot share a repo or a folder',
    applies: 'Config parse',
    harm: true,
    sites: at(CONFIG_FILE, 'normalUrlOf', 'uniqueProjectTargets'),
  }),

  ...softwareRuleRows,
];
