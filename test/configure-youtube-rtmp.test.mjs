import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

test("OBS custom RTMP helper rejects a missing or malformed private key without connecting", () => {
  const run = (key) => execFileSync(process.execPath, ["scripts/configure-youtube-rtmp.mjs"], {
    env: { ...process.env, OBS_STREAM_KEY: key },
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.throws(() => run(""), /OBS_STREAM_KEY is missing or invalid/);
  assert.throws(() => run("short"), /OBS_STREAM_KEY is missing or invalid/);
  assert.throws(() => run("contains whitespace now"), /OBS_STREAM_KEY is missing or invalid/);
});

test("shell helper uses the runtime Node location before checking PATH", () => {
  const script = readFileSync("scripts/configure-youtube-rtmp.sh", "utf8");
  assert.match(script, /ai-minecraft-world-runtime\/node\/bin\/node/);
  assert.doesNotMatch(script, /"\$\{NODE:-node\}"/);
});
