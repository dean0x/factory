const FENCE = /^(`{3,}|~{3,})(.*)$/u;
const CLOSE = /^ {0,3}(`{3,}|~{3,})([ \t]*)$/u;
const CONTAINER = /^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])[ \t])*/u;
const IMPORT = /(?:^|\s)@\S/u;
const COMMENT = /^<!--(?:(?!-->).)*-->$/u;

/** In HTML, a code mark is plain text. Only a comment that ends on its own line leaves the next lines clear. */
const startsHtml = (line: string): boolean => line.replace(CONTAINER, '').startsWith('<') && !COMMENT.test(line);

/** Mark only fences with an unambiguous start and end. A start can be before the block. */
const fencedLines = (before: readonly string[], body: readonly string[]): readonly boolean[] => {
  const fenced = body.map(() => false);
  let opened: { readonly row: number; readonly mark: string } | null = null;
  for (const [row, line] of [...before, ...body].entries()) {
    if (opened !== null) {
      const [, mark, trailing] = CLOSE.exec(line) ?? [];
      if (mark === undefined || mark[0] !== opened.mark[0] || mark.length < opened.mark.length) continue;
      // A close with trailing space could end the fence. Do not trust this fence or any later one.
      if (trailing !== '') break;
      fenced.fill(true, Math.max(0, opened.row - before.length), Math.max(0, row - before.length + 1));
      opened = null;
      continue;
    }
    if (startsHtml(line)) break;
    const indent = CONTAINER.exec(line)?.[0].length ?? 0;
    if (indent > 0 && FENCE.test(line.slice(indent))) break;
    const [, mark, info] = FENCE.exec(line) ?? [];
    if (mark !== undefined && (mark[0] === '~' || info?.includes('`') === false)) opened = { row, mark };
  }
  return fenced;
};

/** Replace each complete code span with a non-space mark. Null means the line has a doubtful span, or an HTML tag that can hold a mark. */
const outsideSpans = (line: string): string | null => {
  if (!line.includes('`')) return line.includes('<') ? null : line;
  if (line.includes('\\`') || /^(?: {4}| {0,3}\t)/u.test(line)) return null;
  const runs = [...line.matchAll(/`+/gu)];
  const parts: string[] = [];
  let end = 0;
  for (let i = 0; i < runs.length; i += 1) {
    const open = runs[i];
    if (open === undefined) break;
    let closeAt = i + 1;
    for (; closeAt < runs.length; closeAt += 1) {
      if (runs[closeAt]?.[0].length === open[0].length) break;
    }
    const close = runs[closeAt];
    if (close === undefined) return null;
    parts.push(line.slice(end, open.index), '`');
    end = close.index + close[0].length;
    i = closeAt;
  }
  const outside = parts.join('') + line.slice(end);
  return outside.includes('<') ? null : outside;
};

/** Get the zero-based body lines with an import outside clear code. */
export const importLinesOf = (prefix: string, body: readonly string[]): ReadonlySet<number> => {
  const fenced = fencedLines(prefix.split(/\r\n?|\n/u), body);
  const imports = new Set<number>();
  let clear = true;
  let html = false;
  for (const [index, line] of body.entries()) {
    if (fenced[index]) {
      clear = true;
      continue;
    }
    html ||= startsHtml(line);
    const comment = COMMENT.test(line);
    if (line.trim() === '') clear = true;
    const text: string | null = clear && !html && !comment ? outsideSpans(line) : null;
    clear = comment || text !== null;
    if (IMPORT.test(text ?? line)) imports.add(index);
  }
  return imports;
};
