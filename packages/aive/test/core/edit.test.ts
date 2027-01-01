import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { AiveError } from "../../src/core/errors.ts";
import { timelineDuration } from "../../src/core/timeline.ts";
import { formatIssues, validateProject } from "../../src/core/validate.ts";
import type { Clip, GraphicsTrack, Project, VideoTrack } from "../../src/core/types.ts";
import { deleteRange, deleteRanges, move, nextClipId, pack, remove, roughCut, split, trim, type OpResult } from "../../src/core/edit.ts";

const info = (duration: number) => ({ duration, hasVideo: true, hasAudio: true, fingerprint: "x" });

/** v1: c1 [0,10) src 0-10, c2 [10,25) src 20-35, c3 [25,30) src 50-55 (m1, 100 s). a1: c4 [0,10). g1: one item. */
function fixture(): Project {
  return {
    aive: "1.0",
    output: { width: 1920, height: 1080, fps: 30 },
    media: { m1: { path: "media/a.mp4", info: info(100) }, m2: { path: "media/b.mp4", info: info(50) } },
    tracks: [
      {
        id: "v1",
        kind: "video",
        clips: [
          { id: "c1", media: "m1", in: 0, out: 10, at: 0 },
          { id: "c2", media: "m1", in: 20, out: 35, at: 10, effects: [{ plugin: "zoom", level: 2 }], transform: { scale: 1.2 } },
          { id: "c3", media: "m1", in: 50, out: 55, at: 25 },
        ],
      },
      { id: "a1", kind: "audio", clips: [{ id: "c4", media: "m1", in: 0, out: 10, at: 0 }] },
      { id: "g1", kind: "graphics", items: [{ plugin: "title", id: "t1", at: 12, dur: 4 }] },
    ],
  };
}

const v1 = (p: Project): VideoTrack => p.tracks[0] as VideoTrack;
const clip = (p: Project, id: string): Clip => {
  for (const t of p.tracks) if (t.kind !== "graphics") for (const c of t.clips) if (c.id === id) return c;
  throw new Error(`no clip ${id}`);
};
const at = (p: Project, id: string): number => clip(p, id).at;
const code = (c: string) => (e: unknown) => e instanceof AiveError && e.code === c && e.hint.length > 0;

describe("trim", () => {
  test("sets in/out and ripples later clips on the same track only", () => {
    const { project, summary } = trim(fixture(), "c1", { in: 2, out: 8, ripple: true });
    assert.deepEqual([clip(project, "c1").in, clip(project, "c1").out, at(project, "c1")], [2, 8, 0]);
    assert.equal(at(project, "c2"), 6); // 10 - 4
    assert.equal(at(project, "c3"), 21);
    assert.equal(at(project, "c4"), 0, "other tracks stay");
    assert.match(summary, /^Trimmed c1 to 0:02\.000–0:08\.000 \(ripple: later clips on v1 moved −4\.000 s\)$/);
  });

  test("lengthening into the next clip without ripple is an error that says how much room there is", () => {
    // c1 ends at 10 where c2 starts: no room at all.
    assert.throws(() => trim(fixture(), "c1", { out: 12, ripple: false }), (e) => code("RANGE_INVALID")(e) && /ripple/.test((e as AiveError).hint) && /0\.000 s/.test((e as AiveError).hint));
    const p = fixture();
    clip(p, "c1").out = 8; // c1 ends at 8, 2 s free before c2
    assert.equal(clip(trim(p, "c1", { out: 10, ripple: false }).project, "c1").out, 10, "exactly the free space is fine");
    assert.throws(() => trim(p, "c1", { out: 10.001, ripple: false }), (e) => code("RANGE_INVALID")(e) && /2\.000 s/.test((e as AiveError).hint));
    // Last clip of a track can grow freely.
    assert.equal(clip(trim(fixture(), "c3", { out: 80, ripple: false }).project, "c3").out, 80);
  });

  test("without ripple later clips stay", () => {
    const { project, summary } = trim(fixture(), "c1", { out: 5, ripple: false });
    assert.equal(at(project, "c2"), 10);
    assert.equal(clip(project, "c1").in, 0);
    assert.match(summary, /no ripple/);
  });

  test("lengthening ripples forwards and rounds to ms", () => {
    const { project } = trim(fixture(), "c1", { out: 12.3456, ripple: true });
    assert.equal(clip(project, "c1").out, 12.346);
    assert.equal(at(project, "c2"), 12.346);
  });

  test("a clip without out trims against the media duration", () => {
    const p = fixture();
    delete (clip(p, "c3") as { out?: number }).out; // plays 50..100
    const { project } = trim(p, "c3", { in: 90, ripple: true });
    assert.deepEqual([clip(project, "c3").in, clip(project, "c3").out], [90, 100]);
  });

  test("errors: unknown clip (with suggestion), empty trim, bad range, beyond media", () => {
    assert.throws(() => trim(fixture(), "c9", { out: 1, ripple: true }), (e) => code("CLIP_NOT_FOUND")(e) && /Did you mean/.test((e as Error).message));
    assert.throws(() => trim(fixture(), "c1", { ripple: true }), code("TRIM_EMPTY"));
    assert.throws(() => trim(fixture(), "c1", { in: 8, out: 8, ripple: true }), code("RANGE_INVALID"));
    assert.throws(() => trim(fixture(), "c1", { in: -1, ripple: true }), code("RANGE_INVALID"));
    assert.throws(() => trim(fixture(), "c1", { out: 101, ripple: true }), code("RANGE_INVALID"));
  });

  test("does not change its input", () => {
    const before = fixture();
    const copy = structuredClone(before);
    trim(before, "c1", { in: 1, out: 2, ripple: true });
    assert.deepEqual(before, copy);
  });
});

describe("split", () => {
  test("splits into two clips, second gets next id, effects and transform copied", () => {
    const { project, summary } = split(fixture(), "c2", 14.5);
    const [a, b] = [clip(project, "c2"), clip(project, "c5")];
    assert.deepEqual([a.in, a.out, a.at], [20, 24.5, 10]);
    assert.deepEqual([b.in, b.out, b.at], [24.5, 35, 14.5]);
    assert.deepEqual(b.effects, a.effects);
    assert.deepEqual(b.transform, { scale: 1.2 });
    b.effects![0]!["level"] = 9;
    assert.equal(a.effects![0]!["level"], 2, "copy is deep");
    assert.deepEqual(v1(project).clips.map((c) => c.id), ["c1", "c2", "c5", "c3"], "second clip sits right after the first");
    assert.match(summary, /^Split c2 at 0:14\.500 into c2 \(0:20\.000–0:24\.500\) and c5 \(0:24\.500–0:35\.000\)$/);
  });

  test("split at start or end or outside is an error", () => {
    assert.throws(() => split(fixture(), "c2", 10), code("SPLIT_OUTSIDE_CLIP"));
    assert.throws(() => split(fixture(), "c2", 25), code("SPLIT_OUTSIDE_CLIP"));
    assert.throws(() => split(fixture(), "c2", 3), code("SPLIT_OUTSIDE_CLIP"));
    assert.throws(() => split(fixture(), "c2", 10.0004), code("SPLIT_OUTSIDE_CLIP"), "rounds to start");
  });

  test("rounds to ms and leaves input alone", () => {
    const before = fixture();
    const copy = structuredClone(before);
    const { project } = split(before, "c1", 3.33333);
    assert.equal(clip(project, "c1").out, 3.333);
    assert.deepEqual(before, copy);
  });
});

describe("remove", () => {
  test("ripple closes the gap on that track only", () => {
    const { project, summary } = remove(fixture(), "c2", { ripple: true });
    assert.deepEqual(v1(project).clips.map((c) => c.id), ["c1", "c3"]);
    assert.equal(at(project, "c3"), 10);
    assert.equal(at(project, "c4"), 0);
    assert.match(summary, /^Removed c2 \(0:10\.000–0:25\.000 on v1; ripple: later clips on v1 moved −15\.000 s\)$/);
  });

  test("without ripple leaves a gap", () => {
    const { project } = remove(fixture(), "c2", { ripple: false });
    assert.equal(at(project, "c3"), 25);
  });

  test("unknown clip", () => {
    assert.throws(() => remove(fixture(), "x", { ripple: true }), code("CLIP_NOT_FOUND"));
  });
});

describe("deleteRange", () => {
  test("clip fully inside is removed, crossing clips are trimmed, ripple moves the rest (all A/V tracks)", () => {
    // delete [8, 27): c1 loses its tail, c2 inside, c3 loses its head, c4 (audio) loses its tail
    const { project, summary } = deleteRange(fixture(), 8, 27, { ripple: true });
    assert.deepEqual(v1(project).clips.map((c) => c.id), ["c1", "c3"]);
    assert.deepEqual([clip(project, "c1").in, clip(project, "c1").out, at(project, "c1")], [0, 8, 0]);
    assert.deepEqual([clip(project, "c3").in, clip(project, "c3").out, at(project, "c3")], [52, 55, 8]);
    assert.equal(clip(project, "c4").out, 8);
    assert.match(summary, /^Deleted 0:08\.000–0:27\.000 on v1, a1, g1 \(ripple: /);
    assert.match(summary, /2 removed/, "c2 and the title item");
    assert.match(summary, /3 trimmed/);
  });

  test("without ripple the later part keeps its place and graphics stay", () => {
    const { project } = deleteRange(fixture(), 8, 27, { ripple: false });
    assert.equal(at(project, "c3"), 27);
    assert.equal(clip(project, "c3").in, 52);
    const g = project.tracks[2] as GraphicsTrack;
    assert.deepEqual([g.items[0]!.at, g.items[0]!.dur], [12, 4], "graphics untouched without ripple");
  });

  test("a clip spanning the whole range is split; the tail gets a new id", () => {
    const { project, summary } = deleteRange(fixture(), 12, 18, { ripple: true, tracks: ["v1"] });
    const head = clip(project, "c2");
    const tail = clip(project, "c5");
    assert.deepEqual([head.in, head.out, head.at], [20, 22, 10]);
    assert.deepEqual([tail.in, tail.out, tail.at], [28, 35, 12]);
    assert.deepEqual(tail.effects, head.effects);
    assert.equal(at(project, "c3"), 19);
    assert.deepEqual(v1(project).clips.map((c) => c.id), ["c1", "c2", "c5", "c3"]);
    assert.equal(at(project, "c4"), 0, "track c4 sits on was not listed");
    assert.match(summary, /1 split/);
  });

  test("spanning clip without ripple: tail starts at b", () => {
    const { project } = deleteRange(fixture(), 12, 18, { ripple: false, tracks: ["v1"] });
    assert.equal(at(project, "c5"), 18);
    assert.equal(at(project, "c3"), 25);
  });

  test("graphics items shift and trim with ripple", () => {
    const shifted = deleteRange(fixture(), 0, 5, { ripple: true }).project.tracks[2] as GraphicsTrack;
    assert.equal(shifted.items[0]!.at, 7);
    const spanning = deleteRange(fixture(), 13, 15, { ripple: true }).project.tracks[2] as GraphicsTrack;
    assert.deepEqual([spanning.items[0]!.at, spanning.items[0]!.dur], [12, 2]);
    const tailCut = deleteRange(fixture(), 14, 20, { ripple: true }).project.tracks[2] as GraphicsTrack;
    assert.deepEqual([tailCut.items[0]!.at, tailCut.items[0]!.dur], [12, 2]);
    const headCut = deleteRange(fixture(), 10, 14, { ripple: true }).project.tracks[2] as GraphicsTrack;
    assert.deepEqual([headCut.items[0]!.at, headCut.items[0]!.dur], [10, 2]);
    const gone = deleteRange(fixture(), 11, 17, { ripple: true }).project.tracks[2] as GraphicsTrack;
    assert.equal(gone.items.length, 0);
  });

  test("errors: bad range, unknown track", () => {
    assert.throws(() => deleteRange(fixture(), 5, 5, { ripple: true }), code("RANGE_INVALID"));
    assert.throws(() => deleteRange(fixture(), -1, 5, { ripple: true }), code("RANGE_INVALID"));
    assert.throws(() => deleteRange(fixture(), 1, 5, { ripple: true, tracks: ["v2"] }), (e) => code("TRACK_NOT_FOUND")(e) && /Did you mean `v1`/.test((e as Error).message));
  });

  test("deleting a range with nothing in it says so", () => {
    const { summary, project } = deleteRange(fixture(), 90, 95, { ripple: true });
    assert.match(summary, /no clips affected/);
    assert.deepEqual(project.tracks.slice(0, 2), fixture().tracks.slice(0, 2));
  });

  test("does not change its input", () => {
    const before = fixture();
    const copy = structuredClone(before);
    deleteRange(before, 8, 27, { ripple: true });
    assert.deepEqual(before, copy);
  });
});

describe("move and pack", () => {
  test("move before packs the track in the new order", () => {
    const { project, summary } = move(fixture(), "c3", { before: "c1" });
    assert.deepEqual(v1(project).clips.map((c) => [c.id, c.at]), [["c3", 0], ["c1", 5], ["c2", 15]]);
    assert.match(summary, /^Moved c3 before c1; packed v1 \(now c3 c1 c2\)$/);
  });

  test("move after", () => {
    const { project } = move(fixture(), "c1", { after: "c2" });
    assert.deepEqual(v1(project).clips.map((c) => [c.id, c.at]), [["c2", 0], ["c1", 15], ["c3", 25]]);
  });

  test("move to index, 0 = first, last index = last", () => {
    assert.deepEqual(v1(move(fixture(), "c2", { index: 0 }).project).clips.map((c) => c.id), ["c2", "c1", "c3"]);
    assert.deepEqual(v1(move(fixture(), "c1", { index: 2 }).project).clips.map((c) => c.id), ["c2", "c3", "c1"]);
  });

  test("packing starts at the earliest clip start and closes gaps", () => {
    const p = fixture();
    clip(p, "c1").at = 2;
    clip(p, "c2").at = 20;
    const { project } = move(p, "c3", { index: 1 });
    assert.deepEqual(v1(project).clips.map((c) => [c.id, c.at]), [["c1", 2], ["c3", 12], ["c2", 17]]);
  });

  test("move errors", () => {
    assert.throws(() => move(fixture(), "c1", {}), code("MOVE_TARGET_INVALID"));
    assert.throws(() => move(fixture(), "c1", { before: "c2", after: "c3" }), code("MOVE_TARGET_INVALID"));
    assert.throws(() => move(fixture(), "c1", { before: "c1" }), code("MOVE_TARGET_INVALID"));
    assert.throws(() => move(fixture(), "c1", { before: "c4" }), code("MOVE_TARGET_INVALID"), "other track");
    assert.throws(() => move(fixture(), "c1", { before: "zz" }), code("CLIP_NOT_FOUND"));
    assert.throws(() => move(fixture(), "c1", { index: 3 }), code("RANGE_INVALID"));
    assert.throws(() => move(fixture(), "c1", { index: -1 }), code("RANGE_INVALID"));
  });

  test("pack closes gaps and keeps order", () => {
    const p = fixture();
    clip(p, "c2").at = 14;
    clip(p, "c3").at = 40;
    const { project, summary } = pack(p, "v1");
    assert.deepEqual(v1(project).clips.map((c) => [c.id, c.at]), [["c1", 0], ["c2", 10], ["c3", 25]]);
    assert.match(summary, /^Packed v1: closed 2 gaps \(15\.000 s in total\)$/);
  });

  test("pack on a packed track is a no-op; pack errors", () => {
    const { project, summary } = pack(fixture(), "v1");
    assert.deepEqual(project, fixture());
    assert.match(summary, /already back to back/);
    assert.throws(() => pack(fixture(), "v9"), code("TRACK_NOT_FOUND"));
    assert.throws(() => pack(fixture(), "g1"), code("TRACK_KIND_INVALID"));
  });
});

describe("roughCut", () => {
  test("replaces the track's clips, back to back from 0, ids from the free range", () => {
    const { project, summary } = roughCut(fixture(), { media: "m2", ranges: [[10, 20], [5.5555, 7]] });
    assert.deepEqual(v1(project).clips, [
      { id: "c5", media: "m2", in: 10, out: 20, at: 0 },
      { id: "c6", media: "m2", in: 5.556, out: 7, at: 10 },
    ]);
    assert.equal(project.tracks[1]!.kind === "audio" && project.tracks[1]!.clips.length, 1, "other tracks untouched");
    assert.match(summary, /^Rough cut on v1: 2 clips from m2 \(0:10\.000–0:20\.000, 0:05\.556–0:07\.000\), replacing the track's clips; adds 0:11\.444$/);
  });

  test("append goes after the last clip", () => {
    const { project, summary } = roughCut(fixture(), { media: "m2", ranges: [[0, 4]], append: true });
    assert.deepEqual(v1(project).clips.map((c) => [c.id, c.at]), [["c1", 0], ["c2", 10], ["c3", 25], ["c5", 30]]);
    assert.match(summary, /appended at 0:30\.000/);
  });

  test("track option and long range lists", () => {
    const ranges: [number, number][] = [[0, 1], [2, 3], [4, 5], [6, 7], [8, 9]];
    const { project, summary } = roughCut(fixture(), { media: "m1", ranges, track: "a1" });
    assert.equal((project.tracks[1] as { clips: Clip[] }).clips.length, 5);
    assert.match(summary, /^Rough cut on a1: 5 clips from m1 \(.*\+2 more\)/);
  });

  test("errors", () => {
    assert.throws(() => roughCut(fixture(), { media: "m3", ranges: [[0, 1]] }), (e) => code("MEDIA_NOT_FOUND")(e) && /Did you mean/.test((e as Error).message));
    assert.throws(() => roughCut(fixture(), { media: "m2", ranges: [] }), code("RANGE_INVALID"));
    assert.throws(() => roughCut(fixture(), { media: "m2", ranges: [[10, 5]] }), code("RANGE_INVALID"));
    assert.throws(() => roughCut(fixture(), { media: "m2", ranges: [[40, 60]] }), code("RANGE_INVALID"), "beyond media length");
    assert.throws(() => roughCut(fixture(), { media: "m2", ranges: [[0, 1]], track: "g1" }), code("TRACK_KIND_INVALID"));
    assert.throws(() => roughCut(fixture(), { media: "m2", ranges: [[0, 1]], track: "zz" }), code("TRACK_NOT_FOUND"));
    const noVideo = fixture();
    noVideo.tracks.shift();
    assert.throws(() => roughCut(noVideo, { media: "m2", ranges: [[0, 1]] }), code("TRACK_NOT_FOUND"));
  });

  test("does not change its input", () => {
    const before = fixture();
    const copy = structuredClone(before);
    roughCut(before, { media: "m2", ranges: [[0, 1]] });
    assert.deepEqual(before, copy);
  });
});

describe("nextClipId", () => {
  test("is one more than the highest c<N>, ignoring other ids", () => {
    assert.equal(nextClipId(fixture()), "c5");
    const p = fixture();
    clip(p, "c1").id = "intro";
    clip(p, "c2").id = "c17";
    assert.equal(nextClipId(p), "c18");
    assert.equal(nextClipId({ ...fixture(), tracks: [] }), "c1");
    const q = fixture();
    (q.tracks[2] as GraphicsTrack).items[0]!.id = "c40";
    q.tracks[1]!.id = "c50";
    assert.equal(nextClipId(q), "c51", "graphics item ids and track ids count");
  });
});

/** Fails with the validator's report unless the project has no errors. Plugins used by the fixture are declared. */
async function assertValid(project: Project, what: string): Promise<void> {
  const res = await validateProject(project, { plugins: [{ name: "cut" }, { name: "zoom" }, { name: "title" }] });
  assert.equal(res.ok, true, `${what} produced an invalid project:\n${formatIssues(res.errors)}`);
}

describe("results are valid projects", () => {
  test("every op on the fixture", async () => {
    const results: [string, OpResult][] = [
      ["trim", trim(fixture(), "c1", { in: 1, out: 8, ripple: true })],
      ["trim no ripple", trim(fixture(), "c1", { out: 5, ripple: false })],
      ["split", split(fixture(), "c2", 14.5)],
      ["remove", remove(fixture(), "c2", { ripple: true })],
      ["deleteRange", deleteRange(fixture(), 8, 27, { ripple: true })],
      ["deleteRange spanning", deleteRange(fixture(), 12, 18, { ripple: false, tracks: ["v1"] })],
      ["move", move(fixture(), "c3", { before: "c1" })],
      ["pack", pack(fixture(), "v1")],
      ["roughCut", roughCut(fixture(), { media: "m2", ranges: [[0, 5], [10, 12.5]] })],
    ];
    for (const [name, r] of results) await assertValid(r.project, name);
  });

  /** mulberry32: small deterministic PRNG. */
  const prng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  test("seeded random op sequences stay valid", async () => {
    const rnd = prng(20240607);
    const int = (n: number): number => Math.floor(rnd() * n);
    const ms = (max: number): number => int(Math.round(max * 1000) + 1) / 1000;
    const pick = <T>(xs: T[]): T => xs[int(xs.length)]!;
    let state = fixture();
    const done: Record<string, number> = {};
    for (let step = 0; step < 600; step++) {
      const clipIds = state.tracks.flatMap((t) => (t.kind === "graphics" ? [] : t.clips.map((c) => c.id)));
      if (clipIds.length < 2) state = fixture();
      const ids = state.tracks.flatMap((t) => (t.kind === "graphics" ? [] : t.clips.map((c) => c.id)));
      const total = Math.max(timelineDuration(state), 1);
      const ripple = rnd() < 0.5;
      const kind = pick(["trim", "split", "remove", "delete", "move", "pack", "rough"]);
      const run = (): OpResult => {
        switch (kind) {
          case "trim": return trim(state, pick(ids), { ...(rnd() < 0.7 ? { in: ms(60) } : {}), ...(rnd() < 0.7 ? { out: ms(100) } : {}), ripple });
          case "split": return split(state, pick(ids), ms(total));
          case "remove": return remove(state, pick(ids), { ripple });
          case "delete": {
            const a = ms(total);
            const b = a + 0.001 + ms(total / 2);
            return deleteRange(state, a, b, { ripple, ...(rnd() < 0.4 ? { tracks: pick([["v1"], ["a1"], ["v1", "a1"], ["g1"]]) } : {}) });
          }
          case "move": {
            const r = rnd();
            const target = pick(ids);
            return move(state, pick(ids), r < 0.33 ? { before: target } : r < 0.66 ? { after: target } : { index: int(4) });
          }
          case "pack": return pack(state, pick(["v1", "a1"]));
          default: {
            const ranges: [number, number][] = Array.from({ length: 1 + int(4) }, () => {
              const a = ms(40);
              return [a, a + 0.001 + ms(9)];
            });
            return roughCut(state, { media: pick(["m1", "m2"]), ranges, append: rnd() < 0.5, ...(rnd() < 0.3 ? { track: "a1" } : {}) });
          }
        }
      };
      let result: OpResult;
      try {
        result = run();
      } catch (err) {
        if (err instanceof AiveError) continue; // a refused edit is fine; a crash is not
        throw err;
      }
      done[kind] = (done[kind] ?? 0) + 1;
      await assertValid(result.project, `step ${step} (${kind}: ${result.summary})`);
      state = result.project;
    }
    for (const kind of ["trim", "split", "remove", "delete", "move", "pack", "rough"]) {
      assert.ok((done[kind] ?? 0) >= 10, `fuzz exercised ${kind} only ${done[kind] ?? 0} times`);
    }
  });
});

describe("larger scenarios", () => {
  test("deleteRange on tracks with different clip boundaries edits each track on its own", () => {
    const p = fixture();
    p.tracks[1] = {
      id: "a1",
      kind: "audio",
      clips: [
        { id: "c4", media: "m1", in: 0, out: 7, at: 0 }, // [0,7)
        { id: "c5", media: "m1", in: 30, out: 50, at: 9 }, // [9,29)
      ],
    };
    // delete [6, 12): v1: c1 [0,10) loses tail, c2 [10,25) loses head. a1: c4 loses tail (6..7), c5 loses head (9..12)
    const { project } = deleteRange(p, 6, 12, { ripple: true, tracks: ["v1", "a1"] });
    assert.deepEqual([clip(project, "c1").out, clip(project, "c2").in, at(project, "c2")], [6, 22, 6]);
    assert.deepEqual([clip(project, "c4").out, clip(project, "c5").in, at(project, "c5")], [6, 33, 6]);
    assert.equal(at(project, "c3"), 19);
    // Picture and sound stay in sync even though the boundaries differ: both tracks lose exactly 6 s after b.
    assert.equal(timelineDuration(project), 24);
  });

  test("a 200-range rough cut from a 3-hour source has no drift and stays valid", async () => {
    const p = fixture();
    p.media["m1"]!.info!.duration = 3 * 3600;
    const ranges: [number, number][] = [];
    const lengthsMs: number[] = [];
    for (let i = 0; i < 200; i++) {
      const startMs = 1000 + i * 53_000 + ((i * 137) % 1000);
      const lenMs = 1000 + ((i * 7919) % 9000) + (i % 3) * 333; // awkward millisecond values
      ranges.push([startMs / 1000, (startMs + lenMs) / 1000]);
      lengthsMs.push(lenMs);
    }
    const { project, summary } = roughCut(p, { media: "m1", ranges });
    const cs = v1(project).clips;
    assert.equal(cs.length, 200);
    let acc = 0;
    cs.forEach((c, i) => {
      assert.equal(c.at, acc / 1000, `clip ${i} starts exactly after the previous ones`);
      assert.equal(c.in, ranges[i]![0]);
      assert.equal(c.out, ranges[i]![1]);
      acc += lengthsMs[i]!;
    });
    assert.equal(timelineDuration(project), acc / 1000);
    assert.match(summary, /200 clips/);
    await assertValid(project, "200-range rough cut");
  });
});

describe("deleteRanges", () => {
  test("several ranges in the ORIGINAL timeline equal deleting them last to first, with one summary", async () => {
    const once = deleteRanges(fixture(), [[20, 27], [2, 4]], { ripple: true });
    const byHand = deleteRange(deleteRange(fixture(), 20, 27, { ripple: true }).project, 2, 4, { ripple: true }).project;
    assert.deepEqual(once.project, byHand);
    assert.match(once.summary, /^Deleted 2 ranges \(9\.000 s: 0:02\.000–0:04\.000, 0:20\.000–0:27\.000\) on v1, a1, g1 \(ripple: /);
    assert.equal(timelineDuration(once.project), 21);
    await assertValid(once.project, "deleteRanges");
  });

  test("overlapping and touching ranges are merged; a single merged range is the same as deleteRange", () => {
    const merged = deleteRanges(fixture(), [[12, 16], [10, 14], [16, 18]], { ripple: true });
    const single = deleteRange(fixture(), 10, 18, { ripple: true });
    assert.deepEqual(merged, single);
  });

  test("ranges that split the same clip keep ids unique; tracks option limits the edit; no ripple keeps positions", () => {
    const { project } = deleteRanges(fixture(), [[12, 13], [15, 16]], { ripple: true, tracks: ["v1"] });
    const ids = v1(project).clips.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.length, 5, "c2 became three pieces");
    assert.equal(at(project, "c4"), 0);
    assert.equal(timelineDuration(project), 28);
    const flat = deleteRanges(fixture(), [[12, 13], [15, 16]], { ripple: false, tracks: ["v1"] });
    assert.equal(at(flat.project, "c3"), 25);
    assert.match(flat.summary, /no ripple/);
  });

  test("bad input: no ranges, a reversed or negative range", () => {
    assert.throws(() => deleteRanges(fixture(), [], { ripple: true }), code("RANGE_INVALID"));
    assert.throws(() => deleteRanges(fixture(), [[1, 2], [5, 4]], { ripple: true }), code("RANGE_INVALID"));
    assert.throws(() => deleteRanges(fixture(), [[-1, 2]], { ripple: true }), code("RANGE_INVALID"));
  });
});
