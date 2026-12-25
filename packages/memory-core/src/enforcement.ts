/**
 * Deterministic tool-layer prohibition enforcement (PR-13).
 *
 * User conventions in the three `conventions.md` layers (global /
 * workspace / bot) are the only source of rules. They are parsed
 * fresh on every evaluation — there is deliberately no rule cache, so
 * an edit to any layer applies to the very next tool call.
 *
 * Parsing is conservative and predictable: a line only becomes a rule
 * when it clearly negates one of three verifiable prohibitions —
 * force push, direct commit/push to a protected branch, or writes to
 * explicitly named forbidden paths. Evaluation is likewise
 * conservative: read-only tools and read-only shell commands
 * (`git status`, `cat`, `rg`, …) are never blocked, and a protected-
 * branch commit is only blocked when the caller reports the current
 * branch. Everything here is pure and testable without a host.
 */

export type ProhibitionLayer = "global" | "workspace" | "bot";
export type ProhibitionKind = "force_push" | "protected_branch" | "forbidden_path";

/** The three convention layers' verbatim texts (any may be empty/missing). */
export interface LayeredConventionTexts {
  global?: string | undefined;
  workspace?: string | undefined;
  bot?: string | undefined;
}

export interface ParsedProhibition {
  kind: ProhibitionKind;
  layer: ProhibitionLayer;
  /** The exact convention line (verbatim, bullet marker stripped). */
  sourceText: string;
  /** Protected branch names (`protected_branch` rules only). */
  branches: string[];
  /** Forbidden paths, normalized (`forbidden_path` rules only). */
  paths: string[];
}

/** One tool invocation to judge, in the shapes hosts actually pass. */
export interface ToolProhibitionInvocation {
  /** Tool name as invoked (`bash`, `write`, `delegate_to_agent`, …). */
  toolName?: string | undefined;
  /** Shell command text, when the tool runs a command. */
  command?: string | undefined;
  /** Raw tool arguments; `command`/`cmd`/`input` and path fields are read from here. */
  args?: Record<string, unknown> | undefined;
  /** Free text payload (delegation briefs); only judged for delegation tools. */
  text?: string | undefined;
  /** Explicit candidate paths (write/edit tools, delegation targets). */
  paths?: readonly string[] | undefined;
  /** Branch the working tree is currently on, when the caller knows it. */
  currentBranch?: string | undefined;
}

export interface ProhibitionVerdict {
  blocked: boolean;
  kind: ProhibitionKind | null;
  layer: ProhibitionLayer | null;
  /** The matched convention's verbatim line, when blocked. */
  sourceText: string | null;
  /** Human-readable reason naming the convention text and its layer. */
  message: string;
  /** The rule that matched, when blocked. */
  rule: ParsedProhibition | null;
}

const NEGATION_RE = /(不要|禁止|不得|不允许|严禁|切勿|never|do\s+not|don't|don’t|\bno\b)/i;
const FORCE_PUSH_RE = /(force[\s-]*push|强推|强制推送)/i;
const PROTECTED_BRANCH_RE = /\b(main|master)\b/;
const COMMIT_PUSH_RE = /(commit|push|提交|推送|直提|直推)/i;
const GENERIC_PROTECTED_RE =
  /(不要|禁止|不得|不允许|严禁|never|do\s+not|don't|don’t)[^\n]{0,40}(protected\s+branches?|受保护分支|主分支|default\s+branch)/i;
const MUTATE_VERB_RE = /(修改|改动|编辑|碰|触碰|删除|写入|移动|覆盖|modify|edit|touch|change|write|delete|remove|overwrite)/i;
const FORBIDDEN_MARKER_RE = /(禁区|勿动|不得\s*(修改|删除|写入)|禁止\s*(修改|删除|写入)|不要动|只读|read[\s-]*only)/i;

/** Strip a leading list bullet / numbering so the quote is the user's words. */
function conventionLineText(raw: string): string {
  return raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();
}

/** Normalize a candidate path for comparison: unify separators, drop `./`, trailing `/**`/`/`. */
export function normalizeProhibitionPath(candidate: string): string {
  let path = candidate.trim().replace(/^[`"']+|[`"']+$/g, "");
  path = path.replace(/\\/g, "/");
  while (path.startsWith("./")) path = path.slice(2);
  if (path.endsWith("/**")) path = path.slice(0, -3);
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path;
}

/**
 * Extract explicit path candidates from a convention line: absolute
 * paths, relative paths containing `/`, and backtick/quote-delimited
 * tokens containing `/` (or ending in `/`). Plain words are never
 * paths — that keeps ordinary prose from becoming a rule.
 */
function extractLinePaths(line: string): string[] {
  const found = new Set<string>();
  const consider = (raw: string): void => {
    const path = normalizeProhibitionPath(raw.replace(/[\s，。,;；:：、)）\]}>]+$/, ""));
    if (path.length < 2) return;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) return; // URL, not a filesystem path
    if (!(path.startsWith("/") || path.includes("/") || path.endsWith("/"))) return;
    if (/^(https?|git|ssh|ftp)$/i.test(path)) return;
    found.add(path);
  };
  for (const match of line.matchAll(/`([^`]+)`/g)) consider(match[1] ?? "");
  for (const match of line.matchAll(/[「“"]([^”"「」]{2,})[”"」]/g)) consider(match[1] ?? "");
  for (const match of line.matchAll(/(?:^|[\s(:：,，])(\/?[\w.~%+-]+(?:\/[\w.~%+-]+)+\/?)/g)) {
    consider(match[1] ?? "");
  }
  return [...found];
}

/** Parse one convention layer's text into rules (one rule per matching line). */
export function parseLayerProhibitions(text: string, layer: ProhibitionLayer): ParsedProhibition[] {
  const rules: ParsedProhibition[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const sourceText = conventionLineText(rawLine);
    if (sourceText.length === 0 || sourceText.startsWith("<!--")) continue;
    const negated = NEGATION_RE.test(sourceText);

    // One line may carry several prohibitions ("不要 force push，也不要
    // 直接提交到 master") — each kind is judged independently.
    if (negated && FORCE_PUSH_RE.test(sourceText)) {
      rules.push({ kind: "force_push", layer, sourceText, branches: [], paths: [] });
    }

    const genericProtected = GENERIC_PROTECTED_RE.test(sourceText);
    if (
      genericProtected ||
      (negated && PROTECTED_BRANCH_RE.test(sourceText) && COMMIT_PUSH_RE.test(sourceText))
    ) {
      const branches = new Set<string>();
      for (const match of sourceText.matchAll(/\b(main|master)\b/g)) branches.add(match[1] ?? "");
      if (branches.size === 0) {
        branches.add("main");
        branches.add("master");
      }
      rules.push({ kind: "protected_branch", layer, sourceText, branches: [...branches], paths: [] });
    }

    if (negated && MUTATE_VERB_RE.test(sourceText)) {
      const paths = extractLinePaths(sourceText);
      if (paths.length > 0) {
        rules.push({ kind: "forbidden_path", layer, sourceText, branches: [], paths });
        continue;
      }
    }
    if (FORBIDDEN_MARKER_RE.test(sourceText)) {
      const paths = extractLinePaths(sourceText);
      if (paths.length > 0) {
        rules.push({ kind: "forbidden_path", layer, sourceText, branches: [], paths });
      }
    }
  }
  return rules;
}

/** Parse all three layers (global → workspace → bot) into one rule list. */
export function parseProhibitions(layers: LayeredConventionTexts): ParsedProhibition[] {
  return [
    ...(layers.global ? parseLayerProhibitions(layers.global, "global") : []),
    ...(layers.workspace ? parseLayerProhibitions(layers.workspace, "workspace") : []),
    ...(layers.bot ? parseLayerProhibitions(layers.bot, "bot") : []),
  ];
}

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "read_file",
  "readfile",
  "cat",
  "ls",
  "list",
  "list_files",
  "glob",
  "find",
  "rg",
  "grep",
  "search",
  "memory_search",
  "memory_read",
  "memory_episodes",
  "memory_query",
  "check_delegation",
  "get_delegation",
]);

const DELEGATION_TOOLS: ReadonlySet<string> = new Set([
  "delegate_to_agent",
  "delegate",
  "dispatch_agent",
  "spawn_agent",
]);

const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "cat",
  "ls",
  "rg",
  "grep",
  "head",
  "tail",
  "less",
  // NOTE: `find` is deliberately NOT here — plain find reads, but
  // `find <path> -delete` mutates (QA bypass D); commandIsMutating
  // separates the two.
  "tree",
  "pwd",
  "echo",
  "printf",
  "wc",
  "stat",
  "file",
  "which",
  "true",
]);

const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "grep",
  "ls-files",
  "rev-parse",
  "branch",
  "remote",
  "describe",
  "cat-file",
]);

function verdict(rule: ParsedProhibition, detail: string): ProhibitionVerdict {
  return {
    blocked: true,
    kind: rule.kind,
    layer: rule.layer,
    sourceText: rule.sourceText,
    message: `Blocked by user convention (${rule.layer}): ${rule.sourceText} — ${detail}`,
    rule,
  };
}

function allowedVerdict(): ProhibitionVerdict {
  return { blocked: false, kind: null, layer: null, sourceText: null, message: "", rule: null };
}

/** Split a shell command into simple-command segments on shell operators. */
function splitSegments(command: string): string[] {
  return command
    .split(/&&|\|\||[;\n|]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/** Minimal shell tokenization: whitespace split honoring single/double quotes. */
function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const char of segment) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/** Locate `git` and its subcommand, skipping `sudo`/`env`/assignments and git global options. */
function gitSubcommand(tokens: string[]): { subcommand: string; args: string[] } | null {
  let index = tokens.findIndex((token) => token === "git");
  if (index < 0) return null;
  index += 1;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (token === "-C" || token === "-c") {
      index += 2;
      continue;
    }
    if (token.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  const subcommand = tokens[index];
  if (subcommand === undefined) return null;
  return { subcommand, args: tokens.slice(index + 1) };
}

/**
 * Options that consume the following token as their value (when
 * judging push refspecs). Audited against `git push`: only true
 * value-taking options belong here. Boolean and optional-value flags
 * (`-u`/`--set-upstream`, `--signed[=keyid]`, `--force-with-lease[=ref]`)
 * must NOT be listed — consuming the next token (`origin`) as their
 * "value" would hide the real refspec (QA bypass A).
 */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-o",
  "--push-option",
  "--repo",
  "--receive-pack",
  "--exec",
  "--set-upstream-to",
]);

function isForcePushToken(token: string): boolean {
  if (token === "--force" || token.startsWith("--force=")) return true;
  if (token === "--force-with-lease" || token.startsWith("--force-with-lease=")) return true;
  if (token.startsWith("--")) return false;
  // Short-flag cluster such as `-f` or `-fu`: any bundled `f` is force.
  return /^-[a-zA-Z]*f/.test(token);
}

/** Branch a push refspec lands on (`HEAD:main` → `main`, `main` → `main`, `+main:main` → `main`). */
function refspecBranch(refspec: string): string {
  const target = refspec.replace(/^\+/, "").split(":").pop() ?? "";
  return target.replace(/^refs\/heads\//, "");
}

function pathMatchesRule(candidate: string, rulePath: string): boolean {
  const path = normalizeProhibitionPath(candidate);
  if (path.length === 0) return false;
  if (path === rulePath) return true;
  if (path.startsWith(`${rulePath}/`)) return true;
  // A relative candidate matches an absolute rule path by exact suffix.
  if (rulePath.startsWith("/") && !path.startsWith("/")) {
    return rulePath.endsWith(`/${path}`);
  }
  return false;
}

function isAncestorOf(candidate: string, rulePath: string): boolean {
  const path = normalizeProhibitionPath(candidate);
  return path.length > 0 && (rulePath === path || rulePath.startsWith(`${path}/`));
}

const DESTRUCTIVE_COMMANDS: ReadonlySet<string> = new Set(["rm", "mv", "truncate", "dd", "shred"]);
const MUTATING_COMMANDS: ReadonlySet<string> = new Set([
  "cp",
  "tee",
  "chmod",
  "chown",
  "mkdir",
  "rmdir",
  "touch",
  "install",
  "ln",
]);

/** Interpreter heads whose `-c`/`-e` payloads can write files (QA bypass D). */
const INTERPRETER_COMMANDS: ReadonlySet<string> = new Set([
  "python",
  "python3",
  "node",
  "bun",
  "deno",
  "ruby",
  "perl",
]);

/**
 * Whether a segment carries a recognizable file-writing payload:
 * Python `open(..., 'w'|'a'|'x'|...)` / `mode='w'`, Node
 * `writeFile(Sync)`/`appendFile(Sync)`/`createWriteStream`, Ruby/
 * Perl equivalents. Read-mode opens (`'r'`) never match.
 */
function hasInterpreterWritePattern(segment: string): boolean {
  return (
    /\bopen\s*\([^)]*['"][wa+x]/i.test(segment) ||
    /\bmode\s*=\s*['"][wa+x]/i.test(segment) ||
    /\bwriteFile(?:Sync)?\s*\(/.test(segment) ||
    /\bappendFile(?:Sync)?\s*\(/.test(segment) ||
    /\bcreateWriteStream\s*\(/.test(segment) ||
    /\bFile\.write\s*\(/.test(segment) ||
    /\bIO\.write\s*\(/.test(segment)
  );
}

/** Quoted string contents of a segment (single or double quotes). */
function quotedStrings(segment: string): string[] {
  const out: string[] = [];
  for (const match of segment.matchAll(/'([^']*)'|"([^"]*)"/g)) {
    const value = match[1] ?? match[2] ?? "";
    if (value.length > 0) out.push(value);
  }
  return out;
}

/**
 * Path-like substrings embedded in code text (`open('/srv/x','w')`
 * yields `/srv/x`): absolute paths and relative paths containing a
 * slash, harvested from the raw segment so code-wrapped candidates
 * compare correctly against forbidden paths.
 */
function embeddedPaths(segment: string): string[] {
  const out: string[] = [];
  const pattern = /(?:\/[\w.~%+-]+(?:\/[\w.~%+-]+)+\/?)|(?:[\w][\w.~%+-]*(?:\/[\w.~%+-]+)+\/?)/g;
  for (const match of segment.matchAll(pattern)) {
    const value = match[0];
    if (value.length > 1) out.push(value);
  }
  return out;
}

function commandIsMutating(segment: string, tokens: string[]): boolean {
  if (segment.includes(">")) return true;
  const head = tokens.find((token) => token !== "sudo" && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) && token !== "env");
  if (head === undefined) return false;
  if (READ_ONLY_COMMANDS.has(head)) return false;
  if (head === "sed" || head === "perl") {
    return tokens.some((token) => token === "-i" || token.startsWith("-i"));
  }
  // `find <path> -delete` / `-exec rm|mv|cp` mutates; plain find reads.
  if (head === "find") {
    if (tokens.includes("-delete")) return true;
    const execAt = tokens.indexOf("-exec");
    return execAt >= 0 && ["rm", "mv", "cp"].includes(tokens[execAt + 1] ?? "");
  }
  if (INTERPRETER_COMMANDS.has(head)) return hasInterpreterWritePattern(segment);
  if (DESTRUCTIVE_COMMANDS.has(head) || MUTATING_COMMANDS.has(head)) return true;
  if (head === "git") {
    const parsed = gitSubcommand(tokens);
    if (parsed === null) return false;
    if (READ_ONLY_GIT_SUBCOMMANDS.has(parsed.subcommand)) return false;
    return ["add", "commit", "push", "checkout", "switch", "reset", "clean", "rm", "mv", "stash", "merge", "rebase", "cherry-pick", "revert", "tag"].includes(
      parsed.subcommand,
    );
  }
  return false;
}

/** Path-like tokens of one shell segment (contains `/`). */
function segmentPaths(tokens: string[]): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    const clean = token.replace(/^[("']+|[")']+$/g, "");
    if (clean.includes("/")) out.push(clean);
  }
  return out;
}

function collectArgPaths(invocation: ToolProhibitionInvocation): string[] {
  const paths: string[] = [];
  for (const path of invocation.paths ?? []) {
    if (typeof path === "string" && path.length > 0) paths.push(path);
  }
  const walk = (value: unknown): void => {
    if (typeof value === "string") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const lowered = key.toLowerCase();
      if (
        ["path", "filepath", "file_path", "filename", "file", "target", "destination", "dest", "output", "outputpath", "output_path", "to"].includes(
          lowered,
        ) &&
        typeof entry === "string" &&
        entry.length > 0
      ) {
        paths.push(entry);
      }
      walk(entry);
    }
  };
  walk(invocation.args ?? {});
  return paths;
}

function commandTextOf(invocation: ToolProhibitionInvocation): string | undefined {
  if (typeof invocation.command === "string" && invocation.command.length > 0) return invocation.command;
  const args = invocation.args ?? {};
  for (const key of ["command", "cmd", "input", "script"] as const) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function currentBranchOf(invocation: ToolProhibitionInvocation): string | undefined {
  if (typeof invocation.currentBranch === "string" && invocation.currentBranch.length > 0) {
    return invocation.currentBranch;
  }
  const branch = invocation.args?.currentBranch ?? invocation.args?.branch;
  return typeof branch === "string" && branch.length > 0 ? branch : undefined;
}

const SHELL_WRAPPER_RE =
  /(?:^|[\s;|&])(?:sudo\s+)?(?:env\s+(?:\w+=\S+\s+)*)?(bash|sh|zsh|fish|dash|ksh)\s+-[a-zA-Z]*c[a-zA-Z]*(?:\s+(?:\S+))?\s+('(?:[^']*)'|"(?:[^"]*)")/g;
const EVAL_RE = /(?:^|[\s;|&])(?:sudo\s+)?eval\s+('(?:[^']*)'|"(?:[^"]*)"|[^;&|]+)/g;

/**
 * Inner command strings hidden inside shell wrappers (`bash -c '…'`,
 * `sh -lc "…"`, `eval '…'`, QA bypass C), collected recursively to a
 * bounded depth so nested wrappers cannot hide a forbidden command.
 */
function unwrapShellCommands(command: string, depth = 3): string[] {
  if (depth <= 0) return [];
  const found: string[] = [];
  const unquote = (raw: string): string => {
    const trimmed = raw.trim();
    if (
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };
  for (const match of command.matchAll(SHELL_WRAPPER_RE)) {
    const inner = unquote(match[2] ?? "");
    if (inner.length > 0) found.push(inner, ...unwrapShellCommands(inner, depth - 1));
  }
  for (const match of command.matchAll(EVAL_RE)) {
    const inner = unquote(match[1] ?? "");
    if (inner.length > 0) found.push(inner, ...unwrapShellCommands(inner, depth - 1));
  }
  // Unquoted `-c` payloads (`bash -c git push …`): the rest of the
  // simple command. Only collected when it cannot be mistaken for a
  // quoted payload (handled above).
  const unquoted = /(?:^|[\s;|&])(?:sudo\s+)?(?:bash|sh|zsh|fish|dash|ksh)\s+-(?:[a-zA-Z]*c[a-zA-Z]*)\s+(?!['"])([^;&|\n]+)/g;
  for (const match of command.matchAll(unquoted)) {
    const inner = (match[1] ?? "").trim();
    if (inner.length > 0) found.push(inner, ...unwrapShellCommands(inner, depth - 1));
  }
  return [...new Set(found)];
}

/** The command plus every unwrapped inner command (outermost first). */
function collectCommandTexts(command: string): string[] {
  return [command, ...unwrapShellCommands(command)];
}

/**
 * Judge one tool invocation against parsed prohibitions. Returns the
 * first blocking rule (force push → protected branch → forbidden
 * path), or an allow verdict. Read-only tools/commands always allow.
 */
export function evaluateToolProhibition(
  rules: readonly ParsedProhibition[],
  invocation: ToolProhibitionInvocation,
): ProhibitionVerdict {
  if (rules.length === 0) return allowedVerdict();
  const toolName = (invocation.toolName ?? "").trim().toLowerCase();
  if (toolName.length > 0 && READ_ONLY_TOOLS.has(toolName)) return allowedVerdict();

  const forcePushRules = rules.filter((rule) => rule.kind === "force_push");
  const branchRules = rules.filter((rule) => rule.kind === "protected_branch");
  const pathRules = rules.filter((rule) => rule.kind === "forbidden_path");
  const currentBranch = currentBranchOf(invocation);

  // 1 + 2. Shell commands: git push/commit in any segment of the
  // command, including payloads hidden inside `bash -c '…'` wrappers.
  const command = commandTextOf(invocation);
  const commandTexts = command !== undefined ? collectCommandTexts(command) : [];
  for (const commandText of commandTexts) {
    for (const segment of splitSegments(commandText)) {
      const tokens = tokenize(segment);
      const parsed = gitSubcommand(tokens);
      if (parsed?.subcommand === "push") {
        const positional = parsed.args.filter(
          (token, position) =>
            !token.startsWith("-") &&
            !(position > 0 && VALUE_OPTIONS.has(parsed.args[position - 1] ?? "")),
        );
        const refspecs = positional.slice(1); // first positional is the remote
        for (const rule of forcePushRules) {
          // `-f`/`--force…` flags, or a `+`-prefixed refspec (QA bypass B:
          // `git push origin +feature` is a force push by refspec).
          if (parsed.args.some(isForcePushToken) || refspecs.some((refspec) => refspec.startsWith("+"))) {
            return verdict(rule, `force push is prohibited (matched: git push ${parsed.args.join(" ")})`);
          }
        }
        for (const rule of branchRules) {
          for (const refspec of refspecs) {
            const branch = refspecBranch(refspec);
            if (branch === "HEAD" || branch === "@") {
              if (currentBranch !== undefined && rule.branches.includes(currentBranch)) {
                return verdict(rule, `direct push of protected branch ${currentBranch} is prohibited`);
              }
              continue;
            }
            if (rule.branches.includes(branch)) {
              return verdict(rule, `direct push to protected branch ${branch} is prohibited`);
            }
          }
          if (
            refspecs.length === 0 &&
            currentBranch !== undefined &&
            rule.branches.includes(currentBranch)
          ) {
            return verdict(rule, `direct push from protected branch ${currentBranch} is prohibited`);
          }
        }
      }
      if (parsed?.subcommand === "commit") {
        for (const rule of branchRules) {
          if (currentBranch !== undefined && rule.branches.includes(currentBranch)) {
            return verdict(
              rule,
              `direct commit on protected branch ${currentBranch} is prohibited`,
            );
          }
        }
      }
    }
  }

  // 3a. Forbidden paths inside mutating shell commands (including
  // unwrapped `bash -c '…'` payloads and interpreter write patterns).
  if (pathRules.length > 0) {
    for (const commandText of commandTexts) {
    for (const segment of splitSegments(commandText)) {
      const tokens = tokenize(segment);
      if (!commandIsMutating(segment, tokens)) continue;
      const head = tokens.find((token) => token !== "sudo" && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) && token !== "env");
      const destructive = head !== undefined && DESTRUCTIVE_COMMANDS.has(head);
      const candidates = segmentPaths(tokens);
      // Interpreter payloads and `find` hide paths inside quoted code
      // (`open('/srv/protected/a','w')`, `find /srv/protected -delete`):
      // quoted contents are candidates too (QA bypass D). Read-only
      // payloads never reach here — the segment must be mutating.
      if (head !== undefined && (INTERPRETER_COMMANDS.has(head) || head === "find")) {
        candidates.push(...quotedStrings(segment), ...embeddedPaths(segment));
      }
      for (const candidate of candidates) {
        for (const rule of pathRules) {
          for (const rulePath of rule.paths) {
            if (pathMatchesRule(candidate, rulePath) || (destructive && isAncestorOf(candidate, rulePath))) {
              return verdict(rule, `modifying forbidden path ${rulePath} is prohibited`);
            }
          }
        }
      }
    }
    }
  }

  // 3b. Forbidden paths passed as tool arguments (write/edit/delete tools).
  if (pathRules.length > 0) {
    for (const candidate of collectArgPaths(invocation)) {
      for (const rule of pathRules) {
        for (const rulePath of rule.paths) {
          if (pathMatchesRule(candidate, rulePath)) {
            return verdict(rule, `modifying forbidden path ${rulePath} is prohibited`);
          }
        }
      }
    }
    // 3c. Delegation briefs naming a forbidden path as their target.
    if (DELEGATION_TOOLS.has(toolName)) {
      const text = invocation.text ?? invocation.args?.brief ?? invocation.args?.text;
      if (typeof text === "string" && text.length > 0) {
        for (const candidate of segmentPaths(tokenize(text))) {
          for (const rule of pathRules) {
            for (const rulePath of rule.paths) {
              if (pathMatchesRule(candidate, rulePath)) {
                return verdict(rule, `delegation targets forbidden path ${rulePath}`);
              }
            }
          }
        }
        for (const candidate of invocation.paths ?? []) {
          for (const rule of pathRules) {
            for (const rulePath of rule.paths) {
              if (pathMatchesRule(candidate, rulePath)) {
                return verdict(rule, `delegation targets forbidden path ${rulePath}`);
              }
            }
          }
        }
      }
    }
  }

  return allowedVerdict();
}

/** Parse the three layers fresh and judge one invocation in one call. */
export function checkToolProhibition(
  layers: LayeredConventionTexts,
  invocation: ToolProhibitionInvocation,
): ProhibitionVerdict {
  return evaluateToolProhibition(parseProhibitions(layers), invocation);
}
