import { stringify } from 'yaml';
import { z } from 'zod';
import { err, ok, type Result } from '../core/result.js';
import { parseYamlText } from '../core/yaml-text.js';
import { boardIds, decisionPages, maxFileBytes } from '../names.js';
import { redactTokens } from '../safety/token-text.js';

const ULID = '[0-7][0-9A-HJKMNP-TV-Z]{25}';
const id = z.string().regex(new RegExp(`^${decisionPages.idPrefix}${ULID}$`)).brand<'DecisionPageId'>();
const threadId = z.string().regex(new RegExp(`^${decisionPages.threadPrefix}${ULID}$`)).brand<'DecisionThreadId'>();
const time = z.iso.datetime();
const text = z.string().nullable();
const context = z.strictObject({
  summary: text,
  artifacts: z.array(z.strictObject({ type: z.string(), text: z.string(), path: z.string().optional() })).readonly(),
  command: text,
  working_dir: text,
});
const risk = z.strictObject({ level: z.string(), reversible: z.boolean() });
const reason = { reason: text };
const { keys, responses, scopes, sources } = decisionPages;
const response = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal(responses.option), key: z.string(), text: z.null(), ...reason }),
  z.strictObject({ type: z.literal(responses.custom), key: z.null(), text: z.string(), ...reason }),
]);
const resolutionSource = z.enum(Object.values(sources));

const headerSchema = z.strictObject({
  type: z.literal(decisionPages.type),
  title: z.string(),
  schema_version: z.literal(decisionPages.version),
  id,
  thread_id: threadId,
  parent_id: id.nullable(),
  [keys.decision]: z.string().regex(boardIds.canonicalRequest),
  raised_at: time.nullable(),
  resolved_at: time.nullable(),
  raised_late: z.boolean(),
  scope: z.enum(Object.values(scopes)).nullable(),
  [keys.project]: text,
  tags: z.array(z.string()).readonly(),
  ticket_id: text,
  ticket_title: text,
  stage: text,
  [keys.priority]: text,
  raised_by: text,
  [keys.question]: z.string(),
  options: z.array(z.strictObject({ key: z.string(), text: z.string() })).readonly(),
  agent_recommendation: z.strictObject({ key: z.string(), ...reason }).nullable(),
  context: context.nullable(),
  risk: risk.nullable(),
  response: response.nullable(),
  resolved_by: resolutionSource.nullable(),
  decider: text,
  redactions: z.int().nonnegative(),
  [keys.request]: text,
  prediction: z.null(),
  outcome: z.null(),
  generated: z.strictObject({ by: z.string(), at: time }),
}).refine((page) => {
  if (page.raised_at === null && !page.raised_late) return false;
  if (page.resolved_at === null) return page.resolved_by === null && page.decider === null && page.response === null;
  if (page.resolved_by === null) return false;
  return (page.resolved_by === 'none') === (page.response === null);
});

export type DecisionPage = Readonly<z.output<typeof headerSchema>>;
export type DecisionContext = Readonly<z.output<typeof context>>;
export type DecisionResponse = Readonly<z.output<typeof response>>;
export type DecisionRisk = Readonly<z.output<typeof risk>>;

export interface RedactedDecisionContext {
  readonly context: DecisionContext;
  readonly redactions: number;
  readonly commandRedacted: boolean;
}

/** Use this context before serialization or hashing. Keep the command status for the owner view. */
export const redactDecisionContext = (value: DecisionContext): RedactedDecisionContext => {
  let redactions = 0;
  const clean = (text: string): string => {
    const redacted = redactTokens(text);
    redactions += redacted.count;
    return redacted.text;
  };
  const command = value.command === null ? null : clean(value.command);
  const working_dir = value.working_dir === null ? null : clean(value.working_dir);
  const commandRedacted = redactions > 0;
  const summary = value.summary === null ? null : clean(value.summary);
  const artifacts = value.artifacts.map(({ type, text, path }) => ({
    type: clean(type), text: clean(text), ...(path === undefined ? {} : { path: clean(path) }),
  }));
  return { context: { command, working_dir, summary, artifacts }, redactions, commandRedacted };
};

const redactPage = (value: DecisionPage): DecisionPage => {
  let shortRedactions = 0;
  const clean = (text: string): string => {
    const redacted = redactTokens(text);
    shortRedactions += redacted.count;
    return redacted.text;
  };
  const optional = (text: string | null): string | null => text === null ? null : clean(text);
  const { context, agent_recommendation: rec, response, risk } = value;
  const copy = context === null ? null : redactDecisionContext(context);
  const safe: DecisionPage = {
    ...value,
    title: clean(value.title), question: clean(value.question),
    project: optional(value.project), tags: value.tags.map(clean), ticket_id: optional(value.ticket_id),
    ticket_title: optional(value.ticket_title), stage: optional(value.stage), priority: optional(value.priority),
    raised_by: optional(value.raised_by), generated: { ...value.generated, by: clean(value.generated.by) },
    options: value.options.map(({ key, text }) => ({ key: clean(key), text: clean(text) })),
    agent_recommendation: rec === null ? null : { key: clean(rec.key), reason: optional(rec.reason) },
    risk: risk === null ? null : { ...risk, level: clean(risk.level) },
    response: response === null ? null : response.type === responses.option
      ? { ...response, key: clean(response.key), reason: optional(response.reason) }
      : { ...response, text: clean(response.text), reason: optional(response.reason) },
    decider: optional(value.decider),
    context: copy?.context ?? null,
  };
  return {
    ...safe,
    request: shortRedactions === 0 ? safe.request : null,
    redactions: value.redactions + shortRedactions + (copy?.redactions ?? 0),
  };
};

const delimiter = '---';
const tooLarge = 'the decision page is too large';
const checkHeader = (value: unknown): Result<DecisionPage, string> => {
  const parsed = headerSchema.safeParse(value);
  return parsed.success ? ok(parsed.data) : err('the decision page header is invalid');
};

/** Read the header only. The Markdown below it is not a source of data. */
export const readDecisionPage = (source: string): Result<DecisionPage, string> => {
  if (Buffer.byteLength(source) > maxFileBytes) return err(tooLarge);
  const start = /^---\r?\n/.exec(source)?.[0];
  if (start === undefined) return err('the decision page has no header');
  const endPattern = /^---(?:\r?\n|$)/gm;
  endPattern.lastIndex = start.length;
  const end = endPattern.exec(source);
  if (end === null) return err('the decision page header has no end');
  const yaml = parseYamlText(source.slice(start.length, end.index));
  return yaml.ok ? checkHeader(yaml.value) : yaml;
};

/** Mark each row, including blank rows. Keep markup from agent text inactive. */
const quote = (value: string): string => value.split(/\r\n|[\r\n\u0085\u2028\u2029]/u).map((line) =>
  `> ${line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_[\]#]/g, '\\$&')}`,
).join('\n');

const contextRows = (value: DecisionContext): readonly string[] => [
  ...(value.summary === null ? [] : [quote(value.summary)]),
  ...value.artifacts.flatMap(({ type, text, path }) => ['', quote(path ?? type), quote(text)]),
  ...(value.command === null ? [] : ['', decisionPages.commandNotice, quote(value.command)]),
  ...(value.working_dir === null ? [] : [quote(value.working_dir)]),
];

const responseRows = (page: DecisionPage): readonly string[] => {
  if (page.resolved_at === null) return ['No answer yet.'];
  if (page.response === null) return [`Closed with no answer, ${page.resolved_at}.`];
  const { response, resolved_by, resolved_at, decider } = page;
  const who = decider ?? resolved_by;
  return [quote(`${response.key ?? response.text}, by ${who}, ${resolved_at}`),
    ...(response.reason === null ? [] : [quote(response.reason)])];
};

export interface CapturedDecision {
  readonly header: DecisionPage;
  readonly path: string;
  readonly text: string;
}

/** Validate capture data and render the header and the human view from the same values. */
export const renderDecisionPage = (input: z.input<typeof headerSchema>): Result<CapturedDecision, string> => {
  const checked = checkHeader(input);
  if (!checked.ok) return checked;
  const page = redactPage(checked.value);
  const yaml = stringify(page, { lineWidth: 0 });
  const options = page.options.map(({ key, text }) => {
    const rec = page.agent_recommendation;
    const badge = rec?.key !== key ? '' : rec.reason === null ? ' (recommended)' : ` (recommended: ${rec.reason})`;
    return quote(`${key}: ${text}${badge}`);
  });
  const body = [
    '# Decision', quote(page.title), '', '## Question', quote(page.question), '', ...options,
    '', '## Context', ...(page.context === null ? ['No context.'] : contextRows(page.context)),
    '', '## Response', ...responseRows(page), '',
  ].join('\n');
  const source = `${delimiter}\n${yaml}${delimiter}\n${body}`;
  if (Buffer.byteLength(source) > maxFileBytes) return err(tooLarge);
  const [year, month] = (page.raised_at ?? page.generated.at).split('-');
  return ok({ header: page, text: source, path: `${decisionPages.directory}/${year}/${month}/${page.id}.md` });
};
