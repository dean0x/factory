import { describe, expect, it } from 'vitest';
import { readDecisionPage } from '../../src/decisions/page.js';

const header = `type: Decision
title: Add an export
schema_version: 1
id: dec_0000000000ABCDEF0123456789
thread_id: thr_0000000000ABCDEF0123456789
parent_id: null
decision: D-1
raised_at: 1970-01-01T00:00:00.000Z
resolved_at: null
raised_late: false
scope: project
project: sample
tags: [sample]
ticket_id: null
ticket_title: null
stage: null
priority: null
raised_by: null
question: May the agent run this check?
options:
  - { key: approve, text: Run the check }
agent_recommendation: { key: approve, reason: Check the result }
context: null
risk: null
response: null
resolved_by: null
decider: null
redactions: 0
request: null
prediction: null
outcome: null
generated: { by: coordinator, at: 1970-01-01T00:00:00.000Z }
`;

const page = (yaml: string, body = '# Decision\n'): string => `---\n${yaml}---\n${body}`;

describe('decision page header', () => {
  it('reads YAML without interpreting the body', () => {
    expect(readDecisionPage(page(header, 'title: [\n---\nquestion: Different text\n'))).toMatchObject({
      ok: true, value: { title: 'Add an export', question: 'May the agent run this check?', options: [{ key: 'approve', text: 'Run the check' }] },
    });
  });

  it.each([
    ['missing delimiter', page(header).slice(4), 'the decision page has no header'],
    ['duplicate key', page(`${header}title: Other title\n`), 'line 33: DUPLICATE_KEY'],
    ['alias', page(header.replace('title: Add an export', 'title: &title Add an export').replace('question: May the agent run this check?', 'question: *title')), 'aliases are not allowed'],
    ['unknown version', page(header.replace('schema_version: 1', 'schema_version: 2')), 'the decision page header is invalid'],
    ['path in the id', page(header.replace('id: dec_0000000000ABCDEF0123456789', 'id: ../outside')), 'the decision page header is invalid'],
  ])('refuses a header with %s', (_case, text, error) => {
    expect(readDecisionPage(text)).toEqual({ ok: false, error });
  });
});
