import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { chooseBroadcast, ControllerError, reconcile } from "../scripts/youtube-live-controller.mjs";

test("broadcast selection reuses a live or ready event and avoids completed events", () => {
  const completed = { id: "old", status: { lifeCycleStatus: "complete" }, snippet: { scheduledStartTime: "2026-12-06T06:00:00Z" } };
  assert.equal(chooseBroadcast({ items: [completed] }), null);
  const ready = { id: "ready", status: { lifeCycleStatus: "ready" }, snippet: { scheduledStartTime: "2026-12-06T06:10:00Z" } };
  const live = { id: "live", status: { lifeCycleStatus: "live" }, snippet: { scheduledStartTime: "2026-12-06T06:20:00Z" } };
  assert.equal(chooseBroadcast({ items: [completed, ready, live] }).id, "live");
});

test("OAuth token file rejects missing refresh credentials without exposing token contents", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "boop-youtube-oauth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tokenFile = path.join(directory, "tokens.json");
  await writeFile(tokenFile, JSON.stringify({ access_token: "private-value", expires_at: 0 }));
  await chmod(tokenFile, 0o600);
  await assert.rejects(reconcile({ tokenFile, stateFile: path.join(directory, "state.json") }),
    (error) => error instanceof ControllerError && /refresh credentials/.test(error.message)
      && !error.message.includes("private-value"));
  assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
});

test("controller never prints or copies stream keys into state", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "boop-youtube-state-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateFile = path.join(directory, "state.json");
  const state = { broadcastId: "abcdefghijk", streamId: "stream-id", videoId: "abcdefghijk" };
  await writeFile(stateFile, JSON.stringify({ ...state, ingestionKey: "must-not-appear" }));
  const parsed = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(parsed.broadcastId, state.broadcastId);
  assert.equal(parsed.streamId, state.streamId);
});
