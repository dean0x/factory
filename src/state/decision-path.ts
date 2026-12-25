import { z } from 'zod';
import { slugify } from '../config/primitives.js';
import { decisionRecordName } from '../names.js';
import { repairPaths } from './layout.js';

export const isUtcTime = (text: string): boolean => z.iso.datetime().safeParse(text).success;

export const decisionRecordFileName = (date: string, id: string, title: string): string => {
  const slug = slugify(title);
  return `${date}-${id.toLowerCase()}${slug === null ? '' : `-${slug}`}${decisionRecordName.suffix}`;
};

/** Only the name that the record writer would make is a repair path. */
export const decisionRecordIdOf = (path: string): string | undefined => {
  const prefix = `${repairPaths.recordFolder}/`;
  if (!path.startsWith(prefix)) return undefined;
  const name = path.slice(prefix.length);
  const [, date, number, title = ''] = decisionRecordName.pattern.exec(name) ?? [];
  if (date === undefined || number === undefined || !isUtcTime(`${date}T00:00:00Z`)) return undefined;
  const id = `D-${number}`;
  return name === decisionRecordFileName(date, id, title) ? id : undefined;
};
