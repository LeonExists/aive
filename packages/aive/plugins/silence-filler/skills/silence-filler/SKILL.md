---
name: silence-filler
description: Use when tightening talking-head or interview footage in an aive project by removing pauses and filler words (um, uh, äh), usually after the rough cut. `aive silence detect` lists what would be cut and which tracks change; after the user agrees, `aive silence cut --why` removes it as one undoable version.
---

# Tightening talk with `aive silence`

Removes dead air and filler words from the timeline with ripple edits, as one version in the changelog (`aive undo` takes it back).

## Workflow

1. Do the rough cut first (`aive cut rough …`); this skill polishes what is already on the timeline.
2. Read `rules.md` for anything that must stay: a quote, a legal disclaimer, a deliberate dramatic pause. Write down those passages as TIMELINE ranges; you will pass them as `--keep` (step 4).
3. Detect first and show the user the result. Never cut before the user has seen the totals.

   ```
   aive silence detect                      # pauses only
   aive silence detect --fillers            # pauses and filler words (needs a transcript)
   ```

   Each line is one cut on the timeline: `1:02.300–1:04.100  1.8 s  silence  …"and that's it" ▸ "so next"…`. Below the list come the totals (pauses and filler words with seconds, the timeline before and after), a `Tracks:` line and any `Skipped` or `Note` lines. Tell the user in plain words: "12 pauses (14.2 s) and 5 filler words (1.6 s); the video gets from 3:00 to 2:44. It also shortens the B-roll track v2 (3 clips) and shifts the titles; the music on a1 is left alone. Shall I cut?" Then wait for the answer.
4. Protect passages and choose the scope, with the SAME options in `detect` and `cut`, so what you showed is what is cut:

   ```
   aive silence detect --keep 1:10-1:25,4:02-4:10    # timeline ranges that are never cut
   aive silence detect --pad 0.25                    # keep more of each pause (default 0.15)
   aive silence detect --tracks v1,a1                # only these tracks are cut and rippled
   ```

   `--keep` shortens or splits a pause around the range; a filler word touching it stays. For an exact manual cut of something else use `aive cut delete <a-b> --why "…"`.
5. Look at a few cut points: `aive frames 61.9,64.5 --grid` (timeline times just before the start and just after the end of a listed cut) shows what is on screen each side; the picture should not jump in the middle of a gesture.
6. After the user agrees, cut with a reason and the same options:

   ```
   aive silence cut --fillers --pad 0.25 --keep 1:10-1:25 --why "tighten the interview"
   aive silence cut --dry-run               # same output as detect, changes nothing
   ```
7. Check the result (`aive frames` just around some joins, `aive preview`), and `aive undo` if it feels rushed or cut too much.

## Which tracks change

- Pauses are searched in the media on the video tracks (audio-only projects: on the audio tracks), not in a music bed.
- By default every video track is cut and rippled together (picture, sound and B-roll stay in sync), plus audio tracks that hold the cut media, and graphics items shift or are trimmed. Other audio tracks (music) are NOT touched; the `Tracks:` line says which ones. `--tracks` overrides this, `--no-ripple` leaves gaps instead of closing them.
- Muted clips (or volume 0) are skipped and reported (`Skipped 3 pauses in muted clips c1, c2`): there is no sound there to tighten. Unmute them or pick another clip if that is not what you want.

## Tuning

| Flag | Default | Meaning |
|---|---|---|
| `--min <s>` | 0.7 | pauses shorter than this stay (changing it never re-analyses the audio) |
| `--noise <dB>` | -35 | quieter than this counts as silence. Lower (-45) for noisy rooms where pauses are not detected; raise (-30) if breaths or room tone count as speech |
| `--pad <s>` | 0.15 | how much of each pause stays on both sides, so speech does not feel rushed. A pad of half of `--min` or more cuts nothing from pauses near `--min`; `detect` says so |
| `--only silence\|fillers` | both with `--fillers` | restrict the kind |

Defaults are plugin settings (`aive settings list`, keys `plugins.silence-filler.*`).

## Filler words

`--fillers` reads the transcript (`aive transcript` or `aive vision index`; without one, `detect` says so and lists pauses only). It removes only what the transcript contains: Whisper often leaves "um" and "uh" out of its text, so some fillers in the audio will not be found; say so to the user instead of promising all of them are gone.

The word list depends on the transcript language: English `um, uh, uhm, erm, hmm, ah`; German `äh, ähm, öhm, hm`. Other languages have no list: set `plugins.silence-filler.fillers` to the words to remove (it replaces the built-in list). "er" and "mm" are never removed by default (real words). A cut never reaches into the neighbouring words.

## Gotchas

- Very short cuts (under two frames) are never made.
- The version message names the tracks that changed, e.g. `Removed 7 pauses (12.4 s) and 3 filler words (1.1 s) on v1, v2`.
