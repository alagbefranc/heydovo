/**
 * The Markdown subset the legal texts use (src/content/legal), read into a small typed tree that
 * src/components/legal/LegalBody.tsx renders as React elements. Text is never HTML: React escapes
 * it, and nothing here can produce a raw element, an attribute or a link. Anything outside the
 * subset stays plain text, so a stray character never changes what the page means.
 *
 * Blocks: `### N. Title` (a numbered section, rendered as an h2 with the stable id `section-N`),
 * `#### Title` (h3), paragraphs, `-` lists and `1.` lists (nested by two spaces), and pipe tables
 * with a `| --- |` row. Inline: `**strong**`. A bracketed open point left from a draft (OWNER,
 * LAWYER or ACCOUNTANT) would be marked (`note`); approved text never has one, and the launch gate
 * refuses a text that does.
 */

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "note"; text: string };

export interface ListItem {
  content: Inline[];
  children: ListBlock[];
}

export interface ListBlock {
  kind: "list";
  ordered: boolean;
  items: ListItem[];
}

export type Block =
  | { kind: "subheading"; title: string }
  | { kind: "paragraph"; content: Inline[] }
  | ListBlock
  | { kind: "table"; header: Inline[][]; rows: Inline[][][] };

export interface LegalSection {
  number: number | null;
  /** Stable anchor: `section-<number>` (sections are cited by number), else from the title. */
  id: string;
  title: string;
  blocks: Block[];
}

export interface LegalTree {
  /** Blocks before the first section (an introduction). */
  intro: Block[];
  sections: LegalSection[];
}

/** A draft's bracketed open points: the OWNER, LAWYER and ACCOUNTANT marks, alone or combined. */
const NOTE = /\[(?:OWNER|LAWYER|ACCOUNTANT)\b[^\]]*\]/g;

function withNotes(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const match of text.matchAll(NOTE)) {
    const start = match.index;
    if (start > last) out.push({ kind: "text", text: text.slice(last, start) });
    out.push({ kind: "note", text: match[0] });
    last = start + match[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

/** Inline text: `**strong**` and bracketed notes; everything else is literal text. */
export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  const parts = text.split(/(\*\*[^*]+\*\*)/);
  for (const part of parts) {
    if (part === "") continue;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      out.push({ kind: "strong", text: part.slice(2, -2) });
    } else {
      out.push(...withNotes(part));
    }
  }
  return out;
}

const LIST_ITEM = /^( *)(-|\d+\.) (.*)$/;
const SECTION = /^### (?:(\d+)\. )?(.+)$/;
const SUBHEADING = /^#### (.+)$/;

function slug(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function parseList(lines: string[]): ListBlock {
  // `lines` are consecutive list lines; nesting is two spaces per level.
  const root: ListBlock = {
    kind: "list",
    ordered: /^\d+\./.test(lines[0]?.trim() ?? ""),
    items: [],
  };
  const stack: { indent: number; list: ListBlock }[] = [{ indent: 0, list: root }];
  for (const line of lines) {
    const match = LIST_ITEM.exec(line);
    if (match === null) continue;
    const indent = (match[1] ?? "").length;
    const ordered = (match[2] ?? "-") !== "-";
    const item: ListItem = { content: parseInline(match[3] ?? ""), children: [] };
    let top = stack[stack.length - 1];
    while (top !== undefined && indent < top.indent && stack.length > 1) {
      stack.pop();
      top = stack[stack.length - 1];
    }
    if (top === undefined) continue;
    if (indent > top.indent) {
      const parent = top.list.items[top.list.items.length - 1];
      if (parent === undefined) {
        top.list.items.push(item);
        continue;
      }
      const child: ListBlock = { kind: "list", ordered, items: [item] };
      parent.children.push(child);
      stack.push({ indent, list: child });
    } else {
      top.list.items.push(item);
    }
  }
  return root;
}

/** Reads a legal text into its introduction and numbered sections. */
export function parseLegalMarkdown(source: string): LegalTree {
  const tree: LegalTree = { intro: [], sections: [] };
  let target = tree.intro;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const seen = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    const section = SECTION.exec(line);
    if (section !== null) {
      const number = section[1] === undefined ? null : Number(section[1]);
      const title = (section[2] ?? "").trim();
      let id = number === null ? `section-${slug(title)}` : `section-${String(number)}`;
      while (seen.has(id)) id = `${id}-x`;
      seen.add(id);
      const entry: LegalSection = { number, id, title, blocks: [] };
      tree.sections.push(entry);
      target = entry.blocks;
      i += 1;
      continue;
    }
    const sub = SUBHEADING.exec(line);
    if (sub !== null) {
      target.push({ kind: "subheading", title: (sub[1] ?? "").trim() });
      i += 1;
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const block: string[] = [];
      while (i < lines.length && LIST_ITEM.test(lines[i] ?? "")) {
        block.push(lines[i] ?? "");
        i += 1;
      }
      target.push(parseList(block));
      continue;
    }
    if (line.trim().startsWith("|") && /^\s*\|(\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[i + 1] ?? "")) {
      const header = tableCells(line).map(parseInline);
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith("|")) {
        rows.push(tableCells(lines[i] ?? "").map(parseInline));
        i += 1;
      }
      target.push({ kind: "table", header, rows });
      continue;
    }
    // A paragraph: this line and the next non-blank lines that start no other block.
    const text: string[] = [line.trim()];
    i += 1;
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !SECTION.test(lines[i] ?? "") &&
      !SUBHEADING.test(lines[i] ?? "") &&
      !LIST_ITEM.test(lines[i] ?? "") &&
      !(lines[i] ?? "").trim().startsWith("|")
    ) {
      text.push((lines[i] ?? "").trim());
      i += 1;
    }
    target.push({ kind: "paragraph", content: parseInline(text.join(" ")) });
  }
  return tree;
}
