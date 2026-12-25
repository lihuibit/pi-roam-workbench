import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openMemory } from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

describe("memory_episodes visibility isolation", () => {
  it("never exposes another bot's episodes, whatever filters are passed", () => {
    const tmp = createTempMemory({ botId: "botA", workspaceId: "ws-a" });
    const other = openMemory({ botId: "botB", workspaceId: "ws-b", root: tmp.root });
    try {
      const a1 = tmp.memory.append({ actor: "user", kind: "message", content: "alpha event one" });
      const a2 = tmp.memory.append({ actor: "user", kind: "message", content: "alpha event two" });
      const epA = tmp.memory.createEpisode({
        kind: "chat_segment",
        title: "alpha segment",
        summary: "alpha summary",
        startEventId: a1.id,
        endEventId: a2.id,
      });

      const b1 = other.append({ actor: "user", kind: "message", content: "bravo event one" });
      const b2 = other.append({ actor: "user", kind: "message", content: "bravo event two" });
      const epB = other.createEpisode({
        kind: "chat_segment",
        title: "bravo segment",
        summary: "bravo summary",
        startEventId: b1.id,
        endEventId: b2.id,
      });

      const ids = (cards: Array<{ id: number }>) => cards.map((card) => card.id);

      assert.deepEqual(ids(tmp.memory.memory_episodes()), [epA.id]);
      assert.deepEqual(ids(other.memory_episodes()), [epB.id]);

      assert.deepEqual(ids(tmp.memory.memory_episodes({ since: "2000-01-01T00:00:00.000Z" })), [epA.id]);
      assert.deepEqual(ids(tmp.memory.memory_episodes({ scope: "bot" })), [epA.id]);
      assert.deepEqual(ids(other.memory_episodes({ scope: "bot" })), [epB.id]);

      assert.deepEqual(tmp.memory.memory_episodes({ botId: "botB" }), []);
      assert.deepEqual(tmp.memory.memory_episodes({ workspaceId: "ws-b" }), []);
      assert.deepEqual(other.memory_episodes({ botId: "botA" }), []);
      assert.deepEqual(other.memory_episodes({ workspaceId: "ws-a" }), []);

      assert.deepEqual(ids(tmp.memory.memory_episodes({ botId: "botA" })), [epA.id]);
      assert.deepEqual(ids(tmp.memory.memory_episodes({ workspaceId: "ws-a" })), [epA.id]);
      assert.deepEqual(ids(tmp.memory.memory_episodes({ scope: "bot", botId: "botA" })), [epA.id]);

      assert.deepEqual(
        tmp.memory.memory_episodes({
          scope: "bot",
          botId: "botB",
          since: "2000-01-01T00:00:00.000Z",
        }),
        [],
      );
    } finally {
      other.close();
      tmp.cleanup();
    }
  });
});
