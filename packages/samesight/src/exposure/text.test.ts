import { describe, expect, it } from "vitest";
import { mdBlock, mdCode, named, safe } from "./text.ts";

describe("named", () => {
  it("leaves a plain name as it is", () => {
    for (const name of ["lists", "Tenant", "with.my_orgs", "sync-config.yaml", "origin/main", "HEAD~1", "café"]) expect(named(name), name).toBe(name);
  });

  it("quotes any other name, escaping quotes, backslashes and every character that could move or hide text", () => {
    expect(named('a"b')).toBe('"a\\"b"');
    expect(named("a\\b")).toBe('"a\\\\b"');
    expect(named("a\nb\rc\td")).toBe('"a\\nb\\rc\\td"');
    expect(named("\u001b[31mred")).toBe('"\\u001b[31mred"');
    expect(named("x\u0085::warning::y")).toBe('"x\\u0085::warning::y"');
    expect(named("a‮b")).toBe('"a\\u202eb"');
    expect(named("a b")).toBe('"a\\u2028b"');
    expect(named("::error::x")).toBe('"::error::x"');
    expect(named("")).toBe('""');
  });
});

describe("safe", () => {
  it("puts control, format and separator characters as spaces, and leaves the rest", () => {
    expect(safe("a\nb\r\nc")).toBe("a b c");
    expect(safe("x\u0085y z‮w\u007fv")).toBe("x y z w v");
    expect(safe("plain  text, two spaces")).toBe("plain  text, two spaces");
  });
});

describe("mdCode", () => {
  it("puts the text in a code span longer than any backticks in it, on one line", () => {
    expect(mdCode("lists")).toBe("`lists`");
    expect(mdCode("a`b")).toBe("``a`b``");
    expect(mdCode("`a``")).toBe("``` `a`` ```");
    expect(mdCode(" a")).toBe("`  a `");
    expect(mdCode("a\nb\u2028c")).toBe("`a b c`");
    expect(mdCode("")).toBe("");
  });
});

describe("mdBlock", () => {
  it("keeps the lines, indents them, and fences them past any backticks inside", () => {
    expect(mdBlock("SELECT 1\r\nFROM t\n\n", "  ", "sql")).toBe("  ```sql\n  SELECT 1\n  FROM t\n  ```");
    expect(mdBlock("a ```` b")).toBe("`````\na ```` b\n`````");
    expect(mdBlock("a\tb\u0085c\u2029d")).toBe("```\na b c d\n```");
    expect(mdBlock("a\n\nb", "    ")).toBe("    ```\n    a\n\n    b\n    ```");
  });
});
