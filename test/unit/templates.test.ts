import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseBlocks, renderBlock, verifyBlock } from '../../src/blocks/managed.js';
import { dirs, templateValues, values } from '../../src/names.js';
import { recipes } from '../../src/recipes/index.js';
import {
  blockInputOf,
  blockTemplatesFor,
  fileTemplates,
  roleBlockRenames,
  workerFileTemplatesFor,
} from '../../src/templates/index.js';
import { coordinatorValuesFor, fillTemplate, workerValuesFor } from '../../src/templates/fill.js';
import type { BlockTemplate } from '../../src/templates/types.js';
import { allBlocks, blockInput, layer1Blocks, layer2Blocks, softwareRecipe } from '../helpers/blocks.js';
import { denyMatches } from '../helpers/deny-list.js';
import { GONE_COMMAND } from '../helpers/gone-commands.js';
import { sampleConfig } from '../helpers/sample-config.js';

const texts: readonly (readonly [string, string])[] = [
  ...allBlocks.map((template) => [`block ${template.name}`, template.body] as const),
  ...Object.entries(fileTemplates).map(([name, text]) => [`file ${name}`, text] as const),
];

const bodyIn = (blocks: readonly BlockTemplate[], name: string): string => blocks.find((block) => block.name === name)?.body ?? '';

/** The part of a text under the heading `## <heading>`. */
const sectionOf = (text: string, heading: string): string =>
  text.split('\n## ').find((part) => part.startsWith(`${heading}\n`)) ?? '';

it('names the version of each block in the docs', () => {
  const docs = (name: string) => readFileSync(join(__dirname, '../../docs', name), 'utf8').split('\n');
  const blocks = [...layer1Blocks, ...layer2Blocks];
  const versions = [...new Set(blocks.map(({ name, version }) => `\`${name}\` ${version}`))].sort();
  for (const [file, start] of [['commands.md', 'The block versions are '], ['design.md', '- **Block versions.** ']] as const) {
    const line = docs(file).find((text) => text.startsWith(start)) ?? '';
    expect([...line.matchAll(/`[a-z-]+` \d+/g)].map(([text]) => text).sort(), file).toEqual(versions);
  }
  const worker = blocks.find(({ name }) => name === 'worker');
  expect(docs('token-budget.md').join('\n')).toContain(`software worker block (version ${worker?.version})`);
});

// A change of a text needs a new version of its block. This test fails until both change here.
it('keeps the text and the version of each block', () => {
  const pins = [layer1Blocks, layer2Blocks].map((blocks) => blocks.filter(({ name }) => !name.startsWith('setup'))
    .map(({ name, version, target, body }) => [name, version, target, createHash('sha256').update(body).digest('hex')]));
  expect(pins).toEqual([
    [
      ['coordinator', 16, 'claudeFile', '16c2ff5fcce07383efb23e4c756a102d8fcf721587eb27c24f5d5275f70f17f6'],
      ['context', 5, 'claudeFile', '4cbbe96eb69e6e9b4fa440a71c1e7e3d14917507cedbaffd9278a0eaed9b8d61'],
      ['worker', 12, 'workerFile', '85be764105fb4001281b73907e9a4ae1fccba805e93a5347d9b3107998be5550'],
      ['worker-context', 5, 'workerFile', '81e1093b4e19002fc2853acc4aee6e1f9d37052d51d2c6abe58a8d0460b289c8'],
    ],
    [
      ['manager', 8, 'claudeFile', '7d47cd6f745aee313cd217e1f86b3d5895eff804361bd87e773fe12cd032081d'],
      ['context', 5, 'claudeFile', '4cbbe96eb69e6e9b4fa440a71c1e7e3d14917507cedbaffd9278a0eaed9b8d61'],
      ['worker', 12, 'workerFile', 'de11bcc7f6c78fee8ee7f7117c231357a837c2619bafcc353d0bb9084d20df70'],
      ['worker-context', 5, 'workerFile', '81e1093b4e19002fc2853acc4aee6e1f9d37052d51d2c6abe58a8d0460b289c8'],
    ],
  ]);
});

const MAX_WORDS_PER_SENTENCE = 25;

/** The prose sentences of a Markdown text: no code fences, no tables, no headings. */
const sentencesOf = (text: string): string[] => {
  const sentences: string[] = [];
  let inFence = false;
  for (const raw of text.split('\n')) {
    if (raw.startsWith('```')) {
      inFence = !inFence;
    } else if (!inFence && !raw.startsWith('|') && !raw.startsWith('#')) {
      const line = raw
        .replace(/^\s*(?:[-*]|\d+\.)\s+/, '')
        .replace(/`[^`]*`/g, 'X')
        .replace(/\*\*/g, '');
      sentences.push(...line.split(/[.!?;:]\s+|[.!?;:]$/).filter((part) => part.trim() !== ''));
    }
  }
  return sentences;
};

describe.each(texts)('template %s', (_name, text) => {
  it('holds none of the denied words', () => {
    expect(denyMatches(text)).toEqual([]);
  });

  it('has no contractions', () => {
    expect(text.match(/\b\w+n't\b|\b\w+'(?:ll|re|ve|d|s|m)\b/gi) ?? []).toEqual([]);
  });

  it('has no word in -ing form, except in a heading', () => {
    const prose = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '').replace(/^#.*$/gm, '');
    expect(prose.match(/\b[a-z]+ing\b/gi) ?? []).toEqual([]);
  });

  it('has short sentences', () => {
    const long = sentencesOf(text).filter((sentence) => sentence.trim().split(/\s+/).length > MAX_WORDS_PER_SENTENCE);
    expect(long).toEqual([]);
  });

  it('has no trailing blank line problems', () => {
    expect(text.includes('\r')).toBe(false);
  });

  it('leaves no placeholder', () => {
    expect(text.match(/\{\{[^}]*\}\}/g) ?? []).toEqual([]);
  });
});

describe('the deny list: workflow triage words', () => {
  it.each(['FIX_NOW', 'ESCALATED', 'CHANGES REQUESTED'])('matches %s', (word) => {
    expect(denyMatches(`The item is ${word} until the owner answers.`)).toEqual(['workflow triage word']);
    expect(denyMatches(word)).toEqual(['workflow triage word']);
  });

  it.each(['fix_now', 'escalated', 'Changes requested', 'FIX_NOWHERE', 'DEESCALATED', 'CHANGES REQUESTEDLY'])(
    'does not match %s',
    (word) => {
      expect(denyMatches(`The item is ${word} until the owner answers.`)).toEqual([]);
    },
  );
});

describe('the deny list: the texts about a merge', () => {
  /** A paragraph, a table row and a list item are each one line in these files. */
  it.each(['docs/commands.md', 'docs/design.md', 'docs/roadmap-v2.md', 'docs/intent-trace.md'])(
    'finds no denied word in the parts of %s about a merge',
    (path) => {
      const lines = readFileSync(join(__dirname, '..', '..', path), 'utf8').split('\n');
      const parts = lines.filter((line) => /merges an owner edit|merge base|clean merge|\.factory\/merge/i.test(line));
      expect(parts.length).toBeGreaterThan(0);
      expect(parts.filter((line) => denyMatches(line).length > 0)).toEqual([]);
    },
  );
});

const summary = (blocks: readonly { name: string; version: number; target: string }[]) =>
  blocks.map(({ name, version, target }) => [name, version, target]);

describe('block templates', () => {
  it('gives layer 1 the coordinator and worker blocks with their versions and targets', () => {
    expect(summary(blockTemplatesFor(blockInput(1)))).toEqual([
      ['coordinator', 16, 'claudeFile'],
      ['context', 5, 'claudeFile'],
      ['worker', 12, 'workerFile'],
      ['worker-context', 5, 'workerFile'],
    ]);
  });

  it('gives layer 2 the manager and worker blocks with their versions and targets', () => {
    expect(summary(blockTemplatesFor(blockInput(2)))).toEqual([
      ['manager', 8, 'claudeFile'],
      ['context', 5, 'claudeFile'],
      ['worker', 12, 'workerFile'],
      ['worker-context', 5, 'workerFile'],
    ]);
  });

  it.each([3, 4, 16])('gives layer %i the context and worker blocks without a home role block', (layer) => {
    expect(summary(blockTemplatesFor(blockInput(layer)))).toEqual([
      ['context', 5, 'claudeFile'],
      ['worker', 12, 'workerFile'],
      ['worker-context', 5, 'workerFile'],
    ]);
  });

  it('renders and parses back as intact blocks', () => {
    for (const template of allBlocks) {
      const rendered = renderBlock(template);
      expect(rendered.ok).toBe(true);
      if (!rendered.ok) return;
      const parsed = parseBlocks(rendered.value);
      expect(parsed.ok && parsed.value.map((block) => [block.name, verifyBlock(block)])).toEqual([
        [template.name, 'intact'],
      ]);
    }
  });

  it.each(texts)('names no path of the user Claude folder in %s', (_name, text) => {
    expect(text).not.toContain(dirs.claude);
  });

  it('has no template value for the user Claude folder', () => {
    expect(Object.values(templateValues)).not.toContain(dirs.claude);
    expect(Object.keys(templateValues)).not.toContain('claudeDir');
  });
});

describe('the request points of the software recipe', () => {
  const points = softwareRecipe.requestPoints;

  it('lists the request points merge and release', () => {
    expect(points.map((point) => point.id)).toEqual(['merge', 'release']);
  });

  it('has the same list of points in the registry of the recipes', () => {
    expect(recipes.map((recipe) => recipe.id)).toEqual([...values.recipes]);
  });
});

describe('role templates', () => {
  const headingsOf = (body: string): string[] =>
    body.split('\n').filter((line) => line.startsWith('## ')).map((line) => line.slice(3));

  const { templateFor: roleForLayer, nameForLayer: roleNameForLayer } = softwareRecipe.roles;

  const roleOf = (layer: number): BlockTemplate => {
    const role = roleForLayer(blockInput(layer));
    if (role === null) throw new Error(`layer ${layer} has no role template`);
    return role;
  };

  it('maps layer 0 to the worker, layer 1 to the coordinator and layer 2 to the manager', () => {
    expect([0, 1, 2].map((layer) => roleForLayer(blockInput(layer))?.name)).toEqual([
      'worker',
      'coordinator',
      'manager',
    ]);
    expect([0, 1, 2].map(roleNameForLayer)).toEqual(['worker', 'coordinator', 'manager']);
  });

  it.each([3, 4, 16])('gives layer %i no role template', (layer) => {
    expect(roleForLayer(blockInput(layer))).toBeNull();
    expect(roleNameForLayer(layer)).toBeNull();
  });

  it.each([
    ['worker', 0, ['Reports and questions', 'Assignments', 'Dismiss']],
    ['coordinator', 1, ['Workers', 'Pull requests', 'State files', 'Board', 'Decisions']],
    ['manager', 2, ['Children', 'Workers']],
  ])('gives the %s template its sections', (_name, layer, sections) => {
    expect(headingsOf(roleOf(layer).body)).toEqual(sections);
  });

  it('keeps the role template in the file of its role: the worker file for a worker, CLAUDE.md for the rest', () => {
    expect([0, 1, 2].map((layer) => roleOf(layer).target)).toEqual(['workerFile', 'claudeFile', 'claudeFile']);
  });

  it('names, for a layer, the role block of the other home layer as the old name of its role block', () => {
    expect(roleBlockRenames(softwareRecipe, 1)).toEqual([{ from: 'manager', to: 'coordinator' }]);
    expect(roleBlockRenames(softwareRecipe, 2)).toEqual([{ from: 'coordinator', to: 'manager' }]);
  });

  it('names no old role block for a layer with no role template', () => {
    expect(roleBlockRenames(softwareRecipe, 3)).toEqual([]);
    expect(roleBlockRenames(softwareRecipe, 16)).toEqual([]);
  });

  describe('a node that holds workers and child nodes', () => {
    it('says in the manager text that a child can be on each layer and that the node can have workers too', () => {
      const children = sectionOf(roleOf(2).body, 'Children');
      expect(children).toContain('A child can be on each layer.');
      expect(children).toContain('This node can also have workers, and a worker is not a child.');
    });

    it('gives the manager the same worker text as the coordinator, with the same paths', () => {
      const manager = sectionOf(roleOf(2).body, 'Workers');
      expect(manager).not.toBe('');
      expect(manager.trimEnd()).toBe(sectionOf(roleOf(1).body, 'Workers').trimEnd());
      expect(manager).toContain('`../.factory/reviews/`');
    });

    it('says in the manager text which command puts a task in the inbox of a child', () => {
      expect(sectionOf(roleOf(2).body, 'Children')).toContain('`factory node send <id> --file FILE` puts a task file in the inbox of a child');
      expect(sectionOf(roleOf(2).body, 'Children')).toContain('`factory send <session> --file FILE` gives that session a line that names the file.');
    });

    it('names the session of a worker by the node id in the manager text', () => {
      const text = blockTemplatesFor(blockInput(2, { nodeId: 'acme' })).find((block) => block.name === 'manager')?.body ?? '';
      expect(text).toContain('Each worker session has the name `acme_<id>`.');
    });

    it('fills every placeholder of the manager and worker texts on layers 2 and 3', () => {
      for (const layer of [2, 3]) {
        for (const block of blockTemplatesFor(blockInput(layer))) {
          expect(block.body.match(/\{\{[^}]*\}\}/g) ?? [], `${block.name} on layer ${layer}`).toEqual([]);
        }
      }
    });

    it('calls the session that holds the workers the manager on layer 2 and the coordinator on layer 1', () => {
      const workerOf = (layer: number): string =>
        blockTemplatesFor(blockInput(layer, { nodeId: 'acme' })).find((block) => block.name === 'worker')?.body ?? '';
      expect(workerOf(2)).toContain('The manager session has the name `acme`.');
      expect(workerOf(2)).not.toMatch(/coordinator/i);
      expect(workerOf(1)).toContain('The coordinator session has the name `acme`.');
      expect(workerOf(1)).not.toMatch(/manager/i);
    });

    it('renders the worker text of layer 1 for a node on layer 3, which has no role', () => {
      const workerOf = (layer: number): string =>
        blockTemplatesFor(blockInput(layer)).find((block) => block.name === 'worker')?.body ?? '';
      expect(workerOf(3)).toBe(workerOf(1));
    });
  });
});

describe('the agent texts hold only facts', () => {
  const worker = bodyIn(layer1Blocks, 'worker');
  const RULE_WORD = /\b(?:rules?|guards?|polic(?:y|ies)|approv(?:e|ed|al|als)|must|never|should|ask the owner|SendMessage|ListAgents)\b/i;

  it.each(texts)('names no gone command and gives no rule in %s', (_name, text) => {
    expect(text).not.toMatch(GONE_COMMAND);
    expect(text.replaceAll('`plan-approved`', '')).not.toMatch(RULE_WORD);
  });

  it.each([['coordinator', bodyIn(layer1Blocks, 'coordinator')], ['manager', bodyIn(layer2Blocks, 'manager')]])(
    'says in the %s text what a send and a dismiss do', (_name, body) => {
      const workers = sectionOf(body, 'Workers');
      expect(workers).toContain('`factory send <id> TEXT` gives it a text.');
      expect(workers).toContain('`factory dismiss <id>` shows what the dismiss does and makes no change.');
      expect(workers).toContain('`factory dismiss <id> --yes` ends the session of the worker and removes a work copy that factory made. The branch stays.');
      expect(workers).toContain('A dismiss moves the inbox and the notes of the worker to a new folder in `../.factory/reviews/`.');
    },
  );

  it('tells the worker where its assignment is, how to send a text and what a dismiss does', () => {
    expect(sectionOf(worker, 'Assignments')).toContain('Read your assignment files in `$FACTORY_INBOX` at each session start and after a clear.');
    expect(sectionOf(worker, 'Reports and questions')).toContain('`factory send demo TEXT` gives it a text.');
    expect(sectionOf(worker, 'Dismiss')).toBe([
      'Dismiss',
      '',
      '- A dismiss moves your inbox and your notes to a new folder in `.factory/reviews/`.',
      '- It removes a work copy that factory made, with its ignored files. A folder of the user stays.',
    ].join('\n'));
  });
});

describe('the facts of the coordinator text', () => {
  const coordinator = bodyIn(layer1Blocks, 'coordinator');

  it('names each command of the board', () => {
    const board = sectionOf(coordinator, 'Board');
    for (const command of [
      'factory item add', 'factory item update', 'factory item list', 'factory item close', 'factory item doc',
      'factory epic add', 'factory epic list', 'factory epic update', 'factory epic remove',
      'factory track', 'factory track update', 'factory track remove', 'factory request',
    ]) expect(board).toContain(`\`${command}\``);
  });

  it('names the board repair steps and the request forms', () => {
    for (const fragment of [
      '`factory state repair` lists the changes of the board files and makes no change.',
      '`factory state repair --undo` copies the changed board files, then restores them from the last commit.',
      'Use `factory request update` to correct an open request.',
      'Use `factory request rank` to change its place.',
      'Use `factory request doc` to add a link or use `--remove` to remove it.',
    ]) expect(coordinator).toContain(fragment);
  });

  it('lists the stages of the recipe in order', () => {
    expect(coordinator).toContain(
      'The stages of an item, in order, are `ticket`, `planning`, `plan-review`, `plan-approved`, `building`, `review`, `fixes`, `merged`, `released`.',
    );
  });

  it('names the watch and merge commands as background tasks', () => {
    expect(coordinator).toContain('`factory watch [ID...]` reports when a session is done, needs an answer or ends. Run it in the background.');
    expect(coordinator).toContain('`factory pr merge PR --wait` waits for checks to pass, then merges. Run it in the background.');
  });

  it('tells the coordinator and the manager to expect ended after their own dismiss', () => {
    expect(coordinator).toContain('After you dismiss a worker, an `ended` report is normal.');
    expect(bodyIn(layer2Blocks, 'manager')).toContain('After you dismiss a worker, an `ended` report is normal.');
  });

  it('names the send commands for a long task, a clear and a compact', () => {
    expect(coordinator).toContain('`factory send ID --file -` reads a long task from standard input.');
    const context = bodyIn(layer1Blocks, 'context');
    expect(context).toContain('`factory send ID --clear "text"` clears a session, then sends the text.');
    expect(context).toContain('`factory send ID --compact` sends a compact to a session that is idle.');
    for (const name of ['context', 'worker-context']) {
      expect(bodyIn(layer1Blocks, name)).toContain('`factory send "$TMUX_PANE" --compact` queues a compact in this pane.');
    }
  });
});

it.each(['context', 'worker-context'])('tells the %s session how to use notes after a clear or compact', (name) => {
  const block = layer1Blocks.find((candidate) => candidate.name === name);
  expect(block?.body).toMatch(/- After a clear or a compact, run `factory note` and read your resume file\.$/);
});

describe('the README of the decision profile', () => {
  it('says which records and log lines the decide command writes', () => {
    const lines = sectionOf(fileTemplates.profileReadme, 'What the commands write').split('\n');
    expect(lines).toContain('- `factory decide` writes the decision record in `decisions/`.');
    expect(lines).toContain('- `factory decide` adds one line to the top of `log.md`.');
  });

  it('has a time line after the date line in the frontmatter of a record', () => {
    expect(fileTemplates.profileReadme).toContain('date: yyyy-mm-dd\ntime: yyyy-mm-ddThh:mm:ss.sssZ');
  });
});

describe('the coordinator text and its paths', () => {
  const quoted = (body: string): string[] => [...body.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '');
  /** A quoted path that starts at the factory folder, which a session in the coordinator folder can not use as it is. */
  const rootPathsIn = (body: string): string[] =>
    quoted(body).filter((token) => /^(?:factory(?:\.local)?\.yaml|\.factory\/.*)$/.test(token));

  it.each(['coordinator', 'manager', 'context'])('writes every state path of the %s block from the coordinator folder', (name) => {
    const body = bodyIn(allBlocks, name);
    expect(rootPathsIn(body)).toEqual([]);
  });

  it('names the config files and the state files with the step out of the coordinator folder', () => {
    const body = bodyIn(allBlocks, 'coordinator');
    for (const path of [
      '../factory.yaml',
      '../factory.local.yaml',
      '../.factory/node.json',
      '../.factory/roles/worker.md',
      '../.factory/board.json',
      '../.factory/waiting.json',
      '../.factory/decision-log.json',
      '../.factory/decision-profile/',
      '../.factory/roadmaps/',
      '../.factory/orders/',
      '../.factory/inbox/',
    ]) {
      expect(quoted(body)).toContain(path);
    }
  });

  it('says that the folder is the coordinator folder and that the config is above it', () => {
    const body = bodyIn(allBlocks, 'coordinator');
    expect(body).toContain('This folder is the coordinator folder');
    expect(body).toContain('The factory folder is the folder above this one.');
    expect(body).toContain('It is in the factory folder, not in this folder.');
  });

  it('keeps the paths of a text in the state folder as they are written from the factory folder', () => {
    for (const text of [bodyIn(allBlocks, 'worker'), fileTemplates.profileReadme, fileTemplates.roadmapsReadme]) {
      expect(text).not.toContain('../');
    }
  });

  it('gives the same text for the same input', () => {
    expect(blockTemplatesFor(blockInput(1))).toEqual(blockTemplatesFor(blockInput(1)));
  });
});

describe('the setup blocks', () => {
  const setup = { coordinator: 'Text for the coordinator.\n', worker: 'Text for every worker.\n' };
  const names = (blocks: readonly BlockTemplate[]): string[] => blocks.map((block) => block.name);

  it('adds the setup blocks after the package blocks on layer 1', () => {
    const blocks = blockTemplatesFor(blockInput(1, { setup }));
    expect(names(blocks)).toEqual(['coordinator', 'context', 'worker', 'worker-context', 'setup', 'setup-worker']);
    expect(summary(blocks.slice(-2))).toEqual([
      ['setup', 1, 'claudeFile'],
      ['setup-worker', 1, 'workerFile'],
    ]);
  });

  it('puts the text of each file into its block as it is', () => {
    const blocks = blockTemplatesFor(blockInput(1, { setup }));
    expect(blocks.find((block) => block.name === 'setup')?.body).toBe(setup.coordinator);
    expect(blocks.find((block) => block.name === 'setup-worker')?.body).toBe(setup.worker);
  });

  it('renders no block for a text that is absent', () => {
    const base = ['coordinator', 'context', 'worker', 'worker-context'];
    expect(names(blockTemplatesFor(blockInput(1)))).toEqual(base);
    expect(names(blockTemplatesFor(blockInput(1, { setup: { coordinator: 'Only this.\n', worker: null } })))).toEqual([...base, 'setup']);
    expect(names(blockTemplatesFor(blockInput(1, { setup: { coordinator: null, worker: 'Only this.\n' } })))).toEqual([...base, 'setup-worker']);
  });

  it.each([2, 3])('adds both setup blocks after the package blocks on layer %i', (layer) => {
    const base = names(blockTemplatesFor(blockInput(layer)));
    expect(names(blockTemplatesFor(blockInput(layer, { setup })))).toEqual([...base, 'setup', 'setup-worker']);
  });

  it('keeps the setup block out of the core blocks: the core text does not hold the setup text', () => {
    const blocks = blockTemplatesFor(blockInput(1, { setup }));
    for (const block of blocks.filter((candidate) => !candidate.name.startsWith('setup'))) {
      expect(block.body).not.toContain('Text for the coordinator.');
      expect(block.body).not.toContain('Text for every worker.');
    }
  });

  it('renders each setup block and parses it back as an intact block', () => {
    for (const template of blockTemplatesFor(blockInput(1, { setup })).filter((block) => block.name.startsWith('setup'))) {
      const rendered = renderBlock(template);
      expect(rendered.ok).toBe(true);
      if (!rendered.ok) return;
      const parsed = parseBlocks(rendered.value);
      expect(parsed.ok && parsed.value.map((block) => [block.name, verifyBlock(block)])).toEqual([[template.name, 'intact']]);
    }
  });

  it('refuses to render a setup text that holds a block marker', () => {
    const marker = '<!-- factory:begin context v1 sha256=abc -->\n';
    const rendered = renderBlock({ name: 'setup', version: 1, body: marker });
    expect(rendered.ok).toBe(false);
  });

  it('gives init a worker text file with a comment that names the file as shared', () => {
    expect(fileTemplates.setupWorker).toContain('Write your own text for every worker here.');
    expect(fileTemplates.setupWorker).toContain('everyone who gets the repo gets this text');
    expect(fileTemplates.setupCoordinator).toContain('Write your own text for the coordinator here.');
  });
});

describe('what the blocks depend on, from the config (blockInputOf)', () => {
  it('takes the layer and the node id from the config, and the setup texts as they are', () => {
    const config = sampleConfig();
    const onLayer2 = { ...config, core: { ...config.core, node: { ...config.core.node, layer: 2 } } };
    expect(blockInputOf(onLayer2, { coordinator: 'A.\n', worker: null })).toEqual({
      layer: 2,
      nodeId: config.core.node.id,
      setup: { coordinator: 'A.\n', worker: null },
      recipe: softwareRecipe,
    });
  });
});

describe('the node id in the values of the role texts', () => {
  const input = blockInput(1, { nodeId: 'acme' });

  it('gives the text of a worker the node id, and keeps its paths as they are written from the factory folder', () => {
    const values = workerValuesFor(input);
    expect(values.nodeId).toBe('acme');
    expect(values.ordersDir).toBe(templateValues.ordersDir);
  });

  it('gives the text of the coordinator the node id, and its paths with the step out of the coordinator folder', () => {
    const values = coordinatorValuesFor(input);
    expect(values.nodeId).toBe('acme');
    expect(values.ordersDir).toBe(`../${templateValues.ordersDir}`);
  });

  it('puts the node id into a text in place of its placeholder', () => {
    expect(fillTemplate(['The name is `{{nodeId}}_<id>`.'], workerValuesFor(input))).toBe('The name is `acme_<id>`.');
    expect(fillTemplate(['The name is `{{nodeId}}`.'], coordinatorValuesFor(input))).toBe('The name is `acme`.');
  });
});

describe('the worker file templates of a config (workerFileTemplatesFor)', () => {
  const config = sampleConfig();
  const worker = 'Text for every worker.\n';

  it('puts the setup worker block after the worker and context blocks', () => {
    const templates = workerFileTemplatesFor(config, worker);
    expect(summary(templates)).toEqual([
      ['worker', 12, 'workerFile'],
      ['worker-context', 5, 'workerFile'],
      ['setup-worker', 1, 'workerFile'],
    ]);
    expect(templates[2]?.body).toBe(worker);
  });

  it('gives only the package blocks when the setup text is absent', () => {
    expect(workerFileTemplatesFor(config, null).map((template) => template.name)).toEqual(['worker', 'worker-context']);
  });

  it('holds no template of the coordinator file', () => {
    const names = workerFileTemplatesFor(config, worker).map((template) => template.name);
    expect(names).not.toContain('coordinator');
    expect(names).not.toContain('context');
  });
});

it('repeats no line of the worker text', () => {
  const lines = bodyIn(layer1Blocks, 'worker').split('\n').filter((line) => line.trim() !== '');
  expect(new Set(lines).size).toBe(lines.length);
});
