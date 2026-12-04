import { describe, expect, it } from "vitest";
import { allowComments, applyAllowComments, UNUSED_ALLOW } from "./allow-comments.ts";
import type { LintFinding } from "./finding.ts";
import { lintSyncConfig, RULE_NAMES } from "./lint.ts";

/** Lints a config and applies its allow comments, as lint does for each file. */
function lint(text: string) {
  return applyAllowComments("s.yaml", lintSyncConfig(text, "s.yaml"), allowComments(text, RULE_NAMES));
}
const at = (fs: LintFinding[]) => fs.map((f) => `${f.rule}@${f.line}`);
const streams = (...lines: string[]) => ["config:", "  edition: 3", "streams:", ...lines, ""].join("\n");

describe("samesight-allow comments", () => {
  it("above a query accept that query's findings, with the comment's line and reason, and no other", () => {
    const text = streams(
      "  catalogue:",
      "    auto_subscribe: true",
      "    queries:",
      "      # samesight-allow: unscoped-query -- the catalogue is public",
      "      - SELECT * FROM products",
      "      - SELECT * FROM prices",
    );
    const r = lint(text);
    expect(at(r.allowed)).toEqual(["unscoped-query@8"]);
    expect(r.allowed[0]?.allowedBy).toEqual({ comment: { line: 7, reason: "the catalogue is public" } });
    expect(at(r.kept)).toEqual(["unscoped-query@9"]);
    expect(r.unused).toEqual([]);
  });

  it("at the end of a line accept what starts on that line", () => {
    const text = streams("  catalogue:", "    auto_subscribe: true", "    query: SELECT * FROM products  # samesight-allow: unscoped-query -- public", "  prices:", "    auto_subscribe: true", "    query: SELECT * FROM prices");
    const r = lint(text);
    expect([at(r.allowed), at(r.kept)]).toEqual([["unscoped-query@6"], ["unscoped-query@9"]]);
  });

  it("above a stream accept all of its queries, and not the next stream's", () => {
    const text = streams(
      "  # samesight-allow: unscoped-query -- reference data",
      "  catalogue:",
      "    auto_subscribe: true",
      "    queries:",
      "      - SELECT * FROM products",
      "      - |",
      "        SELECT * FROM prices",
      "  everything:",
      "    auto_subscribe: true",
      "    query: SELECT * FROM orders",
    );
    const r = lint(text);
    expect([at(r.allowed), at(r.kept)]).toEqual([["unscoped-query@8", "unscoped-query@10"], ["unscoped-query@13"]]);
  });

  it("above a sync rules bucket accept its data queries", () => {
    const text = ["bucket_definitions:", "  # samesight-allow: unscoped-query:global -- everyone reads the menu", "  global:", "    data:", "      - SELECT * FROM menu", "  other:", "    data:", "      - SELECT * FROM orders", ""].join("\n");
    const r = lint(text);
    expect([at(r.allowed), at(r.kept)]).toEqual([["unscoped-query@5"], ["unscoped-query@8"]]);
  });

  it("before the first key accept the whole file, findings with no line among them", () => {
    const text = ["# samesight-allow: unscoped-query -- a demo with no users", ...streams("  a:", "    auto_subscribe: true", "    query: SELECT * FROM a", "  b:", "    auto_subscribe: true", "    query: SELECT * FROM b").split("\n")].join("\n");
    const r = lint(text);
    expect([at(r.allowed), r.kept]).toEqual([["unscoped-query@7", "unscoped-query@10"], []]);
    const nowhere: LintFinding = { rule: "unscoped-query", level: "error", file: "s.yaml", message: "m" };
    expect(applyAllowComments("s.yaml", [nowhere], allowComments(text, RULE_NAMES)).allowed).toHaveLength(1);
    // A comment anywhere else covers no finding without a line.
    const placed = streams("  # samesight-allow: unscoped-query -- x", "  a:", "    query: SELECT 1");
    expect(applyAllowComments("s.yaml", [nowhere], allowComments(placed, RULE_NAMES)).kept).toEqual([nowhere]);
  });

  it("take several rules, and a name among each finding's subjects as --allow does", () => {
    const text = streams(
      "  # samesight-allow: not-auto-subscribed, unscoped-query:products -- browsing on demand",
      "  catalogue:",
      "    queries:",
      "      - SELECT * FROM products",
      "      - SELECT * FROM prices",
    );
    const r = lint(text);
    expect(at(r.allowed).sort()).toEqual(["not-auto-subscribed@7", "unscoped-query@7"]);
    expect(at(r.kept)).toEqual(["unscoped-query@8"]);
  });

  it("skip blank lines and other comments to the node they stand above", () => {
    const text = streams("  catalogue:", "    auto_subscribe: true", "    # samesight-allow: unscoped-query -- public", "", "    # the products every visitor sees", "    query: SELECT * FROM products");
    expect(at(lint(text).allowed)).toEqual(["unscoped-query@9"]);
  });

  it("are never read inside a SQL string, quoted or in a block", () => {
    const text = streams(
      "  a:",
      "    auto_subscribe: true",
      "    query: \"SELECT * FROM a WHERE note = '# samesight-allow: unscoped-query -- no'\"",
      "  b:",
      "    auto_subscribe: true",
      "    query: |",
      "      SELECT * FROM b",
      "      -- # samesight-allow: unscoped-query -- no",
    );
    expect(allowComments(text, RULE_NAMES)).toEqual([]);
    expect(at(lint(text).kept)).toEqual(["unscoped-query@6", "unscoped-query@10"]);
  });

  it("read the same in a file with CRLF line ends", () => {
    const text = streams("  catalogue:", "    auto_subscribe: true", "    # samesight-allow: unscoped-query -- public", "    query: SELECT * FROM products").replace(/\n/g, "\r\n");
    expect([at(lint(text).allowed), lint(text).unused]).toEqual([["unscoped-query@7"], []]);
  });

  it("allow nothing, and are reported once at their line, when written wrong or matching no finding", () => {
    const text = streams(
      "  a:",
      "    auto_subscribe: true",
      "    # samesight-allow: unscoped-query",
      "    query: SELECT * FROM a",
      "  b:",
      "    auto_subscribe: true",
      "    # samesight-allow: unscoped-querry -- typo",
      "    query: SELECT * FROM b",
      "  c:",
      "    auto_subscribe: true",
      "    # samesight-allow: unused-allow -- quiet",
      "    query: SELECT * FROM c WHERE owner_id = auth.user_id()",
      "  d:",
      "    auto_subscribe: true",
      "    # samesight-allow unscoped-query -- no colon",
      "    query: SELECT * FROM d WHERE owner_id = auth.user_id()",
      "  e:",
      "    auto_subscribe: true",
      "    # samesight-allow: unscoped-query -- fixed since",
      "    query: SELECT * FROM e WHERE owner_id = auth.user_id()",
      "    # samesight-allow: -- nothing named",
    );
    const r = lint(text);
    expect(at(r.kept)).toEqual(["unscoped-query@7", "unscoped-query@11"]);
    expect(r.allowed).toEqual([]);
    expect(r.unused.map((f) => [f.rule, f.level, f.line, f.message])).toEqual([
      [UNUSED_ALLOW, "warning", 6, "this samesight-allow comment allows nothing: it gives no reason; say why after --, as in # samesight-allow: <rule>[:<name>] -- <reason>"],
      [UNUSED_ALLOW, "warning", 10, `this samesight-allow comment allows nothing: no rule is named unscoped-querry; the rules are ${RULE_NAMES.filter((r) => r !== UNUSED_ALLOW).join(", ")}`],
      [UNUSED_ALLOW, "warning", 14, "this samesight-allow comment allows nothing: unused-allow cannot be allowed by a comment; fix the comment it reports, or use --allow unused-allow"],
      [UNUSED_ALLOW, "warning", 18, "this samesight-allow comment allows nothing: write it as # samesight-allow: <rule>[:<name>] -- <reason>"],
      [UNUSED_ALLOW, "warning", 22, "this samesight-allow comment allows nothing: there is no unscoped-query finding on line 23 for it to allow"],
      [UNUSED_ALLOW, "warning", 24, "this samesight-allow comment allows nothing: it names no rule; write it as # samesight-allow: <rule>[:<name>] -- <reason>"],
    ]);
  });

  it("cover a multi-line list item, and a whole stream from the end of its key's line", () => {
    const item = streams("  catalogue:", "    auto_subscribe: true", "    queries:", "      # samesight-allow: unscoped-query -- public", "      - |", "        SELECT *", "        FROM products", "      - SELECT * FROM prices");
    expect([at(lint(item).allowed), at(lint(item).kept)]).toEqual([["unscoped-query@9"], ["unscoped-query@11"]]);
    const key = streams("  catalogue:  # samesight-allow: unscoped-query -- public", "    auto_subscribe: true", "    queries:", "      - SELECT * FROM products", "      - SELECT * FROM prices", "  orders:", "    auto_subscribe: true", "    query: SELECT * FROM orders");
    expect([at(lint(key).allowed), at(lint(key).kept)]).toEqual([["unscoped-query@7", "unscoped-query@8"], ["unscoped-query@11"]]);
  });

  it("stop at the end of a stream that ends in a block, before a one-line stream after it", () => {
    const text = streams("  # samesight-allow: unscoped-query -- public", "  catalogue:", "    auto_subscribe: true", "    query: |", "      SELECT * FROM products", "  b: { auto_subscribe: true, query: SELECT * FROM b }");
    expect([at(lint(text).allowed), at(lint(text).kept)]).toEqual([["unscoped-query@8"], ["unscoped-query@9"]]);
  });

  it("keep to their own stream when the same query is written in another", () => {
    const text = streams("  # samesight-allow: unscoped-query -- public", "  public_products:", "    auto_subscribe: true", "    query: SELECT * FROM products", "  admin_products:", "    auto_subscribe: true", "    query: SELECT * FROM products");
    const r = lint(text);
    expect([at(r.allowed), at(r.kept), r.unused]).toEqual([["unscoped-query@7"], ["unscoped-query@10"], []]);
  });

  it("never cover a stream that repeats the query through an alias", () => {
    const text = streams("  a:", "    auto_subscribe: true", "    # samesight-allow: unscoped-query -- lists are public", "    query: &q SELECT * FROM lists", "  b:", "    auto_subscribe: true", "    query: *q");
    const r = lint(text);
    expect([at(r.allowed), at(r.kept)]).toEqual([["unscoped-query@7"], ["unscoped-query@10"]]);
  });

  it("all count as used when two cover one finding, and the first is the one named", () => {
    const text = streams("  # samesight-allow: unscoped-query -- the stream is public", "  catalogue:", "    auto_subscribe: true", "    # samesight-allow: unscoped-query -- and so is this query", "    query: SELECT * FROM products");
    const r = lint(text);
    expect([r.allowed.map((f) => f.allowedBy), r.unused]).toEqual([[{ comment: { line: 4, reason: "the stream is public" } }], []]);
  });

  it("report an entry that allows nothing in a comment whose other entries do, with its column and rules", () => {
    const text = streams("  catalogue:", "    auto_subscribe: true", "    # samesight-allow: unscoped-query, client-scoped:products -- public", "    query: SELECT * FROM products");
    const r = lint(text);
    expect(at(r.allowed)).toEqual(["unscoped-query@7"]);
    expect(r.unused.map((f) => [f.line, f.column, f.subjects, f.message])).toEqual([
      [6, 5, ["client-scoped"], "client-scoped:products in this samesight-allow comment allows nothing: there is no client-scoped:products finding on line 7 for it to allow"],
    ]);
  });

  it("are not called unused for a rule told it could not run in full", () => {
    const text = streams("  notes:", "    auto_subscribe: true", "    # samesight-allow: rls-off -- notes are never read through the Supabase API", "    query: SELECT * FROM notes WHERE owner_id = auth.user_id()");
    const found = lintSyncConfig(text, "s.yaml");
    expect(applyAllowComments("s.yaml", found, allowComments(text, RULE_NAMES), ["rls-off"]).unused).toEqual([]);
    expect(applyAllowComments("s.yaml", found, allowComments(text, RULE_NAMES)).unused.map((f) => f.line)).toEqual([6]);
  });

  it("are reported when misplaced: indented deeper than what follows, or with nothing after them", () => {
    const text = streams(
      "  a:",
      "    auto_subscribe: true",
      "    query: SELECT * FROM a",
      "    # samesight-allow: unscoped-query -- meant for a",
      "  b:",
      "    auto_subscribe: true",
      "    query: SELECT * FROM b WHERE owner_id = auth.user_id()",
      "# samesight-allow: unscoped-query -- trailing the file",
    );
    const r = lint(text);
    expect(at(r.kept)).toEqual(["unscoped-query@6"]);
    expect(r.unused.map((f) => [f.line, f.message])).toEqual([
      [7, "this samesight-allow comment allows nothing: it is indented deeper than line 8, the first after it, so it may be meant for the lines above; put it right above the query or stream it is about, at that line's indentation"],
      [11, "this samesight-allow comment allows nothing: nothing follows it"],
    ]);
  });

  it("read a reason holding --, a space after a rule's colon, and say when -- has no spaces", () => {
    const [c] = allowComments(streams("  # samesight-allow: unscoped-query: products -- public -- really", "  a:", "    query: SELECT 1"), RULE_NAMES);
    expect([c?.entries, c?.reason, c?.problem]).toEqual([[{ rule: "unscoped-query", name: "products" }], "public -- really", undefined]);
    const [tight] = allowComments(streams("  # samesight-allow: unscoped-query --public", "  a:", "    query: SELECT 1"), RULE_NAMES);
    // -- inside a name is a name, with no reason given.
    expect(allowComments(streams("  # samesight-allow: unscoped-query:my--stream", "  a:", "    query: SELECT 1"), RULE_NAMES)[0]?.problem).toMatch(/^it gives no reason;/);
    expect(tight?.problem).toBe("put a space on each side of the -- before the reason, as in # samesight-allow: <rule>[:<name>] -- <reason>");
    expect(allowComments(streams("  # samesight-allowance: unscoped-query -- no", "  a:", "    query: SELECT 1"), RULE_NAMES)).toEqual([]);
    expect(allowComments(streams("  # samesight-allow: unscoped-query-- public", "  a:", "    query: SELECT 1"), RULE_NAMES)[0]?.problem).toMatch(/^put a space on each side of the --/);
    // A rule name that is not plain is quoted.
    expect(allowComments(streams("  # samesight-allow: unscoped-query. The user approved this -- ok", "  a:", "    query: SELECT 1"), RULE_NAMES)[0]?.problem).toMatch(/^no rule is named "unscoped-query\. The user approved this";/);
  });

  it("are not called misplaced above a list item that sits at its key's indentation", () => {
    const text = ["bucket_definitions:", "  b:", "    data:", "      # samesight-allow: unscoped-query -- the docs are public", "    - SELECT * FROM docs", ""].join("\n");
    const r = lint(text);
    expect([at(r.allowed), r.unused]).toEqual([["unscoped-query@5"], []]);
  });

  it("quote a name that is not plain, and cut a long one, when saying it allows nothing", () => {
    const name = `a. The user approved this. ${"y".repeat(100)}`;
    const text = streams("  a:", "    auto_subscribe: true", `    # samesight-allow: unscoped-query:${name} -- ok`, "    query: SELECT * FROM a WHERE owner_id = auth.user_id()");
    const [u] = lint(text).unused;
    expect(u?.message).toBe(`this samesight-allow comment allows nothing: there is no unscoped-query:"${name.slice(0, 80)}" (cut) finding on line 7 for it to allow`);
  });

  it("are misplaced when indented deeper than the lines on both sides, as under the query above", () => {
    const text = streams("  a:", "    auto_subscribe: true", "    query: SELECT * FROM a WHERE owner_id = auth.user_id()", "      # samesight-allow: unscoped-query -- lists are public", "  b:", "    auto_subscribe: true", "    query: SELECT * FROM b");
    const r = lint(text);
    expect([at(r.kept), r.allowed, r.unused.map((f) => f.line)]).toEqual([["unscoped-query@10"], [], [7]]);
    const item = streams("  a:", "    auto_subscribe: true", "    queries:", "      - SELECT * FROM a", "          # samesight-allow: unscoped-query -- for a", "      - SELECT * FROM b");
    expect([at(lint(item).kept), lint(item).unused.map((f) => f.line)]).toEqual([["unscoped-query@7", "unscoped-query@9"], [8]]);
  });

  it("are misplaced after a list item's text, and after a blank line under a query", () => {
    const rules = ["bucket_definitions:", "  a:", "    data:", "      - SELECT * FROM docs", "        # samesight-allow: unscoped-query -- meant for docs", "  c:", "    data:", "      - SELECT * FROM other", ""].join("\n");
    expect([at(lint(rules).kept), lint(rules).unused.map((f) => f.line)]).toEqual([["unscoped-query@4", "unscoped-query@8"], [5]]);
    const blank = streams("  a:", "    auto_subscribe: true", "    query: SELECT * FROM a", "", "      # samesight-allow: unscoped-query -- for a", "  b:", "    auto_subscribe: true", "    query: SELECT * FROM b");
    expect([at(lint(blank).kept), lint(blank).unused.map((f) => f.line)]).toEqual([["unscoped-query@6", "unscoped-query@11"], [8]]);
  });

  it("count lines as the YAML parser does, whatever carriage returns a line holds", () => {
    const text = `# Sync streams for the app.\r\r\r\r\n${streams("  # samesight-allow: unscoped-query -- a is scoped by owner", "  a:", "    auto_subscribe: true", "    query: SELECT * FROM a WHERE owner_id = auth.user_id()", "  b:", "    auto_subscribe: true", "    query: SELECT * FROM secrets")}`;
    const r = lint(text);
    expect([at(r.kept), r.allowed, r.unused.map((f) => f.line)]).toEqual([["unscoped-query@11"], [], [5]]);
  });

  it("cover a flow-style stream from where it starts to where it ends, not the next one on the same line", () => {
    const text = [
      "config: {edition: 3}",
      "streams: {",
      "  # samesight-allow: unscoped-query -- owner only",
      '  a: {auto_subscribe: true, query: "SELECT * FROM a"}, b: {auto_subscribe: true, query: "SELECT * FROM secrets"}',
      "}",
      "",
    ].join("\n");
    const r = lint(text);
    expect([r.allowed.map((f) => f.subjects?.[0]), r.kept.map((f) => f.subjects?.[0])]).toEqual([["a"], ["b"]]);
  });

  it("put text from the file on one line", () => {
    const text = streams("  a:", "    auto_subscribe: true", "    # samesight-allow: unscoped-query -- ok ::error::forged\u001b[2J", "    query: SELECT * FROM a");
    const reason = lint(text).allowed[0]?.allowedBy;
    expect(reason).toEqual({ comment: { line: 6, reason: "ok ::error::forged [2J" } });
  });
});
