/**
 * The core / plugin-API version that plugins match their `core` semver range against
 * (SPEC.md §4). This is NOT the npm package version (`packages/aive/package.json`, 0.1.0):
 * it only changes when the plugin contract (`plugin-api.ts`) changes, with semver meaning
 * (major = breaking change for plugins).
 */
export const CORE_VERSION = "1.0.0";
