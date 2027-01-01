// Installs whisper.cpp's `whisper-cli` into ./.dev/bin (plain ESM, no dependencies).
//   win32-x64 / linux-x64: pinned prebuilt release archive (CPU build, DLLs / .so files next to the exe).
//   darwin-arm64: no prebuilt CLI exists, so the pinned source is built with a pinned project-local
//     CMake (.dev/tools/cmake) using Apple clang. Everything stays inside ./.dev. Two binaries:
//       whisper-cli        CPU only (GGML_METAL=OFF, Accelerate BLAS): never uses the GPU or its shader cache
//       whisper-cli-metal  Metal GPU; built only on request: AIVE_WHISPER_METAL=1 or --with-metal
// Called from scripts/fetch-binaries.mjs; also runnable alone:  node scripts/fetch-whisper.mjs [--with-metal]
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BIN_DIR, DEV, DOWNLOADS, ensureDownload, exeName, exists, extract, findFile, run, runVisible } from "./fetch-util.mjs";

/** whisper.cpp release build `b5907` (= commit 5eaee0cc, one commit before tag v1.9.6). */
const RELEASE = "b5907";
const COMMIT = "5eaee0cc9024eb9e9a99469199920c8b7f5cb9ec";
const RELEASE_URL = `https://github.com/ggml-org/whisper.cpp/releases/download/${RELEASE}`;

/**
 * Pinned source (macOS build). The archive is of the exact commit the prebuilt binaries were built from.
 * Caveat: GitHub generates commit archives on the fly, so the bytes (and this hash) could in theory drift
 * if GitHub changes its tar/gzip settings. That fails loudly with a sha256 mismatch and nothing is
 * installed; re-verify the source and update the pin (the commit itself is immutable).
 */
const SOURCE = {
  archive: `whisper.cpp-${RELEASE}-src.tar.gz`,
  url: `https://github.com/ggml-org/whisper.cpp/archive/${COMMIT}.tar.gz`,
  sha256: "2779bca626cadd18674fdd41ffa73e4fbf2dd90df5977d96fd36c97c1c9b68c9",
};

/** Pinned CMake (macOS only; Windows/Linux use the prebuilt whisper archives). */
const CMAKE = {
  version: "4.5.2",
  archive: "cmake-4.5.2-macos-universal.tar.gz",
  url: "https://github.com/Kitware/CMake/releases/download/v4.5.2/cmake-4.5.2-macos-universal.tar.gz",
  sha256: "55d0cc30ab949dfa074a84cce5b90b45554ed035e032cd6470bc8dae09e86778",
};

/**
 * Prebuilt CLI archives. `libs` matches exactly the shared libraries whisper-cli needs next to it:
 * whisper, ggml, ggml-base and the dlopen'd ggml-cpu-<arch> backends (not llama/parakeet/SDL2).
 */
const PREBUILT = {
  "win32-x64": {
    archive: `whisper-${RELEASE}-bin-x64.zip`,
    url: `${RELEASE_URL}/whisper-bin-x64.zip`,
    sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
    libs: /^(whisper|ggml|ggml-base|ggml-cpu-[a-z0-9_]+)\.dll$/i,
  },
  "linux-x64": {
    archive: `whisper-${RELEASE}-bin-ubuntu-x64.tar.gz`,
    url: `${RELEASE_URL}/whisper-bin-ubuntu-x64.tar.gz`,
    sha256: "a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd",
    libs: /^lib(whisper|ggml|ggml-base|ggml-cpu-[a-z0-9_]+)\.so(\.[0-9.]+)?$/,
  },
};

const key = `${process.platform}-${process.arch}`;
const STAMP = join(BIN_DIR, ".whisper.json");
const CMAKE_DIR = join(DEV, "tools", "cmake");
const CMAKE_BIN = join(CMAKE_DIR, "CMake.app", "Contents", "bin", "cmake");
const BUILD_DIR = join(DEV, "build", `whisper.cpp-${RELEASE}`);

/** Bump when the macOS build procedure changes in a way the flags below do not capture. */
const BUILD_REV = "4";

/**
 * Picks the ARM instruction set for the CPU build from what this Mac reports (the build runs on the
 * machine that will use it). Reading sysctl is safe; ggml's own "native" probe executes SVE/SME test
 * programs that crash with SIGILL on most Apple chips, and macOS then writes crash reports.
 */
async function cpuArchFlag() {
  const has = async (feat) => (await run("sysctl", ["-n", `hw.optional.arm.FEAT_${feat}`])).stdout.trim() === "1";
  const [dot, fp16, i8mm, bf16] = await Promise.all(["DotProd", "FP16", "I8MM", "BF16"].map(has));
  if (dot && fp16 && i8mm && bf16) return "armv8.6-a+dotprod+fp16+i8mm+bf16";
  return "armv8.2-a+dotprod+fp16";
}

/**
 * CMake configure flags of the macOS builds (part of the install stamp, so changing them rebuilds).
 * The CPU build keeps Accelerate/BLAS (default ON), about 1.5-2x faster than plain ggml kernels. Caveat:
 * Accelerate loads Metal/MetalPerformanceShaders/AccelerateGPU at startup (no GPU memory was observed
 * in use, see DEV-FOOTPRINT.md). If that is ever a problem, add "-DGGML_BLAS=OFF", "-DGGML_ACCELERATE=OFF" here.
 * KleidiAI (-DGGML_CPU_KLEIDIAI=ON) was measured 4-8x SLOWER on an M5 Pro and needs another download; left off.
 */
function cmakeFlags(arch, metal) {
  return [
    "-DCMAKE_BUILD_TYPE=Release",
    ...(metal
      ? ["-DGGML_METAL=ON", "-DGGML_METAL_EMBED_LIBRARY=ON"]
      : ["-DGGML_METAL=OFF"]),
    "-DBUILD_SHARED_LIBS=OFF",
    "-DWHISPER_BUILD_TESTS=OFF", "-DWHISPER_BUILD_EXAMPLES=ON",
    "-DGGML_CCACHE=OFF",
    "-DGGML_NATIVE=OFF", `-DGGML_CPU_ARM_ARCH=${arch}`,
  ];
}

/** True when the user asked for the optional Metal (GPU) binary. */
const wantMetal = () => process.env.AIVE_WHISPER_METAL === "1" || process.argv.includes("--with-metal");

/**
 * What to install on this platform: one entry per binary with the hash that identifies its recipe
 * (pins, build revision, flags) and how to produce it.
 */
async function targets() {
  if (key !== "darwin-arm64") return [{ name: "whisper-cli", hash: PREBUILT[key].sha256, prebuilt: PREBUILT[key] }];
  const arch = await cpuArchFlag();
  const entry = (name, metal) => {
    const flags = cmakeFlags(arch, metal);
    const hash = createHash("sha256").update(JSON.stringify([SOURCE.sha256, CMAKE.sha256, BUILD_REV, flags])).digest("hex");
    return { name, hash, flags };
  };
  return [entry("whisper-cli", false), ...(wantMetal() ? [entry("whisper-cli-metal", true)] : [])];
}

/** The stamp left by the previous install, or null. */
async function readStamp() {
  try {
    return JSON.parse(await readFile(STAMP, "utf8"));
  } catch {
    return null;
  }
}

/** True when every wanted binary is installed with the current recipe hash. */
async function missingTargets(all) {
  const stamp = await readStamp();
  const current = stamp?.platform === key && stamp.release === RELEASE;
  const missing = [];
  for (const t of all) {
    if (!current || stamp.hashes?.[t.name] !== t.hash || !(await exists(join(BIN_DIR, exeName(t.name))))) missing.push(t);
  }
  return missing;
}

/** Downloads and unpacks the pinned CMake into .dev/tools/cmake (skipped when already there). */
async function ensureCmake() {
  const stampFile = join(CMAKE_DIR, ".version");
  if ((await exists(CMAKE_BIN)) && (await exists(stampFile)) && (await readFile(stampFile, "utf8")).trim() === CMAKE.sha256) return;
  const archive = join(DOWNLOADS, CMAKE.archive);
  await ensureDownload({ url: CMAKE.url, dest: archive, sha256: CMAKE.sha256, label: "cmake" });
  await extract(archive, CMAKE_DIR, ["--strip-components=1"]);
  await writeFile(stampFile, `${CMAKE.sha256}\n`);
}

/** Unpacks the pinned source into BUILD_DIR (wiping it) after making sure CMake and the archive are present. */
async function prepareSource() {
  await ensureCmake();
  const archive = join(DOWNLOADS, SOURCE.archive);
  await ensureDownload({ url: SOURCE.url, dest: archive, sha256: SOURCE.sha256, label: "whisper.cpp" });
  // A fresh tree every time (extract wipes BUILD_DIR): no half-built state can leak in.
  await extract(archive, BUILD_DIR, ["--strip-components=1"]);
}

/** Builds whisper-cli with the given CMake flags (macOS arm64, static) in its own build folder; returns the binary path. */
async function buildMac(name, flags) {
  // Keep compiler caches and temp files inside .dev (clang module cache, ccache). Note: Apple's
  // /usr/bin developer-tool shims (clang, git, lipo, ...) also keep a tiny `xcrun_db` in the macOS
  // per-user temp dir; that cannot be redirected (see DEV-FOOTPRINT.md).
  const tmp = join(DEV, "tmp");
  const cache = join(DEV, "cache");
  await mkdir(tmp, { recursive: true });
  const env = { ...process.env, TMPDIR: tmp, CLANG_MODULE_CACHE_PATH: join(cache, "clang-modules"), XDG_CACHE_HOME: cache };
  const build = join(BUILD_DIR, `build-${name}`);
  const jobs = String(Math.min(availableParallelism(), 4)); // gentle on the machine's temperature
  console.log(`[whisper] configuring ${name} (whisper.cpp ${RELEASE}, cmake ${CMAKE.version}): ${flags.filter((f) => /METAL=|ARM_ARCH/.test(f)).join(" ")}`);
  await runVisible(CMAKE_BIN, ["-S", BUILD_DIR, "-B", build, ...flags], { env });
  console.log(`[whisper] building ${name} with ${jobs} jobs`);
  await runVisible(CMAKE_BIN, ["--build", build, "--config", "Release", "--target", "whisper-cli", "-j", jobs], { env });
  const built = await findFile(build, "whisper-cli");
  if (!built) throw new Error("whisper-cli was not produced by the build");
  return built;
}

/**
 * Unpacks the prebuilt archive and copies the shared libraries whisper-cli needs into .dev/bin.
 * Returns the extracted whisper-cli path and the names of the copied libraries.
 */
async function installPrebuilt(p) {
  const archive = join(DOWNLOADS, p.archive);
  await ensureDownload({ url: p.url, dest: archive, sha256: p.sha256, label: "whisper" });
  const dir = join(DOWNLOADS, "extract-whisper");
  await extract(archive, dir);
  const cli = await findFile(dir, exeName("whisper-cli"));
  if (!cli) throw new Error(`${exeName("whisper-cli")} not found inside ${p.archive}`);
  const srcDir = dirname(cli);
  const libs = (await readdir(srcDir)).filter((name) => p.libs.test(name));
  // verbatimSymlinks keeps libwhisper.so -> libwhisper.so.1 style links relative (Linux).
  for (const name of libs) await cp(join(srcDir, name), join(BIN_DIR, name), { verbatimSymlinks: true });
  return { cli, libs, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Copies `cli` to `<name>.new`, checks that it runs, then renames it into place (a failed install never replaces a working binary). */
async function stageAndSwap(cli, name) {
  const staged = join(BIN_DIR, exeName(`${name}.new`));
  const final = join(BIN_DIR, exeName(name));
  try {
    await cp(cli, staged);
    await chmod(staged, 0o755);
    if (process.platform === "darwin") await run("xattr", ["-d", "com.apple.quarantine", staged]);
    const probe = await run(staged, ["--help"]); // --help never initialises Metal
    if (!/usage:/i.test(probe.stdout + probe.stderr)) {
      throw new Error(`${name} does not run: ${(probe.stderr || probe.stdout).slice(0, 500)}`);
    }
    await rename(staged, final);
  } finally {
    await rm(staged, { force: true });
  }
  return final;
}

/** Installs the pinned whisper binaries into .dev/bin (no-op when the stamp matches). */
export async function installWhisper() {
  if (key !== "darwin-arm64" && !PREBUILT[key]) {
    throw new Error(`no pinned whisper-cli for ${key}; add one to scripts/fetch-whisper.mjs`);
  }
  const wanted = await targets();
  const todo = await missingTargets(wanted);
  if (todo.length === 0) {
    console.log(`[whisper] ${RELEASE} already installed in ${BIN_DIR}: ${wanted.map((t) => t.name).join(", ")}`);
    return;
  }
  await mkdir(BIN_DIR, { recursive: true });
  const started = Date.now();
  const previous = await readStamp();
  const samePlatform = previous?.platform === key && previous.release === RELEASE;
  // Keep what earlier runs installed (e.g. the opt-in Metal binary) unless it is being replaced now.
  const hashes = samePlatform ? { ...previous.hashes } : {};
  let libs = [];

  if (key === "darwin-arm64") {
    await prepareSource();
    for (const t of todo) {
      const final = await stageAndSwap(await buildMac(t.name, t.flags), t.name);
      hashes[t.name] = t.hash;
      console.log(`[whisper] installed ${final}`);
    }
  } else {
    const { cli, libs: copied, cleanup } = await installPrebuilt(PREBUILT[key]);
    try {
      libs = copied;
      hashes["whisper-cli"] = todo[0].hash;
      console.log(`[whisper] installed ${await stageAndSwap(cli, "whisper-cli")}`);
    } finally {
      await cleanup();
    }
    // Libraries of an older pin that the new one does not ship must not linger next to the binary.
    for (const stale of (previous?.files ?? []).filter((n) => !libs.includes(n))) await rm(join(BIN_DIR, stale), { force: true });
  }
  await writeFile(STAMP, JSON.stringify({ platform: key, release: RELEASE, hashes, files: libs }, null, 2) + "\n");
  console.log(`[whisper] done in ${Math.round((Date.now() - started) / 1000)} s`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await installWhisper();
