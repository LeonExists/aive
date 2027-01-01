// Downloads pinned whisper.cpp ggml models into $AIVE_HOME/models/whisper (dev: .dev/aive-home/...).
//   node scripts/fetch-models.mjs                       -> tiny.en and base
//   node scripts/fetch-models.mjs --models small,base.en -> those (only models in MODELS are allowed)
// Every file is verified against a pinned sha256 (the Hugging Face LFS object id); re-runs are no-ops.
import { join } from "node:path";
import { DEV, ensureDownload } from "./fetch-util.mjs";

/** Hugging Face commit of ggerganov/whisper.cpp the hashes below were taken from (immutable URLs). */
const HF_COMMIT = "5359861c739e955e79d9a303bcbc70fb988958b1";

/** Known models: name -> sha256 of `ggml-<name>.bin` (size in MB is informational). */
const MODELS = {
  "tiny": { sha256: "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21", mb: 78 },
  "tiny.en": { sha256: "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f", mb: 78 },
  "base": { sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe", mb: 148 },
  "base.en": { sha256: "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002", mb: 148 },
  "small": { sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b", mb: 488 },
  "small.en": { sha256: "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d", mb: 488 },
  "medium": { sha256: "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208", mb: 1533 },
  "medium.en": { sha256: "cc37e93478338ec7700281a7ac30a10128929eb8f427dda2e865faa8f6da4356", mb: 1533 },
  "large-v3-turbo": { sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69", mb: 1624 },
};
const DEFAULT_MODELS = ["tiny.en", "base"];

/** Parses `--models a,b` (or `--models=a,b`); returns the default set without the flag. */
function requestedModels(argv) {
  const i = argv.findIndex((a) => a === "--models" || a.startsWith("--models="));
  if (i < 0) return DEFAULT_MODELS;
  const value = argv[i].includes("=") ? argv[i].split("=")[1] : argv[i + 1];
  const names = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) throw new Error("--models needs a comma-separated list, e.g. --models small,base.en");
  const unknown = names.filter((n) => !(n in MODELS));
  if (unknown.length > 0) {
    throw new Error(`no pinned hash for model(s) ${unknown.join(", ")}; known: ${Object.keys(MODELS).join(", ")}`);
  }
  return [...new Set(names)];
}

const dir = join(process.env.AIVE_HOME || join(DEV, "aive-home"), "models", "whisper");
try {
  for (const name of requestedModels(process.argv.slice(2))) {
    const file = `ggml-${name}.bin`;
    await ensureDownload({
      url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/${HF_COMMIT}/${file}`,
      dest: join(dir, file),
      sha256: MODELS[name].sha256,
      label: `model ${name} (~${MODELS[name].mb} MB)`,
    });
  }
  console.log(`[models] whisper models are in ${dir}`);
} catch (e) {
  console.error(`[models] ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
