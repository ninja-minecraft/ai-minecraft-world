import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Memory, Observation, RetrievedMemory } from "./types.js";

export class MemoryStore {
  private memories: Memory[] = [];
  private readonly filePath: string;

  private constructor(private readonly directory: string) {
    this.filePath = path.join(directory, "memory.json");
  }

  static async create(directory: string): Promise<MemoryStore> {
    const store = new MemoryStore(directory);
    await mkdir(directory, { recursive: true });

    try {
      const content = await readFile(store.filePath, "utf8");
      store.memories = JSON.parse(content) as Memory[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    return store;
  }

  async remember(
    character: string,
    text: string,
    importance: number,
    sourceEventId: string,
  ): Promise<Memory> {
    const memory: Memory = {
      id: randomUUID(),
      character,
      text,
      importance,
      createdAt: new Date().toISOString(),
      sourceEventId,
      lastAccessedAt: null,
      accessCount: 0,
    };
    this.memories.push(memory);
    await this.persist();
    return memory;
  }

  async retrieve(
    character: string,
    observation: Observation | null,
    limit = 6,
    now = new Date(),
  ): Promise<RetrievedMemory[]> {
    const context = [
      ...(observation?.inventory.map((item) => item.name) ?? []),
      ...(observation?.nearbyEntities.map((entity) => entity.name) ?? []),
      observation?.weather ?? "",
    ]
      .join(" ")
      .toLowerCase();

    const results = this.memories
      .filter((memory) => memory.character === character)
      .map((memory) => {
        const ageHours =
          (now.getTime() - new Date(memory.createdAt).getTime()) / 3_600_000;
        const recency = 1 / (1 + Math.max(ageHours, 0));
        const cueOverlap = memory.text
          .toLowerCase()
          .split(/\W+/)
          .filter((word) => word.length > 2 && context.includes(word)).length;
        const cue = Math.min(cueOverlap / 3, 1);
        return {
          memory,
          score: memory.importance * 0.55 + recency * 0.3 + cue * 0.15,
        };
      })
      .sort((left, right) => right.score - left.score)
      .slice(0, limit);

    for (const result of results) {
      result.memory.lastAccessedAt = now.toISOString();
      result.memory.accessCount += 1;
    }
    if (results.length > 0) {
      await this.persist();
    }
    return results;
  }

  getAll(character: string): Memory[] {
    return this.memories.filter((memory) => memory.character === character);
  }

  private async persist(): Promise<void> {
    await writeFile(this.filePath, `${JSON.stringify(this.memories, null, 2)}\n`, "utf8");
  }
}
