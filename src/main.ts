import path from "node:path";
import { AgentLoop } from "./agent-loop.js";
import { ClaudeVisionPlanner } from "./claude-vision-planner.js";
import { config } from "./config.js";
import { EventLedger } from "./event-ledger.js";
import { MemoryStore } from "./memory-store.js";
import { MinecraftClient } from "./minecraft-client.js";
import { OllamaPlanner } from "./ollama.js";
import { captureGameWindow } from "./vision-capture.js";
import { VisionLoop } from "./vision-loop.js";
import { VisionPlanner } from "./vision-planner.js";

const instincts: Record<string, string> = {
  Boop: "shared resources feel valuable, so waste causes discomfort",
  Gorp: "unknown places provoke excitement rather than fear",
  Nibs: "making useful things is more rewarding than merely gathering them",
};

async function main(): Promise<void> {
  const directory = config.observationMode === "vision"
    ? path.join(config.dataDirectory, "vision")
    : config.dataDirectory;
  const ledger = await EventLedger.create(directory);
  const memories = await MemoryStore.create(directory);
  const minecraft = new MinecraftClient(
    config.minecraftHost,
    config.minecraftPort,
    config.character,
    config.minecraftAuth,
  );
  const instinct = instincts[config.character] ??
    "new experiences are worth understanding before judging them";
  const visionPlanner = config.observationMode !== "vision" ? null
    : config.visionProvider === "anthropic"
      ? new ClaudeVisionPlanner(config.claudeModel, process.env.ANTHROPIC_API_KEY)
      : new VisionPlanner(config.ollamaUrl, config.visionModel);
  const loop = visionPlanner
    ? new VisionLoop(captureGameWindow, visionPlanner,
      minecraft, memories, ledger, {
        character: config.character, instinct, intervalMs: config.thinkIntervalMs, dryRun: config.dryRun,
        task: config.task,
      })
    : new AgentLoop(minecraft, new OllamaPlanner(config.ollamaUrl, config.ollamaModel),
      memories, ledger, {
        character: config.character, instinct, dryRun: config.dryRun, intervalMs: config.thinkIntervalMs,
      });

  await ledger.append("system.started", config.character, {
    model: config.observationMode === "vision"
      ? config.visionProvider === "anthropic" ? config.claudeModel : config.visionModel
      : config.ollamaModel,
    provider: config.observationMode === "vision" ? config.visionProvider : "ollama",
    observationMode: config.observationMode,
    dryRun: config.dryRun,
    task: config.task ?? null,
    memoryEnabled: !config.task || config.observationMode !== "vision",
    version: "0.1.0",
  });
  await minecraft.connect();

  const shutdown = async (): Promise<void> => {
    loop.stop();
    minecraft.disconnect();
    process.exitCode = 0;
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  await loop.start();

  console.log(
    `${config.character} connected. Observation mode: ${config.observationMode}. ` +
      `Dry run: ${config.dryRun}. Ledger: ${directory}/events.jsonl`,
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
