import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { MemoryStore } from "../src/memory-store.js";
import type { Observation } from "../src/types.js";

const observation: Observation = {
  position: { x: 0, y: 64, z: 0 },
  health: 20,
  food: 20,
  inventory: [{ name: "oak_log", count: 2 }],
  nearbyEntities: [{ name: "wolf", distance: 4 }],
  nearbyBlocks: { forward: [], back: [], left: [], right: [] },
  lastMovement: null,
  timeOfDay: 1000,
  weather: "clear",
};

test("memory is persisted and isolated by character", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-memory-"));
  const first = await MemoryStore.create(directory);
  await first.remember("Boop", "The wolf near the oak_log felt friendly.", 0.8, "event-1");
  await first.remember("Gorp", "The cave sounded dangerous.", 0.9, "event-2");

  const reopened = await MemoryStore.create(directory);
  const results = await reopened.retrieve("Boop", observation);

  assert.equal(results.length, 1);
  assert.equal(results[0]?.memory.character, "Boop");
  assert.match(results[0]?.memory.text ?? "", /wolf/);
});
