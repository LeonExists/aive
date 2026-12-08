/** `aive doctor`: checks that this machine can run aive. */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AiveError } from "../../core/errors.ts";
import { aiveHome } from "../../core/paths.ts";
import { readProjectRaw } from "../../core/project.ts";
import { validateProject } from "../../core/validate.ts";
import { parseCommandArgs } from "../args.ts";
import type { CliContext, CoreCommand } from "./shared.ts";
import { plural, validationOpts } from "./shared.ts";

const USAGE = "aive doctor";
const MIN_NODE_MAJOR = 26;

/** One line of the report. */
export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** Full path of an executable: as given when it has a directory, else searched on PATH (undefined if not found). On Windows `<name>.exe` is tried too. */
function locate(bin: string): string | undefined {
  const names = process.platform === "win32" && !/\.exe$/i.test(bin) ? [bin, `${bin}.exe`] : [bin];
  const dirs = path.basename(bin) !== bin ? [""] : (process.env["PATH"] ?? "").split(path.delimiter).filter((d) => d !== "");
  const candidates = dirs.flatMap((d) => names.map((n) => (d === "" ? n : path.join(d, n))));
  return candidates.find((c) => {
    try {
      return fs.statSync(c).isFile();
    } catch {
      return false;
    }
  });
}

/** First line printed by `<bin> -version`, or an error message. */
function versionLine(bin: string): Promise<{ ok: true; line: string } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    execFile(bin, ["-version"], { timeout: 15_000 }, (err, stdout) => {
      if (err) resolve({ ok: false, error: err.message.split("\n")[0]! });
      else resolve({ ok: true, line: stdout.split("\n")[0]!.trim() });
    });
  });
}

/** Checks one ffmpeg-family binary. */
async function checkBinary(label: string, bin: string): Promise<Check> {
  const where = locate(bin);
  if (where === undefined) return { name: label, ok: false, detail: `"${bin}" not found. Install it into ${path.join(aiveHome(), "bin")}, put it on PATH, or set AIVE_${label.toUpperCase()}.` };
  const v = await versionLine(where);
  return v.ok ? { name: label, ok: true, detail: `${where} — ${v.line}` } : { name: label, ok: false, detail: `${where} does not run: ${v.error}` };
}

/** Encoder check: which are usable and which one `render.encoder` would use. */
async function checkEncoders(ctx: CliContext): Promise<Check> {
  try {
    const { detectEncoders, pickEncoder } = await import("../../engine/encoders.ts");
    const found = await detectEncoders();
    const kinds = [...new Set(found.map((e) => e.kind))].join(", ") || "none";
    const pref = ctx.settings().get("render.encoder") as "auto" | "nvenc" | "videotoolbox" | "qsv" | "cpu";
    const codec = ctx.settings().get("render.codec") as "h264" | "h265";
    const picked = await pickEncoder(pref, codec, async () => found);
    return { name: "encoders", ok: true, detail: `available: ${kinds}; render.encoder=${pref} uses ${picked.name}` };
  } catch (err) {
    return { name: "encoders", ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Checks that the aive home folder can be written. */
function checkHome(): Check {
  const home = aiveHome();
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.accessSync(home, fs.constants.W_OK);
    return { name: "AIVE_HOME", ok: true, detail: `${home} (writable)` };
  } catch (err) {
    return { name: "AIVE_HOME", ok: false, detail: `${home} is not writable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Checks the plugin list for broken plugins. */
function checkPlugins(ctx: CliContext): Check {
  const bad = ctx.host.plugins.filter((p) => p.state === "error" || p.state === "incompatible");
  const enabled = ctx.host.plugins.filter((p) => p.state === "enabled").length;
  if (bad.length === 0) return { name: "plugins", ok: true, detail: `${enabled} enabled, ${ctx.host.plugins.length - enabled} not enabled` };
  return { name: "plugins", ok: false, detail: bad.map((p) => `${p.name} (${p.state}): ${p.reason ?? ""}`).join("; ") };
}

/** Validates the current project, when inside one. */
async function checkProject(ctx: CliContext, dir: string): Promise<Check> {
  try {
    ctx.settings(); // a malformed settings file is reported as itself, not as a failing plugin
    const r = await validateProject(await readProjectRaw(dir), validationOpts(ctx));
    if (r.ok) return { name: "project", ok: true, detail: `${dir} is valid${r.warnings.length > 0 ? ` (${plural(r.warnings.length, "warning")})` : ""}` };
    return { name: "project", ok: false, detail: `${dir} has ${plural(r.errors.length, "error")}; run \`aive validate\`` };
  } catch (err) {
    return { name: "project", ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** The `doctor` command. */
export const doctorCommand: CoreCommand = {
  name: "doctor",
  summary: "Check that ffmpeg, the encoders, plugins and the project are in order",
  usage: USAGE,
  async run(args, ctx) {
    parseCommandArgs(args, {}, USAGE);
    const major = Number(process.versions.node.split(".")[0]);
    const { resolveBinaries } = await import("../../engine/ffmpeg.ts");
    const bins = resolveBinaries();
    const checks: Check[] = [
      { name: "node", ok: major >= MIN_NODE_MAJOR, detail: major >= MIN_NODE_MAJOR ? `Node ${process.versions.node}` : `Node ${process.versions.node}; aive needs Node ${MIN_NODE_MAJOR} or newer` },
      await checkBinary("ffmpeg", bins.ffmpeg),
      await checkBinary("ffprobe", bins.ffprobe),
    ];
    checks.push(checks[1]!.ok ? await checkEncoders(ctx) : { name: "encoders", ok: false, detail: "skipped: ffmpeg is missing" });
    checks.push(checkHome(), checkPlugins(ctx));
    if (ctx.projectDir !== undefined) checks.push(await checkProject(ctx, ctx.projectDir));
    const lines = checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`);
    const failed = checks.filter((c) => !c.ok);
    if (failed.length > 0) {
      throw new AiveError("DOCTOR_FAILED", `${failed.length} of ${checks.length} checks failed.\n${lines.join("\n")}`, "Fix the lines marked ✗ above, then run `aive doctor` again.", { checks });
    }
    return { data: { ok: true, checks }, text: lines.join("\n") };
  },
};
