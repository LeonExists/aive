---
name: edit-video
description: Use when editing a video end to end with aive, from importing footage through understanding it (transcript, shot descriptions), cutting by content, tightening pauses and filler words, verifying and exporting. Load it at the start of any video editing session.
---

# Edit video with aive

Two time spaces, always named: **source time** (a media file's own clock) and **timeline time** (the edited result). `aive cut delete` takes timeline time; `aive cut rough` and `trim` take source time.

## 1. Before anything else

Read `aive/rules.md` (hard list, never break it), `aive/brief.md`, `aive/workflow.md` and `aive/memory.md` if they exist. Default workflow: rough cut first, then stop for the user's check. Then `aive validate --json`.

Enabled plugins bring skills: `aive plugins list --json`, field `skills` (folders with a `SKILL.md`). Read each one before you use its commands (`cut`, `silence-filler`, `vision-transcript`, ...).

At every decision point, give the user your recommendation and the reason, then wait.

## 2. Import

```sh
aive import <file-or-files> --json
```

Probes the file, normalises VFR, makes proxies, then runs the **index** (shots, contact sheets, Whisper transcript). On long footage this takes minutes: start it in the background, poll `aive vision status`, and do not re-run it without need (it resumes and is cached). Note the media ids (`m1`, ...). Interrupted? Run the same command again.

Import only adds the media to the pool; **the timeline stays empty** until you place footage. The output ends with `The timeline is empty. Place the footage: aive cut rough m1 0-<duration> --why "..."` (JSON field `next`): run it (or a content cut, step 4) before any `aive cut delete` or `aive vision timeline`.

## 3. Get the picture in text

```sh
aive vision show m1          # per shot (source time): what is said, what it shows
aive vision timeline         # the current edit, clip by clip (timeline time)
aive transcript m1 --range 1:05-1:35
```

Speech is available right after import. Pictures are not: shots show `(not described yet)` until the **vision subagent** has looked. Right after import, ask it once to describe every shot of each media ("describe all shots of m1, source time, store the descriptions"). From then on you work from text. Do not open PNGs yourself: delegate every "what is on screen", "what does the slide say", "look at this cut" to the vision subagent, telling it the media or range and the time space.

## 4. Cut by content

The user says "remove the part where I look at my phone" or "cut the bit about pricing":

```sh
aive vision find "phone"                 # pictures and speech, ranked; gives source and timeline ranges
aive transcript search "one second"      # an exact spoken phrase; --timeline = only what is still in the edit
```

1. Take the best candidate. If several or it is unclear, ask the vision subagent to confirm with `zoom` (exact start and end).
2. Tell the user what you found (range, what is said and shown) and **recommend** the cut. Wait for a yes.
3. Cut, with a reason:

```sh
aive cut delete 1:20-1:45 --why "user: remove the phone part"    # TIMELINE range, from find's `cut` line
```

4. Ask the vision subagent to `verify --cuts` (it looks at sheets of every cut and returns OK or PROBLEM per cut). Fix with `aive cut trim`, or `aive undo`, and verify again. Ranges shift after a ripple delete: run `find` again before the next cut.
5. Several passages from a long source, in the order they play: `aive cut rough m1 "1:02-1:30,4:10-4:45" --why "..."` (source ranges; start each about 0.1 s before the first word and end 0.2 s after the last).

## 5. Tighten talk

Pauses and filler words: follow the `silence-filler` skill. Short version: `aive silence detect --fillers`, tell the user the totals and recommend, then `aive silence cut --fillers --why "..."` with the same options, then verify. Do it after the rough cut, not before.

## 6. Rough cut, then stop

Build the first pass with `aive cut rough` or content cuts. **Stop and show the user** (per `workflow.md`): `aive vision timeline` for a text summary (clips, duration, what each part is) and `aive preview` (run in the background). If the user says "here", `aive cursor --json` gives the timeline time. Only then refine (`aive cut trim|split|move|remove|pack`, all with `--why`).

## 7. Validate, look, undo

- After every edit: `aive validate --json`. The cut plugin warns about flash frames; fix as the message says.
- Cut points: the vision subagent's `verify --cuts`; for your own quick text check `aive transcript --timeline --range <a-b>`.
- Wrong? `aive undo` (history is never lost; `aive history` lists versions).
- A hand edit of `project.aive.json` is recorded with `aive validate -m "<what>" --why "<why>"`.

## 8. Log, learn, export

- Every edit carries `--why`; it lands in `aive/changelog.md` with the version.
- After the user's feedback, write lessons to `aive/memory.md`: preferences not in brief or rules, what worked, what did not.
- A video-track clip plays its own audio; do not mirror it onto an audio track. Audio tracks are for extra sound (music, voice-over).
- Export: `aive render --json` (writes to `renders/`). Check a few final moments first: ask the vision subagent to `verify 0,30,60` or look at `aive vision timeline`.

## Not there yet

Zooms, B-roll, music (Phase 3); captions, graphics (Phase 4); installer and uninstaller (Phase 5).
