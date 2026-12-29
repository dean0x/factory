import type { Hook, On, ProcessRunResult, RenderSurface, UiPane } from 'claude-code';
import { expect, mock, test } from 'claude-code/testing';
import type { Engine } from 'claude-code/testing';
import { boardTextFixture } from '../test/board';

const PANE = {
  plugin: 'factory-board', component: 'Pane', requestId: 'factory-board',
  props: {
    title: 'Pulse', isFocused: false, bodyColumns: 100,
    placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {},
  },
} as const;
const OPEN = {
  command: 'board', args: '', origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 100 },
} as const;
const success = (stdout = boardTextFixture): ProcessRunResult => ({
  exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false,
});
const onBoardRun = (on: On, run: Hook<'process.run'>) =>
  on('process.run', ($, e, next) => e.argv[1] === 'board' ? run($, e, next) : { value: success('') });

const setup = (on: On, placed = true, beforeRegister?: () => Promise<void>) => {
  const clock = mock.clock(on, { now: Date.parse('2030-01-02T03:04:00Z') });
  let panes: readonly UiPane[] = [];
  let registrations = 0;
  on('command.register', async () => {
    await beforeRegister?.();
    registrations += 1;
    return { value: { command: 'board' } };
  });
  on('command.run', () => ({ text: '' }));
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('session.end', () => ({ sessionId: 'demo' }));
  on('ui.open', (_, e) => {
    panes = [{ id: e.id, title: e.title ?? e.id, isShown: true, isPlaced: placed, isFocused: false }];
    return placed ? { value: { isPlaced: true } } : { value: { isPlaced: false, reason: 'No surface places panes.' } };
  });
  on('ui.panes', () => ({ value: panes }));
  on('session.usage', () => ({ value: {
    startedAt: 0, context: { window: 200000, percent: 23 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 42 }, { kind: 'seven_day', percentUsed: 17 }],
  } }));
  return { clock, registrations: () => registrations, panes: () => panes, setPane: (shown: boolean, placed: boolean) => {
    panes = panes.map(pane => ({ ...pane, isShown: shown, isPlaced: placed }));
  } };
};
const start = ($: Engine, surface: RenderSurface) => $.session.start({ cwd: '/demo', surface, isInteractive: true });

for (const surface of ['terminal', 'desktop'] as const) {
  test(`board opens and draws the shared text on ${surface}`, async ($, on) => {
    const host = setup(on);
    onBoardRun(on, () => ({ value: success() }));
    await start($, surface);
    expect(host.registrations()).toBe(1);
    expect(host.panes()).toHaveLength(0);
    await $.command.run(OPEN);
    expect(host.panes()).toEqual([expect.objectContaining({ id: 'factory-board', title: 'Pulse' })]);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    const rows = (await ui.findAll({ type: 'Text' })).map(row => row.text);
    expect(rows.slice(1)).toEqual(boardTextFixture.trimEnd().split('\n'));
    expect(rows[0]).toMatch(/^context 23% · 5h 42% · 7d 17% · updated \d{2}:\d{2}:\d{2}$/);
    expect(await ui.find({ type: 'Box' })).toBeDefined();
    await ui.unmount();
  });

  test(`auto opens at session start on ${surface}`, { options: { open: 'auto' } }, async ($, on) => {
    const host = setup(on);
    await start($, surface);
    expect(host.panes()).toEqual([expect.objectContaining({ id: 'factory-board', title: 'Pulse' })]);
  });

  for (const [placed, text] of [
    [true, 'Factory board pane opened.'],
    [false, 'Factory board pane waits for a surface.'],
  ] as const) {
    test(`/board reports pane placement ${placed} on ${surface}`, async ($, on) => {
      setup(on, placed);
      await start($, surface);
      expect((await $.command.run(OPEN)).text).toBe(text);
    });
  }

  test(`hidden and unplaced panes do not run on ${surface}`, async ($, on) => {
    const host = setup(on);
    let runs = 0;
    onBoardRun(on, () => { runs += 1; return { value: success() }; });
    await start($, surface);
    await host.clock.advance(10000);
    expect(runs).toBe(0);
    await $.command.run(OPEN);
    await host.clock.advance(10000);
    expect(runs).toBe(1);
    host.setPane(false, true);
    await host.clock.advance(10000);
    expect(runs).toBe(1);
    host.setPane(true, false);
    await host.clock.advance(10000);
    expect(runs).toBe(1);
  });

  test(`one run stays open at a time on ${surface}`, async ($, on) => {
    const host = setup(on);
    let runs = 0;
    onBoardRun(on, async () => {
      runs += 1;
      await host.clock.sleep(25000);
      return { value: success() };
    });
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(30000);
    expect(runs).toBe(1);
    await host.clock.advance(5000);
    expect(await ui.find({ type: 'Text', text: /^┌─ Requests / })).toBeDefined();
    await ui.unmount();
  });

  test(`a missing program gives an option hint on ${surface}`, async ($, on) => {
    const host = setup(on);
    onBoardRun(on, () => ({ deny: 'spawn factory ENOENT' }));
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    expect((await ui.find({ type: 'Text', text: /not found/ }))?.text).toBe('Factory command not found. Set the command option.');
    await ui.unmount();
  });

  test(`an exit fault keeps the last good text and its time on ${surface}`, async ($, on) => {
    const host = setup(on);
    let runs = 0;
    onBoardRun(on, () => ({ value: ++runs === 1 ? success() : {
      ...success(), exitCode: 1, stderr: '\u001b[31mRead failed\u001b[0m\nprivate second line',
    } }));
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    const header = (await ui.findAll({ type: 'Text' }))[0]?.text;
    await host.clock.advance(10000);
    expect((await ui.find({ type: 'Text', text: 'Read failed' }))?.text).toBe('Read failed');
    expect(await ui.find({ type: 'Text', text: /Last good ·/ })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: /^┌─ Requests / })).toBeDefined();
    expect((await ui.findAll({ type: 'Text' }))[0]?.text).toBe(header);
    expect(await ui.find({ type: 'Text', text: /private second line/ })).toBeUndefined();
    await ui.unmount();
  });

  test(`a timeout recovers at the next tick on ${surface}`, async ($, on) => {
    const host = setup(on);
    let runs = 0;
    onBoardRun(on, () => {
      if (++runs === 1) return { deny: 'process timed out' };
      return { value: success() };
    });
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    expect(await ui.find({ type: 'Text', text: /failed or timed out/ })).toBeDefined();
    await host.clock.advance(10000);
    expect(await ui.find({ type: 'Text', text: /failed or timed out/ })).toBeUndefined();
    expect(await ui.find({ type: 'Text', text: /^┌─ Requests / })).toBeDefined();
    await ui.unmount();
  });

  for (const command of ['', '  ', '\t \n', 'factory-cli']) {
    test(`command ${JSON.stringify(command)} uses a program name on ${surface}`, { options: { command } }, async ($, on) => {
      const host = setup(on);
      const programs: string[] = [];
      onBoardRun(on, (_, e) => { programs.push(e.argv[0] ?? ''); return { value: success() }; });
      await start($, surface);
      await $.command.run(OPEN);
      await host.clock.advance(10000);
      expect(programs).toEqual([command.trim() === '' ? 'factory' : command]);
    });
  }

  for (const command of ['./factory', '../factory', 'tools/factory', 'tools/factory app', 'factory/']) {
    test(`relative command ${command} shows an option hint without a run on ${surface}`, { options: { command } }, async ($, on) => {
      const host = setup(on);
      let runs = 0;
      onBoardRun(on, () => { runs += 1; return { value: success() }; });
      await start($, surface);
      await $.command.run(OPEN);
      const ui = await $.ui.mount({ ...PANE, surface });
      await host.clock.advance(20000);
      expect(runs).toBe(0);
      expect((await ui.findAll({ type: 'Text' })).map(row => row.text).slice(1))
        .toEqual(['Factory command not found. Set the command option.']);
      await ui.unmount();
    });
  }

  test(`command and home stay separate argv values on ${surface}`, {
    options: { command: '/tools/factory app', home: '/demo/home; echo no' },
  }, async ($, on) => {
    const host = setup(on);
    const calls: unknown[] = [];
    onBoardRun(on, (_, e) => { calls.push(e); return { value: success() }; });
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    expect(calls).toEqual([{
      argv: ['/tools/factory app', 'board', '--width', '100', '--home', '/demo/home; echo no'],
      init: { timeoutMs: 10000 },
    }]);
    await ui.unmount();
  });

  test(`output has at most 400 plain lines on ${surface}`, async ($, on) => {
    const host = setup(on);
    onBoardRun(on, () => ({ value: success('\u001b]8;;https://example.com\u0007\u001b[31mfirst\u001b[0m\u0000\r\n' + 'row\n'.repeat(450)) }));
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    const rows = await ui.findAll({ type: 'Text' });
    expect(rows).toHaveLength(401);
    expect(rows[1]?.text).toBe('first');
    await ui.unmount();
  });

  for (const [name, input, expected] of [
    ['OSC with BEL', 'a\u001b]8;;https://example.com\u0007b', 'ab'],
    ['OSC with ST', 'a\u001b]8;;https://example.com\u001b\\b', 'ab'],
    ['OSC without an end', 'a\u001b]8;;https://example.com', 'a'],
    ['CSI and C0', '\u001b[31ma\u001b[0m\u0000\tb', 'ab'],
    ['C1', 'a\u0080\u0085\u009bb\u009fc', 'abc'],
    ['bidi controls', 'a‪‫‬‭‮b⁦⁧⁨⁩c', 'abc'],
    ['zero width and direction marks', 'a​‌‍‎‏b؜c', 'abc'],
    ['line and paragraph separators', 'a b c', 'abc'],
    ['byte order mark', 'a﻿b', 'ab'],
    ['lone surrogates', 'a\ud800b\udcffc', 'abc'],
    ['default ignorable points', 'a͏bᅟc\u{e0100}d', 'abcd'],
    ['valid surrogate pair', 'a\u{1f680}b', 'a\u{1f680}b'],
    ['width after the filter', '\u001b[31m' + 'x'.repeat(39) + '\u{1f680}tail\u001b[0m', 'x'.repeat(39) + '\u{1f680}'],
  ] as const) {
    for (const stream of ['stdout', 'stderr'] as const) {
      test(`${stream} draws exact plain text for ${name} on ${surface}`, async ($, on) => {
        const host = setup(on);
        onBoardRun(on, () => ({ value: stream === 'stdout'
          ? success(input)
          : { ...success(), exitCode: 1, stderr: input + '\nsecond line' } }));
        await start($, surface);
        await $.command.run(OPEN);
        const ui = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 40 } });
        await host.clock.advance(10000);
        expect((await ui.findAll({ type: 'Text' })).map(row => row.text).slice(1)).toEqual([expected]);
        await ui.unmount();
      });
    }
  }

  for (const [seconds, interval, columns, width] of [[1, 5000, 2, 40], [999, 300000, 999, 120]] as const) {
    test(`refresh and width stay in range at ${seconds}s on ${surface}`, { options: { refreshSeconds: seconds } }, async ($, on) => {
      const host = setup(on);
      const calls: unknown[] = [];
      onBoardRun(on, (_, e) => { calls.push(e); return { value: success() }; });
      await start($, surface);
      await $.command.run(OPEN);
      const ui = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: columns } });
      await host.clock.advance(interval - 1);
      expect(calls).toHaveLength(0);
      await host.clock.advance(1);
      expect(calls).toEqual([{ argv: ['factory', 'board', '--width', String(width)], init: { timeoutMs: Math.min(interval, 30000) } }]);
      const rows = (await ui.findAll({ type: 'Text' })).slice(1);
      expect(rows).toHaveLength(boardTextFixture.trimEnd().split('\n').length);
      for (const row of rows) expect(Array.from(row.text ?? '').length).toBeLessThanOrEqual(width);
      await ui.unmount();
    });
  }

  test(`truncated output does not replace good text on ${surface}`, async ($, on) => {
    const host = setup(on);
    let runs = 0;
    onBoardRun(on, () => ({ value: ++runs === 1 ? success() : {
      ...success('partial'), isStdoutTruncated: true,
    } }));
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(20000);
    expect(await ui.find({ type: 'Text', text: /output was cut/ })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: /^┌─ Requests / })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: 'partial' })).toBeUndefined();
    await ui.unmount();
  });

  test(`invalid process output does not become board text on ${surface}`, async ($, on) => {
    const host = setup(on);
    onBoardRun(on, () => ({ value: { ...success(), exitCode: -1 } }));
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    expect(await ui.find({ type: 'Text', text: 'Factory returned invalid output.' })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: /^┌─ Requests / })).toBeUndefined();
    await ui.unmount();
  });

  test(`an exit fault shows the error and not the warning before it on ${surface}`, async ($, on) => {
    const host = setup(on);
    onBoardRun(on, () => ({ value: { ...success(), exitCode: 1, stderr: 'warning: First line\nerror: Read failed\nhint\n' } }));
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    expect(await ui.find({ type: 'Text', text: 'error: Read failed' })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: /First line/ })).toBeUndefined();
    await ui.unmount();
  });

  test(`an exit without stderr shows its code on ${surface}`, async ($, on) => {
    const host = setup(on);
    onBoardRun(on, () => ({ value: { ...success(), exitCode: 4 } }));
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    expect(await ui.find({ type: 'Text', text: 'Factory exited with code 4.' })).toBeDefined();
    await ui.unmount();
  });

  test(`a resize changes the next run width on ${surface}`, async ($, on) => {
    const host = setup(on);
    const widths: string[] = [];
    onBoardRun(on, (_, e) => { widths.push(e.argv[3] ?? ''); return { value: success() }; });
    await start($, surface);
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface });
    await host.clock.advance(10000);
    await ui.unmount();
    const narrow = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 60 } });
    await host.clock.advance(10000);
    expect(widths).toEqual(['100', '60']);
    await narrow.unmount();
  });

  test(`missing usage values show question marks on ${surface}`, async ($, on) => {
    on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200000 }, rateLimits: [] } }));
    const ui = await $.ui.mount({ ...PANE, surface });
    expect((await ui.find({ type: 'Text' }))?.text).toBe('context ? · 5h ? · 7d ? · updated ?');
    await ui.unmount();
  });

  for (const restart of [false, true]) {
    test(`an old run cannot publish after session end (restart ${restart}) on ${surface}`, async ($, on) => {
      const host = setup(on);
      let runs = 0;
      onBoardRun(on, async () => {
        if (++runs === 1) {
          await host.clock.sleep(25000);
          return { value: success('Previous board') };
        }
        return { value: success() };
      });
      await start($, surface);
      await $.command.run(OPEN);
      const ui = await $.ui.mount({ ...PANE, surface });
      await host.clock.advance(10000);
      await $.session.end({ reason: 'clear', sessionId: 'demo', resume: { id: 'demo' } });
      if (restart) await start($, surface);
      await host.clock.advance(25000);
      expect(runs).toBe(1);
      expect(await ui.find({ type: 'Text', text: 'Previous board' })).toBeUndefined();
      expect((await ui.findAll({ type: 'Text' }))[0]?.text).toMatch(/updated \?$/);
      await host.clock.advance(5000);
      expect(runs).toBe(restart ? 2 : 1);
      if (restart) expect(await ui.find({ type: 'Text', text: /^┌─ Requests / })).toBeDefined();
      await ui.unmount();
    });
  }

  for (const [name, output] of [
    ['no result', null],
    ['missing fields', { exitCode: 0, stdout: boardTextFixture, stderr: '' }],
    ['oversized stdout', success('x'.repeat(4194305))],
    ['oversized stderr', { ...success(), stderr: 'x'.repeat(4194305) }],
  ] as const) {
    test(`${name} keeps good text and shows a fault on ${surface}`, async ($, on) => {
      const host = setup(on);
      let runs = 0;
      onBoardRun(on, () => ({ value: ++runs === 1 ? success() : output as unknown as ProcessRunResult }));
      await start($, surface);
      await $.command.run(OPEN);
      const ui = await $.ui.mount({ ...PANE, surface });
      await host.clock.advance(20000);
      expect(await ui.find({ type: 'Text', text: 'Factory returned invalid output.' })).toBeDefined();
      expect(await ui.find({ type: 'Text', text: /^┌─ Requests / })).toBeDefined();
      expect(await ui.find({ type: 'Text', text: /Last good ·/ })).toBeDefined();
      await ui.unmount();
    });
  }

  test(`session end during startup leaves no refresh timer on ${surface}`, async ($, on) => {
    let ticks = 0;
    on('clock.every', { ms: 10000 }, async (_, e, next) => { ticks += 1; return next(e); });
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const host = setup(on, true, () => gate);
    const pending = start($, surface);
    await host.clock.settle();
    await $.session.end({ reason: 'clear', sessionId: 'demo', resume: { id: 'demo' } });
    release();
    await pending;
    await host.clock.advance(20000);
    expect(ticks).toBe(0);
  });

  test(`session end stops refresh on ${surface}`, async ($, on) => {
    const host = setup(on);
    let runs = 0;
    onBoardRun(on, () => { runs += 1; return { value: success() }; });
    await start($, surface);
    await $.command.run(OPEN);
    await host.clock.advance(10000);
    expect(runs).toBe(1);
    await $.session.end({ reason: 'clear', sessionId: 'demo', resume: { id: 'demo' } });
    await host.clock.advance(20000);
    expect(runs).toBe(1);
  });
}

const METER_PATH = '/Users/example/bin/tokenmeter app';
const DATA_PATH = '/Users/example/usage data';

for (const [name, options, args] of [
  ['both usage options', { tokenmeter: METER_PATH, usageDataDir: DATA_PATH }, ['--tokenmeter', METER_PATH, '--usage-data-dir', DATA_PATH]],
  ['the explicit bare program name', { tokenmeter: 'tokenmeter' }, ['--tokenmeter', 'tokenmeter']],
  ['only the data folder', { usageDataDir: DATA_PATH }, ['--usage-data-dir', DATA_PATH]],
] as const) {
  test(`board passes ${name} as separate argv values`, { options }, async ($, on) => {
    const host = setup(on);
    const calls: unknown[] = [];
    onBoardRun(on, (_, e) => { calls.push(e.argv); return { value: success() }; });
    await start($, 'desktop');
    await $.command.run(OPEN);
    await host.clock.advance(10000);
    expect(calls).toEqual([['factory', 'board', '--width', '100', ...args]]);
  });
}

for (const [key, name, value, hint] of [
  ['tokenmeter', 'a relative path', './tokenmeter', 'Set the tokenmeter option to tokenmeter or an absolute program path.'],
  ['tokenmeter', 'another bare name', 'meter', 'Set the tokenmeter option to tokenmeter or an absolute program path.'],
  ['tokenmeter', 'a path with a null character', `${METER_PATH}\0`, 'Set the tokenmeter option to tokenmeter or an absolute program path.'],
  ['usageDataDir', 'a relative folder', './usage-data', 'Set the usageDataDir option to an absolute folder path.'],
  ['usageDataDir', 'a folder with a null character', `${DATA_PATH}\0`, 'Set the usageDataDir option to an absolute folder path.'],
] as const) {
  test(`board refuses ${name} in ${key} without a run`, {
    options: { tokenmeter: METER_PATH, usageDataDir: DATA_PATH, [key]: value },
  }, async ($, on) => {
    const host = setup(on);
    let runs = 0;
    onBoardRun(on, () => { runs += 1; return { value: success() }; });
    await start($, 'desktop');
    await $.command.run(OPEN);
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' });
    await host.clock.advance(10000);
    expect(runs).toBe(0);
    expect((await ui.findAll({ type: 'Text' })).map(row => row.text).slice(1)).toEqual([hint]);
    await ui.unmount();
  });
}

test('usage refresh has its own process and cannot delay a board read', {
  options: { tokenmeter: METER_PATH, usageDataDir: DATA_PATH },
}, async ($, on) => {
  const host = setup(on);
  const refreshes: (readonly string[])[] = [];
  let boards = 0;
  on('process.run', async (_, e) => {
    if (e.argv[1] === 'board') { boards += 1; return { value: success() }; }
    expect(e.init?.timeoutMs).toBe(95000);
    refreshes.push(e.argv);
    await host.clock.sleep(75000);
    return { deny: 'process timed out' };
  });
  await start($, 'desktop');
  await host.clock.advance(10000);
  expect(refreshes).toHaveLength(0);
  await $.command.run(OPEN);
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' });
  await host.clock.advance(10000);
  expect(refreshes).toEqual([['factory', 'usage', 'refresh', '--tokenmeter', METER_PATH, '--usage-data-dir', DATA_PATH]]);
  await host.clock.advance(20000);
  expect(boards).toBe(3);
  expect(await ui.find({ type: 'Text', text: /^┌─ Workers / })).toBeDefined();
  await host.clock.advance(279999);
  expect(refreshes).toHaveLength(1);
  await host.clock.advance(1);
  expect(refreshes).toHaveLength(2);
  await $.session.end({ reason: 'clear', sessionId: 'demo', resume: { id: 'demo' } });
  await host.clock.advance(300000);
  expect(refreshes).toHaveLength(2);
  await ui.unmount();
});

const WIDGET = { ...PANE, surface: 'desktop', props: { ...PANE.props, placement: 'widget' } } as const;
const WIDGET_HEADER = expect.stringMatching(/^context 23% · 5h 42% · 7d 17% · updated \d{2}:\d{2}:\d{2}$/);
const LIMITS_OUTPUT = boardTextFixture.split('\n── Requests open: 1\n', 1)[0] ?? '';
const LIMITS_ROWS = ['Limits', ...LIMITS_OUTPUT.split('\n').slice(1, -1).map(row => row.slice(2, -2).trimEnd())];

test('a desktop widget keeps the last good limits and count on a failed refresh', async ($, on) => {
  const host = setup(on);
  let runs = 0;
  onBoardRun(on, () => ({ value: ++runs === 2
    ? { ...success('Unusable text\n'), exitCode: 1, stderr: 'Read failed' }
    : success() }));
  await start($, 'desktop');
  await $.command.run(OPEN);
  const ui = await $.ui.mount(WIDGET);
  await host.clock.advance(20000);
  expect((await ui.findAll({ type: 'Text' })).map(row => row.text)).toEqual([
    WIDGET_HEADER, 'Read failed', expect.stringMatching(/^Last good ·/), ...LIMITS_ROWS, 'requests 1',
  ]);
  await host.clock.advance(10000);
  expect((await ui.findAll({ type: 'Text' })).map(row => row.text)).toEqual([WIDGET_HEADER, ...LIMITS_ROWS, 'requests 1']);
  await ui.unmount();
});

for (const [name, stdout, expected] of [
  ['shows the limits and the request count', boardTextFixture, [...LIMITS_ROWS, 'requests 1']],
  ['shows a zero request count', boardTextFixture.replace('── Requests open: 1', '── Requests open: 0'), [...LIMITS_ROWS, 'requests 0']],
  ['rejects a different limits heading', boardTextFixture.replace('┌─ Limits ', '┌─ LimitsX'), ['Factory board markers are missing.']],
  ['rejects a different limits closing line', boardTextFixture.replace('\n└', '\n└─x'), ['Factory board markers are missing.']],
  ['rejects a short limits start', boardTextFixture.replace('┌─ Limits ─', '┌─ Limits '), ['Factory board markers are missing.']],
  ['rejects a short limits end', boardTextFixture.replace('\n└─', '\n└'), ['Factory board markers are missing.']],
  ['rejects a short limits row', boardTextFixture.replace('  │\n', ' │\n'), ['Factory board markers are missing.']],
  ['rejects a missing request marker', boardTextFixture.replace('── Requests open: 1\n', ''), ['Factory board markers are missing.']],
  ['rejects text after the request count', boardTextFixture.replace('── Requests open: 1', '── Requests open: 1 more'), ['Factory board markers are missing.']],
] as const) {
  test(`a desktop widget ${name}`, async ($, on) => {
    const host = setup(on);
    onBoardRun(on, () => ({ value: success(stdout) }));
    await start($, 'desktop');
    await $.command.run(OPEN);
    const ui = await $.ui.mount(WIDGET);
    await host.clock.advance(10000);
    expect((await ui.findAll({ type: 'Text' })).map(row => row.text)).toEqual([WIDGET_HEADER, ...expected]);
    await ui.unmount();
  });
}

const box40 = (title: string, rows: readonly string[]): string[] => [
  `┌─ ${title} `.padEnd(39, '─') + '┐', ...rows.map(row => `│ ${row.padEnd(36)} │`),
  `└${'─'.repeat(38)}┘`,
];

const NARROW_LIMITS = ['Claude 7d [####......] 42%', '  reset burn ?'];
const MAX_WORKERS = Array.from({ length: 256 }, (_, index) => `worker-${index}  Ready  idle  0m  -`);
const MAX_ITEMS = ['Item 1: ── Requests open: 999', ...Array.from({ length: 499 }, (_, index) => `Item ${index + 2}`)];
const NARROW_TOP = [
  ...box40('Limits', NARROW_LIMITS), '── Requests open: 1',
  ...box40('Workers', ['ID  TITLE  STATE  PHASE  TOKENS', ...MAX_WORKERS]),
];
const NARROW_BOARD = [...NARROW_TOP, ...box40('Board', MAX_ITEMS)].join('\n');

test('a desktop widget keeps the summary before 256 workers and ignores a title that matches a marker', async ($, on) => {
  const host = setup(on);
  const calls: (readonly string[])[] = [];
  onBoardRun(on, (_, e) => { calls.push(e.argv); return { value: success(NARROW_BOARD) }; });
  await start($, 'desktop');
  await $.command.run(OPEN);
  const ui = await $.ui.mount({ ...WIDGET, props: { ...WIDGET.props, bodyColumns: 40 } });
  await host.clock.advance(10000);
  expect(calls).toEqual([['factory', 'board', '--width', '40']]);
  expect((await ui.findAll({ type: 'Text' })).map(row => row.text)).toEqual([WIDGET_HEADER, 'Limits', ...NARROW_LIMITS, 'requests 1']);
  await ui.unmount();
});

test('the dock keeps both top boxes within 400 lines at width 40 with 500 items', async ($, on) => {
  const host = setup(on);
  onBoardRun(on, () => ({ value: success(NARROW_BOARD) }));
  await start($, 'desktop');
  await $.command.run(OPEN);
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, bodyColumns: 40 } });
  await host.clock.advance(10000);
  const rows = (await ui.findAll({ type: 'Text' })).slice(1).map(row => row.text);
  expect(rows).toHaveLength(400);
  expect(rows.slice(0, NARROW_TOP.length)).toEqual(NARROW_TOP);
  await ui.unmount();
});
