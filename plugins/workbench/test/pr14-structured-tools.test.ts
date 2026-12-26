// PR #14 §2 tests: every Bot-facing tool that returns
// `structuredOutput` declares an accurate `structuredOutputSchema`
// (Pi Roam 1.11 marks a schema-less structured value invalid and
// flags the successful call `isError`). Success results validate
// against their schemas — with a local schema-subset validator
// standalone, and with the REAL pi-schema compiler (the one Pi
// Roam's harness validates with) when the peer is installed.
// Error results stay readable `isError` text with NO
// structuredOutput, which never violates the schema contract.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ToolRegistration } from "../host.ts";
import { BotWorker } from "../worker.ts";
import {
  FakeConversation,
  FakeHarness,
  createTempWorkbench,
  extensionTool,
  openSeedMemory,
  type TempWorkbench,
} from "./helpers.ts";

const ALL_NINE = [
  "memory_search",
  "memory_read",
  "memory_episodes",
  "memory_query",
  "memory_bookmark",
  "delegate_to_agent",
  "check_delegation",
  "cancel_delegation",
  "update_bot_profile",
] as const;

/** Minimal validator for the schema subset these tools declare. */
function validateSchema(schema: unknown, value: unknown, path = "$"): string[] {
  if (schema === null || typeof schema !== "object") return [];
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.anyOf)) {
    return s.anyOf.some((sub) => validateSchema(sub, value, path).length === 0)
      ? []
      : [`${path}: anyOf mismatch`];
  }
  const errors: string[] = [];
  if (Array.isArray(s.enum) && !s.enum.includes(value)) {
    errors.push(`${path}: enum mismatch`);
  }
  const types = Array.isArray(s.type) ? s.type : typeof s.type === "string" ? [s.type] : [];
  for (const type of types) {
    if (type === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) {
      errors.push(`${path}: expected object`);
    } else if (type === "array" && !Array.isArray(value)) {
      errors.push(`${path}: expected array`);
    } else if (type === "string" && typeof value !== "string") {
      errors.push(`${path}: expected string`);
    } else if (type === "integer" && !(typeof value === "number" && Number.isInteger(value))) {
      errors.push(`${path}: expected integer`);
    } else if (type === "boolean" && typeof value !== "boolean") {
      errors.push(`${path}: expected boolean`);
    } else if (type === "null" && value !== null) {
      errors.push(`${path}: expected null`);
    }
  }
  if (errors.length > 0) return errors;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const required = Array.isArray(s.required) ? (s.required as string[]) : [];
    for (const key of required) {
      if (!(key in record)) errors.push(`${path}.${key}: required missing`);
    }
    const properties = (s.properties ?? {}) as Record<string, unknown>;
    for (const [key, propSchema] of Object.entries(properties)) {
      if (key in record) errors.push(...validateSchema(propSchema, record[key], `${path}.${key}`));
    }
  }
  if (Array.isArray(value) && s.items !== undefined) {
    value.forEach((item, index) => {
      errors.push(...validateSchema(s.items, item, `${path}[${index}]`));
    });
  }
  return errors;
}

async function setupWorker(tmp: TempWorkbench): Promise<{ sessionId: string; worker: BotWorker }> {
  tmp.server.store.registerBot({ botId: "planner", name: "Planner", workspaceId: "ws-a", mainModel: "main-model" });
  const bot = await tmp.server.ensureBotSession("planner");
  assert.ok(bot.sessionId);
  const worker = new BotWorker({
    sessionId: bot.sessionId,
    bridge: tmp.server,
    harness: new FakeHarness(new FakeConversation(bot.sessionId, [
      { role: "system", content: "You are Planner.", timestamp: 1 },
      { role: "user", content: "验收结构化输出", timestamp: 2 },
    ])),
  });
  return { sessionId: bot.sessionId, worker };
}

interface ToolOutcome {
  tool: ToolRegistration;
  result: Awaited<ReturnType<ToolRegistration["execute"]>>;
}

async function runSuccesses(
  tmp: TempWorkbench,
): Promise<{ outcomes: ToolOutcome[]; sessionId: string; worker: BotWorker }> {
  const { sessionId, worker } = await setupWorker(tmp);
  const captured = await tmp.server.captureEvents(sessionId, {
    events: [
      {
        actor: "user" as const,
        kind: "message" as const,
        content: "结构化输出验收 zzpr14struct",
        ts: "2026-12-25T00:00:00.000Z",
        dedupeKey: "msg:pr14:struct",
      },
    ],
  });
  const eventId = captured.eventIds[0] ?? 1;
  const seed = openSeedMemory(tmp.dataDir, "planner", "ws-a");
  try {
    seed.createEpisode({
      kind: "chat_segment",
      title: "结构化片段 zzpr14struct",
      summary: "结构化片段摘要 zzpr14struct",
      startEventId: eventId,
      endEventId: eventId,
    });
  } finally {
    seed.close();
  }

  const exec = (name: string, args: Record<string, unknown>) =>
    extensionTool(worker, name).execute(args, { conversationId: sessionId }, {});

  const outcomes: ToolOutcome[] = [];
  const push = async (
    name: string,
    _args: Record<string, unknown>,
    result: Promise<ToolOutcome["result"]>,
  ) => {
    outcomes.push({ tool: extensionTool(worker, name), result: await result });
  };
  await push("memory_search", {}, exec("memory_search", { query: "结构化输出验收" }));
  await push("memory_read", {}, exec("memory_read", { event_id: eventId }));
  await push("memory_episodes", {}, exec("memory_episodes", {}));
  await push("memory_query", {}, exec("memory_query", { sql: "SELECT id, content FROM events LIMIT 5" }));
  await push("memory_bookmark", {}, exec("memory_bookmark", { note: "请记住结构化验收口径 zzpr14struct" }));
  await push("update_bot_profile", {}, exec("update_bot_profile", { profile: "负责结构化验收" }));
  const delegate = await exec("delegate_to_agent", { role: "dev", brief: "实现结构化验收 zzpr14struct" });
  outcomes.push({ tool: extensionTool(worker, "delegate_to_agent"), result: delegate });
  const execId = (delegate.structuredOutput as { execId?: string } | undefined)?.execId;
  assert.ok(execId, "delegate_to_agent success carries execId");
  await push("check_delegation", {}, exec("check_delegation", { execId }));
  await push("check_delegation", {}, exec("check_delegation", {}));
  // Replace the duplicate check entry name sanity: second check is the list form.
  outcomes[outcomes.length - 1]!.tool = extensionTool(worker, "check_delegation");
  await push("cancel_delegation", {}, exec("cancel_delegation", { execId }));
  return { outcomes, sessionId, worker };
}

describe("PR #14 §2 structuredOutputSchema on all nine tools", () => {
  it("every tool returning structuredOutput declares a schema; successes validate and are not errors", async () => {
    const tmp = createTempWorkbench();
    try {
      const { outcomes } = await runSuccesses(tmp);
      assert.equal(outcomes.length, 10, "9 tools (check_delegation exercised in both forms)");
      for (const name of ALL_NINE) {
        const { outcomes: check } = { outcomes };
        assert.ok(check.some((o) => o.tool.name === name), `${name} exercised`);
      }
      for (const { tool, result } of outcomes) {
        assert.ok(
          tool.structuredOutputSchema !== undefined && typeof tool.structuredOutputSchema === "object",
          `${tool.name} must declare structuredOutputSchema`,
        );
        assert.notEqual(result.isError, true, `${tool.name} success must not be flagged error: ${JSON.stringify(result.output)}`);
        assert.ok("structuredOutput" in result && result.structuredOutput !== undefined, `${tool.name} success carries structuredOutput`);
        const errors = validateSchema(tool.structuredOutputSchema, result.structuredOutput);
        assert.deepEqual(errors, [], `${tool.name} structuredOutput must match its schema`);
      }
      // Spot-check the values code mode would receive.
      const bookmark = outcomes.find((o) => o.tool.name === "memory_bookmark");
      assert.ok(Number.isInteger((bookmark?.result.structuredOutput as { bookmarkEventId?: unknown })?.bookmarkEventId));
      const profile = outcomes.find((o) => o.tool.name === "update_bot_profile");
      assert.equal((profile?.result.structuredOutput as { profile?: string })?.profile, "负责结构化验收");
    } finally {
      tmp.cleanup();
    }
  });

  it("error paths return readable isError results with NO structuredOutput (schema contract)", async () => {
    const tmp = createTempWorkbench();
    try {
      const { sessionId, worker } = await setupWorker(tmp);
      const exec = (name: string, args: Record<string, unknown>, conversationId = sessionId) =>
        extensionTool(worker, name).execute(args, { conversationId }, {});

      const cases: Array<{ name: string; result: ToolOutcome["result"] }> = [
        { name: "update_bot_profile", result: await exec("update_bot_profile", {}) },
        { name: "memory_bookmark", result: await exec("memory_bookmark", { note: "  " }) },
        { name: "memory_query", result: await exec("memory_query", { sql: "DELETE FROM events" }) },
        { name: "delegate_to_agent", result: await exec("delegate_to_agent", { role: "dev" }) },
        { name: "cancel_delegation", result: await exec("cancel_delegation", { execId: "exec-nope" }) },
        { name: "memory_search", result: await exec("memory_search", { query: "x" }, "999") },
        { name: "update_bot_profile", result: await exec("update_bot_profile", { profile: "y" }, "999") },
      ];
      for (const { name, result } of cases) {
        assert.equal(result.isError, true, `${name} failure must be isError`);
        assert.equal(result.structuredOutput, undefined, `${name} error must omit structuredOutput`);
        const text = JSON.stringify(result.output ?? []);
        assert.ok(text.length > 2, `${name} error carries a readable reason`);
        // The omitted structured value is exactly what the schema
        // contract allows on errors (real-compiler rule asserted in
        // the peer-validation test below).
      }
      assert.match(JSON.stringify(cases[0]?.result.output ?? []), /requires a name/);
    } finally {
      tmp.cleanup();
    }
  });

  it("peer validation: the REAL pi-schema compiler accepts every success (and would reject the old schema-less shape)", async (t) => {
    const specifier = "@earendil-works/pi-schema";
    let piSchema: { compile?: (schema: unknown, options?: Record<string, unknown>) => { check: (value: unknown) => boolean } };
    try {
      piSchema = (await import(specifier)) as typeof piSchema;
    } catch {
      t.skip("peer pi-schema not installed (standalone run)");
      return;
    }
    assert.equal(typeof piSchema.compile, "function", "pi-schema compile available");
    const compile = piSchema.compile!;

    // The Durable rule (harness/tool.js structuredOutputError), replicated:
    const durableAccepts = (tool: ToolRegistration, result: ToolOutcome["result"]): boolean => {
      const schema = tool.structuredOutputSchema;
      if (schema === undefined) return result.structuredOutput === undefined;
      if (result.structuredOutput === undefined) return result.isError === true;
      return compile(schema, { unresolvedRefs: "reject" }).check(result.structuredOutput);
    };

    const tmp = createTempWorkbench();
    try {
      const { outcomes, sessionId, worker } = await runSuccesses(tmp);
      for (const { tool, result } of outcomes) {
        assert.ok(durableAccepts(tool, result), `real Pi Roam validation must accept ${tool.name} success`);
      }
      // The pre-PR14 bug shape: structuredOutput with NO schema declared
      // is invalid structured output under the same real rule.
      const legacyTool = { name: "memory_search", structuredOutputSchema: undefined } as ToolRegistration;
      assert.equal(
        durableAccepts(legacyTool, { structuredOutput: [], output: [] }),
        false,
        "schema-less structuredOutput reproduces the original bug under real validation",
      );
      // Error results without structuredOutput pass the real rule.
      const tool = extensionTool(worker, "update_bot_profile");
      const failed = await tool.execute({}, { conversationId: sessionId }, {});
      assert.ok(durableAccepts(tool, failed), "error without structuredOutput passes real validation");
    } finally {
      tmp.cleanup();
    }
  });
});
