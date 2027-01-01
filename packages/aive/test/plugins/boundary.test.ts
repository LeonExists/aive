/**
 * Plugin boundary: plugins under packages/aive/plugins/ reach core only through `ctx.aive` and `import type`.
 * A plugin may import (at runtime) only `node:` built-ins and files inside its own folder, with literal specifiers,
 * so it keeps working when installed outside the package (AIVE_HOME/plugins).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGINS = fileURLToPath(new URL("../../plugins", import.meta.url));
const SOURCE_EXT = /\.(ts|mts|cts|js|mjs|cjs)$/;

// ---------------------------------------------------------------- tokenizer

/** A token of the scanned source: comments are dropped; strings and templates are single tokens. */
interface Tok {
  t: "id" | "str" | "tpl" | "num" | "re" | "p";
  v: string;
}

const REGEX_AFTER = new Set(["return", "typeof", "case", "do", "else", "in", "of", "void", "delete", "throw", "new", "yield", "await"]);
const isIdStart = (c: string): boolean => /[A-Za-z_$#]/.test(c) || c > "\x7f";
const isIdPart = (c: string): boolean => /[\w$]/.test(c) || c > "\x7f";

/**
 * Splits JavaScript/TypeScript source into tokens, respecting comments, string and template literals (with nested
 * `${…}`) and regex literals, so that import-like text inside them is never mistaken for code. Good enough for
 * scanning imports; it is not a parser. `stopAtBrace` makes it return at the `}` closing a template substitution.
 */
export function tokenize(text: string): Tok[] {
  const out: Tok[] = [];
  scan(text, 0, out, false);
  return out;
}

function scan(text: string, start: number, out: Tok[], stopAtBrace: boolean): number {
  let i = start;
  let depth = 0;
  while (i < text.length) {
    const c = text[i]!;
    const n = text[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { const e = text.indexOf("*/", i + 2); i = e < 0 ? text.length : e + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let v = "";
      while (j < text.length && text[j] !== c && text[j] !== "\n") { if (text[j] === "\\") { v += text[j]! + (text[j + 1] ?? ""); j += 2; } else v += text[j++]!; }
      out.push({ t: "str", v });
      i = j + 1;
      continue;
    }
    if (c === "`") {
      let j = i + 1;
      let v = "";
      let subst = false;
      while (j < text.length && text[j] !== "`") {
        if (text[j] === "\\") { v += text[j]! + (text[j + 1] ?? ""); j += 2; }
        else if (text[j] === "$" && text[j + 1] === "{") { subst = true; j = scan(text, j + 2, out, true); }
        else v += text[j++]!;
      }
      out.push({ t: "tpl", v: subst ? `${v}\${…}` : v });
      i = j + 1;
      continue;
    }
    if (isIdStart(c)) { let j = i + 1; while (j < text.length && isIdPart(text[j]!)) j++; out.push({ t: "id", v: text.slice(i, j) }); i = j; continue; }
    if (/[0-9]/.test(c)) { let j = i + 1; while (j < text.length && /[\w.]/.test(text[j]!)) j++; out.push({ t: "num", v: text.slice(i, j) }); i = j; continue; }
    if (c === "/") {
      const prev = out.at(-1);
      const regex = prev === undefined || (prev.t === "p" && ![")", "]", "}"].includes(prev.v)) || (prev.t === "id" && REGEX_AFTER.has(prev.v));
      if (regex) {
        let j = i + 1;
        let inClass = false;
        while (j < text.length && text[j] !== "\n" && (inClass || text[j] !== "/")) {
          if (text[j] === "\\") j++;
          else if (text[j] === "[") inClass = true;
          else if (text[j] === "]") inClass = false;
          j++;
        }
        j++;
        while (j < text.length && isIdPart(text[j]!)) j++;
        out.push({ t: "re", v: text.slice(i, j) });
        i = j;
        continue;
      }
    }
    if (stopAtBrace) {
      if (c === "{") depth++;
      else if (c === "}" && depth-- === 0) return i + 1;
    }
    out.push({ t: "p", v: c });
    i++;
  }
  return i;
}

// ---------------------------------------------------------------- import finder

/** One import-like construct found in a source file. */
export interface Found {
  kind: "import" | "dynamic-import" | "require" | "create-require";
  /** The specifier; undefined when the argument is not a plain string literal. */
  spec?: string;
}

const isP = (t: Tok | undefined, v: string): boolean => t?.t === "p" && t.v === v;
const isId = (t: Tok | undefined, v?: string): boolean => t?.t === "id" && (v === undefined || t.v === v);

/** True when every specifier of the `{ … }` between tokens[open] and tokens[close] is `type X` (no runtime part). */
function allTypeSpecifiers(tokens: Tok[], open: number, close: number): boolean {
  const specs: Tok[][] = [[]];
  for (let k = open + 1; k < close; k++) {
    if (isP(tokens[k], ",")) specs.push([]);
    else specs.at(-1)!.push(tokens[k]!);
  }
  const real = specs.filter((s) => s.length > 0);
  return real.length > 0 && real.every((s) => isId(s[0], "type") && isId(s[1]) && !isId(s[1], "as"));
}

/** Every runtime import-like construct (type-only imports and exports are skipped). */
export function findImports(text: string): Found[] {
  const tokens = tokenize(text);
  const found: Found[] = [];
  const arg = (i: number, kind: Found["kind"]): void => {
    const a = tokens[i + 2];
    const after = tokens[i + 3];
    found.push(a?.t === "str" && (isP(after, ")") || isP(after, ",")) ? { kind, spec: a.v } : { kind });
  };
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.t !== "id" || isP(tokens[i - 1], ".")) continue;
    const next = tokens[i + 1];
    if (tok.v === "createRequire") found.push({ kind: "create-require" });
    else if (tok.v === "require" && isP(next, "(")) arg(i, "require");
    else if (tok.v === "import") {
      if (isP(next, "(")) arg(i, "dynamic-import");
      else if (isP(next, ".")) continue; // import.meta
      else if (next?.t === "str") found.push({ kind: "import", spec: next.v });
      else if (isId(next, "type") && (isP(tokens[i + 2], "{") || isP(tokens[i + 2], "*") || (isId(tokens[i + 2]) && !isId(tokens[i + 2], "from")))) continue;
      else {
        const from = clauseEnd(tokens, i + 1);
        if (from >= 0 && !(isP(next, "{") && allTypeSpecifiers(tokens, i + 1, closing(tokens, i + 1)))) found.push({ kind: "import", spec: tokens[from + 1]!.v });
      }
    } else if (tok.v === "export" && !isId(next, "type")) {
      if (isP(next, "*")) {
        const from = clauseEnd(tokens, i + 2);
        if (from >= 0) found.push({ kind: "import", spec: tokens[from + 1]!.v });
      } else if (isP(next, "{")) {
        const close = closing(tokens, i + 1);
        if (isId(tokens[close + 1], "from") && tokens[close + 2]?.t === "str" && !allTypeSpecifiers(tokens, i + 1, close)) found.push({ kind: "import", spec: tokens[close + 2]!.v });
      }
    }
  }
  return found;
}

/** Index of the `}` matching the `{` at `open` (or the end of the tokens). */
function closing(tokens: Tok[], open: number): number {
  let depth = 0;
  for (let k = open; k < tokens.length; k++) {
    if (isP(tokens[k], "{")) depth++;
    else if (isP(tokens[k], "}") && --depth === 0) return k;
  }
  return tokens.length;
}

/** Index of the `from` that ends the clause starting at `start` (followed by a string), or -1 at a `;` or the end. */
function clauseEnd(tokens: Tok[], start: number): number {
  for (let k = start; k < tokens.length; k++) {
    if (isP(tokens[k], ";")) return -1;
    if (isId(tokens[k], "from") && tokens[k + 1]?.t === "str") return k;
  }
  return -1;
}

// ---------------------------------------------------------------- rules

/** What is wrong with an import, or undefined when it is allowed. `pluginDir` is the folder of the plugin owning `file`. */
export function violation(found: Found, file: string, pluginDir: string): string | undefined {
  if (found.kind === "create-require") return "createRequire is not allowed (it is a way around the import rules)";
  if (found.spec === undefined) return `${found.kind === "require" ? "require()" : "import()"} with a computed argument (use a plain string literal)`;
  const spec = found.spec;
  if (/^file:/i.test(spec)) return `"${spec}" is a file: URL`;
  if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec) || spec.startsWith("\\\\") || spec.startsWith("/")) return `"${spec}" is an absolute path`;
  if (spec.startsWith(".")) {
    const resolved = path.resolve(path.dirname(file), spec);
    return resolved === pluginDir || resolved.startsWith(pluginDir + path.sep) ? undefined : `"${spec}" leaves the plugin's own folder (use ctx.aive, or \`import type\`)`;
  }
  if (spec.startsWith("node:") || builtinModules.includes(spec)) return undefined;
  return `"${spec}" is not a Node built-in (plugins may only import node: modules and their own files)`;
}

/** Every source file below `dir`. */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : SOURCE_EXT.test(e.name) ? [full] : [];
  });
}

/** Boundary violations of one file's text, as readable lines. */
export function fileViolations(file: string, text: string, pluginsRoot: string): string[] {
  // Resolve both so drive letters match on Windows (path.resolve adds the current drive).
  pluginsRoot = path.resolve(pluginsRoot);
  file = path.resolve(file);
  const pluginDir = path.resolve(pluginsRoot, path.relative(pluginsRoot, file).split(path.sep)[0]!);
  const root = path.dirname(file) === pluginsRoot ? pluginsRoot : pluginDir;
  return findImports(text).flatMap((f) => {
    const why = violation(f, file, root);
    return why === undefined ? [] : [`${path.relative(pluginsRoot, file)}: ${why}`];
  });
}

describe("plugin boundary", () => {
  test("no plugin imports anything but node: built-ins and its own files at runtime", () => {
    const files = sourceFiles(PLUGINS);
    assert.ok(files.length > 0, "found plugin sources");
    assert.deepEqual(files.flatMap((f) => fileViolations(f, fs.readFileSync(f, "utf8"), PLUGINS)), []);
  });
});

describe("boundary scanner", () => {
  const root = path.join(path.sep, "p", "plugins");
  const file = path.join(root, "mine", "sub", "index.ts");
  const check = (code: string): string[] => fileViolations(file, code, root);

  test("allowed: type imports, node: and built-in modules, files inside the plugin folder", () => {
    assert.deepEqual(check(`
import type { A } from "../../../src/core/a.ts";
import type B from "../../../src/core/b.ts";
import type * as C from "../../../src/core/c.ts";
import { type D, type E } from "../../../src/core/d.ts";
export type { F } from "../../../src/core/f.ts";
export { type G } from "../../../src/core/g.ts";
import { parseArgs } from "node:util";
import path from "path";
import { readFile } from "fs/promises";
import local from "./local.ts";
import up from "../shared/helper.ts";
export * from "../other.ts";
const lazy = await import("./lazy.ts");
`), []);
  });

  test("forbidden: runtime imports of core, of other plugins, and of packages", () => {
    const bad = (code: string): void => assert.equal(check(code).length, 1, code);
    bad(`import { x } from "../../../../src/core/a.ts";`);
    bad(`import x from "../../../../src/core/a.ts";`);
    bad(`import * as x from "../../../../src/core/a.ts";`);
    bad(`import { type A, b } from "../../../../src/core/a.ts";`);
    bad(`import {} from "../../../../src/core/a.ts";`);
    bad(`import type, { b } from "../../../../src/core/a.ts";`);
    bad(`import type from "../../../../src/core/a.ts";`);
    bad(`import "../../../../src/core/side.ts";`);
    bad(`export { x } from "../../../../src/core/a.ts";`);
    bad(`export * from "../../../../src/core/a.ts";`);
    bad(`export * as ns from "../../../../src/core/a.ts";`);
    bad(`const x = await import("../../../../src/core/a.ts");`);
    bad(`const x = require("../../../../src/core/a.ts");`);
    bad(`import { x } from "../../other-plugin/index.ts";`);
    bad(`import { x } from "../../../../../outside.ts";`);
    bad(`import semver from "semver";`);
    bad(`import x from "@scope/pkg";`);
    bad(`import x from "node-fetch";`);
  });

  test("forbidden: absolute paths, file: URLs, computed import()/require(), createRequire", () => {
    const bad = (code: string): void => assert.equal(check(code).length, 1, code);
    bad(`import x from "/abs/a.ts";`);
    bad(`import x from "C:\\\\abs\\\\a.ts";`);
    bad(`import x from "C:/abs/a.ts";`);
    bad(`import x from "\\\\\\\\server\\\\share\\\\a.ts";`);
    bad(`import x from "file:///abs/a.ts";`);
    bad(`import x from "FILE:///abs/a.ts";`);
    bad(`const m = await import(name);`);
    bad("const m = await import(`./a-${n}.ts`);");
    bad(`const m = await import("./a" + ".ts");`);
    bad(`const m = require(name);`);
    bad(`const r = createRequire(url);`);
    assert.equal(check(`import { createRequire } from "node:module"; const r = createRequire(import.meta.url);`).length, 2, "the import and the call");
  });

  test("text inside comments, strings, templates and regex literals is not code", () => {
    assert.deepEqual(check(`
// import { x } from "../../../../src/core/a.ts";
/* import { y } from "../../../../src/core/b.ts"; */
/** \`import z from "../../../../src/core/c.ts"\` in a doc */
const s = 'import { x } from "../../../../src/core/a.ts"';
const t = \`import { x } from "../../../../src/core/a.ts" \${1 + 1} \${ \`nested \${"import('../../x')"}\` }\`;
const re = /["'\`]import\\("..\\/..\\/x"\\)/g;
const division = 4 / 2; const more = 8 / 2; // not a regex: " ' \`
import { ok } from "node:fs";
`), []);
  });

  test("code inside a template substitution is scanned", () => {
    assert.equal(check("const x = `${await import('../../../../src/core/a.ts')}`;").length, 1);
  });

  test("files directly under plugins/ may only use node: modules", () => {
    const top = path.join(root, "loose.ts");
    assert.equal(fileViolations(top, `import x from "./sibling.ts"; import y from "../up.ts";`, root).length, 1);
  });

  test("every source extension is scanned", () => {
    for (const name of ["a.ts", "a.mts", "a.cts", "a.js", "a.mjs", "a.cjs"]) assert.match(name, SOURCE_EXT);
    assert.doesNotMatch("a.json", SOURCE_EXT);
  });
});
