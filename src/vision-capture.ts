import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getX11Environment } from "./display-environment.js";

const execFileAsync = promisify(execFile);
const gameWindow = /^\s*(0x[0-9a-f]+) "Minecraft\*? 1\.21\.4 - Multiplayer \(3rd-party Server\)": \("Minecraft\*? 1\.21\.4" "Minecraft\*? 1\.21\.4"\)/gim;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export async function captureGameWindow(): Promise<Buffer> {
  const env = await getX11Environment();
  const { stdout } = await execFileAsync("xwininfo", ["-root", "-tree"], {
    env,
    timeout: 5000,
    maxBuffer: 1024 * 1024,
  });
  const windowId = findGameWindow(stdout);
  const { stdout: image } = await execFileAsync("gst-launch-1.0", [
    "-q", "ximagesrc", `xid=${windowId}`, "num-buffers=1",
    "use-damage=false", "show-pointer=false", "!", "videoconvert", "!",
    "pngenc", "!", "fdsink", "fd=1",
  ], { env, encoding: "buffer", timeout: 15000, maxBuffer: 12 * 1024 * 1024 });
  if (image.length <= pngSignature.length || !image.subarray(0, 8).equals(pngSignature)) {
    throw new Error("Minecraft window capture did not produce a PNG image.");
  }
  return image;
}

export function findGameWindow(windowTree: string): string {
  const matches = [...windowTree.matchAll(gameWindow)];
  if (matches.length !== 1 || !matches[0]?.[1]) {
    throw new Error(`Expected one Minecraft 1.21.4 multiplayer window; found ${matches.length}.`);
  }
  return matches[0][1];
}
