import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { EventLedger } from "./event-ledger.js";
import type { McpTool, ToolCall, ToolResult, ToolSession } from "./mcp-model.js";
import { describeToolCall, describeToolResult, type McpChatLog } from "./mcp-chat-log.js";

export interface WorkArea {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

const readTools = new Set([
  "get-position", "list-inventory", "find-item", "get-block-info",
  "find-blocks", "find-entity", "detect-gamemode", "read-chat",
]);
const actionTools = new Set([
  "move-to-position", "move-in-direction", "look-at", "jump", "equip-item",
  "place-block", "dig-block", "send-chat", "craft-item", "smelt-item",
]);

export function selectMcpTools(tools: McpTool[], allowActions: boolean): McpTool[] {
  return tools.filter((tool) => readTools.has(tool.name) || (allowActions && actionTools.has(tool.name)));
}

export function checkToolCall(call: ToolCall, tools: McpTool[], area?: WorkArea): string | null {
  if (!tools.some((tool) => tool.name === call.name)) return `Tool is not allowed: ${call.name}`;
  if (area && ["place-block", "dig-block", "move-to-position"].includes(call.name)) {
    const { x, y, z } = call.arguments;
    if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number"
      || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return "Coordinate actions in a restricted work area require finite numeric x, y and z.";
    }
    if (Math.floor(x) < area.minX || Math.floor(x) > area.maxX
      || Math.floor(y) < area.minY || Math.floor(y) > area.maxY
      || Math.floor(z) < area.minZ || Math.floor(z) > area.maxZ) {
      return `Coordinate action is outside the assigned work area: ${JSON.stringify(area)}`;
    }
  }
  if (call.name === "send-chat") {
    const message = call.arguments.message;
    if (typeof message !== "string" || !message.trim() || message.length > 160 || /[\r\n]/.test(message)
      || message.trimStart().startsWith("/")) return "Chat must be a short plain message, never a command.";
  }
  if (call.name === "move-in-direction") {
    const duration = call.arguments.duration ?? 1000;
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 100 || duration > 3000) {
      return "Movement duration must be between 100 and 3000 milliseconds.";
    }
  }
  if (call.name === "move-to-position") {
    const timeout = call.arguments.timeoutMs ?? 10000;
    if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 50 || timeout > 10000) {
      return "Pathfinding timeout must be between 50 and 10000 milliseconds.";
    }
  }
  return null;
}

export async function runMcpAgent(
  client: Pick<Client, "callTool">,
  session: ToolSession,
  tools: McpTool[],
  ledger: EventLedger,
  options: {
    maxTurns: number | null; maxToolCalls?: number | null; workArea?: WorkArea; signal: AbortSignal;
    chatLog?: McpChatLog; modelLabel?: string;
  },
): Promise<string> {
  let calls = 0;
  const maxToolCalls = options.maxToolCalls === undefined ? 24 : options.maxToolCalls;
  for (let turn = 0; options.maxTurns === null || turn < options.maxTurns; turn++) {
    options.signal.throwIfAborted();
    const reply = await session.next(options.signal);
    options.signal.throwIfAborted();
    await ledger.append("decision.proposed", "Boop", reply);
    if (reply.text) console.log(reply.text);
    if (reply.text) await options.chatLog?.publish(options.modelLabel ?? "Model", reply.text, options.signal);
    if (!reply.calls.length) return reply.text;
    const results: ToolResult[] = [];
    for (const call of reply.calls) {
      options.signal.throwIfAborted();
      if (++calls > (maxToolCalls ?? Infinity)) {
        throw new Error("MCP tool-call budget exhausted; task not confirmed complete.");
      }
      await ledger.append("tool.requested", "Boop", call);
      await options.chatLog?.publish("Action", describeToolCall(call), options.signal);
      const invalid = checkToolCall(call, tools, options.workArea);
      const result = invalid
        ? { content: [{ type: "text", text: invalid }], isError: true }
        : CallToolResultSchema.parse(await client.callTool({
          name: call.name,
          arguments: call.name === "move-to-position"
            ? { ...call.arguments, timeoutMs: call.arguments.timeoutMs ?? 10000 }
            : call.arguments,
        }, undefined, { signal: options.signal, timeout: 30000 }));
      options.signal.throwIfAborted();
      const returned = {
        call, content: JSON.stringify(result.content), isError: result.isError === true,
      };
      await ledger.append("tool.returned", "Boop", returned);
      if (options.chatLog) await options.chatLog.publish("World", describeToolResult(returned), options.signal);
      console.log(`${call.name}: ${returned.content}`);
      results.push(returned);
    }
    session.addResults(results);
  }
  throw new Error("MCP turn limit reached; task not confirmed complete.");
}
