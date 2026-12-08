---
name: edit-video
description: Use when editing a video end to end with aive — from importing footage through rough cut, frame inspection, refining, validation and export. This is the main Phase 1 workflow. Load it at the start of any video editing session.
---

# Edit video with aive (Phase 1)

## Before anything else

Read `aive/brief.md`, `aive/rules.md`, `aive/workflow.md`, `aive/memory.md` if they exist. `rules.md` is a hard list; never break it. Then run `aive validate --json`.

Read the SKILL.md of every enabled plugin listed by `aive plugins list --json` (field `skills`). That is how plugin skills reach Claude in Phase 1.

---

## Import

```sh
aive import <file-or-files> --json &
# import can take minutes (proxy generation) — run in the background and poll
```

Probes the file, normalises VFR, generates proxies. Note the media id (`m1`, `m2`, …). Media paths inside the project folder are stored relative; outside it they are absolute. No need to copy large files unless you pass `--copy`. If `aive import` is interrupted, re-run the same command — it resumes where it left off.

Poll for completion:

```sh
# Poll every few seconds until the background job exits
aive import <file> --json   # re-running a finished import is fast
```

---

## Look at the footage

**Phase 2 brings a vision index and transcript. Until then, sample sparsely and ask the user.**

```sh
# Keep ≤ 300 frames. For a 3-hour (10800 s) source: rate = 300/10800 ≈ 0.0278, round down to 0.02
aive frames --media m1 "0-10800@0.02" --width 640
# Narrower look: aive frames --media m1 "600-660@1" --width 640
# A few spot frames: aive frames --media m1 0:10:00,1:30:00 --width 640
```

Formula: pick `rate = min(300 / duration, 1)`, then round down to two significant figures.

Open the PNGs and describe what you see. Ask the user: what are the key sections, what must be kept, what can go? Give a recommendation at every decision point.

---

## Rough cut

```sh
aive cut rough m1 "0:10:00-0:12:00,1:30:00-1:31:30,0:45:00-0:46:00" \
  --why "first pass: strongest segments per user description"
```

**Stop here and show the user.** Report clip count, total duration, what each segment is. Offer `aive preview`. Run `aive preview` in the background too; it opens a browser with hot reload.

```sh
aive preview &
```

If the user says "here" or clicks the timeline, run `aive cursor --json` for the exact timestamp.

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

For hand edits to `project.aive.json`, record every change with:

```sh
aive validate -m "<what changed>" --why "<why>"
# If the change is obvious, omit -m and aive writes an automatic summary:
aive validate --why "<why>"
```

---

## Audio

A clip on a **video track plays its own audio** — no separate audio track is needed for the footage itself. Never mirror video edits onto an audio track; that doubles the sound.

Audio tracks (`a1`, `a2`, …) are only for **extra audio** such as background music or voice-overs, which arrive in Phase 3.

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
- After any direct JSON edit run `aive validate -m "<what>" --why "<why>"` to record the change.
- Use `--json` when parsing output programmatically.
- Multi-clip changes: use `aive cut` (arithmetic is exact, version is logged). Single-value changes (one clip's out point): edit JSON directly, then `aive validate -m/--why`.
- Clip ids come from `tracks[].clips[].id` in the project file — read them before passing to cut commands.

---

## Not available in Phase 1

- Vision index / transcript (Phase 2) — sample source frames with `aive frames --media` and ask the user about content.
- Zooms, B-roll, music, ducking (Phase 3).
- Captions, animated graphics (Phase 4).
- Installer / uninstaller skill (Phase 5).
