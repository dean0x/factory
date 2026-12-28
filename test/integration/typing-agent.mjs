import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.FACTORY_TEST_OUT ?? process.cwd();
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const BURST_MS = 40;

// A text that a person typed and did not send, when the test asks for one.
const unsent = process.env.FACTORY_TEST_DRAFT ?? '';
let draft = unsent;
let inPaste = false;
let pending = '';
let flush;

const submit = () => {
  appendFileSync(join(dir, 'typed'), `${JSON.stringify(draft)}\n`);
  draft = '';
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
process.stdout.write(`\x1b[?2004h────\r\n\x1b[38;5;248m❯\u00a0\x1b[39m${unsent}\x1b[7m \x1b[27m\r\n────\r\n`, () => appendFileSync(join(dir, 'agent-ready'), 'ready\n'));
process.stdin.on('data', (chunk) => {
  pending += chunk;
  clearTimeout(flush);
  flush = setTimeout(readBurst, BURST_MS);
});
