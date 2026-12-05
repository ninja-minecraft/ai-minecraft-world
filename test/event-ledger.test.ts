import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { EventLedger } from "../src/event-ledger.js";

test("ledger links records and continues after reopening", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-world-ledger-"));
  const ledger = await EventLedger.create(directory);
  const first = await ledger.append("system.started", "Boop", { version: "test" });
  const second = await ledger.append("world.observed", "Boop", { health: 20 });

  const reopened = await EventLedger.create(directory);
  const third = await reopened.append("decision.proposed", "Boop", { action: "wait" });
  const lines = (await readFile(path.join(directory, "events.jsonl"), "utf8"))
    .trim()
    .split("\n");

  assert.equal(second.previousId, first.id);
  assert.equal(third.previousId, second.id);
  assert.equal(third.sequence, 3);
  assert.equal(lines.length, 3);
});
