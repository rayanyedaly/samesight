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
      [UNUSED_ALLOW, "warning", 10, `this samesight-allow comment allows nothing: no rule is named unscoped-querry; the rules are ${RULE_NAMES.join(", ")}`],
      [UNUSED_ALLOW, "warning", 14, "this samesight-allow comment allows nothing: unused-allow cannot be allowed by a comment; fix the comment it reports, or use --allow unused-allow"],
      [UNUSED_ALLOW, "warning", 18, "this samesight-allow comment allows nothing: write it as # samesight-allow: <rule>[:<name>] -- <reason>"],
      [UNUSED_ALLOW, "warning", 22, "this samesight-allow comment allows nothing: there is no unscoped-query finding on line 23 for it to allow"],
      [UNUSED_ALLOW, "warning", 24, "this samesight-allow comment allows nothing: it names no rule; write it as # samesight-allow: <rule>[:<name>] -- <reason>"],
    ]);
  });

  it("put text from the file on one line", () => {
    const text = streams("  a:", "    auto_subscribe: true", "    # samesight-allow: unscoped-query -- ok ::error::forged\u001b[2J", "    query: SELECT * FROM a");
    const reason = lint(text).allowed[0]?.allowedBy;
    expect(reason).toEqual({ comment: { line: 6, reason: "ok ::error::forged [2J" } });
  });
});
