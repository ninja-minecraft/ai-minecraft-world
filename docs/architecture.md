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

Observations include sampled nearby block columns in the character's forward,
back, left, and right movement directions. Each column identifies blocks below,
at feet height, and at head height, along with whether each block has collision
shapes. Unloaded blocks are `null`. Samples are not a guarantee of a clear or
safe route and do not provide pathfinding or stuck recovery.

For movement, the runtime compares horizontal position immediately before and
after execution. The measured outcome is recorded and included in subsequent
observations until another movement or a change in facing. Movement-associated
memories are skipped when the action is a dry run or makes less than 0.05
blocks of horizontal progress; the skip is recorded in the ledger. An outcome
of `no_progress` does not identify the cause and does not guarantee recovery.

## Safety boundary

The model can currently request:

- `wait`
- `say` with a short message
- `move` in a relative direction for a bounded duration, optionally jumping
- `look` at a nearby direction
- `aim` with bounded relative yaw and absolute pitch
- `place` one supplied oak-plank block against the aimed, reachable face

Unvalidated arbitrary code, commands, credentials, viewer text, and private
host configuration do not enter the prompt.

## Vision mode

The optional vision mode captures the Minecraft 1.21.4 multiplayer X11 window.
The default Ollama provider sends the PNG to a local vision model only after
checking that the model is fully GPU-loaded. The optional Anthropic provider
sends the PNG over HTTPS to the configured Claude model and requests one
`submit_decision` tool call. Both providers use the same prompt and validate
the same bounded action schema; invalid, incomplete, or failed API responses
never become actions or silently fall back to another provider.
The planner does not receive Mineflayer observations or movement measurements.
The vision loop stores its ledger and memories in a separate `vision`
subdirectory. Mineflayer is used only to execute the
validated action schema. With `DRY_RUN=true`, proposed actions and memories
are skipped. With `DRY_RUN=false`, validated actions are executed and
image-grounded memories are stored. The ledger records a hash, not the image
itself.

The camera director keeps the spectator one block above and four blocks behind
the target, facing it, with a one-second position refresh. This is a server-side
offset view, not entity spectating, so the target avatar remains visible. The
window title does not prove that the spectator is following the character or
that the window contains only game content. Camera framing must be verified
before enabling live actions. Privacy safeguards for streaming and the
streaming integration are not yet implemented.

With `AGENT_TASK` set, the assigned task replaces the instinct and memory
retrieval/storage is disabled. A short in-process history contains the last
three attempted controls and whether the last execution failed. This is
control feedback, not privileged world state or persistent memory. The
placement executor raycasts only along the model-selected aim within normal
reach and reports placement failures explicitly; no coordinates, block scans
or inventory observations enter the vision prompt.

Remote inference incurs API charges and sends the captured game view outside
the host. Keep credentials outside the repository and event ledger. A
time-limited deployment should enforce `RuntimeMaxSec` and disable automatic
restart. Stopping the vision loop cancels the provider request and prevents a
late response from executing; the shutdown handler also releases controls and
disconnects Mineflayer.

## MCP tool mode

MCP mode is a separate, explicitly launched task runner, not a resumption of
the image-only experiment. A pinned upstream Mineflayer MCP server connects to
Minecraft and communicates with one client over stdio. The client discovers
tools, limits them to the permitted set, and translates calls/results for
Claude or Ollama. Structured game state is intentionally available in this
mode. There is no model inside the MCP server itself.

Read-only tools are the default. World-changing tools require `--allow-actions`.
The client rejects slash chat commands and bounds movement and pathfinding
durations. Calls execute serially and the client enforces turn, tool-call, and
wall-clock limits. Shutdown aborts requests and closes the MCP subprocess.
Do not run two controllers with the same Minecraft username simultaneously.

`data/mcp/events.jsonl` records tool requests and returns separately from
completed actions: upstream response text can describe an unsuccessful attempt
without setting `isError`. Tool output is observation data, not instructions.
Provider errors stop the task without switching providers.
Ollama generation budgets (context, output including reasoning, and temperature)
are explicit CLI settings; model defaults still supply other sampling options.
The original short-run defaults remain unchanged, while an explicit wall-clock
deadline can extend to two hours. MCP allows GPU/CPU split inference for larger
models; the image-only runner's full-GPU requirement is unchanged.
Local HTTP transport timeouts defer to the run's abort deadline. A conservative
prompt budget evicts whole oldest completed exchanges when needed, retaining
the original task and latest complete exchange. Context omission is explicit
and requires reobservation; it is not a summary or persistent memory.

An optional observer feed summarizes visible task/model text and MCP
actions/results through the private server console as literal `tellraw`
components. Only the named spectator receives them, never the bot, so they
cannot feed back into the model's observations. Chat summaries omit IDs,
coordinates and raw JSON; full records remain in the ledger. Hidden reasoning
and provider credentials are excluded.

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
