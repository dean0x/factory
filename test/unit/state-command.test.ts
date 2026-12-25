import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/run.js';
import { dirs } from '../../src/names.js';
import { exited, type RunCall } from '../helpers/fake-deps.js';
import { withoutStateWords } from '../helpers/git-fake.js';
import { LISTED_HOME, listedNode, seedListedNode } from '../helpers/listed-node.js';
import { sampleConfig } from '../helpers/sample-config.js';
import { captureSink } from '../helpers/sink.js';

describe('the state repair command and its home', () => {
  const PEER_HOME = '/h/peer';
  const local = sampleConfig();
  const hosted = {
    ...local,
    core: { ...local.core, tracker: { kind: 'github' as const, items: 'acme/items', decisions: 'acme/decisions', watch_interval: '5m' } },
  };
  const run = (call: RunCall) => call.args.includes('check-attr')
    ? exited(0, (call.input ?? '').split('\0').filter(Boolean).map((path) => `${path}\0filter\0unspecified\0`).join(''))
    // The state repo has no commit yet.
    : exited(withoutStateWords(call.args).includes('rev-parse') && call.args.includes('HEAD') ? 1 : 0);

  it.each([
    { tracker: 'local', here: hosted, there: local },
    { tracker: 'github', here: local, there: hosted },
  ])('works on the folder that --home names, with the tracker $tracker', async ({ here, there }) => {
    const deps = listedNode({ cwd: `${LISTED_HOME}/${dirs.state}`, run }, { config: here });
    seedListedNode(deps, PEER_HOME, { config: { ...there, core: { ...there.core, node: { ...there.core.node, id: 'peer' } } } });
    deps.seedDir(`${PEER_HOME}/${dirs.state}/.git`);
    const before = [...deps.files];
    const sink = captureSink();
    expect(await runCli(['state', 'repair', '--home', PEER_HOME, '--json'], deps, sink), sink.errors.join('')).toBe(0);
    expect(JSON.parse(sink.out.join(''))).toMatchObject({ schema: 'factory.state-repair/v1' });
    expect([...deps.files]).toEqual(before);
  });
});
