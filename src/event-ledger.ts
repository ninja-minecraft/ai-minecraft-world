import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { EventKind, EventRecord } from "./types.js";

export class EventLedger {
  private sequence = 0;
  private previousId: string | null = null;
  private readonly filePath: string;

  private constructor(private readonly directory: string) {
    this.filePath = path.join(directory, "events.jsonl");
  }

  static async create(directory: string): Promise<EventLedger> {
    const ledger = new EventLedger(directory);
    await mkdir(directory, { recursive: true });

    try {
      const contents = await readFile(ledger.filePath, "utf8");
      const lines = contents.trim().split("\n").filter(Boolean);
      const lastLine = lines.at(-1);
      if (lastLine) {
        const last = JSON.parse(lastLine) as EventRecord;
        ledger.sequence = last.sequence;
        ledger.previousId = last.id;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    return ledger;
  }

  async append(kind: EventKind, actor: string, data: unknown): Promise<EventRecord> {
    const body = {
      sequence: this.sequence + 1,
      timestamp: new Date().toISOString(),
      kind,
      actor,
      data,
      previousId: this.previousId,
    };
    const id = createHash("sha256")
      .update(`${this.previousId ?? ""}\n${JSON.stringify(body)}\n${randomUUID()}`)
      .digest("hex");
    const event = { id, ...body };

    await appendFile(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
    this.sequence = event.sequence;
    this.previousId = event.id;
    return event;
  }
}
