import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lineFinder } from "../lint/lint.ts";
import { applyMigrations } from "../lint/migrations.ts";
import { parseSyncConfig } from "../sync/config.ts";
import { diffExposure } from "./diff.ts";
import { type DiffedConfig, type DiffRun, exposureDiffGithub, exposureDiffJson, formatExposureDiff, formatExposureDiffMarkdown } from "./diff-format.ts";
import { MATCHED_BY } from "./format.ts";
import { exposureMap, type Schema } from "./map.ts";

const corpus = (name: string) => readFileSync(new URL(`../../../../corpus/${name}`, import.meta.url), "utf8");

function schemaOf(...sql: string[]): Schema {
  const m = applyMigrations(sql.map((s, n) => ({ file: `${n}.sql`, sql: s })));
  return (table) => m.tables.get(table);
}

const APP = `
  create table lists (id uuid primary key, name text, owner_id uuid references auth.users, is_public boolean);
  create table members (id uuid primary key, org_id uuid not null, user_id uuid not null references auth.users, email text, role text);
  create table notes (id uuid primary key, owner_id uuid references auth.users, body text);`;
const SCHEMA = schemaOf(APP);

const TODO_SCHEMA = schemaOf(`
  create table lists (id uuid primary key, created_at timestamptz, name text not null, owner_id uuid not null references auth.users (id));
  create table todos (id uuid primary key, description text not null, created_by uuid references auth.users (id), list_id uuid not null references lists (id));`);

/** Sync streams, each with its queries, every one auto-subscribed unless named in `onDemand`. */
function streams(body: Record<string, string[]>, onDemand: string[] = [], extra = ""): string {
  const each = Object.entries(body).map(
    ([name, queries]) => `  ${name}:\n    auto_subscribe: ${!onDemand.includes(name)}\n${extra}    queries:\n${queries.map((q) => `      - ${q}`).join("\n")}`,
  );
  return `config:\n  edition: 3\nstreams:\n${each.join("\n")}\n`;
}

/** One config compared: the text before and after, as the CLI would map them. */
function diffed(before: string, after: string, schema: Schema = SCHEMA, file = "sync-config.yaml", schemaAfter = schema): DiffedConfig {
  const was = exposureMap(parseSyncConfig(before), schema);
  const now = exposureMap(parseSyncConfig(after), schemaAfter);
  return { file, diff: diffExposure(was, now), after: now, lineOf: lineFinder(after), inCommit: true };
}

const text = (configs: DiffedConfig[], ref = "main") => formatExposureDiff(configs, ref);
const OWN_LISTS = "SELECT id, name FROM lists WHERE owner_id = auth.user_id()";
const OWN_NOTES = "SELECT id, body FROM notes WHERE owner_id = auth.user_id()";

describe("formatExposureDiff", () => {
  it("names the file and the ref as given, and says when nothing changed", () => {
    const yaml = streams({ s: [OWN_LISTS] });
    expect(text([diffed(yaml, yaml)])).toBe(["== sync-config.yaml, against main ==", "No change.", "No change in who receives which tables and columns since main.", MATCHED_BY].join("\n\n"));
  });

  it("the planted to-do leak: todos reach every user, through the query that lost its owner filter", () => {
    const out = text([diffed(corpus("real/powersync-js-todolist.yaml"), corpus("planted/missing-owner-filter.yaml"), TODO_SCHEMA)], "origin/main");
    expect(out).toBe(
      [
        "== sync-config.yaml, against origin/main ==",
        [
          "todos: reaches more users",
          "  was to            only the owner of its lists row (lists.owner_id)",
          "  now to            every user",
          "  columns wider     id, description, created_by, list_id",
          "  query edited      user_data, queries[1]  (sync-config.yaml:14)",
          "                    was  SELECT todos.* FROM todos INNER JOIN lists ON todos.list_id = lists.id WHERE lists.owner_id = auth.user_id()",
          "                    now  SELECT todos.* FROM todos INNER JOIN lists ON todos.list_id = lists.id",
          "                    was to only the owner of its lists row (lists.owner_id); now to every user",
        ].join("\n"),
        "1 table reaches more users, or more columns, than in origin/main: todos.",
        MATCHED_BY,
      ].join("\n\n"),
    );
  });

  it("a table newly sent, and one no longer sent", () => {
    const out = text([diffed(streams({ n: [OWN_NOTES] }), streams({ l: [OWN_LISTS] }))]);
    expect(out).toContain(["lists: newly sent", "  to                only the row's owner (owner_id)", "  columns added     id, name: to only the row's owner (owner_id)"].join("\n"));
    expect(out).toContain(["notes: no longer sent", "  was to            only the row's owner (owner_id)"].join("\n"));
    expect(out).not.toContain("columns dropped");
    expect(out).toContain("1 table reaches more users, or more columns, than in main: lists.");
  });

  it("tags a likely personal column added, and says what it reaches", () => {
    const out = text([diffed(streams({ s: ["SELECT id FROM members WHERE user_id = auth.user_id()"] }), streams({ s: ["SELECT id, email FROM members WHERE user_id = auth.user_id()"] }))]);
    expect(out).toContain("  columns added     email [contact]: to only the row's owner (user_id)");
    expect(out).toContain("                    sends now: email");
    expect(out).toContain("members: sends more");
  });

  it("a column dropped, and a column whose audience moved other than the table's", () => {
    const out = text([
      diffed(
        streams({ own: ["SELECT id, email FROM members WHERE user_id = auth.user_id()"], all: ["SELECT id, role FROM members"] }),
        streams({ own: ["SELECT id FROM members WHERE user_id = auth.user_id()"], all: ["SELECT id, email FROM members"] }),
      ),
    ]);
    expect(out).toContain("  columns dropped   role");
    expect(out).toContain("  columns wider     email [contact]: was to only the row's owner (user_id), now to every user");
  });

  it("an audience it cannot rank is 'reaches other users', never wider or narrower", () => {
    const out = text([diffed(streams({ s: [OWN_LISTS] }), streams({ s: ["SELECT id, name FROM lists WHERE is_public"] }))]);
    expect(out).toContain("lists: reaches other users");
    expect(out).toContain("Nothing reaches more users than in main, as far as the files show; 1 table changed otherwise.");
  });

  it("a narrower table says fewer, and never that the change is safe", () => {
    const out = text([diffed(streams({ s: ["SELECT id, name FROM lists"] }), streams({ s: [OWN_LISTS] }))]);
    expect(out).toContain("lists: reaches fewer users");
    expect(out).toContain("  columns narrower  id, name");
    expect(out.toLowerCase()).not.toMatch(/\bsafe\b/);
  });

  it("queries added and dropped, an on-demand stream turned automatic, and a personal marker", () => {
    const out = text([
      diffed(
        streams({ s: [OWN_NOTES], gone: ["SELECT id FROM notes WHERE owner_id = auth.user_id()"] }, ["s"]),
        streams({ s: [OWN_NOTES], more: ["SELECT id FROM notes WHERE owner_id = auth.user_id() AND body IS NOT NULL"] }),
        SCHEMA,
        "sync-config.yaml",
        schemaOf(APP, "comment on column notes.body is 'samesight:personal=health';"),
      ),
    ]);
    expect(out).toContain("  query added       more, queries[0]  (sync-config.yaml:");
    expect(out).toContain("  query dropped     gone, queries[0]: was to only the row's owner (owner_id)");
    expect(out).toContain("now sent to every device without the app asking");
    expect(out).toContain("  personal          body: was not personal, now health, marked in its comment");
  });

  it("an edited CTE shows its SQL before and after", () => {
    const at = (who: string) => streams({ s: ["SELECT id, name FROM lists WHERE org_id IN mine"] }, [], `    with:\n      mine: SELECT org_id FROM ${who} WHERE user_id = auth.user_id()\n`);
    const out = text([diffed(at("admins"), at("members"))]);
    expect(out).toContain("with.mine was  SELECT org_id FROM admins WHERE user_id = auth.user_id()");
    expect(out).toContain("with.mine now  SELECT org_id FROM members WHERE user_id = auth.user_id()");
    expect(out).toContain("Nothing reaches more users than in main");
  });

  it("queries that cannot be read: new ones may send anything, and ones read again are said", () => {
    const unreadable = "SELECT * FROM lists UNION SELECT * FROM lists";
    const added = text([diffed(streams({ s: [OWN_LISTS] }), streams({ s: [OWN_LISTS], t: [unreadable] }))]);
    expect(added).toContain("could not read: t, queries[0]  (sync-config.yaml:");
    expect(added).toMatch(/1 query that cannot be read is new since main, and may send anything\.$/m);
    const removed = text([diffed(streams({ s: [OWN_LISTS], t: [unreadable] }), streams({ s: [OWN_LISTS] }))]);
    expect(removed).toContain("read now, could not before: t, queries[0]");
  });

  it("says when sync rules became streams", () => {
    const rules = "bucket_definitions:\n  b:\n    parameters: SELECT request.user_id() AS user_id\n    data:\n      - SELECT id, name FROM lists WHERE owner_id = bucket.user_id\n";
    expect(text([diffed(rules, streams({ s: [OWN_LISTS] }))])).toContain("Was sync rules, now sync streams.");
  });

  it("names the file of each table that widened when there are several", () => {
    const one = diffed(streams({ s: [OWN_LISTS] }), streams({ s: ["SELECT id, name FROM lists"] }), SCHEMA, "a.yaml");
    const two = diffed(streams({ s: [OWN_NOTES] }), streams({ s: [OWN_NOTES] }), SCHEMA, "b.yaml");
    const out = text([one, two]);
    expect(out).toContain("== a.yaml, against main ==");
    expect(out).toContain("== b.yaml, against main ==\n\nNo change.");
    expect(out).toContain("1 table reaches more users, or more columns, than in main: lists (a.yaml).");
  });

  it("puts every SQL text on one line", () => {
    const out = text([diffed(streams({ s: [OWN_LISTS] }), streams({ s: ['"SELECT id, name\\n  FROM lists"'] }))]);
    expect(out).toContain("now  SELECT id, name FROM lists");
  });
});

describe("formatExposureDiff, each kind of entry", () => {
  const NO_NOTES = schemaOf("create table lists (id uuid primary key, name text, owner_id uuid references auth.users);");

  it("a table changed in no way that reaches more users is 'changed', with the query's own line", () => {
    const out = text([diffed(streams({ s: [OWN_LISTS] }), streams({ s: [`${OWN_LISTS} AND name IS NOT NULL`] }))]);
    expect(out).toContain("lists: changed\n");
    expect(out).not.toContain("sends more");
  });

  it("a column moved between audiences it cannot rank says so", () => {
    const out = text([
      diffed(
        streams({ own: ["SELECT id, email FROM members WHERE user_id = auth.user_id()"], all: ["SELECT id FROM members"] }),
        streams({ own: ["SELECT id FROM members WHERE user_id = auth.user_id()"], org: ["SELECT id, email FROM members WHERE org_id = auth.parameter('org_id')"], all: ["SELECT id FROM members"] }),
      ),
    ]);
    expect(out).toContain("  columns moved     email [contact]: was to only the row's owner (user_id), now to members of the row's group, through claim org_id");
  });

  it("a query found again under another label says what it was, and what it no longer sends", () => {
    const out = text([diffed(streams({ s: [OWN_NOTES, "SELECT id, name FROM lists"] }), streams({ s: ["SELECT id FROM lists"] }))]);
    expect(out).toContain("  query edited      s, queries[0] (was queries[1])  (sync-config.yaml:7)");
    expect(out).toContain("                    no longer sends: name");
  });

  it("a CTE added and one dropped", () => {
    const yaml = (where: string, ctes: string) => streams({ s: [`SELECT id, name FROM lists WHERE ${where}`] }, [], ctes);
    const with1 = "    with:\n      mine: SELECT org_id FROM members WHERE user_id = auth.user_id()\n";
    const added = text([diffed(yaml("owner_id = auth.user_id()", ""), yaml("org_id IN mine", with1))]);
    expect(added).toContain("with.mine added  SELECT org_id FROM members WHERE user_id = auth.user_id()");
    const dropped = text([diffed(yaml("org_id IN mine", with1), yaml("owner_id = auth.user_id()", ""))]);
    expect(dropped).toContain("with.mine dropped  SELECT org_id FROM members WHERE user_id = auth.user_id()");
  });

  it("a column a * the schema did not know may have sent, now surely sent to more users, says so", () => {
    const star = "SELECT * FROM notes WHERE owner_id = auth.user_id()";
    const out = text([diffed(streams({ s: [star, "SELECT id FROM notes"] }), streams({ s: [star, "SELECT id, memo FROM notes"] }), NO_NOTES)]);
    expect(out).toContain("  columns added     memo: to every user");
    expect(out).toContain("(memo may have been sent before by a * whose columns were not known)");
  });

  it("columns no longer all known: 'may send more', and the summary says may", () => {
    const yaml = streams({ s: ["SELECT * FROM notes WHERE owner_id = auth.user_id()"] });
    const out = text([diffed(yaml, yaml, SCHEMA, "sync-config.yaml", NO_NOTES)]);
    expect(out).toContain("notes: may send more");
    expect(out).toContain("  columns           not all known now (a * the schema does not define, or a query that cannot be read)");
    expect(out).toContain("No table is known to reach more users than in main, but: 1 table may send more, since not all its columns are known now: notes.");
    const back = text([diffed(yaml, yaml, NO_NOTES, "sync-config.yaml", SCHEMA)]);
    expect(back).toContain("  columns           all known now; some were not before");
    expect(back).toContain("notes: changed");
  });

  it("a table an unreadable query may have sent before is not called newly sent", () => {
    const out = text([diffed(streams({ s: ["SELECT * FROM lists JOIN notes ON notes.id = lists.id WHERE lists.owner_id = auth.user_id()"] }), streams({ s: ["SELECT * FROM lists JOIN notes ON notes.id = lists.id WHERE lists.owner_id = auth.user_id()"], t: [OWN_NOTES] }))]);
    expect(out).toContain("notes: sent now (a query that could not be read may have sent it before)");
  });

  it("counts tables in the plural", () => {
    const out = text([diffed(streams({ a: [OWN_LISTS], b: [OWN_NOTES] }), streams({ a: ["SELECT id, name FROM lists"], b: ["SELECT id, body FROM notes"] }))]);
    expect(out).toContain("2 tables reach more users, or more columns, than in main: lists, notes.");
  });
});

describe("formatExposureDiff, text from the files", () => {
  it("keeps a stream or column name holding control characters on its line", () => {
    const yaml = (q: string) => `config:\n  edition: 3\nstreams:\n  "s\\r::error::x":\n    auto_subscribe: true\n    query: ${q}\n`;
    const out = text([diffed(yaml(OWN_LISTS), yaml('SELECT id, name AS "a\\u0085::warning::b" FROM lists'))]);
    expect(out.split("\n").every((l) => !/^\s*::/.test(l))).toBe(true);
    expect(out).toContain("s ::error::x");
  });

  it("quotes a file or ref that is not a plain name", () => {
    const c = diffed(streams({ s: [OWN_LISTS] }), streams({ s: ["SELECT id, name FROM lists"] }), SCHEMA, "my\nfile.yaml");
    const out = text([c], "a\u202eref");
    expect(out).toContain('== "my\\nfile.yaml", against "a\\u202eref" ==');
    expect(out).toContain('than in "a\\u202eref": lists.');
  });

  it("says what surely reaches more users, then what may", () => {
    const NO_NOTES = schemaOf("create table lists (id uuid primary key, name text, owner_id uuid references auth.users);");
    const before = streams({ s: [OWN_LISTS], n: ["SELECT * FROM notes WHERE owner_id = auth.user_id()"], m: ["SELECT * FROM members WHERE user_id = auth.user_id()"] });
    const after = streams({ s: ["SELECT id, name FROM lists"], n: ["SELECT * FROM notes WHERE owner_id = auth.user_id()"], m: ["SELECT * FROM members WHERE user_id = auth.user_id()"], t: ["SELECT * FROM lists UNION SELECT * FROM lists"] });
    const out = text([diffed(before, after, SCHEMA, "sync-config.yaml", NO_NOTES)]);
    expect(out).toContain(
      "1 table reaches more users, or more columns, than in main: lists. 2 tables may send more, since not all their columns are known now: members, notes. 1 query that cannot be read is new since main, and may send anything.",
    );
  });

  it("counts unreadable queries in the plural", () => {
    const u = (t: string) => `SELECT * FROM ${t} UNION SELECT * FROM ${t}`;
    const out = text([diffed(streams({ s: [OWN_LISTS] }), streams({ s: [OWN_LISTS], t: [u("a"), u("b")] }))]);
    expect(out).toContain("2 queries that cannot be read are new since main, and may send anything.");
  });

  it("a column renamed is said so, with its audience when that moved", () => {
    const same = text([diffed(streams({ s: [OWN_LISTS] }), streams({ s: ["SELECT id, name AS title FROM lists WHERE owner_id = auth.user_id()"] }))]);
    expect(same).toContain("  columns renamed   title (from name) (was name)");
    expect(same).toContain("Nothing reaches more users than in main");
    const wider = text([diffed(streams({ s: [OWN_LISTS] }), streams({ s: ["SELECT id, name AS title FROM lists"] }))]);
    expect(wider).toContain("  columns renamed   title (from name) (was name); was to only the row's owner (owner_id), now to every user");
  });

  it("a table that reaches other users and sends a new column says both", () => {
    const out = text([diffed(streams({ s: [OWN_LISTS] }), streams({ s: ["SELECT id, name, is_public FROM lists WHERE org_id = auth.parameter('org_id')"] }))]);
    expect(out).toContain("lists: reaches other users, and sends more");
  });

  it("a table that reaches fewer users but sends a new column says both", () => {
    const out = text([diffed(streams({ s: ["SELECT id FROM lists"] }), streams({ s: ["SELECT id, name FROM lists WHERE owner_id = auth.user_id()"] }))]);
    expect(out).toContain("lists: reaches fewer users, but sends more");
    expect(out).toContain("1 table reaches more users, or more columns, than in main: lists.");
  });
});

describe("exposureDiffJson", () => {
  it("carries the ref, the commit, the diff of each file with lines, and widened", () => {
    const c = diffed(streams({ s: [OWN_LISTS] }), streams({ s: [OWN_LISTS], all: ["SELECT id FROM notes"], t: ["SELECT * FROM lists UNION SELECT * FROM lists"] }));
    const doc = JSON.parse(JSON.stringify(exposureDiffJson([c], { ref: "main", commit: "a".repeat(40), files: ["sync-config.yaml"], migrations: "supabase/migrations", commitMigrations: "supabase/migrations", unreadable: [] })));
    expect(doc).toMatchObject({ version: 1, against: { ref: "main", commit: "a".repeat(40) }, files: ["sync-config.yaml"], migrations: "supabase/migrations", widened: true, changed: true, unreadable: [] });
    expect(doc.diffs[0].file).toBe("sync-config.yaml");
    const notes = doc.diffs[0].tables.find((t: { table: string }) => t.table === "notes");
    expect(notes.queries.added[0]).toMatchObject({ stream: "all", line: c.lineOf("SELECT id FROM notes")?.line });
    expect(doc.diffs[0].unread.added[0]).toMatchObject({ stream: "t", line: c.lineOf("SELECT * FROM lists UNION SELECT * FROM lists")?.line });
    expect(notes.queries.added[0].line).toBeGreaterThan(0);
  });

  it("is not widened when nothing is", () => {
    const yaml = streams({ s: [OWN_LISTS] });
    const doc = exposureDiffJson([diffed(yaml, yaml)], { ref: "main", commit: "b".repeat(40), files: ["x"], migrations: null, commitMigrations: null, unreadable: [] });
    expect(doc.widened).toBe(false);
    expect(doc.changed).toBe(false);
  });
});

const NO_RUN: DiffRun = { notes: [], unreadable: [] };
const markdown = (configs: DiffedConfig[], ref = "main", run = NO_RUN) => formatExposureDiffMarkdown(configs, ref, run);
const github = (configs: DiffedConfig[], ref = "main", run = NO_RUN) => exposureDiffGithub(configs, ref, run);

describe("formatExposureDiffMarkdown", () => {
  it("the planted to-do leak: the summary first, the table that widened, its SQL in code blocks", () => {
    const out = markdown([diffed(corpus("real/powersync-js-todolist.yaml"), corpus("planted/missing-owner-filter.yaml"), TODO_SCHEMA)], "origin/main");
    expect(out).toBe(
      [
        "### Sync exposure compared with `origin/main`",
        "**1 table reaches more users, or more columns, than in `origin/main`: `todos`.**",
        "#### `sync-config.yaml`",
        [
          "**`todos`: reaches more users**",
          "",
          "- was to: `only the owner of its lists row (lists.owner_id)`",
          "- now to: `every user`",
          "- columns wider: `id, description, created_by, list_id`",
          "- query edited: `user_data, queries[1]  (sync-config.yaml:14)`",
          "  - `was`",
          "    ```sql",
          "    SELECT todos.* FROM todos INNER JOIN lists ON todos.list_id = lists.id WHERE lists.owner_id = auth.user_id()",
          "    ```",
          "  - `now`",
          "    ```sql",
          "    SELECT todos.* FROM todos INNER JOIN lists ON todos.list_id = lists.id",
          "    ```",
          "  - `was to only the owner of its lists row (lists.owner_id); now to every user`",
        ].join("\n"),
        MATCHED_BY,
      ].join("\n\n"),
    );
  });

  it("a table no query it can read sends, which one it cannot read may, is not just 'no longer sent'", () => {
    const c = diffed(streams({ n: [OWN_NOTES] }), streams({ n: ["SELECT * FROM notes UNION SELECT * FROM notes"] }));
    const md = markdown([c]);
    expect(md).toContain("**`notes`: no longer sent by a query it can read; one it cannot read may send it**");
    // Shown, not folded: it may reach more users.
    expect(md).not.toContain("<details>");
    expect(github([c])).toContain("::warning file=sync-config.yaml,title=samesight exposure::notes: no longer sent by a query it can read; one it cannot read may send it, compared with main");
    expect(text([c])).toContain("notes: no longer sent by a query it can read; one it cannot read may send it");
  });

  it("says when nothing changed, file by file", () => {
    const yaml = streams({ s: [OWN_LISTS] });
    expect(markdown([diffed(yaml, yaml)])).toBe(
      ["### Sync exposure compared with `main`", "**No change in who receives which tables and columns since `main`.**", "#### `sync-config.yaml`", "No change.", MATCHED_BY].join("\n\n"),
    );
  });

  it("shows what reaches more users, and folds the other changes away", () => {
    const c = diffed(streams({ s: [OWN_LISTS], n: ["SELECT id, body FROM notes"] }), streams({ s: ["SELECT id, name FROM lists"], n: [OWN_NOTES] }));
    const out = markdown([c]);
    expect(out).toContain("**`lists`: reaches more users**");
    expect(out).toContain("<details><summary>1 other changed table</summary>\n\n**`notes`: reaches fewer users**");
    expect(out.indexOf("`lists`: reaches")).toBeLessThan(out.indexOf("<details>"));
    const narrower = markdown([diffed(streams({ n: ["SELECT id, body FROM notes"] }), streams({ n: [OWN_NOTES] }))]);
    expect(narrower).toContain("<details><summary>1 changed table</summary>");
  });

  it("lists new queries it cannot read, sync rules become streams, a file not in the commit, notes and files it could not compare", () => {
    const rules = "bucket_definitions:\n  b:\n    parameters: SELECT request.user_id() AS user_id\n    data:\n      - SELECT id, name FROM lists WHERE owner_id = bucket.user_id\n";
    const c = { ...diffed(rules, streams({ s: [OWN_LISTS], t: ["SELECT * FROM lists UNION SELECT * FROM lists"] })), inCommit: false };
    const out = markdown([c], "main", { notes: ["no supabase/migrations in main"], unreadable: [{ file: "b.yaml", error: "cannot be read as a sync config: bad" }] });
    expect(out).toContain("Not in `main`, so all it sends counts as newly sent.");
    expect(out).toContain("Was sync rules, now sync streams.");
    expect(out).toMatch(/^\*\*Queries it cannot read, or can read now\*\*\n\n- could not read: `t, queries\[0\] {2}\(sync-config\.yaml:\d+\): /m);
    expect(out).toContain("**Could not compare**\n\n```\nb.yaml: cannot be read as a sync config: bad\n```");
    expect(out).toContain("**Notes**\n\n```\nno supabase/migrations in main\n```");
    const again = markdown([diffed(streams({ s: [OWN_LISTS], t: ["SELECT * FROM lists UNION SELECT * FROM lists"] }), streams({ s: [OWN_LISTS] }))]);
    expect(again).toContain("**Queries it cannot read, or can read now**\n\n- read now, could not before: `t, queries[0]`");
  });

  it("keeps every name and SQL from the files in code, so none adds a heading, link, mention, tag or line", () => {
    const hostile = 'x` <img src=x onerror=alert(1)> @octocat [a](https://example.com) **b**\n### c';
    const yaml = (q: string) => `config:\n  edition: 3\nstreams:\n  ${JSON.stringify(hostile)}:\n    auto_subscribe: true\n    query: ${JSON.stringify(q)}\n`;
    const c = { ...diffed(yaml(OWN_LISTS), yaml("SELECT id, name AS \"```\" FROM lists -- @octocat <b>\u2028### d"), SCHEMA, "a`<i>b@c.yaml"), inCommit: false };
    const out = markdown([c], "<ref>");
    expect(out).toContain('Not in `"<ref>"`, so all it sends counts as newly sent.');
    // Quoted as the text output quotes it, so what it holds shows.
    expect(out).toContain('#### ``"a`<i>b@c.yaml"``');
    // Outside code, only the tool's own words: drop the code spans and blocks, and what is left
    // holds none of the hostile text.
    const prose = out.replace(/^( *)(`{3,})[^\n]*\n[\s\S]*?^\1\2$/gm, "").replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, "");
    for (const bit of ["<img", "@octocat", "](", "**b**", "<ref>", "### c", "### d", "<b>", "<i>"]) expect(prose, bit).not.toContain(bit);
    // The SQL is in a fence longer than the backticks it holds, and on its own lines.
    expect(out).toMatch(/^ {4}````sql$/m);
    expect(out).toContain('AS "```" FROM lists -- @octocat <b> ### d');
    expect(out).toContain('**`lists`: reaches more users**');
  });
});

describe("exposureDiffGithub", () => {
  it("an error at each query added or edited for a table that surely reaches more users", () => {
    const c = diffed(streams({ s: [OWN_LISTS] }), streams({ s: ["SELECT id, name FROM lists"], t: ["SELECT id FROM lists"] }));
    const lines = github([c], "origin/main").split("\n");
    const at = (q: string) => c.lineOf(q)?.line;
    expect(lines).toEqual([
      `::error file=sync-config.yaml,line=${at("SELECT id, name FROM lists")},title=samesight exposure::lists: reaches more users, compared with origin/main`,
      `::error file=sync-config.yaml,line=${at("SELECT id FROM lists")},title=samesight exposure::lists: reaches more users, compared with origin/main`,
    ]);
  });

  it("a warning where it may, at every query that sends the table when no query changed", () => {
    const query = "SELECT * FROM lists WHERE owner_id = auth.user_id()";
    const yaml = streams({ s: [query] });
    const c = diffed(yaml, yaml, SCHEMA, "powersync/sync-config.yaml", schemaOf(APP, "create table lists2 (id uuid primary key);"));
    expect(github([c])).toBe("");
    const unknown = diffed(yaml, yaml, SCHEMA, "./powersync/sync-config.yaml", (table) => (table === "lists" ? undefined : SCHEMA(table)));
    expect(github([unknown])).toBe(`::warning file=powersync/sync-config.yaml,line=${unknown.lineOf(query)?.line},title=samesight exposure::lists: may send more, compared with main`);
  });

  it("on the file, with no line, when it cannot place a query", () => {
    const c = { ...diffed(streams({ s: [OWN_LISTS] }), streams({ s: ["SELECT id, name FROM lists"] })), lineOf: () => undefined };
    expect(github([c])).toBe("::error file=sync-config.yaml,title=samesight exposure::lists: reaches more users, compared with main");
  });

  it("a stream name with a control or format character keeps it as a space", () => {
    const c = diffed(streams({ s: [OWN_LISTS] }), streams({ s: [OWN_LISTS], "t\u0085x\u202e": ["SELECT * FROM lists UNION SELECT * FROM lists"] }));
    expect(github([c])).toContain("::t x , queries[0] cannot be read");
  });

  it("nothing for a change that reaches no more users", () => {
    expect(github([diffed(streams({ s: ["SELECT id, name FROM lists"] }), streams({ s: [OWN_LISTS] }))])).toBe("");
  });

  it("a warning at a new query it cannot read, and an error for a file it could not compare", () => {
    const q = "SELECT * FROM lists UNION SELECT * FROM lists";
    const c = diffed(streams({ s: [OWN_LISTS] }), streams({ s: [OWN_LISTS], t: [q] }));
    const out = github([c], "main", { notes: [], unreadable: [{ file: "b.yaml as main holds it", error: "cannot be read as a sync config: bad" }] }).split("\n");
    // Its columns are no longer all known either, so lists may send more, at the query that sends it.
    expect(out[0]).toBe(`::warning file=sync-config.yaml,line=${c.lineOf(OWN_LISTS)?.line},title=samesight exposure::lists: may send more, compared with main`);
    expect(out[1]).toMatch(new RegExp(`^::warning file=sync-config.yaml,line=${c.lineOf(q)?.line},title=samesight exposure::t, queries\\[0\\] cannot be read \\(.+\\) and is new since main, so it may send anything$`));
    expect(out[2]).toBe("::error title=samesight exposure::b.yaml as main holds it: cannot be read as a sync config: bad");
  });

  it("keeps a name with line breaks, %, commas and colons inside one command", () => {
    const yaml = (table: string) => streams({ s: [`SELECT id FROM ${table}`] });
    const c = diffed(yaml("lists WHERE owner_id = auth.user_id()"), yaml("lists"), SCHEMA, "a,b:c%\n::error::x.yaml");
    const out = github([c], "a%0A::warning::b");
    expect(out.split("\n")).toHaveLength(1);
    expect(out).toMatch(/^::error file=a%2Cb%3Ac%25%0A%3A%3Aerror%3A%3Ax\.yaml,line=\d+,title=samesight exposure::lists: reaches more users, compared with "a%250A::warning::b"$/);
  });
});
