import { test } from "node:test";
import assert from "node:assert/strict";
import { formatIssues, validateProject, type PluginValidator } from "../../src/core/validate.ts";
import type { Issue } from "../../src/core/types.ts";

const KNOWN: PluginValidator[] = [{ name: "zoom-pan" }, { name: "custom-visuals" }, { name: "captions" }];

/** The example project from SPEC.md §3.2. */
function specExample(): Record<string, unknown> {
  return {
    aive: "1.0",
    output: { width: 1920, height: 1080, fps: 30, preset: "youtube" },
    media: { m1: { path: "media/interview.mp4", proxy: ".aive/proxies/m1.mp4" }, m2: { path: "~library/music/calm-piano.mp3" } },
    tracks: [
      {
        id: "v1",
        kind: "video",
        clips: [
          {
            id: "c1",
            media: "m1",
            in: 12.4,
            out: 58.1,
            at: 0.0,
            effects: [{ plugin: "zoom-pan", keys: [{ t: 3.2, scale: 1.0 }, { t: 4.0, scale: 1.3, focus: [0.6, 0.4] }] }],
          },
        ],
      },
      { id: "a1", kind: "audio", clips: [{ id: "c9", media: "m2", at: 0, duck: "auto" }] },
      { id: "g1", kind: "graphics", items: [{ id: "v7", plugin: "custom-visuals", component: "bar-chart", at: 20.0, dur: 6.0, props: { title: "Revenue", values: [3, 5, 8] } }] },
    ],
    captions: { plugin: "captions", source: "transcript", style: "style.md#Captions" },
  };
}

type Doc = ReturnType<typeof specExample>;
type Any = Record<string, any>; // eslint-disable-line -- test-only mutation helper

const info = (duration: number, extra: Partial<{ hasVideo: boolean; hasAudio: boolean }> = {}) => ({ duration, hasVideo: true, hasAudio: true, fingerprint: "fp", ...extra });

/** A small project with a video track of the given clips and media m1 (60 s, with info). */
function withClips(clips: unknown[], mediaInfo: unknown = info(60)): Doc {
  return {
    aive: "1.0",
    output: { width: 1280, height: 720, fps: 30 },
    media: { m1: { path: "a.mp4", info: mediaInfo } },
    tracks: [{ id: "v1", kind: "video", clips }],
  };
}

async function errorsOf(doc: unknown, plugins = KNOWN): Promise<Issue[]> {
  return (await validateProject(doc, { plugins })).errors;
}

function assertIssue(issues: Issue[], path: string, problemPart: string): Issue {
  const found = issues.find((i) => i.path === path && i.problem.includes(problemPart));
  assert.ok(found, `expected issue at ${path} containing "${problemPart}", got:\n${formatIssues(issues)}`);
  assert.ok(found.fix.length > 0, "fix must be non-empty");
  assert.ok(found.problem.length > 0);
  return found;
}

test("SPEC example validates with only the duration-unknown warning", async () => {
  const r = await validateProject(specExample(), { plugins: KNOWN });
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.ok(r.project);
  const unknownDuration = r.warnings.filter((w) => w.problem.includes("unknown until import"));
  assert.equal(unknownDuration.length, 1); // only c9 (c1 has an explicit out)
});

test("missing out + unknown info is a warning, not an error", async () => {
  const doc = specExample();
  const r = await validateProject(doc, { plugins: KNOWN });
  assert.equal(r.ok, true);
  const w = r.warnings.find((x) => x.path === "tracks[1].clips[0]");
  assert.ok(w, formatIssues(r.warnings));
  assert.equal(w.severity, "warning");
  assert.ok(w.fix.length > 0);
});

test("non-object document", async () => {
  assertIssue(await errorsOf([]), "(root)", "must be a JSON object");
});

test("missing aive version", async () => {
  const doc = specExample() as Any;
  delete doc["aive"];
  assertIssue(await errorsOf(doc), "(root)", "missing required field `aive`");
});

test("newer major version is rejected", async () => {
  const doc = specExample() as Any;
  doc["aive"] = "2.0";
  const i = assertIssue(await errorsOf(doc), "aive", "newer aive");
  assert.match(i.fix, /Upgrade/);
});

test("bad version format", async () => {
  const doc = specExample() as Any;
  doc["aive"] = "one";
  assertIssue(await errorsOf(doc), "aive", "not in the required format");
});

test("required field", async () => {
  const doc = withClips([{ id: "c1", media: "m1" }]);
  const i = assertIssue(await errorsOf(doc), "tracks[0].clips[0]", "missing required field `at`");
  assert.match(i.fix, /Add/);
});

test("additionalProperties suggests the closest allowed field", async () => {
  const doc = withClips([{ id: "c1", media: "m1", at: 0, ot: 5 }]);
  const i = assertIssue(await errorsOf(doc), "tracks[0].clips[0].ot", "unknown field `ot`");
  assert.match(i.fix, /`out`/);
});

test("type error", async () => {
  const doc = withClips([{ id: "c1", media: "m1", at: "zero" }]);
  assertIssue(await errorsOf(doc), "tracks[0].clips[0].at", "must be of type number");
});

test("enum lists allowed values", async () => {
  const doc = withClips([{ id: "c1", media: "m1", at: 0, transform: { fit: "covr" } }]);
  const i = assertIssue(await errorsOf(doc), "tracks[0].clips[0].transform.fit", "not an allowed value");
  assert.match(i.fix, /"contain", "cover", "stretch"/);
  assert.match(i.fix, /Did you mean `cover`/);
});

test("minimum / maximum / exclusive bounds", async () => {
  const doc = withClips([{ id: "c1", media: "m1", at: -1, transform: { opacity: 1.5, scale: 0 } }]);
  const errors = await errorsOf(doc);
  assertIssue(errors, "tracks[0].clips[0].at", "too small");
  assertIssue(errors, "tracks[0].clips[0].transform.opacity", "too large");
  assertIssue(errors, "tracks[0].clips[0].transform.scale", "too small");
  const out = (doc as Any)["output"];
  out["width"] = 8;
  out["fps"] = 500;
  const errors2 = await errorsOf(doc);
  assertIssue(errors2, "output.width", "too small");
  assertIssue(errors2, "output.fps", "too large");
});

test("pattern: bad ids and background colour", async () => {
  const doc = withClips([{ id: "1bad", media: "m1", at: 0 }]);
  (doc as Any)["output"]["background"] = "red";
  const errors = await errorsOf(doc);
  const i = assertIssue(errors, "tracks[0].clips[0].id", "not in the required format");
  assert.match(i.fix, /letters, digits/);
  assertIssue(errors, "output.background", "not in the required format");
});

test("pattern: bad media key points at the key", async () => {
  const doc = withClips([]);
  (doc as Any)["media"]["bad key"] = { path: "x.mp4" };
  assertIssue(await errorsOf(doc), 'media["bad key"]', "not in the required format");
});

test("const: track kind variant error points at the right variant", async () => {
  const doc = withClips([]);
  (doc as Any)["tracks"][0]["kind"] = "videoo";
  const errors = await errorsOf(doc);
  const i = assertIssue(errors, "tracks[0].kind", "not an allowed value");
  assert.match(i.fix, /Did you mean `video`/);
  assert.equal(errors.length, 1);
});

test("graphics track with clips / video track with items: one rename issue", async () => {
  const doc = withClips([]);
  (doc as Any)["tracks"].push({ id: "g1", kind: "graphics", clips: [] });
  const errors = await errorsOf(doc);
  const i = assertIssue(errors, "tracks[1].clips", "unknown field `clips`");
  assert.match(i.fix, /Rename `clips` to `items`/);
  assert.equal(errors.length, 1, formatIssues(errors));

  const doc2 = withClips([]);
  (doc2 as Any)["tracks"][0] = { id: "v1", kind: "video", items: [] };
  const errors2 = await errorsOf(doc2);
  const j = assertIssue(errors2, "tracks[0].items", "unknown field `items`");
  assert.match(j.fix, /Rename `items` to `clips`/);
  assert.equal(errors2.length, 1, formatIssues(errors2));
});

test("top-level required wording avoids (root) in the fix", async () => {
  const doc = specExample() as Any;
  delete doc["aive"];
  const i = assertIssue(await errorsOf(doc), "(root)", "missing required field `aive`");
  assert.match(i.fix, /top level of the project/);
  assert.ok(!i.fix.includes("(root)"));
});

test("prototype keys are not media ids", async () => {
  for (const name of ["constructor", "toString", "hasOwnProperty"]) {
    const doc = withClips([{ id: "c1", media: name, at: 0, out: 5 }]);
    assertIssue(await errorsOf(doc), "tracks[0].clips[0].media", `unknown media "${name}"`);
  }
});

test("overlap path uses the clip index even with duplicate ids", async () => {
  const doc = withClips([
    { id: "c1", media: "m1", at: 0, out: 10 },
    { id: "c1", media: "m1", at: 5, out: 10 },
  ]);
  const errors = await errorsOf(doc);
  assertIssue(errors, "tracks[0].clips[1].at", "overlaps");
});

test("odd output size is an error", async () => {
  const doc = withClips([]);
  (doc as Any)["output"]["width"] = 1921;
  const i = assertIssue(await errorsOf(doc), "output.width", "odd");
  assert.match(i.fix, /1922/);
});

test("duplicate ids across tracks, clips and graphics items", async () => {
  const doc = withClips([{ id: "c1", media: "m1", at: 0, out: 5 }, { id: "c1", media: "m1", at: 5, out: 10 }]);
  (doc as Any)["tracks"].push({ id: "c1", kind: "graphics", items: [] });
  const errors = await errorsOf(doc);
  assertIssue(errors, "tracks[0].clips[1].id", 'id "c1" is already used by tracks[0].clips[0]');
  assertIssue(errors, "tracks[1].id", 'id "c1" is already used');
});

test("unknown media reference with suggestion", async () => {
  const doc = withClips([{ id: "c1", media: "mi", at: 0, out: 5 }]);
  const i = assertIssue(await errorsOf(doc), "tracks[0].clips[0].media", 'unknown media "mi"');
  assert.match(i.fix, /Did you mean `m1`/);
});

test("out must be greater than in", async () => {
  const doc = withClips([{ id: "c1", media: "m1", at: 0, in: 10, out: 5 }]);
  assertIssue(await errorsOf(doc), "tracks[0].clips[0].out", "must be greater than in");
});

test("in/out against known media duration", async () => {
  const doc = withClips([
    { id: "c1", media: "m1", at: 0, in: 60, out: 70 },
    { id: "c2", media: "m1", at: 100, in: 0, out: 60.002 },
  ]);
  const errors = await errorsOf(doc);
  assertIssue(errors, "tracks[0].clips[0].in", "in 1:00.000 is not before the media's end 1:00.000");
  assertIssue(errors, "tracks[0].clips[0].out", "out 1:10.000 is past the media's end 1:00.000");
  assertIssue(errors, "tracks[0].clips[1].out", "out 1:00.002 is past the media's end 1:00.000");
  const ok = await validateProject(withClips([{ id: "c1", media: "m1", at: 0, in: 0, out: 60.0005 }]), { plugins: KNOWN });
  assert.equal(ok.ok, true);
});

test("video clip on media without video is an error; audio clip without audio is a warning", async () => {
  const doc = withClips([{ id: "c1", media: "m1", at: 0, out: 5 }], info(60, { hasVideo: false }));
  (doc as Any)["tracks"].push({ id: "a1", kind: "audio", clips: [{ id: "c2", media: "m1", at: 0, out: 5 }] });
  const r = await validateProject(doc, { plugins: KNOWN });
  assertIssue(r.errors, "tracks[0].clips[0].media", "no video stream");
  const doc2 = withClips([], info(60, { hasAudio: false }));
  (doc2 as Any)["tracks"].push({ id: "a1", kind: "audio", clips: [{ id: "c2", media: "m1", at: 0, out: 5 }] });
  const r2 = await validateProject(doc2, { plugins: KNOWN });
  assert.equal(r2.ok, true);
  assertIssue(r2.warnings, "tracks[1].clips[0].media", "no audio stream");
});

test("overlapping clips name both clips and ranges", async () => {
  const doc = withClips([
    { id: "c1", media: "m1", at: 0, in: 0, out: 10 },
    { id: "c2", media: "m1", at: 8, in: 0, out: 10 },
  ]);
  const errors = await errorsOf(doc);
  const i = assertIssue(errors, "tracks[0].clips[1].at", "overlaps");
  assert.match(i.problem, /c2 \(8s-18s\).*c1 \(0s-10s\)/);
});

test("touching clips do not overlap; a gap on a video track warns", async () => {
  const touching = withClips([
    { id: "c1", media: "m1", at: 0, out: 10 },
    { id: "c2", media: "m1", at: 10, out: 15 },
  ]);
  const r = await validateProject(touching, { plugins: KNOWN });
  assert.equal(r.ok, true);
  assert.deepEqual(r.warnings, []);
  const gap = withClips([
    { id: "c1", media: "m1", at: 0, out: 10 },
    { id: "c2", media: "m1", at: 12, out: 15 },
  ]);
  const g = await validateProject(gap, { plugins: KNOWN });
  assert.equal(g.ok, true);
  assertIssue(g.warnings, "tracks[0].clips[1].at", "background colour");
});

test("graphics item dur must be positive", async () => {
  const doc = withClips([]);
  (doc as Any)["tracks"].push({ id: "g1", kind: "graphics", items: [{ id: "i1", plugin: "custom-visuals", at: 0, dur: 0 }] });
  assertIssue(await errorsOf(doc), "tracks[1].items[0].dur", "too small");
});

test("unknown plugin: not installed says so, with a suggestion for typos", async () => {
  const doc = specExample() as Any;
  doc["tracks"][0]["clips"][0]["effects"][0]["plugin"] = "zoom-pam";
  const i = assertIssue(await errorsOf(doc), "tracks[0].clips[0].effects[0].plugin", 'plugin "zoom-pam" is not installed');
  assert.match(i.fix, /^Did you mean `zoom-pan`\? Otherwise no plugin named zoom-pam is installed\. It may arrive in a later phase; remove the block for now\.$/);
  const doc2 = specExample() as Any;
  doc2["tracks"][0]["clips"][0]["effects"][0]["plugin"] = "something-else";
  const j = assertIssue(await errorsOf(doc2), "tracks[0].clips[0].effects[0].plugin", 'plugin "something-else" is not installed');
  assert.equal(j.fix, "No plugin named something-else is installed. It may arrive in a later phase; remove the block for now.");
});

test("unknown plugin: installed but disabled gets the enable command", async () => {
  const doc = specExample() as Any;
  doc["tracks"][0]["clips"][0]["effects"][0]["plugin"] = "later-fx";
  const r = await validateProject(doc, { plugins: KNOWN, disabledPlugins: ["later-fx"] });
  const i = assertIssue(r.errors, "tracks[0].clips[0].effects[0].plugin", 'plugin "later-fx" is installed but disabled');
  assert.equal(i.fix, "Enable it: `aive plugins enable later-fx`.");
});

test("plugin schema delegation reports full paths with the plugin as source", async () => {
  const zoom: PluginValidator = {
    name: "zoom-pan",
    schema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      required: ["plugin", "keys"],
      properties: { plugin: { const: "zoom-pan" }, keys: { type: "array", items: { type: "object", required: ["t"], properties: { t: { type: "number" } } } } },
    },
  };
  const plugins = [zoom, ...KNOWN.slice(1)];
  const good = await validateProject(specExample(), { plugins });
  assert.equal(good.ok, true);

  const doc = specExample() as Any;
  delete doc["tracks"][0]["clips"][0]["effects"][0]["keys"];
  const r = await validateProject(doc, { plugins });
  const i = assertIssue(r.errors, "tracks[0].clips[0].effects[0]", "missing required field `keys`");
  assert.equal(i.source, "zoom-pan");

  const doc2 = specExample() as Any;
  doc2["tracks"][0]["clips"][0]["effects"][0]["keys"][1]["t"] = "later";
  const r2 = await validateProject(doc2, { plugins });
  assertIssue(r2.errors, "tracks[0].clips[0].effects[0].keys[1].t", "must be of type number");
});

test("plugin schemas with draft-07 or 2019-09 $schema still compile", async () => {
  for (const $schema of ["http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft/2019-09/schema"]) {
    const zoom: PluginValidator = { name: "zoom-pan", schema: { $schema, type: "object", required: ["keys"] } };
    const plugins = [zoom, ...KNOWN.slice(1)];
    assert.equal((await validateProject(specExample(), { plugins })).ok, true, $schema);
    const doc = specExample() as Any;
    delete doc["tracks"][0]["clips"][0]["effects"][0]["keys"];
    assertIssue((await validateProject(doc, { plugins })).errors, "tracks[0].clips[0].effects[0]", "missing required field `keys`");
  }
});

test("oneOf/anyOf/not in plugin schemas collapse into one issue", async () => {
  const mk = (kw: "oneOf" | "anyOf"): PluginValidator => ({
    name: "zoom-pan",
    schema: { type: "object", [kw]: [{ required: ["keys"], properties: { keys: { type: "array" } } }, { required: ["preset"], properties: { preset: { type: "string" } } }] },
  });
  for (const kw of ["oneOf", "anyOf"] as const) {
    const doc = specExample() as Any;
    doc["tracks"][0]["clips"][0]["effects"][0] = { plugin: "zoom-pan" };
    const r = await validateProject(doc, { plugins: [mk(kw), ...KNOWN.slice(1)] });
    const mine = r.errors.filter((e) => e.source === "zoom-pan");
    assert.equal(mine.length, 1, formatIssues(mine));
    assert.equal(mine[0]!.path, "tracks[0].clips[0].effects[0]");
    assert.match(mine[0]!.problem, /does not match any allowed form of the zoom-pan block/);
    assert.ok(mine[0]!.fix.length > 0);
  }
  const both = specExample() as Any;
  both["tracks"][0]["clips"][0]["effects"][0]["preset"] = "x";
  const r = await validateProject(both, { plugins: [mk("oneOf"), ...KNOWN.slice(1)] });
  assert.match(r.errors[0]!.problem, /more than one/);
});

test("plugin schema with additionalProperties:false that omits `plugin` never asks to remove it", async () => {
  const strict: PluginValidator = {
    name: "zoom-pan",
    schema: { type: "object", additionalProperties: false, required: ["keys"], properties: { keys: { type: "array" } } },
  };
  const plugins = [strict, ...KNOWN.slice(1)];
  assert.equal((await validateProject(specExample(), { plugins })).ok, true);
  const doc = specExample() as Any;
  doc["tracks"][0]["clips"][0]["effects"][0]["bogus"] = 1;
  const r = await validateProject(doc, { plugins });
  assert.equal(r.errors.length, 1, formatIssues(r.errors));
  assert.equal(r.errors[0]!.path, "tracks[0].clips[0].effects[0].bogus");
  assert.ok(!r.errors.some((e) => e.problem.includes("`plugin`")));
});

test("a plugin schema that does not compile is reported once as a plugin error", async () => {
  const bad: PluginValidator = { name: "zoom-pan", schema: { type: "no-such-type" } };
  const r = await validateProject(specExample(), { plugins: [bad, ...KNOWN.slice(1)] });
  const i = r.errors.find((e) => e.source === "zoom-pan");
  assert.ok(i, formatIssues(r.errors));
  assert.match(i.problem, /cannot be compiled/);
});

test("plugin validate hook issues are merged; a throwing hook becomes an error", async () => {
  const hooked: PluginValidator = {
    name: "captions",
    validate: () => [{ path: "captions.style", problem: "style heading not found", fix: "Add a '## Captions' heading to style.md", severity: "warning", source: "captions" }],
  };
  const r = await validateProject(specExample(), { plugins: [KNOWN[0]!, KNOWN[1]!, hooked] });
  assert.equal(r.ok, true);
  assertIssue(r.warnings, "captions.style", "style heading");

  const boom: PluginValidator = { name: "captions", validate: () => { throw new Error("kaboom"); } };
  const r2 = await validateProject(specExample(), { plugins: [KNOWN[0]!, KNOWN[1]!, boom] });
  assert.equal(r2.ok, false);
  assert.match(r2.errors[0]!.problem, /kaboom/);
});

test("input is not mutated", async () => {
  const doc = specExample();
  const copy = structuredClone(doc);
  await validateProject(doc, { plugins: KNOWN });
  assert.deepEqual(doc, copy);
});

test("formatIssues prints path, problem and fix per block", () => {
  const text = formatIssues([
    { path: "a.b", problem: "p1", fix: "f1", severity: "error", source: "core" },
    { path: "c", problem: "p2", fix: "f2", severity: "warning", source: "captions" },
  ]);
  assert.equal(text, "error at a.b\n  problem: p1\n  fix: f1\n\nwarning at c [captions]\n  problem: p2\n  fix: f2");
  assert.equal(formatIssues([]), "");
});
