---
name: edit-video
description: Use when editing a video end to end with aive — from importing footage through rough cut, frame inspection, refining, validation and export. This is the main Phase 1 workflow. Load it at the start of any video editing session.
---

# Edit video with aive (Phase 1)

## Before anything else

Read `aive/brief.md`, `aive/rules.md`, `aive/workflow.md`, `aive/memory.md` if they exist. `rules.md` is a hard list; never break it. Then run `aive validate --json`.

---

## Import

```sh
aive import <file-or-files> --json
```

Probes the file, normalises VFR, generates proxies. Note the media id (`m1`, `m2`, …). Media paths are stored relative; no need to copy large files unless you pass `--copy`.

---

## Look at the footage

**Phase 2 brings a vision index and transcript. Until then, sample sparsely and ask the user.**

```sh
# One frame every ~100 s across a 3-hour source (≤109 frames, under the 300-frame cap)
aive frames "0-10800@0.01" --width 640 --json
# Narrower look at a moment: aive frames "600-660@1" --width 640
```

Open the PNGs and describe what you see. Ask the user: what are the key sections, what must be kept, what can go? Give a recommendation at every decision point.

---

## Rough cut

```sh
aive cut rough m1 "0:10:00-0:12:00,1:30:00-1:31:30,0:45:00-0:46:00" \
  --why "first pass: strongest segments per user description"
```

**Stop here and show the user.** Report clip count, total duration, what each segment is. Offer `aive preview`. If the user says "here" or clicks the timeline, run `aive cursor --json` for the exact timestamp.

---

## Validate after every edit

```sh
aive validate --json
```

The cut plugin warns about flash frames. Remove or lengthen them as the message says.

---

## Inspect cut points

Just before and after each cut (e.g. a cut at 2:00):

```sh
aive frames "1:59.9,2:00.1" --width 640 --json
```

Wrong frame? Use `aive cut trim` to adjust. Need two cuts? `aive cut split` first.

---

## Refine

```sh
aive cut trim c1 --out 0:11:45 --why "cut the trailing pause"
aive cut remove c3 --why "off-topic tangent"
aive cut delete 2:00-2:30 --why "dead air"
aive cut move c4 --before c1 --why "move the hook to the top"
aive cut split c2 1:12.4 --why "separate the two answers"
```

After each change: `aive validate --json`, check cut-point frames, and `aive undo` if wrong (history is never lost).

---

## Check your work and export

```sh
aive frames "0,0:30,1:00,2:00" --width 640 --json   # same code path as the renderer
aive render --json                                    # writes to renders/
```

After the user gives feedback, write lessons to `aive/memory.md` (preferences not in brief or rules, what worked, what did not).

---

## Rules for every edit

- Every `aive cut` command takes `--why` — not optional; it lands in `changelog.md` with the version number.
- Use `--json` when parsing output programmatically.
- Multi-clip changes: use `aive cut` (arithmetic is exact, version is logged). Single-value changes (one clip's out point): edit JSON directly, then `aive validate`.
- Clip ids come from `tracks[].clips[].id` in the project file — read them before passing to cut commands.
- `aive cut rough/trim/remove/split` acts on one track. For picture + sound together, repeat on the audio track, or use `aive cut delete <a-b>` which covers all tracks by default.

---

## Not available in Phase 1

- Vision index / transcript (Phase 2) — sample frames manually and ask the user about content.
- Zooms, B-roll, music, ducking (Phase 3).
- Captions, animated graphics (Phase 4).
- Installer / uninstaller skill (Phase 5).
