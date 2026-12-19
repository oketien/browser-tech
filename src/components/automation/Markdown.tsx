/**
 * The agent's replies as formatted text: the markdown models write (bold,
 * italics, code, lists, headings, tables, links). Built as React elements,
 * never as HTML, so nothing in a reply can run in the window; links open in
 * the system browser and only when they are http or https.
 */
import { Fragment, type ReactNode } from "react";

function openLink(href: string) {
  if (/^https?:\/\//i.test(href)) void import("@tauri-apps/plugin-opener").then((m) => m.openUrl(href));
}

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(\*[^*\s][^*\n]*\*|_[^_\s][^_\n]*_)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

/** Bold, italics, code, links and bare addresses inside one line. */
export function inline(text: string, key = "i"): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text.slice(last, at));
    const k = `${key}-${n++}`;
    const [whole, code, bold, em, link, url] = m;
    if (code) out.push(<code key={k} className="rounded bg-panel-2 px-1 py-px font-mono text-[0.9em]">{code.slice(1, -1)}</code>);
    else if (bold) out.push(<strong key={k}>{inline(bold.slice(2, -2), k)}</strong>);
    else if (em) out.push(<em key={k}>{inline(em.slice(1, -1), k)}</em>);
    else if (link) {
      const cut = link.indexOf("](");
      const label = link.slice(1, cut);
      const href = link.slice(cut + 2, -1);
      out.push(
        <a key={k} href={href} className="text-accent underline" onClick={(e) => (e.preventDefault(), openLink(href))}>
          {inline(label, k)}
        </a>,
      );
    } else if (url)
      out.push(
        <a key={k} href={url} className="break-all text-accent underline" onClick={(e) => (e.preventDefault(), openLink(url))}>
          {url}
        </a>,
      );
    else out.push(whole);
    last = at + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

/** Block structure: code fences, headings, lists, quotes, tables, paragraphs. */
export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let b = 0;
  const key = () => `b${b++}`;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(```|~~~)(.*)$/.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++;
      blocks.push(
        <pre key={key()} className="overflow-x-auto rounded-lg bg-panel-2 p-3 font-mono text-xs select-text">
          {body.join("\n")}
        </pre>,
      );
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const size = heading[1].length <= 2 ? "text-base" : "text-sm";
      blocks.push(
        <div key={key()} className={`${size} mt-1 font-semibold`}>
          {inline(heading[2], key())}
        </div>,
      );
      i++;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      blocks.push(<hr key={key()} className="border-line" />);
      i++;
      continue;
    }
    // A table: a row of cells, then a line of dashes.
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      const k = key();
      blocks.push(
        <div key={k} className="overflow-x-auto">
          <table className="border-collapse text-xs">
            <thead>
              <tr>
                {head.map((h, j) => (
                  <th key={j} className="border border-line bg-panel-2 px-2 py-1 text-left font-semibold">
                    {inline(h, `${k}h${j}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {head.map((_, j) => (
                    <td key={j} className="border border-line px-2 py-1 align-top">
                      {inline(r[j] ?? "", `${k}r${ri}c${j}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    const item = /^\s*([-*+]|\d+[.)])\s+/;
    if (item.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: string[] = [];
      while (i < lines.length && (item.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        if (item.test(lines[i])) items.push(lines[i].replace(item, ""));
        else items[items.length - 1] += ` ${lines[i].trim()}`;
        i++;
      }
      const k = key();
      const List = ordered ? "ol" : "ul";
      blocks.push(
        <List key={k} className={`${ordered ? "list-decimal" : "list-disc"} space-y-0.5 pl-5`}>
          {items.map((t, j) => (
            <li key={j}>{inline(t, `${k}-${j}`)}</li>
          ))}
        </List>,
      );
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ""));
      blocks.push(
        <blockquote key={key()} className="border-l-2 border-line pl-3 text-muted">
          <Markdown text={quote.join("\n")} />
        </blockquote>,
      );
      continue;
    }
    // A paragraph: lines up to a blank or the start of another block.
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])) para.push(lines[i++]);
    if (!para.length) para.push(lines[i++]);
    const k = key();
    blocks.push(
      <p key={k}>
        {para.map((l, j) => (
          <Fragment key={j}>
            {j > 0 && <br />}
            {inline(l, `${k}-${j}`)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return <div className="space-y-2 text-sm leading-relaxed select-text">{blocks}</div>;
}
