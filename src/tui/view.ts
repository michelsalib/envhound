// Draws a State as exactly `height` lines of at most `width` columns.
import { basename, relative } from "node:path";
import { masked, tilde } from "../format.ts";
import { MACHINE, MACHINE_KEY } from "../trace/windows.ts";
import {
  currentTab,
  cursorOf,
  type DotenvView,
  dotenvViews,
  type Mouse,
  type PathView,
  pathViews,
  rowCount,
  type State,
  type TabDef,
  tabId,
  tabs,
  type VarView,
  varViews,
} from "./state.ts";

export interface Style {
  color: boolean;
}

const code = (c: string, on: boolean) => (s: string) =>
  on && s ? `\x1b[${c}m${s}\x1b[0m` : s;

function styles(on: boolean) {
  return {
    bold: code("1", on),
    dim: code("2", on),
    inverse: code("7", on),
    red: code("31", on),
    green: code("32", on),
    yellow: code("33", on),
    cyan: code("36", on),
  };
}

type Styles = ReturnType<typeof styles>;

/** Cut or pad plain text to exactly `w` columns. */
function cell(s: string, w: number): string {
  if (w <= 0) return "";
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  const clean = s.replace(/[\x00-\x1f\x7f]/g, " ");
  const chars = [...clean];
  return chars.length > w
    ? chars.slice(0, w - 1).join("") + "…"
    : clean.padEnd(w + (clean.length - chars.length));
}

/** The machine's key in full where there is room for it: the table shows it as HKLM\…\Environment. */
const fullKey = (by: string) => by.replace(MACHINE, MACHINE_KEY);

/** Lines the selected entry's detail may take: a long path or value wraps rather than being cut. */
const DETAIL_LINES = 4;

/** `text` in lines of `width` columns, at most `max`; the last ends with … when the text is longer. */
export function wrap(text: string, width: number, max: number): string[] {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  const chars = [...text.replace(/[\x00-\x1f\x7f]/g, " ")];
  const w = Math.max(1, width);
  const lines: string[] = [];
  for (let i = 0; i < chars.length && lines.length < max; i += w)
    lines.push(chars.slice(i, i + w).join(""));
  if (chars.length > w * max)
    lines[max - 1] = `${[...lines[max - 1]!].slice(0, w - 1).join("")}…`;
  return lines.length ? lines : [""];
}

/** Cut a table row that is wider than the screen; shorter rows are left as they are. */
function clip(s: string, w: number): string {
  return [...s].length > w ? cell(s, w) : s;
}

/** Like cell, but keeps the end: the line number of a location, the tail of a directory. */
function cellEnd(s: string, w: number): string {
  const chars = [...s];
  return chars.length > w
    ? "…" + chars.slice(chars.length - w + 1).join("")
    : cell(s, w);
}

const KEYS: Record<TabDef["kind"], string> = {
  vars: "↑↓ move  / filter  enter edit  n new  d unset  o open  u undo  w write  tab next  ? help  q quit",
  path: "↑↓ move  a add front  A add end  d remove  o open  u undo  w write  tab next  ? help  q quit",
  dotenv:
    "↑↓ move  / filter  enter edit  n new  d delete  o open  u undo  w write  tab next  ? help  q quit",
};

const HELP = [
  "envhound edit: stage changes, then w to review them as a diff and write.",
  "",
  "Variables tab",
  "  enter / e   edit the value (envhound's line comes last, so it wins in login shells)",
  "  n           new variable",
  "  d           unset a variable envhound set, or drop a staged change",
  "  o           open your editor at the line that sets it, then reload",
  "  /           filter by name or value; esc clears",
  "  s           show or hide secret values",
  "",
  "PATH tab",
  "  a / A       add a directory at the front / end of PATH",
  "  d           remove a directory envhound added, or drop a staged change",
  "  o           open the line that adds it",
  "",
  ".env tabs (envhound edit FILE...; ./.env is opened when it exists)",
  "  enter / e   edit a value: only that line changes, comments and quoting are kept",
  "  n / d       add a key / delete every line for a key",
  "  o           open the file at the key's line",
  "",
  "Anywhere",
  "  u undo  ·  w write  ·  tab or 1-9 switch tabs  ·  q or esc quit  ·  ctrl-c quit now",
  "  mouse: click a tab or row, click the selected row to edit it, wheel to scroll",
  "         (shift-drag, or option-drag in iTerm2, selects text)",
  "",
  "Press any key to go back.",
];

/** First row to show: where the list was, moved only as far as it takes to keep `cursor` visible. */
function windowStart(
  s: State,
  cursor: number,
  total: number,
  size: number,
): number {
  const top = s.scroll[tabId(currentTab(s))] ?? 0;
  const start = Math.min(Math.max(top, cursor - size + 1), cursor);
  return Math.max(0, Math.min(start, total - size));
}

/**
 * `s` with the current tab's first row where render shows it. The driver keeps it before drawing, so the list
 * stays put under the mouse: selecting a row doesn't scroll it.
 */
export function keepScroll(s: State, width: number, height: number): State {
  const list = layout(s, width, height).bodyHeight - 1;
  const start = windowStart(s, cursorOf(s), rowCount(s), list);
  const id = tabId(currentTab(s));
  return s.scroll[id] === start
    ? s
    : { ...s, scroll: { ...s.scroll, [id]: start } };
}

function tabLabel(t: TabDef, home: string): string {
  if (t.kind === "vars") return "Variables";
  if (t.kind === "path") return "PATH";
  const rel = relative(process.cwd(), t.file);
  const name = rel && !rel.startsWith("..") ? rel : tilde(t.file, home);
  return name.length > 24 ? basename(t.file) : name;
}

const TITLE = "envhound edit";

/** The header's parts that fit `width`: title, then staged count, then the other tabs are dropped first. */
function headerLayout(s: State, width: number) {
  const labels = tabs(s).map(
    (t, i) => ` ${i + 1} ${tabLabel(t, s.data.home)} `,
  );
  const tabsWidth = labels.join(" ").length;
  const stagedText = s.ops.length
    ? `${s.ops.length} staged · w to write`
    : "nothing staged";
  const title = TITLE.length + 2 + tabsWidth + 3 + stagedText.length <= width;
  const staged = title || tabsWidth + 1 + stagedText.length <= width;
  const all = staged || tabsWidth <= width;
  return { labels, stagedText, title, staged, all };
}

function header(s: State, width: number, c: Styles): string {
  const h = headerLayout(s, width);
  if (!h.all) return c.inverse(cell(h.labels[s.tab]!.trim(), width));
  const styled = h.labels
    .map((l, i) => (i === s.tab ? c.inverse(l) : c.dim(l)))
    .join(" ");
  const staged = s.ops.length ? c.yellow(h.stagedText) : c.dim(h.stagedText);
  if (h.title) return `${c.bold(TITLE)}  ${styled}   ${staged}`;
  return h.staged ? `${styled} ${staged}` : styled;
}

/** Lines above the table (header and rule), below it (rule, detail) and the footer's two. */
function layout(s: State, width: number, height: number) {
  const tab = currentTab(s);
  const detail = s.help
    ? ""
    : tab.kind === "vars"
      ? varDetail(s)
      : tab.kind === "path"
        ? pathDetail(s)
        : dotenvDetail(s, tab.file);
  // the detail wraps, so a long path or value can be read whole; it gives back room on short screens
  const detailLines = wrap(
    detail,
    width,
    Math.max(1, Math.min(DETAIL_LINES, height - TOP - FOOTER - 4)),
  );
  const bodyHeight = Math.max(
    0,
    height - TOP - FOOTER - 1 - detailLines.length,
  );
  return { detailLines, bodyHeight };
}

const TOP = 2;
const FOOTER = 2;

/** What is under column `x`, line `y` (from 0) of the screen render would draw: a tab or a table row. */
export function hitTest(
  s: State,
  width: number,
  height: number,
  x: number,
  y: number,
): Mouse | undefined {
  if (y === 0) {
    const h = headerLayout(s, width);
    if (!h.all) return undefined;
    let from = h.title ? TITLE.length + 2 : 0;
    for (const [tab, label] of h.labels.entries()) {
      if (x >= from && x < from + label.length) return { kind: "tab", tab };
      from += label.length + 1;
    }
    return undefined;
  }
  if (s.help) return undefined;
  // below the column headings, within the rows shown
  const { bodyHeight } = layout(s, width, height);
  const line = y - TOP - 1;
  const list = bodyHeight - 1;
  const total = rowCount(s);
  if (line < 0 || line >= list) return undefined;
  const index = windowStart(s, cursorOf(s), total, list) + line;
  return index < total ? { kind: "row", index } : undefined;
}

export function render(
  s: State,
  width: number,
  height: number,
  style: Style,
): string[] {
  const c = styles(style.color);
  const out = [header(s, width, c), c.dim("─".repeat(Math.max(0, width)))];
  const tab = currentTab(s);

  // FOOTER lines: the keys, then the prompt, a message or the filter
  const footer = [c.dim(cell(KEYS[tab.kind], width))];
  if (s.prompt) {
    const masked = s.prompt.secret && !s.showSecrets;
    const length = [...s.prompt.value].length;
    // a long masked value is all bullets once cut, so the count is what shows each key landed
    const count = masked
      ? c.dim(`  (${length} character${length === 1 ? "" : "s"})`)
      : "";
    const countWidth = masked ? `  (${length} characters)`.length : 0;
    const last = [...s.prompt.value].at(-1) ?? "";
    const shown = !masked
      ? s.prompt.value
      : s.prompt.reveal
        ? "•".repeat(length - 1) + last
        : "•".repeat(length);
    const room = Math.max(1, width - s.prompt.label.length - 1 - countWidth);
    const chars = [...shown];
    const visible =
      chars.length > room
        ? "…" + chars.slice(chars.length - room + 1).join("")
        : shown;
    footer.push(
      c.bold(s.prompt.label) +
        visible +
        (style.color ? "\x1b[7m \x1b[0m" : "_") +
        count,
    );
  } else if (s.message) {
    footer.push(
      s.message.error
        ? c.red(cell(s.message.text, width))
        : c.green(cell(s.message.text, width)),
    );
  } else {
    footer.push(
      c.dim(cell(s.filter ? `filter: ${s.filter}  (esc clears)` : "", width)),
    );
  }

  const { detailLines, bodyHeight } = layout(s, width, height);
  const body = s.help
    ? HELP.map((l) => cell(l, width))
    : tab.kind === "vars"
      ? varLines(s, width, bodyHeight, c)
      : tab.kind === "path"
        ? pathLines(s, width, bodyHeight, c)
        : dotenvLines(s, tab.file, width, bodyHeight, c);

  for (let i = 0; i < bodyHeight; i++) out.push(body[i] ?? "");
  out.push(c.dim("─".repeat(Math.max(0, width))));
  for (const line of detailLines) out.push(cell(line, width));
  out.push(...footer);
  return out.slice(0, height);
}

function mask(name: string, value: string | undefined, s: State): string {
  if (value === undefined) return "";
  const v = value.replace(/\n/g, "\\n");
  return tilde(s.showSecrets ? v : masked(name, v), s.data.home);
}

/** "value", "old → new", "value  (unset)" */
function pairValue(
  name: string,
  r: { value?: string; newValue?: string; pending?: string },
  s: State,
  unsetWord: string,
): string {
  if (r.pending === "unset") return `${mask(name, r.value, s)}  (${unsetWord})`;
  if (r.pending === "new") return mask(name, r.newValue, s);
  if (r.pending === "set")
    return `${mask(name, r.value, s)} → ${mask(name, r.newValue, s)}`;
  return mask(name, r.value, s);
}

const markOf = (pending: string | undefined) =>
  pending === "new" || pending === "add"
    ? "+"
    : pending === "unset" || pending === "remove"
      ? "-"
      : pending
        ? "*"
        : " ";

function varLines(
  s: State,
  width: number,
  height: number,
  c: Styles,
): string[] {
  const rows = varViews(s);
  if (!rows.length)
    return [
      c.dim(s.filter ? "no variable matches the filter" : "no variables"),
    ];
  const nameW = Math.min(28, Math.max(8, ...rows.map((r) => r.name.length)));
  const byW = Math.min(32, Math.max(6, ...rows.map((r) => r.by.length)));
  const valueW = Math.max(10, width - nameW - byW - 6);
  const list = height - 1;
  const cursor = cursorOf(s);
  const start = windowStart(s, cursor, rows.length, list);
  const lines = [
    c.bold(
      clip(`  ${cell("NAME", nameW)}  ${cell("SET BY", byW)}  VALUE`, width),
    ),
  ];
  rows.slice(start, start + list).forEach((r: VarView, i) => {
    const plain = clip(
      `${markOf(r.pending)} ${cell(r.name, nameW)}  ${cellEnd(r.by, byW)}  ${cell(pairValue(r.name, r, s, "unset"), valueW)}`,
      width,
    );
    const color =
      r.pending === "unset"
        ? c.red
        : r.pending
          ? c.yellow
          : r.managed
            ? c.cyan
            : r.by.startsWith("(")
              ? c.dim
              : (x: string) => x;
    lines.push(start + i === cursor ? c.inverse(plain) : color(plain));
  });
  return lines;
}

function varDetail(s: State): string {
  const r = varViews(s)[cursorOf(s)];
  if (!r) return "";
  const from = r.managed
    ? s.data.windows
      ? "one of your variables"
      : "set by envhound"
    : r.source || r.by.startsWith("HK")
      ? `set at ${fullKey(r.by)}`
      : r.by === "(inherited)"
        ? "inherited from the program that started this shell"
        : s.data.windows
          ? "set by Windows"
          : "set by login or bash";
  const value = pairValue(r.name, r, s, "unset");
  return `${r.name}=${value}  (${from}${r.pending ? `, staged: ${r.pending}` : ""})`;
}

function pathLines(
  s: State,
  width: number,
  height: number,
  c: Styles,
): string[] {
  const rows = pathViews(s);
  if (!rows.length) return [c.dim("PATH is empty")];
  const byW = Math.min(32, Math.max(8, ...rows.map((r) => r.by.length)));
  // the directory gets all the room the other columns leave: it is cut only when it can't fit
  // ("   #  " before it, two spaces around ADDED BY, and room for "duplicate of #12")
  const longest = Math.max(
    9,
    ...rows.map((r) => [...tilde(r.dir, s.data.home)].length),
  );
  const dirW = Math.max(9, Math.min(longest, width - 6 - 2 - byW - 2 - 16));
  const list = height - 1;
  const cursor = cursorOf(s);
  const start = windowStart(s, cursor, rows.length, list);
  const lines = [
    c.bold(
      clip(`   #  ${cell("DIRECTORY", dirW)}  ${cell("ADDED BY", byW)}`, width),
    ),
  ];
  rows.slice(start, start + list).forEach((r: PathView, i) => {
    const index = start + i;
    const flag = r.pending
      ? `staged: ${r.pending}`
      : r.duplicateOf
        ? `duplicate of #${r.duplicateOf}`
        : !r.exists
          ? "missing"
          : "";
    const plain = clip(
      `${markOf(r.pending)} ${String(index + 1).padStart(2)}  ${cellEnd(tilde(r.dir, s.data.home), dirW)}  ${cellEnd(r.by, byW)}  ${cell(flag, Math.max(0, width - dirW - byW - 10))}`,
      width,
    );
    const color =
      r.pending === "remove"
        ? c.red
        : r.pending
          ? c.yellow
          : flag
            ? c.red
            : r.managed
              ? c.cyan
              : r.by.startsWith("(")
                ? c.dim
                : (x: string) => x;
    lines.push(index === cursor ? c.inverse(plain) : color(plain));
  });
  return lines;
}

function pathDetail(s: State): string {
  const r = pathViews(s)[cursorOf(s)];
  if (!r) return "";
  const from = r.managed
    ? s.data.windows
      ? "in your Path"
      : "added by envhound"
    : r.source || r.by.startsWith("HK")
      ? `added at ${fullKey(r.by)}`
      : r.by === "(initial)"
        ? "in the initial PATH bash starts with"
        : "inherited from the program that started this shell";
  return `${tilde(r.dir, s.data.home)}  (${from})`;
}

/** What a .env row means next to the shell, duplicates and problems first. */
function dotenvStatus(r: DotenvView, s: State): string {
  if (r.pending)
    return `staged: ${r.pending === "unset" ? "delete" : r.pending}`;
  if (r.problem) return r.problem;
  if (r.count > 1) return `defined ${r.count} times`;
  if (r.status === "conflict") return `shell has ${mask(r.key, r.current, s)}`;
  return r.status === "same" ? "same as shell" : "";
}

function dotenvLines(
  s: State,
  file: string,
  width: number,
  height: number,
  c: Styles,
): string[] {
  const rows = dotenvViews(s, file);
  const data = s.data.dotenv.find((d) => d.file === file);
  if (!rows.length) {
    if (s.filter) return [c.dim("no key matches the filter")];
    return [
      c.dim(
        data?.exists
          ? "no keys in this file: n adds one"
          : "this file does not exist yet: n adds a key, w creates it",
      ),
    ];
  }
  const keyW = Math.min(28, Math.max(3, ...rows.map((r) => r.key.length)));
  const valueW = Math.max(10, Math.min(48, width - keyW - 32));
  const statusW = Math.max(0, width - keyW - valueW - 12);
  const list = height - 1;
  const cursor = cursorOf(s);
  const start = windowStart(s, cursor, rows.length, list);
  const lines = [
    c.bold(
      clip(`  ${cell("KEY", keyW)}  LINE  ${cell("VALUE", valueW)}  `, width),
    ),
  ];
  rows.slice(start, start + list).forEach((r, i) => {
    const status = dotenvStatus(r, s);
    const line = r.line ? String(r.line).padStart(4) : "    ";
    const plain = clip(
      `${markOf(r.pending)} ${cell(r.key, keyW)}  ${line}  ${cell(pairValue(r.key, { ...r, value: r.expanded ?? r.value }, s, "delete"), valueW)}  ${cell(status, statusW)}`,
      width,
    );
    const color =
      r.pending === "unset"
        ? c.red
        : r.pending
          ? c.yellow
          : (r.problem && !r.warning) || r.count > 1
            ? c.red
            : r.problem
              ? c.yellow
              : r.status === "conflict"
                ? c.yellow
                : r.status === "same"
                  ? c.dim
                  : (x: string) => x;
    lines.push(start + i === cursor ? c.inverse(plain) : color(plain));
  });
  return lines;
}

function dotenvDetail(s: State, file: string): string {
  const data = s.data.dotenv.find((d) => d.file === file);
  const where = tilde(file, s.data.home);
  const counts = [
    data?.problems ? `${data.problems} problem(s)` : "",
    data?.warnings ? `${data.warnings} warning(s)` : "",
  ].filter(Boolean);
  const problems = counts.length
    ? ` · ${counts.join(", ")}, see envhound dotenv`
    : "";
  const r = dotenvViews(s, file)[cursorOf(s)];
  if (!r) return `${where}${data?.exists ? "" : " (new file)"}${problems}`;
  const at = r.line ? `line ${r.line} of ${where}` : `new in ${where}`;
  const conflict =
    r.status === "conflict"
      ? ": loaders such as dotenv keep the shell's value"
      : "";
  const from =
    r.template !== undefined && !r.pending
      ? `, expanded from ${mask(r.key, r.template, s)}`
      : "";
  return `${r.key}: ${at}${from}${conflict}${problems}`;
}
