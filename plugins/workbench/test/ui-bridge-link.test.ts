import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  WorkbenchUiContract,
  createWorkbenchUiClient,
  piRoamPeer,
  type WorkbenchUiReference,
} from "../contract.ts";
import { createServerFacet } from "../server.ts";
import { createTempWorkbench, locatePeer, openSeedMemory, writeBotFile } from "./helpers.ts";

/**
 * Regression (Roam QA round-2, Must Fix 3): the browser UI bridge
 * (`WorkbenchUiContract`) over a REAL two-chord-host `memoryLinkPair`.
 * Every method call goes through real chord validation — in
 * particular `requestBotRollover({ sessionId, reason })` and
 * `rollbackCognition({ botId, historyName })`, whose `reason` /
 * `historyName` args keys were missing from the shared args schema
 * and were rejected (`args/reason: unknown field`) before the fix —
 * plus `workbenchSnapshot` (the overview), `botHeader`,
 * `readConventions`/`saveConventions`, and `cognitionPanel`.
 *
 * Peer-only: skipped standalone.
 */

const located = locatePeer();
const peerReady = piRoamPeer !== null && located?.chordIndexUrl != null;

interface ChordHost {
  load(
    facets: Array<{ name: string; facet: unknown }>,
    context: unknown,
  ): Promise<{ failed: Array<{ plugin: string }> }>;
  get(type: unknown, params: unknown, context: unknown): Promise<unknown>;
  accept(link: unknown, options: unknown, context: unknown): void;
  connect(link: unknown, options: unknown, context: unknown): void;
  close(): Promise<void>;
}

describe("UI bridge over two real chord hosts (peer installed)", () => {
  it(
    "snapshot/header/conventions/cognition/rollback/rollover cross the link with schema-valid args",
    { skip: !peerReady, timeout: 60_000 },
    async () => {
      const chord = (await import(located!.chordIndexUrl!)) as {
        createHost(options: Record<string, unknown>): ChordHost;
        memoryLinkPair(): [unknown, unknown];
      };
      const peer = piRoamPeer as unknown as { Server(): unknown; BACKGROUND_CONTEXT: object };
      const BG = peer.BACKGROUND_CONTEXT;

      const tmp = createTempWorkbench();
      const hostErrors: string[] = [];
      const onError = (error: { error?: { message?: string }; message?: string }): void => {
        hostErrors.push(error.error?.message ?? error.message ?? "host error");
      };
      let hostA: ChordHost | undefined;
      let hostB: ChordHost | undefined;
      try {
        tmp.server.store.registerBot({ botId: "planner", name: "planner", workspaceId: "ws-a" });
        const bot = await tmp.server.ensureBotSession("planner");
        assert.ok(bot.sessionId);
        const sessionId = bot.sessionId;
        writeBotFile(tmp.dataDir, "planner", "conventions.md", "- 先确认方案再派工\n");

        // cognition v1 -> v2 (v1 lands in cognition.history/).
        const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
        const event = seed.append({ actor: "user", kind: "message", content: "种子事件" });
        seed.rewriteCognition("# 认知 v1\n");
        seed.rewriteCognition("# 认知 v2\n");
        seed.close();
        assert.ok(Number.isFinite(event.id));

        hostA = chord.createHost({ address: peer.Server(), principal: { kind: "server" }, onError, readyTimeout: 5000 });
        const serverLoad = await hostA.load(
          [{ name: "lihui.workbench.server", facet: createServerFacet(() => tmp.server) }],
          BG,
        );
        assert.deepEqual(serverLoad.failed, [], "server facet (bridge + UI contract) must load");

        hostB = chord.createHost({ principal: { kind: "browser" }, onError, readyTimeout: 5000 });
        const [linkA, linkB] = chord.memoryLinkPair();
        hostA.accept(linkA, { principal: { kind: "browser" }, trusted: true }, BG);
        hostB.connect(linkB, { principal: { kind: "server" }, trusted: true }, BG);

        // The browser-side reference, then the typed client over it: every
        // call below crosses the link through real chord args validation.
        await hostB.load([], BG);
        const reference = (await hostB.get(WorkbenchUiContract, {}, BG)) as WorkbenchUiReference;
        assert.equal(typeof reference.requestBotRollover, "function", "host.get must yield the UI reference");
        const client = createWorkbenchUiClient(reference, () => BG);

        // Overview snapshot.
        const snapshot = await client.workbenchSnapshot();
        const group = snapshot.workspaces.find((entry) => entry.workspace.workspaceId === "ws-a");
        assert.ok(group, "snapshot groups the registered workspace");
        assert.ok(group.bots.some((entry) => entry.bot.botId === "planner"), "snapshot lists the Bot");

        // Bot header (session-scoped).
        const header = await client.botHeader(sessionId);
        assert.equal(header.botId, "planner");
        assert.equal(header.pendingRollover, false);

        // Conventions: UI read, then UI save lands verbatim on disk.
        const before = await client.readConventions("planner");
        assert.equal(before.content, "- 先确认方案再派工\n");
        const saved = await client.saveConventions("planner", "- 改后约定：先写测试\n");
        assert.equal(saved.content, "- 改后约定：先写测试\n");
        assert.equal(
          readFileSync(join(tmp.dataDir, "bots", "planner", "conventions.md"), "utf8"),
          "- 改后约定：先写测试\n",
        );

        // Cognition panel: current v2 + history v1; rollback via `historyName`.
        const panel = await client.cognitionPanel("planner");
        assert.equal(panel.current, "# 认知 v2\n");
        assert.equal(panel.history.length, 1);
        const historyName = panel.history[0]!.name;
        const rolled = await client.rollbackCognition("planner", historyName);
        assert.equal(rolled.panel.current, "# 认知 v1\n", "rollback over the link restores the picked version");
        // The replaced v2 was snapshotted into history (still capped).
        assert.ok(rolled.panel.history.length >= 1);
        assert.ok(rolled.panel.history.some((entry) => entry.content === "# 认知 v2\n"));

        // Manual rollover request via `reason`: persists pending only.
        const pending = await client.requestBotRollover(sessionId, "manual");
        assert.equal(pending.pending_rollover, "manual");
        const headerAfter = await client.botHeader(sessionId);
        assert.equal(headerAfter.pendingRollover, true);
        assert.equal(headerAfter.part, pending.part, "request alone never cuts a segment mid-turn");

        assert.deepEqual(hostErrors, []);
      } finally {
        await hostB?.close().catch(() => undefined);
        await hostA?.close().catch(() => undefined);
        tmp.cleanup();
      }
    },
  );
});
