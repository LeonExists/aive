/** Commands from later phases: they exist so `aive help` and error messages can say when they arrive. */
import { AiveError } from "../../core/errors.ts";
import type { CoreCommand } from "./shared.ts";

/** Builds a command that explains it is not available yet. */
function later(name: string, summary: string, phase: number): CoreCommand {
  return {
    name,
    summary: `${summary} (Phase ${phase})`,
    usage: `aive ${name} …   (not available until Phase ${phase})`,
    async run() {
      throw new AiveError("NOT_AVAILABLE", `\`aive ${name}\` is not available until Phase ${phase}.`, "Phase 1 covers new, import, cut, validate, frames, preview, render, history and undo; see `aive help`.", { phase });
    },
  };
}

/** Later-phase commands. A plugin that registers the same name takes precedence. */
export const PLACEHOLDERS: readonly CoreCommand[] = [
  later("vision", "Index, zoom into and verify footage visually", 2),
  later("style", "Show and manage the style guide", 3),
  later("library", "Reusable media library", 3),
  later("archive", "Shrink a finished project", 5),
  later("restore", "Restore an archived project", 5),
  later("uninstall", "Remove aive from this computer", 5),
];
