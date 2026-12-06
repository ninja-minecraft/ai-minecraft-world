#!/usr/bin/env node
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const YOUTUBE_API = "https://youtube.googleapis.com/youtube/v3";
const DEFAULT_CLIENT_FILE = path.join(os.homedir(), ".config/ai-minecraft-world/google-youtube-client.json");
const DEFAULT_TOKEN_FILE = path.join(os.homedir(), ".config/ai-minecraft-world/google-youtube-token.json");
const DEFAULT_STATE_FILE = path.join(os.homedir(), ".config/ai-minecraft-world/youtube-live-state.json");
const POLL_MS = 5 * 60_000;
const START_RETRY_MS = 10 * 60_000;

export class ControllerError extends Error {}

function sanitizedError(status, body) {
  let reason = "";
  try {
    const parsed = JSON.parse(body);
    reason = parsed?.error?.errors?.[0]?.reason ?? parsed?.error?.status ?? "";
  } catch {}
  const suffix = /^[A-Za-z0-9_.-]{1,80}$/.test(reason) ? ` (${reason})` : "";
  return new ControllerError(`YouTube API failed with HTTP ${status}${suffix}.`);
}

async function requestJson(url, init = {}) {
  const response = await fetch(url, init);
  const body = await response.text();
  if (!response.ok) throw sanitizedError(response.status, body);
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    throw new ControllerError("YouTube API returned invalid JSON.");
  }
}

async function readPrivateJson(file, label) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") throw new ControllerError(`${label} does not exist: ${file}`);
    throw new ControllerError(`${label} is invalid JSON.`);
  }
}

async function writePrivateJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, file);
}

function clientCredentials(document) {
  const client = document.installed ?? document.web;
  if (!client?.client_id || !client?.client_secret) {
    throw new ControllerError("Google OAuth client JSON must contain installed.web client_id and client_secret.");
  }
  return client;
}

export async function authorize(clientFile = DEFAULT_CLIENT_FILE, tokenFile = DEFAULT_TOKEN_FILE) {
  const client = clientCredentials(await readPrivateJson(clientFile, "Google OAuth client file"));
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  const callback = await new Promise((resolve, reject) => {
    const server = createServer(async (request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname !== "/oauth2/callback") {
        response.writeHead(404).end();
        return;
      }
      try {
        if (url.searchParams.get("state") !== state) throw new ControllerError("OAuth state mismatch.");
        const code = url.searchParams.get("code");
        if (!code) throw new ControllerError("Google did not return an authorization code.");
        const form = new URLSearchParams({
          client_id: client.client_id, client_secret: client.client_secret,
          code, code_verifier: verifier,
          grant_type: "authorization_code",
          redirect_uri: `http://127.0.0.1:${server.address().port}/oauth2/callback`,
        });
        const tokens = await requestJson(TOKEN_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form,
        });
        if (!tokens.refresh_token || !tokens.access_token) {
          throw new ControllerError("Google did not issue a refresh token; revoke the app and authorize again.");
        }
        await writePrivateJson(tokenFile, {
          client_id: client.client_id, client_secret: client.client_secret,
          refresh_token: tokens.refresh_token,
          access_token: tokens.access_token,
          expires_at: Date.now() + Number(tokens.expires_in ?? 0) * 1000,
        });
        response.writeHead(200, { "content-type": "text/plain; charset=utf-8" })
          .end("Boop YouTube automation is authorized. You can close this window.\n");
        server.close();
        resolve();
      } catch (error) {
        response.writeHead(500, { "content-type": "text/plain; charset=utf-8" })
          .end(`Authorization failed: ${error.message}\n`);
        server.close();
        reject(error);
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const redirectUri = `http://127.0.0.1:${server.address().port}/oauth2/callback`;
      const url = new URL(AUTH_ENDPOINT);
      for (const [key, value] of Object.entries({
        client_id: client.client_id, redirect_uri: redirectUri,
        response_type: "code", scope: SCOPE, access_type: "offline",
        prompt: "consent", include_granted_scopes: "true", state,
        code_challenge: challenge, code_challenge_method: "S256",
      })) url.searchParams.set(key, value);
      console.log("Paste this one-time URL into a browser address bar on the Ubuntu rig:");
      console.log(url.toString());
      console.log("Keep this terminal running until Google redirects to the local callback.");
    });
    server.once("error", reject);
    setTimeout(() => {
      server.close();
      reject(new ControllerError("OAuth authorization timed out."));
    }, 10 * 60_000).unref();
  });
  console.log(`YouTube refresh token saved privately at ${tokenFile}.`);
}

class YouTubeClient {
  constructor(tokenFile) {
    this.tokenFile = tokenFile;
  }

  async token() {
    const tokens = await readPrivateJson(this.tokenFile, "YouTube OAuth token file");
    if (tokens.access_token && Number(tokens.expires_at) > Date.now() + 60_000) return tokens.access_token;
    if (!tokens.refresh_token || !tokens.client_id || !tokens.client_secret) {
      throw new ControllerError("YouTube token file lacks refresh credentials; run authorize again.");
    }
    const refreshed = await requestJson(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: tokens.client_id, client_secret: tokens.client_secret,
        refresh_token: tokens.refresh_token, grant_type: "refresh_token",
      }),
    });
    if (!refreshed.access_token) throw new ControllerError("Google did not return an access token.");
    await writePrivateJson(this.tokenFile, {
      ...tokens,
      access_token: refreshed.access_token,
      expires_at: Date.now() + Number(refreshed.expires_in ?? 3600) * 1000,
    });
    return refreshed.access_token;
  }

  async call(path, { method = "GET", query = {}, body } = {}) {
    const url = new URL(YOUTUBE_API + path);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    try {
      return await requestJson(url, {
        method,
        headers: {
          authorization: `Bearer ${await this.token()}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new ControllerError(`${method} ${path}: ${error.message}`);
    }
  }

  listBroadcast(id) {
    return this.call("/liveBroadcasts", {
      query: { part: "id,snippet,contentDetails,status", ...(id ? { id } : {
        broadcastType: "all", broadcastStatus: "active", maxResults: 10,
      }) },
    });
  }

  listUpcomingBroadcasts() {
    return this.call("/liveBroadcasts", {
      query: {
        part: "id,snippet,contentDetails,status",
        broadcastType: "all", broadcastStatus: "upcoming", maxResults: 10,
      },
    });
  }

  listStream(id) {
    return this.call("/liveStreams", { query: { part: "id,snippet,cdn,status", id } });
  }

  createStream() {
    return this.call("/liveStreams", {
      method: "POST", query: { part: "id,snippet,cdn,contentDetails,status" },
      body: {
        snippet: { title: "Boop reusable OBS ingest" },
        cdn: { ingestionType: "rtmp", frameRate: "60fps", resolution: "720p" },
        contentDetails: { isReusable: true },
      },
    });
  }

  createBroadcast(now = new Date()) {
    const scheduledStartTime = new Date(now.getTime() + 30_000).toISOString();
    return this.call("/liveBroadcasts", {
      method: "POST", query: { part: "id,snippet,contentDetails,status" },
      body: {
        snippet: {
          title: "🔴 LIVE: An AI Is Playing Minecraft By Itself | Boop's World",
          description: "An autonomous local AI is playing Minecraft. "
            + "Help Boop get a bigger brain: "
            + "https://ai-minecraft-website.guardian-ninja-minecraft.workers.dev/",
          scheduledStartTime,
        },
        contentDetails: {
          enableAutoStart: false, enableAutoStop: false, enableDvr: true,
          enableEmbed: true, recordFromStart: true, monitorStream: { enableMonitorStream: false },
        },
        status: { privacyStatus: "public", selfDeclaredMadeForKids: false },
      },
    });
  }

  bind(broadcastId, streamId) {
    return this.call("/liveBroadcasts/bind", {
      method: "POST", query: { id: broadcastId, streamId, part: "id,snippet,contentDetails,status" },
    });
  }

  transition(broadcastId) {
    return this.call("/liveBroadcasts/transition", {
      method: "POST", query: { id: broadcastId, broadcastStatus: "live", part: "id,snippet,contentDetails,status" },
    });
  }
}

class ObsClient {
  constructor(url = "ws://127.0.0.1:4455") {
    this.socket = new WebSocket(url);
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new ControllerError("OBS WebSocket is unavailable.")), 15_000);
      this.socket.addEventListener("error", () => {
        clearTimeout(timeout);
        reject(new ControllerError("OBS WebSocket is unavailable."));
      });
      this.socket.addEventListener("message", (event) => {
        const message = JSON.parse(event.data);
        if (message.op === 0) {
          if (message.d.authentication) {
            clearTimeout(timeout);
            reject(new ControllerError("OBS WebSocket authentication changed."));
            return;
          }
          this.socket.send(JSON.stringify({ op: 1, d: { rpcVersion: 1 } }));
        } else if (message.op === 2) {
          clearTimeout(timeout);
          resolve();
        } else if (message.op === 7) {
          const pending = this.pending.get(message.d.requestId);
          if (!pending) return;
          clearTimeout(pending.timeout);
          this.pending.delete(message.d.requestId);
          message.d.requestStatus.result
            ? pending.resolve(message.d.responseData ?? {})
            : pending.reject(new ControllerError(`OBS ${message.d.requestType} failed.`));
        }
      });
    });
  }

  request(requestType, requestData = {}) {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) {
        reject(new ControllerError(`OBS is not ready for ${requestType}.`));
        return;
      }
      const requestId = randomUUID();
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new ControllerError(`OBS ${requestType} timed out.`));
      }, 15_000);
      this.pending.set(requestId, { resolve, reject, timeout });
      this.socket.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  close() {
    this.socket.close();
  }
}

async function withObs(operation) {
  const obs = new ObsClient();
  try {
    await obs.ready;
    return await operation(obs);
  } finally {
    obs.close();
  }
}

async function configureAndStartObs(stream) {
  const ingestion = stream.cdn?.ingestionInfo;
  if (!ingestion?.ingestionAddress || !ingestion?.streamName) {
    throw new ControllerError("YouTube stream has no RTMP ingestion credentials.");
  }
  return withObs(async (obs) => {
    const items = await obs.request("GetSceneItemList", { sceneName: "main" });
    const capture = items.sceneItems.find((item) =>
      item.sceneItemEnabled && item.inputKind === "pipewire-screen-capture-source");
    if (!capture) return { started: false, reason: "capture source is not enabled" };
    const { sceneItemTransform } = await obs.request("GetSceneItemTransform", {
      sceneName: "main", sceneItemId: capture.sceneItemId,
    });
    if (!(sceneItemTransform.sourceWidth > 0 && sceneItemTransform.sourceHeight > 0)) {
      return { started: false, reason: "screen capture has no pixels" };
    }
    let status = await obs.request("GetStreamStatus");
    const configured = await obs.request("GetStreamServiceSettings");
    const changed = configured.streamServiceType !== "rtmp_custom"
      || configured.streamServiceSettings?.server !== ingestion.ingestionAddress
      || configured.streamServiceSettings?.key !== ingestion.streamName;
    if (status.outputActive && changed) {
      await obs.request("StopStream");
      for (let attempt = 0; attempt < 15; attempt++) {
        await delay(1000);
        status = await obs.request("GetStreamStatus");
        if (!status.outputActive) break;
      }
      if (status.outputActive) {
        throw new ControllerError("OBS did not stop so the bound stream key could be changed.");
      }
    }
    if (changed) {
      await obs.request("SetStreamServiceSettings", {
        streamServiceType: "rtmp_custom",
        streamServiceSettings: {
          server: ingestion.ingestionAddress, key: ingestion.streamName, use_auth: false,
        },
      });
    }
    status = await obs.request("GetStreamStatus");
    if (!status.outputActive) await obs.request("StartStream");
    return { started: true };
  });
}

export function chooseBroadcast(list) {
  const usable = (list.items ?? []).filter((item) =>
    item && ["live", "testing", "testStarting", "ready"].includes(item.status?.lifeCycleStatus));
  usable.sort((a, b) => Date.parse(b.snippet?.scheduledStartTime ?? 0) - Date.parse(a.snippet?.scheduledStartTime ?? 0));
  return usable[0] ?? null;
}

async function getOrCreateStream(youtube, state, broadcast) {
  const boundStreamId = broadcast?.contentDetails?.boundStreamId;
  if (boundStreamId) {
    const bound = (await youtube.listStream(boundStreamId)).items?.[0];
    if (bound) return bound;
  }
  if (state.streamId) {
    const found = (await youtube.listStream(state.streamId)).items?.[0];
    if (found) return found;
  }
  return youtube.createStream();
}

async function getOrCreateBroadcast(youtube, state) {
  if (state.broadcastId) {
    const current = (await youtube.listBroadcast(state.broadcastId)).items?.[0];
    if (current && !["complete", "revoked"].includes(current.status?.lifeCycleStatus)) return current;
  }
  const active = await youtube.listBroadcast();
  const selected = chooseBroadcast(active);
  if (selected) return selected;
  const upcoming = await youtube.listUpcomingBroadcasts();
  return chooseBroadcast(upcoming) ?? youtube.createBroadcast();
}

async function waitForStreamActive(youtube, streamId, maxSeconds = 120) {
  const deadline = Date.now() + maxSeconds * 1000;
  while (Date.now() < deadline) {
    const stream = (await youtube.listStream(streamId)).items?.[0];
    if (stream?.status?.streamStatus === "active") return stream;
    if (stream?.status?.streamStatus === "error") {
      throw new ControllerError(`YouTube ingest is in error state: ${stream.status.error ?? "unknown"}.`);
    }
    await delay(5000);
  }
  throw new ControllerError("YouTube ingest did not become active in time.");
}

async function publishLive({ videoId, broadcastId, lifecycleStatus, url, token }) {
  if (!url || !token) return;
  const request = new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "user-agent": "boop-youtube-controller/1.0",
    },
    body: JSON.stringify({
      videoId, broadcastId, lifecycleStatus,
      updatedAt: new Date().toISOString(),
    }),
  });
  const response = await fetch(request);
  if (!response.ok) throw new ControllerError(`Private live publication failed (HTTP ${response.status}).`);
}

export async function reconcile({
  tokenFile = DEFAULT_TOKEN_FILE,
  stateFile = DEFAULT_STATE_FILE,
  publishUrl = process.env.YOUTUBE_LIVE_PUBLISH_URL ?? "",
  publishToken = process.env.YOUTUBE_LIVE_PUBLISH_TOKEN ?? "",
} = {}) {
  const youtube = new YouTubeClient(tokenFile);
  let state;
  try {
    state = await readPrivateJson(stateFile, "YouTube live state");
  } catch (error) {
    if (!error.message.includes("does not exist")) throw error;
    state = {};
  }
  let broadcast = await getOrCreateBroadcast(youtube, state);
  const stream = await getOrCreateStream(youtube, state, broadcast);
  if (broadcast.contentDetails?.boundStreamId !== stream.id) {
    broadcast = await youtube.bind(broadcast.id, stream.id);
  }
  const next = { broadcastId: broadcast.id, streamId: stream.id, videoId: broadcast.id };
  await writePrivateJson(stateFile, next);
  const obs = await configureAndStartObs(stream);
  if (!obs.started) {
    console.log(`Waiting to stream: ${obs.reason}.`);
    return { ...next, lifecycleStatus: broadcast.status?.lifeCycleStatus, obsStarted: false };
  }
  const activeStream = await waitForStreamActive(youtube, stream.id);
  if (broadcast.status?.lifeCycleStatus !== "live") broadcast = await youtube.transition(broadcast.id);
  const lifecycleStatus = broadcast.status?.lifeCycleStatus ?? "created";
  await publishLive({
    videoId: broadcast.id, broadcastId: broadcast.id, lifecycleStatus,
    url: publishUrl, token: publishToken,
  });
  console.log(`YouTube broadcast ${broadcast.id} is ${lifecycleStatus}; stream is ${activeStream.status?.streamStatus}.`);
  return { ...next, lifecycleStatus, obsStarted: true };
}

export async function run() {
  const args = new Set(process.argv.slice(2));
  const clientFile = process.env.YOUTUBE_OAUTH_CLIENT_FILE ?? DEFAULT_CLIENT_FILE;
  const tokenFile = process.env.YOUTUBE_OAUTH_TOKEN_FILE ?? DEFAULT_TOKEN_FILE;
  const stateFile = process.env.YOUTUBE_LIVE_STATE_FILE ?? DEFAULT_STATE_FILE;
  if (args.has("authorize")) {
    await authorize(clientFile, tokenFile);
    return;
  }
  const stop = new AbortController();
  let lastStartAttempt = 0;
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stop.abort());
  while (!stop.signal.aborted) {
    let waitingForCapture = false;
    try {
      const result = await reconcile({
        tokenFile, stateFile,
        publishUrl: process.env.YOUTUBE_LIVE_PUBLISH_URL,
        publishToken: process.env.YOUTUBE_LIVE_PUBLISH_TOKEN,
      });
      if (result.obsStarted) lastStartAttempt = 0;
      else waitingForCapture = true;
    } catch (error) {
      if (Date.now() - lastStartAttempt > START_RETRY_MS) {
        console.error(`Broadcast recovery failed: ${error.message}`);
        lastStartAttempt = Date.now();
      }
    }
    try {
      await delay(args.has("--once") ? 0 : waitingForCapture ? 15_000 : POLL_MS, undefined, {
        signal: stop.signal,
      });
    } catch (error) {
      if (stop.signal.aborted) break;
      throw error;
    }
    if (args.has("--once")) break;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((error) => {
    console.error(`YouTube recovery failed: ${error.message}`);
    process.exitCode = 1;
  });
}
