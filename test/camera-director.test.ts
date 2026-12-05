import assert from "node:assert/strict";
import test from "node:test";
import { cameraFollowCommand, updatePlayers } from "../src/camera-director.js";
import { resolveX11Environment } from "../src/display-environment.js";

test("tracks connected players from server lists, joins, and departures", () => {
  const players = new Set(["stale"]);
  updatePlayers(players, "[Server thread/INFO]: There are 2 of a max of 5 players online: Boop, Viewer");
  assert.deepEqual([...players], ["Boop", "Viewer"]);
  updatePlayers(players, "[Server thread/INFO]: Boop left the game");
  assert.deepEqual([...players], ["Viewer"]);
  updatePlayers(players, "[Server thread/INFO]: Boop joined the game");
  assert.deepEqual([...players], ["Viewer", "Boop"]);
  updatePlayers(players, "[Server thread/INFO]: There are 0 of a max of 5 players online:");
  assert.equal(players.size, 0);
});

test("builds a camera command that follows one block above and behind the target", () => {
  assert.equal(
    cameraFollowCommand("Spectator", "Boop"),
    "execute as Boop at @s rotated ~ 0 positioned ^ ^1 ^-4 run tp Spectator ~ ~ ~ facing entity Boop eyes",
  );
});

test("uses display values published after the director started", () => {
  const env = resolveX11Environment("DISPLAY=:0\nXAUTHORITY=/run/user/1000/new-auth\n", {
    DISPLAY: ":9", XAUTHORITY: "/old-auth",
  });
  assert.equal(env.DISPLAY, ":0");
  assert.equal(env.XAUTHORITY, "/run/user/1000/new-auth");
  assert.throws(() => resolveX11Environment("", {}), /has not published/);
});
