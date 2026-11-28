/**
 * `samesight exposure --against <ref>` output: what a change to the sync configs, or to the
 * migrations under them, does to who receives which tables and columns, as text or JSON. It
 * says what the files show, as the map does: wider only where more users surely get
 * something, and never that a change is safe.
 */

import { type Audience, audienceText } from "../lint/audience.ts";
import { type ExposureDiff, type QueryChange, surelyWidens, type TableDiff, type Unread, widens } from "./diff.ts";
import { command } from "../lint/github.ts";
import { repoPath, type Unreadable } from "../lint/finding.ts";
import { columnText, MATCHED_BY } from "./format.ts";
import type { ExposureMap } from "./map.ts";
import { mdBlock, mdCode, named, safe } from "./text.ts";

/** One sync config compared with the commit. */
export interface DiffedConfig {
  /** As the user named it. */
  file: string;
  diff: ExposureDiff;
  /** The map of the file as it is now, where the queries the diff names are placed. */
  after: ExposureMap;
  /** Where a query starts in the file as it is now; undefined when it cannot be placed. */
  lineOf: (sql: string) => { line: number } | undefined;
  /** Whether the commit holds the file: when not, all it sends counts as newly sent. */
  inCommit: boolean;
}

/**
 * One line of a table's block: a label (empty for a line that goes with the one above it), its
 * text, and SQL shown after the text, on the same line in text and as a code block in Markdown.
 */
interface Entry {
  label: string;
  text: string;
  sql?: string;
}

/**
 * A labelled line of a block, its text lined up with the others'. Text from the files is put
 * on the line whole, so no name or SQL can start a line of its own.
 */
const line = (label: string, text: string) => `  ${label.padEnd(16)}  ${safe(text)}`;
const entryLine = (e: Entry) => line(e.label, e.sql === undefined ? e.text : `${e.text}  ${oneLine(e.sql)}`);

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The text for each config, then one line saying what reaches more users than in the commit. */
export function formatExposureDiff(configs: DiffedConfig[], ref: string): string {
  const sections = configs.map((c) => configText(c, ref).join("\n\n"));
  return [...sections, summary(configs, ref, named), MATCHED_BY].join("\n\n");
}

function configText(c: DiffedConfig, ref: string): string[] {
  const { diff, file } = c;
  const head = `== ${named(file)}, against ${named(ref)} ==`;
  if (!diff.changed) return [head, "No change."];
  const kind = diff.kind ? [`Was ${kindName(diff.kind.before)}, now ${kindName(diff.kind.after)}.`] : [];
  const unread = unreadEntries(c).map((e) => safe(`${e.label}: ${e.text}`));
  return [head, ...kind, ...diff.tables.map((t) => [`${named(t.table)}: ${tableTitle(t)}`, ...tableEntries(c, t).map(entryLine)].join("\n")), ...(unread.length ? [unread.join("\n")] : [])];
}

/** The queries the change made unreadable, and those it made readable. */
function unreadEntries(c: DiffedConfig): Entry[] {
  return [
    ...c.diff.unread.added.map((u) => ({ label: "could not read", text: `${queryName(c, u)}: ${u.reason}` })),
    ...c.diff.unread.removed.map((u) => ({ label: "read now, could not before", text: `${u.stream}, ${u.query}` })),
  ];
}

const kindName = (k: ExposureMap["kind"]) => (k === "streams" ? "sync streams" : "sync rules");

/** What happened to the table, in its title. */
function tableTitle(t: TableDiff): string {
  if (t.status === "added") return t.columns.known.before ? "newly sent" : "sent now (a query that could not be read may have sent it before)";
  // Columns no longer all known: a query it cannot read now may still send the table.
  if (t.status === "removed") return widens(t) ? "no longer sent by a query it can read; one it cannot read may send it" : "no longer sent";
  // The table's audience first; what else it sends more of, where the audience does not say it.
  const more = surelyWidens(t) ? "sends more" : widens(t) ? "may send more" : "";
  switch (t.audience.direction) {
    case "wider":
      return "reaches more users";
    case "narrower":
      return more ? `reaches fewer users, but ${more}` : "reaches fewer users";
    case "changed":
      return more ? `reaches other users, and ${more}` : "reaches other users";
    default:
      return more || "changed";
  }
}

/** The lines under a table's title: what changed in who receives it, its columns and its queries. */
function tableEntries(c: DiffedConfig, t: TableDiff): Entry[] {
  const out: Entry[] = [];
  const { before, after } = t.audience;
  if (t.status === "added" && after) out.push(entry("to", audienceText(after)));
  else if (t.status === "removed" && before) out.push(entry("was to", audienceText(before)));
  else if (t.audience.direction && before && after) out.push(entry("was to", audienceText(before)), entry("now to", audienceText(after)));

  for (const [to, names] of grouped(t.columns.added.map((col) => [col.audience, columnText(col)]))) out.push(entry("columns added", `${names.join(", ")}: to ${to}`));
  // A column a * the schema did not know may have sent: listed because it now surely reaches more users.
  const maybe = t.columns.added.filter((col) => col.before);
  if (maybe.length) out.push(entry("", `(${maybe.map((col) => col.name).join(", ")} may have been sent before by a * whose columns were not known)`));
  if (t.status !== "removed") {
    const dropped = t.columns.removed.map((col) => columnText(col));
    if (dropped.length) out.push(entry("columns dropped", dropped.join(", ")));
  }
  // Columns that moved as the table did need only their names; others say from whom to whom.
  const tableChange = changeText(t.audience);
  for (const [direction, label] of [
    ["wider", "columns wider"],
    ["narrower", "columns narrower"],
    ["changed", "columns moved"],
  ] as const) {
    const byChange = new Map<string, string[]>();
    for (const col of t.columns.audience.filter((x) => x.change.direction === direction)) {
      const key = changeText(col.change);
      byChange.set(key, [...(byChange.get(key) ?? []), columnText(col)]);
    }
    for (const [change, names] of byChange) out.push(entry(label, change === tableChange ? names.join(", ") : `${names.join(", ")}: ${change}`));
  }
  if (t.status === "changed" && t.columns.known.before !== t.columns.known.after) {
    out.push(entry("columns", t.columns.known.after ? "all known now; some were not before (a * the schema did not define, or a query that could not be read)" : "not all known now (a * the schema does not define, or a query that cannot be read)"));
  }
  for (const r of t.columns.renamed) {
    const change = r.change?.before && r.change.after ? `; was to ${audienceText(r.change.before)}, now to ${audienceText(r.change.after)}` : "";
    out.push(entry("columns renamed", `${columnText(r)} (was ${r.was})${change}`));
  }
  for (const p of t.columns.personal) {
    const tag = (m: typeof p.before) => (m ? `${m.category}${m.source === "comment" ? ", marked in its comment" : ", by its name"}` : "not personal");
    out.push(entry("personal", `${p.name}: was ${tag(p.before)}, now ${tag(p.after)}`));
  }

  if (t.status === "changed") {
    for (const q of t.queries.added) out.push(entry("query added", `${queryName(c, q)}: to ${audienceText(q.audience)}`));
    for (const q of t.queries.removed) out.push(entry("query dropped", `${q.stream}, ${q.query}: was to ${audienceText(q.audience)}`));
  }
  for (const q of t.queries.changed) out.push(...changedQuery(c, t, q));
  return out;
}

const entry = (label: string, text: string): Entry => ({ label, text });

/** An audience change in words, or "" when a side is missing. */
const changeText = (c: { before?: Audience; after?: Audience }) => (c.before && c.after ? `was to ${audienceText(c.before)}, now to ${audienceText(c.after)}` : "");

/** Columns grouped by the audience they reach, in the order first met. */
function grouped(items: [Audience, string][]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [audience, name] of items) {
    const key = audienceText(audience);
    out.set(key, [...(out.get(key) ?? []), name]);
  }
  return out;
}

/** A query as the file now places it: stream, label, file and line. */
function queryName(c: DiffedConfig, q: { stream: string; query: string; sql: string }): string {
  const at = c.lineOf(q.sql);
  return `${q.stream}, ${q.query}  (${at ? `${c.file}:${at.line}` : c.file})`;
}

function changedQuery(c: DiffedConfig, t: TableDiff, q: QueryChange): Entry[] {
  const now = c.after.tables.find((x) => x.table === t.table)?.queries.find((x) => x.stream === q.stream && x.query === q.query.after);
  const label = q.query.before === q.query.after ? q.query.after : `${q.query.after} (was ${q.query.before})`;
  const out = [entry("query edited", now ? queryName(c, { ...now, query: label }) : `${q.stream}, ${label}`)];
  if (q.sql) out.push({ label: "", text: "was", sql: q.sql.before }, { label: "", text: "now", sql: q.sql.after });
  if (q.audience?.before && q.audience.after) out.push(entry("", `was to ${audienceText(q.audience.before)}; now to ${audienceText(q.audience.after)}`));
  for (const d of q.decidedBy ?? []) {
    if (d.before !== undefined && d.after !== undefined) out.push({ label: "", text: `${d.name} was`, sql: d.before }, { label: "", text: `${d.name} now`, sql: d.after });
    else if (d.after !== undefined) out.push({ label: "", text: `${d.name} added`, sql: d.after });
    else if (d.before !== undefined) out.push({ label: "", text: `${d.name} dropped`, sql: d.before });
  }
  if (q.autoSubscribe) out.push(entry("", q.autoSubscribe.after ? "now sent to every device without the app asking" : "now sent only when the app subscribes"));
  if (q.columns?.added.length) out.push(entry("", `sends now: ${q.columns.added.join(", ")}`));
  if (q.columns?.removed.length) out.push(entry("", `no longer sends: ${q.columns.removed.join(", ")}`));
  return out;
}

/** SQL on one line, so the block stays one entry per line. */
const oneLine = (sql: string) => sql.replace(/[\p{Cc}\u2028\u2029\s]+/gu, " ").trim();

/** What reaches more users than in the commit, over every config; never that the rest is safe. */
function summary(configs: DiffedConfig[], ref: string, show: (name: string) => string): string {
  const name = (c: DiffedConfig, t: TableDiff) => (configs.length > 1 ? `${show(t.table)} (${show(c.file)})` : show(t.table));
  const sure = configs.flatMap((c) => c.diff.tables.filter(surelyWidens).map((t) => name(c, t)));
  const maybe = configs.flatMap((c) => c.diff.tables.filter((t) => widens(t) && !surelyWidens(t)).map((t) => name(c, t)));
  const unread = configs.reduce((n, c) => n + c.diff.unread.added.length, 0);
  const against = show(ref);
  const unsure = [
    ...(maybe.length ? [`${count(maybe.length, "table")} may send more, since not all ${maybe.length === 1 ? "its" : "their"} columns are known now: ${maybe.join(", ")}.`] : []),
    ...(unread ? [`${count(unread, "query", "queries")} that cannot be read ${unread === 1 ? "is" : "are"} new since ${against}, and may send anything.`] : []),
  ];
  if (sure.length) return [`${count(sure.length, "table")} ${sure.length === 1 ? "reaches" : "reach"} more users, or more columns, than in ${against}: ${sure.join(", ")}.`, ...unsure].join(" ");
  if (unsure.length) return [`No table is known to reach more users than in ${against}, but:`, ...unsure].join(" ");
  const changed = configs.reduce((n, c) => n + c.diff.tables.length, 0);
  if (changed || configs.some((c) => c.diff.changed)) return `Nothing reaches more users than in ${against}, as far as the files show; ${count(changed, "table")} changed otherwise.`;
  return `No change in who receives which tables and columns since ${against}.`;
}

/** The JSON report: each config's diff, the queries the files now place given their line. */
export function exposureDiffJson(
  configs: DiffedConfig[],
  run: { ref: string; commit: string; files: string[]; migrations: string | null; commitMigrations: string | null; unreadable: { file: string; error: string }[] },
) {
  return {
    version: 1,
    against: { ref: run.ref, commit: run.commit },
    files: run.files,
    migrations: run.migrations,
    commitMigrations: run.commitMigrations,
    widened: configs.some((c) => c.diff.widened),
    changed: configs.some((c) => c.diff.changed),
    diffs: configs.map((c) => {
      const at = (sql: string) => {
        const p = c.lineOf(sql);
        return p ? { line: p.line } : {};
      };
      return {
        file: c.file,
        inCommit: c.inCommit,
        ...c.diff,
        tables: c.diff.tables.map((t) => ({ ...t, queries: { ...t.queries, added: t.queries.added.map((q) => ({ ...q, ...at(q.sql) })) } })),
        unread: { added: c.diff.unread.added.map((u: Unread) => ({ ...u, ...at(u.sql) })), removed: c.diff.unread.removed },
      };
    }),
    unreadable: run.unreadable,
  };
}

/** What the run said besides the comparison: notes, and the files it could not compare. */
export interface DiffRun {
  notes: string[];
  unreadable: Unreadable[];
}

/**
 * The comparison as Markdown, for a pull request's job summary: the summary first, then each
 * config with the tables that reach more users (or may) shown, the other changes folded away.
 * Every name and SQL from the files is in inline code or a code block, so a sync config cannot
 * add links, mentions, headings or HTML to the page.
 */
export function formatExposureDiffMarkdown(configs: DiffedConfig[], ref: string, run: DiffRun): string {
  const out = [`### Sync exposure compared with ${mdCode(named(ref))}`];
  if (configs.length) out.push(`**${summary(configs, ref, (name) => mdCode(named(name)))}**`);
  for (const c of configs) {
    out.push(`#### ${mdCode(named(c.file))}`);
    if (!c.inCommit) out.push(`Not in ${mdCode(named(ref))}, so all it sends counts as newly sent.`);
    if (!c.diff.changed) {
      out.push("No change.");
      continue;
    }
    if (c.diff.kind) out.push(`Was ${kindName(c.diff.kind.before)}, now ${kindName(c.diff.kind.after)}.`);
    const shown = c.diff.tables.filter(widens);
    const folded = c.diff.tables.filter((t) => !widens(t));
    for (const t of shown) out.push(tableMarkdown(c, t));
    if (folded.length) {
      const what = count(folded.length, shown.length ? "other changed table" : "changed table");
      out.push(`<details><summary>${what}</summary>`, ...folded.map((t) => tableMarkdown(c, t)), "</details>");
    }
    const unread = unreadEntries(c);
    // Under a paragraph of their own: right after a table's list, they would join it.
    if (unread.length) out.push("**Queries it cannot read, or can read now**", markdownEntries(unread).join("\n"));
  }
  if (run.unreadable.length) out.push("**Could not compare**", mdBlock(run.unreadable.map((u) => `${u.file}: ${u.error}`).join("\n")));
  if (run.notes.length) out.push("**Notes**", mdBlock(run.notes.join("\n")));
  out.push(MATCHED_BY);
  return out.join("\n\n");
}

function tableMarkdown(c: DiffedConfig, t: TableDiff): string {
  return [`**${mdCode(named(t.table))}: ${tableTitle(t)}**`, "", ...markdownEntries(tableEntries(c, t))].join("\n");
}

/** Entries as a list: a labelled one a bullet, an unlabelled one a bullet under it, SQL a code block under that. */
function markdownEntries(entries: Entry[]): string[] {
  const out: string[] = [];
  let parent = false;
  for (const e of entries) {
    const under = !e.label && parent;
    if (e.label) parent = true;
    out.push(`${under ? "  - " : "- "}${e.label ? `${e.label}: ${mdCode(e.text)}` : mdCode(e.text)}`);
    if (e.sql !== undefined) out.push(mdBlock(e.sql, under ? "    " : "  ", "sql"));
  }
  return out;
}

/**
 * GitHub Actions annotations for what reaches more users than in `ref`: an error where it
 * surely does, a warning where it may, at each query of the table the change added or edited
 * (every query that now sends the table, when the change is elsewhere, such as a migration).
 */
export function exposureDiffGithub(configs: DiffedConfig[], ref: string, run: DiffRun): string {
  const title = "samesight exposure";
  const against = named(ref);
  const lines: string[] = [];
  for (const c of configs) {
    const file = repoPath(c.file);
    for (const t of c.diff.tables.filter(widens)) {
      const message = safe(`${named(t.table)}: ${tableTitle(t)}, compared with ${against}`);
      const at = queryLines(c, t);
      for (const line of at.length ? at : [undefined]) lines.push(command(surelyWidens(t) ? "error" : "warning", { file, line, title }, message));
    }
    for (const u of c.diff.unread.added) {
      lines.push(command("warning", { file, line: c.lineOf(u.sql)?.line, title }, safe(`${u.stream}, ${u.query} cannot be read (${u.reason}) and is new since ${against}, so it may send anything`)));
    }
  }
  for (const u of run.unreadable) lines.push(command("error", { title }, safe(`${u.file}: ${u.error}`)));
  return lines.join("\n");
}

/** The lines of the queries a change to the table added or edited, else of all that now send it; sorted, once each. */
function queryLines(c: DiffedConfig, t: TableDiff): number[] {
  const now = c.after.tables.find((x) => x.table === t.table)?.queries ?? [];
  const edited = t.queries.changed.flatMap((q) => now.filter((x) => x.stream === q.stream && x.query === q.query.after));
  const touched = [...t.queries.added, ...edited];
  const lines = (touched.length ? touched : now).map((q) => c.lineOf(q.sql)?.line).filter((n): n is number => n !== undefined);
  return [...new Set(lines)].sort((a, b) => a - b);
}
