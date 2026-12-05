import { z } from "zod";
import { decisionSchema, type AgentAction, type Decision, type RetrievedMemory } from "./types.js";
import { buildVisionPrompt } from "./vision-prompt.js";

const responseSchema = z.object({
  stop_reason: z.string().nullable(),
  content: z.array(z.object({
    type: z.string(),
    name: z.string().optional(),
    input: z.unknown().optional(),
  })),
});

export class ClaudeVisionPlanner {
  private readonly apiKey: string;

  constructor(private readonly model: string, apiKey: string | undefined) {
    if (!apiKey?.trim()) throw new Error("ANTHROPIC_API_KEY is required for the Anthropic vision provider.");
    this.apiKey = apiKey;
  }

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
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": this.apiKey,
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 1024,
        thinking: { type: "between_tools" },
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: image.toString("base64") } },
            { type: "text", text: [
              buildVisionPrompt(character, instinct, memories, recentActions, task, lastActionFailed),
              "Submit the JSON decision by calling submit_decision exactly once, not as a text reply.",
            ].join("\n") },
          ],
        }],
        tools: [{
          name: "submit_decision",
          description: "Submit exactly one bounded Minecraft action based on the screenshot and assigned task. This submits a decision, not a claim that the action succeeded. The runtime validates and executes the action, then supplies a new screenshot.",
          input_schema: decisionSchema.toJSONSchema(),
        }],
        tool_choice: { type: "auto", disable_parallel_tool_use: true },
      }),
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(90_000)]),
    });
    if (!response.ok) {
      throw new Error(`Claude API request failed (HTTP ${response.status}). Check request compatibility, the API key, model access, credits, and rate limits.`);
    }
    const body = responseSchema.parse(await response.json());
    if (body.stop_reason !== "tool_use") {
      throw new Error(`Claude did not return a complete decision (stop reason: ${body.stop_reason}).`);
    }
    const calls = body.content.filter((block) => block.type === "tool_use");
    if (calls.length !== 1 || calls[0]?.name !== "submit_decision") {
      throw new Error("Claude must return exactly one submit_decision tool call.");
    }
    return decisionSchema.parse(calls[0].input);
  }
}
