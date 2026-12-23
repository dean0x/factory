import { tmpdir } from 'node:os';
import { removeDeadSandboxes } from './harness.js';

export default async () => removeDeadSandboxes(tmpdir());
