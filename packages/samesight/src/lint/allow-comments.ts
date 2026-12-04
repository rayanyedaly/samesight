/**
 * `# samesight-allow: <rule>[:<name>][, ...] -- <reason>` comments in a sync config: a
 * finding accepted next to the query it is about, with why, in the same diff as the query.
 * A comment at the end of a line covers the YAML node that starts first on that line; one on
 * a line of its own covers the node that starts first on the next line holding neither a
 * comment nor nothing; one before the document's first key covers the whole file. A node is
 * a key with its value or an item of a list, covered from where it starts to where it ends,
 * not by whole lines, so a node that starts on the same line after it (flow style) is not.
 * Comments are read from the YAML itself, so a # inside a SQL string is never one, and lines
 * are counted as the YAML parser counts them.
 */

import { isMap, isPair, isScalar, isSeq, LineCounter, Parser, parseDocument, visit } from "yaml";
import { named, safe } from "../exposure/text.ts";
import type { LintFinding } from "./finding.ts";

/** The rule unused allow comments are reported under. */
export const UNUSED_ALLOW = "unused-allow";

export interface AllowEntry {
  rule: string;
  /** A stream, bucket, table, policy or column among the finding's subjects, as --allow takes it. */
  name?: string;
}

export interface AllowComment {
  /** 1-based, where the comment is. */
  line: number;
  column: number;
  entries: AllowEntry[];
  reason: string;
  /** What it covers: the node's first and last lines, and its offsets in the text; or the whole file. */
  scope: Scope | "file";
  /** Why it allows nothing, when it is written wrong; it is then reported, never applied. */
  problem?: string;
}

export interface Scope {
  from: number;
  to: number;
  start: number;
  end: number;
  /** Where each line starts in the text, to place a finding's line and column. */
  lineStarts: readonly number[];
}

/** How the comment is written, in the messages that say it is wrong. */
export const ALLOW_FORM = "# samesight-allow: <rule>[:<name>] -- <reason>";

const MARKER = /^#\s*samesight-allow\b/;

/** The allow comments in a sync config's text, each with the lines it covers or what is wrong with it. */
export function allowComments(text: string, rules: readonly string[]): AllowComment[] {
  const counter = new LineCounter();
  const found: { offset: number; source: string }[] = [];
  const walk = (token: unknown): void => {
    if (!token || typeof token !== "object") return;
    const t = token as { type?: string; offset?: number; source?: string };
    if (t.type === "comment" && typeof t.offset === "number" && typeof t.source === "string") found.push({ offset: t.offset, source: t.source });
    for (const value of Object.values(token)) {
      if (Array.isArray(value)) for (const v of value) walk(v);
      else if (value && typeof value === "object") walk(value);
    }
  };
  for (const token of new Parser(counter.addNewLine).parse(text)) walk(token);
  const comments = found.filter((c) => MARKER.test(c.source));
  if (!comments.length) return [];

  // Lines as the parser counts them: only a line feed ends one.
  const lineStarts = counter.lineStarts;
  const count = lineStarts.length;
  const lineText = (n: number) => text.slice(lineStarts[n - 1] ?? text.length, lineStarts[n] ?? text.length).replace(/\r?\n$/, "");
  const starts = nodeStarts(text);
  let first = Number.POSITIVE_INFINITY;
  for (const start of starts.keys()) first = Math.min(first, start);
  return comments.map((c): AllowComment => {
    const { line, col } = counter.linePos(c.offset);
    const parsed = parse(safe(c.source), rules);
    const comment = { line, column: col, ...parsed };
    const before = lineText(line).slice(0, col - 1);
    const node = (target: number): Scope => {
      const at = starts.get(target);
      const start = lineStarts[target - 1] ?? text.length;
      return at ? { from: target, to: at.to, start: at.start, end: at.end, lineStarts } : { from: target, to: target, start, end: start, lineStarts };
    };
    if (before.trim()) return { ...comment, scope: node(line) };
    if (line < first) return { ...comment, scope: "file" };
    let next = line + 1;
    while (next <= count && /^\s*(#.*)?$/.test(lineText(next))) next++;
    // Nothing after it, or indented deeper than the line after it: it may be about the lines
    // above, unless the line before it opens the block the next line is in (a key ending in :
    // with a list at its own indentation after it, or a lone -).
    let previous = line - 1;
    while (previous >= 1 && /^\s*(#.*)?$/.test(lineText(previous))) previous--;
    const indent = (n: number) => /^\s*/.exec(lineText(n))?.[0].length ?? 0;
    const opens = previous >= 1 && /:\s*(#.*)?$|^\s*-\s*$/.test(lineText(previous)) && indent(previous) <= indent(next);
    const deeper = col - 1 > indent(next) && !opens;
    const misplaced =
      next > count ? "nothing follows it" : deeper ? `it is indented deeper than line ${next}, the first after it, so it may be meant for the lines above; put it right above the query or stream it is about, at that line's indentation` : undefined;
    return { ...comment, scope: node(next), ...(misplaced && !parsed.problem ? { problem: misplaced } : {}) };
  });
}

/** A name from a comment as messages repeat it: quoted when it is not a plain name, and when cut short, with the cut marked outside the quotes. */
const shown = (name: string) => (name.length > 80 ? `${JSON.stringify(name.slice(0, 80))} (cut)` : named(name));

/** The entries and reason of one comment, or what is wrong with it. */
function parse(source: string, rules: readonly string[]): Pick<AllowComment, "entries" | "reason" | "problem"> {
  const body = /^#\s*samesight-allow\s*:(.*)$/.exec(source);
  if (!body) return { entries: [], reason: "", problem: `write it as ${ALLOW_FORM}` };
  const [list = "", ...rest] = (body[1] ?? "").split(/\s--(?:\s|$)/);
  if (!rest.length && /\s--|--\s/.test(list)) return { entries: [], reason: "", problem: `put a space on each side of the -- before the reason, as in ${ALLOW_FORM}` };
  const reason = rest.join(" -- ").trim();
  const entries = list
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e): AllowEntry => {
      const at = e.indexOf(":");
      return at === -1 ? { rule: e } : { rule: e.slice(0, at).trim(), name: e.slice(at + 1).trim() };
    });
  if (!entries.length) return { entries, reason, problem: `it names no rule; write it as ${ALLOW_FORM}` };
  const unknown = entries.filter((e) => !rules.includes(e.rule)).map((e) => shown(e.rule));
  if (unknown.length) return { entries, reason, problem: `no rule is named ${unknown.join(", ")}; the rules are ${rules.filter((r) => r !== UNUSED_ALLOW).join(", ")}` };
  if (entries.some((e) => e.rule === UNUSED_ALLOW)) return { entries, reason, problem: `${UNUSED_ALLOW} cannot be allowed by a comment; fix the comment it reports, or use --allow ${UNUSED_ALLOW}` };
  if (!reason) return { entries, reason, problem: `it gives no reason; say why after --, as in ${ALLOW_FORM}` };
  return { entries, reason };
}

/**
 * For each line a YAML node starts on, the node that starts first there (the widest, of
 * those starting at the same place): a key and its value, or an item of a list, with its
 * offsets and its last line.
 */
function nodeStarts(text: string): Map<number, { start: number; end: number; to: number }> {
  const counter = new LineCounter();
  const doc = parseDocument(text, { lineCounter: counter, logLevel: "silent" });
  const out = new Map<number, { start: number; end: number; to: number }>();
  const line = (offset: number) => counter.linePos(offset).line;
  const add = (start: number, end: number) => {
    const from = line(start);
    // An end offset sits just past the node, often at the start of the next line.
    const node = { start, end, to: line(Math.max(start, end - 1)) };
    const had = out.get(from);
    if (!had || start < had.start || (start === had.start && end > had.end)) out.set(from, node);
  };
  visit(doc, {
    Pair(_, pair) {
      if (!isPair(pair)) return;
      const key = pair.key as { range?: [number, number, number] } | null;
      const value = pair.value as { range?: [number, number, number] } | null;
      const start = key?.range?.[0] ?? value?.range?.[0];
      const end = value?.range?.[1] ?? key?.range?.[1];
      if (start !== undefined && end !== undefined) add(start, end);
    },
    Seq(_, seq) {
      if (!isSeq(seq)) return;
      for (const item of seq.items) {
        if ((isScalar(item) || isMap(item) || isSeq(item)) && item.range) add(item.range[0], item.range[1]);
      }
    },
  });
  return out;
}

/**
 * Splits one file's findings by its allow comments, and reports, as unused-allow warnings,
 * each comment written wrong and each entry that matches no finding where the comment
 * stands. Entries for the rules in `incomplete` (those that could not run in full, such as
 * the RLS rules with no migrations read) are never called unused: their finding may be
 * there all the same.
 */
export function applyAllowComments(
  file: string,
  findings: LintFinding[],
  comments: AllowComment[],
  incomplete: readonly string[] = [],
): { kept: LintFinding[]; allowed: LintFinding[]; unused: LintFinding[] } {
  const used = new Set<AllowEntry>();
  const kept: LintFinding[] = [];
  const allowed: LintFinding[] = [];
  const matches = (e: AllowEntry, f: LintFinding) => e.rule === f.rule && (e.name === undefined || (f.subjects ?? []).includes(e.name));
  for (const f of findings) {
    const by = comments.filter((c) => !c.problem && covers(c, f) && c.entries.some((e) => matches(e, f)));
    for (const c of by) for (const e of c.entries) if (matches(e, f)) used.add(e);
    const first = by[0];
    if (first) allowed.push({ ...f, allowedBy: { comment: { line: first.line, reason: first.reason } } });
    else kept.push(f);
  }
  const unused: LintFinding[] = [];
  const report = (c: AllowComment, message: string, rules: string[]) =>
    unused.push({ rule: UNUSED_ALLOW, level: "warning", file, line: c.line, column: c.column, message, subjects: rules });
  for (const c of comments) {
    if (c.problem) {
      report(c, `this samesight-allow comment allows nothing: ${c.problem}`, c.entries.map((e) => e.rule));
      continue;
    }
    const idle = c.entries.filter((e) => !used.has(e) && !incomplete.includes(e.rule));
    if (!idle.length) continue;
    const named = [...new Set(idle.map((e) => (e.name === undefined ? e.rule : `${e.rule}:${shown(e.name)}`)))].join(", ");
    const where = c.scope === "file" ? "in this file" : c.scope.from === c.scope.to ? `on line ${c.scope.from}` : `on lines ${c.scope.from}-${c.scope.to}`;
    const all = idle.length === c.entries.length;
    report(c, `${all ? "this samesight-allow comment allows" : `${named} in this samesight-allow comment allows`} nothing: there is no ${named} finding ${where} for it to allow`, idle.map((e) => e.rule));
  }
  return { kept, allowed, unused };
}

/** Whether the finding stands inside what the comment covers: by its line and column, not its line alone. */
function covers(c: AllowComment, f: LintFinding): boolean {
  if (c.scope === "file") return true;
  if (f.line === undefined) return false;
  const lineStart = c.scope.lineStarts[f.line - 1];
  if (lineStart === undefined) return false;
  const at = lineStart + (f.column ?? 1) - 1;
  return at >= c.scope.start && at < c.scope.end;
}
