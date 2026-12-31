import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { backgroundCounts, hookNames, type HookEvent } from '../../src/names.js';
import { layoutOf } from '../../src/state/layout.js';
import { writeLastSeen } from '../../src/workers/last-seen.js';
import { writeWorkerRecord } from '../../src/workers/registry.js';
import { createFakeDeps, type FakeDeps } from '../helpers/fake-deps.js';
import { runHook } from '../helpers/package-registry.js';
import { sampleConfig, seedConfig } from '../helpers/sample-config.js';

/**
 * A way back to 0.12.0: its reader of the last-seen line is strict, so it must accept each line that the hook of this version
 * writes. A line that it refuses would lose the conversation of that session.
 *
 * The schema below is a copy of the one in 0.12.0 (`src/workers/last-seen.ts` of the tag `v0.12.0`). It is frozen on purpose: it
 * takes no name, list or pattern from `src/`. Do not change it when the source changes. A failure here means that the new line
 * can not be read by 0.12.0.
 */
const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const time = z.iso.datetime();
const lastSeenOf0120 = z
  .strictObject({
    schema: z.literal('factory.last-seen/v1'),
    session_id: z.string().regex(sessionIdPattern),
    event: z.enum(['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact', 'Notification', 'PreToolUse']).nullable(),
    event_at: time.nullable(),
    start_source: z.enum(['startup', 'resume', 'clear', 'compact']).optional(),
    finished_at: time.optional(),
    context_pct: z.number().nullable(),
    pct_at: time.nullable(),
    session_marker: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
  })
  .superRefine((line, ctx) => {
    const issue = (path: string): void => ctx.addIssue({ code: 'custom', path: [path], message: 'refused by 0.12.0' });
    if ((line.event === null) !== (line.event_at === null)) issue('event_at');
    if (line.start_source !== undefined && line.event !== 'SessionStart') issue('start_source');
    if (line.finished_at !== undefined && line.event_at === null) issue('finished_at');
    if ((line.context_pct === null) !== (line.pct_at === null)) issue('pct_at');
  });

/** The largest line file that 0.12.0 reads. */
const maxBytesOf0120 = 4_096;

const HOME = '/h/factory';
const NODE_ID = sampleConfig().core.node.id;
const WORKER_ID = 'fix-login';
const SESSION = '00000000-0000-4000-8000-000000000001';
const LINE_FILE = `${layoutOf(HOME).heartbeatDir}/${SESSION}`;

const FIXTURE = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'claude', 'payloads.json'), 'utf8')) as {
  readonly hooks: Readonly<Record<HookEvent, Readonly<Record<string, unknown>>>>;
};

/** The two lists of a captured `Stop`, which every input below carries, so no part of them can reach the line unseen. */
const BACKGROUND_LISTS = {
  background_tasks: FIXTURE.hooks.Stop['background_tasks'],
  session_crons: FIXTURE.hooks.Stop['session_crons'],
};

/** One input of the hook: each event, and each source of a session start. */
const INPUTS = hookNames.events.flatMap((event) =>
  (event === 'SessionStart' ? hookNames.startSources : [undefined]).map((source) => ({
    event,
    stdin: JSON.stringify({ ...FIXTURE.hooks[event], ...BACKGROUND_LISTS, ...(source === undefined ? {} : { source }) }),
  })),
);

const make = async (marker: string, stdin: string): Promise<FakeDeps> => {
  const deps = createFakeDeps({
    cwd: '/w',
    env: { XDG_STATE_HOME: '/state', FACTORY_HOME: HOME, FACTORY_SESSION: marker },
    stdin,
  });
  seedConfig(deps, HOME);
  if (marker === WORKER_ID) {
    const written = await writeWorkerRecord(deps, HOME, {
      id: WORKER_ID,
      project: 'web',
      workCopy: '/h/factory/work-copies/web/fix-login',
      branch: 'worker/fix-login',
    });
    expect(written.ok).toBe(true);
  }
  return deps;
};

/** The text of the line, after the check that 0.12.0 reads it. */
const acceptedLine = (deps: FakeDeps): Readonly<Record<string, unknown>> => {
  const text = deps.files.get(LINE_FILE) ?? '';
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxBytesOf0120);
  const parsed = lastSeenOf0120.safeParse(JSON.parse(text));
  expect(parsed.error?.issues ?? []).toEqual([]);
  return parsed.data ?? {};
};

describe('the last-seen line of this version, read by 0.12.0', () => {
  for (const [owner, marker] of [['the coordinator', NODE_ID], ['a worker', WORKER_ID]] as const) {
    it.each(INPUTS)(`accepts the line of ${owner} after $event, with background work in the input`, async ({ event, stdin }) => {
      const deps = await make(marker, stdin);

      const ran = await runHook(deps, [event]);

      expect(ran.ok).toBe(true);
      expect(acceptedLine(deps)).toMatchObject({ event, session_id: SESSION, session_marker: marker });
    });

    it(`accepts the line of ${owner} after a Stop and a new context percent`, async () => {
      const deps = await make(marker, JSON.stringify({ ...FIXTURE.hooks.Stop, ...BACKGROUND_LISTS }));
      await runHook(deps, ['Stop']);

      const written = await writeLastSeen(deps, HOME, SESSION, { kind: 'percent', percent: 24 }, marker);

      expect(written.ok).toBe(true);
      expect(acceptedLine(deps)).toMatchObject({ event: 'Stop', context_pct: 24 });
      // The hook did read the lists: it counted them into their own file, which 0.12.0 does not read.
      expect(deps.files.has(join(layoutOf(HOME).backgroundDir, backgroundCounts.fileName(marker)))).toBe(true);
    });
  }

  it('is a strict check: 0.12.0 refuses a line with one more key', () => {
    const line = {
      schema: 'factory.last-seen/v1',
      session_id: SESSION,
      event: 'Stop',
      event_at: '2030-01-02T03:04:05.678Z',
      context_pct: null,
      pct_at: null,
    };

    expect(lastSeenOf0120.safeParse(line).success).toBe(true);
    expect(lastSeenOf0120.safeParse({ ...line, background: {} }).success).toBe(false);
  });
});
