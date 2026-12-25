import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { openMemory } from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

describe("event persistence", () => {
  it("keeps appended events after close and reopen", () => {
    const tmp = createTempMemory();
    try {
      const first = tmp.memory.append({
        actor: "user",
        kind: "message",
        sessionId: "s1",
        content: "端口镜像方案需要先确认",
      });
      const second = tmp.memory.append({
        actor: "bot",
        kind: "message",
        sessionId: "s1",
        content: "Waiting for confirmation.",
      });
      tmp.memory.close();

      const reopened = openMemory({ botId: "planner", root: tmp.root });
      try {
        const a = reopened.getEvent(first.id);
        const b = reopened.getEvent(second.id);
        assert.equal(a?.content, "端口镜像方案需要先确认");
        assert.equal(b?.content, "Waiting for confirmation.");
        assert.equal(a?.session_id, "s1");
        const window = reopened.memory_read({ event_id: first.id, before: 0, after: 1 });
        assert.equal(window.events.length, 2);
      } finally {
        reopened.close();
      }
    } finally {
      tmp.cleanup();
    }
  });

  it("uses WAL journal mode", () => {
    const tmp = createTempMemory();
    try {
      tmp.memory.append({ actor: "user", kind: "message", content: "wal mode check" });
      tmp.memory.close();

      const db = new DatabaseSync(join(tmp.root, "events.sqlite"), { readOnly: true });
      try {
        const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
        assert.equal(row.journal_mode, "wal");
      } finally {
        db.close();
      }
    } finally {
      tmp.cleanup();
    }
  });
});
