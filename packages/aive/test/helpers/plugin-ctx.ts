/** Test helper: a {@link PluginContext} with the real SDK (no plugins enabled) and a settings lookup table. */
import type { PluginContext } from "../../src/core/plugin-api.ts";
import { createSdk } from "../../src/plugins/sdk.ts";

/** Builds a context for calling plugin hooks directly; `setting(key)` reads `settings[key]`. */
export function testContext(opts: { projectDir?: string; settings?: Record<string, unknown> | (() => Record<string, unknown>); signal?: AbortSignal } = {}): PluginContext {
  const lookup = (): Record<string, unknown> => (typeof opts.settings === "function" ? opts.settings() : (opts.settings ?? {}));
  return {
    ...(opts.projectDir === undefined ? {} : { projectDir: opts.projectDir }),
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    aive: createSdk({ validators: () => [], log: () => undefined }),
    setting: (key) => lookup()[key],
  };
}
