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
      "nearbyBlocks samples nearby columns in each movement direction relative to your facing. Each column gives its world x and z, and blocks below, at feet, and at head height.",
      "A collidable block at feet or head can obstruct movement. A null block is unknown; empty or non-collidable blocks below may mean a drop or hazard. These samples do not guarantee a safe path.",
      "Prioritize current observations over memories when they disagree.",
      "lastMovement reports the actual horizontal progress of your last move. If its outcome is no_progress, that move did not get you anywhere; choose a different direction or look around instead of repeating it.",
      "Return JSON only with summary, intention, action, and memory.",
      "Keep summary at most 300 characters and intention at most 200 characters.",
      "action must be one of:",
      '{"type":"wait","seconds":0.1-10}',
      '{"type":"say","message":"short message"}',
      '{"type":"look","direction":"forward|left|right|up|down"}',
      '{"type":"move","direction":"forward|back|left|right","seconds":0.1-3}',
      '{"type":"aim","yaw":-180..180,"pitch":-85..85}',
      '{"type":"place","block":"oak_planks","yaw":-180..180,"pitch":-85..85}',
      "Aim/place yaw is a relative turn in degrees (positive right); pitch is absolute (positive down). Place attempts one reachable block.",
      "memory is either null or {text, importance from 0 to 1}. Describe only things already observed, not the outcome of an action you have not taken yet.",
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
