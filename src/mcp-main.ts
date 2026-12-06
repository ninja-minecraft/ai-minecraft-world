import "dotenv/config";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { EventLedger } from "./event-ledger.js";
import { runMcpAgent, selectMcpTools } from "./mcp-agent.js";
import { ClaudeToolSession, OllamaToolSession } from "./mcp-model.js";
import { MinecraftChatLog } from "./mcp-chat-log.js";

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      provider: { type: "string", default: "anthropic" },
      model: { type: "string" },
      task: { type: "string" },
      "max-turns": { type: "string", default: "6" },
      "max-tool-calls": { type: "string", default: "24" },
      "work-area": { type: "string" },
      "context-length": { type: "string", default: "16384" },
      "max-output-tokens": { type: "string", default: "2048" },
      temperature: { type: "string", default: "0.2" },
      "timeout-seconds": { type: "string", default: "120" },
      unlimited: { type: "boolean", default: false },
      "allow-actions": { type: "boolean", default: false },
      "list-tools": { type: "boolean", default: false },
      "chat-log-player": { type: "string", default: process.env.MINECRAFT_CHAT_LOG_PLAYER },
      "chat-log-fifo": { type: "string" },
    },
  });
  const options = z.object({
    provider: z.enum(["anthropic", "ollama"]),
    model: z.string().min(1).optional(),
    task: z.string().trim().min(1).max(4000).optional(),
    "max-turns": z.coerce.number().int().min(1).max(250),
    "max-tool-calls": z.coerce.number().int().min(1).max(250),
    "work-area": z.string().regex(/^-?\d+,-?\d+,-?\d+,-?\d+,-?\d+,-?\d+$/)
      .transform((value) => value.split(",").map(Number))
      .pipe(z.tuple([z.int(), z.int(), z.int(), z.int(), z.int(), z.int()]))
      .refine(([minX, minY, minZ, maxX, maxY, maxZ]) => minX <= maxX && minY <= maxY && minZ <= maxZ,
        "Work-area minimums must not exceed maximums.")
      .transform(([minX, minY, minZ, maxX, maxY, maxZ]) => ({ minX, minY, minZ, maxX, maxY, maxZ }))
      .optional(),
    "context-length": z.coerce.number().int().min(2048).max(131072),
    "max-output-tokens": z.coerce.number().int().min(128).max(65536),
    temperature: z.coerce.number().min(0).max(2),
    "timeout-seconds": z.coerce.number().int().min(1).max(7200),
    unlimited: z.boolean(),
    "allow-actions": z.boolean(),
    "list-tools": z.boolean(),
    "chat-log-player": z.string().regex(/^[A-Za-z0-9_]{3,16}$/).optional(),
    "chat-log-fifo": z.string().min(1).optional(),
  }).refine((value) => !value.unlimited || value.provider === "ollama",
    "--unlimited is only available for the local Ollama provider.")
    .refine((value) => value.provider !== "ollama"
    || value["max-output-tokens"] < value["context-length"],
  "Local output tokens must be fewer than context tokens to leave room for the prompt.").parse(values);
  if (options["chat-log-fifo"] && !options["chat-log-player"]) {
    throw new Error("--chat-log-fifo requires --chat-log-player.");
  }
  if (options["chat-log-player"]?.toLowerCase() === (process.env.MINECRAFT_USERNAME ?? "Boop").toLowerCase()) {
    throw new Error("Chat logs must target a separate spectator, not the controlled bot.");
  }
  if (!options["list-tools"] && !options.task) throw new Error("Supply --task with an explicit task.");
  if (!options["list-tools"] && options.provider === "anthropic" && !process.env.ANTHROPIC_API_KEY?.trim()) {
    throw new Error("ANTHROPIC_API_KEY is required; load the private credential environment file.");
  }
  const maxTurns = options.unlimited ? null : options["max-turns"];
  const maxToolCalls = options.unlimited ? null : options["max-tool-calls"];
  const timeoutSeconds = options.unlimited ? null : options["timeout-seconds"];
  const controller = new AbortController();
  const signal = timeoutSeconds === null ? controller.signal
    : AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutSeconds * 1000)]);
  const stop = (): void => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const client = new Client({ name: "ai-minecraft-world", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      createRequire(import.meta.url).resolve("minecraft-mcp-server"),
      "--host", process.env.MINECRAFT_HOST ?? "127.0.0.1",
      "--port", process.env.MINECRAFT_PORT ?? "25565",
      "--username", process.env.MINECRAFT_USERNAME ?? "Boop",
    ],
    stderr: "inherit",
  });
  const ledger = await EventLedger.create(path.join(process.env.DATA_DIRECTORY ?? "./data", "mcp"));
  let chatLog: MinecraftChatLog | undefined;
  try {
    await client.connect(transport, { signal });
    let cursor: string | undefined;
    const catalog = [];
    do {
      const page = await client.listTools({ cursor }, { signal });
      catalog.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    const tools = selectMcpTools(catalog, options["allow-actions"]);
    if (!tools.length) throw new Error("Minecraft MCP server advertised no allowed tools.");
    if (options["list-tools"]) {
      console.log(JSON.stringify({ transport: "stdio", tools: tools.map((tool) => tool.name) }, null, 2));
      return;
    }
    for (let attempt = 0; ; attempt++) {
      const ready = CallToolResultSchema.parse(await client.callTool(
        { name: "get-position", arguments: {} }, undefined, { signal, timeout: 10000 },
      ));
      if (!ready.isError) break;
      if (attempt >= 39 || !JSON.stringify(ready.content).includes("Bot is connecting")) {
        throw new Error(`Minecraft is not ready: ${JSON.stringify(ready.content)}`);
      }
      await delay(250, undefined, { signal });
    }
    const task = z.string().parse(options.task);
    if (options["chat-log-player"]) {
      const fifoPath = options["chat-log-fifo"] ?? process.env.MINECRAFT_CONSOLE_FIFO;
      if (!fifoPath) throw new Error("Set --chat-log-fifo or MINECRAFT_CONSOLE_FIFO to the private Minecraft server console.");
      chatLog = await MinecraftChatLog.create(fifoPath, options["chat-log-player"]);
      await chatLog.publish("Task", task, signal);
    }
    const model = options.model ?? (options.provider === "anthropic"
      ? process.env.CLAUDE_MODEL ?? "claude-sonnet-5-5"
      : process.env.OLLAMA_MODEL ?? "qwen2.5:14b");
    const session = options.provider === "anthropic"
      ? new ClaudeToolSession(model, z.string().parse(process.env.ANTHROPIC_API_KEY), tools, task)
      : new OllamaToolSession(process.env.OLLAMA_URL ?? "http://127.0.0.1:11434", model, tools, task, {
        contextLength: options["context-length"],
        maxOutputTokens: options["max-output-tokens"],
        temperature: options.temperature,
      });
    await ledger.append("system.started", "Boop", {
      mode: "mcp", provider: options.provider, model, task,
      allowActions: options["allow-actions"], maxTurns,
      maxToolCalls,
      workArea: options["work-area"] ?? null,
      chatLogPlayer: options["chat-log-player"] ?? null,
      timeoutSeconds, tools: tools.map((tool) => tool.name),
      localGeneration: options.provider === "ollama" ? {
        contextLength: options["context-length"],
        maxOutputTokens: options["max-output-tokens"],
        temperature: options.temperature,
      } : null,
    });
    await runMcpAgent(client, session, tools, ledger, {
      maxTurns, maxToolCalls,
      workArea: options["work-area"], signal,
      chatLog, modelLabel: options.provider === "anthropic" ? "Claude" : "Ollama",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ledger.append("system.failed", "Boop", { message });
    if (chatLog) {
      try {
        await chatLog.publish("Run error", message, AbortSignal.timeout(1000));
      } catch (chatError) {
        console.error("Failed to mirror the run error to spectator chat:", chatError);
      }
    }
    throw error;
  } finally {
    try {
      await client.close();
    } finally {
      try {
        await chatLog?.close();
      } finally {
        process.removeListener("SIGTERM", stop);
        process.removeListener("SIGINT", stop);
      }
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
