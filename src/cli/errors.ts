import { err, type Err, type Result } from '../core/result.js';

export type CliErrorKind = 'usage' | 'failure' | 'not-ready' | 'safety';

/** Local text only. JSON omits symbol keys, even after a spread. */
export const localErrorDetails = Symbol('localErrorDetails');

/**
 * An error of a command. The text after the reason is the remedy line: one line that names the fix. A security stop
 * has one always, so a stop with no remedy does not compile.
 */
export type CliError = { readonly [localErrorDetails]?: readonly string[] } & (
  | { readonly kind: 'safety'; readonly message: string; readonly hint: string }
  | {
      readonly kind: Exclude<CliErrorKind, 'safety'>;
      readonly message: string;
      readonly hint?: string;
      readonly code?: FailureCode;
      /** The exit code of the command when it is not the code of the kind. */
      readonly exitCode?: number;
    });

/** Put a full stop at the end of a text that has no end mark. */
export const asSentence = (text: string): string => (/[.?!]$/.test(text) ? text : `${text}.`);

/** Add public facts and optional local details without changing the error kind or remedy. Each fact is a sentence. */
export const withErrorFacts = (error: CliError, facts: readonly string[], details: readonly string[] = []): CliError => ({
  ...error,
  message: facts.length === 0 ? error.message : [error.message, ...facts].map(asSentence).join(' '),
  ...(details.length === 0 ? {} : { [localErrorDetails]: [...(error[localErrorDetails] ?? []), ...details] }),
});

/** The failure code of a git config list that can not be read. */
export const gitConfigUnreadable = 'git-config-unreadable';

/** The code of a resume that is not confirmed because its pane waits on a folder trust question. */
export const trustQuestionWait = 'trust-question-wait';

/** The code of a stop that the allowed stop cases do not permit. */
export const stopCaseRefused = 'stop-case-refused';

/** The code of a pane read that confirms the pane is absent. */
export const paneNotFound = 'pane-not-found';

/** An error that a caller can tell apart from the other errors without its text. */
export type FailureCode = typeof gitConfigUnreadable | typeof trustQuestionWait | typeof stopCaseRefused | typeof paneNotFound;

export type CliResult<T> = Result<T, CliError>;

export const exitCodeOf: Readonly<Record<CliErrorKind, number>> = {
  failure: 1,
  usage: 2,
  'not-ready': 3,
  safety: 4,
};

/** The exit code of an error: the code that the error names, else the code of its kind. */
export const exitCodeFor = (error: CliError): number =>
  error.kind !== 'safety' && error.exitCode !== undefined ? error.exitCode : exitCodeOf[error.kind];

const make = (kind: Exclude<CliErrorKind, 'safety'>, message: string, hint: string | undefined): CliError =>
  hint === undefined ? { kind, message } : { kind, message, hint };

export const failure = (message: string, remedy?: string): Err<CliError> =>
  err(make('failure', message, remedy));

/** A failure that ends the command with an exit code of its own, for example 128 plus the number of the signal that stopped it. */
export const failureWithExit = (exitCode: number, message: string, remedy?: string): Err<CliError> =>
  err({ kind: 'failure', message, ...(remedy === undefined ? {} : { hint: remedy }), exitCode });

/** A failure (exit 1) that carries a code, so a caller can act on this failure alone. */
export const codedFailure = (code: FailureCode, message: string, remedy?: string): Err<CliError> =>
  err({ kind: 'failure', message, ...(remedy === undefined ? {} : { hint: remedy }), code });

/** True when the error carries `code`. A security stop carries no code. */
export const hasCode = (error: CliError, code: FailureCode): boolean => error.kind !== 'safety' && error.code === code;

export const usageError = (message: string, remedy?: string): Err<CliError> =>
  err(make('usage', message, remedy));

/** A command that cannot run yet (exit 3). The remedy line is required: it names the command or the step that makes it ready. */
export const notReady = (message: string, remedy: string): Err<CliError> =>
  err({ kind: 'not-ready', message, hint: remedy });

/** A command that cannot run yet (exit 3), with a code, so a caller can act on this case alone. */
export const codedNotReady = (code: FailureCode, message: string, remedy: string): Err<CliError> =>
  err({ kind: 'not-ready', message, hint: remedy, code });

/** A security stop (exit 4). The remedy line is required: it names the command or the step that fixes the cause. */
export const safetyRefusal = (message: string, remedy: string): Err<CliError> =>
  err({ kind: 'safety', message, hint: remedy });
