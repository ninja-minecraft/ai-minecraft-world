import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadReading, monthlyText } from "../scripts/obs-energy.mjs";

const reading = {
  month: "2026-12",
  reported_kwh: "0.200",
  updated_at: "2026-12-06T03:00:00+05:30",
  coverage: "received_events_only",
  full_month_total: false,
};

test("monthly OBS text is explicit about partial tracking", () => {
  const text = monthlyText(reading, new Date("2026-12-06T04:00:00+05:30"));
  assert.equal(text, "Rig energy consumption Dec 2026: 0.200 kWh");
});

test("monthly OBS text rejects an unverified full-month or missing number", () => {
  assert.throws(() => monthlyText({ ...reading, full_month_total: true }), /partial event coverage/);
  assert.throws(() => monthlyText({ ...reading, reported_kwh: null }), /reported_kwh/);
  assert.throws(() => monthlyText({ ...reading, updated_at: "invalid" }), /timestamp/);
});

test("monthly OBS text labels old readings stale by timestamp", () => {
  const text = monthlyText(reading, new Date("2026-12-07T04:00:00+05:30"));
  assert.equal(text, "Rig energy consumption Dec 2026: 0.200 kWh (stale)");
});

test("overlay keeps the last valid reading when the live snapshot is unavailable", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "boop-energy-overlay-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const snapshot = path.join(directory, "latest.json");
  const cache = path.join(directory, "cache.json");
  const now = new Date("2026-12-06T04:00:00+05:30");
  await writeFile(snapshot, JSON.stringify(reading));
  const first = await loadReading(snapshot, cache, now);
  assert.match(first, /0\.200 kWh/);
  assert.equal(JSON.parse(await readFile(cache, "utf8")).reported_kwh, "0.200");
  await writeFile(snapshot, "invalid");
  const fallback = await loadReading(snapshot, cache, new Date("2026-12-08T04:00:00+05:30"));
  assert.match(fallback, /0\.200 kWh/);
  assert.match(fallback, /\(stale\)$/);
});

