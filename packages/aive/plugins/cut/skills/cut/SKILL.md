---
name: cut
description: Use when trimming, splitting, deleting ranges, reordering or rough-cutting clips in an aive project, for example turning a long source plus a transcript into a short sequence. Gives exact, logged, undoable edit commands (`aive cut ...`) as an alternative to hand-editing project.aive.json.
---

# Cutting with `aive cut`

Clip model: a clip plays source `[in, out)` of a media file at timeline time `at` and occupies `[at, at + out - in)`. Ranges are half-open. Times are seconds (`90.5`) or clock form (`1:30.5`, `1:02:03.45`); results are rounded to milliseconds.

## Direct JSON or `aive cut`?

- Single value change (one `out`, one `at`, a volume): edit `project.aive.json` directly, then run `aive validate -m "<what changed>" --why "<why>"` to record it. Without `-m`, aive writes a short automatic summary.
- Anything that shifts several clips (ripple trim, delete a section, reorder, rough cut): use `aive cut`. It does the arithmetic exactly, adds clip ids, and logs the edit as one version.
- Always pass `--why "<reason>"`. It goes into `changelog.md` next to what changed.

## Commands

Ripple (close the gap after the edit) is on by default (setting `plugins.cut.ripple`). `--no-ripple` leaves the gap, `--ripple` forces it.

```
aive cut trim c1 --in 2.5 --out 0:58.1 --why "start on the first word"   # source in/out; later clips on the track follow
aive cut split c2 1:12.4 --why "separate the two answers"               # c2 keeps the first part, the second gets a new id
aive cut remove c3 --why "off-topic"                                    # delete one clip, close the gap
aive cut delete 2:00-2:30 --why "cut the tangent"                        # delete a TIMELINE range on all tracks
aive cut delete 2:00-2:30 --track v1,a1 --no-ripple --why "mute gap"     # only some tracks, leave the gap
aive cut move c4 --before c1 --why "hook first"                         # or --after c2, or --index 0 (0 = first)
aive cut pack v1 --why "close gaps"                                      # all clips on the track back to back
aive cut rough m1 "1:02-1:30,4:10-4:45.5,12:00-12:20" --why "highlights" # build a sequence from SOURCE ranges
aive cut rough m1 "30:00-30:40" --append --why "add outro"               # after the last clip instead of replacing
```

Notes:
- `delete` takes timeline times, `rough` takes source times of the media. `trim --in/--out` are source times.
- Every command except `delete` edits ONE track. A clip on a **video track carries its own audio** — no separate audio clip is needed. Only use `--track` lists (or repeat the edit on another track) when the project genuinely has extra audio tracks such as background music or voice-overs. The default `delete` already covers all tracks; if you limit `--track`, list every track involved or they drift out of sync.
- `trim --in` keeps the clip's start `at`: the clip gets shorter from the front and the picture changes at the same timeline time. With ripple, later clips on that track follow the new length.
- With `--no-ripple`, a trim may not make a clip overlap the next one. That is an error telling you how much room there is; use ripple, or trim by at most that much.
- `--ripple` / `--no-ripple` are only accepted by `trim`, `remove` and `delete`.
- `split` copies effects and transform (and volume, mute) to both halves; the first half keeps the id, the second gets a new id. A split at the very start or end of a clip is an error.
- `move` re-packs its track: clips end up back to back from the track's earliest start, in the new order.
- `rough` replaces only the clips of its target track (default: the first video track). Other tracks, such as audio, are not touched.
- Ids: new clips get the next free `c<N>`. Read ids from `tracks[].clips[].id` in the project file.
- Each command prints `v<N>: <summary>`; the edit is version N. If the edit changed nothing it prints `No change (still vN)` and adds no version.

## From transcript to rough cut

1. Read the transcript (word timestamps) and pick the passages to keep. Take them in the order they should play; ranges may be out of source order.
2. Start each range at the first word's start minus about 0.1 s and end at the last word's end plus about 0.2 s, so no word is clipped.
3. One command: `aive cut rough <media> "<a-b,c-d,...>" --why "<what the cut is for>"`. For 3-hour sources this is the main tool: it replaces the first video track with the sequence.
4. Fine-tune with `trim`, `split`, `delete`, `move`.

## After every edit

1. `aive validate`. The cut plugin warns about flash frames (clips under `plugins.cut.minClipFrames` frames); remove or lengthen them as the message says.
2. Look at the cut points: `aive frames <t1>,<t2>` with one time just before and one just after each cut (for example `59.9,60.1`).
3. Wrong? `aive undo` (or `aive undo 2`). Undo is itself a version, nothing is lost.
