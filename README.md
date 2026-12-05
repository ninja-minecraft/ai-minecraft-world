# AI Minecraft World

An open, auditable experiment in which AI characters live in a persistent
Minecraft survival world.

The repository starts with a deliberately small milestone: one character
connects through Mineflayer, observes the world, recalls persistent memories,
asks a local Ollama model for an intention, and may act. Every observation,
decision, action, and failure is recorded in an append-only JSONL ledger.

## Current milestone

- One configurable character
- Mineflayer connection
- Local Ollama inference
- Persistent, character-scoped memory
- Safe action whitelist
- Dry-run mode enabled by default
- Publicly inspectable event provenance

Three-character autonomy, rotating POV, diaries, upgrades, streaming, and
viewer participation are architecture goals, not completed features.

## Prerequisites

- Node.js 22 or newer
- A Minecraft Java server with `online-mode=false` for the local proof of concept
- Ollama running locally with the configured model

Do not expose the development server publicly.

## Quick start

```sh
cp .env.example .env
npm install
npm test
npm run build
npm start
```

With the default `DRY_RUN=true`, the character records decisions but does not
perform in-world actions.

## Data and transparency

Runtime data is written to `data/` and is intentionally ignored by Git. The
format remains part of the public contract:

- `data/events.jsonl`: append-only event and provenance log
- `data/memory.json`: compact persistent character memory

Credentials and network configuration belong only in `.env`. They are not
placed in the event schema or model prompt.

See [docs/architecture.md](docs/architecture.md) and
[docs/decisions.md](docs/decisions.md).
