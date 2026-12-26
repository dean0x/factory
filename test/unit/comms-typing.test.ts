import { describe, expect, it } from 'vitest';
import { exitCodeOf, failure, type CliError, type CliResult } from '../../src/cli/errors.js';
import { checkFreeText, relayLineOf, typeLine, typeRelayLine, typeText, type TypedLine } from '../../src/comms/typing.js';
import type { Deps } from '../../src/core/deps.js';
import { typing } from '../../src/names.js';
import { createFakeDeps, exited, type RunCall, type RunHandler } from '../helpers/fake-deps.js';
import { recordedScreen as recorded } from '../helpers/screens.js';
import { tmuxHandler } from '../helpers/tmux-fake.js';

const PANE = '%7';

/** The clause that a caller passes to end the remedy of an exit 3. */
const AGAIN = 'Then run "factory demo" again.';

/** A line that is not one of the fixed lines. The type blocks it at compile time, so a test needs the cast to try it. */
const notFixed = (line: string): TypedLine => line as TypedLine;

/** Makes a handler that answers some calls itself and passes the others to the fake. */
type Wrap = (handler: RunHandler) => RunHandler;

/** A fake tmux with one pane that shows `screen`. A `wrap` can change what a call gets before the fake sees it. */
const setup = (screen = recorded('numbered'), wrap: Wrap = (handler) => handler, inMode = false) => {
  const { handler, log } = tmuxHandler({
    sessions: { demo: '/w/node' },
    panes: [{ id: PANE, session: 'demo', screen }],
    ...(inMode ? { panesInMode: [PANE] } : {}),
  });
  const deps = createFakeDeps({ run: wrap(handler) });
  const sent = (): RunCall[] => deps.calls.filter((call) => call.args.includes('send-keys'));
  return { deps, log, sent };
};

const errorOf = (result: CliResult<unknown>): CliError => {
  if (result.ok) throw new Error('expected a refusal, but the line was typed');
  return result.error;
};

const KEY_CLEAR = { pane: PANE, literal: false, text: 'C-u' };
const KEY_ENTER = { pane: PANE, literal: false, text: 'Enter' };
const text = (value: string) => ({ pane: PANE, literal: true, text: value });

describe('the typing builder makes one tmux run', () => {
  it('types the line with 3 send-keys calls in one run, joined by the separator, with -l and -- before the text', async () => {
    const { deps, log, sent } = setup();
    expect((await typeLine(deps, PANE, typing.lines.clear, AGAIN)).ok).toBe(true);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.args).toEqual([
      'send-keys', '-t', PANE, 'C-u', ';',
      'send-keys', '-t', PANE, '-l', '--', '/clear', ';',
      'send-keys', '-t', PANE, 'Enter',
    ]);
    expect(log.typed()).toEqual([KEY_CLEAR, text('/clear'), KEY_ENTER]);
  });

  it('types the compact line the same way', async () => {
    const { deps, log } = setup();
    expect((await typeLine(deps, PANE, typing.lines.compact, AGAIN)).ok).toBe(true);
    expect(log.typed()).toEqual([KEY_CLEAR, text('/compact'), KEY_ENTER]);
  });

  it('reads the mode of the pane once, then the screen once with one capture-pane, and the capture is the last call before the keys', async () => {
    const { deps, log } = setup();
    await typeLine(deps, PANE, typing.lines.clear, AGAIN);
    expect(log.commands()).toEqual([
      `display-message -p -t ${PANE} #{pane_in_mode}`,
      `capture-pane -p -t ${PANE}`,
      `send-keys -t ${PANE} C-u ; send-keys -t ${PANE} -l -- /clear ; send-keys -t ${PANE} Enter`,
    ]);
  });

  it('exits 1 and types nothing for a pane that does not exist', async () => {
    const { deps, log, sent } = setup();
    const error = errorOf(await typeLine(deps, '%99', typing.lines.clear, AGAIN));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('%99');
    expect(sent()).toEqual([]);
    expect(log.typed()).toEqual([]);
  });

  it.each(['demo', '0', '=demo:view.0', '%', '%7;', '%7 ', ' %7', '%7\n', '%a'])(
    'refuses the target %j, which is not a pane id, with exit 1 and no tmux call',
    async (target) => {
      const { deps } = setup();
      const error = errorOf(await typeLine(deps, target, typing.lines.clear, AGAIN));
      expect(exitCodeOf[error.kind]).toBe(1);
      expect(deps.calls).toEqual([]);
    },
  );

  it.each([
    ['a leading control sign', `\u0001${typing.lines.clear}`, 'not a printable ASCII sign'],
    ['a new line', '/clear\n'],
    ['a new line in the middle', '/clear\n/compact'],
    ['a carriage return', '/clear\r'],
    ['the escape sign', '/clear\u001b'],
    ['a tab', '/clear\t'],
    ['the delete sign', '/clear\u007f'],
    ['a sign outside ASCII', '/clear é'],
    ['301 signs', 'a'.repeat(typing.maxChars + 1)],
    ['a final semicolon', '/clear;'],
    ['a final semicolon after a space', '/clear ;'],
    ['no text', ''],
  ])('refuses a line with %s, with exit 1 and no tmux call', async (_what, line, reason = 'refused') => {
    const { deps } = setup();
    const error = errorOf(await typeLine(deps, PANE, notFixed(line), AGAIN));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(reason);
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ['300 signs', 'a'.repeat(typing.maxChars)],
    ['a semicolon inside the text', 'a;b'],
    ['a leading hyphen', '-x'],
    ['a leading space', ` ${typing.lines.clear}`],
    ['spaces', '/compact  keep the plan'],
    ['text that starts like a fixed line', '/clear now'],
    ['a fixed line in other case', '/CLEAR'],
  ])('refuses a printable line with %s that is not one of the fixed lines, with exit 1 and no tmux call', async (_what, line) => {
    const { deps } = setup();
    const error = errorOf(await typeLine(deps, PANE, notFixed(line), AGAIN));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toBe('the line to type is refused: it is not one of the fixed lines');
    expect(deps.calls).toEqual([]);
  });

  it.each(Object.values(typing.lines))('types the fixed line %s as one word of the second call', async (line) => {
    const { deps, log, sent } = setup();
    expect((await typeLine(deps, PANE, line, AGAIN)).ok).toBe(true);
    expect(log.typed()).toEqual([KEY_CLEAR, text(line), KEY_ENTER]);
    expect(sent()[0]?.args).toContain(line);
  });
});

const passBind = async () => ({ ok: true, value: undefined }) as const;
const SAMPLE_TEXT = 'Text that must stay out of errors; kill-server';
const PASTE_BUFFER = /^factory-input-[a-f0-9]{32}$/;
const FOR_NOW = 'not-typed';

const expectNoKeys = (world: ReturnType<typeof setup>) => {
  expect(world.sent()).toEqual([]);
  expect(world.log.typed()).toEqual([]);
};

const callOrder = (world: ReturnType<typeof setup>) => world.deps.calls.map(({ args }) =>
  args[0] === 'display-message' ? args.at(-1) : args[0],
);

describe('free text input', () => {
  it.each([
    ['empty', '  '], ['shell mode', '  !Secret'], ['LF', 'a\nb'], ['CR', 'a\rb'], ['TAB', 'a\tb'],
    ['C0', 'a\x01b'], ['DEL', 'a\x7fb'], ['C1', 'a\x85b'], ['too long', 'a'.repeat(4_001)],
  ])('refuses %s before any tmux call', async (_name, input) => {
    const world = setup();
    const checked = checkFreeText(input);
    expect(checked.ok).toBe(false);
    const outcome = await typeText(world.deps, 'not a pane', input, AGAIN, { rebind: passBind });
    expect(outcome).toEqual({ kind: 'bad-input', error: errorOf(checked) });
    expect(JSON.stringify(outcome)).not.toContain(JSON.stringify(input));
    expect(world.deps.calls).toEqual([]);
    expectNoKeys(world);
  });

  it.each(['/command', '@name', '#note', 'été;', '👩\u200d💻 ❤\ufe0f', '🌳'.repeat(4_000)])('keeps the text after trim (%#. case)', (input) => {
    const result = checkFreeText(`  ${input}  `);
    expect(result.ok && result.value === input).toBe(true);
  });

  it('checks single input, mode and screen, then binds, dates and loads from stdin in the submit run', async () => {
    const order: (string | undefined)[] = [];
    const { deps, log, sent } = setup(undefined, (handler) => (call) => {
      order.push(call.args[0] === 'display-message' ? call.args.at(-1) : call.args[0]);
      return handler(call);
    });
    const afterBind = new Date(deps.now().getTime() + 10);
    const outcome = await typeText({ ...deps, now: () => { order.push('clock'); return deps.now(); } },
      PANE, ` ${SAMPLE_TEXT} `, AGAIN, { timeoutMs: 300, rebind: () => {
        order.push('bind');
        deps.advance(10);
        return passBind();
      } });
    expect(outcome).toEqual({ kind: 'typed', typedAt: afterBind });
    expect(order).toEqual(['#{pane_synchronized}', '#{pane_in_mode}', 'capture-pane', 'bind', 'clock', 'load-buffer']);
    const name = deps.calls[3]?.args[2];
    expect(name).toMatch(PASTE_BUFFER);
    expect(deps.calls[3]?.input).toBe(SAMPLE_TEXT);
    expect(deps.calls.every(({ args, timeoutMs }) => !args.join(' ').includes(SAMPLE_TEXT) && timeoutMs === 300)).toBe(true);
    expect(sent().map(({ args }) => args)).toEqual([[
      'load-buffer', '-b', name, '-', ';',
      'send-keys', '-t', PANE, 'C-u', ';',
      'paste-buffer', '-p', '-d', '-b', name, '-t', PANE, ';',
      'send-keys', '-t', PANE, 'Enter',
    ]]);
    expect(log.typed()).toEqual([KEY_CLEAR, text(SAMPLE_TEXT), KEY_ENTER]);
  });

  it('uses a new buffer name for every call', async () => {
    const world = setup();
    for (const input of ['first', 'second']) await typeText(world.deps, PANE, input, AGAIN, { rebind: passBind });
    const names = world.deps.calls.filter(({ args }) => args[0] === 'load-buffer').map(({ args }) => args[2]);
    expect(new Set(names).size).toBe(2);
  });

  it.each([
    ['#{pane_synchronized}', exited(0, '1'), 'single-pane input', ['#{pane_synchronized}']],
    ['#{pane_in_mode}', exited(0, '1'), 'mode of tmux', ['#{pane_synchronized}', '#{pane_in_mode}']],
    ['capture-pane', exited(0, '❯ 1. Yes\n  2. No'), 'shows a dialog', ['#{pane_synchronized}', '#{pane_in_mode}', 'capture-pane']],
    ['capture-pane', exited(1, '', SAMPLE_TEXT), 'capture-pane failed', ['#{pane_synchronized}', '#{pane_in_mode}', 'capture-pane']],
  ] as const)('types nothing when %s does not pass with %j', async (command, answer, reason, calls) => {
    const world = setup(undefined, (handler) => (call) => call.args.includes(command) ? answer : handler(call));
    const outcome = await typeText(world.deps, PANE, SAMPLE_TEXT, AGAIN, { rebind: passBind });
    expectNoKeys(world);
    expect(callOrder(world)).toEqual(calls);
    expect(outcome).toMatchObject({ kind: FOR_NOW, error: { message: expect.stringContaining(reason) } });
    expect(JSON.stringify(outcome)).not.toContain(SAMPLE_TEXT);
  });

  it.each([['one\\', 'one\\ '], ['one\\\\', 'one\\\\ '], ['one\\ two', 'one\\ two']])(
    'puts a space after a final backslash, so that Enter submits (%j)', async (input, loaded) => {
      const world = setup();
      expect((await typeText(world.deps, PANE, input, AGAIN, { rebind: passBind })).kind).toBe('typed');
      expect(world.deps.calls.find(({ args }) => args[0] === 'load-buffer')?.input).toBe(loaded);
    },
  );

  it('rejects a malformed pane id before any tmux call', async () => {
    const world = setup();
    expect(await typeText(world.deps, 'demo', SAMPLE_TEXT, AGAIN, { rebind: passBind })).toMatchObject({ kind: FOR_NOW });
    expect(world.deps.calls).toEqual([]);
    expectNoKeys(world);
  });

  it('keeps the second check error and neither loads nor types text', async () => {
    const world = setup();
    const refused = failure('the target process changed');
    const outcome = await typeText(world.deps, PANE, SAMPLE_TEXT, AGAIN, { rebind: async () => {
      expect(callOrder(world)).toEqual(['#{pane_synchronized}', '#{pane_in_mode}', 'capture-pane']);
      return refused;
    } });
    expectNoKeys(world);
    expect(world.deps.calls).toHaveLength(3);
    expect(outcome.kind === FOR_NOW && outcome.error === refused.error).toBe(true);
  });

  it.each([
    ['nonzero exit', exited(1, '', SAMPLE_TEXT), null, 'load-buffer failed'],
    ['timeout', failure(`timed out after ${SAMPLE_TEXT}`), 'send-keys', 'load-buffer could not complete'],
    ['nonzero exit and failed delete', exited(1, '', SAMPLE_TEXT), 'delete-buffer', 'load-buffer failed'],
  ] as const)('deletes the buffer and clears once after a chain with %s', async (_name, answer, failCleanup, reason) => {
    const world = setup(undefined, (handler) => (call) => {
      if (call.args.includes('paste-buffer')) {
        handler({ ...call, args: call.args.slice(0, 4) });
        return answer;
      }
      if (call.args[0] === failCleanup) return exited(1, '', SAMPLE_TEXT);
      return handler(call);
    });
    const outcome = await typeText(world.deps, PANE, SAMPLE_TEXT, AGAIN, { timeoutMs: 300, rebind: passBind });
    expect(outcome).toMatchObject({ kind: 'unconfirmed', error: { message: expect.stringContaining(reason) } });
    const name = world.deps.calls[3]?.args[2];
    expect(world.deps.calls.slice(4).map(({ args }) => args)).toEqual([['delete-buffer', '-b', name], ['send-keys', '-t', PANE, 'C-u']]);
    expect(world.deps.calls.every(({ timeoutMs }) => timeoutMs === 300)).toBe(true);
    const result = JSON.stringify(outcome);
    expect(result).not.toContain(SAMPLE_TEXT);
    expect(result.includes('may still hold text')).toBe(failCleanup === 'send-keys');
    expect(result.includes(`input line of pane ${PANE} was cleared, with any draft in it`)).toBe(failCleanup !== 'send-keys');
  });
});

describe('fixed text with a second check', () => {
  it('checks single input, mode and screen, then types with the short key chain', async () => {
    const world = setup();
    const beforeKeys = ['#{pane_synchronized}', '#{pane_in_mode}', 'capture-pane'];
    const outcome = await typeLine(world.deps, PANE, typing.lines.clear, AGAIN, { timeoutMs: 100, rebind: () => {
      expect(callOrder(world)).toEqual(beforeKeys);
      return passBind();
    } });
    expect(outcome).toEqual({ kind: 'typed', typedAt: world.deps.now() });
    expect(callOrder(world)).toEqual([...beforeKeys, 'send-keys']);
    expect(world.log.typed()).toEqual([KEY_CLEAR, text('/clear'), KEY_ENTER]);
    expect(world.deps.calls.every(({ timeoutMs }) => timeoutMs === 100)).toBe(true);
  });

  it('types no clear when the second check refuses', async () => {
    const world = setup();
    const refused = failure('the target session changed');
    const outcome = await typeLine(world.deps, PANE, typing.lines.clear, AGAIN, { rebind: async () => refused });
    expectNoKeys(world);
    expect(outcome.kind === FOR_NOW && outcome.error === refused.error).toBe(true);
    expect(callOrder(world)).toEqual(['#{pane_synchronized}', '#{pane_in_mode}', 'capture-pane']);
  });

  it('does not bind or type clear when input is shared', async () => {
    const world = setup(undefined, (handler) => (call) => call.args.includes('#{pane_synchronized}') ? exited(0, '1') : handler(call));
    const outcome = await typeLine(world.deps, PANE, typing.lines.clear, AGAIN, { rebind: () => {
      throw new Error('a refused target cannot reach the second check');
    } });
    expectNoKeys(world);
    expect(outcome).toMatchObject({ kind: FOR_NOW, error: { message: expect.stringContaining('single-pane input') } });
    expect(callOrder(world)).toEqual(['#{pane_synchronized}']);
  });
});

describe('the relay types the line that points to a closed request', () => {
  const built = relayLineOf('D-3');
  if (!built.ok) throw new Error(built.error.message);
  const line = built.value;
  const bound = async () => ({ ok: true, value: undefined }) as const;

  it('builds the exact pointer line', () => {
    expect(line).toBe('The request D-3 is closed. Read the answer: factory decide read D-3');
  });

  it.each(['d-3', 'D-03', 'D-0', '', 'D-3\n', 'D-3; ls'])('builds no line for the id %j', (id) => {
    const error = errorOf(relayLineOf(id));
    expect(exitCodeOf[error.kind]).toBe(2);
    expect(error.message).toContain('canonical decision id');
    expect(error.hint).toContain('D-1');
  });

  it('pastes one line in one run and dates it after the final bind', async () => {
    const order: string[] = [];
    const { deps, log, sent } = setup(undefined, (handler) => (call) => {
      const [verb = ''] = call.args;
      order.push(verb === 'display-message' ? call.args.at(-1) ?? verb : verb);
      return handler(call);
    });
    const afterBind = new Date(deps.now().getTime() + 10);
    const rebind = () => {
      order.push('bind');
      deps.advance(10);
      return bound();
    };
    const result = await typeRelayLine({ ...deps, now: () => { order.push('clock'); return deps.now(); } }, PANE, line, AGAIN, rebind);
    expect(result).toEqual({ ok: true, value: afterBind });
    expect(order).toEqual(['#{pane_in_mode}', 'capture-pane', '#{pane_synchronized}', 'bind', 'clock', 'load-buffer']);
    expect(log.typed()).toEqual([KEY_CLEAR, text(line), KEY_ENTER]);
    const name = deps.calls[3]?.args[2];
    expect(name).toMatch(PASTE_BUFFER);
    expect(sent()[0]).toMatchObject({ input: line, timeoutMs: 15_000, args: [
      'load-buffer', '-b', name, '-', ';',
      'send-keys', '-t', PANE, 'C-u', ';',
      'paste-buffer', '-p', '-d', '-b', name, '-t', PANE, ';',
      'send-keys', '-t', PANE, 'Enter',
    ] });
  });

  it('refuses a target that is not a pane id before any tmux call', async () => {
    const { deps } = setup();
    const error = errorOf(await typeRelayLine(deps, 'demo', line, AGAIN, bound));
    expect(error).toMatchObject({ kind: 'failure', message: 'the target of the typed line is not a pane id' });
    expect(deps.calls).toEqual([]);
  });

  it('refuses the pane mode before it reads the screen', async () => {
    const { deps } = setup(undefined, undefined, true);
    const error = errorOf(await typeRelayLine(deps, PANE, line, AGAIN, bound));
    expect(error).toMatchObject({ kind: 'not-ready', message: expect.stringContaining('mode of tmux'), hint: expect.stringContaining(AGAIN) });
    expect(deps.calls.map((call) => call.args[0])).toEqual(['display-message']);
  });

  it('refuses a choice list', async () => {
    const { deps, sent } = setup('Do you want to proceed?\n❯ 1. Yes\n  2. No\n');
    const error = errorOf(await typeRelayLine(deps, PANE, line, AGAIN, bound));
    expect(error).toMatchObject({ kind: 'not-ready', message: expect.stringContaining('shows a dialog'), hint: expect.stringContaining(AGAIN) });
    expect(sent()).toEqual([]);
  });

  it.each([
    ['on', exited(0, '1\n')], ['absent', exited(0, '')], ['unknown', exited(0, 'unknown')],
    ['failed', exited(1, '0\n')], ['unavailable', failure('cannot read the flag')],
  ] as const)('sends no keys when the single-pane check is %s', async (_case, result) => {
    const { deps, sent } = setup(undefined, (handler) => (call) =>
      call.args.includes('#{pane_synchronized}') ? result : handler(call),
    );
    const error = errorOf(await typeRelayLine(deps, PANE, line, AGAIN, bound));
    expect(error).toMatchObject({ kind: 'safety', message: expect.stringContaining('single-pane input'), hint: expect.stringContaining('synchronize-panes is off') });
    expect(sent()).toEqual([]);
  });

  it('clears the input line once if the relay key run fails', async () => {
    const { deps, log, sent } = setup(undefined, (handler) => (call) =>
      call.args.includes('paste-buffer') ? exited(1, '', `cannot type: ${line}`) : handler(call),
    );
    const error = errorOf(await typeRelayLine(deps, PANE, line, AGAIN, bound));
    expect(error).toMatchObject({ kind: 'failure', message: expect.stringContaining('load-buffer') });
    expect(sent()).toHaveLength(2);
    expect(log.typed()).toEqual([KEY_CLEAR]);
  });
});

describe('the capture refuses a dialog list', () => {
  const DIALOG = 'Do you want to proceed?\n❯ 1. Yes\n  2. Yes, and do not ask again\n  3. No\n';

  it.each([
    ['a pointer line and numbered lines', DIALOG],
    ['the pointer sign >', 'Do you want to proceed?\n> 1. Yes\n  2. No\n'],
    ['one pointer line and no other numbered line', 'Pick:\n❯ 1. Yes\n'],
    ['spaces before the pointer', '   ❯ 1. Yes\n   2. No\n'],
    ['the numbered line before the pointer line', '  1. Yes\n❯ 2. No\n'],
    ['a pointer line, no space after the pointer, and a numbered line with no space before it', '❯1. Yes\n2. No\n'],
    ['empty rows below the dialog', `${DIALOG}${'\n'.repeat(40)}`],
    ['a carriage return at the end of each line', DIALOG.replaceAll('\n', '\r\n')],
    ['a dialog inside a side border', '╭──────────────╮\n│ ❯ 1. Yes     │\n│   2. No      │\n╰──────────────╯\n'],
    ['a side border without a space before the pointer', '│❯ 1. Yes\n│  2. No\n'],
    ['the pointer sign > inside a side border', '┃ > 1. Yes\n┃   2. No\n'],
    ['a border sign, then spaces, before each line', '  │  ❯ 1. Yes\n  │    2. No\n'],
  ])('exits 3 and types nothing for a screen with %s', async (_what, screen) => {
    const { deps, log } = setup(screen);
    const error = errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toContain(PANE);
    expect(error.hint).toContain(PANE);
    expect(log.typed()).toEqual([]);
    expect(deps.calls.map((call) => call.args[0])).toEqual(['display-message', 'capture-pane']);
  });

  it('ends the remedy of a dialog with the clause of the caller, so it names the command to run again', async () => {
    const { deps } = setup(DIALOG);
    const error = errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN));
    expect(error.hint).toBe(`Look at pane ${PANE} and answer the dialog there. ${AGAIN}`);
  });

  it.each([
    ['an answer that ends with a numbered list and an empty prompt', 'The steps:\n1. first\n2. second\n3. third\n\n❯ \n'],
    ['a numbered list and the prompt sign >', '1. first\n2. second\n> \n'],
    ['a pointer with no digits and a numbered line', '❯ Yes\n  2. No\n'],
    ['a pointer sign inside a line and numbered lines', 'a > 1. b\n2. c\n'],
    ['a digit with no dot after the pointer', '❯ 1 Yes\n2 No\n'],
    ['an empty screen', ''],
    ['an idle prompt inside a box and no numbered choice', '╭────────────╮\n│ >          │\n╰────────────╯\n'],
    ['a boxed numbered list and a boxed prompt with no digits', '│ 1. first   │\n│ 2. second  │\n│ > ask      │\n'],
    ['a border sign inside a line before the pointer', '│ x ❯ 1. Yes\n│   2. No\n'],
  ])('types normally for a screen with %s', async (_what, screen) => {
    const { deps, log } = setup(screen);
    expect((await typeLine(deps, PANE, typing.lines.compact, AGAIN)).ok).toBe(true);
    expect(log.typed()).toEqual([KEY_CLEAR, text('/compact'), KEY_ENTER]);
  });
});

describe('the dialog check before each typed line', () => {
  const relayLine = relayLineOf('D-3');
  if (!relayLine.ok) throw new Error('no relay line');
  /** Each entry that types: free text, a clear with a second check, a reset line and the relay line. */
  const sendEntries = [
    ['free text', (deps: Deps) => typeText(deps, PANE, 'text', AGAIN, { rebind: passBind })],
    ['clear with a second check', (deps: Deps) => typeLine(deps, PANE, typing.lines.clear, AGAIN, { rebind: passBind })],
  ] as const;
  const entries = [
    ...sendEntries,
    ['reset', (deps: Deps) => typeLine(deps, PANE, typing.lines.compact, AGAIN)],
    ['relay', (deps: Deps) => typeRelayLine(deps, PANE, relayLine.value, AGAIN, passBind)],
  ] as const;
  const expectNoInput = (world: ReturnType<typeof setup>) => {
    expectNoKeys(world);
    expect(world.deps.calls.some(({ args }) => args.some((word) => word.endsWith('-buffer')))).toBe(false);
  };

  describe.each(entries)('%s requires the normal prompt in an input box', (_name, type) => {
    it.each([
      ['the recorded shell prompt', recorded('shell-mode')],
      ['choices with no numbers between two rules', '────\n❯ Small\n  Large\n Enter to confirm · Esc to cancel\n────\n'],
      ['choices between two rules', '────\n❯ 1. Yes\n  2. No\n────\n'],
    ])('refuses %s', async (_case, screen) => {
      const world = setup(screen);
      expect(await type(world.deps)).toMatchObject({ error: {
        kind: 'not-ready',
        message: 'the input box of pane %7 is not at its normal prompt',
        hint: `Look at pane %7 and clear its input box. ${AGAIN}`,
      } });
      expectNoInput(world);
    });
  });

  describe.each(sendEntries)('%s requires an input box', (_name, type) => {
    it.each(['', 'A line without an input box.'])('refuses the screen %j', async (screen) => {
      const world = setup(screen);
      expect(await type(world.deps)).toMatchObject({ kind: 'not-typed', error: {
        kind: 'not-ready', message: 'no input box was found',
      } });
      expectNoInput(world);
    });
  });
  const box = (draft = '', below = '  manual mode on') => `──── a1 ─\n❯\u00a0${draft}\n────────\n${below}\n`;
  const refused = 'the pane %7 shows a dialog or a text that looks like one';

  it.each([
    ['a permission question', recorded('permission')],
    ['a wrapped choice', recorded('wrapped')],
    ['a question with descriptions', recorded('question')],
    ['a question that fills a small pane', recorded('question-small')],
    ['the trust question', recorded('trust')],
    ['the trust question about a repository', recorded('trust-repository')],
    ['the question about an added folder', recorded('add-folder')],
    ['the question about an added folder with a path on many lines', `${recorded('add-folder')}${'/more\n'.repeat(6)}`],
    ['a selected choice far above the end', `❯ 1. Red\n${'     about red\n'.repeat(30)}  2. Blue\n`],
    ['a selected choice with the other choices out of view', '❯ 4. Green\n     about green\n'],
    ['a dialog with no numbers', ' Pick a model\n ❯ Small\n   Large\n\n Enter to confirm · Esc to cancel\n'],
    ['a dialog with an added folder line above the footer', ' Adding: /example/folder\n ❯ Keep it\n   Skip it\n\n Enter to confirm · Esc to cancel\n'],
    ['a settings list', ' Theme  Dark ›\n Language  English ›\n\n  ↓ to navigate · ↑ to switch tabs · esc to go back\n'],
    ['a dialog below an input box in the talk', `${box()}\n${recorded('permission')}`],
    ['choices directly below the input box', box('', '❯ 1. Yes\n  2. No')],
    ['a dialog footer below the input box', box('', '  Enter to confirm · Esc to cancel')],
    ['numbered text and no input box', '❯ 1. Reply\n\n⏺ 1. Apple\n  2. Pear\n'],
  ])('refuses %s', async (_name, screen) => {
    const error = { message: refused, hint: `Look at pane %7 and answer the dialog there. ${AGAIN}` };
    for (const [, type] of entries) {
      const world = setup(screen);
      expect(await type(world.deps)).toMatchObject({ error });
      expectNoKeys(world);
    }
  });

  it.each([
    ['a sent text and an answer that start with "1."', recorded('numbered')],
    ['a busy session after a text that starts with "1."', recorded('busy')],
    ['a dialog in the talk above the input box', `${recorded('permission')}\n${box()}`],
    ['a draft that starts with "1."', box('1. a draft\n  2. more')],
  ])('types below %s', async (_name, screen) => {
    for (const [, type] of entries) {
      const world = setup(screen);
      expect(await type(world.deps)).not.toHaveProperty('error');
      expect(world.sent()).toHaveLength(1);
    }
  });
});

describe('the pane mode check', () => {
  it('exits 3 for a pane in a mode of tmux, types nothing, and reads no screen', async () => {
    const { deps, log, sent } = setup(undefined, undefined, true);
    const error = errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN));
    expect(exitCodeOf[error.kind]).toBe(3);
    expect(error.message).toBe(`the pane ${PANE} is in a mode of tmux, so the keys would not reach the session`);
    expect(sent()).toEqual([]);
    expect(log.typed()).toEqual([]);
    expect(deps.calls.map((call) => call.args[0])).toEqual(['display-message']);
  });

  it('ends the remedy of a mode with the way to leave it and the clause of the caller', async () => {
    const { deps } = setup(undefined, undefined, true);
    const error = errorOf(await typeLine(deps, PANE, typing.lines.compact, AGAIN));
    expect(error.hint).toBe(`Press q in pane ${PANE} to leave the mode. ${AGAIN}`);
  });

  it.each(['2\n', 'copy-mode\n'])('exits 3 for the answer %j, because only the text 0 means that the pane is in no mode', async (answer) => {
    const { deps, sent } = setup(undefined, (handler) => (call) => (call.args.includes('#{pane_in_mode}') ? exited(0, answer) : handler(call)));
    expect(exitCodeOf[errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN)).kind]).toBe(3);
    expect(sent()).toEqual([]);
  });

  it('exits 1 and types nothing when the read of the mode fails', async () => {
    const { deps, sent } = setup(undefined, (handler) => (call) =>
      call.args.includes('#{pane_in_mode}') ? exited(1, '', 'server gone\n') : handler(call),
    );
    const error = errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(sent()).toEqual([]);
    expect(deps.calls.map((call) => call.args[0])).toEqual(['display-message']);
  });

  it('exits 1 and types nothing when the read of the mode cannot start', async () => {
    const { deps, sent } = setup(undefined, (handler) => (call) =>
      call.args.includes('#{pane_in_mode}') ? failure('cannot run tmux: timed out') : handler(call),
    );
    expect(exitCodeOf[errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN)).kind]).toBe(1);
    expect(sent()).toEqual([]);
  });

  it('exits 1, not 3, when tmux prints nothing for the mode, because the pane is gone', async () => {
    const { deps, sent } = setup(undefined, (handler) => (call) => (call.args.includes('#{pane_in_mode}') ? exited(0, '\n') : handler(call)));
    const error = errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(PANE);
    expect(sent()).toEqual([]);
  });

  it('reads the mode before the screen, so a pane in a mode with a dialog on it is exit 3 for the mode', async () => {
    const { deps } = setup('Do you want to proceed?\n❯ 1. Yes\n  2. No\n', undefined, true);
    expect(errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN)).message).toContain('mode of tmux');
  });
});

describe('a failed run clears the input line once', () => {
  const failsTheRun: Wrap = (handler) => (call) =>
    call.args[0] === 'send-keys' && call.args.includes(';') ? exited(1, '', 'no space\n') : handler(call);

  it('exits 1 and sends exactly one C-u when the run fails', async () => {
    const { deps, log, sent } = setup(undefined, failsTheRun);
    const error = errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain('send-keys');
    expect(sent()).toHaveLength(2);
    expect(sent()[1]?.args).toEqual(['send-keys', '-t', PANE, 'C-u']);
    expect(log.typed()).toEqual([KEY_CLEAR]);
    expect(error.message).not.toContain('may still hold text');
  });

  it('exits 1 and sends exactly one C-u when the run cannot start', async () => {
    const { deps, log, sent } = setup(undefined, (handler) => (call) =>
      call.args[0] === 'send-keys' && call.args.includes(';') ? failure('cannot run tmux: timed out') : handler(call),
    );
    const error = errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(sent()).toHaveLength(2);
    expect(log.typed()).toEqual([KEY_CLEAR]);
  });

  it('exits 1, sends the C-u once and does not retry when the clean-up fails too, and names the pane input', async () => {
    const { deps, log, sent } = setup(undefined, (handler) => (call) => (call.args[0] === 'send-keys' ? exited(1, '', 'gone\n') : handler(call)));
    const error = errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(error.message).toContain(`input line of pane ${PANE} may still hold text`);
    expect(sent()).toHaveLength(2);
    expect(log.typed()).toEqual([]);
  });

  it('sends no C-u when the capture fails, because nothing was typed', async () => {
    const { deps, sent } = setup(undefined, (handler) => (call) => (call.args[0] === 'capture-pane' ? exited(1, '', 'gone\n') : handler(call)));
    const error = errorOf(await typeLine(deps, PANE, typing.lines.clear, AGAIN));
    expect(exitCodeOf[error.kind]).toBe(1);
    expect(sent()).toEqual([]);
  });
});
