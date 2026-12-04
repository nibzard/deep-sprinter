import { Fragment, createElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { sourceHref } from '../../lib/render-catalog';

const NO_URLS: ReadonlySet<string> = new Set();
const ESCAPE = /\\([!-/:-@\x5b-\x60{-~])/g;
const INLINE = new RegExp([
  ESCAPE.source,
  /(?<!\x60)(?<ticks>\x60+)(?!\x60)(?<code>[^\n]*?)(?<!\x60)\k<ticks>(?!\x60)/.source,
  /(?<image>!)?\[(?<label>(?:\\.|[^\]\\\n])*)\]\((?:<(?<angle>[^\s<>]*)>|(?<url>(?:\\.|[^\s()\\]|\([^\s()]*\))*))\)/.source,
  /<(?<autolink>https?:\/\/[^>\n]*)>/.source,
  /<(?:[^<>"'\n]|"[^"\n]*"|'[^'\n]*')*>/.source,
  /(?<mark>\*{1,3}|(?<!\w)_{1,3})(?=\S)(?<emphasis>[^\n]+?)(?<=\S)\k<mark>/.source,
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
  let offset = 0;
  for (const match of text.matchAll(INLINE)) {
    const { code, image, label, angle, url, autolink, mark, emphasis } = match.groups!;
    nodes.push(text.slice(offset, match.index));
    offset = match.index + match[0].length;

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
    nodes.push(<Fragment key={match.index}>{node}</Fragment>);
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
const PIPE = /(?<!\\)\|/;

function cells(line: string): string[] {
  const row = line.trim().split(PIPE).map((cell) => cell.trim());
  if (row[0] === '') row.shift();
  if (row[row.length - 1] === '') row.pop();
  return row;
}

function tableHeader(line: string, next: string): string[] | null {
  if (!PIPE.test(line)) return null;
  const header = cells(line);
  const separator = cells(next);
  return header.length > 0 && header.length === separator.length &&
    separator.every((cell) => /^:?-+:?$/.test(cell)) ? header : null;
}

function startsBlock(line: string, next: string): boolean {
  return !line.trim() || HEADING.test(line) || FENCE.test(line) || LIST.test(line) ||
    QUOTE.test(line) || INDENT.test(line) || tableHeader(line, next) !== null;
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
      const items = [<li key={key}>{inline(list[2], sources)}</li>];
      for (let next = LIST.exec(lines[i] ?? ''); next && (next[1] !== undefined) === ordered; next = LIST.exec(lines[i] ?? '')) {
        items.push(<li key={i++}>{inline(next[2], sources)}</li>);
      }
      result.push(ordered ? <ol key={key} start={Number(list[1])}>{items}</ol> : <ul key={key}>{items}</ul>);
    } else if (header !== null) {
      i++;
      const rows: ReactElement[] = [];
      while (i < lines.length && PIPE.test(lines[i]) && !startsBlock(lines[i], lines[i + 1] ?? '')) {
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
