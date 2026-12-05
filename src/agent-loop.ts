import type { EventLedger } from "./event-ledger.js";
import type { MemoryStore } from "./memory-store.js";
import type { MinecraftClient } from "./minecraft-client.js";
import type { OllamaPlanner } from "./ollama.js";
import { decisionSchema, type Observation } from "./types.js";

export interface AgentLoopOptions {
  character: string;
  instinct: string;
  dryRun: boolean;
  intervalMs: number;
}

export class AgentLoop {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastMovement: Observation["lastMovement"] = null;

  constructor(
    private readonly client: Pick<MinecraftClient, "observe" | "execute">,
    private readonly planner: Pick<OllamaPlanner, "decide">,
    private readonly memoryStore: MemoryStore,
    private readonly ledger: EventLedger,
    private readonly options: AgentLoopOptions,
  ) {}

  async start(): Promise<void> {
    await this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const observation = { ...this.client.observe(), lastMovement: this.lastMovement };
      const observationEvent = await this.ledger.append(
        "world.observed",
        this.options.character,
        observation,
      );
      const retrieved = await this.memoryStore.retrieve(
        this.options.character,
        observation,
      );
      await this.ledger.append("memory.retrieved", this.options.character, {
        memories: retrieved.map(({ memory, score }) => ({
          id: memory.id,
          score,
          text: memory.text,
        })),
      });

      const decision = decisionSchema.parse(
        await this.planner.decide(
          this.options.character,
          this.options.instinct,
          observation,
          retrieved,
        ),
      );
      await this.ledger.append("decision.proposed", this.options.character, decision);

      if (this.options.dryRun) {
        await this.ledger.append("action.skipped", this.options.character, {
          reason: "dry-run",
          action: decision.action,
        });
      } else {
        const before = decision.action.type === "move" ? this.client.observe().position : null;
        await this.client.execute(decision.action);
        if (decision.action.type === "move" && before) {
          const after = this.client.observe().position;
          const horizontalDistance = Math.hypot(after.x - before.x, after.z - before.z);
          this.lastMovement = {
            direction: decision.action.direction,
            horizontalDistance,
            outcome: horizontalDistance < 0.05 ? "no_progress" : "moved",
          };
        } else if (decision.action.type === "look") {
          this.lastMovement = null;
        }
        await this.ledger.append("action.completed", this.options.character, {
          action: decision.action,
          ...(decision.action.type === "move" ? { movement: this.lastMovement } : {}),
        });
      }

      if (decision.memory) {
        const unverifiedMove = decision.action.type === "move" &&
          (this.options.dryRun || this.lastMovement?.outcome === "no_progress");
        if (unverifiedMove) {
          await this.ledger.append("memory.skipped", this.options.character, {
            reason: this.options.dryRun ? "dry-run-movement-unverified" : "movement-not-confirmed",
            text: decision.memory.text,
          });
        } else {
          await this.memoryStore.remember(
            this.options.character,
            decision.memory.text,
            decision.memory.importance,
            observationEvent.id,
          );
        }
      }
    } catch (error) {
      await this.ledger.append("system.failed", this.options.character, {
        message: error instanceof Error ? error.message : String(error),
      });
      console.error(error);
    } finally {
      this.busy = false;
    }
  }
}
