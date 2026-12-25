import { z } from 'zod';
import { failure, usageError, type CliResult } from '../../cli/errors.js';
import type { Deps } from '../../core/deps.js';
import { parseGithubRepo } from '../../core/git.js';
import { ok } from '../../core/result.js';
import { toolNames } from '../../core/tools.js';
import { commandLines, commandText, flags, flagText, ghTimeoutMs, type CommandText } from '../../names.js';
import { parseJsonText } from '../../state/load.js';
import { checkReasons } from './words.js';

/**
 * The answer of `gh pr view --json`: the four fields that the merge check reads, under the names that `gh` gives them. A key that
 * the check does not know, or a missing key, fails the parse. The keys are the list that `gh` is asked for (`mergeCheck.fieldList`).
 */
const prSchema = z.strictObject({
  state: z.string(),
  mergedAt: z.string().nullable(),
  mergeCommit: z.object({ oid: z.string() }).nullable(),
  headRefOid: z.string(),
});

/**
 * The merge check, which reads one PR with `gh pr view`. The PR number has one to nine digits and no leading zero. A sha has 40
 * lowercase hex digits. `fieldList` is the list that the `--json` option takes. `words` are the arguments of `gh`: its JSON flag
 * is spelled as the JSON flag of this program. Only a PR in the state `mergedState` passes. `maxOutputChars` bounds the
 * output that is read.
 */
export const mergeCheck = {
  host: 'github.com',
  mergedState: 'MERGED',
  prPattern: /^[1-9][0-9]{0,8}$/,
  shaPattern: /^[0-9a-f]{40}$/,
  maxOutputChars: 16_384,
  fieldList: Object.keys(prSchema.shape).join(','),
  words: { command: 'pr view', repoFlag: '--repo', jsonFlag: flagText(flags.json), endOfFlags: '--' },
} as const;

declare const mergedBrand: unique symbol;

/**
 * A PR that passed the merge check. Only `readMergedPr` makes one, so a value of this type proves that the check ran and passed.
 * `prHead` is the head sha of the PR (`headRefOid`), never the merge commit: the merge commit goes to the output and to the commit
 * message only. `mergeCommit` is null when GitHub names none.
 */
export interface MergedPr {
  readonly [mergedBrand]: true;
  readonly number: number;
  readonly mergeCommit: string | null;
  readonly prHead: string;
}

export interface MergeReadInput {
  /** `owner/name` of the repo, from `githubRepoOf`. */
  readonly repo: string;
  readonly number: number;
}

/** The command that runs the record check, as the remedy lines show it. */
export const RECORD_COMMAND = `${commandText(commandLines.itemRecord)} ID ${flagText(flags.ref)} REF`;

const CHECK_AGAIN = `Check the PR number and the state of the PR, then run "${RECORD_COMMAND}" again.`;

/** A PR that can not be recorded. The reason is a fixed phrase and the number that the caller gave: no text of gh is repeated. */
const mismatch = (number: string, reason: string): CliResult<never> => failure(`PR ${number}: ${reason}`, CHECK_AGAIN);

const unreadable = (number: string): CliResult<never> =>
  failure(
    `gh could not read PR ${number}`,
    `Check that ${toolNames.gh} is installed and signed in to ${mergeCheck.host}, then run "${RECORD_COMMAND}" again.`,
  );

/** The PR number of an input: one to nine digits, no leading zero. Anything else is a usage error that names the input by `label`. */
export const parsePrNumber = (text: string, label: string): CliResult<number> =>
  mergeCheck.prPattern.test(text)
    ? ok(Number(text))
    : usageError(`${label}: must be a whole number of one to nine digits, with no leading zero`);

/**
 * Who reads a PR, for the words of a refusal. `name` says what reads. `command` and `usage` make the command line that the remedy
 * tells the person to run again.
 */
export interface PrReader {
  readonly name: string;
  readonly command: CommandText;
  readonly usage: string;
}

/** The reader of `item record`. */
export const RECORD_READER: PrReader = { name: 'the merge check', command: commandLines.itemRecord, usage: `ID ${flagText(flags.ref)} REF` };

const againOf = (reader: PrReader): string => `${commandText(reader.command)} ${reader.usage}`;

/**
 * `owner/name` of the repo of a project URL. Only a repo on the GitHub host passes. Any other URL is a failure, and no `gh` runs.
 * The message never repeats the URL, because a URL can hold a secret.
 */
export const githubRepoOf = (url: string, reader: PrReader): CliResult<string> => {
  const repo = parseGithubRepo(url);
  return repo === null
    ? failure(
        `${reader.name} reads repos on ${mergeCheck.host} only`,
        `Check that the url of the project is a ${mergeCheck.host} URL, then run "${againOf(reader)}" again.`,
      )
    : ok(repo);
};

/** What `runPrView` asks of `gh pr view`: the PR `number` as text, in `repo` (`owner/name`), the field list of `--json`, and the most chars of the answer. */
export interface PrViewRequest {
  readonly repo: string;
  readonly number: string;
  readonly fields: string;
  readonly maxOutputChars: number;
}

/**
 * What one `gh pr view --json` call gave, before a schema reads it. `unreadable`: gh did not start, ran into its time limit, or
 * exited with a non-zero code. `too-long`: the answer has more chars than the cap. `not-json`: the answer is not JSON. No case
 * holds text of gh.
 */
export type PrViewRead =
  | { readonly kind: 'parsed'; readonly value: unknown }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'too-long' }
  | { readonly kind: 'not-json' };

/**
 * The one place that starts `gh pr view`. The repo is on `mergeCheck.host`, the arguments are fixed, the number comes after the end
 * of options mark, and the call has the time limit `ghTimeoutMs`. The caller sets the cap of its answer and reads the schema.
 */
export const runPrView = async (deps: Deps, request: PrViewRequest): Promise<PrViewRead> => {
  const words = mergeCheck.words;
  return readGhJson(deps, [
    ...words.command.split(' '), words.repoFlag, `${mergeCheck.host}/${request.repo}`, words.jsonFlag, request.fields, words.endOfFlags, request.number,
  ], request.maxOutputChars);
};

export const readGhJson = async (deps: Pick<Deps, 'run'>, argv: readonly string[], maxOutputChars: number): Promise<PrViewRead> => {
  const run = await deps.run(toolNames.gh, argv, { timeoutMs: ghTimeoutMs });
  if (!run.ok || run.value.exitCode !== 0) return { kind: 'unreadable' };
  if (run.value.stdout.length > maxOutputChars) return { kind: 'too-long' };
  const json = parseJsonText(run.value.stdout);
  return json.ok ? { kind: 'parsed', value: json.value } : { kind: 'not-json' };
};

/** Read a plain ref before it becomes part of a compare path. */
export const compareBaseSchema = z.string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/)
  .refine((ref) => !ref.includes('..') && ref.split('/').every(
    (part) => part !== '' && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'),
  ))
  .brand<'CompareBase'>();

const compareSchema = z.strictObject({ behind_by: z.int().nonnegative() });
const MAX_COMPARE_CHARS = 1024;

export interface CompareRequest {
  /** `owner/name` from the parsed project URL. */
  readonly repo: string;
  readonly base: z.infer<typeof compareBaseSchema>;
  /** Full SHA from the parsed PR view, not a mutable branch name. */
  readonly head: string;
}

/** Read the behind count at one head. Do not paginate or use text from gh in the result. */
export const runCompare = async (deps: Deps, { repo, base, head }: CompareRequest): Promise<CliResult<number>> => {
  const path = `repos/${repo}/compare/${encodeURIComponent(base)}...${head}?per_page=1`;
  const read = await readGhJson(deps, ['api', '--hostname', mergeCheck.host, '--method', 'GET', path, '--jq', '{behind_by}'], MAX_COMPARE_CHARS);
  const parsed = read.kind === 'parsed' ? compareSchema.safeParse(read.value) : null;
  return parsed?.success === true ? ok(parsed.data.behind_by) : failure(checkReasons.compareUnreadable);
};

const isSha = (text: string): boolean => mergeCheck.shaPattern.test(text);

/**
 * Read the PR with `gh pr view` and check that it is merged. Each of these is a failure (exit 1): `gh` missing, not signed in, a
 * non-zero exit, the time limit, output that is too long or not JSON of the known shape, a state other than merged, no merge time,
 * and a sha that is not 40 lowercase hex digits. A PR number that breaks the form is a usage error (exit 2) and `gh` does not run.
 */
export const readMergedPr = async (deps: Deps, input: MergeReadInput): Promise<CliResult<MergedPr>> => {
  const number = String(input.number);
  const checked = parsePrNumber(number, flagText(flags.ref));
  if (!checked.ok) return checked;
  const read = await runPrView(deps, {
    repo: input.repo,
    number,
    fields: mergeCheck.fieldList,
    maxOutputChars: mergeCheck.maxOutputChars,
  });
  if (read.kind === 'unreadable') return unreadable(number);
  if (read.kind === 'too-long') return mismatch(number, 'the answer of gh is too long');
  const parsed = read.kind === 'parsed' ? prSchema.safeParse(read.value) : null;
  if (parsed === null || !parsed.success) return mismatch(number, 'the answer of gh is not a PR record');
  const pr = parsed.data;
  if (pr.state !== mergeCheck.mergedState) return mismatch(number, 'the PR is not merged');
  if ((pr.mergedAt ?? '') === '') return mismatch(number, 'the PR has no merge time');
  const mergeCommit = pr.mergeCommit?.oid ?? null;
  const head = pr.headRefOid;
  if ((mergeCommit !== null && !isSha(mergeCommit)) || !isSha(head)) return mismatch(number, 'a commit of the PR is not a full sha');
  return ok({ number: input.number, mergeCommit, prHead: head } as MergedPr);
};
