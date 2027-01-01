/**
 * talk.mjs — generates the "talk" Phase-2 fixture video.
 *
 * Writes:
 *   .dev/fixtures/talk-3m.mp4         1280×720 30fps CFR H.264+AAC 48kHz mono
 *   .dev/fixtures/talk-3m.truth.json  ground-truth scene/line/silence/filler data
 *
 * Called from make-fixtures.mjs when --talk is passed or by default.
 * Plain ESM, no npm deps; requires AIVE_FFMPEG, AIVE_FFPROBE in env.
 */

import { spawn } from "node:child_process";
import { copyFile, mkdir, writeFile, stat, rm, readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { platform } from "node:os";

/** Version tag stored in MP4 comment; bump to force regeneration. */
export const TALK_VERSION = "aive-talk-fixture-v2";

const WIDTH = 1280;
const HEIGHT = 720;
const FPS = 30;

/** Font candidates per platform for ffmpeg drawtext. */
const FONT_CANDIDATES = {
  darwin: [
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/Library/Fonts/Arial.ttf",
    "/System/Library/Fonts/Geneva.ttf",
  ],
  win32: [
    "C:\\Windows\\Fonts\\arial.ttf",
    "C:\\Windows\\Fonts\\verdana.ttf",
  ],
  linux: [
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
    "/usr/share/fonts/truetype/ubuntu/Ubuntu-R.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  ],
};

/**
 * Script definition.
 * `text` is the plain spoken text (no TTS markup) stored in truth.json.
 * `tts` is the TTS string passed to the speech synthesiser; it may contain
 *   `[[slnc N]]` macOS-say pause tokens. Defaults to `text` when omitted.
 * On non-macOS platforms, `[[slnc N]]` tokens in `tts` are split into
 *   speech+silence segments before synthesis.
 * `gapBeforeMs` overrides the default 500ms inter-line gap before this line.
 * `isFiller` marks a line as the one containing filler words.
 */
const SCRIPT = [
  {
    n: 1,
    title: "Intro",
    description: "A flat-illustration presenter figure on a blue background",
    visual: "intro",
    targetDuration: 30,
    lines: [
      { text: "Hello, and welcome to today's presentation." },
      { text: "I'm excited to share our latest results with you." },
      { text: "Let's get started." },
    ],
  },
  {
    n: 2,
    title: "Revenue Chart",
    description: "White background with Revenue Growth title and four coloured bar chart bars of increasing height",
    visual: "chart",
    targetDuration: 35,
    lines: [
      { text: "As you can see from this revenue chart," },
      { text: "we've seen strong growth across all four quarters." },
      { text: "Revenue is up thirty percent compared to last year." },
      { text: "This is a record high for our company." },
    ],
  },
  {
    n: 3,
    title: "Phone",
    description: "A person figure with downward-gazing eyes holding a portrait smartphone with app icons on screen, orange background",
    visual: "phone",
    targetDuration: 30,
    lines: [
      { text: "Now, moving on to the next section." },
      {
        text: "um, sorry, uh, one second.",
        tts: "um, sorry, [[slnc 2000]] uh, one second.",
        isFiller: true,
        gapBeforeMs: 1500,
      },
      { text: "OK, where were we. Right, let's continue." },
    ],
  },
  {
    n: 4,
    title: "Whiteboard",
    description: "Light grey whiteboard with three numbered steps drawn as horizontal rules with labels",
    visual: "whiteboard",
    targetDuration: 35,
    lines: [
      { text: "Let me walk you through our three-step process." },
      { text: "Step one: identify the key metrics." },
      { text: "Step two: analyze the trends over time." },
      { text: "Step three: make data-driven decisions." },
    ],
  },
  {
    n: 5,
    title: "Long Pause",
    description: "Dark teal background with a large light card titled Key Finding",
    visual: "pause",
    targetDuration: 35,
    lines: [
      { text: "And this brings us to our most important finding." },
      { text: "The evidence is clear, and the numbers speak for themselves.", gapBeforeMs: 3000 },
    ],
  },
  {
    n: 6,
    title: "Outro",
    description: "Blue background with Thanks for Watching title and presenter figure",
    visual: "outro",
    targetDuration: 15,
    lines: [
      { text: "Thanks for watching." },
      { text: "We look forward to seeing you at our next presentation." },
    ],
  },
];

// ── helpers ────────────────────────────────────────────────────────────────

/** Runs cmd with args; resolves { code, stdout, stderr }. */
function run(cmd, args, onStderr, cwd) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...(cwd ? { cwd } : {}) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => {
      stderr += d;
      onStderr?.(String(d));
    });
    child.on("error", (e) =>
      resolve({ code: -1, stdout, stderr: stderr + String(e) }),
    );
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/**
 * Returns the duration of a media file in seconds via ffprobe.
 * Returns null on failure.
 */
async function probeDuration(filePath, ffprobe) {
  const r = await run(ffprobe, [
    "-v", "quiet", "-print_format", "json", "-show_format", filePath,
  ]);
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.stdout);
    const d = parseFloat(j?.format?.duration ?? "");
    return isNaN(d) ? null : d;
  } catch {
    return null;
  }
}

/**
 * Returns the comment tag from an MP4 file (for version checking).
 * Returns empty string on failure.
 */
async function probeComment(filePath, ffprobe) {
  const r = await run(ffprobe, [
    "-v", "quiet", "-print_format", "json", "-show_format", filePath,
  ]);
  if (r.code !== 0) return "";
  try {
    const j = JSON.parse(r.stdout);
    return j?.format?.tags?.comment ?? "";
  } catch {
    return "";
  }
}

/**
 * Finds the first readable font file from the candidate list for this platform.
 * Returns null if none found (drawtext will use a built-in default).
 */
async function findFont() {
  const plat = platform();
  const candidates = FONT_CANDIDATES[plat] ?? FONT_CANDIDATES.linux;
  for (const f of candidates) {
    try {
      await stat(f);
      return f;
    } catch {
      /* not found */
    }
  }
  return null;
}

/**
 * Generates a silence WAV file of the given duration (seconds).
 */
async function makeSilenceWav(durationSecs, outWav, ffmpeg) {
  const r = await run(ffmpeg, [
    "-y",
    "-f", "lavfi",
    "-i", `aevalsrc=0:s=48000:c=mono:d=${durationSecs}`,
    "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le",
    outWav,
  ]);
  if (r.code !== 0) throw new Error(`makeSilenceWav failed: ${r.stderr.slice(-500)}`);
}

/**
 * Concatenates an array of WAV file paths into a single WAV using the
 * ffmpeg concat demuxer. All inputs must be 48kHz mono PCM.
 */
async function concatWavFiles(inputs, outWav, tmpDir, ffmpeg) {
  const listPath = join(tmpDir, `concat-${Date.now()}.txt`);
  const listContent = inputs.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n");
  await writeFile(listPath, listContent, "utf8");
  const r = await run(ffmpeg, [
    "-y",
    "-f", "concat", "-safe", "0",
    "-i", listPath,
    "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le",
    outWav,
  ]);
  if (r.code !== 0) throw new Error(`concatWavFiles failed: ${r.stderr.slice(-500)}`);
}

// ── TTS ────────────────────────────────────────────────────────────────────

/**
 * Splits a text string on [[slnc N]] tokens into an array of segments:
 *   { type: "speech", text: string } | { type: "silence", ms: number }
 */
function splitSpeechText(text) {
  const parts = [];
  const re = /\[\[slnc\s+(\d+)\]\]/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      parts.push({ type: "speech", text: text.slice(last, m.index).trim() });
    }
    parts.push({ type: "silence", ms: parseInt(m[1], 10) });
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    const tail = text.slice(last).trim();
    if (tail) parts.push({ type: "speech", text: tail });
  }
  return parts;
}

/**
 * Generates a WAV file from a text string using the OS's built-in TTS.
 * - macOS: `say -v Samantha` → AIFF → convert to 48kHz PCM WAV
 * - Windows: PowerShell System.Speech.Synthesis → WAV (then resample)
 * - Linux: espeak-ng → WAV (then resample)
 *
 * On macOS, `[[slnc N]]` pause tokens in `text` are passed through to `say`.
 * On other platforms, call this per segment (see `buildLineWav`).
 */
async function synthSpeech(text, outWav, tmpDir, ffmpeg) {
  const plat = platform();

  if (plat === "darwin") {
    const aiff = outWav.replace(/\.wav$/, ".aiff");
    const sayR = await run("say", ["-v", "Samantha", "-o", aiff, text]);
    if (sayR.code !== 0) {
      // Fallback: try without -v (system default voice)
      const sayR2 = await run("say", ["-o", aiff, text]);
      if (sayR2.code !== 0) throw new Error(`say failed: ${sayR2.stderr}`);
    }
    // Convert AIFF → 48kHz mono PCM WAV
    const convR = await run(ffmpeg, [
      "-y", "-i", aiff,
      "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le",
      outWav,
    ]);
    if (convR.code !== 0) throw new Error(`aiff→wav failed: ${convR.stderr.slice(-300)}`);
    // Remove temp AIFF
    await rm(aiff, { force: true });

  } else if (plat === "win32") {
    // PowerShell SAPI: writes a 16-bit PCM WAV at SAPI's default sample rate
    const rawWav = outWav.replace(/\.wav$/, "-raw.wav");
    const psScript =
      `Add-Type -AssemblyName System.Speech; ` +
      `$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
      `$s.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::Female,` +
      `[System.Speech.Synthesis.VoiceAge]::Adult,0,` +
      `[System.Globalization.CultureInfo]::new('en-US')); ` +
      `$s.SetOutputToWaveFile('${rawWav.replace(/'/g, "''")}'); ` +
      `$s.Speak('${text.replace(/'/g, "''")}'); ` +
      `$s.Dispose()`;
    const psR = await run("powershell", ["-Command", psScript]);
    if (psR.code !== 0) throw new Error(`PowerShell TTS failed: ${psR.stderr}`);
    // Resample to 48kHz mono
    const convR = await run(ffmpeg, [
      "-y", "-i", rawWav,
      "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le",
      outWav,
    ]);
    if (convR.code !== 0) throw new Error(`win32 wav resample failed: ${convR.stderr.slice(-300)}`);
    await rm(rawWav, { force: true });

  } else {
    // Linux: espeak-ng → stdout WAV → pipe → resample
    const rawWav = outWav.replace(/\.wav$/, "-raw.wav");
    const esR = await run("espeak-ng", [
      "-v", "en-us", "-s", "150", "-w", rawWav, text,
    ]);
    if (esR.code !== 0) throw new Error(`espeak-ng failed: ${esR.stderr}`);
    const convR = await run(ffmpeg, [
      "-y", "-i", rawWav,
      "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le",
      outWav,
    ]);
    if (convR.code !== 0) throw new Error(`linux wav resample failed: ${convR.stderr.slice(-300)}`);
    await rm(rawWav, { force: true });
  }
}

/**
 * Builds a complete WAV for a script line, handling `[[slnc N]]` segments
 * on non-macOS platforms by concatenating speech+silence fragments.
 * Returns the duration of the resulting WAV in seconds.
 */
async function buildLineWav(lineText, outWav, tmpDir, ffmpeg, ffprobe, lineIdx) {
  const plat = platform();

  if (plat === "darwin") {
    // macOS: say handles [[slnc N]] natively; generate one WAV
    await synthSpeech(lineText, outWav, tmpDir, ffmpeg);
  } else {
    // Split on [[slnc N]] and generate segments + silence WAVs
    const segments = splitSpeechText(lineText);
    const segWavs = [];
    for (let si = 0; si < segments.length; si++) {
      const seg = segments[si];
      const segWav = join(tmpDir, `line${lineIdx}-seg${si}.wav`);
      if (seg.type === "speech") {
        await synthSpeech(seg.text, segWav, tmpDir, ffmpeg);
      } else {
        await makeSilenceWav(seg.ms / 1000, segWav, ffmpeg);
      }
      segWavs.push(segWav);
    }
    if (segWavs.length === 1) {
      // Just rename/copy
      await run("cp", [segWavs[0], outWav]);
    } else {
      await concatWavFiles(segWavs, outWav, tmpDir, ffmpeg);
    }
    // Clean up segments
    for (const sw of segWavs) await rm(sw, { force: true });
  }

  const dur = await probeDuration(outWav, ffprobe);
  if (dur === null) throw new Error(`Could not probe duration of ${outWav}`);
  return dur;
}

// ── video filter strings ───────────────────────────────────────────────────

/**
 * Returns the ffmpeg -vf filter string for a given scene visual.
 * `font` is the path to a TTF/TTC file (may be null for lavfi builtins).
 */
function sceneFilter(visual, font) {
  const ff = font ? `:fontfile=${font}` : "";

  switch (visual) {
    case "intro":
      // Blue background, presenter figure: head + neck + body
      return [
        `drawbox=x=590:y=120:w=100:h=100:color=0xffe0c0@1.0:t=fill`,
        `drawbox=x=620:y=208:w=40:h=25:color=0xffe0c0@1.0:t=fill`,
        `drawbox=x=560:y=220:w=160:h=200:color=0x223388@1.0:t=fill`,
      ].join(",");

    case "chart":
      // White background, "Revenue Growth" title, 4 coloured bars
      return [
        `drawtext=text='Revenue Growth'${ff}:fontcolor=0x222222:fontsize=52:x=(w-tw)/2:y=80`,
        `drawbox=x=200:y=500:w=80:h=120:color=0x3366cc@1.0:t=fill`,
        `drawbox=x=380:y=440:w=80:h=180:color=0x33aa66@1.0:t=fill`,
        `drawbox=x=560:y=380:w=80:h=240:color=0xcc6633@1.0:t=fill`,
        `drawbox=x=740:y=320:w=80:h=300:color=0xaa33cc@1.0:t=fill`,
      ].join(",");

    case "phone":
      // Warm orange background. Person facing forward with downward-gazing eyes
      // (white sclera above dark downward pupils) holding a large portrait smartphone
      // at chest level. Both hands visible on phone sides. Bright phone screen
      // shows 3x3 coloured app icons and content rows below them.
      return [
        // Head (skin tone)
        `drawbox=x=595:y=50:w=95:h=115:color=0xffe0c0@1.0:t=fill`,
        // Left eyebrow
        `drawbox=x=605:y=108:w=22:h=7:color=0x553322@1.0:t=fill`,
        // Right eyebrow
        `drawbox=x=653:y=108:w=22:h=7:color=0x553322@1.0:t=fill`,
        // Left eye — white sclera
        `drawbox=x=610:y=118:w=20:h=18:color=0xffffff@1.0:t=fill`,
        // Left eye — dark downward pupil (bottom portion)
        `drawbox=x=610:y=129:w=20:h=7:color=0x221100@1.0:t=fill`,
        // Right eye — white sclera
        `drawbox=x=655:y=118:w=20:h=18:color=0xffffff@1.0:t=fill`,
        // Right eye — dark downward pupil
        `drawbox=x=655:y=129:w=20:h=7:color=0x221100@1.0:t=fill`,
        // Nose
        `drawbox=x=634:y=143:w=7:h=5:color=0xc08070@1.0:t=fill`,
        // Mouth
        `drawbox=x=628:y=153:w=30:h=6:color=0xcc9080@1.0:t=fill`,
        // Neck
        `drawbox=x=628:y=158:w=40:h=18:color=0xffe0c0@1.0:t=fill`,
        // Shirt / torso
        `drawbox=x=555:y=172:w=175:h=140:color=0x223388@1.0:t=fill`,
        // Left upper arm
        `drawbox=x=522:y=182:w=38:h=115:color=0x1a2b77@1.0:t=fill`,
        // Right upper arm
        `drawbox=x=723:y=182:w=38:h=115:color=0x1a2b77@1.0:t=fill`,
        // Left hand (skin tone, on phone side)
        `drawbox=x=522:y=282:w=50:h=28:color=0xffe0c0@1.0:t=fill`,
        // Right hand (skin tone, on phone side)
        `drawbox=x=710:y=282:w=50:h=28:color=0xffe0c0@1.0:t=fill`,
        // Phone outer border
        `drawbox=x=562:y=232:w=160:h=290:color=0x111111@1.0:t=fill`,
        // Phone bright screen
        `drawbox=x=571:y=241:w=142:h=272:color=0xf8f8f0@1.0:t=fill`,
        // App icons row 1
        `drawbox=x=581:y=254:w=35:h=35:color=0xcc3333@1.0:t=fill`,
        `drawbox=x=625:y=254:w=35:h=35:color=0x3366cc@1.0:t=fill`,
        `drawbox=x=669:y=254:w=35:h=35:color=0x33aa44@1.0:t=fill`,
        // App icons row 2
        `drawbox=x=581:y=300:w=35:h=35:color=0xcc9900@1.0:t=fill`,
        `drawbox=x=625:y=300:w=35:h=35:color=0xaa33cc@1.0:t=fill`,
        `drawbox=x=669:y=300:w=35:h=35:color=0x0099cc@1.0:t=fill`,
        // App icons row 3
        `drawbox=x=581:y=346:w=35:h=35:color=0xff6633@1.0:t=fill`,
        `drawbox=x=625:y=346:w=35:h=35:color=0x669900@1.0:t=fill`,
        `drawbox=x=669:y=346:w=35:h=35:color=0x9933cc@1.0:t=fill`,
        // Content rows (simulated text lines)
        `drawbox=x=584:y=390:w=115:h=9:color=0xcccccc@1.0:t=fill`,
        `drawbox=x=584:y=408:w=115:h=9:color=0xcccccc@1.0:t=fill`,
        `drawbox=x=584:y=426:w=80:h=9:color=0xcccccc@1.0:t=fill`,
        // Content card area
        `drawbox=x=584:y=452:w=115:h=40:color=0xdddddd@1.0:t=fill`,
      ].join(",");

    case "whiteboard":
      // Light grey background, 3 steps with horizontal lines + labels
      return [
        `drawbox=x=100:y=140:w=1080:h=8:color=0x888877@1.0:t=fill`,
        `drawbox=x=100:y=280:w=1080:h=8:color=0x888877@1.0:t=fill`,
        `drawbox=x=100:y=420:w=1080:h=8:color=0x888877@1.0:t=fill`,
        `drawbox=x=100:y=560:w=1080:h=8:color=0x888877@1.0:t=fill`,
        `drawbox=x=100:y=128:w=30:h=30:color=0x3344aa@1.0:t=fill`,
        `drawbox=x=100:y=268:w=30:h=30:color=0x3344aa@1.0:t=fill`,
        `drawbox=x=100:y=408:w=30:h=30:color=0x3344aa@1.0:t=fill`,
        `drawtext=text='Step 1\\: Identify Metrics'${ff}:fontcolor=0x223366:fontsize=36:x=148:y=136`,
        `drawtext=text='Step 2\\: Analyze Trends'${ff}:fontcolor=0x223366:fontsize=36:x=148:y=276`,
        `drawtext=text='Step 3\\: Take Action'${ff}:fontcolor=0x223366:fontsize=36:x=148:y=416`,
      ].join(",");

    case "pause":
      // Dark teal background with a large centred light card and "Key Finding" title.
      // Deliberately very different from the whiteboard to ensure a high scdet score.
      return [
        // Large light card
        `drawbox=x=200:y=120:w=880:h=480:color=0xf0f4ee@1.0:t=fill`,
        // Teal accent strip along top of card
        `drawbox=x=200:y=120:w=880:h=8:color=0x00aaaa@1.0:t=fill`,
        // "Key Finding" title
        `drawtext=text='Key Finding'${ff}:fontcolor=0x004455:fontsize=72:x=(w-tw)/2:y=200`,
        // Teal divider line below title
        `drawbox=x=260:y=310:w=760:h=6:color=0x009988@1.0:t=fill`,
        // Simulated bullet lines (green-grey)
        `drawbox=x=260:y=340:w=640:h=12:color=0xccddcc@1.0:t=fill`,
        `drawbox=x=260:y=370:w=500:h=12:color=0xccddcc@1.0:t=fill`,
        `drawbox=x=260:y=400:w=580:h=12:color=0xccddcc@1.0:t=fill`,
        `drawbox=x=260:y=430:w=440:h=12:color=0xccddcc@1.0:t=fill`,
      ].join(",");

    case "outro":
      // Blue background, "Thanks for Watching" text, presenter figure
      return [
        `drawtext=text='Thanks for Watching'${ff}:fontcolor=0xffffff:fontsize=60:x=(w-tw)/2:y=100`,
        `drawbox=x=590:y=250:w=100:h=100:color=0xffe0c0@1.0:t=fill`,
        `drawbox=x=620:y=338:w=40:h=25:color=0xffe0c0@1.0:t=fill`,
        `drawbox=x=560:y=350:w=160:h=200:color=0x223388@1.0:t=fill`,
      ].join(",");

    default:
      return "";
  }
}

/** Returns the background color=… lavfi source string for a scene visual. */
function sceneBackground(visual) {
  switch (visual) {
    case "intro":   return "0x3366cc";
    case "chart":   return "0xffffff";
    case "phone":   return "0xee8822";
    case "whiteboard": return "0xddddcc";
    case "pause":   return "0x005566";
    case "outro":   return "0x3366cc";
    default:        return "0x888888";
  }
}

/**
 * Generates a scene clip MP4 at `outPath`.
 * `audioPcmWav` is a 48kHz mono PCM WAV of exactly `durationSecs` length.
 * The visual is a static ffmpeg lavfi frame.
 */
async function makeSceneClip(scene, audioPcmWav, outPath, durationSecs, font, ffmpeg) {
  const bg = sceneBackground(scene.visual);
  const vf = sceneFilter(scene.visual, font);
  const args = [
    "-y",
    "-f", "lavfi",
    "-i", `color=${bg}:${WIDTH}x${HEIGHT}:d=${durationSecs}:r=${FPS}`,
    "-i", audioPcmWav,
    ...(vf ? ["-vf", vf] : []),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20",
    "-fps_mode", "cfr",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "1",
    "-t", String(durationSecs),
    outPath,
  ];
  // Run inside the build dir: the font is copied there and referenced by a bare
  // file name, so no drive letter or backslash ever appears in the filter string.
  const r = await run(ffmpeg, args, undefined, dirname(outPath));
  if (r.code !== 0)
    throw new Error(`makeSceneClip(${scene.visual}) failed: ${r.stderr.slice(-600)}`);
}

// ── main export ───────────────────────────────────────────────────────────

/**
 * Generates the talk fixture MP4 and truth JSON.
 * @param {object} opts
 * @param {string} opts.fixturesDir  absolute path to .dev/fixtures/
 * @param {string} opts.tmpDir       absolute path to scratch directory
 * @param {string} opts.ffmpeg       path to ffmpeg binary
 * @param {string} opts.ffprobe      path to ffprobe binary
 * @param {boolean} opts.force       regenerate even if up to date
 */
export async function makeTalkFixture(opts) {
  const { fixturesDir, ffmpeg, ffprobe, force } = opts;
  const tmpDir = join(opts.tmpDir, "talk-build");

  const outVideo = join(fixturesDir, "talk-3m.mp4");
  const outJson = join(fixturesDir, "talk-3m.truth.json");

  // ── idempotency check ─────────────────────────────────────────────────
  if (!force) {
    try {
      await stat(outVideo);
      await stat(outJson);
      const comment = await probeComment(outVideo, ffprobe);
      if (comment === TALK_VERSION) {
        console.log("[fixtures] talk-3m: already up to date, skipping (use --force to regenerate).");
        return;
      }
    } catch {
      /* files missing — proceed */
    }
  } else {
    console.log("[fixtures] talk-3m: --force, regenerating.");
  }

  const startMs = Date.now();
  await mkdir(tmpDir, { recursive: true });
  await mkdir(fixturesDir, { recursive: true });

  const systemFont = await findFont();
  // Copy the font next to the clips (see makeSceneClip: ffmpeg runs in tmpDir).
  let font = null;
  if (systemFont) {
    await mkdir(tmpDir, { recursive: true });
    font = `font${extname(systemFont)}`;
    await copyFile(systemFont, join(tmpDir, font));
  }
  if (!font) console.warn("[fixtures] talk-3m: no system font found; drawtext labels may be missing.");

  console.log(`[fixtures] talk-3m: generating speech (${SCRIPT.length} scenes)…`);

  // ── Step 1: generate TTS for all lines ───────────────────────────────
  // Each line gets a WAV and its measured duration.
  const lineWavs = []; // parallel arrays indexed by [sceneIdx][lineIdx]
  const lineDurs = [];

  for (let si = 0; si < SCRIPT.length; si++) {
    const scene = SCRIPT[si];
    lineWavs[si] = [];
    lineDurs[si] = [];
    for (let li = 0; li < scene.lines.length; li++) {
      const line = scene.lines[li];
      const wav = join(tmpDir, `s${si + 1}-l${li + 1}.wav`);
      // Use line.tts (with [[slnc]] tokens) for synthesis; fall back to line.text
      const ttsText = line.tts ?? line.text;
      process.stdout.write(`  TTS s${si + 1} l${li + 1}: "${ttsText.slice(0, 40)}…"\r`);
      const dur = await buildLineWav(ttsText, wav, tmpDir, ffmpeg, ffprobe, `${si}_${li}`);
      lineWavs[si][li] = wav;
      lineDurs[si][li] = dur;
    }
  }
  process.stdout.write(" ".repeat(70) + "\r");
  console.log("[fixtures] talk-3m: TTS done.");

  // ── Step 2: compute timeline ─────────────────────────────────────────
  // Place lines within each scene with configurable gaps.
  // Lead silence = 0.5s; default inter-line gap = 0.5s; trailing silence to fill target.
  const LEAD_SILENCE = 0.5;
  const DEFAULT_GAP = 0.5;

  const sceneTimes = []; // { t0, t1, duration }
  const lineTimes = [];  // { sceneN, t0, t1, text }

  let cursor = 0; // absolute time in seconds

  for (let si = 0; si < SCRIPT.length; si++) {
    const scene = SCRIPT[si];
    const sceneT0 = cursor;
    let offset = LEAD_SILENCE;

    sceneTimes[si] = { t0: sceneT0 };
    lineTimes[si] = [];

    for (let li = 0; li < scene.lines.length; li++) {
      const line = scene.lines[li];
      const gap = li === 0
        ? 0
        : (line.gapBeforeMs !== undefined ? line.gapBeforeMs / 1000 : DEFAULT_GAP);
      offset += gap;

      const lineT0 = sceneT0 + offset;
      const dur = lineDurs[si][li];
      const lineT1 = lineT0 + dur;

      lineTimes[si][li] = { t0: lineT0, t1: lineT1, text: scene.lines[li].text };
      offset += dur;
    }

    // Scene total: max(speech end + lead trail, target)
    const speechEnd = offset + DEFAULT_GAP;
    const sceneDur = Math.max(speechEnd, scene.targetDuration);
    sceneTimes[si].t1 = sceneT0 + sceneDur;
    sceneTimes[si].duration = sceneDur;
    cursor += sceneDur;
  }

  const totalDuration = cursor;

  // ── Step 3: build per-scene audio WAVs ───────────────────────────────
  const sceneAudioWavs = [];

  for (let si = 0; si < SCRIPT.length; si++) {
    const scene = SCRIPT[si];
    const st = sceneTimes[si];
    const segments = []; // list of WAV paths in order

    // Lead silence
    const leadWav = join(tmpDir, `s${si + 1}-lead.wav`);
    await makeSilenceWav(LEAD_SILENCE, leadWav, ffmpeg);
    segments.push(leadWav);

    for (let li = 0; li < scene.lines.length; li++) {
      const line = scene.lines[li];
      const gap = li === 0
        ? 0
        : (line.gapBeforeMs !== undefined ? line.gapBeforeMs / 1000 : DEFAULT_GAP);

      if (gap > 0) {
        const gapWav = join(tmpDir, `s${si + 1}-gap${li}.wav`);
        await makeSilenceWav(gap, gapWav, ffmpeg);
        segments.push(gapWav);
      }

      segments.push(lineWavs[si][li]);
    }

    // Trailing silence to fill scene duration
    const currentAudioDur = LEAD_SILENCE +
      scene.lines.reduce((acc, l, li) => {
        const gap = li === 0 ? 0 : (l.gapBeforeMs !== undefined ? l.gapBeforeMs / 1000 : DEFAULT_GAP);
        return acc + gap + lineDurs[si][li];
      }, 0);
    const trail = st.duration - currentAudioDur;
    if (trail > 0) {
      const trailWav = join(tmpDir, `s${si + 1}-trail.wav`);
      await makeSilenceWav(trail, trailWav, ffmpeg);
      segments.push(trailWav);
    }

    const sceneAudioWav = join(tmpDir, `s${si + 1}-audio.wav`);
    await concatWavFiles(segments, sceneAudioWav, tmpDir, ffmpeg);
    sceneAudioWavs.push(sceneAudioWav);
  }

  // ── Step 4: generate per-scene video clips ───────────────────────────
  console.log("[fixtures] talk-3m: generating scene clips…");
  const sceneClips = [];

  for (let si = 0; si < SCRIPT.length; si++) {
    const scene = SCRIPT[si];
    const dur = sceneTimes[si].duration;
    const clipPath = join(tmpDir, `s${si + 1}-clip.mp4`);
    process.stdout.write(`  scene ${si + 1}/${SCRIPT.length}: ${scene.title} (${dur.toFixed(1)}s)\r`);
    await makeSceneClip(scene, sceneAudioWavs[si], clipPath, dur, font, ffmpeg);
    sceneClips.push(clipPath);
  }
  process.stdout.write(" ".repeat(70) + "\r");

  // ── Step 5: concat all scene clips ───────────────────────────────────
  console.log("[fixtures] talk-3m: concatenating scenes…");
  const concatList = join(tmpDir, "concat-list.txt");
  const concatContent = sceneClips.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n");
  await writeFile(concatList, concatContent, "utf8");

  const concatR = await run(ffmpeg, [
    "-y",
    "-f", "concat", "-safe", "0",
    "-i", concatList,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20",
    "-fps_mode", "cfr",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "1",
    "-metadata", `comment=${TALK_VERSION}`,
    "-t", String(Math.round(totalDuration)),
    outVideo,
  ]);
  if (concatR.code !== 0)
    throw new Error(`Final concat failed: ${concatR.stderr.slice(-800)}`);

  // ── Step 6: build truth.json ─────────────────────────────────────────
  const scenes = SCRIPT.map((scene, si) => ({
    n: scene.n,
    t0: round2(sceneTimes[si].t0),
    t1: round2(sceneTimes[si].t1),
    title: scene.title,
    description: scene.description,
  }));

  const lines = [];
  for (let si = 0; si < SCRIPT.length; si++) {
    for (let li = 0; li < SCRIPT[si].lines.length; li++) {
      const scriptLine = SCRIPT[si].lines[li];
      const entry = {
        scene: SCRIPT[si].n,
        t0: round2(lineTimes[si][li].t0),
        t1: round2(lineTimes[si][li].t1),
        // `text` is the plain spoken text (no TTS markup), for Whisper comparison
        text: scriptLine.text,
      };
      // `tts` is only present when it differs from `text` (contains [[slnc N]] tokens)
      if (scriptLine.tts !== undefined && scriptLine.tts !== scriptLine.text) {
        entry.tts = scriptLine.tts;
      }
      lines.push(entry);
    }
  }

  // Silences ≥1.0s: the explicit 3s gap before scene 5 line B, plus the
  // 1.5s gap before scene 3 line B, plus the embedded [[slnc 2000]] in scene 3 line B.
  // The embedded pause is approximated at ~0.6s into line B (after "um, sorry,").
  const silences = [];

  // Scene 3 (phone): 1.5s gap before line B
  const phoneGapT0 = lineTimes[2][0].t1; // end of line A
  const phoneGapT1 = lineTimes[2][1].t0; // start of line B
  if (phoneGapT1 - phoneGapT0 >= 1.0) {
    silences.push({ t0: round2(phoneGapT0), t1: round2(phoneGapT1) });
  }

  // Scene 3 line B: embedded [[slnc 2000]] — approximate offset 0.6s into the line
  const phoneLineBstart = lineTimes[2][1].t0;
  silences.push({ t0: round2(phoneLineBstart + 0.6), t1: round2(phoneLineBstart + 2.6) });

  // Scene 5 (long pause): 3s gap before line B
  const pauseGapT0 = lineTimes[4][0].t1; // end of scene 5 line A
  const pauseGapT1 = lineTimes[4][1].t0; // start of scene 5 line B
  if (pauseGapT1 - pauseGapT0 >= 1.0) {
    silences.push({ t0: round2(pauseGapT0), t1: round2(pauseGapT1) });
  }

  // Filler words from scene 3 line B ("um, sorry, [[slnc 2000]] uh, one second")
  // "um" is roughly 0.0s after line B start; "uh" is ~0.6s + 2.0s (silence) later
  const fillerLineStart = lineTimes[2][1].t0;
  const fillers = [
    { word: "um", approxT: round2(fillerLineStart + 0.1) },
    { word: "uh", approxT: round2(fillerLineStart + 2.8) },
  ];

  const truth = {
    version: TALK_VERSION,
    duration: round2(totalDuration),
    fps: FPS,
    scenes,
    lines,
    silences,
    fillers,
    phoneScene: 3, // scene n=3 is the phone scene
  };

  await writeFile(outJson, JSON.stringify(truth, null, 2) + "\n", "utf8");

  // ── Step 7: clean up scratch ─────────────────────────────────────────
  await rm(tmpDir, { recursive: true, force: true });

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
  const st = await stat(outVideo);
  const mb = (st.size / (1024 * 1024)).toFixed(1);
  console.log(`[fixtures] talk-3m: done in ${elapsedSec}s — ${mb} MB, ${round2(totalDuration)}s video`);
  console.log(`[fixtures] talk-3m: scenes: ${scenes.map((s) => `[${s.t0}-${s.t1}] ${s.title}`).join(", ")}`);
}

/** Rounds a number to 2 decimal places. */
function round2(n) {
  return Math.round(n * 100) / 100;
}
