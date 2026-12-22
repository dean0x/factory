import { isDeepStrictEqual } from 'node:util';
import { relative } from 'node:path';
import { parseBlocks, sha256Hex, verifyBlock, type ParsedBlock } from '../blocks/managed.js';
import { failure, safetyRefusal, usageError, withErrorFacts, type CliError, type CliResult } from '../cli/errors.js';
import type { CommandOutput } from '../cli/output.js';
import { loadConfig, readNodeIdentity } from '../config/load.js';
import { prepareApplyRecord, removeApplyRecord, saveApplyRecord, type PreparedApplyRecord } from '../core/apply-record.js';
import { ACCEPT_ANSWER, withGuards, type Deps } from '../core/deps.js';
import { requireStateRepoCommit } from '../core/git.js';
import { inFactorySession } from '../core/factory-session.js';
import type { GuardReadState } from '../core/guard-records.js';
import { guardReadOf } from '../core/guard-source.js';
import { locateHomeFolder } from '../core/home.js';
import { effectiveModes } from '../core/owner-record.js';
import { err, ok } from '../core/result.js';
import { requireNoLinks, shownPath } from '../core/root-paths.js';
import type { CheckLock } from '../core/safe-write.js';
import { allGuardsOn, isGuardOn } from '../guards/effective.js';
import { blockRenamesOf } from '../migrate/files.js';
import { blockMergeActions, blockNames, commandText, commands, dirs, files, guardIds, maxDisplayWidth, maxFileBytes, mergeBlockNames,
  packetApplyOf, places, roles, schemaIds, type PacketApplyCommand } from '../names.js';
import type { RecipeRegistry } from '../recipes/index.js';
import { layoutOf, type Layout } from '../state/layout.js';
import { beforeSaveWrite, landSave, prepareSave, saveUndoCheck, undoSave, type SaveJournal, type UndoInput } from '../state/save.js';
import { withStateLock } from '../state/state-lock.js';
import { blockInputOf, blockTemplatesFor, roleBlockRenames } from '../templates/index.js';
import { backupBlocks, blockFileText, blockVersionMismatches, nextStateRaw, readSaveText, writeAll } from '../upgrade/apply.js';
import {
  baseFilesFor, canStoreMergeFiles, checkBaseFolders, checkPacketFolders, clearClosedPackets, closePacket, inputHashOf, matchesPacketFile,
  packetBindingOf, packetCloseWarning, packetStateOf, preparePacketStore, readBase, readPacket, readPacketDraft, reservePacketClose,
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
const applyLocked = async (
  base: Deps, request: ApplyRequest, body: string, record: PreparedApplyRecord, checkLock: CheckLock,
): Promise<CliResult<ApplyOutcome>> => {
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
  const prepared = await (async () => {
    if (state.value === null) return ok(null);
    const ready = await requireStateRepoCommit(deps, stateDir, [files.nodeState], 'the apply command', command);
    if (!ready.ok) return err(withErrorFacts({ ...ready.error, message: 'the state repository is not ready for the apply commit' },
      [], [ready.error.message]));
    return prepareSave(deps, { stateDir, ready: ready.value, files: [{ ...state.value, path: files.nodeState }],
      command, message: 'chore: apply the packet' }, checkLock);
  })();
  if (!prepared.ok) return prepared;
  const save = prepared.value;
  const paths = await reservePacketClose(deps, layout, stored, draftMatches ? draft : null, command);
  if (!paths.ok) return paths;
  if (!await matchesPacketFile(deps, stored.path, stored.info)) {
    return safetyRefusal(`${relative(home, stored.path)} changed during the review. That file stays.`, upgradeRemedy);
  }
  const saved = await backupBlocks(deps, home, [plan], command);
  if (!saved.ok) return saved;
  const [entry] = saved.value;
  if (entry === undefined) return failure('the block backup is absent', retry(command));
  const { path: backup, block: oldName } = entry;
  const withBackup = (error: CliError) => err(withErrorFacts(error, [`Backup ${shownPath(backup)} holds the old text of block ${oldName}.`]));
  const journal: SaveJournal = { written: [], moved: [] };
  const check = saveUndoCheck(deps, save, journal, checkLock);
  const held = await beforeSaveWrite(deps, save, checkLock);
  if (!held.ok) return withBackup(held.error);
  const ready = await preparePacketStore(deps, layout, true, command);
  if (!ready.ok) return withBackup(ready.error);
  const bases = await baseFilesFor(deps, layout, [plan.template], command);
  if (!bases.ok) return withBackup(bases.error);
  const writes = [...bases.value, file, ...(state.value === null ? [] : [state.value])];

  const readBlock = async () => {
    const current = await readSaveText(deps, home, file.path);
    if (!current.ok || current.value === null) return undefined;
    const parsed = parseBlocks(current.value);
    if (!parsed.ok) return undefined;
    const blocks = parsed.value.filter(({ name }) => name === plan.template.name || name === oldName);
    return blocks.length === 1 ? blocks[0] : undefined;
  };
  const reviewedBlock = (block: ParsedBlock | undefined) => block?.name === plan.template.name &&
    block.version === plan.template.version && block.sha === stored.packet.binding.newHash && block.body === body;
  const wroteBlock = () => journal.written.some(({ path }) => path === file.path);

  let recordState: 'saved' | 'not saved' | 'not certain' = 'not saved';
  let recordNote: string | null = null;
  const changeRecord = async (action: 'save' | 'remove') => {
    const change = action === 'save' ? await saveApplyRecord(deps, record) : await removeApplyRecord(deps, record);
    recordState = !change.ok ? 'not certain' : action === 'save' ? 'saved' : 'not saved';
    recordNote = change.ok ? change.value.warning : `Cannot ${action} this apply record: ${change.error.message}`;
    return change;
  };
  const abort = async (cause: CliError, land?: UndoInput['land']): Promise<CliResult<ApplyOutcome>> => {
    const back = await undoSave(deps, { home, plan: save, journal, cause, checkLock, ...(land === undefined ? {} : { land }),
      restoredText: 'The files covered by the undo are as they were.',
      extraFiles: writes.map((write) => ({ ...write, expected: write.expected ?? null })),
      extraMoves: [...paths.value].map(([from, to]) => ({ from, to })),
      backups: [{ path: backup, contents: `the old text of block ${oldName}` }],
    });
    const block = await readBlock();
    const reviewed = reviewedBlock(block);
    const old = checked.value.block;
    if (!back.lockLost && recordState === 'saved' && block?.name === old.name && block.version === old.version &&
        block.body === old.body && block.sha === old.sha && (await checkLock()).ok) await changeRecord('remove');
    if (!back.lockLost && recordState === 'not saved' && reviewed && wroteBlock() &&
        (await checkLock()).ok) await changeRecord('save');

    const facts = [...notes, `The apply record is ${recordState}.`, ...(recordNote === null ? [] : [recordNote])];
    for (const path of paths.value.values()) {
      const found = await deps.fs.lstat(path);
      if (found.ok && found.value !== null) facts.push(`Closed path ${shownPath(relative(home, path))} stays.`);
    }
    let error = back.error;
    if (back.kind === 'part') {
      facts.push(`The apply of block ${plan.template.name} is not complete.`, ...await blockVersionMismatches(deps, layout, request.spec, [plan]));
    } else if (back.kind === 'stays') {
      if (reviewed) facts.push('The reviewed draft is in the block.');
      const inspect = `In ${dirs.state}, use "git status", "git diff" and "git diff --cached" to inspect the files. Use "git log -1 --stat" to check the last commit.`;
      const next = recordState === 'saved' && save?.commit != null && reviewed
        ? ` If ${files.nodeState} still needs its commit, commit only that file in ${dirs.state}.`
        : ` A commit of ${files.nodeState} alone does not complete the apply.`;
      error = { ...error, hint: `${back.lockLost ? 'Wait for the other command to finish. ' : ''}${inspect}${next}` };
    }
    return ok({ kind: 'commit-unknown', error: withErrorFacts(error, facts) });
  };

  const stillHeld = await check();
  if (!stillHeld.ok) return abort(stillHeld.error);
  const wrote = await writeAll(deps, home, writes, journal.written, command);
  if (!wrote.ok) return abort(wrote.error);
  const closed = await closePacket(deps, layout, { stored, draftInfo: draft.info }, journal.moved, command,
    { skipDraft: !draftMatches, notes, paths: paths.value }, check);
  if (!closed.ok) return abort(closed.error);
  if (!wroteBlock() || !reviewedBlock(await readBlock())) {
    return abort(failure(`The reviewed draft no longer matches block ${plan.template.name}.`).error);
  }
  const checkHeld = saveUndoCheck(deps, null, journal, checkLock);
  const beforeRecord = await checkHeld();
  if (!beforeRecord.ok) return abort(beforeRecord.error);
  const recorded = await changeRecord('save');
  if (!recorded.ok) return abort(recorded.error);
  const land = save === null ? null : await landSave(deps, save, journal, checkLock);
  if (land !== null && land.kind !== 'saved') return abort(land.cause, land);
  const cleared = await clearClosedPackets(deps, layout, closed.value, command, checkHeld);
  if (!cleared.ok) notes.push(packetCloseWarning(backup), cleared.error.message);
  if (recordNote !== null) notes.push(recordNote);
  notes.push(...(land?.warnings ?? []));
  return ok({ kind: 'applied', backup, notes: [...new Set(notes)], checks: applyChecksOf(guards, comparedPrefix, save !== null) });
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
  const applied = await withStateLock(deps, layout, (check) => applyLocked(deps, request, body, record.value, check), command);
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
