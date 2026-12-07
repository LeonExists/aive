/** `aive preview`: the browser preview server; runs until Ctrl+C. */
import { AiveError } from "../../core/errors.ts";
import { numberOption, flag, parseCommandArgs } from "../args.ts";
import { requireProject, type CoreCommand } from "./shared.ts";

const USAGE = "aive preview [--port <n>] [--no-open]";

/** The `preview` command. */
export const previewCommand: CoreCommand = {
  name: "preview",
  summary: "Open the project in the browser (runs until Ctrl+C)",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, { port: { type: "string" }, "no-open": { type: "boolean" } }, USAGE);
    const dir = requireProject(ctx);
    const settings = ctx.settings();
    if (settings.get("preview.enabled") !== true) {
      throw new AiveError("PREVIEW_DISABLED", "The preview is switched off by the setting preview.enabled.", "Switch it on with `aive settings set preview.enabled true`.");
    }
    const port = numberOption(parsed, "port", USAGE, { integer: true, min: 0 }) ?? (settings.get("preview.port") as number);
    const { startPreview } = await import("../../preview/server.ts");
    const handle = await startPreview(dir, { port, open: !flag(parsed, "no-open"), plugins: ctx.host.validators(), log: ctx.log });

    const stopped = new Promise<void>((resolve) => {
      const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
      const stop = (): void => {
        for (const s of signals) process.off(s, stop);
        resolve();
      };
      for (const s of signals) process.on(s, stop);
    });
    ctx.emit({ data: { url: handle.url }, text: `Preview running at ${handle.url}\nClick the timeline to set the cursor (\`aive cursor\` shows it). Press Ctrl+C to stop.` });
    await stopped;
    await handle.close();
    return null;
  },
};
