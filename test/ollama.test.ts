import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { OllamaPlanner } from "../src/ollama.js";
import type { Observation } from "../src/types.js";

test("sends nearby obstacle observations to the planner", async () => {
  const observation: Observation = {
    position: { x: 0, y: 64, z: 0 },
    health: 20,
    food: 20,
    inventory: [],
    nearbyEntities: [],
    nearbyBlocks: {
      forward: [{
        x: 0, z: -1,
        below: { name: "grass_block", collidable: true },
        feet: { name: "stone", collidable: true },
        head: { name: "air", collidable: false },
      }],
      back: [], left: [], right: [],
    },
    lastMovement: null,
    timeOfDay: 0,
    weather: "clear",
  };
  let prompt = "";
  const fetchMock = mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { prompt: string };
    prompt = body.prompt;
    return new Response(JSON.stringify({
      response: JSON.stringify({
        summary: "A stone block is ahead.",
        intention: "Avoid the obstacle.",
        action: { type: "move", direction: "left", seconds: 1 },
        memory: null,
      }),
    }));
  });

  try {
    await new OllamaPlanner("http://localhost:11434", "test-model")
      .decide("Boop", "explore", observation, []);
    const observed = prompt.split("\n").find((line) => line.startsWith("Observation: "));
    assert.ok(observed);
    assert.deepEqual(JSON.parse(observed.slice("Observation: ".length)), observation);
  } finally {
    fetchMock.mock.restore();
  }
});
