---
name: vision-transcript
description: Use when you need to know what is in the footage or in the edit: what is said, what the pictures show, where "the part where I ...", "the bit about ..." is, or whether an edit came out right. Gives text views (transcript, shot descriptions, edited timeline), search (`aive transcript search`, `aive vision find`) and the picture tools a vision subagent uses (`aive vision index|zoom|verify|describe`).
---

# Seeing and hearing the footage

Everything is an index: data (shots, transcript) + images (contact sheets) + text (`timeline.md`). **You read text. A vision subagent looks at images and returns text.** Never open sheet PNGs in the main conversation.

## Two time spaces (every output says which)

- **Source time**: the media file's own clock. `index`, `show`, `describe`, `zoom`, `transcript`, hits of `transcript search`.
- **Timeline time**: the edited result. `verify`, `vision timeline`, `transcript --timeline`, and `aive cut delete`.
- `vision find` and `transcript search` give both: a `source` range and, where that moment is in the edit, its `timeline` range(s) with the clip id. Use the timeline range for `aive cut delete`, source ranges for `aive cut rough` / `trim`.

## Which command

| You want | Command |
|---|---|
| Overview of a media (per shot: time, picture description, what is said) | `aive vision show m1` (`--range a-b`, `--shots 3-4`) |
| What the whole EDIT looks like and says now, clip by clip | `aive vision timeline` (`--range a-b`) |
| Find "the part where ..." (pictures and speech, ranked, with the cut command) | `aive vision find "phone"` |
| Find a spoken phrase, exactly | `aive transcript search "one second"` (`--timeline` = only what is still in the edit) |
| Read words with times | `aive transcript m1 --range 1:05-1:35 [--words]`; the edit: `aive transcript --timeline [--range a-b] [--words]` |
| Look closer at a source range (cut points, gestures, on-screen text) | `aive vision zoom m1 1:05-1:10 [--fps 8]` |
| Check the edit visually | `aive vision verify` (every cut: 1 s before, last frame before, first frame after, 1 s after); or `aive vision verify 14.7,30` / `10-20@2` |
| Write down what a picture shows | `aive vision describe m1 --from-file d.json` (`[{"shot":3,"text":"..."}]` or `{"t0":65,"t1":95,"text":"..."}`) |

Outputs respect `vision.tokenBudget`: `zoom` lowers its fps to fit (and says so), `verify --cuts` pages (`--page N`, it says how many pages).

## Recommended flow

1. `aive vision show <media>` (text). Shots described? Speech is already there (`Said:`). Use `aive vision find` / `transcript search` first: they often answer without any image.
2. Pictures needed (shots not described, or you must see detail): **delegate to the vision subagent**. It runs `aive vision index` / `zoom` / `verify`, reads the sheet images, writes what it sees with `aive vision describe --from-file`, and **returns text only** (time ranges in the time space you asked for, plus a short description).
3. Content request ("remove the part where I look at my phone"): `aive vision find "phone"`. It lists candidates, whether each is in the current edit, and the `aive cut delete <timeline range> --why "..."` to run (`cut` in the JSON). Check the range (`vision timeline --range` or `transcript --timeline --range`) when unsure.
4. Edit with `aive cut ... --why "<reason>"` (see the cut skill). Ranges shift after a ripple delete: run `find` again before the next cut.
5. Verify after EVERY cut: `aive vision verify --cuts` (find's ranges are shot-accurate, but check). The vision subagent looks at the sheets and returns text. Each row is one cut: [1 s before, last frame before, first frame after, 1 s after]. Tell it what to check: the **after** cell must show the next shot (not a leftover frame of what you removed), the **before** cell must show none of the removed content, no flash frame or jump in between; also a clipped word (`aive transcript --timeline --range` around the cut) or a gap in the picture. Same-media splits are listed last (they only need a glance). Fix (`aive cut trim`, `aive undo`) and verify again.
6. To describe the result to the user: `aive vision timeline`.

## Notes

- Descriptions are stored by time range, not shot number, so they survive a re-scan. Undescribed shots show `(not described yet)` and cannot be found by picture.
- Search is normalised: case and punctuation ignored, and numbers are compared canonically (`thirty percent` finds `30%`, `one second` finds `1 second`; digits 0-100 and their English words). `vision find` takes natural phrasing (`the part where I look at my phone`): words like the, at, my, where, der, ich are dropped, a place needs at least half of the remaining words in one description or one sentence, and places with more of them rank first (`matchedWords` in JSON, `1 of 2 words` in the text); whole words rank before similar words (phone in smartphone, phones for phone: marked "similar word"). Nothing found: it lists similar words (typos). A speech hit is the sentence, not a whole segment; its `matched` range is the words themselves.
- `aive vision index m1 --force` redoes shots and transcript (e.g. after changing `transcript.model` or `vision.sceneThreshold`). Transcribing 3 h takes a while: it runs at import; do not re-run it without need.
