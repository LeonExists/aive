# claude-plugin

The Claude Code plugin for aive (`aive` 0.1.0): the skills and the subagent Claude Code loads to drive the editor.

## Contents

```
.claude-plugin/plugin.json      manifest (name, version, description)
agents/vision.md                the vision subagent
skills/edit-video/SKILL.md      end-to-end edit workflow (Phase 2: transcript, shots, cut by content, verify)
```

Layout follows Claude Code's plugin format: `agents/*.md` (one file per agent; the former `agents/vision/` folder was removed for that reason) and `skills/<name>/SKILL.md`.

## The vision subagent

`agents/vision.md` is the only part of the system that looks at images. Main Claude delegates "what is on screen between 1:20 and 1:45?", "describe all shots of m1" and "verify the last change" to it. It runs `aive vision status|show|index|zoom|verify|describe` and `aive frames`, reads the contact sheets, **stores what it saw** (`aive vision describe`, so `aive vision show|find|timeline` work as text afterwards) and returns text only. It never edits the project; its tools are Bash, Read and Glob. Frame rates, sheet size and the per-pass token budget come from the `vision.*` settings.

## Plugin skills

In Phase 2 the skills of aive's own plugins (`cut`, `silence-filler`, `vision-transcript`) stay in `packages/aive/plugins/<name>/skills/`. The `edit-video` skill tells Claude to discover them with `aive plugins list --json` (field `skills`). Phase 5 copies them into this plugin.

## Load it for development (nothing is installed)

```sh
claude --plugin-dir packages/claude-plugin
```

`--plugin-dir` loads the plugin for that session only. Check the manifest, skills and agents without installing:

```sh
claude plugin validate packages/claude-plugin
```

`npm test` also runs `packages/aive/test/claude-plugin/skills.test.ts`, which checks the frontmatter of every skill and agent and that each `aive …` command and flag in them exists in the CLI.
