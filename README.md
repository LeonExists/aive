[![CI](https://github.com/LeonExists/aive/actions/workflows/ci.yml/badge.svg)](https://github.com/LeonExists/aive/actions/workflows/ci.yml)

# aive

aive is an AI-first video editor that Claude drives. Claude sees the footage as frames, edits one JSON project file, and a CLI validates and renders that file into an MP4. A local browser preview shows the result live and lets you click the timeline to tell Claude exactly which moment you mean.

This is not a dragging-clips editor. The edit lives in `project.aive.json`; Claude writes it, you watch.

---

## Status: Phase 1

**What works now:** import footage, make a rough cut, trim and reorder clips, see frames of the result, undo, preview in a browser.

**What comes in later phases:**
- Phase 2: vision index and local Whisper transcript — until then Claude samples frames sparsely and you describe the content.
- Phase 3: zooms, B-roll images, music, style guide.
- Phase 4: captions, animated graphics, 9:16 export.
- Phase 5: full installer/uninstaller, all skills, polish.

---

## Quickstart (macOS / Linux, developers)

```sh
git clone https://github.com/LeonExists/aive
cd aive
scripts/dev-setup.sh           # downloads Node 26 + ffmpeg into .dev/ — nothing global
source scripts/env.sh          # puts project-local tools on PATH for this shell

node scripts/make-fixtures.mjs # generates .dev/fixtures/long-3h.mp4 and short-20s.mp4

aive new demo --dir .dev/tmp && cd .dev/tmp/demo

# import can take a few minutes (proxy generation) — run in the background
aive import /path/to/aive/.dev/fixtures/long-3h.mp4 &

# while it runs, or after: sample source frames before cutting
aive frames --media m1 0:10:00,1:30:00 --width 640

aive cut rough m1 0:10:00-0:12:00,1:30:00-1:31:30,0:45:00-0:46:00 \
  --why "pick the three strongest segments"
aive frames 0,2:00,2:01 --width 640
aive render
aive preview
```

> Every shell session that uses aive needs `source scripts/env.sh`.

---

## Project file format

One JSON file, `project.aive.json`. Claude writes it; `aive validate` checks it.

```jsonc
{
  "aive": "1.0",
  "output": { "width": 1920, "height": 1080, "fps": 30 },
  "media": {
    // path is absolute when the file is outside the project folder; relative when inside
    "m1": { "path": "/recordings/interview.mp4" }
  },
  "tracks": [
    {
      "id": "v1",
      "kind": "video",
      "clips": [
        { "id": "c1", "media": "m1", "in": 600.0, "out": 720.0, "at": 0.0 }
      ]
    }
  ]
}
```

Times are seconds (float, millisecond precision). `in`/`out` are source times; `at` is where the clip starts on the timeline. The validator reports problems as path + problem + fix so Claude can act on them.

---

## Commands (Phase 1)

All commands accept `--json` for machine-readable output.

| Command | What it does |
|---|---|
| `aive new <name>` | Create a new project folder |
| `aive import <files…>` | Add footage; probes metadata, normalises VFR, generates proxies |
| `aive validate` | Check the project file; saves a version if you edited it by hand |
| `aive save` | Save the current state as a new version |
| `aive history` | List saved versions, newest first |
| `aive undo [n]` | Undo the last n edits (default 1) |
| `aive frames <times>` | Render PNG frames at given timestamps for Claude to inspect |
| `aive preview` | Open a browser preview with hot reload and timeline click |
| `aive cursor` | Print the timestamp the user last clicked in the preview |
| `aive render` | Export to MP4 |
| `aive settings list\|get\|set` | Show and change settings |
| `aive plugins list\|enable\|disable` | Manage plugins |
| `aive doctor` | Check ffmpeg, encoders, plugins and the project |
| `aive cut rough <media> <ranges>` | Build a sequence from source time ranges |
| `aive cut trim <clip>` | Trim a clip's in or out point |
| `aive cut split <clip> <t>` | Split a clip at a source time |
| `aive cut remove <clip>` | Delete a clip and close the gap |
| `aive cut delete <a-b>` | Delete a timeline range on all (or named) tracks |
| `aive cut move <clip>` | Reorder a clip |
| `aive cut pack <track>` | Close all gaps on a track |

---

## How Claude uses it

The Claude plugin lives in `packages/claude-plugin/`. Skills are Markdown files Claude Code loads.

- `packages/claude-plugin/skills/edit-video/SKILL.md` — end-to-end edit workflow for Phase 1.
- `packages/aive/plugins/cut/skills/cut/SKILL.md` — cut-specific commands.

Each edit command takes `--why "<reason>"`, which lands in `aive/changelog.md` alongside the version number. Claude reads `aive/brief.md`, `rules.md`, `workflow.md` and `memory.md` before touching the project; it never breaks `rules.md`.

---

## Keeping your machine clean

Everything aive installs goes into `.dev/` (git-ignored) or into a project folder you created. Nothing is written globally.

- `scripts/dev-clean.sh` removes `.dev/` entirely.
- See `DEV-FOOTPRINT.md` for a full list of what goes where.

---

## Development

```sh
npm test            # unit tests (node:test, skips slow fixtures)
npm run typecheck   # tsc --noEmit (strict, no any)
npm run test:e2e    # slow tests (fixture generation, full render)
```

CI runs on Windows, macOS and Linux via GitHub Actions. Windows is tested first.

See `PLAN.md` for the task breakdown and `PROGRESS.md` for current status.

---

## License

Not chosen yet. See `SPEC.md §13` (open question: MIT/Apache vs copyleft, depends on the ffmpeg build used).
