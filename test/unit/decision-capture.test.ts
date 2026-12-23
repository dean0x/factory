import { describe, expect, it } from 'vitest';
import { raised, resolved, type RaiseDecision } from '../../src/decisions/capture.js';
import { readDecisionPage } from '../../src/decisions/page.js';

const input: RaiseDecision = {
  node: 'sample-node', decision: 'D-1', raised_at: '2026-01-02T03:04:05.006Z',
  title: 'Check the export', question: 'Can an agent run the check?',
  options: [{ key: 'approve', text: 'Run the check' }, { key: 'deny', text: 'Keep the current export' }],
  agent_recommendation: { key: 'approve', reason: 'The test data is ready' },
  context: {
    summary: 'The export has a new column.\n# This is still context',
    artifacts: [
      { type: 'document', text: 'The format has two columns.', path: 'format.md' },
      { type: 'document', text: 'The document is too large to copy.', path: 'notes.md' },
    ],
    command: 'npm run check -- --format json',
    working_dir: 'services/export',
  },
  generated: { by: 'coordinator', at: '2026-01-02T03:04:05.006Z' },
};

const valueOf = <T>(result: { ok: true; value: T } | { ok: false; error: string }): T | undefined =>
  result.ok ? result.value : undefined;

describe('decision capture', () => {
  it('uses the raise time and a stable id for one request', () => {
    const first = valueOf(raised(input));
    const second = valueOf(raised({ ...input, decision: 'D-2' }));
    expect(first?.path).toMatch(/^knowledge\/decisions\/2026\/01\/dec_01KDYAK34E[0-9A-HJKMNP-TV-Z]{16}\.md$/);
    expect(valueOf(raised(input))?.path).toBe(first?.path);
    expect(second?.path).not.toBe(first?.path);
    expect(first?.header.thread_id).toBe(`thr_${first?.header.id.slice(4)}`);
  });

  it('renders the question, options, context, documents and command as marked text', () => {
    const result = valueOf(raised(input));
    const body = result?.text.split('\n---\n')[1];
    expect(body).toContain('## Question\n> Can an agent run the check?');
    expect(body).toContain('> approve: Run the check (recommended: The test data is ready)\n> deny: Keep the current export');
    expect(body).toContain('> The export has a new column.\n> \\# This is still context');
    expect(body).toContain('> format.md\n> The format has two columns.');
    expect(body).toContain('> notes.md\n> The document is too large to copy.');
    expect(body).toContain('An agent wants to run this command. Do not run it yourself.\n> npm run check -- --format json\n> services/export');
    expect(body).toContain('## Response\nNo answer yet.');
    expect(readDecisionPage(result?.text ?? '')).toEqual({ ok: true, value: result?.header });
  });

  it.each([
    [null, 'none', null],
    [{ type: 'option', key: 'approve', text: null, reason: 'Check only' }, 'owner-relayed', 'coordinator'],
    [{ type: 'custom', key: null, text: 'Keep both copies', reason: null }, 'delegate', 'delegate'],
  ] as const)('records the result %j with source %s', (response, resolved_by, decider) => {
    const open = valueOf(raised(input));
    if (open === undefined) return expect(open).toBeDefined();
    const result = valueOf(resolved(open.header, {
      resolved_at: '2026-02-01T00:00:00.000Z', response, resolved_by, decider,
    }));
    expect(result?.header).toMatchObject({ response, resolved_by, decider, outcome: null, prediction: null });
    expect(result?.path).toBe(open.path);
    expect(result?.header.context).toEqual(open.header.context);
    expect(resolved(result?.header ?? open.header, {
      resolved_at: '2026-02-02T00:00:00.000Z', response: null, resolved_by: 'none', decider: null,
    })).toEqual({ ok: false, error: 'the decision page already has an end' });
  });

  it('uses the generation time for the path when the old request has no raise time', () => {
    const result = valueOf(raised({ ...input, raised_at: null, raised_late: true }));
    expect(result?.header).toMatchObject({ raised_at: null, raised_late: true });
    expect(result?.path).toMatch(/^knowledge\/decisions\/2026\/01\//);
  });
});

it('masks copied text and leaves out proof text when a short value is not safe', () => {
  const token = ['ghp', 'b'.repeat(36)].join('_');
  const result = valueOf(raised({
    ...input,
    title: `Check the export ${token}`,
    request: JSON.stringify({ title: `Check the export ${token}` }),
    context: {
      summary: null,
      artifacts: [{ type: 'document', text: `Text before ${token}\nText after` }],
      command: `npm run export -- --key=${token}`,
      working_dir: 'services/export',
    },
  }));
  expect(result?.header).toMatchObject({
    title: 'Check the export [redacted]',
    request: null,
    redactions: 3,
    context: {
      artifacts: [{ type: 'document', text: 'Text before [redacted]\nText after' }],
      command: 'npm run export -- --key=[redacted]', working_dir: 'services/export',
    },
  });
  expect(result?.text).not.toContain(token);
});
