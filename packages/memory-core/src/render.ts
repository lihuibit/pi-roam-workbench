import type { DatabaseSync } from "node:sqlite";
import { listEpisodes } from "./events.ts";
import type { MemoryFiles } from "./files.ts";

export interface RenderedContext {
  staticPrefix: string;
  epochSnapshot: string;
  deltaTail: string;
}

export interface ContextRendererOptions {
  files: MemoryFiles;
  db: DatabaseSync;
  botId?: string;
  workspaceId?: string;
  recentEpisodeLimit?: number;
}

const MEMORY_RULES = [
  "# Memory",
  "",
  "Follow conventions.md verbatim. It is user-authored and read-only.",
  "cognition.md is a working snapshot for this epoch; cite [#e<id>] anchors.",
  "Use memory_search, memory_read, memory_episodes, and memory_query to retrieve history.",
  "Do not rewrite conventions. Report suspected conflicts to the user.",
].join("\n");

interface EpochCacheEntry {
  staticPrefix: string;
  epochSnapshot: string;
  cognitionAtSnapshot: string;
}

export class ContextRenderer {
  private readonly files: MemoryFiles;
  private readonly db: DatabaseSync;
  private readonly botId: string | undefined;
  private readonly workspaceId: string | undefined;
  private readonly recentEpisodeLimit: number;
  private readonly cache = new Map<number, EpochCacheEntry>();

  constructor(options: ContextRendererOptions) {
    this.files = options.files;
    this.db = options.db;
    this.botId = options.botId;
    this.workspaceId = options.workspaceId;
    this.recentEpisodeLimit = options.recentEpisodeLimit ?? 8;
  }

  render(epoch: number): RenderedContext {
    let cached = this.cache.get(epoch);
    if (!cached) {
      const cognitionAtSnapshot = this.files.snapshotCognition();
      cached = {
        staticPrefix: this.buildStaticPrefix(),
        epochSnapshot: this.buildEpochSnapshot(cognitionAtSnapshot),
        cognitionAtSnapshot,
      };
      this.cache.set(epoch, cached);
    }

    const currentCognition = this.files.snapshotCognition();
    const deltaTail =
      currentCognition === cached.cognitionAtSnapshot
        ? ""
        : buildDeltaTail(cached.cognitionAtSnapshot, currentCognition);

    return {
      staticPrefix: cached.staticPrefix,
      epochSnapshot: cached.epochSnapshot,
      deltaTail,
    };
  }

  private buildStaticPrefix(): string {
    const conventions = this.files.readConventions();
    const body = conventions.length > 0 ? conventions : "(none)\n";
    return `${MEMORY_RULES}\n\n## Conventions\n\n${body.endsWith("\n") ? body : `${body}\n`}`;
  }

  private buildEpochSnapshot(cognition: string): string {
    const cognitionBody = cognition.length > 0 ? cognition : "(none)\n";
    const episodes = listEpisodes(this.db, {
      ...(this.botId ? { botId: this.botId } : {}),
      ...(!this.botId && this.workspaceId ? { workspaceId: this.workspaceId } : {}),
      limit: this.recentEpisodeLimit,
    });
    const titles =
      episodes.length === 0
        ? "(none)"
        : episodes
            .map(
              (episode) =>
                `- [ep ${episode.id}] ${episode.title} (events ${episode.start_event_id}-${episode.end_event_id})`,
            )
            .join("\n");
    const cognitionBlock = cognitionBody.endsWith("\n") ? cognitionBody : `${cognitionBody}\n`;
    return `## Cognition\n\n${cognitionBlock}\n## Recent episodes\n\n${titles}\n`;
  }
}

function buildDeltaTail(previous: string, current: string): string {
  const prevLines = new Set(previous.split("\n"));
  const added = current.split("\n").filter((line) => line.length > 0 && !prevLines.has(line));
  const preview = added.slice(0, 12).join("\n") || current;
  return `<memory-delta>\n${preview}\n</memory-delta>\n`;
}
