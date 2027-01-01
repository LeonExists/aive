/**
 * Docs must not drift from the CLI: every SKILL.md and agent file has frontmatter (name, description), and every
 * `aive <command> [<subcommand>] [--flag]` example in them names a command, subcommand and flag the CLI knows.
 */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { jsonData, makeSandbox, removeSandbox, runCli } from "../cli/cli-helpers.ts";
import type { Sandbox } from "../cli/cli-helpers.ts";

const PKG = fileURLToPath(new URL("../..", import.meta.url));
const CLAUDE_PLUGIN = join(PKG, "..", "claude-plugin");

/** Flags every command accepts. */
const GLOBAL_FLAGS = new Set(["--json", "--project-dir", "--help", "--version"]);

interface Doc {
  file: string;
  kind: "skill" | "agent";
  /** Expected `name`: the skill folder or the agent file name. */
  expectedName: string;
  text: string;
}

/** Frontmatter `key: value` pairs of a Markdown file (only the simple one-line form the plugin formats use). */
function frontmatter(text: string): Record<string, string> | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (m === null) return null;
  const out: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv !== null) out[kv[1]!] = kv[2]!.trim();
  }
  return out;
}

/** Every directory entry of `dir` (empty when it does not exist). */
async function ls(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/** All skill and agent documents of the Claude plugin and of the aive plugins. */
async function collectDocs(): Promise<Doc[]> {
  const docs: Doc[] = [];
  const skillRoots = [join(CLAUDE_PLUGIN, "skills")];
  for (const p of await ls(join(PKG, "plugins"))) skillRoots.push(join(PKG, "plugins", p, "skills"));
  for (const root of skillRoots) {
    for (const name of await ls(root)) {
      const file = join(root, name, "SKILL.md");
      const text = await readFile(file, "utf8").catch(() => null);
      if (text !== null) docs.push({ file, kind: "skill", expectedName: name, text });
    }
  }
  for (const f of await ls(join(CLAUDE_PLUGIN, "agents"))) {
    if (!f.endsWith(".md")) continue;
    const file = join(CLAUDE_PLUGIN, "agents", f);
    docs.push({ file, kind: "agent", expectedName: basename(f, ".md"), text: await readFile(file, "utf8") });
  }
  return docs;
}

/** The code segments of a document: fenced block lines and inline backtick spans. */
function codeSegments(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) out.push(line);
    else for (const m of line.matchAll(/`([^`]+)`/g)) out.push(m[1]!);
  }
  return out;
}

/** One `aive …` invocation found in a code segment. */
interface Invocation {
  cmd: string;
  /** The word after the command when it looks like a subcommand (lowercase letters), else null. */
  sub: string | null;
  flags: string[];
  source: string;
}

/** Invocations in a code segment: `aive` at the start, or after `&&`, `;`, `|`, `$`. */
function invocations(segment: string): Invocation[] {
  const out: Invocation[] = [];
  const re = /(?:^|[;&|$]\s*|&&\s*)aive\s+([a-z][a-z-]*)(?:\s+([a-z][a-z-]*)(?![\w/<-]))?/g;
  for (const m of segment.matchAll(re)) {
    const rest = segment.slice(m.index);
    const until = rest.search(/\s*(?:&&|;|\|)\s*aive\b|\s*[;&|]/);
    const part = until > 0 ? rest.slice(0, until) : rest;
    out.push({ cmd: m[1]!, sub: m[2] ?? null, flags: [...part.matchAll(/(?<![\w-])(--[a-z][a-z-]*)/g)].map((x) => x[1]!), source: segment.trim() });
  }
  return out;
}

describe("skills and agents", () => {
  let sb: Sandbox;
  let docs: Doc[];
  /** Known commands (core + plugins, not the "later" ones) and their `aive help <cmd>` text. */
  const help = new Map<string, string>();

  before(async () => {
    sb = await makeSandbox();
    docs = await collectDocs();
    const list = jsonData(await runCli(sb, ["help", "--json"])) as { commands: { name: string; kind: string }[] };
    for (const c of list.commands) {
      if (c.kind === "later") continue;
      const run = await runCli(sb, ["help", c.name]);
      assert.equal(run.code, 0, `aive help ${c.name} failed: ${run.stderr}`);
      help.set(c.name, run.stdout);
    }
  });
  after(async () => {
    await removeSandbox(sb);
  });

  it("finds the edit-video skill, the vision agent and the plugin skills", () => {
    const names = docs.map((d) => `${d.kind}:${d.expectedName}`);
    for (const n of ["skill:edit-video", "agent:vision", "skill:cut", "skill:silence-filler", "skill:vision-transcript"]) assert.ok(names.includes(n), `missing ${n} in ${names.join(", ")}`);
  });

  it("every document has frontmatter with name and description", () => {
    for (const d of docs) {
      const fm = frontmatter(d.text);
      assert.ok(fm !== null, `${d.file}: no frontmatter`);
      assert.equal(fm.name, d.expectedName, `${d.file}: name must be "${d.expectedName}"`);
      assert.ok((fm.description ?? "").length >= 40, `${d.file}: description missing or too short`);
      if (d.kind === "agent") assert.ok((fm.tools ?? "").length > 0, `${d.file}: agents list their tools`);
    }
  });

  it("the plugin manifest is valid", async () => {
    const manifest = JSON.parse(await readFile(join(CLAUDE_PLUGIN, ".claude-plugin", "plugin.json"), "utf8")) as Record<string, unknown>;
    assert.equal(manifest.name, "aive");
    assert.match(String(manifest.version), /^\d+\.\d+\.\d+$/);
    assert.ok(String(manifest.description).length > 0);
  });

  it("every `aive` command, subcommand and flag in the docs exists in the CLI", () => {
    let checked = 0;
    const problems: string[] = [];
    for (const d of docs) {
      for (const seg of codeSegments(d.text)) {
        for (const inv of invocations(seg)) {
          checked++;
          const where = `${basename(dirname(d.file))}/${basename(d.file)}: \`${inv.source}\``;
          const text = help.get(inv.cmd);
          if (text === undefined) {
            problems.push(`${where}: unknown command "aive ${inv.cmd}"`);
            continue;
          }
          const subs = new Set([...text.matchAll(new RegExp(`aive ${inv.cmd} ([a-z][a-z-]*)`, "g"))].map((x) => x[1]!));
          if (inv.sub !== null && subs.size > 0 && inv.cmd !== "transcript" && !subs.has(inv.sub) && !/^m\d+$/.test(inv.sub)) {
            problems.push(`${where}: "aive ${inv.cmd} ${inv.sub}" is not a subcommand (known: ${[...subs].join(", ")})`);
          }
          for (const f of inv.flags) {
            if (!GLOBAL_FLAGS.has(f) && !text.includes(f)) problems.push(`${where}: flag ${f} is not in \`aive help ${inv.cmd}\``);
          }
        }
      }
    }
    assert.ok(checked > 30, `expected many examples, checked only ${checked}`);
    assert.deepEqual(problems, []);
  });

  it("the invocation scanner finds commands, subcommands and flags", () => {
    assert.deepEqual(invocations("aive cut delete 2:00-2:30 --why x --no-ripple"), [{ cmd: "cut", sub: "delete", flags: ["--why", "--no-ripple"], source: "aive cut delete 2:00-2:30 --why x --no-ripple" }]);
    assert.equal(invocations("aive vision describe m1 --from-file d.json")[0]?.sub, "describe");
    assert.equal(invocations("use aive here").length, 0);
    assert.equal(invocations("aive import <file> --json & aive undo")[0]?.flags.join(), "--json");
  });
});
