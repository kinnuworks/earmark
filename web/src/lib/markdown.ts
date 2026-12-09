// A small markdown reader for the model's answers: bold, italics, inline code, links and lists.
// It returns plain data that React renders as text nodes, so no HTML from the answer ever reaches the page.

export type Inline =
  | { t: "text"; v: string }
  | { t: "strong"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "link"; href: string; c: Inline[] };

export type Block =
  | { t: "p"; lines: Inline[][] }
  | { t: "ul"; items: Inline[][] }
  | { t: "ol"; items: Inline[][] };

/** Only http and https links are kept; anything else (javascript:, data:, relative) stays plain text. */
export function safeHref(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

const INLINE =
  /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*(\S(?:[^\n]*?\S)?)\*\*|__(\S(?:[^\n]*?\S)?)__|\*([^*\s](?:[^*\n]*?[^*\s])?)\*|(?<![\p{L}\p{N}_])_([^_\s](?:[^_\n]*?[^_\s])?)_(?![\p{L}\p{N}_])/gu;

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  const push = (v: string) => {
    if (!v) return;
    const prev = out[out.length - 1];
    if (prev?.t === "text") prev.v += v;
    else out.push({ t: "text", v });
  };
  for (const m of s.matchAll(INLINE)) {
    const at = m.index ?? 0;
    push(s.slice(last, at));
    last = at + m[0].length;
    if (m[1] !== undefined) out.push({ t: "code", v: m[1] });
    else if (m[2] !== undefined) {
      const href = safeHref(m[3]);
      if (href) out.push({ t: "link", href, c: parseInline(m[2]) });
      else push(m[2]);
    } else if (m[4] !== undefined || m[5] !== undefined) out.push({ t: "strong", c: parseInline(m[4] ?? m[5]) });
    else out.push({ t: "em", c: parseInline(m[6] ?? m[7]) });
  }
  push(s.slice(last));
  return out;
}

const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;

export function parseMarkdown(text: string): Block[] {
  const blocks: Block[] = [];
  let cur = null as Block | null;
  const flush = () => {
    if (cur) blocks.push(cur);
    cur = null;
  };
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      flush();
      continue;
    }
    const b = line.match(BULLET);
    const n = b ? null : line.match(NUMBERED);
    if (b || n) {
      const kind = b ? "ul" : "ol";
      if (cur?.t !== kind) {
        flush();
        cur = { t: kind, items: [] };
      }
      (cur as Extract<Block, { t: "ul" | "ol" }>).items.push(parseInline((b ?? n)![1]));
      continue;
    }
    // headings are not rendered as headings; their text is shown in bold
    const h = line.match(HEADING);
    const inl: Inline[] = h ? [{ t: "strong", c: parseInline(h[1]) }] : parseInline(line.trim());
    if (cur?.t === "p") cur.lines.push(inl);
    else {
      flush();
      cur = { t: "p", lines: [inl] };
    }
  }
  flush();
  return blocks;
}
