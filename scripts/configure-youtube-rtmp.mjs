#!/usr/bin/env node
import { randomUUID } from "node:crypto";

const key = process.env.OBS_STREAM_KEY?.trim();
const server = process.env.OBS_STREAM_SERVER?.trim() || "rtmp://a.rtmp.youtube.com/live2";
if (!key || key.length < 16 || key.length > 512 || !/^[A-Za-z0-9_-]+$/.test(key)) {
  throw new Error("OBS_STREAM_KEY is missing or invalid.");
}
if (!/^rtmps?:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]*$/.test(server)) {
  throw new Error("OBS_STREAM_SERVER is invalid.");
}

const socket = new WebSocket("ws://127.0.0.1:4455");
const pending = new Map();
const timer = setTimeout(() => {
  console.error("OBS WebSocket timed out.");
  process.exit(1);
}, 15000);

function request(requestType, requestData = {}) {
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const requestTimer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`${requestType} timed out.`));
    }, 10000);
    pending.set(requestId, { resolve, reject, requestTimer });
    socket.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
  });
}

socket.addEventListener("error", () => {
  clearTimeout(timer);
  console.error("OBS is unavailable on local WebSocket port 4455.");
  process.exitCode = 1;
});
socket.addEventListener("message", async (event) => {
  const message = JSON.parse(event.data);
  if (message.op === 0) {
    if (message.d.authentication) {
      console.error("OBS WebSocket authentication changed.");
      clearTimeout(timer);
      socket.close();
      process.exitCode = 1;
      return;
    }
    socket.send(JSON.stringify({ op: 1, d: { rpcVersion: 1 } }));
  } else if (message.op === 7) {
    const entry = pending.get(message.d.requestId);
    if (!entry) return;
    clearTimeout(entry.requestTimer);
    pending.delete(message.d.requestId);
    if (message.d.requestStatus.result) entry.resolve(message.d.responseData ?? {});
    else entry.reject(new Error(message.d.requestStatus.comment));
  } else if (message.op === 2) {
    try {
      await request("SetStreamServiceSettings", {
        streamServiceType: "rtmp_custom",
        streamServiceSettings: { server, key, use_auth: false },
      });
      const current = await request("GetStreamServiceSettings");
      const configured = current.streamServiceType === "rtmp_custom"
        && current.streamServiceSettings?.server === server
        && current.streamServiceSettings?.key === key;
      if (!configured) throw new Error("OBS did not retain custom RTMP settings.");
      console.log("OBS is configured for unattended YouTube custom RTMP.");
      clearTimeout(timer);
      socket.close();
    } catch (error) {
      console.error(`OBS configuration failed: ${error.message}`);
      clearTimeout(timer);
      socket.close();
      process.exitCode = 1;
    }
  }
});
