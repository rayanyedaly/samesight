#!/usr/bin/env node
/**
 * Packs every published package the way `pnpm publish` would, installs the tarballs with
 * npm into fresh projects outside the workspace, and uses them as a user would: both CLIs,
 * `samesight check`, `explain`, `lint` and `exposure` on Fieldbook, policy loading under
 * CommonJS and as .mts, `init` with no database, the runtime packages imported by plain
 * Node, and consumer code type-checked under several TypeScript versions and module
 * resolutions.
 *
 *   node scripts/pack-smoke.mjs [--no-lint] [--keep]
 *
 * --no-lint skips publint and arethetypeswrong (they are fetched with npx). --keep leaves
 * the scratch directory in place and prints its path.
 */

import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIELDBOOK = join(ROOT, "examples/fieldbook");
const PACKAGES = ["samesight", "verify", "supabase", "next"];
// Pinned so the check does not move under us; TypeScript versions a user may well have.
const PUBLINT = "publint@0.3.25";
const ATTW = "@arethetypeswrong/cli@0.18.5";
const TYPESCRIPTS = ["5.9.3", "7.0.2"];

const args = new Set(process.argv.slice(2));
const win = process.platform === "win32";
const work = mkdtempSync(join(tmpdir(), "samesight-smoke-"));
let failures = 0;

/** npm, npx and pnpm are .cmd shims on Windows and need a shell there; node runs directly, so its arguments need no quoting. */
function run(cmd, argv, opts = {}) {
  const node = cmd === "node";
  const shell = win && !node;
  // cmd.exe joins arguments with spaces and does not quote them.
  const args = shell ? argv.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : argv;
  return execFileSync(node ? process.execPath : cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell, ...opts });
}

/** Runs a command that must fail; returns its stderr and stdout. */
function runFailing(cmd, argv, opts = {}) {
  try {
    const out = run(cmd, argv, opts);
    throw new Error(`expected \`${cmd} ${argv.join(" ")}\` to fail, but it printed:\n${out}`);
  } catch (e) {
    if (e.status === undefined) throw e;
    return `${e.stderr}${e.stdout}`;
  }
}

function step(name, fn) {
  process.stdout.write(`- ${name} ... `);
  try {
    fn();
    process.stdout.write("ok\n");
  } catch (e) {
    failures++;
    process.stdout.write(`FAILED\n${String(e.stderr ?? "")}${String(e.stdout ?? "")}${e.message}\n`);
  }
}

function expectIn(text, needle, what) {
  if (!text.includes(needle)) throw new Error(`${what}: expected to find ${JSON.stringify(needle)} in:\n${text}`);
}

function project(name, pkg) {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: `smoke-${name}`, private: true, ...pkg }, null, 2)}\n`);
  return dir;
}

// 1. Pack (prepack builds each package first).
const packs = join(work, "packs");
mkdirSync(packs);
const tarball = {};
const version = {};
for (const p of PACKAGES) {
  const dir = join(ROOT, "packages", p);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  version[p] = manifest.version;
  const before = new Set(readdirSync(packs));
  run("pnpm", ["pack", "--pack-destination", packs], { cwd: dir });
  const made = readdirSync(packs).find((f) => !before.has(f));
  if (!made) throw new Error(`pnpm pack wrote nothing for ${p}`);
  tarball[p] = join(packs, made);
}
console.log(`Packed ${PACKAGES.map((p) => `${p}@${version[p]}`).join(", ")} into ${packs}`);

// 2. Package lint.
if (!args.has("--no-lint")) {
  for (const p of PACKAGES) {
    step(`publint ${p}`, () => run("npx", ["--yes", PUBLINT, "--strict", tarball[p]]));
    step(`arethetypeswrong ${p}`, () =>
      run("npx", ["--yes", ATTW, tarball[p], "--profile", "esm-only", "--format", "ascii", ...(p === "next" ? ["--exclude-entrypoints", "styles.css"] : [])]),
    );
  }
}

// 3. The CLIs, in a project with no "type" (as `npm init` and create-next-app leave it).
const cli = project("cli", {});
run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", tarball.samesight, tarball.verify], { cwd: cli });
const samesight = (...a) => run("npx", ["--no-install", "samesight", ...a], { cwd: cli });

step("samesight --version", () => expectIn(samesight("--version"), version.samesight, "version"));
step("samesight-verify --version", () => expectIn(run("npx", ["--no-install", "samesight-verify", "--version"], { cwd: cli }), version.verify, "version"));
step("samesight-verify --help", () => expectIn(run("npx", ["--no-install", "samesight-verify", "--help"], { cwd: cli }), "samesight-verify audit", "help"));
step("samesight-verify --json writes its report on exit 2", () => {
  try {
    run("npx", ["--no-install", "samesight-verify", "audit", "--json", "--sync-config", "nowhere.yaml"], { cwd: cli });
    throw new Error("audit passed with no sync config");
  } catch (e) {
    if (e.status !== 2) throw e;
    const doc = JSON.parse(e.stdout);
    if (doc.exitCode !== 2 || !/no sync config at .*nowhere\.yaml/.test(doc.error) || !doc.$schema.includes(`@samesight/verify@${version.verify}/schema/report.schema.json`)) {
      throw new Error(`--json: ${e.stdout}`);
    }
  }
});
/**
 * The installed samesight CLI, run by node with the PATH given: with an empty directory, no
 * node_modules/.bin, as npx would add, and not even a samesight-verify installed globally
 * beside node, so `samesight audit` finds samesight-verify by resolving the package, or not
 * at all. run() starts node by its own path; NODE_PATH goes too.
 */
const emptyPath = join(work, "empty-path");
mkdirSync(emptyPath);
function samesightAlone(dir, path, ...a) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !["PATH", "NODE_PATH"].includes(k.toUpperCase())));
  return run("node", [join(dir, "node_modules/samesight/dist/cli.js"), ...a], { cwd: dir, env: { ...env, PATH: path } });
}

step("samesight audit runs samesight-verify audit", () => {
  try {
    samesightAlone(cli, emptyPath, "audit", "--json", "--sync-config", "nowhere.yaml");
    throw new Error("audit passed with no sync config");
  } catch (e) {
    if (e.status !== 2) throw e;
    const doc = JSON.parse(e.stdout);
    if (doc.exitCode !== 2 || !/no sync config at .*nowhere\.yaml/.test(doc.error)) throw new Error(`samesight audit --json: ${e.stdout}`);
  }
});
step("the report schema is exported", () => {
  const code = 'import s from "@samesight/verify/schema/report.schema.json" with { type: "json" }; console.log(Object.keys(s.$defs).join(" "));';
  expectIn(run("node", ["--input-type=module", "-e", code], { cwd: cli }), "Finding RowReport", "schema export");
});

// Fieldbook's policy and generated files, as a project of its own.
for (const p of ["samesight.policy.ts", "supabase/types.ts", "powersync", "samesight", "src/lib/powersync/schema.ts", "src/lib/policy-types.ts"]) {
  cpSync(join(FIELDBOOK, p), join(cli, p), { recursive: true });
}
mkdirSync(join(cli, "supabase/migrations"), { recursive: true });
for (const f of readdirSync(join(FIELDBOOK, "supabase/migrations")).filter((f) => f.endsWith("_samesight.sql"))) {
  cpSync(join(FIELDBOOK, "supabase/migrations", f), join(cli, "supabase/migrations", f));
}
step("samesight check on Fieldbook", () => expectIn(samesight("check"), "Generated files match the policy.", "check"));
step("samesight explain", () => {
  const out = samesight("explain");
  expectIn(out, "Inspection  RIUD       r-u-       r---", "explain matrix");
  expectIn(out, "never synced to VIEWER: internalNotes", "explain hide");
});
step("samesight check catches drift", () => {
  const path = join(cli, "powersync/sync-config.yaml");
  const original = readFileSync(path, "utf8");
  writeFileSync(path, `${original}# edited\n`);
  try {
    expectIn(runFailing("npx", ["--no-install", "samesight", "check"], { cwd: cli }), "powersync/sync-config.yaml differs from the policy", "drift");
  } finally {
    writeFileSync(path, original);
  }
});
step("samesight lint on Fieldbook", () => {
  expectIn(samesight("lint"), "No problems found.", "lint");
  // The RLS rules ran too: lint found the copied migrations.
  const report = JSON.parse(samesight("lint", "--format", "json"));
  if (!report.rlsChecked || report.exitCode !== 0 || report.version !== 1 || !report.$schema.includes(`samesight@${version.samesight}/schema/lint.schema.json`)) {
    throw new Error(`lint --format json: ${JSON.stringify(report)}`);
  }
});
step("samesight lint --format json writes its document when lint cannot run", () => {
  try {
    run("npx", ["--no-install", "samesight", "lint", "--format", "json", "--migrations", "nowhere"], { cwd: cli });
    throw new Error("lint ran with no migrations directory");
  } catch (e) {
    if (e.status !== 2) throw e;
    const doc = JSON.parse(e.stdout);
    if (doc.exitCode !== 2 || !/^no migrations directory at nowhere/.test(doc.error)) throw new Error(`lint --format json: ${e.stdout}`);
  }
});
step("the lint schema is exported", () => {
  const code = 'import s from "samesight/schema/lint.schema.json" with { type: "json" }; console.log(Object.keys(s.$defs).join(" "));';
  expectIn(run("node", ["--input-type=module", "-e", code], { cwd: cli }), "Finding Unreadable", "lint schema export");
});
step("samesight lint catches a leak", () => {
  writeFileSync(join(cli, "leaky.yaml"), "config:\n  edition: 3\nstreams:\n  all:\n    auto_subscribe: true\n    query: SELECT * FROM inspections\n");
  try {
    run("npx", ["--no-install", "samesight", "lint", "leaky.yaml"], { cwd: cli });
    throw new Error("lint passed a leak");
  } catch (e) {
    // Exit 1 is findings; 2 would mean lint could not run.
    if (e.status !== 1) throw e;
    expectIn(e.stdout, "(unscoped-query)", "lint leak");
  } finally {
    rmSync(join(cli, "leaky.yaml"));
  }
});
step("samesight lint accepts a finding with a samesight-allow comment, and ignores it with --no-allow-comments", () => {
  writeFileSync(join(cli, "allowed.yaml"), "config:\n  edition: 3\nstreams:\n  all:\n    auto_subscribe: true\n    # samesight-allow: unscoped-query -- inspections are public\n    query: SELECT * FROM inspections\n");
  try {
    expectIn(samesight("lint", "allowed.yaml"), "1 finding allowed by a samesight-allow comment", "allowed by a comment");
    try {
      samesight("lint", "allowed.yaml", "--no-allow-comments");
      throw new Error("lint --no-allow-comments passed a leak a comment allowed");
    } catch (e) {
      if (e.status !== 1) throw e;
      expectIn(e.stdout, "(unscoped-query)", "--no-allow-comments");
    }
  } finally {
    rmSync(join(cli, "allowed.yaml"));
  }
});
step("samesight agent init installs the skill and a hook command that blocks a leak", () => {
  const leaky = "config:\n  edition: 3\nstreams:\n  all:\n    auto_subscribe: true\n    query: SELECT * FROM inspections\n";
  writeFileSync(join(cli, "leaky.yaml"), leaky);
  const made = [".claude", ".agents", ".cursor", ".codex"];
  try {
    expectIn(samesight("agent", "init", "leaky.yaml"), ".claude/settings.json: created, with the samesight hook", "agent init");
    if (!existsSync(join(cli, ".agents/skills/samesight/references/unscoped-query.md"))) throw new Error("agent init: no skill in .agents/skills/samesight");
    expectIn(samesight("agent", "init", "leaky.yaml"), ".codex/hooks.json: up to date", "agent init, again");
    // The exact command the settings hold, through the platform's shell, as an agent runs it.
    const settings = JSON.parse(readFileSync(join(cli, ".claude/settings.json"), "utf8"));
    const command = settings.hooks.PostToolUse[0].hooks[0].command;
    const payload = (file) => JSON.stringify({ session_id: "s", cwd: cli, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(cli, file) } });
    const hook = (file) => execSync(command, { cwd: cli, input: payload(file), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CLAUDE_PROJECT_DIR: cli } });
    const started = performance.now();
    if (hook("README.md") !== "") throw new Error("the hook said something about an unrelated file");
    const unrelatedMs = Math.round(performance.now() - started);
    try {
      hook("leaky.yaml");
      throw new Error("the hook passed a leak");
    } catch (e) {
      if (e.status !== 2) throw e;
      expectIn(e.stderr, "error  unscoped-query", "hook");
    }
    process.stdout.write(`(${unrelatedMs} ms for an unrelated edit) `);
  } finally {
    rmSync(join(cli, "leaky.yaml"));
    for (const d of made) rmSync(join(cli, d), { recursive: true, force: true });
  }
});
step("samesight exposure maps who receives which columns", () => {
  // Fieldbook's own config. The copied migrations are samesight's generated ones, which create
  // no public tables, so this checks the JSON's shape; people.yaml lists its columns.
  const report = JSON.parse(samesight("exposure", "--format", "json"));
  if (report.version !== 1 || !report.maps[0]?.tables.some((t) => t.table === "Inspection")) throw new Error(`exposure --format json: ${JSON.stringify(report).slice(0, 500)}`);
  writeFileSync(join(cli, "people.yaml"), "config:\n  edition: 3\nstreams:\n  org:\n    auto_subscribe: true\n    query: SELECT id, email FROM members WHERE org_id = auth.parameter('org_id')\n");
  try {
    expectIn(samesight("exposure", "people.yaml"), "reaches users other than the row's owner: members.email.", "exposure");
  } finally {
    rmSync(join(cli, "people.yaml"));
  }
});
step('a .ts policy under "type": "commonjs" names the fix', () => {
  const pkgPath = join(cli, "package.json");
  const pkg = readFileSync(pkgPath, "utf8");
  writeFileSync(pkgPath, JSON.stringify({ ...JSON.parse(pkg), type: "commonjs" }));
  try {
    expectIn(runFailing("npx", ["--no-install", "samesight", "check"], { cwd: cli }), "Rename it to samesight.policy.mts", "commonjs");
    renameSync(join(cli, "samesight.policy.ts"), join(cli, "samesight.policy.mts"));
    expectIn(samesight("check"), "Generated files match the policy.", "check .mts");
  } finally {
    writeFileSync(pkgPath, pkg);
    if (existsSync(join(cli, "samesight.policy.mts"))) renameSync(join(cli, "samesight.policy.mts"), join(cli, "samesight.policy.ts"));
  }
});
step("samesight init without a database writes a template", () => {
  const dir = join(cli, "fresh");
  mkdirSync(dir);
  const out = run("npx", ["--no-install", "samesight", "init", "--db", "postgresql://postgres:postgres@127.0.0.1:1/postgres"], { cwd: dir });
  expectIn(out, "writing a template instead", "init");
  expectIn(readFileSync(join(dir, "samesight.policy.mts"), "utf8"), "definePolicy<Database>", "init template");
});
step("samesight refuses a hosted database", () =>
  expectIn(runFailing("npx", ["--no-install", "samesight", "generate", "--db", "postgresql://u:p@db.example.supabase.co/postgres"], { cwd: cli }), "only connects to a local database", "local only"),
);

// 4. The runtime packages, imported by Node and type-checked as a consumer would.
const lib = project("lib", { type: "module" });
const peers = ["@powersync/common@2.4.0", "@powersync/web@2.5.0", "@powersync/react@2.1.0", "@supabase/supabase-js@2.118.0", "react@19", "@types/react@19", "@types/node@22"];
run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", tarball.samesight, tarball.supabase, tarball.next, ...peers], { cwd: lib });
step("node imports @samesight/supabase", () => {
  const out = run(
    "node",
    ["--input-type=module", "-e", 'import { latestOnly, classifyUploadError } from "@samesight/supabase"; console.log(typeof latestOnly, typeof classifyUploadError);'],
    { cwd: lib },
  );
  expectIn(out, "function function", "import");
});
step("samesight audit without @samesight/verify says how to install it", () => {
  try {
    samesightAlone(lib, emptyPath, "audit", "--json");
    throw new Error("audit ran with no @samesight/verify installed");
  } catch (e) {
    if (e.status !== 2) throw e;
    expectIn(e.stderr, "npm install -D @samesight/verify", "install hint");
    const doc = JSON.parse(e.stdout);
    if (doc.exitCode !== 2 || doc.result !== "incomplete" || !doc.error.includes("@samesight/verify")) throw new Error(`samesight audit --json: ${e.stdout}`);
  }
});
step("samesight audit finds a global samesight-verify on the PATH", () => {
  // npm's global layout: <prefix>/bin/samesight-verify, or on Windows <prefix>\samesight-verify.cmd
  // beside <prefix>\node_modules, which samesight runs by its script, without cmd.exe.
  const prefix = join(work, "global");
  run("npm", ["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", "--loglevel=error", tarball.samesight, tarball.verify], { cwd: work });
  // node's own directory last, for the Unix script's `#!/usr/bin/env node`.
  const path = [win ? prefix : join(prefix, "bin"), dirname(process.execPath)].join(win ? ";" : ":");
  try {
    samesightAlone(lib, path, "audit", "--json", "--sync-config", "nowhere.yaml");
    throw new Error("audit passed with no sync config");
  } catch (e) {
    if (e.status !== 2) throw e;
    const doc = JSON.parse(e.stdout);
    if (doc.tool !== "samesight-verify" || !/no sync config at .*nowhere\.yaml/.test(doc.error)) throw new Error(`samesight audit --json: ${e.stdout}`);
  }
});
const throughCmd = "samesight audit runs a samesight-verify.cmd with no package beside it through cmd.exe";
if (win) {
  step(throughCmd, () => {
    // As pnpm, yarn and volta install globally: a shim with no node_modules beside it, which
    // samesight runs through cmd.exe. Its directory's spaces and parentheses, and the
    // argument's & % ( ) and a %OS% cmd.exe must not expand, must reach samesight-verify as they are.
    const dir = join(work, "shim dir (x86)");
    mkdirSync(dir);
    const script = join(cli, "node_modules", "@samesight", "verify", "dist", "cli.js");
    // The marker proves this shim ran, not a samesight-verify found another way.
    const ran = join(dir, "ran");
    writeFileSync(join(dir, "samesight-verify.cmd"), `@echo x> "${ran}"\r\n@"${process.execPath}" "${script}" %*\r\n`);
    const name = "nowhere & 100% %OS% (x).yaml";
    try {
      const out = samesightAlone(lib, dir, "audit", "--json", "--sync-config", name);
      throw new Error(`audit passed with no sync config:\n${out}`);
    } catch (e) {
      if (e.status !== 2) throw e;
      let doc;
      try {
        doc = JSON.parse(e.stdout);
      } catch {}
      if (!existsSync(ran) || doc?.tool !== "samesight-verify" || !String(doc.error).includes(name)) {
        throw new Error(`samesight audit --json through cmd.exe:\nstdout:\n${e.stdout}\nstderr:\n${e.stderr}`);
      }
    }
  });
} else {
  console.log(`- ${throughCmd} ... skipped (Windows only)`);
}
step("every package ships its license", () => {
  for (const [dir, pkg] of [[cli, "samesight"], [cli, "@samesight/verify"], [lib, "@samesight/supabase"], [lib, "@samesight/next"]]) {
    // The root's text exactly: a package's own copy is what ships, so it must not drift.
    if (readFileSync(join(dir, "node_modules", pkg, "LICENSE"), "utf8") !== readFileSync(join(ROOT, "LICENSE"), "utf8")) throw new Error(`${pkg} LICENSE differs from the root LICENSE`);
  }
});
step("node imports samesight", () =>
  expectIn(run("node", ["--input-type=module", "-e", 'import { definePolicy } from "samesight"; console.log(typeof definePolicy);'], { cwd: lib }), "function", "import"),
);
step("node imports samesight/compiler and diffs two exposure maps", () => {
  const code = [
    'import { diffExposure, exposureMap, parseSyncConfig } from "samesight/compiler";',
    'const map = (where) => exposureMap(parseSyncConfig(`config:\\n  edition: 3\\nstreams:\\n  s:\\n    auto_subscribe: true\\n    query: SELECT id, name FROM lists${where}\\n`));',
    'const d = diffExposure(map(" WHERE owner_id = auth.user_id()"), map(""));',
    'console.log(`widened ${d.widened} ${d.tables[0].audience.direction}`);',
  ].join("\n");
  expectIn(run("node", ["--input-type=module", "-e", code], { cwd: cli }), "widened true wider", "compiler import");
});
step("samesight exposure --against reads an earlier git commit and exits 1 when a change reaches more users, in text, Markdown and annotations", () => {
  // A repository inside the installed project, so npx finds samesight in the folder above it.
  const repo = join(cli, "against");
  mkdirSync(join(repo, "powersync"), { recursive: true });
  mkdirSync(join(repo, "supabase", "migrations"), { recursive: true });
  // Git for the repository made here: nothing from GIT_* aims it elsewhere, no hooks, no signing.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const git = (...a) => run("git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=.no-hooks", ...a], { cwd: repo, env });
  const config = (query) => `config:\n  edition: 3\nstreams:\n  s:\n    auto_subscribe: true\n    query: ${query}\n`;
  const write = (query) => writeFileSync(join(repo, "powersync", "sync-config.yaml"), config(query));
  git("init", "-q");
  writeFileSync(join(repo, "supabase", "migrations", "1.sql"), "create table lists (id uuid primary key, name text, owner_id uuid references auth.users);\n");
  write("SELECT * FROM lists WHERE owner_id = auth.user_id()");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  // The commit compared with is not the one checked out: a phone column added since, then every user.
  writeFileSync(join(repo, "supabase", "migrations", "2.sql"), "alter table lists add column phone text;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "two");
  expectIn(run("npx", ["--no-install", "samesight", "exposure", "--against", "HEAD"], { cwd: repo, env }), "No change in who receives which tables and columns since HEAD.", "unchanged");
  // Exit 1, not 2: it compared, and found something that reaches more users.
  const widened = (...format) => {
    try {
      run("npx", ["--no-install", "samesight", "exposure", "--against", "HEAD~1", ...format], { cwd: repo, env });
    } catch (e) {
      if (e.status === 1) return `${e.stdout}`;
      throw e;
    }
    throw new Error("exposure --against HEAD~1 exited 0; expected 1");
  };
  expectIn(widened(), "columns added     phone [contact]: to only the row's owner (owner_id)", "a migration since HEAD~1");
  write("SELECT * FROM lists");
  expectIn(widened(), "lists: reaches more users", "widened");
  expectIn(widened("--format", "markdown"), "**`lists`: reaches more users**", "the job summary");
  expectIn(widened("--format", "github"), "::error file=powersync/sync-config.yaml,line=6,title=samesight exposure::lists: reaches more users, compared with HEAD~1", "annotations");
});
cpSync(join(FIELDBOOK, "samesight.policy.ts"), join(lib, "samesight.policy.ts"));
cpSync(join(FIELDBOOK, "supabase/types.ts"), join(lib, "supabase/types.ts"));
writeFileSync(
  join(lib, "consumer.tsx"),
  `import { latestOnly, SupabaseConnector, type SupersedingRow } from "@samesight/supabase";
import { createEncryptedStore, SamesightProvider, SyncStatusChip, type SamesightProviderProps } from "@samesight/next";
import policy from "./samesight.policy.ts";

const rows: SupersedingRow[] = [];
export const latest = latestOnly(rows);
export const connector: typeof SupabaseConnector = SupabaseConnector;
export const store: typeof createEncryptedStore = createEncryptedStore;
export const ui = [SamesightProvider, SyncStatusChip];
export type Props = SamesightProviderProps;
export const kind: "samesight-policy" = policy.kind;
`,
);
for (const ts of TYPESCRIPTS) {
  const dir = join(lib, `ts-${ts}`);
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true }));
  run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", `typescript@${ts}`], { cwd: dir });
  for (const resolution of [
    { module: "nodenext", moduleResolution: "nodenext" },
    { module: "esnext", moduleResolution: "bundler" },
  ]) {
    step(`TypeScript ${ts}, ${resolution.moduleResolution}`, () => {
      const config = join(lib, `tsconfig.${ts}.${resolution.moduleResolution}.json`);
      writeFileSync(
        config,
        JSON.stringify({
          compilerOptions: {
            ...resolution,
            target: "es2022",
            lib: ["es2022", "dom", "dom.iterable"],
            jsx: "react-jsx",
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
            // Third-party declarations (Supabase, PowerSync) do not all pass a full check.
            skipLibCheck: true,
            types: ["node"],
          },
          files: ["consumer.tsx"],
        }),
      );
      run("node", [join(dir, "node_modules/typescript/bin/tsc"), "-p", config], { cwd: lib });
    });
  }
}

if (args.has("--keep")) console.log(`\nKept ${work}`);
else rmSync(work, { recursive: true, force: true });
console.log(failures ? `\n${failures} smoke check(s) FAILED` : "\nAll smoke checks passed.");
process.exitCode = failures ? 1 : 0;
