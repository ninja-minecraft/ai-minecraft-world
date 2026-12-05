# Architecture

## First milestone

```text
Minecraft server
       |
   Mineflayer adapter
       |
 observation + action API
       |
 character loop
       |------------------|
  Ollama planner       persistent memory
       |------------------|
          append-only event ledger
```

The proof of concept does not give the model direct access to Mineflayer.
The model chooses from a small typed action schema. The runtime validates the
selection before executing it.

## Safety boundary

The model can currently request:

- `wait`
- `say` with a short message
- `move` in a cardinal direction for a bounded duration
- `look` at a nearby direction

Unvalidated arbitrary code, commands, credentials, viewer text, and private
host configuration do not enter the prompt.

## Memory boundary

Each character has an isolated store. The initial model uses working memory and
episodic summaries. Retrieval is deterministic and scored from importance,
recency, and cue overlap. The public ledger records which memories were
retrieved for a decision.

## Later components

- Three independent character runtimes
- SQLite-backed memory indexes
- Identity, relationship, semantic, and procedural memory layers
- Daily diary generation
- Rotating POV director
- OBS overlay
- Moderated viewer inputs
- Temporary model and context upgrades

Each later component must consume public event types rather than direct access
to another character's private state.
