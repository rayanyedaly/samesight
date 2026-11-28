#!/usr/bin/env node
/**
 * Keeps the output shown in docs/how-sync-configs-leak.md, in the lint rule pages
 * (docs/rules/<id>.md) and in docs/exposure.md true to the tools. Each block between
 * markers is rewritten.
 *
 * In docs/how-sync-configs-leak.md:
 *
 *   <!-- lint:<name> -->        `samesight lint corpus/planted/<name>.yaml`, as the built CLI prints it
 *   <!-- /lint -->
 *   <!-- audit:<name> -->       what audit prints on corpus/planted/<name>.yaml before it reads
 *   <!-- /audit -->             the database, from verify's own checkSyncConfig, printed by its
 *                               formatSection: the Sync config section in full, then, when a
 *                               stream query reads user_metadata, the user metadata line of
 *                               Database catalog (computed with no RLS policy; the lines that
 *                               need the database are left out)
 *   <!-- capture:audit-demo --> the differential's failure, from its FAIL line to its replay
 *   <!-- /capture -->           line, copied from docs/assets/audit-demo.txt, the live run
 *                               scripts/demo/capture.sh records
 *
 * Every planted file must have a lint block.
 *
 * In each docs/rules/<id>.md but index.md, from the rule's example in
 * scripts/docs/rule-examples/<id>/ (a sync-config.yaml, and a migrations/ directory of .sql
 * files for the rules that read RLS):
 *
 *   <!-- example:<id> -->       the example's files, inlined: sync-config.yaml, then each
 *   <!-- /example -->           migrations/*.sql in name order, each in its own fenced block
 *   <!-- rule-lint:<id> -->     `samesight lint sync-config.yaml`, with `--migrations migrations`
 *   <!-- /rule-lint -->         when the example has migrations, as the built CLI prints it,
 *                               run from the example's directory so paths print short
 *
 * Every rule in samesight's RULE_INFO must have a page, every page must be a rule's and hold
 * both blocks for its own rule, every example must be a rule's, and each example must make
 * lint report its rule.
 *
 * In docs/exposure.md, from an example in scripts/docs/exposure-examples/<name>/ (a
 * sync-config.yaml, and a migrations/ directory of .sql files for the columns a * sends):
 *
 *   <!-- exposure-example:<name> -->  the example's files, inlined as an example block does
 *   <!-- /exposure-example -->
 *   <!-- exposure:<name> -->          `samesight exposure sync-config.yaml --migrations migrations`,
 *   <!-- /exposure -->                as the built CLI prints it, run from the example's directory
 *
 * Every example there must have both blocks, once each, and exposure must map it (exit 0).
 * An example with a sync-config.changed.yaml also has
 *
 *   <!-- exposure-against:<name> -->  that file, then `samesight exposure sync-config.yaml
 *   <!-- /exposure-against -->        --migrations migrations --against HEAD` in a repository
 *                                     holding the example, committed, with the change applied
 *
 * and may have
 *
 *   <!-- exposure-against-markdown:<name> -->  the same run with --format markdown, its output
 *   <!-- /exposure-against-markdown -->        in a code block
 *
 *   node scripts/docs/leaks.mjs           rewrite the blocks
 *   node scripts/docs/leaks.mjs --check   exit 1 if any block differs from a fresh run
 *
 * It runs the built packages: `pnpm build:packages` first.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DOC = "docs/how-sync-configs-leak.md";
const PLANTED = "corpus/planted";
const CAPTURE = "docs/assets/audit-demo.txt";
const RULES = "docs/rules";
const EXAMPLES = "scripts/docs/rule-examples";
const EXPOSURE_DOC = "docs/exposure.md";
const EXPOSURE_EXAMPLES = "scripts/docs/exposure-examples";
const CLI = join(ROOT, "packages/samesight/dist/cli.js");
const RULE_INFO_JS = join(ROOT, "packages/samesight/dist/lint/rule-info.js");
const VERIFY = join(ROOT, "packages/verify/dist");

const args = process.argv.slice(2);
const check = args.includes("--check");
if (args.some((a) => a !== "--check")) {
  console.error("Usage: node scripts/docs/leaks.mjs [--check]");
  process.exit(2);
}

function fail(message) {
  console.error(`leaks.mjs: ${message}`);
  process.exit(2);
}

for (const built of [CLI, RULE_INFO_JS, join(VERIFY, "report.js"), join(VERIFY, "audit/config.js")]) {
  if (!existsSync(built)) fail(`${built} is missing; run pnpm build:packages first`);
}

const planted = readdirSync(join(ROOT, PLANTED))
  .filter((f) => f.endsWith(".yaml"))
  .map((f) => f.slice(0, -".yaml".length))
  .sort();

/** Plain text, whatever the environment asks for. */
const env = { ...process.env, NO_COLOR: "1" };
delete env.FORCE_COLOR;

/** `samesight lint` on one planted file, from the repository root so paths stay relative. */
function lintBlock(name) {
  const file = `${PLANTED}/${name}.yaml`;
  const r = spawnSync(process.execPath, [CLI, "lint", file], { cwd: ROOT, env, encoding: "utf8" });
  // 0 and 1 are a lint that ran; anything else could not run.
  if (r.status !== 0 && r.status !== 1) fail(`samesight lint ${file} exited ${r.status}: ${r.stderr || r.error}`);
  // Notes (no migrations here) go to stderr; the doc shows the findings on stdout.
  return ["```console", `$ npx samesight lint ${file}`, ...lines(r.stdout), "```"];
}

const { failed, formatSection } = await import(pathToFileURL(join(VERIFY, "report.js")).href);
const { checkSyncConfig, checkUserMetadata } = await import(pathToFileURL(join(VERIFY, "audit/config.js")).href);
const { RULE_INFO } = await import(pathToFileURL(RULE_INFO_JS).href);

/**
 * What audit prints on one planted file before it reads the database, as audit/run.ts runs it:
 * each section in verify's own layout, a blank line between them as the CLI prints them.
 */
function auditBlock(name) {
  const file = `${PLANTED}/${name}.yaml`;
  const checked = checkSyncConfig(file, readFileSync(join(ROOT, file), "utf8"));
  const sections = [formatSection("Sync config", checked.findings)];
  // run.ts stops after a failing Sync config section; otherwise Database catalog comes next.
  const metadata = checked.parsed && !failed(checked.findings) ? checkUserMetadata([], checked.parsed.streamSql) : [];
  if (failed(metadata)) {
    // The doc's own note goes under the title, where the lines it leaves out would be.
    sections.push(formatSection("Database catalog", metadata).replace("\n", "\n(the lines that read the database are left out here)\n"));
  }
  const out = lines(sections.join("\n\n"));
  if (!out.some((l) => /^(warn|FAIL) /.test(l))) fail(`audit reports nothing on ${file} before the database; drop its audit block`);
  return ["```text", ...out, "```"];
}

/** The differential's failure in the live capture, from its FAIL line to its replay line. */
function captureBlock() {
  const text = readFileSync(join(ROOT, CAPTURE), "utf8").replace(/\r\n/g, "\n");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it looks for
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) fail(`${CAPTURE} holds control characters; capture it again with NO_COLOR=1`);
  const all = lines(text);
  const start = all.findIndex((l) => l.startsWith("FAIL  differential: "));
  const end = all.findIndex((l, i) => i > start && /^\s+replay\s/.test(l));
  if (start < 0 || end < 0) fail(`${CAPTURE} has no differential failure with a replay line`);
  return ["```text", ...all.slice(start, end + 1), "```"];
}

/**
 * An example in `base` (a rule's, or the exposure map's), which `shownIn` shows: its
 * directory, and its migrations (paths relative to it) when it has any.
 */
function example(base, name, shownIn) {
  const dir = join(ROOT, base, name);
  if (!existsSync(join(dir, "sync-config.yaml"))) fail(`${base}/${name}/sync-config.yaml is missing; ${shownIn} shows the example there`);
  if (!existsSync(join(dir, "migrations"))) return { dir, migrations: [] };
  const migrations = readdirSync(join(dir, "migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => `migrations/${f}`);
  if (!migrations.length) fail(`${base}/${name}/migrations has no .sql file`);
  return { dir, migrations };
}

const ruleExample = (id) => example(EXAMPLES, id, "each rule page");
const exposureExample = (name) => example(EXPOSURE_EXAMPLES, name, EXPOSURE_DOC);

/** The example's files as the page shows them: each named, then fenced. */
function exampleBlock({ dir, migrations }) {
  const fenced = (file, lang) => [`\`${file}\`:`, "", `\`\`\`${lang}`, ...lines(readFileSync(join(dir, file), "utf8")), "```"];
  return [...fenced("sync-config.yaml", "yaml"), ...migrations.flatMap((f) => ["", ...fenced(f, "sql")])];
}

/** `samesight lint` on a rule's example, from its directory; the output must name the rule. */
function ruleLintBlock(id) {
  const { dir, migrations } = ruleExample(id);
  const lintArgs = ["lint", "sync-config.yaml", ...(migrations.length ? ["--migrations", "migrations"] : [])];
  const r = spawnSync(process.execPath, [CLI, ...lintArgs], { cwd: dir, env, encoding: "utf8" });
  if (r.status !== 0 && r.status !== 1) fail(`samesight ${lintArgs.join(" ")} in ${EXAMPLES}/${id} exited ${r.status}: ${r.stderr || r.error}`);
  const out = lines(r.stdout);
  if (!out.some((l) => l.endsWith(`  (${id})`))) fail(`lint reports no ${id} finding on ${EXAMPLES}/${id}, so the example does not show the rule:\n${r.stdout.trimEnd()}`);
  return ["```console", `$ npx samesight ${lintArgs.join(" ")}`, ...out, "```"];
}

/** `samesight exposure` on an exposure example, from its directory, reading its migrations. */
function exposureBlock(name) {
  const { dir, migrations } = exposureExample(name);
  if (!migrations.length) fail(`${EXPOSURE_EXAMPLES}/${name} has no migrations/*.sql; the page shows the columns a * sends, which come from them`);
  const exposureArgs = ["exposure", "sync-config.yaml", "--migrations", "migrations"];
  const r = spawnSync(process.execPath, [CLI, ...exposureArgs], { cwd: dir, env, encoding: "utf8" });
  // The map never fails: anything but 0 means it could not run.
  if (r.status !== 0) fail(`samesight ${exposureArgs.join(" ")} in ${EXPOSURE_EXAMPLES}/${name} exited ${r.status}: ${r.stderr || r.error}`);
  return ["```console", `$ npx samesight ${exposureArgs.join(" ")}`, ...lines(r.stdout), "```"];
}

/**
 * `samesight exposure --against HEAD` on an exposure example: in a new repository holding the
 * example, committed, with sync-config.changed.yaml put in place of sync-config.yaml.
 */
function exposureAgainstBlock(name, format = "text") {
  const { dir } = exposureExample(name);
  const changed = join(dir, "sync-config.changed.yaml");
  if (!existsSync(changed)) fail(`${EXPOSURE_DOC} has an exposure-against block for ${name}, but ${EXPOSURE_EXAMPLES}/${name} has no sync-config.changed.yaml`);
  const repo = mkdtempSync(join(tmpdir(), "samesight-docs-"));
  // Git as the repository it makes needs it: nothing from GIT_* (a hook's GIT_DIR, say) aims it elsewhere.
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("GIT_")));
  let problem;
  try {
    cpSync(join(dir, "sync-config.yaml"), join(repo, "sync-config.yaml"));
    cpSync(join(dir, "migrations"), join(repo, "migrations"), { recursive: true });
    const git = (...a) => {
      const r = spawnSync("git", ["-c", "user.name=docs", "-c", "user.email=docs@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=.no-hooks", ...a], { cwd: repo, env: gitEnv, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")} for ${EXPOSURE_EXAMPLES}/${name} exited ${r.status}: ${r.stderr || r.error}`);
    };
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "example");
    cpSync(changed, join(repo, "sync-config.yaml"));
    const exposureArgs = ["exposure", "sync-config.yaml", "--migrations", "migrations", "--against", "HEAD", ...(format === "text" ? [] : ["--format", format])];
    const r = spawnSync(process.execPath, [CLI, ...exposureArgs], { cwd: repo, env: gitEnv, encoding: "utf8" });
    // 0 or 1 is what it found; 2 means it could not run.
    if (r.status !== 0 && r.status !== 1) throw new Error(`samesight ${exposureArgs.join(" ")} on ${EXPOSURE_EXAMPLES}/${name} exited ${r.status}: ${r.stderr || r.error}`);
    if (format === "markdown") {
      // Longer than any fence in the output, so the block holds it whole.
      const fence = "`".repeat(Math.max(3, ...(r.stdout.match(/`+/g) ?? []).map((run) => run.length + 1)));
      return [`\`npx samesight ${exposureArgs.join(" ")}\` writes:`, "", `${fence}markdown`, ...lines(r.stdout), fence];
    }
    return [
      "`sync-config.yaml`, changed:",
      "",
      "```yaml",
      ...lines(readFileSync(changed, "utf8")),
      "```",
      "",
      "```console",
      `$ npx samesight ${exposureArgs.join(" ")}`,
      ...lines(r.stdout),
      `$ echo $?`,
      String(r.status),
      "```",
    ];
  } catch (e) {
    problem = e;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
  // fail() exits at once: only once the repository is gone.
  fail(problem.message);
}

function lines(text) {
  return text.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
}

const path = join(ROOT, DOC);
const before = readFileSync(path, "utf8");
const seen = new Set();
const stale = [];
const after = before.replace(/^<!-- (lint|audit|capture):([a-z0-9-]+) -->\n[\s\S]*?^<!-- \/\1 -->$/gm, (block, kind, name) => {
  let body;
  if (kind === "capture") {
    if (name !== "audit-demo") fail(`${DOC} has a capture block named ${name}; the only capture is audit-demo (${CAPTURE})`);
    body = captureBlock();
  } else {
    if (!planted.includes(name)) fail(`${DOC} has a ${kind} block for ${name}, but there is no ${PLANTED}/${name}.yaml`);
    if (kind === "lint") seen.add(name);
    body = kind === "lint" ? lintBlock(name) : auditBlock(name);
  }
  const fresh = [`<!-- ${kind}:${name} -->`, ...body, `<!-- /${kind} -->`].join("\n");
  if (fresh !== block) stale.push(`${kind}:${name}`);
  return fresh;
});

const missing = planted.filter((n) => !seen.has(n));
if (missing.length) fail(`${DOC} has no lint block for ${missing.map((n) => `${PLANTED}/${n}.yaml`).join(", ")}`);

// The rule pages: one per rule in RULE_INFO, each with its example and what lint prints on it.
const ids = Object.keys(RULE_INFO);
const pages = readdirSync(join(ROOT, RULES))
  .filter((f) => f.endsWith(".md") && f !== "index.md")
  .map((f) => f.slice(0, -".md".length))
  .sort();
const strays = pages.filter((p) => !ids.includes(p));
if (strays.length) fail(`no rule is named after ${strays.map((p) => `${RULES}/${p}.md`).join(", ")}; the rules are ${ids.join(", ")}`);
const unpaged = ids.filter((id) => !pages.includes(id));
if (unpaged.length) fail(`every rule in RULE_INFO needs a page, and ${unpaged.join(", ")} has none: write ${unpaged.map((id) => `${RULES}/${id}.md`).join(", ")}`);
const examples = readdirSync(join(ROOT, EXAMPLES)).filter((d) => statSync(join(ROOT, EXAMPLES, d)).isDirectory());
const orphans = examples.filter((d) => !ids.includes(d));
if (orphans.length) fail(`no rule is named after ${orphans.map((d) => `${EXAMPLES}/${d}`).join(", ")}; the rules are ${ids.join(", ")}`);

const rewritten = pages.map((id) => {
  const doc = `${RULES}/${id}.md`;
  const text = readFileSync(join(ROOT, doc), "utf8");
  const kinds = new Set();
  const blocks = [];
  const fresh = text.replace(/^<!-- (example|rule-lint):([a-z0-9-]+) -->\n[\s\S]*?^<!-- \/\1 -->$/gm, (block, kind, name) => {
    if (name !== id) fail(`${doc} has a ${kind} block for ${name}; a rule's page shows its own rule (${kind}:${id})`);
    if (kinds.has(kind)) fail(`${doc} has two ${kind} blocks`);
    kinds.add(kind);
    const body = kind === "example" ? exampleBlock(ruleExample(id)) : ruleLintBlock(id);
    const out = [`<!-- ${kind}:${name} -->`, ...body, `<!-- /${kind} -->`].join("\n");
    if (out !== block) blocks.push(`${kind}:${name}`);
    return out;
  });
  for (const kind of ["example", "rule-lint"]) {
    if (!kinds.has(kind)) fail(`${doc} has no ${kind} block; add <!-- ${kind}:${id} --> and <!-- /${kind} --> on lines of their own`);
  }
  return { doc, text, fresh, blocks };
});

// The exposure map page: each exposure example's files, and what exposure prints on them.
const exposureNames = readdirSync(join(ROOT, EXPOSURE_EXAMPLES))
  .filter((d) => statSync(join(ROOT, EXPOSURE_EXAMPLES, d)).isDirectory())
  .sort();
const exposureBefore = readFileSync(join(ROOT, EXPOSURE_DOC), "utf8");
const exposureSeen = new Set();
const exposureStale = [];
const exposureAfter = exposureBefore.replace(/^<!-- (exposure-example|exposure-against-markdown|exposure-against|exposure):([a-z0-9-]+) -->\n[\s\S]*?^<!-- \/\1 -->$/gm, (block, kind, name) => {
  if (!exposureNames.includes(name)) fail(`${EXPOSURE_DOC} has a ${kind} block for ${name}, but there is no ${EXPOSURE_EXAMPLES}/${name}`);
  if (exposureSeen.has(`${kind}:${name}`)) fail(`${EXPOSURE_DOC} has two ${kind} blocks for ${name}`);
  exposureSeen.add(`${kind}:${name}`);
  const body =
    kind === "exposure"
      ? exposureBlock(name)
      : kind === "exposure-against"
        ? exposureAgainstBlock(name)
        : kind === "exposure-against-markdown"
          ? exposureAgainstBlock(name, "markdown")
          : exampleBlock(exposureExample(name));
  const out = [`<!-- ${kind}:${name} -->`, ...body, `<!-- /${kind} -->`].join("\n");
  if (out !== block) exposureStale.push(`${kind}:${name}`);
  return out;
});
for (const name of exposureNames) {
  const kinds = ["exposure-example", "exposure", ...(existsSync(join(ROOT, EXPOSURE_EXAMPLES, name, "sync-config.changed.yaml")) ? ["exposure-against"] : [])];
  for (const kind of kinds) {
    if (!exposureSeen.has(`${kind}:${name}`)) fail(`${EXPOSURE_DOC} has no ${kind} block for ${EXPOSURE_EXAMPLES}/${name}; add <!-- ${kind}:${name} --> and <!-- /${kind} --> on lines of their own`);
  }
}

if (check) {
  let ok = true;
  if (stale.length) {
    console.error(`${DOC} is stale: the output in ${stale.map((b) => `<!-- ${b} -->`).join(", ")} is not what the tools print now. Run: node scripts/docs/leaks.mjs`);
    ok = false;
  } else console.log(`${DOC}: every generated block is up to date`);
  const changed = rewritten.filter((r) => r.blocks.length);
  for (const r of changed) {
    console.error(`${r.doc} is stale: ${r.blocks.map((b) => `<!-- ${b} -->`).join(", ")} ${r.blocks.length === 1 ? "is" : "are"} not what its example and the tools give now. Run: node scripts/docs/leaks.mjs`);
  }
  if (changed.length) ok = false;
  else console.log(`${RULES}: every generated block is up to date (${rewritten.length} rule pages)`);
  if (exposureStale.length) {
    console.error(`${EXPOSURE_DOC} is stale: ${exposureStale.map((b) => `<!-- ${b} -->`).join(", ")} ${exposureStale.length === 1 ? "is" : "are"} not what its example and the tools give now. Run: node scripts/docs/leaks.mjs`);
    ok = false;
  } else console.log(`${EXPOSURE_DOC}: every generated block is up to date`);
  if (!ok) process.exit(1);
} else {
  if (after !== before) {
    writeFileSync(path, after);
    console.log(`${DOC}: rewrote ${stale.join(", ")}`);
  } else {
    console.log(`${DOC}: up to date`);
  }
  const changed = rewritten.filter((r) => r.blocks.length);
  for (const r of changed) {
    writeFileSync(join(ROOT, r.doc), r.fresh);
    console.log(`${r.doc}: rewrote ${r.blocks.join(", ")}`);
  }
  if (!changed.length) console.log(`${RULES}: up to date`);
  if (exposureAfter !== exposureBefore) {
    writeFileSync(join(ROOT, EXPOSURE_DOC), exposureAfter);
    console.log(`${EXPOSURE_DOC}: rewrote ${exposureStale.join(", ")}`);
  } else {
    console.log(`${EXPOSURE_DOC}: up to date`);
  }
}
