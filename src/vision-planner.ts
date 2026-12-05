import { decisionSchema, type AgentAction, type Decision, type RetrievedMemory } from "./types.js";
import { buildVisionPrompt } from "./vision-prompt.js";

interface LoadedModel {
  name: string;
  size: number;
  size_vram: number;
}

export class VisionPlanner {
  constructor(private readonly baseUrl: string, private readonly model: string) {}

  async decide(
    character: string,
    instinct: string,
    image: Buffer,
    memories: RetrievedMemory[],
    recentActions: AgentAction[] = [],
    task?: string,
    lastActionFailed = false,
    signal?: AbortSignal,
  ): Promise<Decision> {
    await this.post({ model: this.model, keep_alive: "5m" }, signal);
    await this.assertGpu(signal);
    const prompt = buildVisionPrompt(character, instinct, memories, recentActions, task, lastActionFailed);
    const request = {
      model: this.model, prompt, images: [image.toString("base64")],
      stream: false, format: decisionSchema.toJSONSchema(), think: false,
      options: { num_predict: 4096, temperature: 0.2 },
    };
    let body = await this.post(request, signal);
    await this.assertGpu(signal);
    let decision = parseDecision(body);
    if (!decision) {
      body = await this.post({
        ...request,
        prompt: `${prompt}\nYour previous output was invalid. Return exactly one valid JSON object matching the required schema; no markdown or trailing commas.`,
      }, signal);
      await this.assertGpu(signal);
      decision = parseDecision(body);
    }
    if (!decision) {
      throw new Error(
        `Vision model returned an invalid decision after one retry (stop reason: ${String(body.done_reason)}).`,
      );
    }
    return decision;
  }

  private async post(data: object, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.baseUrl}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(180_000)]),
    });
    if (!response.ok) throw new Error(`Ollama returned ${response.status}: ${await response.text()}`);
    return await response.json() as Record<string, unknown>;
  }

  private async assertGpu(signal?: AbortSignal): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/ps`, {
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) throw new Error(`Ollama GPU status returned ${response.status}.`);
    const body = await response.json() as { models?: LoadedModel[] };
    const loaded = body.models?.find((entry) => entry.name === this.model);
    if (!loaded || typeof loaded.size !== "number" || loaded.size <= 0 ||
        typeof loaded.size_vram !== "number" || loaded.size_vram < loaded.size) {
      throw new Error(`Vision model is not fully loaded on GPU: ${JSON.stringify(loaded)}.`);
    }
  }

}

function parseDecision(body: Record<string, unknown>): Decision | null {
  if (typeof body.response !== "string" || !body.response.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(body.response);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = decisionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
