/**
 * `samesight lint`: known leak patterns in a PowerSync sync config (streams or sync rules),
 * found by reading the file alone. No database, no PowerSync, no policy file. A clean lint
 * proves nothing about what devices receive; `samesight-verify audit` tests that.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { isMap, isPair, isScalar, LineCounter, parseDocument, Scalar, visit } from "yaml";
import { parseSyncConfig, type SyncConfig } from "../sync/config.ts";
import { UNUSED_ALLOW } from "./allow-comments.ts";
import type { LintFinding } from "./finding.ts";
import type { Migrations } from "./migrations.ts";
import { clientScoped } from "./rules/client-scoped.ts";
import { notAutoSubscribed } from "./rules/not-auto-subscribed.ts";
import { personalColumns } from "./rules/personal-columns.ts";
import { rlsOff } from "./rules/rls-off.ts";
import { rlsOpen } from "./rules/rls-open.ts";
import { unreadableQuery } from "./rules/unreadable-query.ts";
import { unscopedQuery } from "./rules/unscoped-query.ts";
import { userMetadata } from "./rules/user-metadata.ts";

/** Where projects keep their sync config, tried in order when no file is named. */
export const SYNC_CONFIG_FILES = ["sync-config.yaml", "sync-rules.yaml", "powersync/sync-config.yaml", "powersync/sync-rules.yaml"];

/** 1-based, as findings give them. */
export interface Position {
  line: number;
  column: number;
}

export interface LintContext {
  file: string;
  text: string;
  config: SyncConfig;
  /** The project's migrations as read, when lint was given or found them. */
  migrations?: Migrations;
  /** Where a query starts, found by its YAML string, in the stream or bucket named when it has a copy there; undefined when it cannot be placed. */
  lineOf: (sql: string, owner?: string) => Position | undefined;
}

/** A rule: what it finds in one sync config, and its name, as findings and --allow use it. */
export type LintRule = ((context: LintContext) => LintFinding[]) & { readonly ruleName: string };

export function defineRule(name: string, run: (context: LintContext) => LintFinding[]): LintRule {
  return Object.assign(run, { ruleName: name });
}

export { RULE_INFO, type RuleInfo } from "./rule-info.ts";

export const RULES: LintRule[] = [unscopedQuery, clientScoped, userMetadata, unreadableQuery, notAutoSubscribed, rlsOff, rlsOpen, personalColumns];

/** Every rule's name, as findings and --allow use it: the rules, then unused-allow, which reports allow comments that allow nothing. */
export const RULE_NAMES = [...RULES.map((r) => r.ruleName), UNUSED_ALLOW];

/** Every rule's findings for one sync config; throws when the file cannot be read as one. */
export function lintSyncConfig(text: string, file: string, rules: LintRule[] = RULES, migrations?: Migrations): LintFinding[] {
  const config = parseSyncConfig(text);
  const context: LintContext = { file, text, config, lineOf: lineFinder(text), ...(migrations ? { migrations } : {}) };
  return rules.flatMap((rule) => rule(context));
}

/** Where Supabase keeps migrations, read when no --migrations is given. */
export const MIGRATIONS_DIR = "supabase/migrations";

/** The first of the usual sync config paths that exists under `dir`. */
export function findSyncConfig(dir: string): string | undefined {
  return SYNC_CONFIG_FILES.find((f) => existsSync(join(dir, f)));
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Finds where a query starts in `text`: the 1-based line and column of the YAML string
 * that holds it (its first content line, for a | or > block), matched with all spacing
 * collapsed. Comments and keys never match, and neither does a longer query that starts
 * the same way. A query written more than once is placed at its copy in the stream or bucket
 * `owner` names (an alias, *name, counts as a copy where it stands), else, when no owner is
 * named, at its first copy; one that is no string in the file, or has no copy in the stream
 * or bucket named, has no position, so it is never placed in another stream.
 */
export function lineFinder(text: string): (sql: string, owner?: string) => Position | undefined {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines });
  const at = new Map<string, { position: Position; owner?: string }[]>();
  const record = (key: string, position: Position, owner: string | undefined) => {
    const copies = at.get(key) ?? [];
    if (!at.has(key)) at.set(key, copies);
    copies.push({ position, ...(owner !== undefined ? { owner } : {}) });
  };
  visit(doc, {
    Scalar(role, node, path) {
      // A key names a value; it is never a query.
      if (role === "key" || typeof node.value !== "string" || !node.range) return;
      const key = collapse(node.value);
      if (!key) return;
      const start = lines.linePos(node.range[0]);
      let position: Position = { line: start.line, column: start.col };
      if (node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED) {
        // A block starts at its | or >; the query at the first content line's indentation.
        const line = start.line + (/^\n*/.exec(node.value)?.[0].length ?? 0) + 1;
        const indent = / */y;
        indent.lastIndex = lines.lineStarts[line - 1] ?? 0;
        position = { line, column: (indent.exec(text)?.[0].length ?? 0) + 1 };
      }
      record(key, position, ownerOf(path));
    },
    Alias(_, node, path) {
      // Each string the alias brings in (one, or those of a map or list) counts as a copy where the alias stands.
      const target = node.resolve(doc);
      if (!node.range || !target) return;
      const start = lines.linePos(node.range[0]);
      const owner = ownerOf(path);
      const add = (s: unknown) => {
        if (isScalar(s) && typeof s.value === "string" && collapse(s.value)) record(collapse(s.value), { line: start.line, column: start.col }, owner);
      };
      if (isScalar(target)) add(target);
      else visit(target, { Scalar: (k, s) => (k === "key" ? undefined : add(s)) });
    },
  });
  return (sql, owner) => {
    const copies = at.get(collapse(sql));
    if (owner === undefined) return copies?.[0]?.position;
    return copies?.find((c) => c.owner === owner)?.position;
  };
}

/** The stream or bucket a node sits in: the key under the top-level streams or bucket_definitions. */
function ownerOf(path: readonly unknown[]): string | undefined {
  for (let i = 0; i + 2 < path.length; i++) {
    const section = path[i];
    if (!isPair(section) || !isScalar(section.key) || !["streams", "bucket_definitions"].includes(String(section.key.value))) continue;
    if (!isMap(path[i - 1]) || i - 1 !== 1) continue;
    const entry = path[i + 2];
    // As the parsed config names it: a null key (null:, ~:) is "".
    if (isPair(entry) && isScalar(entry.key)) return entry.key.value === null ? "" : String(entry.key.value);
  }
  return undefined;
}

/** Where `sql` starts in `text`; see lineFinder. */
export function lineOf(text: string, sql: string): Position | undefined {
  return lineFinder(text)(sql);
}
