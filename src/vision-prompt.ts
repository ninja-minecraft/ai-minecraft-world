import type { AgentAction, RetrievedMemory } from "./types.js";

export function buildVisionPrompt(
  character: string,
  instinct: string,
  memories: RetrievedMemory[],
  recentActions: AgentAction[],
  task?: string,
  lastActionFailed = false,
): string {
  return [
    `You are ${character}, an AI character surviving in Minecraft.`,
    task ? `Assigned task: ${task}` : `Your only initial instinct is: ${instinct}`,
    "The image is a third-person camera showing you in the Minecraft world.",
    "Use only the image, memories, and recent actions; do not assume hidden terrain or successful movement.",
    task
      ? "Work on the assigned task, not aimless exploration. Take one small step, then inspect the next image."
      : "Prefer a short move on visible safe terrain. Use jump:true when moving over a visible one-block step.",
    "If a move appears blocked, try a visible alternative or jump over a small step; do not repeat it blindly.",
    "Look left/right changes the camera heading; look up/down tilts the avatar's head, not this external camera.",
    "Avoid repeating recent actions unless the new image gives a clear reason.",
    "Return concise JSON only with summary, intention, action, and memory.",
    "Keep summary at most 120 characters and intention at most 100 characters.",
    "action must be one of:",
    '{"type":"wait","seconds":0.1-10}',
    '{"type":"say","message":"short message"}',
    '{"type":"look","direction":"forward|left|right|up|down"}',
    '{"type":"move","direction":"forward|back|left|right","seconds":0.1-3,"jump":true|false}',
    '{"type":"aim","yaw":-180..180,"pitch":-85..85}',
    '{"type":"place","block":"oak_planks","yaw":-180..180,"pitch":-85..85}',
    "For aim/place, yaw is a relative turn in degrees (positive right); pitch is absolute (positive down, negative up).",
    "Place attempts ONE block against the first face within 4.5 blocks along that aim. No auto-building or coordinates.",
    "For a first wall block on nearby flat ground, place with yaw:0,pitch:60. Then inspect and adjust.",
    "A small house needs walls, a roof, a hollow interior and a two-block-high doorway. Do not just build a pillar.",
    task
      ? "Persistent memory is disabled for this trial. Always return memory:null."
      : "Memory should usually be null; otherwise use one concise, durable fact visible in this image or supplied memories.",
    "Do not claim an action succeeded unless a later image visibly confirms it.",
    `Recent actions: ${JSON.stringify(recentActions)}`,
    `Previous action failed: ${lastActionFailed}. If true, adjust your aim or move; do not assume a block was placed.`,
    ...task ? [] : [`Retrieved memories: ${JSON.stringify(memories.map(({ memory, score }) => ({
      text: memory.text, importance: memory.importance, score,
    })))}`],
  ].join("\n");
}
