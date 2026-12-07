/**
 * Tiny strict-JSON syntax scanner used to locate the first syntax error in a file,
 * since `JSON.parse` messages do not reliably carry a position.
 */

/** Where and what the first JSON syntax error is. */
export interface JsonSyntaxError {
  /** Character offset (UTF-16 index) into the text. */
  offset: number;
  /** Short description, e.g. "trailing comma (JSON does not allow it)". */
  what: string;
}

/** 1-based line and column of a character offset. Works for LF and CRLF files. */
export function lineColumn(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, Math.min(offset, text.length));
  const lastNl = before.lastIndexOf("\n");
  const line = before.split("\n").length;
  return { line, column: before.length - (lastNl + 1) + 1 };
}

class Stop extends Error {
  readonly err: JsonSyntaxError;
  constructor(offset: number, what: string) {
    super(what);
    this.err = { offset, what };
  }
}

const WS = new Set([" ", "\t", "\n", "\r"]);
const MAX_DEPTH = 500;
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** Finds the first syntax error in `text`, or undefined when it is valid JSON. */
export function findJsonError(text: string): JsonSyntaxError | undefined {
  let i = 0;

  const skipWs = (): void => {
    while (i < text.length && WS.has(text[i]!)) i++;
  };

  /** Fails at `at` with a description of what was found there. */
  const unexpected = (at: number, expected?: string): never => {
    const c = text[at];
    const tail = expected ? `, expected ${expected}` : "";
    if (c === undefined) throw new Stop(text.length, `unexpected end of file${tail}`);
    if (c === "/" && (text[at + 1] === "/" || text[at + 1] === "*")) throw new Stop(at, "comments are not allowed in JSON");
    if (c === "'") throw new Stop(at, "strings must use double quotes, not single quotes");
    const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(at, at + 64));
    if (word) throw new Stop(at, `unexpected \`${word[0]}\` (text must be in double quotes; JSON only has true, false and null as bare words)${tail}`);
    throw new Stop(at, `unexpected character \`${c}\`${tail}`);
  };

  const string = (): void => {
    const start = i;
    i++;
    while (i < text.length) {
      const c = text[i]!;
      if (c === '"') {
        i++;
        return;
      }
      if (c < " ") throw new Stop(i, "line break or control character inside a string (use \\n)");
      if (c === "\\") {
        const e = text[i + 1];
        if (e !== undefined && '"\\/bfnrt'.includes(e)) i += 2;
        else if (e === "u" && /^[0-9A-Fa-f]{4}$/.test(text.slice(i + 2, i + 6))) i += 6;
        else throw new Stop(i, "invalid escape sequence in string");
      } else i++;
    }
    throw new Stop(start, "unterminated string (missing closing double quote)");
  };

  const value = (depth: number): void => {
    if (depth > MAX_DEPTH) throw new Stop(i, "nested too deeply");
    skipWs();
    const c = text[i];
    if (c === "{") return container(depth, "}", true);
    if (c === "[") return container(depth, "]", false);
    if (c === '"') return string();
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) {
      NUMBER.lastIndex = i;
      const m = NUMBER.exec(text);
      if (!m) throw new Stop(i, "invalid number");
      i += m[0].length;
      return;
    }
    for (const lit of ["true", "false", "null"]) {
      if (text.startsWith(lit, i) && !/[\w$]/.test(text[i + lit.length] ?? "")) {
        i += lit.length;
        return;
      }
    }
    unexpected(i, "a value");
  };

  const container = (depth: number, close: string, isObject: boolean): void => {
    i++;
    skipWs();
    if (text[i] === close) {
      i++;
      return;
    }
    for (;;) {
      skipWs();
      if (isObject) {
        if (text[i] !== '"') {
          const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 64));
          if (word) throw new Stop(i, `property name \`${word[0]}\` must be in double quotes`);
          unexpected(i, "a property name in double quotes");
        }
        string();
        skipWs();
        if (text[i] !== ":") unexpected(i, "`:`");
        i++;
      }
      value(depth + 1);
      skipWs();
      if (text[i] === ",") {
        const comma = i;
        i++;
        skipWs();
        if (text[i] === close) throw new Stop(comma, "trailing comma before the closing bracket (JSON does not allow it)");
        continue;
      }
      if (text[i] === close) {
        i++;
        return;
      }
      unexpected(i, `\`,\` or \`${close}\``);
    }
  };

  try {
    value(0);
    skipWs();
    if (i < text.length) unexpected(i, "end of file");
  } catch (err) {
    if (err instanceof Stop) return err.err;
    throw err;
  }
  return undefined;
}
