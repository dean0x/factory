import { isDeepStrictEqual } from 'node:util';
import { relative } from 'node:path';
import { parseBlocks, sha256Hex, verifyBlock } from '../blocks/managed.js';
import { failure, safetyRefusal, usageError, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import type { CommandOutput } from '../cli/output.js';
import { loadConfig, readNodeIdentity } from '../config/load.js';
import { prepareApplyRecord, removeApplyRecord, saveApplyRecord, type PreparedApplyRecord } from '../core/apply-record.js';
import { ACCEPT_ANSWER, withGuards, type Deps } from '../core/deps.js';
import { commitOnlyStatePath, requireStateRepoCommit, stateHeadOf, unstagePaths } from '../core/git.js';
import { inFactorySession } from '../core/factory-session.js';
import type { GuardReadState } from '../core/guard-records.js';
import { guardReadOf } from '../core/guard-source.js';
import { locateHomeFolder } from '../core/home.js';
import { effectiveModes } from '../core/owner-record.js';
import { err, ok } from '../core/result.js';
import { requireNoLinks } from '../core/root-paths.js';
import { allGuardsOn, isGuardOn } from '../guards/effective.js';
import { blockRenamesOf } from '../migrate/files.js';
import { blockMergeActions, blockNames, commandText, commands, dirs, files, guardIds, maxDisplayWidth, maxFileBytes, mergeBlockNames,
  packetApplyOf, places, roles, schemaIds, type PacketApplyCommand } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { withStateLock } from '../state/state-lock.js';
import { blockInputOf, blockTemplatesFor, roleBlockRenames } from '../templates/index.js';
import { backupBlocks, blockFileText, commitOutcomeOf, nextStateRaw, restoreWithOutcome, writeAll,
  type CommitAttempt, type Moved, type Written } from '../upgrade/apply.js';
import {
  baseFilesFor, canStoreMergeFiles, checkBaseFolders, checkPacketFolders, clearClosedPackets, closePacket, inputHashOf, matchesPacketFile,
  packetBindingOf, packetCloseWarning, packetStateOf, preparePacketStore, readBase, readPacket, readPacketDraft,
  type PacketDraft, type StoredPacket,
} from '../upgrade/merge-store.js';
import { applyCheckLines, changesOnlyBlock, draftBodyOf, packetReviewOf, type ApplyCheck, type ApplyChecks } from '../upgrade/packet-review.js';
import { isNewerBlock, planFile, type BlockPlan } from '../upgrade/plan.js';
import { specFor, type UpgradeSpec } from '../upgrade/spec.js';
import { conflictingMergedRoleGuard, requireConfirmedPrefix } from './launch-checks.js';

interface PacketApplyOptions {
  readonly block: string;
  readonly home: string | undefined;
  readonly dryRun: boolean;
  readonly json: boolean;
}

const upgradeRemedy = `Run "${commandText(commands.upgrade)}" to check or replace the packet.`;
const retry = (command: PacketApplyCommand): string => `Run "${commandText(command)}" again.`;
const stale = () => safetyRefusal('the packet is stale or its current inputs cannot be proved', upgradeRemedy);

const withRetry = (error: CliError, command: PacketApplyCommand): CliError => {
  const text = commandText(command);
  if ([error.message, error.hint].some((note) => note?.includes(text) || note?.includes(commandText(commands.upgrade)))) return error;
  return { ...error, hint: [error.hint, retry(command)].filter(Boolean).join(' ') };
};

const terminalRefusal = (command: PacketApplyCommand) => safetyRefusal('apply needs a terminal window',
  `Run "${commandText(command)}" in a terminal window with no redirect.`);

export const requireApplyChannel = (deps: Deps, command: PacketApplyCommand, dryRun: boolean): CliResult<void> => {
  if (inFactorySession(deps)) return safetyRefusal(`a ${places.session} cannot apply a packet`,
    `Run "${commandText(command)}" in a terminal window outside a ${places.session}.`);
  if (!dryRun && (!deps.stdinIsTTY || !deps.stdoutIsTTY || deps.promptTerminal() === null)) return terminalRefusal(command);
  return ok(undefined);
};

interface ApplyRequest {
  readonly layout: Layout;
  readonly command: PacketApplyCommand;
  readonly stored: StoredPacket;
  readonly draft: PacketDraft;
  readonly registry: RecipeRegistry;
  readonly spec: UpgradeSpec;
}

/** Form the binding from current inputs. Use only the reviewed draft, never the packet's copy of the text. */
const planApply = async (deps: Deps, request: ApplyRequest, reviewedBody?: string) => {
  const { layout, command, stored, draft, registry, spec } = request;
  const { home, claudeMd } = layout;
  // The block backup holds owner text, so it must not go out of the node through a link either.
  const plain = await requireNoLinks(deps, home, [claudeMd, layout.backupsDir]);
  if (!plain.ok) return plain;
  const loaded = await loadConfig(deps, home, registry);
  if (!loaded.ok) return loaded;
  const config = loaded.value;
  const guards = await guardReadOf(deps, home, config, 'always');
  const prefix = requireConfirmedPrefix(config, guards.state);
  if (!prefix.ok) return prefix;
  const modes = await effectiveModes(guards.deps, home, config);
  const input = inputHashOf(config, modes, guards.state);
  if (!input.ok) return stale();

  const name = stored.packet.binding.template;
  const templates = blockTemplatesFor(blockInputOf(config, { coordinator: null, worker: null }, modes, guards.state.values));
  const template = templates.find((entry) => entry.name === name && entry.target === 'claudeFile');
  if (template === undefined) return stale();
  const read = await guards.deps.fs.openChecked(claudeMd, { uid: null, access: 'content', maxBytes: maxFileBytes, decode: 'fatal' });
  const label = relative(home, claudeMd);
  if (!read.ok || read.value.state !== 'opened' || read.value.text === null) {
    return safetyRefusal(`cannot read ${label} as plain text`, `Check the file. ${retry(command)}`);
  }
  const original = read.value.text;
  const previous = parseBlocks(original);
  if (!previous.ok) return stale();
  const renames = [...blockRenamesOf(spec.files), ...roleBlockRenames(config.entry, config.core.node.layer)];
  const aliases = new Set(renames.filter(({ to }) => to === name).map(({ from }) => from));
  const matches = previous.value.filter((block) => block.name === name || aliases.has(block.name));
  const [block] = matches;
  if (matches.length !== 1 || block === undefined || block.name === blockNames.safety ||
      verifyBlock(block) !== 'edited') return stale();
  const status = { kind: 'edited' as const, template, file: claudeMd, block,
    ...(block.name === name ? {} : { renamedFrom: block.name }) };
  if (isNewerBlock(status)) return stale();
  const base = await readBase(guards.deps, layout, block.sha);
  if (packetStateOf(stored.packet, packetBindingOf(block, template, base, input.value)) !== 'open') return stale();

  const body = reviewedBody === undefined ? draftBodyOf(layout, draft, command) : ok(reviewedBody);
  if (!body.ok) return body;
  const plan: BlockPlan = { template, status, action: blockMergeActions.merge, from: block.version, merged: body.value };
  const file = await blockFileText(original, [plan], claudeMd, label, command);
  if (!file.ok) return file;
  if (!changesOnlyBlock(original, file.value.text, block, name, body.value)) {
    return safetyRefusal(`the draft file would change other text or block names in ${label}`, `Put only the block body in the draft file. ${retry(command)}`);
  }
  const guard = conflictingMergedRoleGuard(config, modes, guards.state, name, body.value);
  if (guard !== null) return safetyRefusal(`the draft file lacks the text of the on guard ${guard}`,
    `Put the guard text back in the draft file and run "${commandText(command)}" again. Or turn off ${guard} and run "${commandText(commands.upgrade)}" again.`);
  return ok({ deps: guards.deps, guards: guards.state, comparedPrefix: prefix.value, plan, file: file.value, body: body.value, block, original });
};

const nodeStateChange = async (deps: Deps, { layout, spec }: ApplyRequest, plan: BlockPlan) => {
  const plain = await requireNoLinks(deps, layout.home, [layout.nodeJson]);
  if (!plain.ok) return plain;
  const state = await planFile(deps, layout.nodeJson, spec.state);
  if (!state.ok) return state;
  if (state.value.kind !== 'current') return failure(`the ${roles.node} state needs an update`, upgradeRemedy);
  const next = nextStateRaw(state.value.raw, [plan]);
  if (!next.ok) return next;
  if (isDeepStrictEqual(next.value, state.value.raw)) return ok(null);
  const text = spec.state.finish(next.value);
  return text.ok ? ok({ path: layout.nodeJson, text: text.value, expected: state.value.text }) : failure(text.error.message);
};

interface ApplyFacts {
  readonly backup: string;
  readonly checks: ApplyChecks;
}

interface Applied extends ApplyFacts {
  readonly kind: 'applied';
  readonly notes: readonly string[];
}

type ApplyOutcome = Applied | { readonly kind: 'commit-unknown'; readonly error: CliError };

/** Name the checks of one apply from the guard state and the results of the checks under the lock. */
const applyChecksOf = (guards: GuardReadState, comparedPrefix: boolean, checkedStateRepo: boolean): ApplyChecks => {
  const when = (holds: boolean, check: ApplyCheck): readonly ApplyCheck[] => (holds ? [check] : []);
  const safety = isGuardOn(guards.values, guardIds.safetyBlock);
  const git = isGuardOn(guards.values, guardIds.gitSafety);
  const off = [
    // With no prefix record there is nothing to compare, so the guard did not turn that check off.
    { guard: guardIds.safetyBlock, checks: [...when(!safety && guards.prefix !== null, 'owner-prefix'), ...when(!safety, 'guard-text')] },
    { guard: guardIds.gitSafety, checks: when(!git && checkedStateRepo, 'state-changes') },
  ];
  return {
    ran: ['packet-binding', 'draft-text', 'block-order', 'packet-files', ...when(comparedPrefix, 'owner-prefix'),
      ...when(safety, 'guard-text'), ...when(checkedStateRepo, 'state-repo'), ...when(git && checkedStateRepo, 'state-changes')],
    off: off.filter(({ checks }) => checks.length > 0),
  };
};

/** The lock covers the fresh proof, the writes, the close and the state commit. */
const applyLocked = async (base: Deps, request: ApplyRequest, body: string, record: PreparedApplyRecord): Promise<CliResult<ApplyOutcome>> => {
  const { layout, command, stored, draft } = request;
  const { home, stateDir } = layout;
  const folders = await checkPacketFolders(base, layout, command);
  if (!folders.ok) return folders;
  if (!await matchesPacketFile(base, stored.path, stored.info)) {
    return safetyRefusal(`${relative(home, stored.path)} changed during the review. That file stays.`, upgradeRemedy);
  }
  const checked = await planApply(withGuards(base, allGuardsOn), request, body);
  if (!checked.ok) return checked;
  const { deps, guards, comparedPrefix, plan, file } = checked.value;
  const draftMatches = await matchesPacketFile(deps, draft.path, draft.info);
  const notes: string[] = draftMatches ? [] : [`${relative(home, draft.path)} changed during the review. That file stays.`];
  const allowed = await canStoreMergeFiles(deps, layout, command);
  if (!allowed.ok) return allowed;
  const state = await nodeStateChange(deps, request, plan);
  if (!state.ok) return state;
  if (state.value !== null) {
    const ready = await requireStateRepoCommit(deps, stateDir, [files.nodeState], 'the apply command', command);
    if (!ready.ok) return err(withErrorFacts({ ...ready.error, message: 'the state repository is not ready for the apply commit' },
      [], [ready.error.message]));
  }
  if (!await matchesPacketFile(deps, stored.path, stored.info)) {
    return safetyRefusal(`${relative(home, stored.path)} changed during the review. That file stays.`, upgradeRemedy);
  }
  const saved = await backupBlocks(deps, home, [plan], command);
  if (!saved.ok) return saved;
  const [entry] = saved.value;
  if (entry === undefined) return failure('the block backup is absent', retry(command));
  const backup = entry.path;
  const written: Written[] = [];
  const moved: Moved[] = [];
  let recordNote: string | null = null;
  const allNotes = (): readonly string[] => [...new Set([...notes, ...(recordNote === null ? [] : [recordNote])])];
  const abort = async (error: CliError, attempt: CommitAttempt | null = null): Promise<CliResult<never>> => {
    const problems: string[] = [];
    if (attempt !== null) {
      const removed = await removeApplyRecord(deps, record);
      if (!removed.ok) problems.push(`Cannot remove this apply record: ${removed.error.message}`);
      else recordNote = removed.value.warning;
    }
    const restored = await restoreWithOutcome(deps, home, written, moved, command);
    problems.push(...restored.problems);
    const unstaged = attempt === null ? ok(undefined) : await unstagePaths(deps, stateDir, attempt.paths);
    if (!unstaged.ok) problems.push(unstaged.error.message);
    return err(withRetry(withErrorFacts(error, [...allNotes(), `The backup is in ${backup}.`], problems), command));
  };

  const ready = await preparePacketStore(deps, layout, true, command);
  if (!ready.ok) return abort(ready.error);
  const bases = await baseFilesFor(deps, layout, [plan.template], command);
  if (!bases.ok) return abort(bases.error);
  const wrote = await writeAll(deps, home, [...bases.value, file, ...(state.value === null ? [] : [state.value])], written, command);
  if (!wrote.ok) return abort(wrote.error);
  const closed = await closePacket(deps, layout, { stored, draftInfo: draft.info }, moved, command, { skipDraft: !draftMatches, notes });
  if (!closed.ok) return abort(closed.error);

  let attempt: CommitAttempt | null = null;
  if (state.value !== null) {
    const head = await stateHeadOf(deps, stateDir);
    if (!head.ok) return abort(head.error);
    attempt = { head: head.value, paths: { present: [files.nodeState], gone: [] } };
  }
  const recorded = await saveApplyRecord(deps, record);
  if (!recorded.ok) return abort(recorded.error);
  recordNote = recorded.value.warning;

  if (attempt !== null) {
    const committed = await commitOnlyStatePath(deps, stateDir, files.nodeState, 'chore: apply the packet');
    if (!committed.ok) {
      const outcome = await commitOutcomeOf(deps, stateDir, attempt);
      if (outcome.kind === 'none') return abort(withErrorFacts(failure(`cannot commit the ${roles.node} state`).error, [], [committed.error.message]), attempt);
      if (outcome.kind === 'unknown') {
        const folder = relative(home, layout.mergeClosingDir);
        const closedFiles = closed.value.length === 1 ? 'The closed packet is' : 'The closed packet and draft are';
        const error = failure('Git cannot confirm the apply commit.',
          `Run "git log -1 --stat" in ${dirs.state} to check the commit. If it is not there, commit ${files.nodeState} in ${dirs.state}.`);
        return ok({ kind: 'commit-unknown', error: withErrorFacts(error.error, [
          'The reviewed draft is in the block.', `${closedFiles} in ${folder}/.`, `The backup is in ${backup}.`, ...allNotes(),
        ]) });
      }
      notes.push(`Git reported an error, but HEAD changed. Run "git log -1 --stat" in ${dirs.state} to check the commit.`);
    }
  }
  const cleared = await clearClosedPackets(deps, layout, closed.value, command);
  if (!cleared.ok) notes.push(packetCloseWarning(backup), cleared.error.message);
  return ok({ kind: 'applied', backup, notes: allNotes(), checks: applyChecksOf(guards, comparedPrefix, state.value !== null) });
};

export const runPacketApply = async (deps: Deps, options: PacketApplyOptions, registry: RecipeRegistry): Promise<CliResult<CommandOutput>> => {
  const { block, home, dryRun, json } = options;
  const command = packetApplyOf(mergeBlockNames.includes(block) ? block : '<block>');
  const channel = requireApplyChannel(deps, command, dryRun);
  if (!channel.ok) return channel;
  if (block === blockNames.safety) return safetyRefusal('the safety block cannot have a packet', upgradeRemedy);
  if (!mergeBlockNames.includes(block)) return usageError('this block is not a packet target', `The packet targets are: ${mergeBlockNames.join(', ')}. ${retry(command)}`);
  const located = await locateHomeFolder(deps, home, (base, dir) => readNodeIdentity(base, dir, registry), command);
  if (!located.ok) return err(withRetry(located.error, command));
  const layout = layoutOf(located.value.home);
  const plain = await requireNoLinks(deps, layout.home, [layout.stateDir]);
  if (!plain.ok) return err(withRetry(plain.error, command));
  const stored = await readPacket(deps, layout, block, command);
  if (!stored.ok) return err(withRetry(stored.error, command));
  if (stored.value === null) return safetyRefusal(`no packet exists for block ${block}`, upgradeRemedy);
  const draft = await readPacketDraft(deps, layout, stored.value, command);
  if (!draft.ok) return draft;
  const bases = await checkBaseFolders(deps, layout, command);
  if (!bases.ok) return bases;
  const request = { layout, command, stored: stored.value, draft: draft.value, registry, spec: specFor(registry) };
  const planned = await planApply(deps, request);
  if (!planned.ok) return err(withRetry(planned.error, command));
  const { body, block: owner, original, plan } = planned.value;
  const { packet } = stored.value;
  const { binding } = packet;
  const record = dryRun ? null : await prepareApplyRecord(deps, layout.home, {
    block, from: binding.from, to: binding.to, baseHash: binding.baseHash, writtenHash: sha256Hex(body),
  });
  if (record !== null && !record.ok) return err(withRetry(record.error, command));
  const terminal = deps.promptTerminal();
  if (!dryRun && terminal === null) return terminalRefusal(command);
  const review = packetReviewOf(draft.value, {
    block: owner, prefix: original.slice(0, owner.start), incoming: plan.template.body, body,
  }, command, terminal?.columns ?? maxDisplayWidth);
  if (!review.ok) return review;
  const output = (action: 'preview' | 'declined' | 'applied', lines: CommandOutput['lines'], done?: ApplyFacts): CliResult<CommandOutput> => ok({
    lines, warnings: [], failed: false,
    json: { schema: schemaIds.packetApply, action, id: packet.id, block, baseHash: packet.binding.baseHash,
      ownerHash: packet.binding.ownerHash, newHash: packet.binding.newHash, draftHash: sha256Hex(draft.value.text),
      newLines: review.value.newLines, ...done },
  });
  if (record === null) return output('preview', [
    { level: 'text', text: `Would apply the draft to block ${block}.` },
    ...(deps.stdoutIsTTY && !json ? review.value.lines : review.value.counts).map((text) => ({ level: 'text' as const, text })),
  ]);
  const answer = await deps.prompt([...review.value.lines, '', `Apply this draft to block ${block}? [y/N] `].join('\n'));
  if (!answer.ok) return err(withRetry(answer.error, command));
  if (!ACCEPT_ANSWER.test(answer.value.trim())) return output('declined', [{ level: 'text', text: 'Nothing changed.' }]);
  const applied = await withStateLock(deps, layout, () => applyLocked(deps, request, body, record.value), command);
  if (!applied.ok) return err(withRetry(applied.error, command));
  if (applied.value.kind === 'commit-unknown') return err(applied.value.error);
  const { backup, checks, notes } = applied.value;
  if (json) for (const note of notes) deps.warn(note);
  return output('applied', [
    { level: 'ok', text: `Applied the draft to block ${block}. The backup is in ${backup}.` },
    ...applyCheckLines(checks).map((text) => ({ level: 'text' as const, text })),
    ...notes.map((text) => ({ level: 'warn' as const, text })),
  ], { backup, checks });
};
