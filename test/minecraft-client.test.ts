import assert from "node:assert/strict";
import test from "node:test";
import { executeMovement, observeNearbyBlocks } from "../src/minecraft-client.js";
import { observationSchema } from "../src/types.js";

test("jumping movement presses and releases both controls", async () => {
  const controls: [string, boolean][] = [];
  await executeMovement({
    setControlState: (control, enabled) => { controls.push([control, enabled]); },
  }, { type: "move", direction: "forward", seconds: 0.1, jump: true });
  assert.deepEqual(controls, [
    ["forward", true], ["jump", true], ["forward", false], ["jump", false],
  ]);
});

test("ordinary movement does not enable jump", async () => {
  const controls: [string, boolean][] = [];
  await executeMovement({
    setControlState: (control, enabled) => { controls.push([control, enabled]); },
  }, { type: "move", direction: "left", seconds: 0.1 });
  assert.deepEqual(controls, [["left", true], ["left", false]]);
});

test("observes collision shapes, hazards, and unknown blocks in movement directions", () => {
  const position = { x: 10.5, y: 64, z: 20.5 };
  const blocks = new Map([
    ["10,64,19", { name: "oak_fence", shapes: [[0, 0, 0, 1, 1.5, 1]] }],
    ["11,63,20", { name: "water", shapes: [] }],
  ]);
  const observations = observeNearbyBlocks(position, 0, (x, y, z) => {
    if (x === 11 && y === 65 && z === 20) return null;
    return blocks.get(`${x},${y},${z}`) ?? { name: "air", shapes: [] };
  });

  const forward = observations.forward.find((column) => column.x === 10 && column.z === 19);
  assert.deepEqual(forward?.feet, { name: "oak_fence", collidable: true });

  const right = observations.right.find((column) => column.x === 11 && column.z === 20);
  assert.deepEqual(right?.below, { name: "water", collidable: false });
  assert.equal(right?.head, null);
  assert.deepEqual(right?.feet, { name: "air", collidable: false });

  assert.doesNotThrow(() => observationSchema.parse({
    position, health: 20, food: 20, inventory: [], nearbyEntities: [],
    nearbyBlocks: observations, lastMovement: null, timeOfDay: 0, weather: "clear",
  }));
});

test("rotates movement directions with yaw and samples the bot's width", () => {
  const observations = observeNearbyBlocks(
    { x: 0.95, y: 64, z: 0.5 },
    Math.PI / 2,
    () => ({ name: "air", shapes: [] }),
  );
  assert.ok(observations.forward.some(({ x, z }) => x === -1 && z === 0));
  assert.ok(observations.right.some(({ x, z }) => x === 0 && z === -1));
  assert.ok(observations.right.some(({ x, z }) => x === 1 && z === -1));
  for (const columns of Object.values(observations)) {
    assert.equal(new Set(columns.map(({ x, z }) => `${x},${z}`)).size, columns.length);
  }
});
