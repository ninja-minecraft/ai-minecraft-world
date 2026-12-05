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
- Nearby block observations in each movement direction
- Local Ollama inference
- Persistent, character-scoped memory
- Safe action whitelist
- Dry-run mode enabled by default
- Publicly inspectable event provenance

Three-character autonomy, rotating POV, diaries, upgrades, streaming, and
viewer participation are architecture goals, not completed features.

Vision-only operation is available with `OBSERVATION_MODE=vision` and
`VISION_MODEL=qwen3-vl:8b`. Set `DRY_RUN=true` to inspect proposed decisions
without actions, or `DRY_RUN=false` to execute decisions through the existing
bounded action whitelist.
Movement can include `jump: true` for a visible one-block step; jump and
direction controls are released when the bounded movement ends.
`VISION_PROVIDER=ollama` (the default) keeps inference local and requires the
vision model to be fully GPU-loaded. To use the direct Anthropic API instead,
set `VISION_PROVIDER=anthropic`, `CLAUDE_MODEL=claude-sonnet-5-5`, and provide
`ANTHROPIC_API_KEY` privately through the runtime environment. Claude receives
the game image and task context over HTTPS; API usage is billed by Anthropic.
Its decision tool is checked against the same action schema before execution,
with no fallback to the local model on API errors.
Sonnet 5.5 uses `between_tools` thinking and automatic tool selection; a reply
without exactly one valid decision tool call is rejected.
The camera director maintains the spectator one block above and four blocks
behind the character, facing it, and updates the position once per second. It
captures the Minecraft 1.21.4 multiplayer X11 window using `xwininfo` and
GStreamer (`ximagesrc`, `videoconvert`, `pngenc`, and `fdsink`), so `DISPLAY`
and X11 authorization must be configured. Verify the captured view before
enabling live actions. The local model must be fully loaded on the GPU. The vision
planner receives the screenshot and vision-only memories, not Mineflayer
observations; Mineflayer is used only to execute validated actions. Vision
events and memories use `data/vision/`, separate from game-data mode. The
runtime does not yet automatically verify camera framing, restart the desktop
or game, or stream video. Do not use it while the game window displays private
content.

The camera launcher waits for network readiness and starts the game client;
it does not hold a Minecraft-specific sleep inhibitor. Manage sleep prevention
at the host level, independently of whether Minecraft is running.

### Assigned-task trials

Set `AGENT_TASK` to a concrete goal in vision mode, for example
`Build a small oak-plank house with walls, a roof, a hollow interior and an open doorway using the supplied materials.`
Task mode replaces the instinct prompt and disables memory retrieval and
storage without deleting existing memories. Only the screenshot, task,
last three attempted actions, and a previous-action failure flag reach the
planner. Server block data and inventory are not supplied to it.

The `aim` and `place` actions take a relative `yaw` in degrees (positive right)
and absolute `pitch` (positive down). `place` accepts only `oak_planks` and
attempts one face within 4.5 blocks along the chosen aim. Mineflayer performs
the normal raycast, equip, and placement mechanics; it does not select a
building site or generate a house. Supply oak planks before the trial.
Placement failures are logged and signaled to the next decision. A completed
placement is not proof of a completed house; inspect the resulting structure.

For an interactive Ubuntu key setup, run `python3 scripts/set-anthropic-key.py`.
It hides the input and writes a mode-600 environment file at
`~/.config/ai-minecraft-world/anthropic.env`, outside the repository. Load that
file with a systemd user unit's `EnvironmentFile=`; never paste keys into chat,
source files, or commands stored in shell history.

For a bounded paid trial, configure the agent service with `RuntimeMaxSec=10min`
and `Restart=no`, and disable automatic startup if it is a one-off experiment.
Clear the local-model `ExecCondition`/`ExecStartPre` checks for the Anthropic
provider. At shutdown the loop aborts pending requests, rejects late decisions,
releases controls, and disconnects the character. The Minecraft server and
camera services may remain running.

## Minecraft MCP

The optional MCP agent uses the existing Apache-2.0
[Minecraft MCP server](https://github.com/yuniko-software/minecraft-mcp-server),
pinned to commit `240c8cec337ce152cc9e058ebdef511055808406`.
The server is model-independent: our client translates its tools and results
to either the Claude Messages API or Ollama `/api/chat`.

Run these commands **on the Ubuntu Minecraft host**, from this project directory:

```sh
# Inspect tools without calling an LLM:
npm run mcp:agent -- --list-tools

# Read-only Claude test (load the key privately first):
set -a
. "$HOME/.config/ai-minecraft-world/anthropic.env"
set +a
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=3000 \
  npm run mcp:agent -- --provider anthropic \
  --task "Read my position and inventory, then report them. Do not change the world."

# The same MCP connection with a local, tool-capable Ollama model:
npm run mcp:agent -- --provider ollama --model qwen2.5:14b \
  --task "Read my position and inventory, then report them. Do not change the world."

# Larger, accuracy-first local candidate (about 24GB of model weights):
ollama pull flint-1.1:40b-a2b-q4_K_M
npm run mcp:agent -- --provider ollama --model flint-1.1:40b-a2b-q4_K_M \
  --context-length 65536 --max-output-tokens 32768 --temperature 1 \
  --timeout-seconds 3600 \
  --task "Read my position and inventory, then report them. Do not change the world."
```

The local MCP client defaults to a 16K context window, 2048 output tokens, and
temperature 0.2. Override these Ollama-only settings with `--context-length`
(2048-131072), `--max-output-tokens` (128-65536), and `--temperature` (0-2).
Output includes reasoning and must leave context space for the prompt.
Incomplete responses are rejected, never executed as partial tool calls.
Local replies stream internally so long reasoning does not wait for the full
answer before receiving HTTP data. Reasoning and tool calls are accumulated
until a valid completion; no streamed partial call is executed.
Local HTTP header/body waits use the run's explicit abort deadline instead of
Node's implicit five-minute timeout. This does not remove the overall deadline.
When history grows, the client evicts whole oldest completed tool exchanges,
never the original task or the latest exchange. Recent reasoning and matching
tool results remain intact. The system prompt tells the model to reinspect any
omitted observations; journals and decision events record context-budget data.
Prompt budgeting conservatively uses serialized UTF-8 bytes, reserves the
configured output budget plus template headroom, and includes tool definitions.
If even the task, tools, and latest exchange cannot fit, the run fails explicitly
rather than splitting tool pairs or silently truncating reasoning.
The Flint example follows its model card's temperature and hard-problem
output-budget recommendations; its Ollama defaults supply top-p/top-k.
Its advertised maximum context is not a suitable default for this machine.
Check `ollama ps` and system RAM when changing models or context sizes.
Unlike the image-only Ollama runner, MCP mode permits partial GPU/CPU offload.
The 40B model exceeds 16GB VRAM and needs substantial system RAM too; confirm
GPU acceleration, avoid swap thrashing, and stop other idle models first.
If an AMD Ollama bundle reports missing hipBLASLt kernel files such as
`TensileLibrary_lazy_gfx1201.dat`, first inspect the installed GPU libraries.
Where the matching kernels exist in `rocblas/library` but hipBLASLt's library
directory is absent, `ROCBLAS_USE_HIPBLASLT=0` in the Ollama service environment
selects AMD's documented Tensile backend. This retains GPU inference; restart
Ollama with controllers stopped and verify an actual request afterward.
Its published coding/tool benchmarks do not guarantee Minecraft accuracy.
Flint is text-only; this MCP mode sends game data, not screenshots.
Local tool-call batches execute serially and count against the same overall
tool-call budget; a batch does not bypass the run limit.

By default only game-data reads are available. `--allow-actions` enables
movement, equipping, placing, digging, crafting, smelting, and plain chat.
These are more capable than the image-only controls: coordinates and inventory
are exposed, and pathfinding may modify terrain. Flight and slash commands are
not allowed by this client. The upstream server itself has a broader tool set.
For a separate building plot, `--work-area minX,minY,minZ,maxX,maxY,maxZ`
rejects direct placement, digging, and coordinate movement outside those
inclusive block bounds. This is not a world sandbox: relative movement and
upstream pathfinding are not spatially constrained. Preserve and verify nearby
structures separately.
For negative minimum coordinates, use the equals form, for example
`--work-area=-569,-64,306,-377,319,498`; Node's argument parser rejects a
separate value beginning with `-`.

Runs default to six model turns, at most 24 tool calls, and a 120-second deadline.
Override with `--max-turns` (1–250), `--max-tool-calls` (1–250), and
`--timeout-seconds` (1-7200). Longer building tasks need explicit higher turn
and tool-call budgets; the defaults remain suitable for short inspection tests.
When using systemd, increase `RuntimeMaxSec` explicitly as well if a longer
deadline is intended. A larger model does not start a building trial by itself.
Hitting a bound reports an incomplete task, not success. Each run starts one
stdio MCP subprocess and closes it afterward; no HTTP MCP port is exposed.
The bot joins as Boop, so **keep the old agent stopped** and run only one
controller at a time. This does not enable automatic experiments or startup.
An MCP-compatible client can also launch `node
node_modules/minecraft-mcp-server/dist/main.js --host 127.0.0.1 --port 25565
--username Boop` over stdio on Ubuntu.

Tool requests, returns (including `isError`), model replies, and failures are
stored in `data/mcp/events.jsonl`. A successful protocol response is not proof
that the requested world change happened: some upstream tools report a failed
attempt in text. Verify the resulting state. Claude receives task and game
data and incurs API charges; the Ollama provider keeps inference local.
The API key is not passed to the MCP subprocess or placed in its prompt.

To show concise task/model commentary, actions and world observations in a
spectator's in-game chat, add:

```sh
--chat-log-player Spectator \
--chat-log-fifo "$HOME/ai-minecraft-world-runtime/minecraft/console.fifo"
```

User services can instead set `MINECRAFT_CHAT_LOG_PLAYER` and
`MINECRAFT_CONSOLE_FIFO` explicitly; the feed is off when no recipient is set.
This opt-in feed uses literal JSON `tellraw` messages sent only to that player,
not to Boop or all players, avoiding an agent-feedback loop. It never exposes
hidden thinking, signatures, or credentials. Chat summaries omit tool-call IDs,
coordinates, raw JSON and inventory-slot details, and are capped at 180
characters. Inventory totals, block names and action failures remain useful;
a protocol return is not labeled as proof of a successful world action.
The full task, commentary, arguments and results remain unchanged in the
terminal and JSONL ledger. For a smaller spectator overlay, set Chat Text Size
to 70% in Minecraft's Chat Settings (`chatScale:0.7` in the client's options).
Vanilla anchors chat at the bottom-left. The spectator's client-only ChatMove
mod can lift it into the top-left: at the current 854x480 window, use
`chatmove.position.x:0.0`, `chatmove.position.y:0.45`, `chatWidth:0.6` and
focused/unfocused chat heights of `0.25`. No server mod is needed.
The observer must be connected with chat visible; Minecraft's display/history
limits still apply, so the JSONL ledger remains the authoritative full record.
The existing video is unchanged; the feed is visible in future recordings.
The FIFO must be on the same host and the server must be running. Write errors
stop the run explicitly rather than silently claiming that logs were delivered.

The upstream dependency tree currently has npm advisories, including a Zod 3
collection-validation advisory and Mineflayer authentication dependencies.
Keep the running integration private; it is not a hardened public service.

## Prerequisites

- Node.js 22 or newer
- A Minecraft Java server with `online-mode=false` for the local proof of concept
- Ollama running locally with the configured model, or an Anthropic API key
  for the Claude vision provider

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

Credentials belong in a private runtime environment file, not tracked source
files. They are not placed in the event schema or model prompt.

See [docs/architecture.md](docs/architecture.md) and
[docs/decisions.md](docs/decisions.md).
