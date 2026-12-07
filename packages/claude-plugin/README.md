# claude-plugin

The Claude plugin for aive. Contains skills and agent definitions that Claude Code loads to drive the editor.

**Phase 1 contents:**
- `skills/edit-video/SKILL.md` — end-to-end edit workflow: import, frame inspection, rough cut, refine, validate, export.
- `skills/` will grow as plugins ship their own skills (cut, zoom, captions, …). The cut plugin's skill lives in `packages/aive/plugins/cut/skills/cut/SKILL.md`.
- `agents/vision/` — placeholder for the vision subagent (Phase 2).

**Loading for local development:**

Claude Code supports `--plugin-dir` to load a local plugin directory for a session:

```sh
claude --plugin-dir packages/claude-plugin
```

A formal plugin manifest (so the plugin installs permanently) comes in Phase 5.
