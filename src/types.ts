import { z } from "zod";

const observedBlockSchema = z.object({
  name: z.string(),
  collidable: z.boolean(),
}).nullable();

const nearbyColumnSchema = z.object({
  x: z.number().int(),
  z: z.number().int(),
  below: observedBlockSchema,
  feet: observedBlockSchema,
  head: observedBlockSchema,
});

const movementFeedbackSchema = z.object({
  direction: z.enum(["forward", "back", "left", "right"]),
  horizontalDistance: z.number().nonnegative(),
  outcome: z.enum(["moved", "no_progress"]),
});

export const observationSchema = z.object({
  position: z.object({ x: z.number(), y: z.number(), z: z.number() }),
  health: z.number(),
  food: z.number(),
  inventory: z.array(z.object({ name: z.string(), count: z.number() })),
  nearbyEntities: z.array(z.object({ name: z.string(), distance: z.number() })),
  nearbyBlocks: z.object({
    forward: z.array(nearbyColumnSchema),
    back: z.array(nearbyColumnSchema),
    left: z.array(nearbyColumnSchema),
    right: z.array(nearbyColumnSchema),
  }),
  lastMovement: movementFeedbackSchema.nullable(),
  timeOfDay: z.number(),
  weather: z.string(),
});

export type Observation = z.infer<typeof observationSchema>;

export const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("wait"), seconds: z.number().min(0.1).max(10) }),
  z.object({
    type: z.literal("say"),
    message: z.string().min(1).max(160),
  }),
  z.object({
    type: z.literal("look"),
    direction: z.enum(["forward", "left", "right", "up", "down"]),
  }),
  z.object({
    type: z.literal("move"),
    direction: z.enum(["forward", "back", "left", "right"]),
    seconds: z.number().min(0.1).max(3),
    jump: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("aim"),
    yaw: z.number().min(-180).max(180),
    pitch: z.number().min(-85).max(85),
  }),
  z.object({
    type: z.literal("place"),
    block: z.literal("oak_planks"),
    yaw: z.number().min(-180).max(180),
    pitch: z.number().min(-85).max(85),
  }),
]);

export type AgentAction = z.infer<typeof actionSchema>;

export const decisionSchema = z.object({
  summary: z.string().max(300),
  intention: z.string().max(200),
  action: actionSchema,
  memory: z
    .object({
      text: z.string().min(1).max(500),
      importance: z.number().min(0).max(1),
    })
    .nullable(),
});

export type Decision = z.infer<typeof decisionSchema>;

export interface Memory {
  id: string;
  character: string;
  text: string;
  importance: number;
  createdAt: string;
  sourceEventId: string;
  lastAccessedAt: string | null;
  accessCount: number;
}

export interface RetrievedMemory {
  memory: Memory;
  score: number;
}

export type EventKind =
  | "system.started"
  | "world.observed"
  | "memory.retrieved"
  | "memory.skipped"
  | "decision.proposed"
  | "action.skipped"
  | "action.completed"
  | "tool.requested"
  | "tool.returned"
  | "system.failed";

export interface EventRecord {
  id: string;
  sequence: number;
  timestamp: string;
  kind: EventKind;
  actor: string;
  data: unknown;
  previousId: string | null;
}
