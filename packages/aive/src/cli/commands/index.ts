/** The registry of core commands. */
import { cursorCommand } from "./cursor.ts";
import { doctorCommand } from "./doctor.ts";
import { framesCommand } from "./frames.ts";
import { helpCommand } from "./help.ts";
import { historyCommand } from "./history.ts";
import { importCommand } from "./import.ts";
import { newCommand } from "./new.ts";
import { pluginsCommand } from "./plugins.ts";
import { previewCommand } from "./preview.ts";
import { renderCommand } from "./render.ts";
import { saveCommand } from "./save.ts";
import { settingsCommand } from "./settings.ts";
import type { CoreCommand } from "./shared.ts";
import { undoCommand } from "./undo.ts";
import { validateCommand } from "./validate.ts";

/** Every implemented core command. */
export const CORE_COMMANDS: readonly CoreCommand[] = [
  newCommand, importCommand, validateCommand, saveCommand, historyCommand, undoCommand, renderCommand,
  framesCommand, previewCommand, cursorCommand, settingsCommand, pluginsCommand, doctorCommand, helpCommand,
];

export { PLACEHOLDERS } from "./placeholders.ts";
