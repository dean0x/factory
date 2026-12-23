import { exitCodeFor, exitCodeOf, failure, type CliError } from '../cli/errors.js';
import { displayLine, type CommandOutput, type OutLine } from '../cli/output.js';
import { checkFileAddress } from '../comms/address.js';
import { configResult } from '../config/load.js';
import type { CoreConfig, FactoryConfig, LinkConfig } from '../config/schema.js';
import type { Deps } from '../core/deps.js';
import { err, ok, type Result } from '../core/result.js';
import { isRecord, type DocState } from '../migrate/inspect.js';
import { actionTreeKeys, actionTreeStates as states, actionTreeWords, files, keys, maxDisplayWidth, reportLimits, reportWords, treeLimits, treeReasons, treeWords } from '../names.js';
import { walkActionTree, type TreeVisit } from '../report/tree.js';

type TreeState = (typeof states)[keyof typeof states];
type Identity = { readonly id: CoreConfig[typeof keys.root.node][typeof keys.node.id]; readonly layer: number | null };
type Reason = (typeof treeReasons)[keyof typeof treeReasons];

export interface TreeFault {
  readonly reason: Reason;
  readonly exitCode: number;
  readonly lines?: readonly OutLine[];
}

export interface TreeRoot {
  readonly home: string;
  readonly node: { readonly id: string; readonly layer: number | null } | null;
}

export interface TreeTarget {
  readonly home: string;
  readonly lister: { readonly home: string; readonly layer: number; readonly listedId: string } | null;
}

export interface TreeNodeResult<T> {
  readonly node: Identity;
  /** Null records one subtree that the action could not reach. An empty list is a confirmed leaf. */
  readonly children: readonly LinkConfig[] | null;
  readonly state: TreeState;
  readonly exitCode: number;
  readonly reason?: Reason;
  readonly result: T;
  readonly counts: string;
  readonly lines: readonly OutLine[];
}

interface MachineCheck {
  readonly id: string;
  readonly level: 'ok' | 'warn' | 'fail';
  readonly text: string;
}

export interface TreeAction<T> {
  readonly schema: string;
  readonly root: TreeRoot;
  readonly trust: (link: LinkConfig) => Promise<Result<string, TreeFault>>;
  readonly run: (target: TreeTarget) => Promise<Result<TreeNodeResult<T>, TreeFault>>;
  readonly machine?: () => Promise<readonly MachineCheck[]>;
}

type Entry = { readonly id: string; readonly kind: 'root' } | {
  readonly id: string;
  readonly kind: 'child';
  readonly link: LinkConfig;
  readonly lister: NonNullable<TreeTarget['lister']>;
};
interface TreeRow<T> {
  readonly id: string | null;
  readonly layer: number | null;
  readonly home: string | null;
  readonly depth: number;
  readonly state: TreeState;
  readonly exitCode: number;
  readonly reason: Reason | null;
  readonly result: T | null;
}
interface RowOutput<T> {
  readonly row: TreeRow<T>;
  readonly counts: string;
  readonly lines: readonly OutLine[];
  readonly subtree?: boolean;
}

export const withoutTreePrompt = (deps: Deps, warn: Deps['warn'] = () => undefined): Deps => ({
  ...deps,
  stdinIsTTY: false,
  prompt: async () => failure('A tree command does not ask questions.'),
  warn,
});

/** Keep the exit code of the error, not its text. */
export const treeFaultOf = (error: CliError, reason: Reason): TreeFault => ({ reason, exitCode: exitCodeFor(error) });

export const registrationFault = (error: CliError): TreeFault => {
  const { message } = error;
  if (message === actionTreeWords.unregisteredReason) return treeFaultOf(error, treeReasons.unregistered);
  if (message === treeReasons.configInvalid) return treeFaultOf(error, message);
  return treeFaultOf(error, treeReasons.registrationRefused);
};

const unexpected: TreeFault = { reason: treeReasons.unexpectedFailure, exitCode: exitCodeOf.failure };

const badAddress = (link: unknown): boolean => {
  if (!isRecord(link)) return false;
  const address = link[keys.link.address];
  return typeof address === 'string' && !checkFileAddress(address).ok;
};

/** The config parser can reject a link before the walk sees it. Classify the fault, never follow the invalid config. */
export const treeConfigFault = (state: Exclude<DocState<FactoryConfig>, { kind: 'valid' }>): TreeFault => {
  if (state.kind === 'invalid' && state.file === files.localConfig && isRecord(state.raw)) {
    const children = state.raw[keys.root.children];
    if (Array.isArray(children) && children.length <= reportLimits.maxChildren && children.some(badAddress)) {
      return { reason: treeReasons.addressInvalid, exitCode: exitCodeOf.safety };
    }
    if (badAddress(state.raw[keys.root.parent])) return { reason: treeReasons.otherParent, exitCode: exitCodeOf.safety };
  }
  const problem = configResult(state);
  return problem.ok ? unexpected : treeFaultOf(problem.error, treeReasons.configInvalid);
};

const rowLines = <T>({ row, counts }: RowOutput<T>): readonly OutLine[] => {
  const layer = row.layer === null ? '-' : `layer ${row.layer}`;
  const indent = '  '.repeat(row.depth);
  const label = `${indent}${[row.id ?? '-', layer, row.state, counts].filter(Boolean).join('  ')}`;
  if (row.reason === null) return [{ level: 'text', text: label }];
  const inline = `${label}  ${row.reason}`;
  return inline.length <= maxDisplayWidth
    ? [{ level: 'text', text: inline }]
    : [{ level: 'text', text: label }, { level: 'text', text: row.reason }];
};

/** Cap all human lines, including machine checks and node details. Count each row or detail line that does not fit. */
const textOf = <T>(verdict: OutLine, machine: readonly MachineCheck[], rows: readonly RowOutput<T>[], hiddenLines: number): readonly OutLine[] => {
  const lines = [verdict];
  let omitted = hiddenLines;
  const add = (line: OutLine): void => {
    if (lines.length < treeLimits.maxLines) lines.push({ ...line, text: displayLine(line.text, line.fullWidth ? Infinity : maxDisplayWidth) });
    else omitted += 1;
  };
  if (machine.length > 0) add({ level: 'heading', text: 'Machine' });
  for (const check of machine) add({ level: check.level, text: `${check.id}  ${check.text}` });
  for (const row of rows) {
    for (const line of rowLines(row)) add(line);
    for (const line of row.lines) add({ ...line, text: `${'  '.repeat(row.row.depth + 1)}${line.text}` });
  }
  if (omitted > 0) {
    lines[treeLimits.maxLines - 1] = {
      level: 'warn', text: `${treeWords.moreThan} ${treeLimits.maxLines} lines: ${omitted + 1} rows are not shown`,
    };
  }
  return lines;
};

const walkNodes = async <T>(deps: Deps, action: TreeAction<T>, onRow: (row: RowOutput<T>) => void) => {
  const { root } = action;
  const faultRow = (node: TreeVisit<Entry>, fault: TreeFault, home: string | null = null, subtree = true): RowOutput<T> => {
    const { reason, exitCode, lines = [] } = fault;
    const id = node.entry.kind === 'root' ? root.node?.id ?? null : node.entry.id;
    const layer = node.entry.kind === 'root' ? root.node?.layer ?? null : node.entry.lister.layer - 1;
    let state: TreeState = states.notReached;
    if (subtree) state = exitCode === exitCodeOf.safety ? states.refused : states.fail;
    return { row: { id, layer, home, depth: node.depth, state, reason, exitCode, result: null }, counts: '', lines, subtree };
  };
  await walkActionTree<Entry, TreeTarget, RowOutput<T>>(deps, {
    root: { id: root.node?.id ?? '', kind: 'root' },
    targetOf: async (node) => {
      if (node.entry.kind === 'root') return ok({ home: root.home, lister: null });
      try {
        const trusted = await action.trust(node.entry.link);
        return trusted.ok ? ok({ home: trusted.value, lister: node.entry.lister }) : err(faultRow(node, trusted.error));
      } catch {
        return err(faultRow(node, unexpected));
      }
    },
    visit: async (node, target, emit) => {
      try {
        const outcome = await action.run(target);
        if (!outcome.ok) {
          emit(faultRow(node, outcome.error, target.home));
          return null;
        }
        const { node: identity, state, result, counts, lines, children, reason, exitCode } = outcome.value;
        const layer = identity.layer;
        if (layer === null && children !== null && children.length > 0) {
          emit(faultRow(node, unexpected, target.home));
          return null;
        }
        emit({
          row: { ...identity, home: target.home, depth: node.depth, state, exitCode, reason: reason ?? null, result },
          counts, lines, subtree: children === null,
        });
        // A stopped subtree still has a confirmed node id. Reserve it for the rest of the walk.
        if (children === null || layer === null) return [];
        return children.map((link) => ({
          kind: 'child', id: link.id, link, lister: { home: target.home, layer, listedId: link.id },
        }));
      } catch {
        emit(faultRow(node, unexpected, target.home));
        return null;
      }
    },
    blockedRow: (node, block) => faultRow(node, block, null, block.exitCode === exitCodeOf.safety),
    onRow,
  });
};

/** Retain only rows that fit. Both the total exit and the cut line count the rest. */
const collectRows = async <T>(deps: Deps, action: TreeAction<T>) => {
  let exitCode = 0;
  const summary = { ok: 0, warn: 0, fail: 0, notReached: 0 };
  const rows: RowOutput<T>[] = [];
  let omitted = 0;
  let hiddenLines = 0;
  const add = (output: RowOutput<T>): void => {
    const { state } = output.row;
    exitCode = Math.max(exitCode, output.row.exitCode);
    if (state === states.notReached) summary.notReached += 1;
    else if (state === states.fail || state === states.refused) summary.fail += 1;
    else if (state === states.warn) summary.warn += 1;
    else summary.ok += 1;
    if (rows.length < treeLimits.maxLines) rows.push(output);
    else {
      omitted += 1;
      hiddenLines += rowLines(output).length + output.lines.length;
    }
  };
  await walkNodes(deps, action, (output) => {
    add(output);
    if (!output.subtree) return;
    add({
      row: {
        ...output.row, depth: output.row.depth + 1, state: states.notReached, exitCode: 1, reason: treeReasons.notReached, result: null,
      },
      counts: '', lines: [],
    });
  });
  return { rows, summary, exitCode, omitted, hiddenLines };
};

/** Run the action in walk order. The action supplies children only from a checked config. */
export const runActionTree = async <T>(deps: Deps, action: TreeAction<T>): Promise<CommandOutput> => {
  const { root } = action;
  const { rows, summary, exitCode: nodeExit, omitted, hiddenLines } = await collectRows(deps, action);
  let machine: readonly MachineCheck[];
  try {
    machine = await action.machine?.() ?? [];
  } catch {
    machine = [{ id: actionTreeKeys.doc.machine, level: 'fail', text: 'The machine check did not complete.' }];
  }
  const incomplete = omitted > 0 || machine.some((check) => check.level === 'fail');
  const exitCode = incomplete ? Math.max(nodeExit, exitCodeOf.failure) : nodeExit;
  const passed = exitCode === 0;
  const verdict = passed ? reportWords.verdict.ok : reportWords.verdict.check;
  const { ok: passedNodes, warn, fail, notReached } = summary;
  const own = rows[0]?.row ?? root.node;
  const title = `${verdict} ${own?.id ?? '-'} (layer ${own?.layer ?? '-'}): ` +
    `${passedNodes} ok, ${warn} warn, ${fail} fail, ${notReached} not reached`;
  const lines = textOf({ level: 'heading', text: displayLine(title) }, machine, rows, hiddenLines);
  return {
    lines,
    json: { schema: action.schema, home: root.home, ok: exitCode === 0, summary, machine, nodes: rows.map(({ row }) => row), omitted },
    warnings: [], failed: exitCode !== 0, exitCode, width: maxDisplayWidth,
  };
};
