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

## Rig energy statistics (Tuya India)

`python3 scripts/tuya_energy.py` is a one-shot Python 3.9+ collector using only
the standard library. It authenticates against `https://openapi.tuyain.com`,
checks that `add_ele` supports `sum`, and requests daily cloud aggregates from
the later of device activation or the current month's start through today.
It never reads live device status, consumes DP 17 events, or sends commands.

Provide `TUYA_ACCESS_ID`, `TUYA_ACCESS_KEY`, and `TUYA_DEVICE_ID` privately
through the runtime environment. The non-secret activation timestamp is
hardcoded as `2026-12-06T01:14:15+05:30` in `scripts/tuya_energy.py`, interpreting
the reported activation time as India time; no activation environment variable
is needed. Month boundaries use `Asia/Kolkata`; the data
center alone does not establish the device/app's statistics timezone.
Confirm the app uses the same calendar-day boundaries before trusting totals.

The output defaults to ignored `data/energy/latest.json`, atomically replaced
only after a successful reading, and is also printed as JSON. No identifiers,
credentials, or tokens are included. API/network/invalid-data failures exit
nonzero without overwriting the previous reading. Consumers must check
`fetched_at` for freshness and must not display an old reading as current.
An empty response is an error, not zero consumption.

Tuya's generic statistics documentation does **not** specify the plug's
aggregate energy units/scale. Initially `reported_kwh` is null and
`conversion_status` is `unverified`; `daily_raw` and `raw_reported_total`
are available for comparison. After confirming the cloud values against the
app's kWh history, supply `--kwh-per-unit 1` if the aggregates are already kWh,
or the confirmed multiplier otherwise. Do not apply live-DP scaling blindly.
`configured` records your supplied conversion, not independent verification.

For six-hour scheduling, create a mode-600 shell environment file **outside
the repository**, e.g. `~/.config/ai-minecraft-world/tuya.env`, using an editor
(never paste secrets into chat or shell history). It should contain the three
environment assignments above. Install this cron entry on the Ubuntu rig,
replacing `/absolute/project/path` with the deployed checkout:

```cron
0 */6 * * * /bin/sh -c 'set -a; . "$HOME/.config/ai-minecraft-world/tuya.env" || exit 1; set +a; cd /absolute/project/path && /usr/bin/python3 scripts/tuya_energy.py' >> "$HOME/.config/ai-minecraft-world/tuya-energy.log" 2>&1
```

Add the confirmed conversion option to that command when ready. Cron runs
at hours 0, 6, 12, and 18 in the scheduler's timezone. Do not install the job
before credentials and a live reading have been verified.

`partial_month` flags activation after month start, and `missing_days` lists
unreported dates. The total is only the sum of **reported** days, with today's
bucket provisional. Daily precision includes the entire activation-day
bucket, not an exact timestamp cutoff; confirm no older readings remain in
that bucket. Re-linking can reset energy history: without an old baseline,
label the stream value "kWh since tracking started", not a full-month total.
No OBS overlay or stream restart is performed by this collector.

Official references:
[Device Data Statistics](https://developer.tuya.com/en/docs/cloud/device-data-statistic?id=Ka7g7nvnad1rm),
[India endpoint and request headers](https://developer.tuya.com/en/docs/iot/api-request?id=Ka4a8uuo1j4t4),
and [request signing](https://developer.tuya.com/en/docs/iot/new-singnature?id=Kbw0q34cs2e5g).
The Statistics service and product configuration must allow these requests;
app history alone does not establish cloud API access. Do not purchase
subscriptions before verifying access.

Run focused tests with
`python3 -m unittest discover -s test -p 'tuya_energy_test.py'`.

### Message-stream alternative

When the Statistics API is unavailable, `scripts/tuya_events.py` records the
plug's **reported energy increments**, not estimates integrated from watts.
This is a separate collector and database; the cloud-statistics script above
remains unchanged. It needs only an **outbound** TLS connection to
`mqe.tuyain.com:7285`: no public/static IP, port forwarding, or inbound HTTP
server is required. Internet access and Message Service entitlement are needed;
availability and pricing depend on your project, not on this script.

Enable the project's Message Service, release/enable a production reporting
rule for this plug, and keep its default production subscription. Configure
**one** reporting family: IoT Core `devicePropertyMessage` (protocol 1000,
the collector default) or legacy device reporting (protocol 4,
`--protocol 4`). Do not enable both for energy: the same underlying report can
appear in both formats. An energy event from the alternate protocol causes an
explicit error **without acknowledging it**; correct the rule/collector
configuration before retrying with a separate database.

Install the message dependencies in a dedicated environment outside the
checkout, then perform a bounded qualification run from the deployed project:

```sh
python3 -m venv "$HOME/ai-minecraft-world-runtime/tuya-venv"
"$HOME/ai-minecraft-world-runtime/tuya-venv/bin/python" -m pip install -r requirements-energy.txt
# Load the existing private shell environment without displaying it.
set -a
. "$HOME/.config/ai-minecraft-world/tuya.env"
set +a
"$HOME/ai-minecraft-world-runtime/tuya-venv/bin/python" scripts/tuya_events.py --listen-seconds 120
```

The same three private environment variables are used. At startup, the
collector reads the `add_ele` **specification**, not live energy status, and
derives its conversion from the reported unit and scale. The current plug
reports kWh, scale 3: raw `5` is `0.005 kWh`. This scaling is for raw event
values; do not apply it blindly to cloud-statistics results.

SQLite `data/energy/events.sqlite3` stores unique report-ID hashes, event
timestamps and integer increments. Commit precedes individual acknowledgement;
redelivery after a crash does not add the same `dataId` twice. Equal values
and equal timestamps with **different** report IDs still count separately.
Query-response snapshots are excluded. Database/device/schema/protocol changes,
conflicting duplicate identities, invalid values, and decryption failures are
explicit errors, not silently discarded energy. No raw payloads, device IDs,
tokens, or credentials are logged; TLS certificates and hostname are verified.

`data/energy/events-latest.json` is an atomic snapshot with the India-calendar
month, received kWh, event count, connection state and last-message time.
No energy events means null kWh, not a verified zero. The snapshot always
labels coverage as **received events only**, never a complete monthly total.
Compare accumulated increments against the app before putting them on stream.
The first increment can span time before listener startup. Reports from before
activation and other months are excluded from the current-month total.
Retained messages may replay after reconnect, but queue retention, device
reporting and outage coverage must be checked; historical gaps are not invented
or filled with zero. Keep the database across restarts and check freshness and
connection state before displaying a reading.

After successful qualification, run the collector continuously as a systemd
user service (omit `--listen-seconds`), using the private `EnvironmentFile`,
`UMask=0077`, `Restart=on-failure`, and the virtual environment's interpreter.
This is **not** a six-hour cron job: it must stay connected to receive events.
Do not enable a service until live energy events are verified. No OBS changes
or stream restart are performed.

Protocol references:
[Tuya message types](https://developer.tuya.com/en/docs/iot/message-type?id=Kavqerli65a1u),
[message service setup](https://developer.tuya.com/en/docs/iot/manage-messages?id=Ka49p7loog3ze),
and [official Python Pulsar examples](https://github.com/tuya/tuya-pulsar-sdk-python/tree/3148d00234c4ef47b26bb43aaf7a0d4e0ee86e61).
Run both collectors' tests in the virtual environment with
`python -m unittest discover -s test -p 'tuya_*test.py'`.

### OBS monthly energy text

`scripts/obs-energy.mjs` creates the enabled `Boop Rig Energy This Month`
FreeType source in OBS scene `main`, initially at the top-right of the
1280×720 output. Existing source transforms are never reset, so edits made in
OBS persist across refreshes and service restarts.
It reads the local collector snapshot, shows `Rig energy <month>: <kWh>`,
and internally requires partial-tracking metadata rather than treating it as
a complete utility month. The public label is shortened to
`Rig energy consumption <month>: <kWh>`. The service refreshes immediately when OBS becomes available, when a
YouTube stream transitions from stopped to active, and every six hours.
It never starts or restarts streaming.

Valid readings are cached privately in `data/energy/obs-energy-cache.json`.
If the live snapshot is unavailable, the overlay keeps the last valid value
and adds `(stale)` without exposing internal timestamps. Missing, nonnumeric,
future-claiming, or full-month-unverified payloads are rejected. The source
remains active without blocking the Minecraft controller or energy collection.

Test formatting and fallback behavior with
`node --test test/obs-energy.test.mjs`. The persistent user unit is installed
on the Ubuntu rig as `ai-minecraft-energy-overlay.service`.

### One-time unattended YouTube stream-key setup

YouTube's interactive OBS service asks the desktop user to select a broadcast
after some reboots. For unattended recovery, use the channel's **persistent**
RTMP stream key in custom RTMP mode instead.

Copy the key only inside YouTube Studio, then run this on the Ubuntu rig:

```sh
cd ~/ai-minecraft-world-runtime/project
./scripts/configure-youtube-rtmp.sh
```

Paste the key at the hidden prompt. The helper sends it only to local OBS
WebSocket at `127.0.0.1:4455`, verifies the retained settings, never prints the
key, and clears its environment variable on exit. It switches OBS to custom
RTMP using `rtmp://a.rtmp.youtube.com/live2`; no website, browser automation,
stream creation API, or external secret store is used.

The key remains an account credential. Do not paste it into chat, arguments,
shell history, source files, or logs. Reset/re-enter it if YouTube reports it
compromised or if the key is changed. The existing broadcast/persistent-key
configuration can then be resumed by the local watchdog without a
select-broadcast dialog.

### Automatic YouTube broadcast recovery

`scripts/youtube-live-controller.mjs` is the unattended fallback for YouTube
broadcasts that ended while the rig was offline. It performs no browser
automation and never stores credentials in the repository.

One-time Google Cloud preparation:

1. Enable **YouTube Data API v3** in a Google Cloud project.
2. Configure OAuth consent and create a **Desktop app** OAuth client.
3. Download its client JSON to the Ubuntu rig at
   `~/.config/ai-minecraft-world/google-youtube-client.json`, mode 600.

Authorize from an Ubuntu desktop terminal:

```sh
cd ~/ai-minecraft-world-runtime/project
node scripts/youtube-live-controller.mjs authorize
```

Use the runtime Node if `node` is not on PATH:
`~/ai-minecraft-world-runtime/node/bin/node scripts/youtube-live-controller.mjs authorize`.
The local callback listener obtains and stores a refresh token at
`~/.config/ai-minecraft-world/google-youtube-token.json`, also mode 600.
Grant access only to the channel account. The script requests
`youtube.force-ssl`, the write scope required to create/bind/transition live
broadcasts. Revocation is available from the Google Account permissions page.

At boot, the controller:

1. Reuses the latest active/ready broadcast, otherwise creates a new public one.
2. Reuses its stored reusable RTMP stream, otherwise creates one.
3. Binds them and waits for the Minecraft PipeWire capture to have pixels.
4. Configures OBS with the API-returned stream URL/key and starts ingest.
5. Waits for active YouTube ingest, transitions the broadcast to live, and
   privately publishes the new video ID to the website's stable `/live` route.
6. Polls every five minutes. A new broadcast is created only if the previous one
   is completed/revoked or no active event exists—not on every reconnect.

The controller state stores IDs, not stream keys. Tokens and OAuth client
credentials stay in mode-600 files outside the repository. The OBS profile
contains YouTube's RTMP key in its normal private configuration as before.
API/network/stream errors are sanitized; token and stream-key values are never
logged.

The related systemd service uses:
`~/.config/ai-minecraft-world/youtube.env`, containing only
`YOUTUBE_LIVE_PUBLISH_URL` and `YOUTUBE_LIVE_PUBLISH_TOKEN`. Do not put OAuth
tokens or client secrets in that file. Enable `ai-minecraft-youtube-live.service`
only after running the authorization and live-state private endpoint migration.
Stop/disable the older `ai-minecraft-stream-watchdog.service`; the controller
owns broadcast state and OBS start/recovery.

Cost/quota: Google assigns 10,000 YouTube Data API units per day by default.
The live-broadcast and live-stream list, insert, bind, and transition methods
used here each cost one unit. A normal steady-state cycle uses at most roughly
864 units/day, plus a few units when creating a replacement broadcast. This
does not create a per-request charge; exceeding quota blocks API calls until
the daily quota resets at midnight Pacific Time unless Google grants more.
Google Cloud may still require project and consent-screen setup. No paid
VPS/relay is added by this controller.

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
Hitting a bound reports an incomplete task, not success.
For continuous local operation, add `--unlimited` with `--provider ollama`.
This removes the overall deadline and turn/tool-call budgets, recorded as
`null` in the ledger. It is rejected for the paid Anthropic provider.
Per-request timeouts, context/output-token limits, world-action safeguards,
and SIGTERM/SIGINT cancellation still apply. A model reply without tool calls
still ends the run; a continuous systemd service can restart it. Ensure its
`RuntimeMaxSec` is unset or `infinity` for unlimited operation.

Each run starts one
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
