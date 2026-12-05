import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentLoop } from "../src/agent-loop.js";
import { EventLedger } from "../src/event-ledger.js";
import { MemoryStore } from "../src/memory-store.js";
import type { Decision, EventRecord, Observation } from "../src/types.js";

const move: Decision = {
  summary: "Try moving.",
  intention: "Explore.",
  action: { type: "move", direction: "forward", seconds: 1 },
  memory: { text: "Moved forward.", importance: 0.5 },
};

async function runMoves(distance: number, dryRun = false) {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-movement-"));
  const ledger = await EventLedger.create(directory);
  const memories = await MemoryStore.create(directory);
  const observations: Observation[] = [];
  let x = 0;
  const client = {
    observe: (): Observation => ({
      position: { x, y: 64, z: 0 },
      health: 20,
      food: 20,
      inventory: [],
      nearbyEntities: [],
      nearbyBlocks: { forward: [], back: [], left: [], right: [] },
      lastMovement: null,
      timeOfDay: 0,
      weather: "clear",
    }),
    execute: async () => { x += distance; },
  };
  const planner = {
    decide: async (_character: string, _instinct: string, observation: Observation) => {
      observations.push(observation);
      return move;
    },
  };
  const loop = new AgentLoop(client, planner, memories, ledger, {
    character: "Boop", instinct: "explore", dryRun, intervalMs: 10000,
  });

  await loop.start();
  loop.stop();
  await loop.start();
  loop.stop();
  const events = (await readFile(path.join(directory, "events.jsonl"), "utf8"))
    .trim().split("\n").map((line): EventRecord => JSON.parse(line));
  return { observations, memories, events };
}

test("reports no progress and does not remember a failed move", async () => {
  const { observations, memories, events } = await runMoves(0);
  assert.deepEqual(observations[1]?.lastMovement, {
    direction: "forward", horizontalDistance: 0, outcome: "no_progress",
  });
  assert.equal(memories.getAll("Boop").length, 0);
  assert.ok(events.some((event) => event.kind === "memory.skipped"));
  const completed = events.find((event) => event.kind === "action.completed");
  assert.deepEqual(completed?.data, {
    action: move.action,
    movement: { direction: "forward", horizontalDistance: 0, outcome: "no_progress" },
  });
});

test("reports real progress and retains memory after a successful move", async () => {
  const { observations, memories } = await runMoves(1);
  assert.deepEqual(observations[1]?.lastMovement, {
    direction: "forward", horizontalDistance: 1, outcome: "moved",
  });
  assert.equal(memories.getAll("Boop").length, 2);
});

test("does not turn dry-run moves into memories of completed movement", async () => {
  const { observations, memories, events } = await runMoves(1, true);
  assert.equal(observations[1]?.lastMovement, null);
  assert.equal(memories.getAll("Boop").length, 0);
  assert.ok(events.some((event) => event.kind === "action.skipped"));
  assert.ok(events.some((event) => event.kind === "memory.skipped"));
});
