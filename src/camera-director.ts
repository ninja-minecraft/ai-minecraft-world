import { execFile, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const cameraUpdateIntervalMs = 1000;

export function updatePlayers(players: Set<string>, line: string): void {
  const list = line.match(/There are \d+ of a max of \d+ players online:\s*(.*)$/);
  if (list) {
    players.clear();
    for (const name of list[1]?.split(",") ?? []) {
      if (name.trim()) players.add(name.trim());
    }
    return;
  }
  const event = line.match(/:\s+([A-Za-z0-9_]{1,16}) (joined|left) the game$/);
  if (event?.[1] && event[2] === "joined") players.add(event[1]);
  if (event?.[1] && event[2] === "left") players.delete(event[1]);
}

export function cameraFollowCommand(viewer: string, target: string): string {
  return `execute as ${target} at @s rotated ~ 0 positioned ^ ^1 ^-4 run tp ${viewer} ~ ~ ~ facing entity ${target} eyes`;
}

async function main(): Promise<void> {
  const viewer = process.env.CAMERA_USERNAME;
  const target = process.env.MINECRAFT_USERNAME ?? "Boop";
  if (!viewer || !/^[A-Za-z0-9_]{1,16}$/.test(viewer) ||
      !/^[A-Za-z0-9_]{1,16}$/.test(target)) {
    throw new Error("Valid CAMERA_USERNAME and MINECRAFT_USERNAME are required.");
  }
  const fifo = path.join(os.homedir(), "ai-minecraft-world-runtime/minecraft/console.fifo");
  const { stdout } = await execFileAsync("journalctl", [
    "--user", "-u", "minecraft.service", "-n", "0", "--show-cursor", "--no-pager", "-o", "cat",
  ], { timeout: 5000 });
  const cursor = stdout.match(/-- cursor: ([^\s]+)/)?.[1];
  if (!cursor) throw new Error("Could not obtain the Minecraft server journal cursor.");
  const journal = spawn("journalctl", [
    "--user", "-u", "minecraft.service", "--follow", `--after-cursor=${cursor}`, "--no-pager", "-o", "cat",
  ], { stdio: ["ignore", "pipe", "inherit"] });
  journal.once("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });
  journal.once("exit", (code) => {
    console.error(`Minecraft journal monitoring ended (exit ${code}).`);
    process.exitCode = 1;
    clearInterval(timer);
  });
  const players = new Set<string>();
  let commandPending = false;
  const follow = async () => {
    if (!players.has(viewer) || !players.has(target) || commandPending) return;
    commandPending = true;
    try {
      await writeFile(fifo, `${cameraFollowCommand(viewer, target)}\n`);
    } finally {
      commandPending = false;
    }
  };
  const lines = createInterface({ input: journal.stdout });
  lines.on("line", (line) => {
    updatePlayers(players, line);
    if (line.includes("joined the game") || line.includes("players online:")) {
      void follow().catch((error: unknown) => console.error("Camera follow failed:", error));
    }
  });
  const timer = setInterval(() => {
    void follow().catch((error: unknown) => console.error("Camera follow failed:", error));
  }, cameraUpdateIntervalMs);
  await writeFile(fifo, "list\n");
  console.log(`Camera director maintaining an offset view of ${target} for ${viewer}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
