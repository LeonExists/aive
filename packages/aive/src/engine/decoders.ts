/** Which ffmpeg decoder to use for a video stream, and whether this ffmpeg build has it. */
import { spawn } from "node:child_process";
import { AiveError } from "../core/errors.ts";
import type { MediaInfo } from "../core/types.ts";
import { resolveBinaries } from "./ffmpeg.ts";

let decoderList: Promise<Set<string>> | undefined;

/** Names of the video decoders of the configured ffmpeg (`ffmpeg -decoders`), cached per process. */
export function videoDecoders(): Promise<Set<string>> {
  decoderList ??= new Promise<Set<string>>((resolve) => {
    const child = spawn(resolveBinaries().ffmpeg, ["-hide_banner", "-decoders"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (out += d));
    child.on("error", () => resolve(new Set()));
    child.on("close", () => {
      const names = new Set<string>();
      for (const line of out.split(/\r?\n/)) {
        const m = /^\s*V\S*\s+(\S+)/.exec(line);
        if (m) names.add(m[1]!);
      }
      resolve(names);
    });
  });
  return decoderList;
}

/**
 * The decoder to force with `-c:v` before `-i`, or undefined for ffmpeg's default. VP8/VP9 alpha
 * (WebM `alpha_mode=1`) is only decoded by libvpx; ffmpeg's built-in decoders drop the alpha.
 * @throws AiveError MEDIA_UNSUPPORTED when the needed decoder is missing from this ffmpeg.
 */
export async function videoDecoderFor(info: Pick<MediaInfo, "hasAlpha" | "videoCodec">, file: string): Promise<string | undefined> {
  if (!info.hasAlpha) return undefined;
  const name = info.videoCodec === "vp9" ? "libvpx-vp9" : info.videoCodec === "vp8" ? "libvpx" : undefined;
  if (!name) return undefined;
  if (!(await videoDecoders()).has(name)) {
    throw new AiveError("MEDIA_UNSUPPORTED", `${file} is ${info.videoCodec!.toUpperCase()} with alpha, which needs the ${name} decoder; this ffmpeg has none.`,
      "Use an ffmpeg build with libvpx (set AIVE_FFMPEG), or convert the file to ProRes 4444 or PNG in MOV.", { file, decoder: name });
  }
  return name;
}
