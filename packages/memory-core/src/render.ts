import type { DatabaseSync } from "node:sqlite";
import { listEpisodes } from "./events.ts";
import {
  truncateToBudget,
  type LayeredConventions,
  type MemoryFiles,
} from "./files.ts";

export interface BotIdentityInfo {
  botId?: string | undefined;
  /** Display name; always present in the identity block. */
  name: string;
  /** The Bot's profile (who it is / what it is responsible for); stored in the registry `role` column. */
  profile?: string | undefined;
  workspaceId?: string | undefined;
  workspaceName?: string | undefined;
  /** Absolute project directory of the bound workspace. */
  workspaceDir?: string | undefined;
}

export interface RenderedContext {
  /**
   * Identity block followed by the three-layer conventions block: the
   * text delivered in the system prompt (native section on Pi Roam,
   * appended per-request headlessly). Recomputed from the current
   * profile and convention files on every render — never epoch-cached —
   * so a user save is visible on the very next request.
   */
  staticPrefix: string;
  /** The formatted three-layer conventions block alone (verbatim bodies), for the long-context re-paste. */
  conventionsBlock: string;
  /** True when at least one layer has non-whitespace text (an all-empty re-paste would be noise). */
  hasConventions: boolean;
  /**
   * Segment-start cognition snapshot + recent segment titles +
   * capability notes. The cognition part is stable within an epoch;
   * the recent-title list refreshes when a new episode is written
   * (PR-12 chat segmentation), so the next request sees the segment.
   */
  epochSnapshot: string;
  /** Cognition changes since the snapshot (additions/modifications/deletions), or "" when unchanged. */
  deltaTail: string;
}

export interface ContextRendererOptions {
  files: MemoryFiles;
  db: DatabaseSync;
  botId?: string;
  workspaceId?: string;
  recentEpisodeLimit?: number;
  /**
   * Who this Bot is, as a static value or a supplier read on every
   * render. The plugin server passes a supplier over the registry, so
   * a profile/name edit (UI or the `update_bot_profile` tool) is
   * visible on the next request without reopening memory.
   */
  identity?: BotIdentityInfo | (() => BotIdentityInfo | undefined) | undefined;
}

/**
 * Long-context convention re-paste triggers (worker `beforeRequest`):
 * re-paste when one turn already had this many consecutive tool steps…
 */
export const CONVENTION_REPASTE_TOOL_STEPS = 3;
/** …or when the estimated request context reaches this many tokens. */
export const CONVENTION_REPASTE_CONTEXT_TOKENS = 20_000;
/**
 * Cap for one re-paste block, in estimated tokens. Longer conventions
 * are cut at a line boundary — the original text, never a summary —
 * and the re-paste says it was truncated; the full verbatim text
 * always remains in the system prompt.
 */
export const CONVENTION_REPASTE_MAX_TOKENS = 8_000;

export const MEMORY_CAPABILITY_NOTES = [
  "- History: the current context may not contain earlier segments. Use memory_search when the user refers to something from before, when exact wording matters, or when you are unsure whether something was already decided. Use memory_read with an event id (or a session id) to read the original events around a hit, and memory_episodes to list recent segment titles. Use memory_query only for one read-only SELECT over the visible events/episodes views.",
  "- Bookmarks: call memory_bookmark only when the user explicitly says to remember something (「记住这个」 / \"remember this\"). It records a bookmark for later organization; it does not change conventions or cognition now.",
  "- Delegation: delegate_to_agent hands a self-contained brief to an execution agent in a workspace (role dev/review/research; optional name for a short human-readable label, optional model, optional workspaceId). check_delegation reads one delegation by execId, or lists this Bot's recent delegations when execId is omitted (archived ones only with includeArchived: true). cancel_delegation stops an in-flight delegation. archive_delegation archives a finished delegation (done/failed/stopped/cancelled); its history stays readable. Full results are readable with memory_read on the resultEvent. Whether and when to delegate, which role or model to use, and whether to archive finished sub-agents are decided by the user's request, this Bot's profile/workflow, and the conventions.",
  "- MCP: extension tools may appear dynamically under the `mcp` namespace family (named `mcp__<server>__<tool>`). The available tool list updates between turns, so check the tools offered on each request and use them when relevant; no specific MCP server is guaranteed to be present.",
  "- Conventions are user-authored and read-only for you: never rewrite them. If cognition or history seems to conflict with a convention, surface the conflict to the user instead of silently editing.",
  "- Cognition above is the snapshot from the start of this segment; a later delta tail (tagged memory-delta), when present, lists cognition changes made since.",
].join("\n");

/**
 * The Bot's built-in tools, named in the identity block (PR #14 §3):
 * stable guidance so the model reaches for these tools instead of
 * searching the filesystem for Bot configuration. There is
 * deliberately NO tool here (or anywhere) that edits `conventions.md`.
 */
export const BOT_BUILTIN_TOOLS_NOTES = [
  "- `update_bot_profile`: use when the user asks to change this Bot's name or profile/bio (who it is / what it is responsible for). It updates the profile only — never conventions.",
  "- `memory_bookmark`: use only when the user explicitly asks you to remember something; it appends a bookmark for later organization and does not modify `conventions.md`.",
  "- `memory_search` / `memory_read` / `memory_episodes` / `memory_query`: recall history (search events and segment summaries, read the events around a hit or a session, list recent segments, or run one read-only SELECT over the visible views).",
  "- `delegate_to_agent` / `check_delegation` / `cancel_delegation` / `archive_delegation`: start an execution agent in a workspace (`delegate_to_agent` accepts optional `name`, `model`, `workspaceId`), check or list delegations (`check_delegation`, optional `includeArchived`), stop an in-flight one, or archive a finished one. Whether and when to use them is decided by the user's request, this Bot's profile/workflow, and the conventions.",
  "- For profile or memory changes, use these built-in tools. Do NOT search the filesystem for Bot configuration (no grep/find over home or system directories for profile or memory files), and never edit `conventions.md` — conventions are user-authored and read-only for you; surface conflicts to the user instead.",
].join("\n");

/** Identity first: name, profile, bound workspace name and directory. */
export function buildIdentityBlock(identity: BotIdentityInfo): string {
  const lines = ["## Identity", "", `- Name: ${identity.name}`];
  const profile = identity.profile ?? "";
  if (profile.trim().length > 0) {
    lines.push(`- Profile: ${profile}`);
  }
  const workspace =
    identity.workspaceName && identity.workspaceDir
      ? `${identity.workspaceName} (${identity.workspaceDir})`
      : identity.workspaceName || identity.workspaceDir || identity.workspaceId || "";
  if (workspace.length > 0) {
    lines.push(`- Workspace: ${workspace}`);
  }
  if (identity.workspaceName && identity.workspaceDir) {
    lines.push(
      `- Bound workspace: your workbench-bound workspace is "${identity.workspaceName}" at ${identity.workspaceDir}. That is where this Bot's project files live; it is not the host session's "Global" location — do not confuse the two.`,
    );
  }
  if (identity.botId) {
    lines.push(`- Bot ID: ${identity.botId}`);
  }
  lines.push("", "### Built-in tools", "", BOT_BUILTIN_TOOLS_NOTES);
  return `${lines.join("\n")}\n`;
}

function layerBody(text: string): string {
  if (text.length === 0) return "(none)\n";
  return text.endsWith("\n") ? text : `${text}\n`;
}

/**
 * The three convention layers in fixed order (global, workspace, bot),
 * each layer's user-authored text verbatim — no paraphrase, no summary.
 */
export function buildConventionsBlock(layers: LayeredConventions): string {
  return [
    "## Conventions (user-authored; verbatim; most specific layer wins)",
    "",
    "On conflict the more specific layer wins (bot over workspace over global). When a conflict touches the current topic, confirm with the user rather than silently editing or dropping any layer.",
    "",
    "### Global conventions",
    "",
    layerBody(layers.global),
    "### Workspace conventions",
    "",
    layerBody(layers.workspace),
    "### Bot conventions",
    "",
    layerBody(layers.bot),
  ].join("\n");
}

/** Truncate a conventions block for re-paste only: original text cut at a line boundary, never summarized. */
export function truncateConventionsForRepaste(
  conventionsBlock: string,
  maxTokens = CONVENTION_REPASTE_MAX_TOKENS,
): { text: string; truncated: boolean } {
  const { content, truncated } = truncateToBudget(conventionsBlock, maxTokens);
  return { text: content, truncated };
}

interface EpochCacheEntry {
  epochSnapshot: string;
  cognitionAtSnapshot: string;
  /** Highest visible episode id baked into the snapshot's title list (PR-12). */
  episodeHighWater: number;
}

export class ContextRenderer {
  private readonly files: MemoryFiles;
  private readonly db: DatabaseSync;
  private readonly botId: string | undefined;
  private readonly workspaceId: string | undefined;
  private readonly recentEpisodeLimit: number;
  private identitySource: BotIdentityInfo | (() => BotIdentityInfo | undefined) | undefined;
  private readonly cache = new Map<number, EpochCacheEntry>();

  constructor(options: ContextRendererOptions) {
    this.files = options.files;
    this.db = options.db;
    this.botId = options.botId;
    this.workspaceId = options.workspaceId;
    this.recentEpisodeLimit = options.recentEpisodeLimit ?? 8;
    this.identitySource = options.identity;
  }

  /** Replace the identity source with a static value (standalone memory-core use). */
  setIdentity(identity: BotIdentityInfo): void {
    this.identitySource = identity;
  }

  private resolveIdentity(): BotIdentityInfo {
    let resolved: BotIdentityInfo | undefined;
    try {
      resolved =
        typeof this.identitySource === "function"
          ? this.identitySource()
          : this.identitySource;
    } catch {
      resolved = undefined;
    }
    if (resolved && resolved.name) return resolved;
    return {
      ...(this.botId ? { botId: this.botId } : {}),
      ...(this.workspaceId ? { workspaceId: this.workspaceId } : {}),
      name: this.botId ?? "Bot",
      profile: "",
    };
  }

  render(epoch: number): RenderedContext {
    // Identity + conventions are recomputed on EVERY render: a profile
    // or convention save must be visible on the next request (including
    // the next step of the same turn), not at the next epoch boundary.
    const layers = this.files.readLayeredConventions();
    const conventionsBlock = buildConventionsBlock(layers);
    const hasConventions =
      layers.global.trim().length > 0 ||
      layers.workspace.trim().length > 0 ||
      layers.bot.trim().length > 0;
    const staticPrefix = `${buildIdentityBlock(this.resolveIdentity())}\n${conventionsBlock}`;

    let cached = this.cache.get(epoch);
    const episodeHighWater = this.latestEpisodeId();
    if (!cached) {
      const cognitionAtSnapshot = this.files.snapshotCognition();
      cached = {
        epochSnapshot: this.buildEpochSnapshot(cognitionAtSnapshot),
        cognitionAtSnapshot,
        episodeHighWater,
      };
      this.cache.set(epoch, cached);
    } else if (episodeHighWater !== cached.episodeHighWater) {
      // PR-12: a chat segment (or reflection episode) written mid-epoch
      // must appear in the recent-title list from the next request on.
      // Only the title list refreshes — the cognition snapshot stays
      // the epoch's original, so the delta tail still compares
      // against the segment-start cognition.
      cached = {
        ...cached,
        epochSnapshot: this.buildEpochSnapshot(cached.cognitionAtSnapshot),
        episodeHighWater,
      };
      this.cache.set(epoch, cached);
    }

    const currentCognition = this.files.snapshotCognition();
    const deltaTail =
      currentCognition === cached.cognitionAtSnapshot
        ? ""
        : buildCognitionDeltaTail(cached.cognitionAtSnapshot, currentCognition);

    return {
      staticPrefix,
      conventionsBlock,
      hasConventions,
      epochSnapshot: cached.epochSnapshot,
      deltaTail,
    };
  }

  /** Highest episode id visible to this renderer (0 when none). */
  private latestEpisodeId(): number {
    let row: Record<string, unknown> | undefined;
    if (this.botId) {
      row = this.db.prepare("SELECT id FROM episodes WHERE bot_id = ? ORDER BY id DESC LIMIT 1").get(this.botId) as
        | Record<string, unknown>
        | undefined;
    } else if (this.workspaceId) {
      row = this.db
        .prepare("SELECT id FROM episodes WHERE workspace_id = ? ORDER BY id DESC LIMIT 1")
        .get(this.workspaceId) as Record<string, unknown> | undefined;
    } else {
      row = this.db.prepare("SELECT id FROM episodes ORDER BY id DESC LIMIT 1").get() as
        | Record<string, unknown>
        | undefined;
    }
    const id = row?.id;
    return typeof id === "bigint" ? Number(id) : typeof id === "number" ? id : 0;
  }

  private buildEpochSnapshot(cognition: string): string {
    const cognitionBody = cognition.length > 0 ? cognition : "(none)\n";
    const episodes = listEpisodes(this.db, {
      ...(this.botId ? { botId: this.botId } : {}),
      ...(!this.botId && this.workspaceId ? { workspaceId: this.workspaceId } : {}),
      limit: this.recentEpisodeLimit,
    });
    // Titles only: pointers with segment id and event range. Full
    // episode summaries are retrieved on demand (memory_episodes),
    // never injected by default.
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
    return `## Cognition\n\n${cognitionBlock}\n## Recent segments\n\n${titles}\n\n## Capabilities\n\n${MEMORY_CAPABILITY_NOTES}\n`;
  }
}

const DELTA_MAX_LINES = 60;

/**
 * A cognition delta expressing additions, modifications and deletions
 * between the segment-start snapshot and the current cognition.
 * Modification = a deleted line replaced by an added line in the same
 * diff hunk. Display is capped; the cap is stated, never silent.
 */
export function buildCognitionDeltaTail(previous: string, current: string): string {
  const ops = diffLines(previous.split("\n"), current.split("\n"));
  const added: string[] = [];
  const modified: Array<[string, string]> = [];
  const deleted: string[] = [];

  let i = 0;
  while (i < ops.length) {
    if (ops[i]?.kind === "equal") {
      i += 1;
      continue;
    }
    const dels: string[] = [];
    const adds: string[] = [];
    while (i < ops.length && ops[i]?.kind === "delete") {
      dels.push(ops[i]!.line);
      i += 1;
    }
    while (i < ops.length && ops[i]?.kind === "insert") {
      adds.push(ops[i]!.line);
      i += 1;
    }
    // Pair deletions with insertions as modifications only when the
    // lines are actually similar; otherwise the hunk is a genuine
    // deletion plus an addition. Greedy best-similarity matching.
    const candidates: Array<{ d: number; a: number; sim: number }> = [];
    for (let d = 0; d < dels.length; d += 1) {
      for (let a = 0; a < adds.length; a += 1) {
        const sim = lineSimilarity(dels[d]!, adds[a]!);
        if (sim > 0.5) candidates.push({ d, a, sim });
      }
    }
    candidates.sort((x, y) => y.sim - x.sim);
    const usedD = new Set<number>();
    const usedA = new Set<number>();
    for (const { d, a } of candidates) {
      if (usedD.has(d) || usedA.has(a)) continue;
      usedD.add(d);
      usedA.add(a);
      modified.push([dels[d]!, adds[a]!]);
    }
    dels.forEach((line, d) => {
      if (!usedD.has(d)) deleted.push(line);
    });
    adds.forEach((line, a) => {
      if (!usedA.has(a)) added.push(line);
    });
  }

  const sections: string[] = [];
  let budget = DELTA_MAX_LINES;
  const take = (lines: string[]): string[] => {
    const kept = lines.slice(0, Math.max(0, budget));
    budget -= kept.length;
    return kept;
  };

  const addedShown = take(added.filter((line) => line.trim().length > 0));
  const modShown: Array<[string, string]> = [];
  for (const pair of modified) {
    if (budget < 2) break;
    modShown.push(pair);
    budget -= 2;
  }
  const deletedShown = take(deleted.filter((line) => line.trim().length > 0));

  if (addedShown.length > 0) {
    sections.push(`Added:\n${addedShown.map((line) => `+ ${line}`).join("\n")}`);
  }
  if (modShown.length > 0) {
    sections.push(
      `Modified:\n${modShown.map(([before, after]) => `- ${before}\n+ ${after}`).join("\n")}`,
    );
  }
  if (deletedShown.length > 0) {
    sections.push(`Deleted:\n${deletedShown.map((line) => `- ${line}`).join("\n")}`);
  }

  const totalReal =
    added.filter((line) => line.trim().length > 0).length +
    modified.length * 2 +
    deleted.filter((line) => line.trim().length > 0).length;
  const shownCount = addedShown.length + modShown.length * 2 + deletedShown.length;
  if (totalReal > shownCount) {
    sections.push(
      `… (delta truncated at ${DELTA_MAX_LINES} lines; the full cognition appears in the next segment snapshot)`,
    );
  }

  if (sections.length === 0) {
    // Texts differ only in blank lines / trailing newline: show the
    // current head so the change is not silently swallowed.
    const preview = current.split("\n").filter((line) => line.length > 0).slice(0, 12).join("\n") || current;
    return `<memory-delta>\nCognition changed since this segment's snapshot:\n${preview}\n</memory-delta>\n`;
  }
  return `<memory-delta>\nCognition changed since this segment's snapshot:\n${sections.join("\n")}\n</memory-delta>\n`;
}

type LineOp = { kind: "equal" | "delete" | "insert"; line: string };

/**
 * Similarity of two normalized lines (bullet/heading markers and
 * [#e…] anchors stripped), 0..1: the max of a character-bigram Dice
 * coefficient and a token check. The token check covers very short
 * lines the bigram score cannot judge (`- b` → `- b changed`): when
 * one line’s token set is a subset of the other’s, the lines are the
 * same bullet edited — similarity 0.75 — while unrelated short lines
 * (`- b` → `- zzz`) share no token and stay at 0.
 */
function lineSimilarity(left: string, right: string): number {
  const normalize = (line: string) =>
    line
      .trim()
      .replace(/^[-*•#>]\s*/, "")
      .replace(/\[#e\d+\]/g, "")
      .trim();
  const a = normalize(left);
  const b = normalize(right);
  if (a === b) return 1;

  let tokenSim = 0;
  const tokensA = new Set(a.split(/\s+/).filter((token) => token.length > 0));
  const tokensB = new Set(b.split(/\s+/).filter((token) => token.length > 0));
  if (tokensA.size > 0 && tokensB.size > 0) {
    let intersection = 0;
    for (const token of tokensA) {
      if (tokensB.has(token)) intersection += 1;
    }
    const containment = intersection / Math.min(tokensA.size, tokensB.size);
    tokenSim = containment >= 1 ? 0.75 : intersection / (tokensA.size + tokensB.size - intersection);
  }

  if (a.length < 2 || b.length < 2) return tokenSim;
  const bigrams = (text: string): Map<string, number> => {
    const counts = new Map<string, number>();
    for (let i = 0; i + 1 < text.length; i += 1) {
      const gram = text.slice(i, i + 2);
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
    return counts;
  };
  const countsA = bigrams(a);
  const countsB = bigrams(b);
  let shared = 0;
  for (const [gram, count] of countsA) {
    shared += Math.min(count, countsB.get(gram) ?? 0);
  }
  const dice = (2 * shared) / (a.length - 1 + (b.length - 1));
  return Math.max(tokenSim, dice);
}

function diffLines(previous: string[], current: string[]): LineOp[] {
  // Cognition is budget-truncated (~1500 tokens), so an LCS table is
  // small; fall back to a multiset diff for pathological inputs.
  if (previous.length * current.length > 1_000_000) {
    const remaining = new Map<string, number>();
    for (const line of previous) remaining.set(line, (remaining.get(line) ?? 0) + 1);
    const ops: LineOp[] = [];
    for (const line of current) {
      const count = remaining.get(line) ?? 0;
      if (count > 0) {
        remaining.set(line, count - 1);
        ops.push({ kind: "equal", line });
      } else {
        ops.push({ kind: "insert", line });
      }
    }
    for (const line of previous) {
      const count = remaining.get(line) ?? 0;
      if (count > 0) {
        remaining.set(line, count - 1);
        ops.push({ kind: "delete", line });
      }
    }
    return ops;
  }

  const rows = previous.length + 1;
  const cols = current.length + 1;
  const lcs: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let r = previous.length - 1; r >= 0; r -= 1) {
    for (let c = current.length - 1; c >= 0; c -= 1) {
      lcs[r]![c] =
        previous[r] === current[c]
          ? lcs[r + 1]![c + 1]! + 1
          : Math.max(lcs[r + 1]![c]!, lcs[r]![c + 1]!);
    }
  }
  const ops: LineOp[] = [];
  let r = 0;
  let c = 0;
  while (r < previous.length && c < current.length) {
    if (previous[r] === current[c]) {
      ops.push({ kind: "equal", line: previous[r]! });
      r += 1;
      c += 1;
    } else if (lcs[r + 1]![c]! >= lcs[r]![c + 1]!) {
      ops.push({ kind: "delete", line: previous[r]! });
      r += 1;
    } else {
      ops.push({ kind: "insert", line: current[c]! });
      c += 1;
    }
  }
  while (r < previous.length) {
    ops.push({ kind: "delete", line: previous[r]! });
    r += 1;
  }
  while (c < current.length) {
    ops.push({ kind: "insert", line: current[c]! });
    c += 1;
  }
  return ops;
}
