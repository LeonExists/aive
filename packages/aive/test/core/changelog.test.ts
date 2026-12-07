import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { appendChangelog, lastChangelogEntry, readChangelog } from "../../src/core/changelog.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aive-changelog-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const localStamp = (iso: string): string => {
  const d = new Date(iso);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

describe("changelog", () => {
  it("creates the file with a heading and appends entries in the documented format", async () => {
    const iso = "2026-12-07T21:10:00.000Z";
    await appendChangelog(dir, { version: 3, time: iso, what: "Trimmed c1", why: "Remove the false start" });
    await appendChangelog(dir, { version: 4, time: iso, what: "Added music" });
    const text = await readFile(join(dir, "aive", "changelog.md"), "utf8");
    assert.ok(text.startsWith("# Changelog\n"));
    assert.ok(text.includes(`## v3 · ${localStamp(iso)}\nWhat: Trimmed c1\nWhy: Remove the false start\n`));
    assert.ok(text.endsWith(`## v4 · ${localStamp(iso)}\nWhat: Added music\n`));
  });

  it("reads entries back, with and without Why", async () => {
    const iso = "2026-12-07T21:10:00.000Z";
    await appendChangelog(dir, { version: 1, time: iso, what: "New project" });
    await appendChangelog(dir, { version: 2, time: iso, what: "Line one\nline two", why: "Because" });
    const entries = await readChangelog(dir);
    assert.deepEqual(entries, [
      { version: 1, time: localStamp(iso), what: "New project" },
      { version: 2, time: localStamp(iso), what: "Line one line two", why: "Because" },
    ]);
  });

  it("returns [] and null when the file is missing", async () => {
    assert.deepEqual(await readChangelog(dir), []);
    assert.equal(await lastChangelogEntry(dir), null);
  });

  it("tolerates hand-written text, other headings and missing fields", async () => {
    await mkdir(join(dir, "aive"));
    await writeFile(
      join(dir, "aive", "changelog.md"),
      [
        "# Changelog",
        "",
        "Some intro the human wrote.",
        "",
        "## v1 · 2026-01-01 10:00",
        "What: First",
        "",
        "Random note in between.",
        "",
        "## Notes",
        "Not an entry. What: ignored",
        "",
        "## v2 - 2026-01-02 11:30",
        "- what: Second",
        "- WHY: reasons",
        "",
        "## v3",
        "Just free text without labels",
      ].join("\r\n"),
    );
    const entries = await readChangelog(dir);
    assert.deepEqual(entries, [
      { version: 1, time: "2026-01-01 10:00", what: "First" },
      { version: 2, time: "2026-01-02 11:30", what: "Second", why: "reasons" },
      { version: 3, time: "", what: "Just free text without labels" },
    ]);
  });

  it("appends after a file without trailing newline", async () => {
    await mkdir(join(dir, "aive"));
    await writeFile(join(dir, "aive", "changelog.md"), "# Changelog\nnote");
    await appendChangelog(dir, { version: 1, time: "2026-12-07T21:10:00.000Z", what: "X" });
    assert.equal((await readChangelog(dir)).length, 1);
  });

  it("lastChangelogEntry returns the final entry", async () => {
    const iso = "2026-12-07T21:10:00.000Z";
    await appendChangelog(dir, { version: 1, time: iso, what: "A" });
    await appendChangelog(dir, { version: 2, time: iso, what: "B", why: "w" });
    const last = await lastChangelogEntry(dir);
    assert.equal(last?.version, 2);
    assert.equal(last?.what, "B");
  });

  it("accepts bold labels, list markers, ### sub-headings and a UTF-8 BOM", async () => {
    await mkdir(join(dir, "aive"));
    await writeFile(
      join(dir, "aive", "changelog.md"),
      [
        "\uFEFF# Changelog",
        "",
        "## v1 · 2026-01-01 10:00",
        "**What:** Bold what",
        "**Why:** Bold why",
        "",
        "## v2 · 2026-01-02 10:00",
        "- **What**: Listed what",
        "### Details",
        "Why: after a sub-heading",
        "",
        "# Other section",
        "Why: not part of any entry",
      ].join("\n"),
    );
    assert.deepEqual(await readChangelog(dir), [
      { version: 1, time: "2026-01-01 10:00", what: "Bold what", why: "Bold why" },
      { version: 2, time: "2026-01-02 10:00", what: "Listed what", why: "after a sub-heading" },
    ]);
  });

  it("reads a BOM on the very first entry heading", async () => {
    await mkdir(join(dir, "aive"));
    await writeFile(join(dir, "aive", "changelog.md"), "\uFEFF## v1 · 2026-01-01 10:00\nWhat: X\n");
    assert.equal((await readChangelog(dir)).length, 1);
  });
});
