import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactSecrets } from "../src/index.ts";
import { createTempMemory } from "./helpers.ts";

describe("secret redaction", () => {
  it("redacts credential-shaped text before persistence", () => {
    const samples = [
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
      "token ghp_abcdefghijklmnopqrstuvwxyz1234",
      "openai sk-abcdefghijklmnopqrstuvwxyz123456",
      "slack xoxb-1234567890-abcdef",
      "aws AKIAIOSFODNN7EXAMPLE",
      "password=super-secret",
      "api_key: abcd1234efgh",
      "-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUgwgg\n-----END PRIVATE KEY-----",
    ];

    for (const sample of samples) {
      const redacted = redactSecrets(sample);
      assert.notEqual(redacted, sample, sample);
      assert.match(redacted, /REDACTED/);
    }

    const tmp = createTempMemory();
    try {
      const event = tmp.memory.append({
        actor: "user",
        kind: "message",
        content: "use Bearer abcdefghijklmnopqrstuvwxyz and password=hunter2plus",
      });
      const stored = tmp.memory.getEvent(event.id);
      assert.ok(stored);
      assert.equal(stored.content.includes("abcdefghijklmnopqrstuvwxyz"), false);
      assert.equal(stored.content.includes("hunter2plus"), false);
      assert.match(stored.content, /REDACTED/);
    } finally {
      tmp.cleanup();
    }
  });
});
