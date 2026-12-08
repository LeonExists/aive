import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { describeManualEdit, manualEditMessage } from "../../src/core/describe-edit.ts";
import { readProject, writeProject } from "../../src/core/project.ts";
import { newProject } from "../../src/core/scaffold.ts";
import { saveVersion } from "../../src/core/versions.ts";

type Doc = { output: Record<string, unknown>; media: Record<string, unknown>; tracks: { id: string; kind: string; clips: Record<string, unknown>[] }[] };
const base = (): Doc => ({
  output: { width: 1920, height: 1080, fps: 30 },
  media: { m1: { path: "a.mp4" } },
  tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", at: 0, in: 0, out: 5 }, { id: "c2", media: "m1", at: 9, in: 5, out: 8 }] }],
});

test("describeManualEdit: moved clip, added clip and changed output", () => {
  const after = base();
  after.tracks[0]!.clips[1]!["at"] = 10;
  after.tracks[0]!.clips.push({ id: "c3", media: "m1", at: 13, out: 2 });
  after.output["fps"] = 25;
  assert.equal(describeManualEdit(base(), after), "Manual edit: c2.at 9→10; c3 added on v1; output.fps 30→25");
});

test("describeManualEdit: removed clip, moved track, added track, media and top-level changes", () => {
  const after = base();
  after.tracks[0]!.clips.shift();
  after.tracks.push({ id: "v2", kind: "video", clips: [] });
  after.media["m2"] = { path: "b.mp4" };
  assert.equal(describeManualEdit(base(), after), "Manual edit: track v2 added; c1 removed from v1; media m2 added");
  const moved = base();
  const [c2] = moved.tracks[0]!.clips.splice(1, 1);
  moved.tracks.push({ id: "v2", kind: "video", clips: [c2!] });
  assert.equal(describeManualEdit(base(), moved), "Manual edit: track v2 added; c2.track v1→v2");
});

test("describeManualEdit: nested changes and no structural change", () => {
  const after = base();
  after.tracks[0]!.clips[0]!["transform"] = { scale: 2 };
  assert.equal(describeManualEdit(base(), after), "Manual edit: c1.transform changed");
  assert.equal(describeManualEdit(base(), base()), "Manual edit of project file (formatting only)");
});

test("describeManualEdit: capped at about 200 characters with a count of the rest", () => {
  const after = base();
  for (let i = 0; i < 40; i++) after.tracks[0]!.clips.push({ id: `clip${i}`, media: "m1", at: 100 + i, out: 1 });
  const text = describeManualEdit(base(), after);
  assert.ok(text.length < 230, text);
  assert.match(text, /; …and \d+ more$/);
  assert.match(text, /^Manual edit: clip0 added on v1; clip1 added on v1/);
});

let root: string;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aive-describe-"));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test("manualEditMessage compares the file with the latest version", async () => {
  const dir = await newProject(root, "p");
  assert.equal(await manualEditMessage(dir), "Manual edit of project file (formatting only)");
  const p = await readProject(dir);
  p.output.fps = 24;
  await writeProject(dir, p);
  assert.match(await manualEditMessage(dir), /^Manual edit: output\.fps \d+→24$/);
  await saveVersion(dir, { message: "x", source: "auto" });
});
