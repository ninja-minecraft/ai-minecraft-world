import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { EventLedger } from "../src/event-ledger.js";
import { ClaudeVisionPlanner } from "../src/claude-vision-planner.js";
import { MemoryStore } from "../src/memory-store.js";
import type { Decision, EventRecord } from "../src/types.js";
import { findGameWindow } from "../src/vision-capture.js";
import { VisionLoop } from "../src/vision-loop.js";
import { VisionPlanner } from "../src/vision-planner.js";

const decision: Decision = {
  summary: "There are trees nearby.",
  intention: "Look around.",
  action: { type: "look", direction: "left" },
  memory: { text: "Trees are visible.", importance: 0.5 },
};

test("Claude sends only the game image and task context and validates its decision tool", async (t) => {
  const image = Buffer.from("game frame");
  const task = "Build a small house using supplied materials.";
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), "https://api.anthropic.com/v1/messages");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "claude-sonnet-5-5");
    assert.equal(new Headers(init?.headers).get("x-api-key"), "test-key-not-a-secret");
    assert.equal(body.messages[0].content[0].source.data, image.toString("base64"));
    const prompt = body.messages[0].content[1].text;
    assert.ok(prompt.includes(task));
    assert.doesNotMatch(prompt, /nearbyBlocks|horizontalDistance|Retrieved memories|private instinct/);
    assert.equal(body.thinking.type, "between_tools");
    assert.equal(body.tool_choice.type, "auto");
    assert.equal(body.tool_choice.disable_parallel_tool_use, true);
    assert.equal(body.tools[0].name, "submit_decision");
    assert.match(prompt, /calling submit_decision exactly once/);
    return Response.json({
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "submit_decision", input: decision }],
    });
  });
  const result = await new ClaudeVisionPlanner("claude-sonnet-5-5", "test-key-not-a-secret")
    .decide("Boop", "private instinct", image, [], [], task);
  assert.deepEqual(result, decision);
});

test("Claude rejects incomplete or invalid decisions rather than executing a fallback", async (t) => {
  const tool = { type: "tool_use", name: "submit_decision", input: decision };
  const responses = [
    { stop_reason: "max_tokens", content: [] },
    { stop_reason: "refusal", content: [] },
    { stop_reason: "tool_use", content: [] },
    { stop_reason: "tool_use", content: [tool, tool] },
    { stop_reason: "tool_use", content: [{ ...tool, name: "other_tool" }] },
    {
      stop_reason: "tool_use", content: [{
        type: "tool_use", name: "submit_decision",
        input: { ...decision, action: { type: "move", direction: "forward", seconds: 100 } },
      }],
    },
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json(responses.shift()));
  const planner = new ClaudeVisionPlanner("claude-sonnet-5-5", "test-key-not-a-secret");
  while (responses.length) {
    await assert.rejects(planner.decide("Boop", "explore", Buffer.from("frame"), []));
  }
});

test("Claude cancels an in-flight HTTP request when the loop stops", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      assert.ok(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
  const pending = new ClaudeVisionPlanner("claude-sonnet-5-5", "test-key-not-a-secret")
    .decide("Boop", "explore", Buffer.from("frame"), [], [], undefined, false, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("Claude API failures do not expose response bodies or credentials", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    new Response("sensitive provider response", { status: 401 }));
  const planner = new ClaudeVisionPlanner("claude-sonnet-5-5", "test-key-not-a-secret");
  await assert.rejects(planner.decide("Boop", "explore", Buffer.from("frame"), []), (error: Error) => {
    assert.match(error.message, /HTTP 401/);
    assert.doesNotMatch(error.message, /sensitive provider response|test-key-not-a-secret/);
    return true;
  });
});

test("stopping vision aborts the provider and prevents a late decision from executing", async (t) => {
  t.mock.method(globalThis, "setInterval", () => assert.fail("a stopped loop must not start a timer"));
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-vision-stop-"));
  const ledger = await EventLedger.create(directory);
  const memories = await MemoryStore.create(directory);
  let release: ((value: Decision) => void) | undefined;
  let entered: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const result = new Promise<Decision>((resolve) => { release = resolve; });
  let providerSignal: AbortSignal | undefined;
  const loop = new VisionLoop(async () => Buffer.from("frame"), {
    decide: async (_character, _instinct, _image, _memories, _actions, _task, _failed, signal) => {
      providerSignal = signal;
      entered?.();
      return result;
    },
  }, {
    execute: async () => assert.fail("a stopped loop must not execute a late decision"),
  }, memories, ledger, {
    character: "Boop", instinct: "explore", intervalMs: 10000, dryRun: false, task: "Build a house",
  });
  const started = loop.start();
  await ready;
  loop.stop();
  assert.equal(providerSignal?.aborted, true);
  release?.(decision);
  await started;
  const events = (await readFile(path.join(directory, "events.jsonl"), "utf8"))
    .trim().split("\n").map((line): EventRecord => JSON.parse(line));
  assert.ok(!events.some((event) => event.kind === "action.completed"));
});

test("window capture rejects missing or ambiguous Minecraft windows", () => {
  const game = '  0x1400007 "Minecraft 1.21.4 - Multiplayer (3rd-party Server)": ("Minecraft 1.21.4" "Minecraft 1.21.4")';
  const frame = '  0x600196 "Minecraft 1.21.4 - Multiplayer (3rd-party Server)": ("mutter-x11-frames" "mutter-x11-frames")';
  const fabric = game.replaceAll("Minecraft ", "Minecraft* ");
  assert.equal(findGameWindow(`${frame}\n${game}`), "0x1400007");
  assert.equal(findGameWindow(fabric), "0x1400007");
  assert.throws(() => findGameWindow(frame), /found 0/);
  assert.throws(() => findGameWindow(`${game}\n${game}`), /found 2/);
  assert.throws(() => findGameWindow(`${game}\n${fabric}`), /found 2/);
});

test("vision planner sends the image without game-data observations", async () => {
  const requests: Record<string, unknown>[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/api/ps")) {
      return Response.json({ models: [{ name: "vision", size: 100, size_vram: 100 }] });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push(body);
    return Response.json(body.images ? { response: JSON.stringify(decision) } : {});
  });
  try {
    const image = Buffer.from("game frame");
    const result = await new VisionPlanner("http://localhost:11434", "vision")
      .decide("Boop", "explore", image, []);
    assert.deepEqual(result, decision);
    const request = requests.find((entry) => entry.images);
    assert.deepEqual(request?.images, [image.toString("base64")]);
    assert.equal(typeof request?.prompt, "string");
    assert.equal((request?.format as { type?: string })?.type, "object");
    assert.doesNotMatch(String(request?.prompt), /nearbyBlocks|horizontalDistance|position/);
    assert.match(String(request?.prompt), /avoid repeating recent actions/i);
  } finally {
    fetchMock.mock.restore();
  }
});

test("vision planner retries malformed model JSON before returning a decision", async () => {
  let imageRequests = 0;
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/api/ps")) {
      return Response.json({ models: [{ name: "vision", size: 100, size_vram: 100 }] });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (!body.images) return Response.json({});
    imageRequests++;
    return Response.json({
      response: imageRequests === 1 ? "{\"summary\":" : JSON.stringify(decision),
    });
  });
  try {
    const result = await new VisionPlanner("http://localhost:11434", "vision")
      .decide("Boop", "explore", Buffer.from("game frame"), []);
    assert.deepEqual(result, decision);
    assert.equal(imageRequests, 2);
  } finally {
    fetchMock.mock.restore();
  }
});

test("vision planner refuses to send an image when the model is not fully on GPU", async () => {
  let imageSent = false;
  const fetchMock = mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/api/ps")) {
      return Response.json({ models: [{ name: "vision", size: 100, size_vram: 99 }] });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    imageSent ||= Boolean(body.images);
    return Response.json({});
  });
  try {
    await assert.rejects(
      new VisionPlanner("http://localhost:11434", "vision").decide("Boop", "explore", Buffer.from("frame"), []),
      /not fully loaded on GPU/,
    );
    assert.equal(imageSent, false);
  } finally {
    fetchMock.mock.restore();
  }
});

test("vision dry run records decisions but never turns them into memories", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-vision-"));
  const ledger = await EventLedger.create(directory);
  const memories = await MemoryStore.create(directory);
  const image = Buffer.from("frame");
  const loop = new VisionLoop(async () => image, {
    decide: async (_character, _instinct, received) => {
      assert.deepEqual(received, image);
      return decision;
    },
  }, {
    execute: async () => assert.fail("dry-run must not execute actions"),
  }, memories, ledger, { character: "Boop", instinct: "explore", intervalMs: 10000, dryRun: true });
  await loop.start();
  loop.stop();
  const events = (await readFile(path.join(directory, "events.jsonl"), "utf8"))
    .trim().split("\n").map((line): EventRecord => JSON.parse(line));
  assert.ok(events.some((event) => event.kind === "decision.proposed"));
  assert.ok(events.some((event) => event.kind === "action.skipped"));
  assert.ok(events.some((event) => event.kind === "memory.skipped"));
  assert.equal(memories.getAll("Boop").length, 0);
  assert.ok(!JSON.stringify(events).includes(image.toString("base64")));
});

test("live vision executes its image-based action and stores its isolated memory", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-vision-live-"));
  const ledger = await EventLedger.create(directory);
  const memories = await MemoryStore.create(directory);
  const executed: Decision["action"][] = [];
  const loop = new VisionLoop(async () => Buffer.from("frame"), {
    decide: async () => decision,
  }, {
    execute: async (action) => { executed.push(action); },
  }, memories, ledger, {
    character: "Boop", instinct: "explore", intervalMs: 10000, dryRun: false,
  });

  await loop.start();
  loop.stop();
  const events = (await readFile(path.join(directory, "events.jsonl"), "utf8"))
    .trim().split("\n").map((line): EventRecord => JSON.parse(line));
  const observation = events.find((event) => event.kind === "world.observed");
  assert.deepEqual(executed, [decision.action]);
  assert.ok(events.some((event) => event.kind === "action.completed"));
  assert.ok(!events.some((event) => event.kind === "action.skipped"));
  assert.deepEqual(Object.keys(observation?.data as object).sort(), ["imageSha256", "mode"]);
  assert.equal(memories.getAll("Boop").length, 1);
});

test("assigned tasks pass the goal without retrieving or storing memories", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-task-"));
  const ledger = await EventLedger.create(directory);
  const memories = await MemoryStore.create(directory);
  t.mock.method(memories, "retrieve", async () => assert.fail("task mode must not retrieve memories"));
  t.mock.method(memories, "remember", async () => assert.fail("task mode must not store memories"));
  const task = "Build a small house using supplied oak planks.";
  const action: Decision["action"] = { type: "place", block: "oak_planks", yaw: 0, pitch: 60 };
  const executed: Decision["action"][] = [];
  const loop = new VisionLoop(async () => Buffer.from("frame"), {
    decide: async (_character, _instinct, _image, retrieved, _recent, assignedTask) => {
      assert.deepEqual(retrieved, []);
      assert.equal(assignedTask, task);
      return { ...decision, action };
    },
  }, {
    execute: async (value) => { executed.push(value); },
  }, memories, ledger, {
    character: "Boop", instinct: "explore", intervalMs: 10000, dryRun: false, task,
  });
  await loop.start();
  loop.stop();
  const events = (await readFile(path.join(directory, "events.jsonl"), "utf8"))
    .trim().split("\n").map((line): EventRecord => JSON.parse(line));
  assert.deepEqual(executed, [action]);
  assert.ok(!events.some((event) => event.kind === "memory.retrieved"));
  assert.ok(events.some((event) => event.kind === "memory.skipped"));
});

test("a failed action is not marked completed and its failure is supplied to the next decision", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-task-failed-"));
  const ledger = await EventLedger.create(directory);
  const memories = await MemoryStore.create(directory);
  t.mock.method(console, "error", () => {});
  const action: Decision["action"] = { type: "place", block: "oak_planks", yaw: 0, pitch: 60 };
  const failures: boolean[] = [];
  const loop = new VisionLoop(async () => Buffer.from("frame"), {
    decide: async (_character, _instinct, _image, _memories, recent, _task, failed) => {
      failures.push(Boolean(failed));
      if (failures.length === 2) assert.deepEqual(recent, [action]);
      return { ...decision, action };
    },
  }, {
    execute: async () => { throw new Error("Placement failed: no reachable face."); },
  }, memories, ledger, {
    character: "Boop", instinct: "explore", intervalMs: 10000, dryRun: false, task: "Build a house",
  });
  await loop.start();
  loop.stop();
  await loop.start();
  loop.stop();
  assert.deepEqual(failures, [false, true]);
  const events = (await readFile(path.join(directory, "events.jsonl"), "utf8"))
    .trim().split("\n").map((line): EventRecord => JSON.parse(line));
  assert.ok(!events.some((event) => event.kind === "action.completed"));
  assert.equal(events.filter((event) => event.kind === "system.failed").length, 2);
});
