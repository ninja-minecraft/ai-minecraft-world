import mineflayer, { type Bot } from "mineflayer";
import type { AgentAction, Observation } from "./types.js";

export class MinecraftClient {
  private bot: Bot | null = null;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly username: string,
    private readonly auth: "offline" | "microsoft" | "mojang",
  ) {}

  async connect(): Promise<void> {
    this.bot = mineflayer.createBot({
      host: this.host,
      port: this.port,
      username: this.username,
      auth: this.auth,
    });
    const bot = this.bot;
    await new Promise<void>((resolve, reject) => {
      bot.once("spawn", resolve);
      bot.once("error", reject);
      bot.once("kicked", (reason) => reject(new Error(`Kicked: ${reason}`)));
    });
  }

  observe(): Observation {
    const bot = this.requireBot();
    const position = bot.entity.position;
    return {
      position: { x: position.x, y: position.y, z: position.z },
      health: bot.health,
      food: bot.food,
      inventory: bot.inventory
        .items()
        .filter((item) => item.count > 0)
        .map((item) => ({ name: item.name, count: item.count })),
      nearbyEntities: Object.values(bot.entities)
        .filter((entity) => entity.id !== bot.entity.id && entity.position)
        .map((entity) => ({
          name: entity.name ?? entity.displayName ?? "unknown",
          distance: entity.position.distanceTo(position),
        }))
        .filter((entity) => entity.distance <= 24)
        .sort((left, right) => left.distance - right.distance)
        .slice(0, 12),
      timeOfDay: bot.time.timeOfDay,
      weather: bot.thunderState > 0 ? "thunder" : bot.isRaining ? "rain" : "clear",
    };
  }

  async execute(action: AgentAction): Promise<void> {
    const bot = this.requireBot();
    if (action.type === "wait") {
      await delay(action.seconds * 1000);
      return;
    }
    if (action.type === "say") {
      bot.chat(action.message);
      return;
    }
    if (action.type === "look") {
      const turns = { forward: 0, right: 1, left: -1 };
      if (action.direction === "up" || action.direction === "down") {
        const pitch = action.direction === "up" ? -Math.PI / 3 : Math.PI / 3;
        await bot.look(bot.entity.yaw, pitch);
      } else {
        await bot.look(bot.entity.yaw + turns[action.direction] * (Math.PI / 2), 0);
      }
      return;
    }

    const control = {
      forward: "forward",
      back: "back",
      left: "left",
      right: "right",
    }[action.direction] as "forward" | "back" | "left" | "right";
    bot.setControlState(control, true);
    await delay(action.seconds * 1000);
    bot.setControlState(control, false);
  }

  disconnect(): void {
    this.bot?.quit("AI world stopped");
    this.bot = null;
  }

  private requireBot(): Bot {
    if (!this.bot) {
      throw new Error("Minecraft client is not connected.");
    }
    return this.bot;
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
