import { join } from 'node:path';
import { files } from '../../src/names.js';
import { installGuard } from '../../src/state/guard.js';
import { layoutOf } from '../../src/state/layout.js';
import { createFakeDeps, type FakeDeps } from './fake-deps.js';
import { gitHandler, withoutStateWords } from './git-fake.js';
import { GIT_DIR, HOME, STATE } from './guard-fixture.js';

/**
 * A fake state repo for the tests of the board writes. The delete guard is on, the files of the board are in the work tree, and the
 * fake git knows the board at the last commit. The save transcript records the paths of each commit.
 */

export const LAYOUT = layoutOf(HOME);
export const BOARD_PATH = join(STATE, files.board);
export const WAITING_PATH = join(STATE, files.waiting);
export const LOG_PATH = join(STATE, files.decisionLog);

export const EMPTY_WAITING = `${JSON.stringify({ intro: '', groups: [], items: [] }, null, 2)}\n`;
export const EMPTY_LOG = `${JSON.stringify({ rows: [] }, null, 2)}\n`;

export interface RepoCommit {
  readonly message: string;
  /** The paths that the commit staged, relative to the state folder. */
  readonly staged: readonly string[];
}

export interface BoardRepoOptions {
  /** The text of the board in the work tree. */
  readonly board: string;
  /** The text of the board at the last commit. Default: the text in the work tree. */
  readonly head?: string;
  readonly waiting?: string;
  readonly decisionLog?: string;
  /** The environment of the deps. Default: the fake default. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface BoardRepo {
  readonly deps: FakeDeps;
  /** The commits that the helper made since the setup, in order. */
  readonly commits: RepoCommit[];
  /** The text of a file of the state folder now. */
  textOf(file: string): string | undefined;
  /** The git commands of the state repo since the setup, without the words of a state step. */
  gitCommands(): string[];
}

export const boardRepo = async (options: BoardRepoOptions): Promise<BoardRepo> => {
  const commits: RepoCommit[] = [];
  const { handler, log } = gitHandler({
    repos: { [STATE]: {} },
    saves: { [STATE]: { files: {
      [files.board]: options.head ?? options.board,
      [files.waiting]: options.waiting ?? EMPTY_WAITING,
      [files.decisionLog]: options.decisionLog ?? EMPTY_LOG,
    } } },
  });
  const fake = createFakeDeps({
    cwd: HOME,
    ...(options.env === undefined ? {} : { env: options.env }),
    run: (call) => {
      const result = handler(call);
      const [, , step, flag, message] = withoutStateWords(call.args);
      if (step === 'update-ref' && flag === '-m' && message !== undefined && result.ok && result.value.exitCode === 0) {
        commits.push({ message, staged: log.saves(STATE)?.landedPaths.at(-1) ?? [] });
      }
      return result;
    },
  });
  fake.seedDir(GIT_DIR);
  const guarded = await installGuard(fake, STATE, STATE);
  if (!guarded.ok) throw new Error(guarded.error.message);
  fake.seed(BOARD_PATH, options.board);
  fake.seed(WAITING_PATH, options.waiting ?? EMPTY_WAITING);
  fake.seed(LOG_PATH, options.decisionLog ?? EMPTY_LOG);
  const setupCommands = log.commands().length;
  return {
    deps: fake,
    commits,
    textOf: (file) => fake.files.get(join(STATE, file)),
    gitCommands: () => log.commands().slice(setupCommands),
  };
};
