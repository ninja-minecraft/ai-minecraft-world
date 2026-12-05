import { decisionSchema, type Decision, type Observation, type RetrievedMemory } from "./types.js";

interface OllamaResponse {
  response: string;
}

export class OllamaPlanner {
  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
  ) {}

  async decide(
    character: string,
    instinct: string,
    observation: Observation,
    memories: RetrievedMemory[],
  ): Promise<Decision> {
    const prompt = [
      `You are ${character}, an AI character surviving in Minecraft.`,
      `Your only initial instinct is: ${instinct}`,
      "Choose one valid action using only the supplied world state and your memories.",
      "Your memories may be incomplete or mistaken. Preserve uncertainty.",
      "Return JSON only with summary, intention, action, and memory.",
      "action must be one of:",
      '{"type":"wait","seconds":0.1-10}',
      '{"type":"say","message":"short message"}',
      '{"type":"look","direction":"forward|left|right|up|down"}',
      '{"type":"move","direction":"forward|back|left|right","seconds":0.1-3}',
      "memory is either null or {text, importance from 0 to 1}.",
      `Observation: ${JSON.stringify(observation)}`,
      `Retrieved memories: ${JSON.stringify(memories.map(({ memory, score }) => ({
        text: memory.text,
        importance: memory.importance,
        createdAt: memory.createdAt,
        score,
      })))}`,
    ].join("\n");

    const response = await fetch(`${this.baseUrl}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: this.model, prompt, stream: false, format: "json" }),
    });
    if (!response.ok) {
      throw new Error(`Ollama returned ${response.status}: ${await response.text()}`);
    }

    const body = (await response.json()) as OllamaResponse;
    return decisionSchema.parse(JSON.parse(body.response));
  }
}
