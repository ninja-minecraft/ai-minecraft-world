import { createHash } from "node:crypto";
import type { EventLedger } from "./event-ledger.js";
import type { MemoryStore } from "./memory-store.js";
import type { MinecraftClient } from "./minecraft-client.js";
import type { AgentAction } from "./types.js";
import { decisionSchema } from "./types.js";
import type { VisionPlanner } from "./vision-planner.js";

export class VisionLoop {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private recentActions: AgentAction[] = [];
  private lastActionFailed = false;
  private controller: AbortController | null = null;

  constructor(
    private readonly capture: () => Promise<Buffer>,
    private readonly planner: Pick<VisionPlanner, "decide">,
    private readonly client: Pick<MinecraftClient, "execute">,
    private readonly memoryStore: MemoryStore,
    private readonly ledger: EventLedger,
    private readonly options: {
      character: string;
      instinct: string;
      intervalMs: number;
      dryRun: boolean;
      task?: string;
    },
  ) {}

  async start(): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    await this.tick();
    if (controller.signal.aborted) return;
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.controller?.abort();
    this.controller = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    const signal = this.controller?.signal;
    if (this.busy || !signal || signal.aborted) return;
    this.busy = true;
    try {
      const image = await this.capture();
      signal.throwIfAborted();
      const observationEvent = await this.ledger.append("world.observed", this.options.character, {
        mode: "vision",
        imageSha256: createHash("sha256").update(image).digest("hex"),
      });
      const memories = this.options.task
        ? []
        : await this.memoryStore.retrieve(this.options.character, null);
      if (!this.options.task) {
        await this.ledger.append("memory.retrieved", this.options.character, {
          memories: memories.map(({ memory, score }) => ({ id: memory.id, score, text: memory.text })),
        });
      }
      const decision = decisionSchema.parse(await this.planner.decide(
        this.options.character, this.options.instinct, image, memories, this.recentActions,
        this.options.task, this.lastActionFailed, signal,
      ));
      signal.throwIfAborted();
      await this.ledger.append("decision.proposed", this.options.character, decision);
      if (this.options.dryRun) {
        await this.ledger.append("action.skipped", this.options.character, {
          reason: "dry-run", action: decision.action,
        });
      } else {
        signal.throwIfAborted();
        this.recentActions = [...this.recentActions, decision.action].slice(-3);
        this.lastActionFailed = true;
        await this.client.execute(decision.action);
        this.lastActionFailed = false;
        await this.ledger.append("action.completed", this.options.character, {
          action: decision.action,
        });
      }
      if (decision.memory && (this.options.dryRun || this.options.task)) {
        await this.ledger.append("memory.skipped", this.options.character, {
          reason: this.options.task ? "task-mode" : "dry-run", text: decision.memory.text,
        });
      } else if (decision.memory) {
        await this.memoryStore.remember(
          this.options.character,
          decision.memory.text,
          decision.memory.importance,
          observationEvent.id,
        );
      }
    } catch (error) {
      if (signal.aborted) return;
      await this.ledger.append("system.failed", this.options.character, {
        message: error instanceof Error ? error.message : String(error),
      });
      console.error(error);
    } finally {
      this.busy = false;
    }
  }
}
