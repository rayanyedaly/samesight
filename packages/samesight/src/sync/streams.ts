/**
 * The streams of an Edition 3 sync config, read in full or refused: lint, audit and the
 * verifier's stream checks all start from this.
 */

import { isAlias, isMap, isScalar, parse, parseDocument } from "yaml";

export interface Stream {
  name: string;
  ctes: Map<string, string>;
  /** Devices subscribe without being asked (auto_subscribe: true). */
  autoSubscribe: boolean;
  /** Labelled as the config names them: "query", or "queries[n]". */
  queries: { label: string; sql: string }[];
}

/** Keys this check reads or knows to carry no SQL. Anything else is refused, not skipped. */
const TOP_LEVEL = new Set(["config", "streams"]);
const STREAM_KEYS = new Set(["auto_subscribe", "priority", "with", "query", "queries"]);

/**
 * A name two keys of a top-level section share once read as strings (1 and "1", true and
 * "true", or a key and an alias of it), which YAML lets through and only one of which is
 * read: lint and audit cannot say which stream or bucket a query belongs to.
 */
export function repeatedName(yaml: string, section: "streams" | "bucket_definitions"): string | undefined {
  const doc = parseDocument(yaml, { logLevel: "silent" });
  const map = doc.get(section, true);
  if (!isMap(map)) return undefined;
  const seen = new Set<string>();
  for (const pair of map.items) {
    const key = isAlias(pair.key) ? pair.key.resolve(doc) : pair.key;
    if (!isScalar(key)) continue;
    const name = key.value === null ? "" : String(key.value);
    if (seen.has(name)) return name;
    seen.add(name);
  }
  return undefined;
}

/** The streams of an Edition 3 sync config; throws on anything it cannot read in full. */
export function parseStreams(yaml: string): Stream[] {
  // Warnings off: the yaml package prints them with lines of the file under them, which a
  // file from a pull request could make pose as a CI runner's command.
  const doc = parse(yaml, { logLevel: "error" }) as unknown;
  if (!isObject(doc)) throw new Error("the sync config is not a YAML mapping");
  const unknown = Object.keys(doc).filter((k) => !TOP_LEVEL.has(k));
  if (unknown.length) throw new Error(`the sync config has ${unknown.join(", ")}, which this check does not read; only streams are supported`);
  if (!isObject(doc.streams)) throw new Error("the sync config has no streams: section");
  const twice = repeatedName(yaml, "streams");
  if (twice !== undefined) throw new Error(`two streams are named ${twice}`);
  return Object.entries(doc.streams).map(([name, s]) => {
    if (!isObject(s)) throw new Error(`stream ${name} is not a mapping`);
    const extra = Object.keys(s).filter((k) => !STREAM_KEYS.has(k));
    if (extra.length) throw new Error(`stream ${name} has ${extra.join(", ")}, which this check does not read`);
    const ctes = s.with ?? {};
    if (!isObject(ctes) || !Object.values(ctes).every((v) => typeof v === "string")) throw new Error(`stream ${name}: with must map names to SQL strings`);
    if (s.query !== undefined && typeof s.query !== "string") throw new Error(`stream ${name}: query must be a SQL string`);
    if (s.queries !== undefined && !(Array.isArray(s.queries) && s.queries.every((q) => typeof q === "string"))) {
      throw new Error(`stream ${name}: queries must be a list of SQL strings`);
    }
    return {
      name,
      autoSubscribe: s.auto_subscribe === true,
      ctes: new Map(Object.entries(ctes as Record<string, string>)),
      queries: [
        ...(s.query !== undefined ? [{ label: "query", sql: s.query as string }] : []),
        ...((s.queries ?? []) as string[]).map((sql, n) => ({ label: `queries[${n}]`, sql })),
      ],
    };
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
