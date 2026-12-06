#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const SOURCE_NAME = "Boop Rig Energy This Month";
const SCENE_NAME = "main";
const REFRESH_INTERVAL_MS = 2 * 60 * 60 * 1000;
const STREAM_CHECK_INTERVAL_MS = 30 * 1000;
const STALE_AFTER_MS = 12 * 60 * 60 * 1000;

export function monthlyText(reading, now = new Date()) {
  if (!reading || typeof reading !== "object") throw new Error("Energy snapshot is not an object.");
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(reading.month)) throw new Error("Energy month is invalid.");
  if (typeof reading.reported_kwh !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(reading.reported_kwh)) {
    throw new Error("Energy snapshot has no numeric reported_kwh value.");
  }
  const updated = new Date(reading.updated_at);
  if (!Number.isFinite(updated.getTime())) throw new Error("Energy snapshot timestamp is invalid.");
  if (reading.coverage !== "received_events_only" || reading.full_month_total !== false) {
    throw new Error("Energy snapshot does not explicitly declare partial event coverage.");
  }
  const amount = Number(reading.reported_kwh);
  const month = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", month: "short", year: "numeric",
  }).format(new Date(`${reading.month}-01T12:00:00+05:30`));
  const stale = now.getTime() - updated.getTime() > STALE_AFTER_MS ? " (stale)" : "";
  return `Rig energy consumption ${month}: ${amount.toFixed(3)} kWh${stale}`;
}

export async function loadReading(snapshotPath, cachePath, now = new Date()) {
  let reading;
  try {
    reading = JSON.parse(await readFile(snapshotPath, "utf8"));
    const text = monthlyText(reading, now);
    await mkdir(path.dirname(cachePath), { recursive: true, mode: 0o700 });
    await writeFile(cachePath, JSON.stringify({ ...reading, cached_at: now.toISOString() }) + "\n", {
      mode: 0o600,
    });
    return text;
  } catch (snapshotError) {
    try {
      reading = JSON.parse(await readFile(cachePath, "utf8"));
      return monthlyText(reading, new Date(Math.max(now.getTime(), Date.parse(reading.updated_at) + STALE_AFTER_MS + 1)));
    } catch {
      throw new Error(`No valid energy snapshot or cached reading: ${snapshotError.message}`);
    }
  }
}

class ObsClient {
  constructor(url = "ws://127.0.0.1:4455") {
    this.socket = new WebSocket(url);
    this.pending = new Map();
    this.controller = new AbortController();
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("OBS connection timed out")), 10000);
      this.socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("OBS connection failed"));
      });
      this.socket.addEventListener("message", (event) => {
        const message = JSON.parse(event.data);
        if (message.op === 0) {
          if (message.d.authentication) {
            clearTimeout(timer);
            reject(new Error("OBS now requires authentication; configure energy overlay access privately"));
            return;
          }
          this.socket.send(JSON.stringify({ op: 1, d: { rpcVersion: 1 } }));
        } else if (message.op === 2) {
          clearTimeout(timer);
          resolve();
        } else if (message.op === 7) {
          const entry = this.pending.get(message.d.requestId);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(message.d.requestId);
          if (message.d.requestStatus.result) entry.resolve(message.d.responseData ?? {});
          else entry.reject(new Error(`${message.d.requestType}: ${message.d.requestStatus.comment}`));
        }
      });
    });
    this.socket.addEventListener("close", () => {
      if (!this.controller.signal.aborted) this.controller.abort(new Error("OBS connection closed"));
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("OBS connection closed"));
      }
      this.pending.clear();
    });
  }

  request(requestType, requestData = {}) {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) {
        reject(new Error(`OBS is not connected for ${requestType}`));
        return;
      }
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`OBS ${requestType} timed out`));
      }, 10000);
      this.pending.set(requestId, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  stop() {
    this.controller.abort();
    this.socket.close();
  }
}

async function ensureEnergySource(client, text) {
  const items = await client.request("GetSceneItemList", { sceneName: SCENE_NAME });
  const existing = items.sceneItems.find((item) => item.sourceName === SOURCE_NAME);
  const inputSettings = {
    text,
    font: { face: "Sans Serif", size: 24, flags: 1 },
    color1: 0xffffffff,
    color2: 0xffffffff,
    outline: true,
    drop_shadow: true,
  };
  let itemId;
  if (existing) {
    itemId = existing.sceneItemId;
    await client.request("SetInputSettings", {
      inputName: SOURCE_NAME, inputSettings, overlay: true,
    });
  } else {
    const created = await client.request("CreateInput", {
      sceneName: SCENE_NAME, inputName: SOURCE_NAME, inputKind: "text_ft2_source_v2",
      inputSettings, sceneItemEnabled: true,
    });
    itemId = created.sceneItemId;
  }
  await client.request("SetSceneItemEnabled", {
    sceneName: SCENE_NAME, sceneItemId: itemId, sceneItemEnabled: true,
  });
}

export async function run({
  snapshotPath = process.env.ENERGY_SNAPSHOT ?? "data/energy/events-latest.json",
  cachePath = process.env.ENERGY_OVERLAY_CACHE ?? "data/energy/obs-energy-cache.json",
  socketUrl = "ws://127.0.0.1:4455",
  now = () => new Date(),
} = {}) {
  const client = new ObsClient(socketUrl);
  const stop = () => client.stop();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await client.ready;
    let text = await loadReading(snapshotPath, cachePath, now());
    await ensureEnergySource(client, text);
    console.log(text.replaceAll("\n", " | "));
    let nextRefresh = Date.now() + REFRESH_INTERVAL_MS;
    let previousStreamActive = false;
    while (!client.controller.signal.aborted) {
      const status = await client.request("GetStreamStatus");
      const streamStarted = status.outputActive && !previousStreamActive;
      previousStreamActive = status.outputActive;
      if (streamStarted || Date.now() >= nextRefresh) {
        text = await loadReading(snapshotPath, cachePath, now());
        await ensureEnergySource(client, text);
        nextRefresh = Date.now() + REFRESH_INTERVAL_MS;
        console.log(`${streamStarted ? "Stream-start" : "Scheduled"} refresh: ${text.replaceAll("\n", " | ")}`);
      }
      await delay(STREAM_CHECK_INTERVAL_MS, undefined, { signal: client.controller.signal });
    }
  } catch (error) {
    if (!client.controller.signal.aborted) throw error;
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    client.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((error) => {
    console.error(`Energy overlay failed: ${error.message}`);
    process.exitCode = 1;
  });
}
