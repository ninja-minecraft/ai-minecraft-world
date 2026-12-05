# Decisions

## Product

- Three characters: Boop, Gorp, and Nibs.
- The first milestone implements one configurable character.
- The audience product is one stream with a rotating protagonist.
- Live POV is followed by diary and memory-provenance archives.
- The story is emergent; operators do not secretly rewrite decisions.

## Characters

- Short, memorable names.
- No authored biographies or fixed dialogue styles.
- Each character starts with one small, revisable instinct.
- Values and relationships evolve from accumulated evidence.

## Memory

- Exact short-term and compressed long-term memory.
- Character-specific imperfect retrieval.
- Memories carry confidence, importance, and source event IDs.
- Beliefs and relationship changes must remain explainable.
- Old memories decay in access priority rather than disappearing immediately.
- Characters never receive the full public ledger during inference.

## Autonomy

- Goals derive from needs, memories, relationships, and personal projects.
- Characters can fail, abandon plans, and behave inefficiently.
- World opportunities may exist later, but never dictate responses.

## Audience and operations

- No public server access or viewer influence at launch.
- Later viewer input enters through moderated, typed in-world events.
- Donations can fund opportunities or cognitive capacity, not commands.
- Every operator or funded intervention is explicitly classified.

## Transparency

- Code, schemas, configuration, model identity, event history, memories,
  decisions, diaries, corrections, and failures are intended for publication.
- Secrets, private network data, personal viewer data, and security operations
  are excluded by construction.
- History is append-only; corrections reference the mistaken record.

## First implementation architecture

- TypeScript/Node end to end.
- Mineflayer for the Minecraft boundary.
- Ollama for local inference.
- JSONL event ledger and JSON memory store for the prototype.
- Strongly validated action types.
- Dry-run mode enabled by default.
