import { describe, expect, it } from "vitest";
import { allowedSummary, applyAllow, exitCode, formatLint, type LintFinding, summary } from "./finding.ts";

const finding = (over: Partial<LintFinding>): LintFinding => ({ rule: "unscoped-query", level: "error", file: "sync-config.yaml", message: "m", ...over });

describe("formatLint", () => {
  it("prints each finding at its line, sorted by file, line and level, then a summary", () => {
    const text = formatLint([
      finding({ file: "b.yaml", line: 3, message: "third" }),
      finding({ line: 9, level: "warning", rule: "not-auto-subscribed", message: "second" }),
      finding({ line: 9, message: "first" }),
      finding({ level: "info", rule: "rls-off", file: "a.sql", message: "file-wide" }),
    ]);
    expect(text.split("\n")).toEqual([
      "a.sql  info     file-wide  (rls-off)",
      "b.yaml:3  error    third  (unscoped-query)",
      "sync-config.yaml:9  error    first  (unscoped-query)",
      "sync-config.yaml:9  warning  second  (not-auto-subscribed)",
      "2 errors, 1 warning, 1 note",
    ]);
  });

  it("says when there is nothing to report", () => {
    expect(formatLint([])).toBe("No problems found.");
    expect(summary([finding({ level: "warning" })])).toBe("1 warning");
  });
});

describe("exitCode", () => {
  it("fails on an error only", () => {
    expect(exitCode([finding({ level: "warning" }), finding({ level: "info" })])).toBe(0);
    expect(exitCode([finding({})])).toBe(1);
    expect(exitCode([])).toBe(0);
  });
});

describe("applyAllow", () => {
  it("allows a whole rule, or its findings about one named stream, bucket, table or policy", () => {
    const a = finding({ rule: "unscoped-query", subjects: ["global", "customers"] });
    const b = finding({ rule: "unscoped-query", subjects: ["user_data", "todos"] });
    const c = finding({ rule: "rls-off", subjects: ["Notes"] });
    const by = (flag: string) => (f: typeof a) => ({ ...f, allowedBy: { flag } });
    expect(applyAllow([a, b, c], ["unscoped-query:customers"])).toEqual({ kept: [b, c], allowed: [a].map(by("unscoped-query:customers")) });
    expect(applyAllow([a, b, c], ["unscoped-query"])).toEqual({ kept: [c], allowed: [a, b].map(by("unscoped-query")) });
    // The first entry that matches is the one named.
    expect(applyAllow([a], ["unscoped-query", "unscoped-query:customers"]).allowed).toEqual([by("unscoped-query")(a)]);
    // Names match as written: a quoted table keeps its case.
    expect(applyAllow([c], ["rls-off:notes"]).allowed).toEqual([]);
    expect(applyAllow([a, b, c], [])).toEqual({ kept: [a, b, c], allowed: [] });
  });
});

describe("allowedSummary", () => {
  it("counts allowed findings by what accepted them", () => {
    const flag = finding({ allowedBy: { flag: "unscoped-query" } });
    const comment = finding({ allowedBy: { comment: { line: 3, reason: "public" } } });
    expect(allowedSummary([flag])).toBe("1 finding allowed by --allow");
    expect(allowedSummary([comment, comment])).toBe("2 findings allowed by samesight-allow comments");
    expect(allowedSummary([flag, flag, comment])).toBe("3 findings allowed: 2 by --allow, 1 by a samesight-allow comment");
  });
});
