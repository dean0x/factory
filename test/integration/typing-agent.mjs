import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [marker, factory, session] = process.argv.slice(2);
const dir = process.env.FACTORY_TEST_OUT ?? process.cwd();
const record = join(dir, marker === undefined ? 'typed' : `typed-${basename(marker)}`);
const ready = join(dir, marker === undefined ? 'agent-ready' : `launches-${basename(marker)}`);
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const BURST_MS = 40;

let draft = '';
let inPaste = false;
let pending = '';
let flush;

const submit = () => {
  appendFileSync(record, `${JSON.stringify(draft)}\n`);
  draft = '';
  if (factory === undefined) return;
  const hook = spawnSync(process.execPath, [factory, 'hook', 'UserPromptSubmit'], {
    input: JSON.stringify({ session_id: session, hook_event_name: 'UserPromptSubmit' }),
    timeout: 10_000,
    killSignal: 'SIGKILL',
  });
  if (hook.status !== 0) process.exit(1);
};

// Fast literal keys and Enter form a paste in Claude Code. Bracketed paste ends before Enter.
const readBurst = () => {
  const input = pending;
  pending = '';
  let keys = 0;
  for (const item of input.matchAll(/\x1b\[20[01]~|[\s\S]/gu)) {
    const [word] = item;
    if (word === PASTE_START) inPaste = true;
    else if (word === PASTE_END) inPaste = false;
    else if (inPaste) draft += word;
    else if (word === '\x15') {
      draft = '';
      keys = 0;
    } else if (word === '\r') {
      if (keys >= 64) draft += '\n';
      else submit();
      keys = 0;
    } else {
      draft += word;
      keys += 1;
    }
  }
};

setTimeout(() => process.exit(1), 180_000);
process.stdin.setRawMode(true).setEncoding('utf8');
if (process.env.FACTORY_TEST_SEND_PID === '1') appendFileSync(join(dir, 'agent-pid'), `${process.pid}\n`);
process.stdout.write('\x1b[?2004h────\r\n❯\u00a0\r\n────\r\n', () => appendFileSync(ready, 'ready\n'));
process.stdin.on('data', (chunk) => {
  pending += chunk;
  clearTimeout(flush);
  flush = setTimeout(readBurst, BURST_MS);
});
