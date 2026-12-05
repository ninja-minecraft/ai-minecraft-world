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
      nearbyBlocks: observeNearbyBlocks(position, bot.entity.yaw, (x, y, z) =>
        bot.blockAt(position.floored().offset(
          x - Math.floor(position.x),
          y - Math.floor(position.y),
          z - Math.floor(position.z),
        )),
      ),
      lastMovement: null,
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
      const turns = { forward: 0, right: -1, left: 1 };
      if (action.direction === "up" || action.direction === "down") {
        const pitch = action.direction === "up" ? Math.PI / 3 : -Math.PI / 3;
        await bot.look(bot.entity.yaw, pitch);
      } else {
        await bot.look(bot.entity.yaw + turns[action.direction] * (Math.PI / 2), 0);
      }
      return;
    }
    if (action.type === "aim" || action.type === "place") {
      await bot.look(bot.entity.yaw - action.yaw * Math.PI / 180, -action.pitch * Math.PI / 180, true);
      if (action.type === "place") await placeAimedBlock(bot, action.block);
      return;
    }

    await executeMovement(bot, action);
  }

  disconnect(): void {
    this.bot?.clearControlStates();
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

export async function placeAimedBlock(
  bot: Pick<Bot, "entity" | "inventory" | "equip" | "world" | "blockAt" | "placeBlock">,
  name: "oak_planks",
): Promise<void> {
  const item = bot.inventory.items().find((entry) => entry.name === name && entry.count > 0);
  if (!item) throw new Error("No supplied oak planks remain.");
  const { position, yaw, pitch } = bot.entity;
  const zero = position.scaled(0);
  const direction = zero.offset(
    -Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch),
  );
  const hit = bot.world.raycast(position.offset(0, bot.entity.height, 0), direction, 4.5);
  if (!hit) throw new Error("Placement failed: no block face within reach at the chosen aim.");
  const face = [
    zero.offset(0, -1, 0), zero.offset(0, 1, 0),
    zero.offset(0, 0, -1), zero.offset(0, 0, 1),
    zero.offset(-1, 0, 0), zero.offset(1, 0, 0),
  ][hit.face];
  if (!face) throw new Error("Placement failed: invalid target face.");
  const reference = bot.blockAt(hit.intersect.plus(direction.scaled(0.001)));
  if (!reference) throw new Error("Placement failed: target block is unavailable.");
  await bot.equip(item, "hand");
  await bot.placeBlock(reference, face);
}

export async function executeMovement(
  bot: Pick<Bot, "setControlState">,
  action: Extract<AgentAction, { type: "move" }>,
): Promise<void> {
  try {
    bot.setControlState(action.direction, true);
    if (action.jump) bot.setControlState("jump", true);
    await delay(action.seconds * 1000);
  } finally {
    bot.setControlState(action.direction, false);
    if (action.jump) bot.setControlState("jump", false);
  }
}

export function observeNearbyBlocks(
  position: Observation["position"],
  yaw: number,
  blockAt: (x: number, y: number, z: number) => { name: string; shapes: readonly unknown[] } | null,
): Observation["nearbyBlocks"] {
  const sin = Math.abs(Math.sin(yaw)) < 1e-10 ? 0 : Math.sin(yaw);
  const cos = Math.abs(Math.cos(yaw)) < 1e-10 ? 0 : Math.cos(yaw);
  const feetY = Math.floor(position.y);

  const readBlock = (x: number, y: number, z: number) => {
    const block = blockAt(x, y, z);
    return block === null ? null : { name: block.name, collidable: block.shapes.length > 0 };
  };
  const sample = (dx: number, dz: number) => {
    const columns: Observation["nearbyBlocks"]["forward"] = [];
    const seen = new Set<string>();
    for (const distance of [0.5, 1]) {
      for (const lateral of [-0.29, 0, 0.29]) {
        const x = Math.floor(position.x + dx * distance - dz * lateral);
        const z = Math.floor(position.z + dz * distance + dx * lateral);
        const key = `${x},${z}`;
        if (seen.has(key)) continue;
        seen.add(key);
        columns.push({
          x,
          z,
          below: readBlock(x, feetY - 1, z),
          feet: readBlock(x, feetY, z),
          head: readBlock(x, feetY + 1, z),
        });
      }
    }
    return columns;
  };

  return {
    forward: sample(-sin, -cos),
    back: sample(sin, cos),
    left: sample(-cos, sin),
    right: sample(cos, -sin),
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
