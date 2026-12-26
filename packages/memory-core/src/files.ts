import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getEvent, type MemoryScope } from "./events.ts";

export const DEFAULT_COGNITION_TOKEN_BUDGET = 1500;
export const MAX_COGNITION_HISTORY = 5;
export const ANCHOR_RE = /\[#e(\d+)\]/g;

export interface MemoryFilesOptions {
  dataDir: string;
  anchorValidator?: ((text: string) => AnchorValidation) | undefined;
  /** User-level layer directory (`<root>/global`); its `conventions.md` is layer 1. */
  globalDir?: string | undefined;
  /** Project layer directory (`<root>/workspaces/<workspaceId>`); undefined when no workspace is bound. */
  workspaceDir?: string | undefined;
  /**
   * How long a cognition rewrite waits for the per-directory lock
   * file before giving up (ms). Defaults to 5s; a lock older than
   * 30s is treated as crashed and stolen.
   */
  cognitionLockTimeoutMs?: number | undefined;
}

/** The three user-authored convention layers, most general first. */
export type ConventionLayer = "global" | "workspace" | "bot";

export interface LayeredConventions {
  global: string;
  workspace: string;
  bot: string;
}

export interface AnchorValidation {
  anchors: number[];
  valid: number[];
  dangling: number[];
}

export interface CognitionRewriteResult {
  content: string;
  truncated: boolean;
  historyPath: string | null;
  /** Anchor check on the written content; null when no validator was provided. */
  anchorValidation: AnchorValidation | null;
}

export type PendingCheckStatus = "open" | "confirmed" | "dismissed";

/**
 * One item idle reflection wants the user to confirm. Lives only in
 * `pending_checks.json`, never in a user-owned conventions file:
 *
 * - `proposal`: a hard-rule/workflow/prohibition bookmark distilled
 *   into a suggested convention. The user approves it (choosing the
 *   layer, optionally tweaking the text) and only then is the
 *   wording appended to that layer's `conventions.md`.
 * - `conflict`: an existing convention suspected outdated or
 *   conflicting with newer evidence. Approving merely confirms the
 *   review; nothing is appended (the convention already exists).
 *
 * Legacy entries written before PR-12 carry no `type` and read back
 * as conflicts.
 */
export interface PendingCheck {
  id: string;
  scope: MemoryScope;
  type?: "proposal" | "conflict" | undefined;
  /** Proposal only: layer the user is asked to write to (never model-written). */
  suggestedLayer?: ConventionLayer | null | undefined;
  /** Proposal only: the suggested convention wording (the user's original words). */
  suggestedText?: string | null | undefined;
  conventionEventId: number | null;
  conventionExcerpt: string;
  suspicion: string;
  evidenceEventIds: number[];
  status: PendingCheckStatus;
  createdAt: string;
  /** Resolution bookkeeping, set when the user approves/dismisses in the UI. */
  resolvedAt?: string | null | undefined;
  resolvedLayer?: ConventionLayer | null | undefined;
  finalText?: string | null | undefined;
}

/** The outcome of approving one pending check (see `approvePendingCheck`). */
export interface PendingCheckResolution {
  check: PendingCheck;
  /** True when the approval appended a new line to a conventions layer. */
  appended: boolean;
  /** The layer the resolution targeted (proposal) or recorded (conflict). */
  layer: ConventionLayer;
  /** That layer's conventions content after the resolution. */
  content: string;
}

export interface PendingChecksFile {
  checks: PendingCheck[];
}

export function defaultWorkbenchRoot(): string {
  return join(homedir(), ".config", "pi", "workbench");
}

export function defaultBotDataDir(botId: string, root = defaultWorkbenchRoot()): string {
  return join(root, "bots", botId);
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function atomicWrite(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
}

function readUtf8(filePath: string): string {
  if (!existsSync(filePath)) return "";
  return readFileSync(filePath, "utf8");
}

/**
 * The wording of one convention with its list marker and any prior
 * `[#e<id>]` anchor stripped, so the canonical `- [#e<id>] text`
 * line can be rebuilt (and exact-duplicate lines detected).
 */
export function normalizeConventionText(text: string): string {
  return text
    .trim()
    .replace(/^[-*•]\s+/, "")
    .replace(/^\[#e\d+\]\s*/, "")
    .trimEnd();
}

/**
 * Bullet texts under any of `headings` in a cognition document
 * (PR #18 §1): heading match is case-insensitive, bullets keep their
 * trailing `[#e…]` anchors, and collection stops at the next heading
 * of the same or a higher level. At most `limit` non-empty bullets.
 */
export function extractCognitionBullets(
  cognition: string,
  headings: readonly string[],
  limit: number,
): string[] {
  const wanted = new Set(headings.map((heading) => heading.trim().toLowerCase()));
  const bounded = Math.max(1, Math.floor(limit) || 1);
  const bullets: string[] = [];
  let sectionLevel: number | null = null;
  for (const line of cognition.split("\n")) {
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading !== null) {
      const level = heading[1]!.length;
      const text = heading[2]!.trim().toLowerCase();
      if (sectionLevel !== null && level <= sectionLevel) {
        sectionLevel = null;
      }
      if (wanted.has(text)) {
        sectionLevel = level;
      }
      continue;
    }
    if (sectionLevel === null) continue;
    const bullet = /^\s*[-*+•]\s+(.*)$/.exec(line);
    if (bullet === null) continue;
    const text = bullet[1]!.trim();
    if (text.length === 0) continue;
    bullets.push(text);
    if (bullets.length >= bounded) return bullets;
  }
  return bullets;
}

export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const char of text) {
    tokens += /\p{Script=Han}/u.test(char) ? 1 : 0.25;
  }
  return Math.ceil(tokens);
}

export function truncateToBudget(
  text: string,
  maxTokens = DEFAULT_COGNITION_TOKEN_BUDGET,
): { content: string; truncated: boolean } {
  if (estimateTokens(text) <= maxTokens) {
    return { content: text, truncated: false };
  }
  const lines = text.split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const next = kept.length === 0 ? line : `${kept.join("\n")}\n${line}`;
    if (estimateTokens(next) > maxTokens) break;
    kept.push(line);
  }
  let content = kept.join("\n");
  if (content.length === 0) {
    let acc = "";
    for (const char of text) {
      const next = acc + char;
      if (estimateTokens(next) > maxTokens) break;
      acc = next;
    }
    content = acc;
  }
  if (!content.endsWith("\n") && text.endsWith("\n") && estimateTokens(`${content}\n`) <= maxTokens) {
    content += "\n";
  }
  return { content, truncated: true };
}

export function extractAnchors(text: string): number[] {
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const match of text.matchAll(ANCHOR_RE)) {
    const id = Number(match[1]);
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/** Visibility context for anchor checks: which bot/workspace may cite an event. */
export interface AnchorVisibility {
  botId?: string | undefined;
  workspaceId?: string | undefined;
}

function eventVisibleTo(
  event: { scope: MemoryScope; workspace_id: string | null; bot_id: string | null },
  visibility: AnchorVisibility,
): boolean {
  if (event.scope === "global") return true;
  if (event.scope === "workspace") {
    return (
      visibility.workspaceId != null &&
      visibility.workspaceId.length > 0 &&
      event.workspace_id === visibility.workspaceId
    );
  }
  return (
    visibility.botId != null &&
    visibility.botId.length > 0 &&
    event.bot_id === visibility.botId
  );
}

/**
 * Validate [#e<id>] anchors. Without a visibility context this is a plain
 * existence check (legacy behavior). With one, an anchor to an event the
 * context cannot see — e.g. another bot's private event — counts as
 * dangling, so a bot cannot cite rows outside its scope.
 */
export function validateAnchors(
  db: DatabaseSync,
  text: string,
  visibility?: AnchorVisibility,
): AnchorValidation {
  const anchors = extractAnchors(text);
  const valid: number[] = [];
  const dangling: number[] = [];
  for (const id of anchors) {
    const event = getEvent(db, id);
    if (!event) {
      dangling.push(id);
    } else if (visibility && !eventVisibleTo(event, visibility)) {
      dangling.push(id);
    } else {
      valid.push(id);
    }
  }
  return { anchors, valid, dangling };
}

export class MemoryFiles {
  readonly dataDir: string;
  readonly conventionsPath: string;
  /** Layer 1 path (`<root>/global/conventions.md`), or null when unconfigured. */
  readonly globalConventionsPath: string | null;
  /** Layer 2 path (`<root>/workspaces/<workspaceId>/conventions.md`), or null when no workspace is bound. */
  readonly workspaceConventionsPath: string | null;
  readonly cognitionPath: string;
  readonly historyDir: string;
  readonly pendingChecksPath: string;
  readonly anchorValidator: ((text: string) => AnchorValidation) | undefined;
  private readonly cognitionLockTimeoutMs: number;

  constructor(options: MemoryFilesOptions) {
    const lockTimeout = options.cognitionLockTimeoutMs ?? 5000;
    if (!Number.isFinite(lockTimeout) || lockTimeout < 0) {
      throw new RangeError(`Invalid cognitionLockTimeoutMs: ${options.cognitionLockTimeoutMs}`);
    }
    this.cognitionLockTimeoutMs = Math.floor(lockTimeout);
    this.anchorValidator = options.anchorValidator;
    this.dataDir = expandHome(options.dataDir);
    this.conventionsPath = join(this.dataDir, "conventions.md");
    this.globalConventionsPath = options.globalDir
      ? join(expandHome(options.globalDir), "conventions.md")
      : null;
    this.workspaceConventionsPath = options.workspaceDir
      ? join(expandHome(options.workspaceDir), "conventions.md")
      : null;
    this.cognitionPath = join(this.dataDir, "cognition.md");
    this.historyDir = join(this.dataDir, "cognition.history");
    this.pendingChecksPath = join(this.dataDir, "pending_checks.json");
    mkdirSync(this.dataDir, { recursive: true });
  }

  /** Verbatim Bot-layer conventions text. Safe for model and reflection read paths. */
  readConventions(): string {
    return readUtf8(this.conventionsPath);
  }

  /** User-only: replace the Bot layer's conventions.md with the exact provided text. */
  saveConventions(content: string): void {
    atomicWrite(this.conventionsPath, content);
  }

  /** Verbatim global-layer text; "" when the layer is unconfigured or has no file yet. */
  readGlobalConventions(): string {
    return this.globalConventionsPath ? readUtf8(this.globalConventionsPath) : "";
  }

  /** User-only: replace the global layer verbatim. Throws when unconfigured. */
  saveGlobalConventions(content: string): void {
    if (!this.globalConventionsPath) {
      throw new Error("Global conventions layer is not configured (no globalDir)");
    }
    atomicWrite(this.globalConventionsPath, content);
  }

  /** Verbatim workspace-layer text; "" when no workspace is bound or the file is missing. */
  readWorkspaceConventions(): string {
    return this.workspaceConventionsPath ? readUtf8(this.workspaceConventionsPath) : "";
  }

  /** User-only: replace the workspace layer verbatim. Throws when no workspace is bound. */
  saveWorkspaceConventions(content: string): void {
    if (!this.workspaceConventionsPath) {
      throw new Error("Workspace conventions layer is not configured (no workspace bound)");
    }
    atomicWrite(this.workspaceConventionsPath, content);
  }

  /** All three layers' verbatim text, most general first. */
  readLayeredConventions(): LayeredConventions {
    return {
      global: this.readGlobalConventions(),
      workspace: this.readWorkspaceConventions(),
      bot: this.readConventions(),
    };
  }

  /** User-only: replace one layer's conventions with the exact provided text. */
  saveLayerConventions(layer: ConventionLayer, content: string): void {
    if (layer === "global") {
      this.saveGlobalConventions(content);
    } else if (layer === "workspace") {
      this.saveWorkspaceConventions(content);
    } else if (layer === "bot") {
      this.saveConventions(content);
    } else {
      throw new RangeError(`Unknown conventions layer: ${String(layer)} (expected global, workspace, or bot)`);
    }
  }

  /** User-only: append one convention line, preserving the user's wording. */
  addConvention(text: string, eventId?: number): string {
    return this.appendConventionLine("bot", text, eventId).content;
  }

  /**
   * User-only: append one convention line to the chosen layer
   * (global / workspace / bot), preserving the wording and stamping
   * the `[#e<id>]` anchor. Re-adding an identical line is a no-op,
   * so re-approving a proposal can never duplicate it.
   */
  addLayerConvention(layer: ConventionLayer, text: string, eventId?: number): string {
    return this.appendConventionLine(layer, text, eventId).content;
  }

  private appendConventionLine(
    layer: ConventionLayer,
    text: string,
    eventId?: number,
  ): { content: string; appended: boolean } {
    const normalized = normalizeConventionText(text);
    if (normalized.length === 0) {
      throw new Error("Refusing to append an empty convention");
    }
    const anchor = eventId != null ? `[#e${eventId}] ` : "";
    const line = `- ${anchor}${normalized}`;
    const current = this.readLayeredConventions()[layer];
    if (current.split("\n").some((existing) => existing.trim() === line)) {
      return { content: current, appended: false };
    }
    const next =
      current.length === 0
        ? `${line}\n`
        : current.endsWith("\n")
          ? `${current}${line}\n`
          : `${current}\n${line}\n`;
    this.saveLayerConventions(layer, next);
    return { content: next, appended: true };
  }

  /** User-only: remove convention lines that contain the given excerpt. */
  removeConvention(excerpt: string): string {
    if (excerpt.trim().length === 0) {
      throw new Error("Refusing to remove conventions with an empty excerpt");
    }
    const current = this.readConventions();
    const next = current
      .split("\n")
      .filter((line) => !line.includes(excerpt))
      .join("\n");
    this.saveConventions(next);
    return next;
  }

  readCognition(): string {
    return readUtf8(this.cognitionPath);
  }

  /** All pending convention checks; [] when the file does not exist yet. */
  readPendingChecks(): PendingCheck[] {
    if (!existsSync(this.pendingChecksPath)) return [];
    const parsed: unknown = JSON.parse(readFileSync(this.pendingChecksPath, "utf8"));
    let checks: PendingCheck[] | undefined;
    if (Array.isArray(parsed)) {
      checks = parsed as PendingCheck[];
    } else if (parsed != null && typeof parsed === "object") {
      const list = (parsed as { checks?: unknown }).checks;
      if (Array.isArray(list)) checks = list as PendingCheck[];
    }
    if (checks === undefined) {
      throw new Error(`Invalid pending_checks.json at ${this.pendingChecksPath}: expected { checks: [...] }`);
    }
    // Legacy entries predate the proposal/conflict split: they are
    // conflicts unless they carry suggested proposal text.
    return checks.map((check) => ({
      ...check,
      type:
        check.type === "proposal" || check.type === "conflict"
          ? check.type
          : check.suggestedText != null && String(check.suggestedText).trim().length > 0
            ? "proposal"
            : "conflict",
    }));
  }

  /** Atomically replace pending_checks.json with the given checks. */
  writePendingChecks(checks: PendingCheck[]): void {
    const body: PendingChecksFile = { checks };
    atomicWrite(this.pendingChecksPath, `${JSON.stringify(body, null, 2)}\n`);
  }

  /**
   * Append checks not already present (deduped by id, or by excerpt +
   * suspicion + evidence). Returns the checks that were actually added;
   * the file is only rewritten when something was added.
   */
  appendPendingChecks(checks: PendingCheck[]): PendingCheck[] {
    if (checks.length === 0) return [];
    const existing = this.readPendingChecks();
    const keyOf = (check: PendingCheck): string =>
      `${check.type ?? "conflict"}\n${check.suggestedLayer ?? ""}\n${check.suggestedText ?? check.conventionExcerpt}\n${check.suspicion}\n${check.evidenceEventIds.join(",")}`;
    const seenIds = new Set(existing.map((check) => check.id));
    const seenKeys = new Set(existing.map(keyOf));
    const added: PendingCheck[] = [];
    for (const check of checks) {
      if (seenIds.has(check.id) || seenKeys.has(keyOf(check))) continue;
      seenIds.add(check.id);
      seenKeys.add(keyOf(check));
      added.push(check);
    }
    if (added.length > 0) this.writePendingChecks([...existing, ...added]);
    return added;
  }

  /**
   * User-only resolution of one pending check — the ONLY path by
   * which a reflection proposal reaches a `conventions.md` file:
   * the user approves in the UI, the (possibly tweaked) wording is
   * appended verbatim with its `[#e<id>]` anchor to the chosen
   * layer, and the check settles as confirmed. Conflict checks
   * append nothing (their convention already exists) and settle as
   * confirmed-reviewed. Approving an already-confirmed check is an
   * idempotent no-op (never a duplicate line); approving a
   * dismissed one is refused.
   */
  approvePendingCheck(
    id: string,
    options: { layer?: ConventionLayer | undefined; text?: string | undefined } = {},
  ): PendingCheckResolution {
    const checks = this.readPendingChecks();
    const index = checks.findIndex((check) => check.id === id);
    if (index < 0) throw new Error(`Unknown pending check: ${id}`);
    const check = checks[index]!;
    const layer: ConventionLayer =
      options.layer ?? (check.suggestedLayer ?? "bot");
    if (layer !== "global" && layer !== "workspace" && layer !== "bot") {
      throw new RangeError(`Unknown conventions layer: ${String(layer)} (expected global, workspace, or bot)`);
    }
    if (check.status === "confirmed") {
      return { check, appended: false, layer, content: this.readLayeredConventions()[layer] };
    }
    if (check.status === "dismissed") {
      throw new Error(`Pending check ${id} was dismissed and cannot be approved`);
    }
    const isProposal =
      check.type === "proposal" || (check.suggestedText != null && check.suggestedText.trim().length > 0);
    let appended = false;
    let finalText: string | null = null;
    let content = this.readLayeredConventions()[layer];
    if (isProposal) {
      finalText = normalizeConventionText(options.text ?? check.suggestedText ?? check.conventionExcerpt);
      if (finalText.length === 0) {
        throw new Error(`Pending check ${id} has no convention text to approve`);
      }
      const anchorId = check.evidenceEventIds[0] ?? check.conventionEventId ?? undefined;
      const result = this.appendConventionLine(layer, finalText, anchorId ?? undefined);
      appended = result.appended;
      content = result.content;
    }
    const resolved: PendingCheck = {
      ...check,
      status: "confirmed",
      resolvedAt: new Date().toISOString(),
      resolvedLayer: layer,
      ...(finalText != null ? { finalText } : {}),
    };
    checks[index] = resolved;
    this.writePendingChecks(checks);
    return { check: resolved, appended, layer, content };
  }

  /**
   * User-only dismissal of one pending check (忽略/驳回): settles it
   * as dismissed without touching any conventions file. Idempotent
   * when already dismissed; a confirmed check cannot be dismissed
   * after the fact.
   */
  dismissPendingCheck(id: string): PendingCheck {
    const checks = this.readPendingChecks();
    const index = checks.findIndex((check) => check.id === id);
    if (index < 0) throw new Error(`Unknown pending check: ${id}`);
    const check = checks[index]!;
    if (check.status === "confirmed") {
      throw new Error(`Pending check ${id} is already confirmed and cannot be dismissed`);
    }
    if (check.status === "dismissed") return check;
    const resolved: PendingCheck = {
      ...check,
      status: "dismissed",
      resolvedAt: new Date().toISOString(),
    };
    checks[index] = resolved;
    this.writePendingChecks(checks);
    return resolved;
  }

  listCognitionHistory(): string[] {
    if (!existsSync(this.historyDir)) return [];
    return readdirSync(this.historyDir)
      .filter((name) => name.endsWith(".md"))
      .sort();
  }

  snapshotCognition(maxTokens = DEFAULT_COGNITION_TOKEN_BUDGET): string {
    return truncateToBudget(this.readCognition(), maxTokens).content;
  }

  /**
   * Manual cognition save (the memory panel's editor): exactly the
   * rewrite path — the replaced version is archived to
   * `cognition.history/` (newest 5 kept) under the cognition lock.
   */
  saveCognition(
    content: string,
    maxTokens = DEFAULT_COGNITION_TOKEN_BUDGET,
  ): CognitionRewriteResult {
    return this.rewriteCognition(content, maxTokens);
  }

  rewriteCognition(
    content: string,
    maxTokens = DEFAULT_COGNITION_TOKEN_BUDGET,
  ): CognitionRewriteResult {
    return this.withCognitionLock(() => this.rewriteCognitionLocked(content, maxTokens));
  }

  /**
   * Serialize cognition writers (reflection, manual saves, rollback)
   * with a `cognition.lock` file in the data directory: two Bots
   * (or a manual save racing a reflection) can never snapshot and
   * rename over each other. Acquisition is a synchronous spin on
   * the lock file's mtime; a lock untouched for 30s is assumed
   * crashed and stolen, and expiry of the wait budget fails loudly
   * (callers such as reflection then leave their cursor untouched).
   */
  private withCognitionLock<T>(run: () => T): T {
    const lockPath = join(this.dataDir, "cognition.lock");
    mkdirSync(this.dataDir, { recursive: true });
    const staleMs = 30_000;
    const deadline = Date.now() + this.cognitionLockTimeoutMs;
    let fd: number | null = null;
    const waitSlot = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try {
        fd = openSync(lockPath, "wx");
        writeFileSync(fd, `${process.pid} ${new Date().toISOString()}\n`, "utf8");
        break;
      } catch (error) {
        if ((error as { code?: unknown })?.code !== "EEXIST") throw error;
        let stale = false;
        try {
          stale = Date.now() - statSync(lockPath).mtimeMs > staleMs;
        } catch {
          stale = true; // vanished between open and stat: retry at once
        }
        if (stale) {
          try {
            unlinkSync(lockPath);
          } catch {
            // Another contender took or removed it first; loop retries.
          }
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out after ${this.cognitionLockTimeoutMs}ms acquiring the cognition lock at ${lockPath}; another writer appears stuck`,
          );
        }
        Atomics.wait(waitSlot, 0, 0, 5);
      }
    }
    try {
      return run();
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Already closed; still unlink below.
        }
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // Lock file already gone (stolen as stale); nothing to clean.
      }
    }
  }

  private rewriteCognitionLocked(
    content: string,
    maxTokens = DEFAULT_COGNITION_TOKEN_BUDGET,
  ): CognitionRewriteResult {
    const budgeted = truncateToBudget(content, maxTokens);
    const anchorValidation = this.anchorValidator
      ? this.anchorValidator(budgeted.content)
      : null;
    mkdirSync(this.historyDir, { recursive: true });
    let historyPath: string | null = null;
    if (existsSync(this.cognitionPath)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      historyPath = join(this.historyDir, `${stamp}-${process.hrtime.bigint()}.md`);
      writeFileSync(historyPath, readFileSync(this.cognitionPath));
      this.pruneHistory();
    }
    atomicWrite(this.cognitionPath, budgeted.content);
    return { content: budgeted.content, truncated: budgeted.truncated, historyPath, anchorValidation };
  }

  /**
   * One historical cognition version's verbatim content, by the file
   * name `listCognitionHistory` returned. The name must be a plain
   * `.md` basename already present in `cognition.history/` — paths,
   * traversals, and unknown names are refused, so a caller (the
   * workbench UI bridge) can never read outside the history dir.
   */
  readCognitionHistoryEntry(name: string): string {
    const listed = this.listCognitionHistory();
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      name !== name.split(/[\\/]/).pop() ||
      name.includes("..") ||
      !listed.includes(name)
    ) {
      throw new Error(`Unknown cognition history version: ${String(name)}`);
    }
    return readFileSync(join(this.historyDir, name), "utf8");
  }

  /**
   * One-click rollback to a historical version: the replaced current
   * `cognition.md` is first snapshotted into `cognition.history/`
   * (history still capped at the newest 5), then the target version
   * becomes current — exactly `rewriteCognition` semantics, so no
   * epoch is bumped here: the running epoch keeps its cached snapshot
   * and sees the change only as a delta tail, refreshing wholesale at
   * the next epoch boundary (Memory RFC).
   */
  rollbackCognition(name: string): CognitionRewriteResult {
    const target = this.readCognitionHistoryEntry(name);
    return this.rewriteCognition(target);
  }

  private pruneHistory(): void {
    const files = this.listCognitionHistory();
    const extra = files.length - MAX_COGNITION_HISTORY;
    if (extra <= 0) return;
    for (const name of files.slice(0, extra)) {
      unlinkSync(join(this.historyDir, name));
    }
  }
}
