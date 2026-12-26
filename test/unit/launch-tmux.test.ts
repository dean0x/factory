import { describe, expect, it } from 'vitest';
import { coordinatorLaunchWords } from '../../src/commands/start.js';
import {
  agentPaneListArgs,
  allPaneListArgs,
  capturePaneArgs,
  chainedArgs,
  coordinatorReadArgs,
  isPaneId,
  joinPaneArgs,
  killPaneArgs,
  newWindowArgs,
  paneAbsent,
  paneBindArgs,
  paneListArgs,
  paneModeArgs,
  paneReadArgs,
  parseCoordinatorPane,
  parsePaneBind,
  parseAgentPanes,
  parsePaneList,
  parsePaneMode,
  parsePaneListSoft,
  parseSlotList,
  parseSummonMark,
  respawnPaneArgs,
  runnerWindowArgs,
  runnerWindowExitArgs,
  runShellBackgroundArgs,
  setPaneOptionArgs,
  slotListArgs,
  splitWorkerPaneArgs,
  startSteps,
  summonMarkText,
  summonTimerArgs,
  swapPaneArgs,
  tileWorkersArgs,
  tmuxFolderWord,
  unsetPaneOptionArgs,
  type TmuxArgs,
} from '../../src/launch/tmux.js';
import type { Result } from '../../src/core/result.js';
import { refreshText } from '../../src/names.js';
import { createFakeDeps } from '../helpers/fake-deps.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { tmuxHandler } from '../helpers/tmux-fake.js';

const argvOf = (result: Result<TmuxArgs, string>): TmuxArgs => {
  if (!result.ok) throw new Error(result.error);
  return result.value;
};

const stepsFrom = (input: Parameters<typeof startSteps>[0]): readonly TmuxArgs[] => {
  const steps = startSteps(input);
  if (!steps.ok) throw new Error(steps.error);
  return steps.value;
};

describe('the folder word of a tmux call', () => {
  it.each([
    ['/w/C#Stuff', '/w/C##Stuff'],
    ['/w/#S', '/w/##S'],
    ['/w/#{x}', '/w/##{x}'],
    ['/w/#(date)', '/w/##(date)'],
    ['/w/a#', '/w/a##'],
    ['/w/##', '/w/####'],
    ['/w/###x', '/w/######x'],
    ['/w/a#[b', '/w/a#[b'],
    ['/w/#[b/c#d', '/w/#[b/c##d'],
    ['/w/x;', '/w/x;'],
    ['/w/plain %H', '/w/plain %H'],
  ])('writes %j as %j, so that the expansion of tmux gives the folder again', (folder, word) => {
    expect(tmuxFolderWord(folder)).toEqual({ ok: true, value: word });
  });

  it.each(['/w/a##[b', '/w/a###[b', '/w/##[/c'])('refuses %j, which no word names in each version of tmux', (folder) => {
    expect(tmuxFolderWord(folder)).toEqual({ ok: false, error: 'the tmux call refuses a folder with two hash signs before [' });
  });

  const launch = ['env', 'claude'];
  const program = ['/opt/bin/node', '/opt/lib/factory.js'] as const;
  const stepsIn = (coordinatorDir: string) => startSteps({ id: 'demo', home: '/w/node', coordinatorDir, launch, program });
  /** Each builder that puts a folder after `-c`, and the folder words of its calls. */
  const builders: readonly (readonly [string, (folder: string) => Result<readonly TmuxArgs[], string>])[] = [
    ['the worker split', (folder) => one(splitWorkerPaneArgs({ id: 'demo', cwd: folder, command: launch }))],
    ['the respawn', (folder) => one(respawnPaneArgs('%12', folder, launch))],
    ['the new window', (folder) => one(newWindowArgs('demo', 'workers', folder))],
    ['the runner window', (folder) => one(runnerWindowArgs({ id: 'demo', cwd: folder, path: '/bin', command: launch }))],
    ['the start steps', stepsIn],
  ];
  const one = (result: Result<TmuxArgs, string>): Result<readonly TmuxArgs[], string> =>
    result.ok ? { ok: true, value: [result.value] } : result;
  const folderWordsOf = (calls: readonly TmuxArgs[]): readonly string[] =>
    calls.flatMap((args) => args.flatMap((word, index) => (args[index - 1] === '-c' ? [word] : [])));

  it.each(builders)('gives %s each folder word with its hash signs and its last semicolon kept', (name, build) => {
    const result = build('/w/C#Stuff;');
    if (!result.ok) throw new Error(result.error);
    const words = folderWordsOf(result.value);
    expect(words).toHaveLength(name === 'the start steps' ? 3 : 1);
    expect(new Set(words)).toEqual(new Set(['/w/C##Stuff\\;']));
  });

  it.each(builders)('refuses %s for a folder with two hash signs before [', (_name, build) => {
    expect(build('/w/a##[b')).toEqual({ ok: false, error: 'the tmux call refuses a folder with two hash signs before [' });
  });
});

const badPaneIds = ['', '12', '%', '%1a', '%12;', '=demo', '%-1', ' %1', '%1\n', '%1 %2', '$(id)', '{left}', '%１'];

describe('the pane id check', () => {
  it('accepts a percent sign and digits only', () => {
    expect(isPaneId('%0')).toBe(true);
    expect(isPaneId('%12')).toBe(true);
  });

  it.each(badPaneIds)('refuses %j', (text) => {
    expect(isPaneId(text)).toBe(false);
  });
});

describe('the tmux call that lists the panes', () => {
  it('lists all panes of the server with no pane options', () => {
    expect(allPaneListArgs()).toEqual(['list-panes', '-a', '-F', '#{pane_id}|#{pane_pid}|#{pane_dead}|']);
  });

  it('lists the marks of all panes of the server', () => {
    expect(agentPaneListArgs()).toEqual(['list-panes', '-a', '-F',
      '#{pane_id}|#{pane_pid}|#{pane_dead}|#{session_name}|#{==:#{@node},#{session_name}}|#{@worker}']);
  });

  it('reads only the live panes of a coordinator or a worker', () => {
    expect(parseAgentPanes([
      '%0|4100|0|demo|1|', '%1|4101|0|demo|0|', '%2|4102|0|demo|0|alpha', '%3|4103|1|demo|0|beta', '%4||1|demo|1|',
      '%5|4105|0|demo|0|bad mark', '%6|4106|0|demo|0|a|b', 'text', '',
    ].join('\n'))).toEqual([
      { paneId: '%0', pid: 4100, node: 'demo', worker: null },
      { paneId: '%2', pid: 4102, node: 'demo', worker: 'alpha' },
    ]);
  });

  it('lists every pane of the session, with a separator that no valid field holds', () => {
    expect(paneListArgs('demo')).toEqual([
      'list-panes',
      '-s',
      '-t',
      '=demo:',
      '-F',
      '#{pane_id}|#{pane_pid}|#{pane_dead}|#{@worker}',
    ]);
  });
});

describe('the tmux call that reads one pane', () => {
  it('prints the line of the pane, in the format of the list, for the pane id only', () => {
    expect(argvOf(paneReadArgs('%12'))).toEqual([
      'display-message',
      '-p',
      '-t',
      '%12',
      '#{pane_id}|#{pane_pid}|#{pane_dead}|#{@worker}',
    ]);
  });

  it.each(badPaneIds)('refuses the target %j', (target) => {
    expect(paneReadArgs(target).ok).toBe(false);
  });
});

describe('the answer of tmux for a pane that does not exist', () => {
  it('is the format with every field empty: the pane id is empty', () => {
    expect(paneAbsent('|||\n')).toBe(true);
    expect(paneAbsent('|||0|0|0|0|\n')).toBe(true);
  });

  it('is not the answer for the line of a pane, also when its worker option is empty', () => {
    expect(paneAbsent('%3|4777|0|alpha\n')).toBe(false);
    expect(paneAbsent('%3|4777|0|\n')).toBe(false);
  });

  it('is not the answer for text with no field, because that text is no answer of tmux at all', () => {
    expect(paneAbsent('')).toBe(false);
    expect(paneAbsent('\n')).toBe(false);
    expect(paneAbsent('zzz-odd-output\n')).toBe(false);
  });
});

describe('the tmux call that reads one pane to bind it to a worker', () => {
  it('prints the id, the pid, the end flag, four flags that tmux computes, and the start command last', () => {
    expect(argvOf(paneBindArgs('%12', 'alpha'))).toEqual([
      'display-message',
      '-p',
      '-t',
      '%12',
      '#{pane_id}|#{pane_pid}|#{pane_dead}|#{==:#{@worker},alpha}|#{!=:#{@node},}|#{==:#{@slot},board}|#{==:#{window_name},view}|#{pane_start_command}',
    ]);
  });

  it('never reads the text of a mark that a program in a pane can set: tmux compares it', () => {
    const format = argvOf(paneBindArgs('%12', 'alpha')).at(-1) ?? '';
    expect(format).not.toMatch(/(^|\|)#\{@(worker|node|slot)\}(\||$)/);
  });

  it.each(badPaneIds)('refuses the target %j', (target) => {
    expect(paneBindArgs(target, 'alpha').ok).toBe(false);
  });

  it.each(['', 'a|b', 'a,b', 'a}b', 'a#b', 'a b', 'a\nb', '-x'])('refuses the worker id %j', (workerId) => {
    expect(paneBindArgs('%12', workerId).ok).toBe(false);
  });
});

describe('the pane that the read for the binding gives', () => {
  const START = 'env FACTORY_SESSION=alpha claude --permission-mode auto';
  const line = (flags = '1|0|0|0', start = START, head = '%3|4777|0'): string => `${head}|${flags}|${start}\n`;

  it('gives the pane with its flags and its start command', () => {
    expect(parsePaneBind(line())).toEqual({
      ok: true,
      value: { paneId: '%3', pid: 4777, dead: false, marked: true, node: false, board: false, view: false, startCommand: START },
    });
  });

  it('reads each flag from its own place', () => {
    expect(parsePaneBind(line('0|1|0|0'))).toMatchObject({ ok: true, value: { marked: false, node: true, board: false, view: false } });
    expect(parsePaneBind(line('0|0|1|0'))).toMatchObject({ ok: true, value: { marked: false, node: false, board: true, view: false } });
    expect(parsePaneBind(line('0|0|0|1'))).toMatchObject({ ok: true, value: { view: true } });
    expect(parsePaneBind(line('1|0|0|0', START, '%3|4777|1'))).toMatchObject({ ok: true, value: { dead: true } });
  });

  it('keeps the separator inside the start command: the start command is all that comes after the seventh separator', () => {
    expect(parsePaneBind(line('1|0|0|0', 'a|b|c'))).toMatchObject({ ok: true, value: { startCommand: 'a|b|c' } });
  });

  it('gives an empty start command for a pane that runs the shell', () => {
    expect(parsePaneBind(line('1|0|0|0', ''))).toMatchObject({ ok: true, value: { startCommand: '' } });
  });

  it.each([
    ['no text', ''],
    ['a pane id that is not one', `x3|4777|0|1|0|0|0|${'a'}\n`],
    ['a pid of 0', '%3|0|0|1|0|0|0|a\n'],
    ['a pid with a leading zero', '%3|0477|0|1|0|0|0|a\n'],
    ['a dead pane without a pid', line('1|0|0|0', START, '%3||1')],
    ['an end flag that is not 0 or 1', '%3|4777|2|1|0|0|0|a\n'],
    ['a mark flag that is not 0 or 1', '%3|4777|0|x|0|0|0|a\n'],
    ['a node flag that is not 0 or 1', '%3|4777|0|1|2|0|0|a\n'],
    ['a board flag that is not 0 or 1', '%3|4777|0|1|0|y|0|a\n'],
    ['a view flag that is not 0 or 1', '%3|4777|0|1|0|0|z|a\n'],
    ['too few fields', '%3|4777|0|1|0|0|0\n'],
    ['two lines', `${line()}${line()}`],
    ['text after an empty line', `${line()}\n`],
    ['text that is not a pane line', 'no such pane\n'],
  ])('refuses %s', (_name, text) => {
    expect(parsePaneBind(text).ok).toBe(false);
  });

  it('does not repeat the text of the read in the reason', () => {
    const result = parsePaneBind('%3|4777|0|1|0|0|0|a\nSECRET-TEXT\n');
    if (result.ok) throw new Error('the read should have been refused');
    expect(result.error).not.toContain('SECRET-TEXT');
  });
});

describe('the tmux call that reads the coordinator pane', () => {
  it('prints the id, the pid, the end flag, the node flag that tmux computes, and the start command last', () => {
    expect(coordinatorReadArgs('demo')).toEqual([
      'display-message',
      '-p',
      '-t',
      '=demo:view.{left}',
      '#{pane_id}|#{pane_pid}|#{pane_dead}|#{==:#{@node},demo}|#{pane_start_command}',
    ]);
  });

  it('never reads the text of the node mark that a program in a pane can set: tmux compares it', () => {
    const format = coordinatorReadArgs('demo').at(-1) ?? '';
    expect(format).not.toMatch(/(^|\|)#\{@node\}(\||$)/);
  });

  it('the fake tmux answers with the start command of the coordinator pane of the fixture', () => {
    const { handler } = tmuxHandler({
      sessions: { demo: '/w/node' },
      coordinatorCommands: { demo: ['env', 'FACTORY_SESSION=demo', 'claude', '--add-dir', '/w/node/state dir'] },
    });
    const read = handler({ command: 'tmux', args: coordinatorReadArgs('demo'), cwd: undefined });
    if (!read.ok) throw new Error(read.error.message);
    expect(parseCoordinatorPane(read.value.stdout)).toMatchObject({
      ok: true,
      value: { node: true, dead: false, startCommand: 'env FACTORY_SESSION=demo claude --add-dir "/w/node/state dir"' },
    });
  });

  it('the coordinator pane of a fixture with no command has an empty start command', () => {
    const { handler } = tmuxHandler({ sessions: { demo: '/w/node' } });
    const read = handler({ command: 'tmux', args: coordinatorReadArgs('demo'), cwd: undefined });
    if (!read.ok) throw new Error(read.error.message);
    expect(parseCoordinatorPane(read.value.stdout)).toMatchObject({ ok: true, value: { startCommand: '' } });
  });
});

describe('the coordinator pane that the read gives', () => {
  const START = 'env FACTORY_HOME=/w/node FACTORY_SESSION=demo claude --add-dir /w/node/.factory/state';
  const line = (flags = '0|1', start = START, head = '%3|4777'): string => `${head}|${flags}|${start}\n`;

  it('gives the pane with its flags and its start command', () => {
    expect(parseCoordinatorPane(line())).toEqual({
      ok: true,
      value: { paneId: '%3', pid: 4777, dead: false, node: true, startCommand: START },
    });
  });

  it('reads a dead coordinator pane when tmux omits its pid', () => {
    expect(parseCoordinatorPane(line('1|1', START, '%3|'))).toEqual({
      ok: true,
      value: { paneId: '%3', pid: null, dead: true, node: true, startCommand: START },
    });
  });

  it('refuses a live coordinator pane without a pid', () => {
    expect(parseCoordinatorPane(line('0|1', START, '%3|'))).toEqual({
      ok: false, error: 'the read gives text that is not the line of one pane',
    });
  });

  it('reads the end flag and the node flag from their own places', () => {
    expect(parseCoordinatorPane(line('1|0'))).toMatchObject({ ok: true, value: { dead: true, node: false } });
  });

  it('keeps the separator inside the start command: the start command is all that comes after the fourth separator', () => {
    expect(parseCoordinatorPane(line('0|1', 'a|b|c'))).toMatchObject({ ok: true, value: { startCommand: 'a|b|c' } });
  });

  it('gives an empty start command for a pane that runs the shell', () => {
    expect(parseCoordinatorPane(line('0|1', ''))).toMatchObject({ ok: true, value: { startCommand: '' } });
  });

  it.each([
    ['no text', ''],
    ['a pane id that is not one', 'x3|4777|0|1|a\n'],
    ['a pid of 0', '%3|0|0|1|a\n'],
    ['a pid with a leading zero', '%3|0477|0|1|a\n'],
    ['an end flag that is not 0 or 1', '%3|4777|2|1|a\n'],
    ['a node flag that is not 0 or 1', '%3|4777|0|x|a\n'],
    ['the old line with no start command field', '%3|4777|0|1\n'],
    ['two lines', `${line()}${line()}`],
    ['text after an empty line', `${line()}\n`],
    ['text that is not a pane line', 'no such pane\n'],
  ])('refuses %s', (_name, text) => {
    expect(parseCoordinatorPane(text).ok).toBe(false);
  });

  it('does not repeat the text of the read in the reason', () => {
    const result = parseCoordinatorPane('%3|4777|0|1|a\nSECRET-TEXT\n');
    if (result.ok) throw new Error('the read should have been refused');
    expect(result.error).not.toContain('SECRET-TEXT');
  });
});

describe('the tmux call that ends a pane', () => {
  it('names the pane by its id', () => {
    expect(argvOf(killPaneArgs('%12'))).toEqual(['kill-pane', '-t', '%12']);
  });

  it.each(badPaneIds)('refuses the target %j', (target) => {
    expect(killPaneArgs(target).ok).toBe(false);
  });
});

describe('the tmux call that respawns a pane', () => {
  const cwd = '/w/node dir;';
  const words = ['env', 'claude', '--resume', 'owned-id', 'Continue here;'];

  it('targets the pane by id and gives each launch word to tmux without force or environment flags', () => {
    expect(argvOf(respawnPaneArgs('%12', cwd, words))).toEqual([
      'respawn-pane', '-t', '%12', '-c', '/w/node dir\\;', '--', 'env', 'claude', '--resume', 'owned-id', 'Continue here\\;',
    ]);
  });

  it.each([{ words: [] }, { words: ['claude'] }, { words: ['', 'arg'] }])(
    'refuses words that cannot start a program directly: $words', ({ words }) => {
      expect(respawnPaneArgs('%12', cwd, words)).toEqual({
        ok: false, error: 'the tmux call refuses a respawn without a program and at least one argument',
      });
    },
  );

  it.each(badPaneIds)('refuses a target that is not a pane id: %j', (target) => {
    expect(respawnPaneArgs(target, cwd, words)).toEqual({
      ok: false, error: 'the tmux call refuses a pane id that is not a percent sign and digits',
    });
  });
});

describe('the tmux call that starts a worker pane', () => {
  it('splits the workers window, starts in the folder, and prints the id of the new pane', () => {
    expect(
      argvOf(splitWorkerPaneArgs({ id: 'demo', cwd: '/w/node/work-copies/a', command: ['env', 'claude', '--add-dir', '/w/web'] })),
    ).toEqual([
      'split-window',
      '-d',
      '-P',
      '-F',
      '#{pane_id}',
      '-t',
      '=demo:workers',
      '-c',
      '/w/node/work-copies/a',
      '--',
      'env',
      'claude',
      '--add-dir',
      '/w/web',
    ]);
  });

  it('keeps a folder or an argument that ends in a semicolon as one word', () => {
    const argv = argvOf(splitWorkerPaneArgs({ id: 'demo', cwd: '/w/a;', command: ['claude', '/w/b;'] }));
    expect(argv).toContain('/w/a\\;');
    expect(argv.at(-1)).toBe('/w/b\\;');
    expect(argv).not.toContain(';');
  });

  it('refuses an empty command, because tmux would start a shell and no worker', () => {
    expect(splitWorkerPaneArgs({ id: 'demo', cwd: '/w/a', command: [] }).ok).toBe(false);
  });
});

describe('the tmux call that sets a pane option', () => {
  it('sets the option on the pane by its id', () => {
    expect(argvOf(setPaneOptionArgs('%7', '@worker', 'alpha'))).toEqual(['set-option', '-p', '-t', '%7', '@worker', 'alpha']);
  });

  it('keeps a value that ends in a semicolon as one word, and a value that starts with a dash as a value', () => {
    expect(argvOf(setPaneOptionArgs('%7', '@slot', 'a;')).at(-1)).toBe('a\\;');
    expect(argvOf(setPaneOptionArgs('%7', '@slot', '-x')).slice(-2)).toEqual(['@slot', '-x']);
  });

  it.each(badPaneIds)('refuses the target %j', (target) => {
    expect(setPaneOptionArgs(target, '@worker', 'alpha').ok).toBe(false);
  });

  it.each(['remain-on-exit', '-g', '@', '@Worker', '@a b', '@a;', '', '@1x'])('refuses the option name %j', (name) => {
    expect(setPaneOptionArgs('%7', name, 'on').ok).toBe(false);
  });
});

describe('the tmux call that unsets a pane option', () => {
  it('unsets the option of the pane by its id', () => {
    expect(argvOf(unsetPaneOptionArgs('%7', '@slot_summon'))).toEqual(['set-option', '-p', '-u', '-t', '%7', '@slot_summon']);
  });

  it.each(badPaneIds)('refuses the target %j', (target) => {
    expect(unsetPaneOptionArgs(target, '@slot_summon').ok).toBe(false);
  });

  it.each(['remain-on-exit', '-g', '@', '@Worker', '@a b', '', '@1x'])('refuses the option name %j', (name) => {
    expect(unsetPaneOptionArgs('%7', name).ok).toBe(false);
  });
});

describe('the tmux call that swaps two panes', () => {
  it('names both panes by their ids, and keeps the focus where it is (-d)', () => {
    expect(argvOf(swapPaneArgs('%3', '%9'))).toEqual(['swap-pane', '-d', '-s', '%3', '-t', '%9']);
  });

  it.each(badPaneIds)('refuses the source %j', (source) => {
    expect(swapPaneArgs(source, '%9').ok).toBe(false);
  });

  it.each(badPaneIds)('refuses the target %j', (target) => {
    expect(swapPaneArgs('%3', target).ok).toBe(false);
  });
});

describe('the tmux call that joins a pane next to another pane', () => {
  it('names both panes by their ids, puts the pane to the right, and keeps the focus where it is', () => {
    expect(argvOf(joinPaneArgs('%1', '%0'))).toEqual(['join-pane', '-d', '-h', '-s', '%1', '-t', '%0']);
  });

  it.each(badPaneIds)('refuses the pane %j', (pane) => {
    expect(joinPaneArgs(pane, '%0').ok).toBe(false);
  });

  it.each(badPaneIds)('refuses the pane to join to %j', (beside) => {
    expect(joinPaneArgs('%1', beside).ok).toBe(false);
  });
});

describe('the tmux call that runs a command in the background', () => {
  it('gives the text as one word', () => {
    expect(argvOf(runShellBackgroundArgs('sleep 900 && tmux swap-pane -s %3 -t %9'))).toEqual([
      'run-shell',
      '-b',
      'sleep 900 && tmux swap-pane -s %3 -t %9',
    ]);
  });

  it('keeps a text that ends in a semicolon as one word', () => {
    expect(argvOf(runShellBackgroundArgs('sleep 1;')).at(-1)).toBe('sleep 1\\;');
  });

  it.each(['', 'a\nb', 'a\u0000b', 'a\rb', 'x'.repeat(1025)])('refuses the text %j', (text) => {
    expect(runShellBackgroundArgs(text).ok).toBe(false);
  });
});

describe('the tmux calls that are joined into one chain', () => {
  it('puts the separator word between two commands, and not before the first or after the last', () => {
    expect(chainedArgs([['kill-pane', '-t', '%1'], ['select-pane', '-t', '%2']])).toEqual([
      'kill-pane', '-t', '%1', ';', 'select-pane', '-t', '%2',
    ]);
  });

  it('keeps one command as it is, and an empty list as an empty list', () => {
    expect(chainedArgs([['kill-pane', '-t', '%1']])).toEqual(['kill-pane', '-t', '%1']);
    expect(chainedArgs([])).toEqual([]);
  });

  it('keeps a word that ends in a semicolon as one word, so that only the separator ends a command', () => {
    expect(chainedArgs([['new-window', '-c', '/w/a;'], ['kill-pane']])).toEqual(['new-window', '-c', '/w/a\\;', ';', 'kill-pane']);
  });
});

describe('the tmux call that prints the screen of a pane', () => {
  it('prints the visible text of the pane, to the standard output', () => {
    expect(argvOf(capturePaneArgs('%7'))).toEqual(['capture-pane', '-p', '-t', '%7']);
  });

  it.each(badPaneIds)('refuses the target %j, which is not a pane id', (text) => {
    expect(capturePaneArgs(text).ok).toBe(false);
  });
});

describe('the tmux call that asks if a pane is in a mode', () => {
  it('prints the mode flag of the pane, to the standard output', () => {
    expect(argvOf(paneModeArgs('%7'))).toEqual(['display-message', '-p', '-t', '%7', '#{pane_in_mode}']);
  });

  it.each(badPaneIds)('refuses the target %j, which is not a pane id', (text) => {
    expect(paneModeArgs(text).ok).toBe(false);
  });

  it.each([
    ['0\n', 'none'],
    ['1\n', 'active'],
    ['2\n', 'unknown'],
    ['\n', 'absent'],
    ['', 'absent'],
  ] as const)('reads the answer %j as %s', (text, mode) => {
    expect(parsePaneMode(text)).toBe(mode);
  });
});

describe('the tmux call that makes a window', () => {
  it('makes the window in the background, in the folder', () => {
    expect(argvOf(newWindowArgs('demo', 'workers', '/w/node/coordinator'))).toEqual([
      'new-window',
      '-d',
      '-t',
      '=demo:',
      '-n',
      'workers',
      '-c',
      '/w/node/coordinator',
    ]);
  });

  it('is the call that the start steps use for the workers window', () => {
    const steps = stepsFrom({
      id: 'demo',
      home: '/w/node',
      coordinatorDir: '/w/node/coordinator',
      launch: ['claude'],
      program: ['/opt/bin/node', '/opt/lib/factory.js'],
    });
    expect(steps.at(-1)).toEqual(argvOf(newWindowArgs('demo', 'workers', '/w/node/coordinator')));
  });
});

describe('the tmux calls for the refresh runner window', () => {
  const request = {
    id: 'demo', cwd: '/w/node dir', path: '/opt/my tools:/bin;',
    command: ['/opt/my node/bin/node', '/opt/$HOME/factory.js', 'refresh', '--home', '/w/node dir'],
  };

  it('starts the runner detached with a window-local PATH and prints its pane id', () => {
    const args = argvOf(runnerWindowArgs(request));
    expect(args).toEqual([
      'new-window', '-d', '-P', '-F', '#{pane_id}', '-t', '=demo:', '-n', 'refresh',
      '-c', request.cwd, '-e', 'PATH=/opt/my tools:/bin\\;', '--', ...request.command,
    ]);
    const { handler, log } = tmuxHandler({ sessions: { demo: '/w/node', other: '/w/other' } });
    const reply = handler({ command: 'tmux', args, cwd: undefined });
    expect(reply).toMatchObject({ ok: true, value: { exitCode: 0, stdout: '%6\n' } });
    expect(log.panes().at(-1)).toMatchObject({ id: '%6', session: 'demo', window: 'refresh', cwd: request.cwd, command: request.command });
  });

  it.each([{ command: [] }, { command: ['factory refresh'] }, { command: ['', 'refresh'] }])(
    'refuses a command that cannot start a runner directly: $command', ({ command }) => {
      expect(runnerWindowArgs({ ...request, command })).toEqual({
        ok: false, error: 'the tmux call refuses a runner window without a program and at least one argument',
      });
    },
  );

  it.each(['\n', '\u0000', '\t', '\u007f', '\u0085'])('refuses a PATH with the control character %j', (character) => {
    expect(runnerWindowArgs({ ...request, path: `${request.path}${character}` })).toEqual({
      ok: false, error: 'the tmux call refuses a runner PATH with a control character',
    });
  });

  it('turns off remain-on-exit only in the window of the printed pane id', () => {
    expect(argvOf(runnerWindowExitArgs('%6'))).toEqual(['set-option', '-w', '-t', '%6', 'remain-on-exit', 'off']);
  });

  it('refuses a window name in place of a pane id for the option', () => {
    expect(runnerWindowExitArgs('=demo:refresh')).toEqual({
      ok: false, error: 'the tmux call refuses a pane id that is not a percent sign and digits',
    });
  });
});

describe('the coordinator launch words', () => {
  const home = '/w/node';
  const resumeId = '12345678-1234-4234-8234-123456789abc';
  const config = sampleConfig();

  it('passes the resume prompt as one word before the state and present project folders', async () => {
    const deps = createFakeDeps({ env: { PATH: '/opt/my tools:/bin' } });
    deps.seedDir(`${home}/web`);
    const result = await coordinatorLaunchWords(deps, { home, config, proxyBaseUrl: null, resumeId, prompt: refreshText.continue });
    expect(result).toMatchObject({ ok: true, value: expect.arrayContaining(['PATH=/opt/my tools:/bin', 'FACTORY_SESSION=demo']) });
    if (result.ok) expect(result.value.slice(result.value.indexOf('--resume'))).toEqual([
      '--resume', resumeId, '--name', 'demo', refreshText.continue, '--add-dir', `${home}/.factory`, '--add-dir', `${home}/web`,
    ]);
  });

  it('refuses a prompt that reads as a flag', async () => {
    const deps = createFakeDeps();
    deps.seedDir(`${home}/web`);
    const result = await coordinatorLaunchWords(deps, { home, config, proxyBaseUrl: null, resumeId, prompt: '--flag' });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('refuses a prompt') } });
  });
});

describe('the start call of the board pane', () => {
  const COORDINATOR = '/w/node/coordinator';
  /** A program path with a space and a dollar sign, as a node install can have. */
  const PROGRAM = ['/opt/my node/bin/node', '/opt/$HOME/lib/factory.js'] as const;
  const wordsAfterSeparator = (home: string): readonly string[] => [...PROGRAM, 'item', 'list', '--follow', '--home', home];
  const stepsOf = (home: string): readonly TmuxArgs[] =>
    stepsFrom({ id: 'demo', home, coordinatorDir: COORDINATOR, launch: ['claude'], program: PROGRAM });
  const splitOf = (home: string): TmuxArgs => stepsOf(home).find((step) => step[0] === 'split-window') ?? [];

  it.each(['/w/node', '/w/my node', '/w/$HOME/node', '/w/$(id) `x` "y"/node', "/w/it's/node", '/w/a;b/node'])(
    'gives the pane the program words and then item list --follow --home with the home as separate words after the separator: %j',
    (home) => {
      expect(splitOf(home)).toEqual(['split-window', '-d', '-h', '-t', '=demo:view', '-c', COORDINATOR, '--', ...wordsAfterSeparator(home)]);
    },
  );

  it('keeps a home that ends in a semicolon as one word', () => {
    const split = splitOf('/w/node;');
    expect(split.slice(split.indexOf('--') + 1)).toEqual([...PROGRAM, 'item', 'list', '--follow', '--home', '/w/node\\;']);
  });

  it('starts the board pane of a session with exactly those words as its program', () => {
    const home = '/w/my $HOME node';
    const { handler, log } = tmuxHandler({ sessions: {} });
    for (const step of stepsOf(home)) expect(handler({ command: 'tmux', args: step, cwd: undefined }).ok).toBe(true);
    const board = log.panes().find((pane) => pane.options['@slot'] === 'board');
    expect(board?.command).toEqual(wordsAfterSeparator(home));
    expect(board?.cwd).toBe(COORDINATOR);
  });

  it('gives the other panes the programs that they had', () => {
    const { handler, log } = tmuxHandler({ sessions: {} });
    for (const step of stepsOf('/w/node')) handler({ command: 'tmux', args: step, cwd: undefined });
    expect(log.panes().map((pane) => `${pane.window} ${pane.command.join(' ')}`)).toEqual([
      'view claude',
      `view ${wordsAfterSeparator('/w/node').join(' ')}`,
      'workers ',
    ]);
  });
});

describe('the tmux call that tiles the workers window', () => {
  it('names the window by its session and its name', () => {
    expect(tileWorkersArgs('demo')).toEqual(['select-layout', '-t', '=demo:workers', 'tiled']);
  });
});

describe('the tmux call that lists the slot marks', () => {
  it('lists every pane, with the window name last because it is free text', () => {
    expect(slotListArgs('demo')).toEqual([
      'list-panes',
      '-s',
      '-t',
      '=demo:',
      '-F',
      '#{pane_id}|#{@slot}|#{@slot_summon}|#{window_name}',
    ]);
  });
});

const TOKEN = '0123456789abcdef0123456789abcdef';
const OTHER_TOKEN = 'fedcba9876543210fedcba9876543210';

describe('the slot list', () => {
  it('reads the pane, the window, the board mark and the text of the summon mark of each line', () => {
    expect(parseSlotList(`%4|||view\n%5|board||view\n%6|||workers\n`)).toEqual({
      ok: true,
      value: [
        { paneId: '%4', window: 'view', board: false, summonText: '' },
        { paneId: '%5', window: 'view', board: true, summonText: '' },
        { paneId: '%6', window: 'workers', board: false, summonText: '' },
      ],
    });
  });

  it('keeps the text of the summon mark of the board pane', () => {
    const rows = parseSlotList(`%5|board|%3:${TOKEN}|workers\n`);
    expect(rows.ok && rows.value[0]?.summonText).toBe(`%3:${TOKEN}`);
  });

  it('reads a window name with the separator in it as one name', () => {
    const rows = parseSlotList('%4|||a|b|c\n');
    expect(rows.ok && rows.value[0]?.window).toBe('a|b|c');
  });

  it('reads a pane whose mark is any other text as a pane that is not the board', () => {
    const rows = parseSlotList('%4|bord||view\n%5|BOARD||view\n');
    expect(rows.ok && rows.value.map((row) => row.board)).toEqual([false, false]);
  });

  it('reads an empty text as no pane', () => {
    expect(parseSlotList('')).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['a line with too few fields', '%4||view\n'],
    ['a bad pane id', '4|||view\n'],
    ['a pane id with a letter', '%4a|||view\n'],
    ['an empty line in the list', '%4|||view\n\n%5|||view\n'],
    ['the same pane twice', '%4|||view\n%4|||workers\n'],
  ])('refuses the whole list for %s, and names the line and no text', (_what, text) => {
    const rows = parseSlotList(text);
    expect(rows.ok).toBe(false);
    expect(!rows.ok && rows.error).toMatch(/^line \d+ of the slot list/);
    expect(!rows.ok && rows.error).not.toContain('view');
  });
});

describe('the summon mark', () => {
  it('is the pane id, a colon and the token', () => {
    expect(summonMarkText('%3', TOKEN)).toEqual({ ok: true, value: `%3:${TOKEN}` });
  });

  it.each(badPaneIds)('refuses the pane %j', (pane) => {
    expect(summonMarkText(pane, TOKEN).ok).toBe(false);
  });

  it.each(['', 'abc', TOKEN.toUpperCase(), `${TOKEN}0`, TOKEN.slice(1), `${TOKEN.slice(1)}g`, `${TOKEN.slice(1)};`, ` ${TOKEN.slice(1)}`])(
    'refuses the token %j',
    (token) => {
      expect(summonMarkText('%3', token).ok).toBe(false);
    },
  );

  it('reads the mark back, and reads an empty text as no mark', () => {
    expect(parseSummonMark(`%3:${TOKEN}`)).toEqual({ ok: true, value: { pane: '%3', token: TOKEN } });
    expect(parseSummonMark('')).toEqual({ ok: true, value: null });
  });

  it.each(['%3', `3:${TOKEN}`, `%3:${TOKEN.toUpperCase()}`, `%3:${TOKEN}\n`, `%3:${TOKEN}:%4`, `%3: ${TOKEN}`, 'board'])(
    'refuses to read the text %j',
    (text) => {
      expect(parseSummonMark(text).ok).toBe(false);
    },
  );
});

describe('the tmux call that swaps the pane back after a time', () => {
  const input = { seconds: 900, board: '%5', pane: '%3', token: TOKEN };
  const TEXT =
    `sleep 900; tmux if-shell -F -t %5 '##{==:##{@slot_summon},%3:${TOKEN}}' ` +
    `'swap-pane -d -s %3 -t %5 ; set-option -p -u -t %5 @slot_summon'; true`;

  it('runs one shell text in the background: the wait, then a tmux command that checks the token', () => {
    expect(argvOf(summonTimerArgs(input))).toEqual(['run-shell', '-b', TEXT]);
  });

  it('ends the shell text with true, so that a failed tmux call shows no error screen in the pane of the caller', () => {
    expect(argvOf(summonTimerArgs(input)).at(-1)?.endsWith("'; true")).toBe(true);
  });

  it('escapes every hash sign, because run-shell expands the formats of its text before the shell runs it', () => {
    const text = argvOf(summonTimerArgs(input)).at(-1) ?? '';
    // Every hash sign is one half of the pair `##`, which run-shell turns into one hash sign. So no format is expanded at the
    // start of the timer, and if-shell reads the summon mark of the board pane at the end of the wait.
    expect(text.replaceAll('##', '')).not.toContain('#');
  });

  it('holds only digits, the token, pane ids and the fixed words of the restore', () => {
    const text = argvOf(summonTimerArgs(input)).at(-1) ?? '';
    expect(text).toMatch(/^[A-Za-z0-9 %#{}=:,@;'_-]+$/);
    // Take out every variable part: the digits of the wait, the token and the pane ids. Only the fixed words stay.
    const fixed = text.replace(TOKEN, 'TOKEN').replace(/%[0-9]+/g, 'PANE').replace(/^sleep [0-9]+/, 'sleep SECONDS');
    expect(fixed).toBe(
      "sleep SECONDS; tmux if-shell -F -t PANE '##{==:##{@slot_summon},PANE:TOKEN}' 'swap-pane -d -s PANE -t PANE ; set-option -p -u -t PANE @slot_summon'; true",
    );
  });

  it('takes the wait in seconds at the bounds of a summon, 1 second to 2 hours', () => {
    expect(argvOf(summonTimerArgs({ ...input, seconds: 1 })).at(-1)).toContain('sleep 1;');
    expect(argvOf(summonTimerArgs({ ...input, seconds: 7200 })).at(-1)).toContain('sleep 7200;');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 7201, 86_400])('refuses the wait %s', (seconds) => {
    expect(summonTimerArgs({ ...input, seconds }).ok).toBe(false);
  });

  it.each(badPaneIds)('refuses the board pane %j', (board) => {
    expect(summonTimerArgs({ ...input, board }).ok).toBe(false);
  });

  it.each(badPaneIds)('refuses the summoned pane %j', (pane) => {
    expect(summonTimerArgs({ ...input, pane }).ok).toBe(false);
  });

  it.each(['', TOKEN.toUpperCase(), `${TOKEN}0`, `${TOKEN.slice(1)}'`, `${TOKEN.slice(2)}; id`, `${TOKEN.slice(2)}$(`])(
    'refuses the token %j',
    (token) => {
      expect(summonTimerArgs({ ...input, token }).ok).toBe(false);
    },
  );

  it('gives a text with another token for another token', () => {
    expect(argvOf(summonTimerArgs({ ...input, token: OTHER_TOKEN })).at(-1)).toContain(`%3:${OTHER_TOKEN}`);
  });
});

describe('the pane list', () => {
  it('reads one row for each line', () => {
    const rows = parsePaneList('%0|4101|0|\n%1|4102|0|\n%5|4210|1|alpha\n');
    expect(rows).toEqual({
      ok: true,
      value: [
        { paneId: '%0', pid: 4101, dead: false, worker: null },
        { paneId: '%1', pid: 4102, dead: false, worker: null },
        { paneId: '%5', pid: 4210, dead: true, worker: 'alpha' },
      ],
    });
  });

  it.each([parsePaneList, parsePaneListSoft])('keeps a dead board without a pid beside a live worker (%s)', (parse) => {
    expect(parse('%1||1|\n%5|4210|0|alpha\n')).toEqual({
      ok: true,
      value: [
        { paneId: '%1', pid: null, dead: true, worker: null },
        { paneId: '%5', pid: 4210, dead: false, worker: 'alpha' },
      ],
    });
  });

  it('reads a list with no final newline, and an empty list', () => {
    expect(parsePaneList('%5|4210|0|a-1.b_2')).toEqual({
      ok: true,
      value: [{ paneId: '%5', pid: 4210, dead: false, worker: 'a-1.b_2' }],
    });
    expect(parsePaneList('')).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['too few fields', '%0|4101|0'],
    ['too many fields', '%0|4101|0|a|b'],
    ['no pane id', '|4101|0|a'],
    ['a pane id with no percent sign', '0|4101|0|a'],
    ['a pane id with a letter', '%x|4101|0|a'],
    ['a pid with a letter', '%0|41a1|0|a'],
    ['a negative pid', '%0|-5|0|a'],
    ['an empty pid', '%0||0|a'],
    ['a pid of 0, which names a process group', '%0|0|0|a'],
    ['a pid with a leading zero', '%0|0412|0|a'],
    ['a pid that is too long', '%0|12345678901|0|a'],
    ['a dead flag of 2', '%0|4101|2|a'],
    ['an empty dead flag', '%0|4101||a'],
    ['a worker with a space', '%0|4101|0|a b'],
    ['a worker that starts with a dash', '%0|4101|0|-a'],
    ['a worker that is too long', `%0|4101|0|${'a'.repeat(101)}`],
    ['a carriage return', '%0|4101|0|a\r'],
    ['a worker with a shell character', '%0|4101|0|a$(x)'],
  ])('refuses %s', (_name, line) => {
    expect(parsePaneList(line).ok).toBe(false);
  });

  it('refuses the whole list when one line is malformed, and names the line number but not the text', () => {
    const result = parsePaneList('%0|4101|0|\n%1|4102|0|secret value\n%2|4103|0|\n');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('line 2');
      expect(result.error).not.toContain('secret');
    }
  });

  it('refuses an empty line inside the list', () => {
    const result = parsePaneList('%0|4101|0|\n\n%1|4102|0|\n');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('line 2');
  });
});

describe('the pane list with a soft check of the worker mark', () => {
  it('reads the same rows as the strict reader for a list of valid lines', () => {
    const text = '%0|4101|0|\n%1|4102|0|\n%5|4210|1|alpha\n';
    expect(parsePaneListSoft(text)).toEqual(parsePaneList(text));
    expect(parsePaneListSoft('')).toEqual({ ok: true, value: [] });
  });

  it.each([
    ['a space', 'a b'],
    ['a leading dash', '-a'],
    ['a shell character', 'a$(x)'],
    ['the separator', 'a|b'],
    ['a trailing separator', 'a|'],
    ['too many characters', 'a'.repeat(101)],
    ['a carriage return', 'a\r'],
  ])('keeps the row of a pane whose worker mark has %s, and treats the pane as no worker', (_name, mark) => {
    expect(parsePaneListSoft(`%0|4101|0|\n%5|4210|0|${mark}\n%6|4211|1|beta\n`)).toEqual({
      ok: true,
      value: [
        { paneId: '%0', pid: 4101, dead: false, worker: null },
        { paneId: '%5', pid: 4210, dead: false, worker: null },
        { paneId: '%6', pid: 4211, dead: true, worker: 'beta' },
      ],
    });
    expect(parsePaneList(`%5|4210|0|${mark}`).ok).toBe(false);
  });

  it.each([
    ['too few fields', '%0|4101|0'],
    ['no pane id', '|4101|0|a'],
    ['a pane id with a letter', '%x|4101|0|a'],
    ['a pid with a letter', '%0|41a1|0|a'],
    ['a live pane without a pid', '%0||0|a'],
    ['a dead pane with a pid of 0', '%0|0|1|a'],
    ['a pid of 0, which names a process group', '%0|0|0|a'],
    ['a pid with a leading zero', '%0|0412|0|a'],
    ['a dead flag of 2', '%0|4101|2|a'],
    ['an empty dead flag', '%0|4101||a'],
  ])('still refuses the whole list for %s', (_name, line) => {
    const result = parsePaneListSoft(`%1|4102|0|\n${line}\n`);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('line 2');
  });

  it('refuses an empty line inside the list, and names the line number but not the text', () => {
    const result = parsePaneListSoft('%0|4101|0|\n\n%1|4102|0|secret value\n');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('line 2');
      expect(result.error).not.toContain('secret');
    }
  });
});
