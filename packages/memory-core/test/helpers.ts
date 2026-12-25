import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory, type Memory, type OpenMemoryOptions } from "../src/index.ts";

export interface TempMemory {
  memory: Memory;
  root: string;
  cleanup: () => void;
}

export function createTempMemory(overrides: Partial<OpenMemoryOptions> = {}): TempMemory {
  const root = mkdtempSync(join(tmpdir(), "pi-memory-"));
  const memory = openMemory({
    botId: overrides.botId ?? "planner",
    root,
    ...overrides,
  });
  return {
    memory,
    root,
    cleanup: () => {
      try {
        memory.close();
      } catch {
        // already closed
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
