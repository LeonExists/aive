import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { isAiveError } from "../../src/core/errors.ts";
import { resolveMediaPath } from "../../src/core/media-path.ts";
import { globalPaths } from "../../src/core/paths.ts";
import { makeTempDir } from "../helpers/media.ts";

let dir: string;
const savedHome = process.env["AIVE_HOME"];
before(async () => {
  dir = await makeTempDir("aive-mediapath-");
  process.env["AIVE_HOME"] = path.join(dir, "home");
  for (const f of ["media/a.mp4", "media/a-cfr.mp4", ".aive/proxies/a.mp4", "home/library/lib/b.mp4"]) {
    await mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await writeFile(path.join(dir, f), "x");
  }
});
after(async () => {
  if (savedHome === undefined) delete process.env["AIVE_HOME"];
  else process.env["AIVE_HOME"] = savedHome;
  await rm(dir, { recursive: true, force: true });
});

test("resolveMediaPath: source is the path, or the normalized copy when present", () => {
  assert.equal(resolveMediaPath(dir, { path: "media/a.mp4" }, "source"), path.join(dir, "media", "a.mp4"));
  assert.equal(resolveMediaPath(dir, { path: "media/a.mp4", normalized: "media/a-cfr.mp4" }, "source"), path.join(dir, "media", "a-cfr.mp4"));
  assert.equal(resolveMediaPath(dir, { path: "media/a.mp4", proxy: ".aive/proxies/a.mp4" }, "source"), path.join(dir, "media", "a.mp4"));
});

test("resolveMediaPath: proxy prefers the proxy and falls back to the source", () => {
  const ref = { path: "media/a.mp4", proxy: ".aive/proxies/a.mp4" };
  assert.equal(resolveMediaPath(dir, ref, "proxy"), path.join(dir, ".aive", "proxies", "a.mp4"));
  assert.equal(resolveMediaPath(dir, { path: "media/a.mp4" }, "proxy"), path.join(dir, "media", "a.mp4"));
  assert.equal(resolveMediaPath(dir, { ...ref, proxy: ".aive/proxies/gone.mp4" }, "proxy"), path.join(dir, "media", "a.mp4"));
});

test("resolveMediaPath: ~library paths, backslashes and absolute paths", async () => {
  assert.equal(resolveMediaPath(dir, { path: "~library/lib/b.mp4" }, "source"), path.join(globalPaths().library, "lib", "b.mp4"));
  if (process.platform === "win32") {
    assert.equal(resolveMediaPath(dir, { path: "media\\a.mp4" }, "source"), path.join(dir, "media", "a.mp4"));
  } else {
    // on POSIX a backslash is part of the file name, not a separator
    await writeFile(path.join(dir, "media", "back\\slash.mp4"), "x");
    assert.equal(resolveMediaPath(dir, { path: "media/back\\slash.mp4" }, "source"), path.join(dir, "media", "back\\slash.mp4"));
    assert.throws(() => resolveMediaPath(dir, { path: "media\\a.mp4" }, "source"), (e) => isAiveError(e) && e.code === "MEDIA_NOT_FOUND");
    // a local file whose relative name merely looks like a Windows path is used as is
    await writeFile(path.join(dir, "C:\\clip.mp4"), "x");
    assert.equal(resolveMediaPath(dir, { path: "C:\\clip.mp4" }, "source"), path.join(dir, "C:\\clip.mp4"));
    for (const win of ["C:\\Users\\me\\a.mp4", "D:/clips/a.mp4", "\\\\server\\share\\a.mp4"]) {
      assert.throws(() => resolveMediaPath(dir, { path: win }, "source"), (e) => isAiveError(e) && e.code === "MEDIA_NOT_FOUND" && /Windows/.test(e.hint), win);
    }
  }
  const abs = path.join(dir, "media", "a.mp4");
  assert.equal(resolveMediaPath("/somewhere/else", { path: abs }, "source"), abs);
});

test("resolveMediaPath: a missing file is MEDIA_NOT_FOUND with a hint", () => {
  for (const ref of [{ path: "media/none.mp4" }, { path: "~library/none.mp4" }, { path: "media/a.mp4", normalized: "media/none.mp4" }]) {
    assert.throws(() => resolveMediaPath(dir, ref, "source"), (e) => isAiveError(e) && e.code === "MEDIA_NOT_FOUND" && e.hint.includes("aive import"));
  }
});
