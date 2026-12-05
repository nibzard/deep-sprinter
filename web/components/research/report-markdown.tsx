import { Fragment, createElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { sourceHref } from '../../lib/render-catalog';

const NO_URLS: ReadonlySet<string> = new Set();
const ESCAPE = /\\([!-/:-@\x5b-\x60{-~])/g;
// No pattern here has a lookbehind assertion. A browser without support for it cannot load this module.
const INLINE = new RegExp([
  ESCAPE.source,
  /(?<ticks>\x60+)(?!\x60)(?<code>[^\n]*?[^\x60])\k<ticks>(?!\x60)/.source,
  /(?<image>!)?\[(?<label>(?:\\.|[^\]\\\n])*)\]\((?:<(?<angle>[^\s<>]*)>|(?<url>(?:\\.|[^\s()\\]|\([^\s()]*\))*))\)/.source,
  /<(?<autolink>https?:\/\/[^>\n]*)>/.source,
  /<(?:[^<>"'\n]|"[^"\n]*"|'[^'\n]*')*>/.source,
  /(?<mark>\*{1,3}|_{1,3})(?=\S)(?<emphasis>[^\n]*?\S)\k<mark>/.source,
].join('|'), 'gi');
const CITATION = /^S\d+(?:\s*(?:[,–—-]\s*S?\d+))*$/;

function unescape(text: string): string {
  return text.replace(ESCAPE, '$1');
}

function externalLink(url: string, label: ReactNode, sources: ReadonlySet<string>): ReactElement | null {
  const href = sources.has(url) ? sourceHref(url) : null;
  return href === null ? null : (
    <a href={href} target="_blank" rel="noreferrer" aria-description="Opens in a new tab">{label} <span aria-hidden="true">↗</span></a>
  );
}

function inline(text: string, sources: ReadonlySet<string>, depth = 0): ReactNode {
  if (depth === 8) return text;
  const nodes: ReactNode[] = [];
  // A pattern of its own in each call, because this function calls itself before its loop ends.
  const pattern = new RegExp(INLINE.source, 'gi');
  let offset = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const { code, image, label, angle, url, autolink, mark, emphasis } = match.groups!;
    const at = match.index;
    const before = at > 0 ? text[at - 1] : '';
    // A code span opens at the first backtick of its run, and `_` is a mark only after a character that is not a word character.
    if ((code !== undefined && before === '\x60') || (mark !== undefined && mark[0] === '_' && before !== '' && /\w/.test(before))) {
      pattern.lastIndex = at + 1;
      continue;
    }
    nodes.push(text.slice(offset, at));
    offset = at + match[0].length;

    let node: ReactNode = match[0];
    if (match[1] !== undefined) node = match[1];
    else if (code !== undefined) node = <code>{code.replace(/^ (.*\S.*) $/, '$1')}</code>;
    else if (label !== undefined) {
      const address = unescape(angle ?? url ?? '');
      const name = unescape(label);
      if (image !== undefined) node = address;
      else if (!CITATION.test(name)) {
        node = externalLink(address, inline(label, NO_URLS, depth + 1), sources) ??
          (name && name !== address ? name + ' (' + address + ')' : address);
      }
    } else if (autolink !== undefined) {
      node = externalLink(autolink, autolink, sources) ?? autolink;
    } else if (emphasis !== undefined) {
      const content = inline(emphasis, sources, depth + 1);
      node = mark.length === 3 ? <strong><em>{content}</em></strong> :
        mark.length === 2 ? <strong>{content}</strong> : <em>{content}</em>;
    }
    nodes.push(<Fragment key={at}>{node}</Fragment>);
  }
  nodes.push(text.slice(offset));
  return nodes;
}

const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/;
const FENCE = /^ {0,3}(\x60{3,}|~{3,})(.*)$/;
const LIST = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])[ \t]+(.*)$/;
const QUOTE = /^ {0,3}>[ \t]?/;
const INDENT = /^(?: {4}|\t)/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

/** The parts of a row of a table. A pipe that a backslash escapes is a part of its cell. */
function splitCells(line: string): string[] {
  const parts = [''];
  for (let at = 0; at < line.length; at += 1) {
    if (line[at] === '|' && line[at - 1] !== '\\') parts.push('');
    else parts[parts.length - 1] += line[at];
  }
  return parts;
}

function cells(line: string): string[] {
  const row = splitCells(line).map((cell) => cell.trim());
  if (row[0] === '') row.shift();
  if (row[row.length - 1] === '') row.pop();
  return row;
}

function hasPipe(line: string): boolean {
  return splitCells(line).length > 1;
}

function tableHeader(line: string, next: string): string[] | null {
  if (!hasPipe(line)) return null;
  const header = cells(line);
  const separator = cells(next);
  return header.length > 0 && header.length === separator.length &&
    separator.every((cell) => /^:?-+:?$/.test(cell)) ? header : null;
}

function startsBlock(line: string, next: string): boolean {
  return !line.trim() || HEADING.test(line) || FENCE.test(line) || RULE.test(line) || LIST.test(line) ||
    QUOTE.test(line) || INDENT.test(line) || tableHeader(line, next) !== null;
}

/** The column at the end of `text`. A tab moves to the next column that is a multiple of four. */
function columnOf(text: string): number {
  let column = 0;
  for (const char of text) column += char === '\t' ? 4 - (column % 4) : 1;
  return column;
}

/** The width of the spaces and the tabs at the start of `text`. */
function indentationOf(text: string): number {
  let index = 0;
  let column = 0;
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) {
    column += text[index] === '\t' ? 4 - (column % 4) : 1;
    index += 1;
  }
  return column;
}

/** `line` without its first `indent` columns. A tab that passes the column leaves spaces in the place of its rest. */
function withoutIndent(line: string, indent: number): string {
  let index = 0;
  let column = 0;
  while (index < line.length && column < indent && (line[index] === ' ' || line[index] === '\t')) {
    column += line[index] === '\t' ? 4 - (column % 4) : 1;
    index += 1;
  }
  return ' '.repeat(Math.max(0, column - indent)) + line.slice(index);
}

/** The content of the item of a list that starts at `lines[start]`, without its indentation. A blank line is a part of it only when a line of the item follows. */
function itemLines(lines: string[], start: number, first: string): { content: string[]; end: number } {
  const marker = lines[start].length - first.length;
  const indent = columnOf(lines[start].slice(0, marker));
  const content = [first];
  let i = start + 1;
  while (i < lines.length) {
    if (lines[i].trim()) {
      if (indentationOf(lines[i]) < indent) break;
      content.push(withoutIndent(lines[i], indent));
      i += 1;
      continue;
    }
    let after = i + 1;
    while (after < lines.length && !lines[after].trim()) after += 1;
    if (after === lines.length || indentationOf(lines[after]) < indent) break;
    content.push(...lines.slice(i, after));
    i = after;
  }
  return { content, end: i };
}

/** The content of an item of a list: its first paragraph, and the blocks that follow it in the item. */
function listItem(content: string[], sources: ReadonlySet<string>, depth: number): ReactNode {
  if (startsBlock(content[0], content[1] ?? '')) return depth < 8 ? blocks(content, sources, depth + 1) : content.join('\n');
  let end = 1;
  while (end < content.length && content[end].trim() && !startsBlock(content[end], content[end + 1] ?? '')) end += 1;
  const text = inline(content.slice(0, end).join('\n'), sources);
  return end === content.length ? text : (
    <>{text}{depth < 8 ? blocks(content.slice(end), sources, depth + 1) : content.slice(end).join('\n')}</>
  );
}

function blocks(lines: string[], sources: ReadonlySet<string>, depth = 0): ReactElement[] {
  const result: ReactElement[] = [];
  let i = 0;
  while (i < lines.length) {
    const key = i;
    const line = lines[i++];
    if (!line.trim()) continue;
    const heading = HEADING.exec(line);
    const fence = FENCE.exec(line);
    const list = LIST.exec(line);
    const header = tableHeader(line, lines[i] ?? '');
    if (heading !== null) {
      const title = (heading[2] ?? '').replace(/(^|[ \t]+)#+[ \t]*$/, '').trim();
      result.push(createElement(HEADINGS[heading[1].length - 1], { key }, inline(title, sources)));
    } else if (fence !== null) {
      const code: string[] = [];
      while (i < lines.length) {
        const closing = FENCE.exec(lines[i++]);
        if (closing && closing[1][0] === fence[1][0] && closing[1].length >= fence[1].length && !closing[2].trim()) break;
        code.push(lines[i - 1]);
      }
      result.push(<pre key={key}><code>{code.join('\n')}</code></pre>);
    } else if (RULE.test(line)) {
      result.push(<hr key={key} />);
    } else if (INDENT.test(line)) {
      const code = [line.replace(INDENT, '')];
      while (i < lines.length && INDENT.test(lines[i])) code.push(lines[i++].replace(INDENT, ''));
      result.push(<pre key={key}><code>{code.join('\n')}</code></pre>);
    } else if (QUOTE.test(line)) {
      const quote = [line.replace(QUOTE, '')];
      while (i < lines.length && QUOTE.test(lines[i])) quote.push(lines[i++].replace(QUOTE, ''));
      result.push(<blockquote key={key}>{depth < 8 ? blocks(quote, sources, depth + 1) : quote.join('\n')}</blockquote>);
    } else if (list !== null) {
      const ordered = list[1] !== undefined;
      const items: ReactElement[] = [];
      // A blank line between two items of the same kind does not end the list.
      const nextItem = (): RegExpExecArray | null => {
        while (i < lines.length && !lines[i].trim()) i += 1;
        const found = LIST.exec(lines[i] ?? '');
        return found !== null && (found[1] !== undefined) === ordered ? found : null;
      };
      for (let item: RegExpExecArray | null = list, start = i - 1; item !== null; item = nextItem(), start = i) {
        const part = itemLines(lines, start, item[2]);
        i = part.end;
        items.push(<li key={start}>{listItem(part.content, sources, depth)}</li>);
      }
      result.push(ordered ? <ol key={key} start={Number(list[1])}>{items}</ol> : <ul key={key}>{items}</ul>);
    } else if (header !== null) {
      i++;
      const rows: ReactElement[] = [];
      while (i < lines.length && hasPipe(lines[i]) && !startsBlock(lines[i], lines[i + 1] ?? '')) {
        const row = cells(lines[i]);
        rows.push(<tr key={i++}>{header.map((_, col) => <td key={col}>{inline(row[col] ?? '', sources)}</td>)}</tr>);
      }
      result.push(
        <div key={key} className="report-table">
          <table>
            <thead><tr>{header.map((cell, col) => <th key={col} scope="col">{inline(cell, sources)}</th>)}</tr></thead>
            <tbody>{rows}</tbody>
          </table>
        </div>,
      );
    } else {
      const paragraph = [line];
      while (i < lines.length && !startsBlock(lines[i], lines[i + 1] ?? '')) paragraph.push(lines[i++]);
      result.push(<p key={key}>{inline(paragraph.join('\n'), sources)}</p>);
    }
  }
  return result;
}

export function ReportMarkdown({ markdown, sources }: { markdown: string; sources: ReadonlySet<string> }): ReactElement {
  return <div className="report-markdown">{blocks(markdown.replace(/\r\n?/g, '\n').split('\n'), sources)}</div>;
}
