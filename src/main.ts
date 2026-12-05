import { AgentLoop } from "./agent-loop.js";
import { config } from "./config.js";
import { EventLedger } from "./event-ledger.js";
import { MemoryStore } from "./memory-store.js";
import { MinecraftClient } from "./minecraft-client.js";
import { OllamaPlanner } from "./ollama.js";

const instincts: Record<string, string> = {
  Boop: "shared resources feel valuable, so waste causes discomfort",
  Gorp: "unknown places provoke excitement rather than fear",
  Nibs: "making useful things is more rewarding than merely gathering them",
};

async function main(): Promise<void> {
  const ledger = await EventLedger.create(config.dataDirectory);
  const memories = await MemoryStore.create(config.dataDirectory);
  const minecraft = new MinecraftClient(
    config.minecraftHost,
    config.minecraftPort,
    config.character,
    config.minecraftAuth,
  );
  const planner = new OllamaPlanner(config.ollamaUrl, config.ollamaModel);
  const loop = new AgentLoop(minecraft, planner, memories, ledger, {
    character: config.character,
    instinct:
      instincts[config.character] ??
      "new experiences are worth understanding before judging them",
    dryRun: config.dryRun,
    intervalMs: config.thinkIntervalMs,
  });

  await ledger.append("system.started", config.character, {
    model: config.ollamaModel,
    dryRun: config.dryRun,
    version: "0.1.0",
  });
  await minecraft.connect();
  await loop.start();

  const shutdown = async (): Promise<void> => {
    loop.stop();
    minecraft.disconnect();
    process.exitCode = 0;
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  console.log(
    `${config.character} connected. Dry run: ${config.dryRun}. Ledger: ${config.dataDirectory}/events.jsonl`,
  );
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
