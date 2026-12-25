import { describe, expect, it } from 'vitest';
import { localConfigReason, type NameCompare } from '../../src/core/place-rule.js';
import { projectFolderKey } from '../../src/core/project-path.js';
import { files } from '../../src/names.js';

const exact: NameCompare = (a, b) => a === b;

/** The compare of the doc rule: the letter case never counts, on any platform. */
const byFolderKey: NameCompare = (a, b) => projectFolderKey(a) === projectFolderKey(b);

describe('the local config of the factory folder', () => {
  it('gives a reason at the top of the factory folder', () => {
    expect(localConfigReason([files.localConfig], exact)).toBe('factory.local.yaml holds the settings of one person on one machine');
  });

  it('gives no reason below another folder, for another name and for a part that starts with a dot', () => {
    expect(localConfigReason(['docs', files.localConfig], exact)).toBeNull();
    expect(localConfigReason(['plan.md'], exact)).toBeNull();
    expect(localConfigReason(['.drafts', 'task.md'], exact)).toBeNull();
  });

  it('keeps the compare of the caller: the folder key compare finds upper case and mixed case, an exact compare does not', () => {
    const upper = files.localConfig.toUpperCase();
    const mixed = `${files.localConfig.slice(0, 3).toUpperCase()}${files.localConfig.slice(3)}`;
    expect(localConfigReason([upper], exact)).toBeNull();
    for (const name of [upper, mixed]) expect(localConfigReason([name], byFolderKey)).toContain('settings of one person');
  });
});
