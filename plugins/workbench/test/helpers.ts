import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkbenchStore } from "../store.ts";

export interface TempStore {
  store: WorkbenchStore;
  /** The store's data directory (registry + three layers). */
  dataDir: string;
  /** A fresh project directory outside the data directory. */
  projectDir: string;
  cleanup: () => void;
}

export function createTempStore(): TempStore {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-workbench-data-"));
  const projectDir = mkdtempSync(join(tmpdir(), "pi-workbench-project-"));
  const store = new WorkbenchStore({ dataDir });
  return {
    store,
    dataDir,
    projectDir,
    cleanup: () => {
      try {
        store.close();
      } catch {
        // already closed
      }
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    },
  };
}

export function reopenStore(dataDir: string): WorkbenchStore {
  return new WorkbenchStore({ dataDir });
}
