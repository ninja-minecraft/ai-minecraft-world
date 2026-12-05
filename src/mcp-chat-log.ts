import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ToolCall, ToolResult } from "./mcp-model.js";

export interface McpChatLog {
  publish(source: string, text: string, signal: AbortSignal): Promise<void>;
}

function itemName(value: unknown): string {
  return typeof value === "string" ? value.replaceAll("_", " ") : "item";
}

export function describeToolCall(call: ToolCall): string {
  switch (call.name) {
    case "get-position": return "Check position.";
    case "list-inventory": return "Check inventory.";
    case "find-blocks": return `Find nearby ${itemName(call.arguments.blockType)}.`;
    case "get-block-info": return "Inspect a block.";
    case "dig-block": return "Dig a block.";
    case "place-block": return "Place a block.";
    case "move-to-position": return "Move to the target area.";
    case "move-in-direction": return `Move ${itemName(call.arguments.direction)}.`;
    case "look-at": return "Look at the target.";
    case "jump": return "Jump.";
    case "equip-item": return `Equip ${itemName(call.arguments.itemName)}.`;
    case "craft-item": return `Craft ${itemName(call.arguments.outputItem)}.`;
    case "smelt-item": return "Smelt materials.";
    case "find-item": return "Find an inventory item.";
    case "find-entity": return "Find nearby entities.";
    case "detect-gamemode": return "Check game mode.";
    case "read-chat": return "Read game chat.";
    case "send-chat": return "Send a chat message.";
    default: return `${call.name.replaceAll("-", " ")}.`;
  }
}

export function describeToolResult(result: ToolResult): string {
  const content = CallToolResultSchema.shape.content.parse(JSON.parse(result.content));
  const text = content.filter((part) => part.type === "text").map((part) => part.text).join(" ");
  if (result.isError || /\bfailed\b|can't|cannot|couldn't|no suitable|unknown block|not allowed|not connected|timed out|AbortError/i.test(text)) {
    return `Failed: ${text}`;
  }
  if (result.call.name === "list-inventory") {
    const items = new Map<string, number>();
    for (const match of text.matchAll(/- ([a-z0-9_]+) \(x(\d+)\)/g)) {
      const name = match[1];
      if (name) items.set(name, (items.get(name) ?? 0) + Number(match[2]));
    }
    if (!items.size) return text.includes("Found 0") || /empty|no items/i.test(text) ? "Inventory is empty." : text;
    const shown = [...items].slice(0, 3).map(([name, count]) => `${itemName(name)} x${count}`);
    return `Inventory: ${shown.join(", ")}${items.size > 3 ? `; ${items.size - 3} more item types` : ""}.`;
  }
  if (result.call.name === "get-position" && /^Current position:/.test(text)) return "Position read.";
  if (result.call.name === "get-block-info") {
    const name = text.match(/^Found ([a-z0-9_]+) \(type:/)?.[1];
    if (name) return `Block: ${itemName(name)}.`;
  }
  if (result.call.name === "find-blocks") {
    const match = text.match(/^Found (?:(\d+) )?([a-z0-9_]+)(?: block\(s\)| at position)/);
    if (match) return `Found ${itemName(match[2])}${match[1] ? ` x${match[1]}` : ""} nearby.`;
  }
  if (result.call.name === "dig-block") {
    const name = text.match(/^Dug ([a-z0-9_]+)/)?.[1];
    if (name) return `Dug ${itemName(name)}.`;
  }
  if (result.call.name === "place-block") {
    if (/^Placed block/.test(text)) return "Placement reported; verify the block.";
    if (/already a block/i.test(text)) return "Target already contains a block.";
  }
  if (result.call.name === "move-to-position" && /Successfully moved/i.test(text)) return "Reached the target area.";
  if (result.call.name === "read-chat") return "Game chat read.";
  return text || "Tool returned non-text data.";
}

export function conciseChatText(source: string, text: string): string {
  if (source === "Task") {
    const goal = text.split(/(?<=[.!?])\s+/).find((sentence) => /\bbuild|construct|gather\b/i.test(sentence));
    if (goal) text = goal;
  }
  const cleaned = text
    .replace(/[*`#]/g, "")
    .replace(/\{[\s\S]*\}/g, "")
    .replace(/\(?\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)?/g, "the target")
    .replace(/\b[xyz]\s*[:=]\s*-?\d+(?:\.\d+)?(?:\s*(?:\.\.|\u2013)\s*-?\d+(?:\.\d+)?)?/gi, "")
    .replace(/\(type:\s*\d+\)/gi, "")
    .replace(/\b(?:toolu_|ollama-)[A-Za-z0-9_-]+\b/g, "")
    .replace(/\b(?:in )?slot\s+\d+\b/gi, "")
    .replaceAll("_", " ")
    .replace(/\s+/g, " ").trim();
  const characters = Array.from(cleaned);
  return characters.length <= 180 ? cleaned : characters.slice(0, 177).join("") + "...";
}

export class MinecraftChatLog implements McpChatLog {
  private constructor(private readonly fifo: FileHandle, private readonly player: string) {}

  static async create(fifoPath: string, player: string): Promise<MinecraftChatLog> {
    if (!/^[A-Za-z0-9_]{3,16}$/.test(player)) throw new Error("Chat-log recipient must be one Minecraft player name.");
    const fifo = await open(fifoPath, constants.O_WRONLY | constants.O_NONBLOCK);
    try {
      if (!(await fifo.stat()).isFIFO()) {
        throw new Error("Minecraft chat log requires a server console FIFO, not a regular file.");
      }
      return new MinecraftChatLog(fifo, player);
    } catch (error) {
      await fifo.close();
      throw error;
    }
  }

  async publish(source: string, text: string, signal: AbortSignal): Promise<void> {
    text = conciseChatText(source, text);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
    const component = [
      { text: `[${source}] `, color: "aqua" },
      { text, color: "white" },
    ];
    const command = Buffer.from(`tellraw ${this.player} ${JSON.stringify(component)}\n`);
    if (command.length > 4096) throw new Error("Chat-log command exceeds the atomic console-write limit.");
    for (;;) {
      deadline.throwIfAborted();
      try {
        const { bytesWritten } = await this.fifo.write(command);
        if (bytesWritten !== command.length) throw new Error("Incomplete Minecraft chat-log console write.");
        break;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "EAGAIN") throw error;
        await delay(20, undefined, { signal: deadline });
      }
    }
  }

  async close(): Promise<void> {
    await this.fifo.close();
  }
}
