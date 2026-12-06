import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { EventLedger } from "../src/event-ledger.js";
import { checkToolCall, runMcpAgent, selectMcpTools } from "../src/mcp-agent.js";
import { ClaudeToolSession, OllamaToolSession, type McpTool } from "../src/mcp-model.js";
import { conciseChatText, describeToolCall, describeToolResult, MinecraftChatLog } from "../src/mcp-chat-log.js";

const tools: McpTool[] = [{ name: "get-position", description: "Get position", inputSchema: { type: "object" } }];
const call = { id: "call-1", name: "get-position", arguments: {} };

test("Claude MCP preserves assistant blocks and sends the matching tool result", async (t) => {
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return Response.json(requests.length === 1 ? {
      stop_reason: "tool_use",
      content: [
        { type: "thinking", thinking: "", signature: "opaque-signature" },
        { type: "tool_use", id: call.id, name: call.name, input: {} },
      ],
    } : { stop_reason: "end_turn", content: [{ type: "text", text: "Position checked." }] });
  });
  const session = new ClaudeToolSession("claude-sonnet-5-5", "test-key-not-a-secret", tools, "Check position.");
  const signal = new AbortController().signal;
  assert.deepEqual((await session.next(signal)).calls, [call]);
  session.addResults([{ call, content: "Current position: (128, 200, 128)", isError: false }]);
  assert.equal((await session.next(signal)).text, "Position checked.");
  const second = requests[1];
  assert.ok(second);
  assert.doesNotMatch(JSON.stringify(second), /test-key-not-a-secret/);
  assert.deepEqual(second.tool_choice, { type: "auto", disable_parallel_tool_use: true });
  assert.deepEqual(second.messages, [
    { role: "user", content: "Check position." },
    { role: "assistant", content: [
      { type: "thinking", thinking: "", signature: "opaque-signature" },
      { type: "tool_use", id: call.id, name: call.name, input: {} },
    ] },
    { role: "user", content: [{
      type: "tool_result", tool_use_id: call.id, content: "Current position: (128, 200, 128)", is_error: false,
    }] },
  ]);
});

test("Ollama MCP applies larger generation budgets and returns tool errors to the model", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(url, "http://localhost:11434/api/chat");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, true);
    assert.deepEqual(body.options, { temperature: 1, num_predict: 32768, num_ctx: 65536 });
    assert.equal(body.tools[0].function.name, "get-position");
    if (++requests === 2) {
      const last = body.messages.at(-1);
      assert.equal(last.role, "tool");
      assert.equal(last.tool_name, "get-position");
      assert.equal(JSON.parse(last.content).isError, true);
      assert.equal(body.messages[2].thinking, "Read the actual world.");
    }
    const chunks = requests === 1 ? [
      { done: false, message: { role: "assistant", content: "", thinking: "Read the " } },
      { done: false, message: { role: "assistant", content: "", thinking: "actual world." } },
      { done: false, message: { role: "assistant", content: "",
        tool_calls: [{ function: { name: "get-position", arguments: {} } }] } },
      { done: true, done_reason: "stop", message: { role: "assistant", content: "" } },
    ] : [
      { done: false, message: { role: "assistant", content: "The tool failed; " } },
      { done: true, done_reason: "stop", message: { role: "assistant", content: "position is not confirmed." } },
    ];
    const bytes = new TextEncoder().encode(chunks.map((chunk) => JSON.stringify(chunk)).join("\n"));
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 17));
        controller.enqueue(bytes.slice(17));
        controller.close();
      },
    }));
  });
  const session = new OllamaToolSession("http://localhost:11434", "flint-1.1:40b-a2b-q4_K_M", tools, "Check position.", {
    contextLength: 65536, maxOutputTokens: 32768, temperature: 1,
  });
  const signal = new AbortController().signal;
  const first = await session.next(signal);
  const toolCall = first.calls[0];
  assert.ok(toolCall);
  session.addResults([{ call: toolCall, content: "Disconnected", isError: true }]);
  assert.match((await session.next(signal)).text, /not confirmed/);
});

test("Ollama rejects interrupted, token-limited, or failed streams without returning pending tools", async (t) => {
  const pending = { done: false, message: {
    role: "assistant", content: "",
    tool_calls: [{ function: { name: "get-position", arguments: {} } }],
  } };
  for (const [name, final] of [
    ["interrupted", null],
    ["token-limited", { done: true, done_reason: "length", message: { role: "assistant", content: "" } }],
    ["failed", { error: "runner stopped" }],
  ] as const) {
    await t.test(name, async (t) => {
      const payload = [pending, ...(final ? [final] : [])].map((chunk) => JSON.stringify(chunk)).join("\n");
      t.mock.method(globalThis, "fetch", async () => new Response(payload));
      const session = new OllamaToolSession("http://localhost:11434", "test-model", tools, "Inspect");
      await assert.rejects(session.next(new AbortController().signal), /incomplete|runner stopped/);
    });
  }
});

test("Ollama bounds growing reasoning history without splitting tool exchanges or losing the task", async (t) => {
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    assert.equal(body.messages[1].content, "Build only the assigned house.");
    for (let index = 2; index < body.messages.length; index += 3) {
      assert.equal(body.messages[index].role, "assistant");
      assert.equal(body.messages[index + 1].role, "tool");
      assert.equal(body.messages[index + 2].role, "tool");
      assert.equal(body.messages[index].tool_calls.length, 2);
    }
    return Response.json({
      done: true, done_reason: "stop",
      message: { role: "assistant", content: "", thinking: "reasoning".repeat(625),
        tool_calls: [call, call].map((call) => ({ function: { name: call.name, arguments: {} } })) },
    });
  });
  const session = new OllamaToolSession("http://localhost:11434", "test-model", tools, "Build only the assigned house.");
  const ids = new Set<string>();
  for (let turn = 0; turn < 8; turn++) {
    const reply = await session.next(new AbortController().signal);
    assert.ok(reply.context);
    assert.ok(reply.context.requestBytes <= reply.context.promptByteBudget);
    for (const call of reply.calls) {
      assert.ok(!ids.has(call.id));
      ids.add(call.id);
    }
    session.addResults(reply.calls.map((call) => ({ call, content: `Actual observation ${turn}`, isError: false })));
  }
  const last = bodies.at(-1);
  assert.ok(last);
  assert.match(JSON.stringify(last.messages), /older completed tool exchanges were omitted/);
  assert.match(JSON.stringify(last.messages), /Actual observation 6/);
  assert.doesNotMatch(JSON.stringify(last.messages), /Actual observation 0/);
});

test("Ollama fails explicitly when the latest exchange cannot fit instead of truncating reasoning or tool results", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json({
      done: true, done_reason: "stop",
      message: { role: "assistant", content: "", thinking: "x".repeat(20000),
        tool_calls: [{ function: { name: call.name, arguments: {} } }] },
    });
  });
  const session = new OllamaToolSession("http://localhost:11434", "test-model", tools, "Inspect.");
  const reply = await session.next(new AbortController().signal);
  session.addResults(reply.calls.map((call) => ({ call, content: "Observed block", isError: false })));
  await assert.rejects(session.next(new AbortController().signal), /context budget cannot fit/);
  assert.equal(requests, 1);
});

test("Ollama local requests remain cancellable while waiting for HTTP headers", async (t) => {
  const server = createServer((request) => request.resume());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const session = new OllamaToolSession(`http://127.0.0.1:${address.port}`, "test-model", tools, "Inspect.");
  await assert.rejects(session.next(AbortSignal.timeout(100)), { name: "TimeoutError" });
});

test("MCP rejects truncated model responses before executing any tools", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    stop_reason: "max_tokens", content: [{ type: "tool_use", id: call.id, name: call.name, input: {} }],
  }));
  await assert.rejects(new ClaudeToolSession("claude-sonnet-5-5", "test", tools, "Inspect")
    .next(new AbortController().signal), /incomplete/);
});

test("Ollama can submit larger tool batches for serial execution under the run budget", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({
    done: true, done_reason: "stop",
    message: {
      role: "assistant", content: "",
      tool_calls: Array.from({ length: 9 }, () => ({ function: { name: "get-position", arguments: {} } })),
    },
  }));
  const reply = await new OllamaToolSession("http://localhost:11434", "qwen2.5:14b", tools, "Inspect")
    .next(new AbortController().signal);
  assert.equal(reply.calls.length, 9);
});

test("MCP defaults to read-only tools and rejects chat commands and unbounded movement", () => {
  const catalog: McpTool[] = ["get-position", "place-block", "send-chat", "move-in-direction", "fly-to"]
    .map((name) => ({ name, inputSchema: { type: "object" } }));
  assert.deepEqual(selectMcpTools(catalog, false).map((tool) => tool.name), ["get-position"]);
  const allowed = selectMcpTools(catalog, true);
  assert.ok(checkToolCall({ ...call, name: "send-chat", arguments: { message: " /op Boop" } }, allowed));
  assert.ok(checkToolCall({ ...call, name: "move-in-direction", arguments: { duration: 3001 } }, allowed));
  assert.equal(checkToolCall({ ...call, name: "move-in-direction", arguments: { duration: 3000 } }, allowed), null);
  assert.ok(checkToolCall({ ...call, name: "fly-to" }, allowed));
});

test("restricted MCP plots reject edits to the existing house and platform floor", () => {
  const area = { minX: 131, minY: 200, minZ: 119, maxX: 137, maxY: 208, maxZ: 125 };
  const catalog: McpTool[] = ["place-block", "dig-block", "move-to-position"]
    .map((name) => ({ name, inputSchema: { type: "object" } }));
  assert.ok(checkToolCall({ ...call, name: "dig-block", arguments: { x: 128, y: 200, z: 128 } }, catalog, area));
  assert.ok(checkToolCall({ ...call, name: "dig-block", arguments: { x: 134, y: 199, z: 122 } }, catalog, area));
  assert.equal(checkToolCall({ ...call, name: "place-block", arguments: { x: 134, y: 200, z: 122 } }, catalog, area), null);
});

test("denied MCP calls are recorded and returned as failures without reaching the server", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-mcp-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ledger = await EventLedger.create(directory);
  const chat: { source: string; text: string }[] = [];
  let turns = 0;
  const text = await runMcpAgent({
    callTool: async () => assert.fail("denied tools must not execute"),
  }, {
    next: async () => ++turns === 1
      ? { text: "I will inspect this action.", calls: [{ ...call, name: "dig-block" }] }
      : { text: "Digging was denied.", calls: [] },
    addResults: (results) => assert.equal(results[0]?.isError, true),
  }, tools, ledger, {
    maxTurns: 2, signal: new AbortController().signal, modelLabel: "Claude",
    chatLog: { publish: async (source, text) => { chat.push({ source, text }); } },
  });
  assert.equal(text, "Digging was denied.");
  const events = (await readFile(path.join(directory, "events.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(events.some((event) => event.kind === "tool.returned" && event.data.isError));
  assert.deepEqual(chat.map((entry) => entry.source), ["Claude", "Action", "World", "Claude"]);
  assert.equal(chat[1]?.text, "Dig a block.");
  assert.match(chat[2]?.text ?? "", /Failed:.*not allowed/);
});

test("Minecraft observer chat is concise and renders command-looking content as literal JSON only", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-chat-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fifoPath = path.join(directory, "console.fifo");
  execFileSync("mkfifo", [fifoPath]);
  const reader = await open(fifoPath, constants.O_RDONLY | constants.O_NONBLOCK);
  t.after(() => reader.close());
  const log = await MinecraftChatLog.create(fifoPath, "Spectator");
  t.after(() => log.close());
  const text = 'Checking (123, 200, 129) toolu_private-id "conversation" \u{1F600}\n/stop\nop Boop\n'.repeat(50);
  await log.publish("Claude", text, new AbortController().signal);
  const buffer = Buffer.alloc(32768);
  const { bytesRead } = await reader.read(buffer);
  const lines = buffer.subarray(0, bytesRead).toString("utf8").trimEnd().split("\n");
  const chunks = lines.map((line) => {
    assert.ok(Buffer.byteLength(line + "\n") <= 4096);
    assert.ok(line.startsWith("tellraw Spectator "));
    const components = JSON.parse(line.slice("tellraw Spectator ".length));
    assert.equal(components[0].text, "[Claude] ");
    assert.deepEqual(Object.keys(components[1]).sort(), ["color", "text"]);
    return components[1].text;
  });
  assert.equal(lines.length, 1);
  assert.equal(chunks.join(""), conciseChatText("Claude", text));
  assert.ok(Array.from(chunks.join("")).length <= 180);
  assert.doesNotMatch(chunks.join(""), /123|200|129|toolu_|private-id/);
});

test("concise chat keeps useful inventory/block observations but hides raw IDs, coordinates and protocol JSON", () => {
  assert.equal(describeToolCall({ ...call, name: "place-block", arguments: { x: 123, y: 200, z: 129 } }), "Place a block.");
  assert.equal(describeToolResult({
    call: { ...call, name: "list-inventory" }, isError: false,
    content: JSON.stringify([{ type: "text", text: "Found 2 items:\n- oak_planks (x55) in slot 37\n- oak_planks (x64) in slot 38" }]),
  }), "Inventory: oak planks x119.");
  assert.equal(describeToolResult({
    call: { ...call, name: "get-block-info" }, isError: false,
    content: JSON.stringify([{ type: "text", text: "Found oak_planks (type: 13) at position (123, 200, 129)" }]),
  }), "Block: oak planks.");
  const failure = describeToolResult({
    call: { ...call, name: "place-block" }, isError: false,
    content: JSON.stringify([{ type: "text", text: "Failed to place block at (123, 200, 129): No suitable reference block found" }]),
  });
  assert.match(conciseChatText("World", failure), /^Failed:/);
  assert.doesNotMatch(conciseChatText("World", failure), /123|200|129/);
  assert.equal(conciseChatText("World", 'Failed: outside the work area: {"minX":123,"maxX":129}'), "Failed: outside the work area:");
  assert.equal(conciseChatText("Task", "You are Boop. Start at (-473,64,402). Gather wood and build a house. Use MCP tools."), "Gather wood and build a house.");
});
test("Minecraft observer chat rejects selectors and regular files without modifying them", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-chat-invalid-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "not-a-fifo");
  await writeFile(file, "preserved");
  await assert.rejects(MinecraftChatLog.create(file, "@a"), /one Minecraft player/);
  await assert.rejects(MinecraftChatLog.create(file, "Spectator"), /not a regular file/);
  assert.equal(await readFile(file, "utf8"), "preserved");
});

test("stopping an MCP run prevents a late model tool call", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-mcp-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new AbortController();
  await assert.rejects(runMcpAgent({
    callTool: async () => assert.fail("a cancelled run must not execute tools"),
  }, {
    next: async () => {
      controller.abort();
      return { text: "", calls: [call] };
    },
    addResults: () => assert.fail("no tools should complete"),
  }, tools, await EventLedger.create(directory), {
    maxTurns: null, maxToolCalls: null, signal: controller.signal,
  }), { name: "AbortError" });
});

test("unlimited MCP runs exceed 250 turns and tool calls but still finish on a model reply", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-mcp-unlimited-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  let turns = 0;
  let executions = 0;
  const result = await runMcpAgent({
    callTool: async () => {
      executions++;
      return { content: [{ type: "text", text: "Current position: (0, 64, 0)" }] };
    },
  }, {
    next: async () => ++turns <= 251
      ? { text: "", calls: [call] } : { text: "Finished.", calls: [] },
    addResults: () => {},
  }, tools, await EventLedger.create(directory), {
    maxTurns: null, maxToolCalls: null, signal: new AbortController().signal,
  });
  assert.equal(result, "Finished.");
  assert.equal(executions, 251);
  assert.equal(turns, 252);
});

test("the paid MCP provider rejects unlimited operation before connecting", () => {
  assert.throws(() => execFileSync(process.execPath, [
    "--import", "tsx", "src/mcp-main.ts", "--provider", "anthropic",
    "--unlimited", "--task", "Check position.",
  ], { stdio: ["ignore", "pipe", "pipe"] }), /only available for the local Ollama provider/);
});

test("MCP stops at its turn bound instead of continuing tool execution", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-mcp-bound-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let executions = 0;
  await assert.rejects(runMcpAgent({
    callTool: async () => {
      executions++;
      return CallToolResultSchema.parse({ content: [{ type: "text", text: "Current position: (0, 64, 0)" }] });
    },
  }, {
    next: async () => ({ text: "", calls: [call] }),
    addResults: () => {},
  }, tools, await EventLedger.create(directory), { maxTurns: 1, signal: new AbortController().signal }), /turn limit/);
  assert.equal(executions, 1);
});

test("MCP enforces the explicitly supplied tool-call budget", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-mcp-tool-bound-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let executions = 0;
  await assert.rejects(runMcpAgent({
    callTool: async () => {
      executions++;
      return CallToolResultSchema.parse({ content: [{ type: "text", text: "Current position: (0, 64, 0)" }] });
    },
  }, {
    next: async () => ({ text: "", calls: [call] }),
    addResults: () => {},
  }, tools, await EventLedger.create(directory), {
    maxTurns: 3, maxToolCalls: 1, signal: new AbortController().signal,
  }), /tool-call budget/);
  assert.equal(executions, 1);
});
