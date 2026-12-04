import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { defineRule, findSyncConfig, lineFinder, lineOf, lintSyncConfig, RULE_NAMES, RULES } from "./lint.ts";
import { applyMigrations } from "./migrations.ts";

const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "samesight-lint-"));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const streams = "config:\n  edition: 3\n\nstreams:\n  user_data:\n    auto_subscribe: true\n    queries:\n      - SELECT * FROM lists WHERE owner_id = auth.user_id()\n";

describe("lintSyncConfig", () => {
  it("runs each rule on the parsed config, and places queries by line and column", () => {
    const rule = defineRule("test", ({ file, config, lineOf }) =>
      config.streams.flatMap((s) => s.queries.map((q) => ({ rule: "test", level: "info" as const, file, ...lineOf(q.sql), message: s.name }))),
    );
    expect(lintSyncConfig(streams, "sync-config.yaml", [rule])).toStrictEqual([{ rule: "test", level: "info", file: "sync-config.yaml", line: 8, column: 9, message: "user_data" }]);
  });

  it("throws on a file that is not a sync config it can read", () => {
    expect(() => lintSyncConfig("streams: [1]\n", "x.yaml")).toThrow(/no streams: section/);
  });
});

describe("RULE_NAMES", () => {
  // One config and migration that every rule has something to say about.
  const everything = [
    "config:\n  edition: 3\nstreams:",
    "  everything:\n    query: SELECT * FROM customers",
    "  by_param:\n    auto_subscribe: true\n    query: SELECT * FROM todos WHERE list_id = subscription.parameter('list')",
    "  by_metadata:\n    auto_subscribe: true\n    query: SELECT * FROM tasks WHERE team_id = auth.parameter('user_metadata') ->> 'team'",
    "  odd:\n    auto_subscribe: true\n    query: SELECT * FROM lists JOIN shares ON shares.list_id = lists.id WHERE lists.owner_id = auth.user_id()",
    "  org_members:\n    auto_subscribe: true\n    query: SELECT * FROM members WHERE org_id IN (SELECT org_id FROM members WHERE user_id = auth.user_id())",
    "",
  ].join("\n");
  const migrations = applyMigrations([
    { file: "m.sql", sql: "create policy open on customers using (true);\ncreate table members (id uuid primary key, org_id uuid, user_id uuid references auth.users, email text);" },
  ]);

  it("are the rules' own names, each on every finding the rule makes, so --allow reaches each one", () => {
    expect(RULE_NAMES).toEqual(["unscoped-query", "client-scoped", "user-metadata", "unreadable-query", "not-auto-subscribed", "rls-off", "rls-open", "personal-columns", "unused-allow"]);
    for (const rule of RULES) {
      const found = lintSyncConfig(everything, "s.yaml", [rule], migrations);
      expect(found.length, rule.ruleName).toBeGreaterThan(0);
      expect(new Set(found.map((f) => f.rule)), rule.ruleName).toEqual(new Set([rule.ruleName]));
    }
  });
});

describe("lineOf", () => {
  it("places a query at its first content line, whatever the spacing, and gives up on what it cannot find", () => {
    const text = "streams:\n  s:\n    query: |\n      SELECT *\n        FROM todos\n";
    expect(lineOf(text, "SELECT  *\nFROM todos")).toEqual({ line: 4, column: 7 });
    expect(lineOf(text, "SELECT id FROM lists")).toBeUndefined();
    expect(lineOf(text, "")).toBeUndefined();
    expect(lineOf("q: >-\n\n  SELECT 1\n", "SELECT 1")).toEqual({ line: 3, column: 3 });
    // A quoted string starts at its quote; a flow sequence's items each where they start.
    expect(lineOf('q: "SELECT\\n 2"\n', "SELECT 2")).toEqual({ line: 1, column: 4 });
    expect(lineOf("q: [SELECT 3, SELECT 4]\n", "SELECT 4")).toEqual({ line: 1, column: 15 });
  });

  it("places a query written in two streams or buckets at the copy in the one named", () => {
    const text = "streams:\n  public:\n    query: SELECT * FROM products\n  admin:\n    with:\n      p: SELECT * FROM products\n    query: SELECT * FROM products\n";
    const at = lineFinder(text);
    // A stream or bucket with no copy gets no position, never another one's.
    expect([at("SELECT * FROM products"), at("SELECT * FROM products", "admin"), at("SELECT * FROM products", "nowhere")]).toEqual([
      { line: 3, column: 12 },
      { line: 6, column: 10 },
      undefined,
    ]);
    const rules = "bucket_definitions:\n  a:\n    data:\n      - SELECT * FROM menu\n  b:\n    data:\n      - SELECT * FROM menu\n";
    expect(lineFinder(rules)("SELECT * FROM menu", "b")).toEqual({ line: 7, column: 9 });
    // Lint names each stream's own copy.
    const twice = "config:\n  edition: 3\nstreams:\n  a:\n    auto_subscribe: true\n    query: SELECT * FROM products\n  b:\n    auto_subscribe: true\n    query: SELECT * FROM products\n";
    expect(lintSyncConfig(twice, "s.yaml").map((f) => [f.subjects?.[0], f.line])).toEqual([
      ["a", 6],
      ["b", 9],
    ]);
  });

  it("places every rule's finding at its own stream's copy of a query written in two", () => {
    const pair = (sql: string, auto = true) =>
      `config:\n  edition: 3\nstreams:\n  a:\n    auto_subscribe: ${auto}\n    query: ${sql}\n  b:\n    auto_subscribe: ${auto}\n    query: ${sql}\n`;
    const members = applyMigrations([{ file: "m.sql", sql: "create table members (id uuid primary key, org_id uuid, user_id uuid references auth.users, email text);\nalter table members enable row level security;" }]);
    const cases: [string, string, boolean, typeof members | undefined][] = [
      ["client-scoped", "SELECT * FROM todos WHERE list_id = subscription.parameter('list')", true, undefined],
      ["client-scoped", "SELECT * FROM docs WHERE id = subscription.parameter('id') AND auth.parameter('app_metadata') ->> 'role' = 'admin'", true, undefined],
      ["user-metadata", "SELECT * FROM tasks WHERE team_id = auth.parameter('user_metadata') ->> 'team'", true, undefined],
      ["unreadable-query", "SELECT * FROM lists JOIN shares ON shares.list_id = lists.id WHERE lists.owner_id = auth.user_id()", true, undefined],
      ["not-auto-subscribed", "SELECT * FROM notes WHERE owner_id = auth.user_id()", false, undefined],
      ["personal-columns", "SELECT * FROM members WHERE org_id IN (SELECT org_id FROM members WHERE user_id = auth.user_id())", true, members],
    ];
    for (const [name, sql, auto, migrations] of cases) {
      const rule = RULES.find((r) => r.ruleName === name);
      if (!rule) throw new Error(name);
      const found = lintSyncConfig(pair(sql, auto), "s.yaml", [rule], migrations);
      expect(found.map((f) => [f.subjects?.[0], f.line]), name).toEqual([
        ["a", 6],
        ["b", 9],
      ]);
    }
    // The RLS rules name a table's first query: stream b's, not stream a's CTE with the same text.
    const cte = "config:\n  edition: 3\nstreams:\n  a:\n    auto_subscribe: true\n    with:\n      mine: SELECT * FROM notes WHERE owner_id = auth.user_id()\n    query: SELECT * FROM lists WHERE id IN mine\n  b:\n    auto_subscribe: true\n    query: SELECT * FROM notes WHERE owner_id = auth.user_id()\n";
    const open = applyMigrations([{ file: "m.sql", sql: "create table notes (id uuid primary key, owner_id uuid);\ncreate policy open on notes using (true);\ncreate table lists (id uuid primary key);\nalter table lists enable row level security;" }]);
    for (const name of ["rls-off", "rls-open"]) {
      const rule = RULES.find((r) => r.ruleName === name);
      if (!rule) throw new Error(name);
      expect(lintSyncConfig(cte, "s.yaml", [rule], open).map((f) => [f.subjects?.[0], f.line]), name).toEqual([["notes", 11]]);
    }
  });

  it("places a query an alias repeats at the alias, in its own stream", () => {
    const text = "config:\n  edition: 3\nstreams:\n  a:\n    auto_subscribe: true\n    query: &q SELECT * FROM lists\n  b:\n    auto_subscribe: true\n    query: *q\n";
    expect(lineFinder(text)("SELECT * FROM lists", "b")).toEqual({ line: 9, column: 12 });
    // An alias to a whole stream, or to a list of queries, counts where it stands too.
    const stream = "streams:\n  a: &base\n    query: SELECT * FROM todos\n  b: *base\n";
    expect(lineFinder(stream)("SELECT * FROM todos", "b")).toEqual({ line: 4, column: 6 });
    const list = "streams:\n  a:\n    queries: &qs\n      - SELECT * FROM todos\n  b:\n    queries: *qs\n";
    expect(lineFinder(list)("SELECT * FROM todos", "b")).toEqual({ line: 6, column: 14 });
    // A number an alias repeats is no query, and breaks nothing.
    expect(lineFinder("x: &n 5\ny: *n\nq: SELECT 1\n")("SELECT 1")).toEqual({ line: 3, column: 4 });
    // A key is never taken for a query.
    expect(lineFinder("x-note:\n  SELECT * FROM secrets: 1\n")("SELECT * FROM secrets")).toBeUndefined();
    expect(lintSyncConfig(text, "s.yaml").map((f) => [f.subjects?.[0], f.line])).toEqual([
      ["a", 6],
      ["b", 9],
    ]);
  });

  it("matches whole strings only: not a comment, not a longer query that starts the same", () => {
    const text = [
      "streams:",
      "  # SELECT * FROM todos",
      "  a:",
      "    query: SELECT * FROM todos WHERE owner_id = auth.user_id()",
      "  b:",
      "    query: SELECT * FROM todos",
      "",
    ].join("\n");
    expect(lineOf(text, "SELECT * FROM todos")).toEqual({ line: 6, column: 12 });
    // The same query twice is placed at its first copy.
    expect(lineOf("a:\n  query: SELECT 1\nb:\n  query: SELECT 1\n", "SELECT 1")).toEqual({ line: 2, column: 10 });
  });
});

describe("findSyncConfig", () => {
  it("takes the first usual path that exists", () => {
    const dir = tempDir();
    expect(findSyncConfig(dir)).toBeUndefined();
    mkdirSync(join(dir, "powersync"));
    writeFileSync(join(dir, "powersync", "sync-rules.yaml"), "");
    expect(findSyncConfig(dir)).toBe("powersync/sync-rules.yaml");
    writeFileSync(join(dir, "sync-config.yaml"), "");
    expect(findSyncConfig(dir)).toBe("sync-config.yaml");
  });
});

describe("samesight lint", () => {
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, "lint", ...args], { cwd, encoding: "utf8" });

  it("accepts a finding a samesight-allow comment covers, says so, and ignores comments with --no-allow-comments", { timeout: 30_000 }, () => {
    const dir = tempDir();
    const leak = streams.replace("      - SELECT * FROM lists WHERE owner_id = auth.user_id()", "      # samesight-allow: unscoped-query -- lists are shared\n      - SELECT * FROM lists");
    writeFileSync(join(dir, "sync-config.yaml"), leak);
    const quiet = run(dir);
    expect([quiet.status, quiet.stdout]).toEqual([0, "No problems found.\n1 finding allowed by a samesight-allow comment\n"]);
    const json = JSON.parse(run(dir, "--format", "json").stdout);
    expect([json.exitCode, json.allowed.map((f: { rule: string; line: number; allowedBy: unknown }) => [f.rule, f.line, f.allowedBy])]).toEqual([0, [["unscoped-query", 9, { comment: { line: 8, reason: "lists are shared" } }]]]);
    const strict = run(dir, "--no-allow-comments");
    expect([strict.status, strict.stdout]).toEqual([1, expect.stringMatching(/^sync-config\.yaml:9 {2}error {4}stream user_data, queries\[0\] sends every row of lists/)]);
    writeFileSync(join(dir, "sync-config.yaml"), streams.replace("      - SELECT", "      # samesight-allow: unscoped-query\n      - SELECT"));
    const stale = run(dir);
    expect([stale.status, stale.stdout]).toEqual([0, expect.stringMatching(/^sync-config\.yaml:8 {2}warning {2}this samesight-allow comment allows nothing: it gives no reason; .* {2}\(unused-allow\)\n1 warning\n$/)]);
  });

  it("exits 0 on a clean config, and 2 when there is no config or it cannot be read", { timeout: 30_000 }, () => {
    const dir = tempDir();
    const none = run(dir);
    expect(none.status).toBe(2);
    expect(none.stderr).toMatch(/^samesight: no sync config found \(tried .*\); name one: samesight lint <file>$/m);
    writeFileSync(join(dir, "sync-config.yaml"), streams);
    const clean = run(dir);
    expect([clean.status, clean.stdout.trim()]).toEqual([0, "No problems found."]);
    writeFileSync(join(dir, "bad.yaml"), "streams: [1]\n");
    const bad = run(dir, "sync-config.yaml", "bad.yaml");
    expect(bad.status).toBe(2);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toMatch(/^samesight: bad.yaml: cannot be read as a sync config: .*; fix the YAML, or name another file\n1 of 2 file\(s\) could not be read/m);
    // A file that is not there is a path to fix, not YAML.
    const gone = run(dir, "gone.yaml");
    expect([gone.status, gone.stderr]).toEqual([2, expect.stringMatching(/^samesight: gone.yaml: cannot be read as a sync config: ENOENT.*; check the path, or name another file$/m)]);
    // A YAML error ends with the line it points at: the fix goes below it.
    writeFileSync(join(dir, "broken.yaml"), "streams:\n  a: b: c\n");
    const broken = run(dir, "broken.yaml");
    expect([broken.status, broken.stderr]).toEqual([2, expect.stringMatching(/^samesight: broken.yaml: cannot be read as a sync config: .* at line 2, column 6:\n\n {2}a: b: c\n {5}\^\nfix the YAML, or name another file\n/m)]);
    // Findings in the readable file still print; the unreadable one still fails the run.
    writeFileSync(join(dir, "open.yaml"), "config:\n  edition: 3\nstreams:\n  all:\n    auto_subscribe: true\n    query: SELECT * FROM customers\n");
    const mixed = run(dir, "open.yaml", "bad.yaml");
    expect([mixed.status, mixed.stdout]).toEqual([2, expect.stringMatching(/^open.yaml:6 {2}error .*\n1 error\n$/)]);
  });

  it("accepts --allow for a known rule, reports what it allowed, and refuses an unknown rule", { timeout: 30_000 }, () => {
    const dir = tempDir();
    writeFileSync(join(dir, "sync-config.yaml"), "config:\n  edition: 3\nstreams:\n  all:\n    auto_subscribe: true\n    query: SELECT * FROM customers\n");
    expect(run(dir).status).toBe(1);
    const allowed = run(dir, "--allow", "unscoped-query:customers");
    expect([allowed.status, allowed.stdout]).toEqual([0, "No problems found.\n1 finding allowed by --allow\n"]);
    const typo = run(dir, "--allow", "unscoped-querry");
    expect([typo.status, typo.stderr]).toEqual([2, expect.stringMatching(/^samesight: --allow names no rule unscoped-querry; the rules are /)]);
  });

  it("prints one JSON object on stdout with --format json, keeping notes on stderr", { timeout: 30_000 }, () => {
    const dir = tempDir();
    writeFileSync(join(dir, "sync-config.yaml"), "config:\n  edition: 3\nstreams:\n  all:\n    auto_subscribe: true\n    query: SELECT * FROM customers\n");
    writeFileSync(join(dir, "bad.yaml"), "streams: [1]\n");
    const out = run(dir, "sync-config.yaml", "bad.yaml", "--format", "json");
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/note: no supabase\/migrations here/);
    const version = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
    expect(JSON.parse(out.stdout)).toEqual({
      $schema: `https://unpkg.com/samesight@${version}/schema/lint.schema.json`,
      version: 1,
      tool: "samesight",
      toolVersion: version,
      files: ["sync-config.yaml", "bad.yaml"],
      rlsChecked: false,
      findings: [expect.objectContaining({ rule: "unscoped-query", level: "error", file: "sync-config.yaml", line: 6, column: 12, subjects: ["all", "customers"] })],
      allowed: [],
      unreadable: [{ file: "bad.yaml", error: "the sync config has no streams: section" }],
      errors: 1,
      warnings: 0,
      notes: 0,
      exitCode: 2,
    });
    const xml = run(dir, "--format", "xml");
    expect([xml.status, xml.stderr]).toEqual([2, 'samesight: --format must be text, json, sarif or github, not "xml"\n']);
  });

  it("prints one JSON document saying why when lint cannot run, as well as the message on stderr", { timeout: 30_000 }, () => {
    const empty = tempDir();
    const cases: [string, string[], RegExp][] = [
      [empty, [], /^no sync config found \(tried /],
      [empty, ["--allow", "unscoped-querry"], /^--allow names no rule unscoped-querry; the rules are /],
      [empty, ["--frob"], /^unknown option '--frob'; see samesight --help$/],
    ];
    const dir = tempDir();
    writeFileSync(join(dir, "sync-config.yaml"), "config:\n  edition: 3\nstreams:\n  all:\n    auto_subscribe: true\n    query: SELECT * FROM customers\n");
    cases.push([dir, ["--migrations", "nowhere"], /^no migrations directory at nowhere; check the path given to --migrations$/]);
    for (const [cwd, args, error] of cases) {
      const out = run(cwd, ...args, "--format", "json");
      const doc = JSON.parse(out.stdout);
      expect([out.status, doc.exitCode, doc.version, doc.tool, doc.files, doc.findings, doc.error], args.join(" ")).toEqual([2, 2, 1, "samesight", [], [], expect.stringMatching(error)]);
      expect(out.stderr, args.join(" ")).toBe(`samesight: ${doc.error}\n`);
    }
  });

  it("prints one SARIF log with --format sarif, with the same exit codes", { timeout: 30_000 }, () => {
    const dir = tempDir();
    writeFileSync(join(dir, "sync-config.yaml"), "config:\n  edition: 3\nstreams:\n  all:\n    auto_subscribe: true\n    query: SELECT * FROM customers\n");
    writeFileSync(join(dir, "bad.yaml"), "streams: [1]\n");
    const sarif = (...args: string[]) => {
      const out = run(dir, ...args, "--format", "sarif");
      const log = JSON.parse(out.stdout);
      return { status: out.status, stderr: out.stderr, run: log.runs[0], version: log.version };
    };
    const failed = sarif();
    expect([failed.status, failed.version, failed.run.tool.driver.name]).toEqual([1, "2.1.0", "samesight"]);
    expect(failed.stderr).toMatch(/note: no supabase\/migrations here/);
    expect(failed.run.results).toEqual([
      expect.objectContaining({ ruleId: "unscoped-query", level: "error", locations: [{ physicalLocation: { artifactLocation: { uri: "sync-config.yaml" }, region: { startLine: 6, startColumn: 12 } } }] }),
    ]);
    expect(failed.run.invocations).toEqual([{ executionSuccessful: true }]);
    const allowed = sarif("--allow", "unscoped-query");
    expect([allowed.status, allowed.run.results[0].suppressions]).toEqual([0, [{ kind: "external", justification: "allowed with --allow unscoped-query" }]]);
    const bad = sarif("sync-config.yaml", "bad.yaml");
    expect([bad.status, bad.run.invocations[0].executionSuccessful, bad.run.results.length]).toEqual([2, false, 1]);
    expect(bad.stderr).toMatch(/bad.yaml: cannot be read as a sync config/);
  });

  it("prints GitHub workflow commands with --format github, with the same exit codes", { timeout: 30_000 }, () => {
    const dir = tempDir();
    writeFileSync(join(dir, "sync-config.yaml"), "config:\n  edition: 3\nstreams:\n  all:\n    auto_subscribe: true\n    query: SELECT * FROM customers\n");
    writeFileSync(join(dir, "bad.yaml"), "streams: [1]\n");
    const failed = run(dir, "--format", "github");
    expect([failed.status, failed.stdout]).toEqual([
      1,
      "::error file=sync-config.yaml,line=6,col=12,title=samesight unscoped-query::stream all, query sends every row of customers to every user: nothing in it reads the requesting user (auth.user_id()) or a token claim\n",
    ]);
    const allowed = run(dir, "--allow", "unscoped-query", "--format", "github");
    expect([allowed.status, allowed.stdout]).toEqual([0, "::notice::1 finding allowed by --allow\n"]);
    const bad = run(dir, "bad.yaml", "--format", "github");
    expect([bad.status, bad.stdout]).toEqual([2, "::error file=bad.yaml::could not read: the sync config has no streams: section\n"]);
  });
});
