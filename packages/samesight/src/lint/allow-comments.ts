/**
 * `# samesight-allow: <rule>[:<name>][, ...] -- <reason>` comments in a sync config: a
 * finding accepted next to the query it is about, with why, in the same diff as the query.
 * A comment at the end of a line covers the YAML node that starts on that line; one on a
 * line of its own covers the node that starts on the next line holding neither a comment
 * nor nothing; one before the document's first key covers the whole file. Comments are read
 * from the YAML itself, so a # inside a SQL string is never one.
 */

import { isMap, isPair, isScalar, isSeq, LineCounter, Parser, parseDocument, visit } from "yaml";
import { safe } from "../exposure/text.ts";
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
  /** The lines it covers, or the whole file. */
  scope: { from: number; to: number } | "file";
  /** Why it allows nothing, when it is written wrong; it is then reported, never applied. */
  problem?: string;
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

  const lines = text.split(/\r?\n|\r/);
  const starts = nodeStarts(text);
  const first = Math.min(...starts.keys());
  return comments.map((c) => {
    const { line, col } = counter.linePos(c.offset);
    const before = (lines[line - 1] ?? "").slice(0, col - 1);
    const node = (target: number) => ({ from: target, to: starts.get(target) ?? target });
    let scope: AllowComment["scope"];
    if (before.trim()) scope = node(line);
    else if (!Number.isFinite(first) || line < first) scope = "file";
    else {
      let next = line + 1;
      while (next <= lines.length && /^\s*(#.*)?$/.test(lines[next - 1] ?? "")) next++;
      scope = node(next);
    }
    return { line, column: col, ...parse(safe(c.source), rules), scope };
  });
}

/** The entries and reason of one comment, or what is wrong with it. */
function parse(source: string, rules: readonly string[]): Pick<AllowComment, "entries" | "reason" | "problem"> {
  const body = /^#\s*samesight-allow\s*:(.*)$/.exec(source);
  if (!body) return { entries: [], reason: "", problem: `write it as ${ALLOW_FORM}` };
  const [list = "", ...rest] = (body[1] ?? "").split(/\s--(?:\s|$)/);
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
  const unknown = entries.filter((e) => !rules.includes(e.rule)).map((e) => e.rule);
  if (unknown.length) return { entries, reason, problem: `no rule is named ${unknown.join(", ")}; the rules are ${rules.join(", ")}` };
  if (entries.some((e) => e.rule === UNUSED_ALLOW)) return { entries, reason, problem: `${UNUSED_ALLOW} cannot be allowed by a comment; fix the comment it reports, or use --allow ${UNUSED_ALLOW}` };
  if (!reason) return { entries, reason, problem: `it gives no reason; say why after --, as in ${ALLOW_FORM}` };
  return { entries, reason };
}

/**
 * For each line a YAML node starts on, the last line of the widest node starting there: a
 * key and its value, or an item of a list.
 */
function nodeStarts(text: string): Map<number, number> {
  const counter = new LineCounter();
  const doc = parseDocument(text, { lineCounter: counter, logLevel: "silent" });
  const out = new Map<number, number>();
  const line = (offset: number) => counter.linePos(offset).line;
  const add = (start: number, end: number) => {
    // An end offset sits just past the node, often at the start of the next line.
    const from = line(start);
    const to = line(Math.max(start, end - 1));
    out.set(from, Math.max(out.get(from) ?? from, to));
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
 * Splits one file's findings by its allow comments, and reports each comment that allows
 * nothing (written wrong, or matching no finding where it stands) as an unused-allow warning.
 */
export function applyAllowComments(file: string, findings: LintFinding[], comments: AllowComment[]): { kept: LintFinding[]; allowed: LintFinding[]; unused: LintFinding[] } {
  const used = new Set<AllowComment>();
  const kept: LintFinding[] = [];
  const allowed: LintFinding[] = [];
  for (const f of findings) {
    const by = comments.filter((c) => !c.problem && covers(c, f) && c.entries.some((e) => e.rule === f.rule && (e.name === undefined || (f.subjects ?? []).includes(e.name))));
    for (const c of by) used.add(c);
    const first = by[0];
    if (first) allowed.push({ ...f, allowedBy: { comment: { line: first.line, reason: first.reason } } });
    else kept.push(f);
  }
  const unused = comments
    .filter((c) => !used.has(c))
    .map((c): LintFinding => {
      const named = [...new Set(c.entries.map((e) => (e.name === undefined ? e.rule : `${e.rule}:${e.name}`)))].join(", ");
      const where = c.scope === "file" ? "in this file" : c.scope.from === c.scope.to ? `on line ${c.scope.from}` : `on lines ${c.scope.from}-${c.scope.to}`;
      const why = c.problem ?? `there is no ${named} finding ${where} for it to allow`;
      return { rule: UNUSED_ALLOW, level: "warning", file, line: c.line, column: c.column, message: `this samesight-allow comment allows nothing: ${why}`, subjects: c.entries.map((e) => e.rule) };
    });
  return { kept, allowed, unused };
}

function covers(c: AllowComment, f: LintFinding): boolean {
  if (c.scope === "file") return true;
  return f.line !== undefined && f.line >= c.scope.from && f.line <= c.scope.to;
}
