import "dotenv/config";
import { z } from "zod";

const configSchema = z.object({
  character: z.string().min(1),
  minecraftHost: z.string().min(1),
  minecraftPort: z.coerce.number().int().min(1).max(65535),
  minecraftAuth: z.enum(["offline", "microsoft", "mojang"]),
  ollamaUrl: z.string().url(),
  ollamaModel: z.string().min(1),
  dataDirectory: z.string().min(1),
  thinkIntervalMs: z.coerce.number().int().min(1000),
  dryRun: z
    .enum(["true", "false"])
    .transform((value) => value === "true"),
});

export const config = configSchema.parse({
  character: process.env.MINECRAFT_USERNAME ?? "Boop",
  minecraftHost: process.env.MINECRAFT_HOST ?? "127.0.0.1",
  minecraftPort: process.env.MINECRAFT_PORT ?? "25565",
  minecraftAuth: process.env.MINECRAFT_AUTH ?? "offline",
  ollamaUrl: process.env.OLLAMA_URL ?? "http://127.0.0.1:11434",
  ollamaModel: process.env.OLLAMA_MODEL ?? "qwen2.5:14b",
  dataDirectory: process.env.DATA_DIRECTORY ?? "./data",
  thinkIntervalMs: process.env.THINK_INTERVAL_MS ?? "10000",
  dryRun: process.env.DRY_RUN ?? "true",
});
