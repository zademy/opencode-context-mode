/**
 * OpenCode / KiloCode TypeScript plugin entry point for open-context-mode.
 *
 * Supports BOTH plugin API generations from one default export:
 *   - OpenCode 1.x / KiloCode call `server(ctx)` and read a v1 hook map.
 *   - OpenCode 2.x calls `setup(ctx)` and registers on the v2 plugin domains.
 * The official dual-shape contract is `{ ...Plugin.define({id, setup}), server }`;
 * the two APIs are separate and this file adapts between them explicitly.
 *
 * V1 hooks (v1.0.107 — Mickey OC-1..OC-4 follow-up):
 *   - tool.execute.before  — Routing enforcement (deny/modify/passthrough)
 *   - tool.execute.after   — Session event capture + first-fire AGENTS.md scan (OC-4)
 *   - experimental.session.compacting — Compaction snapshot + budget-capped auto-injection (OC-3)
 *   - experimental.chat.system.transform — ROUTING_BLOCK + resume snapshot injection (OC-1)
 *   - chat.message         — User-prompt capture w/ CCv2 inline filter (OC-2) + AGENTS.md scan (OC-4)
 *   - event                — per-turn token + cost capture
 *   - tool                 — the 11 open_ctx_* tools, in-process (no stdio MCP child)
 *
 * V2 equivalents (see setupContextModeV2):
 *   tool.execute.before   → ctx.tool.hook("execute.before")
 *   tool.execute.after    → ctx.tool.hook("execute.after")
 *   chat.message          → ctx.session.hook("prompt")
 *   …session.compacting   → ctx.session.hook("compaction")
 *   …chat.system.transform→ ctx.session.hook("context")
 *   event                 → ctx.event.subscribe()
 *   tool map              → ctx.tool.transform()
 *
 * Constraints:
 *   - No SessionStart hook (OpenCode doesn't support it — #14808, #5409)
 *   - context injection now via chat.system.transform surrogate (OC-1)
 *   - No routing file auto-write (avoid dirtying project trees)
 *   - Session cleanup happens at plugin init (no SessionStart)
 */

import { dirname, resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";

import z from "zod/v4";

import { resolveSessionDbPath, SessionDB } from "../../session/db.js";
import { extractEvents, extractUserEvents, parseOpencodeUsage, buildAgentUsageEvent } from "../../session/extract.js";
import type { HookInput } from "../../session/extract.js";
import { buildResumeSnapshot } from "../../session/snapshot.js";
import type { SessionEvent } from "../../types.js";
import { AdapterPlatformType, OpenCodeAdapter } from "./index.js";
import { PLATFORM_ENV_VARS } from "../detect.js";
import { zod3ShapeToV4 } from "./zod3tov4.js";
import { slimToolSchema } from "../../util/schema-token-savings.js";
import { elideConfig, elideToolResults } from "./history-elide.js";
import { columnarConfig, columnarLabel, compactToolResultWithIndex } from "./json-columnar.js";

// ── Types ─────────────────────────────────────────────────

/** OpenCode / Kilo plugin input — both platforms pass at least `directory`. */
type PluginClientAppLogBodyExtra = {
  sessionId?: string;
  source?: string;
};

type PluginClientAppLogBody = {
  service: string;
  level: "info" | "warn" | "error" | "debug"; // Strict union for log levels
  message: string;
  extra?: PluginClientAppLogBodyExtra;
};

type PluginClientAppLogOptions = {
  body: PluginClientAppLogBody;
};

type PluginClientApp = {
  log: (options: PluginClientAppLogOptions) => Promise<void>;
};

type PluginClient = {
  app: PluginClientApp;
};

type PluginContext = {
  client: PluginClient;
  directory: string;
};

/**
 * OpenCode 2.x plugin context. Only the members this adapter actually touches
 * are declared — the real Context is a superset (see @opencode/plugin).
 */
type V2Context = {
  location: { directory: string };
  session: {
    hook: (name: string, cb: (event: any) => unknown) => Promise<unknown>;
  };
  tool: {
    hook: (name: string, cb: (event: any) => unknown) => Promise<unknown>;
    transform: (cb: (editor: any) => void) => Promise<unknown>;
  };
  event: { subscribe: (opts?: { signal?: AbortSignal }) => AsyncIterable<any> };
};

type NativeToolContext = {
  sessionID: string;
  messageID: string;
  agent: string;
  directory: string;
  worktree?: string;
  abort?: AbortSignal;
  metadata?: (input: { title?: string; metadata?: Record<string, unknown> }) => void;
};

type NativeToolDefinition = {
  description: string;
  args: Record<string, unknown>;
  execute: (
    args: Record<string, unknown>,
    ctx: NativeToolContext,
  ) => Promise<string | { title?: string; output: string; metadata?: Record<string, unknown> }>;
};

/**
 * A registered open_ctx_* tool, host-agnostic. `run` is the single implementation;
 * the v1 and v2 adapters below only translate its arguments and result shape.
 */
type NativeToolSpec = {
  name: string;
  title: string;
  description: string;
  /** Zod 4 shape — what v1 hosts expect in `args`. */
  zodShape: Record<string, unknown>;
  /** JSON Schema — what v2 hosts expect in `input`. */
  jsonSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>, sessionId: string) => Promise<string>;
};

/** OpenCode tool.execute.before — first parameter */
interface BeforeHookInput {
  tool: string;
  sessionID: string;
  callID: string;
}

/** OpenCode tool.execute.before — second parameter */
interface BeforeHookOutput {
  args: any;
}

/** OpenCode tool.execute.after — first parameter */
interface AfterHookInput {
  tool: string;
  sessionID: string;
  callID: string;
  args: any;
}

/** OpenCode tool.execute.after — second parameter */
interface AfterHookOutput {
  title: string;
  output: string;
  metadata: any;
}

/**
 * OpenCode generic bus `event` hook — single parameter.
 * The plugin SDK delivers every bus Event here (refs/platforms/opencode/
 * packages/plugin/src/index.ts:224). We narrow to `message.updated`, whose
 * `properties.info` is the full assistant Message carrying tokens/cost/modelID.
 */
interface EventHookInput {
  event?: {
    type?: string;
    properties?: { info?: { sessionID?: string } & Record<string, unknown> };
  };
}

/** OpenCode experimental.session.compacting — first parameter */
interface CompactingHookInput {
  sessionID: string;
}

/** OpenCode experimental.session.compacting — second parameter */
interface CompactingHookOutput {
  context: string[];
  prompt?: string;
}

/**
 * OpenCode experimental.chat.system.transform — first parameter.
 * Verified against sst/opencode/dev/packages/plugin/src/index.ts:
 *   input: { sessionID?: string; model: Model }
 * `sessionID` is optional in the SDK type but is in practice always set
 * (the transform runs *for* a session). We treat it as required and
 * skip injection when absent rather than fall back to a fabricated ID.
 *
 * NOTE: We deliberately do NOT use `experimental.chat.messages.transform`.
 * Its SDK input shape is `{}` (no sessionID) and its output is
 * `{ messages: { info: Message; parts: Part[] }[] }` — the prior code
 * (`output.messages.unshift({ role, content })`) wrote a value of the
 * wrong shape and was silently dropped (Mickey / PR #376 root cause).
 */
interface SystemTransformHookInput {
  sessionID?: string;
  model: unknown;
}

/** OpenCode experimental.chat.system.transform — second parameter */
interface SystemTransformHookOutput {
  system: string[];
}

/**
 * OpenCode chat.message hook — verified against
 * refs/platforms/opencode/packages/plugin/src/index.ts:233.
 *   input:  { sessionID; agent?; model?; messageID?; variant? }
 *   output: { message: UserMessage; parts: Part[] }
 * We read text from `parts[*].text` (the orchestrator reference at
 * refs/plugin-examples/opencode/opencode-orchestrator/src/plugin-handlers/
 * chat-message-handler.ts:41-65 uses the same pattern).
 */
interface ChatMessageHookInput {
  sessionID: string;
  agent?: string;
  messageID?: string;
}

interface ChatMessagePart {
  type: string;
  text?: string;
}

interface ChatMessageHookOutput {
  message: unknown;
  parts: ChatMessagePart[];
}

// Synthetic message tags emitted by harnesses (CCv2 inline filter). When the
// user "message" is actually a system-generated nudge (e.g. tool-result, system
// reminder), capturing it as user_prompt would flood the DB with noise.
const SYNTHETIC_MESSAGE_PREFIXES = ["<task-notification>", "<system-reminder>", "<context_guidance>", "<tool-result>"];

function isSyntheticMessage(text: string): boolean {
  const trimmed = text.trim();
  return SYNTHETIC_MESSAGE_PREFIXES.some((p) => trimmed.startsWith(p));
}

// ── Helpers ───────────────────────────────────────────────

// Quorum markers — must NOT be substrings of each other (#487).
// Each token uniquely identifies the routing block / open-context-mode rules
// without overlapping any other marker. The XML tag is the primary signal;
// the two distinctive bare tool names are the secondary signals. Together
// any 2 of 3 confirm the system prompt already carries routing instructions.
const ROUTING_MARKERS = ["<context_window_protection>", "open_ctx_search", "open_ctx_index"];

function systemHasRoutingInstructions(system: string[]): boolean {
  const text = system.join("\n");
  // Word-boundary check guards against unrelated identifiers that happen to
  // share a prefix/suffix (e.g. a hypothetical `open_ctx_search_v2`).
  const wordBoundary = (m: string) => {
    if (m.startsWith("<")) return text.includes(m);
    const re = new RegExp(`(?:^|\\W)${m.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}(?:\\W|$)`);
    return re.test(text);
  };
  return ROUTING_MARKERS.filter(wordBoundary).length >= 2;
}

/**
 * OpenCode 2.x types the system prompt as `SystemPart[]`
 * (`{ type: "text", text, cache? }`), not `string[]`. Every v2 injection goes
 * through here so the shape stays in one place.
 */
function textPart(text: string): { type: "text"; text: string } {
  return { type: "text", text };
}

/**
 * Insert `text` into a system-prompt array at `index`, matching whatever
 * element shape that array already uses.
 *
 * v1 hosts pass `string[]`; v2 hosts pass `SystemPart[]`
 * (`{ type: "text", text }`). Splicing a bare string into a v2 array would
 * produce an element the provider driver cannot read, so the block would
 * silently never reach the model — the exact class of bug that dropped the
 * resume snapshot in PR #376. The element type is read off the array itself
 * rather than hardcoded per entry point, so both generations share one path.
 */
function injectSystemText(system: unknown[], index: number, text: string): void {
  if (text.length === 0) return;
  const sample = system.find((p) => p !== undefined && p !== null);
  const wantsParts = typeof sample === "object" && typeof (sample as { text?: unknown }).text === "string";
  if (!wantsParts) {
    // v1 string[] hosts keep the positional splice — v1 contract.
    system.splice(index, 0, text);
    return;
  }
  // #1085: OpenCode maps every surviving system entry to its own
  // role:"system" message on the wire. Strict single-system templates
  // (local Qwen behind llama.cpp Jinja templating) reject any second
  // system message with HTTP 500 "System message must be at the
  // beginning." Consolidate into the FIRST existing text part instead
  // of inserting a new element: one system message stays one, the
  // host's header stays at the front (the text still starts with it, so
  // the provider prefix-cache fold survives), and sequential injections
  // append in call order.
  const first = system.find((p) => p !== null && typeof p === "object" && typeof (p as { text?: unknown }).text === "string") as
    | { text: string }
    | undefined;
  if (first) {
    first.text = first.text.length > 0 ? first.text + "\n\n" + text : text;
    return;
  }
  system.splice(index, 0, textPart(text));
}

function systemPartTexts(system: unknown): string[] {
  if (!Array.isArray(system)) return [];
  return system
    .map((p) => (typeof p === "string" ? p : p && typeof p === "object" && typeof (p as any).text === "string" ? (p as any).text : ""))
    .filter((t) => t.length > 0);
}

/**
 * Detect whether the plugin is running under KiloCode or OpenCode.
 *
 * Reuses the canonical PLATFORM_ENV_VARS list (src/platforms/detect.ts) instead
 * of hardcoding env var names — single source of truth, future-proof if Kilo
 * or OpenCode add/rename env vars upstream.
 *
 * Order matters: KiloCode is an OpenCode fork and sets `OPENCODE=1` in
 * addition to `KILO_PID`. PLATFORM_ENV_VARS lists `kilo` BEFORE `opencode`
 * so KILO_PID wins the iteration.
 *
 * Pre-fix version was `return process.env.KILO_PID ? "kilo" : "opencode";` —
 * surfaced by github.com/mksglu/open-context-mode/pull/376 (mikij). Full symmetric
 * fix: also actively check opencode env vars instead of blind fallback.
 */
function getPlatform(): AdapterPlatformType {
  for (const [platform, vars] of PLATFORM_ENV_VARS) {
    if (platform !== "kilo" && platform !== "opencode") continue;
    if (vars.some((v) => process.env[v.name])) {
      return platform as AdapterPlatformType;
    }
  }
  // Plugin host should always set one of the env vars. Fallback to opencode
  // (the wider ecosystem) when neither is set, for predictable behavior.
  return "opencode";
}

/** Best-effort debug sink. Never rejects — debug logging must not break a turn. */
type LogSink = (message?: string, extra?: PluginClientAppLogBodyExtra) => Promise<void>;

// ── Shared state + handlers ───────────────────────────────

/**
 * Everything both API generations need: adapter, DB, routing modules, tool
 * specs, and the hook bodies. Building this once and adapting it twice keeps
 * v1 and v2 behaviorally identical by construction.
 */
type ContextModeState = {
  projectDir: string;
  db: SessionDB;
  routing: any;
  routingBlock: string;
  platform: AdapterPlatformType;
  toolSpecs: NativeToolSpec[];
  /** SPEC hook-resilience: capabilities that failed to load and are running degraded (empty = healthy). */
  degraded: string[];
  /**
   * Store one elided transcript payload under `label` and report whether it
   * landed. False means the bytes are NOT retrievable, and the caller must
   * leave the transcript alone. v2-only: see setupContextModeV2.
   */
  indexForElision: (text: string, label: string, sessionId: string) => Promise<boolean>;
  captureAgentsMd: (sessionId: string) => void;
  safeLog: LogSink;
  /** v1-only: the shell tool also reports a `directory` the v2 ToolContext lacks. */
  handlers: {
    before: (input: BeforeHookInput, output: BeforeHookOutput) => Promise<void>;
    after: (input: AfterHookInput, output: AfterHookOutput) => Promise<void>;
    onEvent: (input: EventHookInput) => Promise<void>;
    onPrompt: (input: ChatMessageHookInput, output: ChatMessageHookOutput) => Promise<void>;
    onCompaction: (input: CompactingHookInput, output: CompactingHookOutput) => Promise<string | void>;
    onContext: (input: SystemTransformHookInput, output: SystemTransformHookOutput, opts?: ContextHookOptions) => Promise<void>;
  };
};

/**
 * `routingOncePerSession` is a v2-only concern. v1's
 * `experimental.chat.system.transform` fires once per turn and deliberately
 * re-injects the routing block every time for reliability. v2's `context` hook
 * instead fires for EVERY request kind — primary, compaction, title, generate
 * — so re-injecting unconditionally would burn ~2K chars on every title
 * generation. v2 opts in to the per-session guard; v1 keeps its own behavior.
 */
type ContextHookOptions = { routingOncePerSession?: boolean };

/**
 * SPEC hook-resilience: injection points for resilience tests. Each
 * path/db override lets a test force ONE capability to fail and assert the
 * rest of the plugin still loads. Production callers pass nothing and get
 * the real resolutions.
 */
type InitStateDeps = {
  routingPath?: string;
  routingBlockPath?: string;
  toolNamingPath?: string;
  autoInjectionPath?: string;
  dbPath?: string;
};

/**
 * Deliberate routing denial thrown by `handlers.before` to block a tool
 * call. `failSafe` rethrows these untouched — a deny is a decision, not a
 * failure. Extends Error so every host (v1 hook islands and the v2 plugin
 * API alike), which treats any throw as "block the call", keeps its exact
 * behavior.
 */
class RoutingDenyError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "RoutingDenyError";
  }
}

/** Consecutive failures before a hook is disabled for the rest of the process. */
const HOOK_FAILURE_THRESHOLD = 3;

/**
 * Per-process hook health, keyed by hook name. Three consecutive failures
 * of the same hook mean something is systematically broken (host shape
 * drift, corrupt state), so the hook is disabled instead of failing every
 * turn.
 */
const hookHealth = new Map<string, { consecutive: number; disabled: boolean }>();

/** Fire-and-forget log that can never throw or reject into the caller. */
function logSafe(safeLog: LogSink, message: string, extra?: PluginClientAppLogBodyExtra): void {
  try {
    void Promise.resolve(safeLog(message, extra)).catch(() => {});
  } catch {
    // A throwing sink must not break the failure path itself.
  }
}

/**
 * SPEC hook-resilience: fail-safe boundary around every hook handler —
 * the one choke point that guarantees an internal error NEVER reaches the
 * host turn loop.
 *
 * - a deliberate RoutingDenyError rethrows (blocking decisions still block);
 * - anything else is described, reported via safeLog, and degrades to the
 *   passthrough value (undefined — every hook treats it as "no change");
 * - after HOOK_FAILURE_THRESHOLD consecutive failures the hook is disabled
 *   for the rest of the process (one log line, then silent passthrough).
 */
function failSafe<A extends unknown[], R>(hookName: string, safeLog: LogSink, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    const health = hookHealth.get(hookName);
    if (health?.disabled) return undefined as R;
    try {
      const result = await fn(...args);
      if (health) health.consecutive = 0;
      return result;
    } catch (error) {
      if (error instanceof RoutingDenyError) throw error;
      const entry = health ?? { consecutive: 0, disabled: false };
      entry.consecutive += 1;
      hookHealth.set(hookName, entry);
      if (entry.consecutive >= HOOK_FAILURE_THRESHOLD) {
        if (!entry.disabled) {
          entry.disabled = true;
          logSafe(
            safeLog,
            `hook ${hookName} disabled after ${HOOK_FAILURE_THRESHOLD} consecutive failures — last error: ${describeError(error)}`,
            { source: "hook-resilience" },
          );
        }
      } else {
        logSafe(
          safeLog,
          `hook ${hookName} failed (${entry.consecutive}/${HOOK_FAILURE_THRESHOLD}): ${describeError(error)} — degraded to passthrough`,
          { source: "hook-resilience" },
        );
      }
      return undefined as R;
    }
  };
}

/** Test-only: clear the per-process breaker state between tests. */
function resetHookHealthForTests(): void {
  hookHealth.clear();
}

/**
 * SPEC hook-resilience: import a .mjs capability behind its own guard. A
 * failed import records the capability in `degraded` and returns
 * undefined — callers provide the fallback ("" / passthrough / no-op).
 */
async function importOptional(label: string, modulePath: string, degraded: string[], safeLog: LogSink): Promise<any> {
  try {
    return await import(pathToFileURL(modulePath).href);
  } catch (error) {
    degraded.push(label);
    logSafe(safeLog, `${label} module failed to load (${describeError(error)}) — related features degrade gracefully`, {
      source: "hook-resilience",
    });
    return undefined;
  }
}

/**
 * SPEC hook-resilience: drop-in stand-in for when the real SessionDB
 * cannot open. Every method is a no-op and reads return empty values —
 * callers already tolerate empty results ("no row → retry on next turn"),
 * so capture, resume and compaction keep running without touching a
 * broken database.
 */
function createNoopSessionDB(): SessionDB {
  return {
    cleanupOldSessions: () => undefined,
    ensureSession: () => undefined,
    insertEvent: () => undefined,
    getEvents: () => [],
    getSessionStats: () => ({}),
    upsertResume: () => undefined,
    incrementCompactCount: () => undefined,
    claimLatestUnconsumedResume: () => undefined,
  } as unknown as SessionDB;
}

async function initState(projectDir: string, safeLog: LogSink, deps: InitStateDeps = {}): Promise<ContextModeState> {
  // Resolve build dir from compiled JS location
  const platform = getPlatform();
  const adapter = new OpenCodeAdapter(platform);
  // Pin the platform for the in-process open_ctx_* server module (#1174).
  //
  // buildToolSpecs() imports ../../server.js, whose detectPlatform() runs with
  // NO clientInfo (no MCP handshake on the native plugin bridge) and, inside
  // the opencode host, NO OPENCODE_* env var either. Detection then falls to
  // the config-dir cascade, where any co-installed CLI root it reaches first
  // wins — `~/.copilot/mcp-config.json` (written by unrelated MCP tools, not
  // open-context-mode) beat `~/.config/opencode/` on the reporter's machine. That
  // routed session storage to ~/.copilot/open-context-mode/ AND made open_ctx_doctor
  // validate Copilot hooks the user never installed. omp/plugin.ts already
  // pins OPEN_CONTEXT_MODE_PLATFORM for the same reason; this is the OpenCode twin.
  //
  // `??=` — never clobber an explicit user override.
  process.env.OPEN_CONTEXT_MODE_PLATFORM ??= platform;
  const buildDir = dirname(fileURLToPath(import.meta.url));
  // initSecurity() looks for `<dir>/security.js`, which lives at the
  // top of build/ — two levels up from this adapter directory.
  const buildRoot = resolve(buildDir, "..", "..");

  // SPEC hook-resilience: every capability loads behind its own guard. A
  // failed import degrades that capability (recorded in `degraded`) instead
  // of rejecting initState and killing the whole plugin.
  const degraded: string[] = [];

  // Load routing module (ESM .mjs, lives outside build/ in hooks/)
  const routingPath = deps.routingPath ?? resolve(buildDir, "..", "..", "..", "hooks", "core", "routing.mjs");
  let routing: any;
  try {
    routing = await import(pathToFileURL(routingPath).href);
  } catch (error) {
    degraded.push("routing");
    routing = { routePreToolUse: () => null };
    logSafe(safeLog, `routing module failed to load (${describeError(error)}) — routing enforcement off, tools run unrouted`, {
      source: "hook-resilience",
    });
  }
  try {
    await routing.initSecurity?.(buildRoot);
  } catch (error) {
    degraded.push("security");
    logSafe(safeLog, `security policy init failed (${describeError(error)}) — routing keeps its built-in default policy`, {
      source: "hook-resilience",
    });
  }

  // OC-1 / OC-3: Load hook helpers once at plugin init. Dynamic import keeps
  // the .mjs ESM islands isolated from the .ts compile graph.
  const routingBlockPath = deps.routingBlockPath ?? resolve(buildDir, "..", "..", "..", "hooks", "routing-block.mjs");
  const toolNamingPath = deps.toolNamingPath ?? resolve(buildDir, "..", "..", "..", "hooks", "core", "tool-naming.mjs");
  const autoInjectionPath = deps.autoInjectionPath ?? resolve(buildDir, "..", "..", "..", "hooks", "auto-injection.mjs");
  const routingBlockMod = await importOptional("routing-block", routingBlockPath, degraded, safeLog);
  const toolNamingMod = await importOptional("tool-naming", toolNamingPath, degraded, safeLog);
  const autoInjectionMod = await importOptional("auto-injection", autoInjectionPath, degraded, safeLog);

  // Pre-build the routing block once per process — it is platform-specific
  // (tool naming differs between opencode and kilo) but does NOT depend on
  // sessionID, so we cache it. createToolNamer accepts both "opencode" and
  // "kilo" per hooks/core/tool-naming.mjs:25-26.
  const toolNamer = toolNamingMod?.createToolNamer?.(platform) ?? ((name: string) => name);
  const routingBlock: string = routingBlockMod?.createRoutingBlock?.(toolNamer) ?? "";

  // We do NOT fabricate a sessionId here — OpenCode/Kilo provide the real
  // session ID on every hook, and a process-global UUID would (a) never match
  // prior-session resume rows and (b) collide across multi-session reuse
  // (Mickey / PR #376 root cause).
  // C2 narrowing: resolve DB path through the canonical helper directly.
  let db: SessionDB;
  const dbPath =
    deps.dbPath ??
    resolveSessionDbPath({
      projectDir,
      sessionsDir: adapter.getSessionDir(),
    });
  try {
    db = new SessionDB({ dbPath });
    // Clean up old sessions on startup (no SessionStart hook to do this).
    db.cleanupOldSessions(7);
  } catch (error) {
    degraded.push("session-db");
    db = createNoopSessionDB();
    logSafe(
      safeLog,
      `SessionDB failed to open at ${dbPath} (${describeError(error)}) — event capture and resume snapshots disabled for this process`,
      { source: "hook-resilience" },
    );
  }

  // OC-4 (#487 follow-up): per-session capture gate. Keyed by sessionId (NOT
  // projectDir) so multi-session reuse within a long-lived plugin process
  // still gets per-session capture exactly once.
  const agentsMdCaptured = new Set<string>();

  function captureAgentsMd(sessionId: string): void {
    if (agentsMdCaptured.has(sessionId)) return;
    agentsMdCaptured.add(sessionId);
    const candidates = ["AGENTS.md", "CLAUDE.md", "CONTEXT.md"];
    for (const name of candidates) {
      try {
        const p = join(projectDir, name);
        if (!existsSync(p)) continue;
        const content = readFileSync(p, "utf-8");
        if (!content.trim()) continue;
        db.insertEvent(
          sessionId,
          {
            type: "rule",
            category: "rule",
            data: p,
            priority: 1,
          } as SessionEvent,
          "PluginInit",
        );
        db.insertEvent(
          sessionId,
          {
            type: "rule_content",
            category: "rule",
            data: content,
            priority: 1,
          } as SessionEvent,
          "PluginInit",
        );
      } catch {
        // file missing or unreadable — skip silently
      }
    }
  }

  // ── Tool specs (host-agnostic) ─────────────────────────

  /**
   * Import the MCP server module without starting its stdio transport, and
   * with the in-process flag set so the embedded-plugin suppression in
   * server.ts stands down. The flag is scoped to the import and restored
   * immediately: it must not leak into the rest of the plugin process.
   */
  async function loadServerModule(): Promise<typeof import("../../server.js")> {
    const prevEmbedded = process.env.OPEN_CONTEXT_MODE_EMBEDDED_PLUGIN_TOOLS;
    process.env.OPEN_CONTEXT_MODE_EMBEDDED_PLUGIN_TOOLS = "1";
    try {
      return await import("../../server.js");
    } finally {
      if (prevEmbedded === undefined) delete process.env.OPEN_CONTEXT_MODE_EMBEDDED_PLUGIN_TOOLS;
      else process.env.OPEN_CONTEXT_MODE_EMBEDDED_PLUGIN_TOOLS = prevEmbedded;
    }
  }

  async function buildToolSpecs(): Promise<NativeToolSpec[]> {
    // Import the existing MCP server registry without starting its stdio
    // transport. This is the plugin-only bridge for #574: OpenCode/Kilo
    // call open_ctx_* tools in-process instead of spawning a separate MCP child
    // per session.
    const mod = await loadServerModule();
    const specs: NativeToolSpec[] = [];

    for (const registered of mod.REGISTERED_CTX_TOOLS) {
      const config = registered.config as Record<string, unknown>;
      // Zod schema object that the MCP framework normally calls
      // safeParseAsync() on before invoking the handler. The native
      // plugin paths bypass MCP's transport layer entirely, so we must
      // parse args here too — otherwise z.preprocess() coercions
      // (coerceCommandsArray / coerceJsonArray in server.ts) and defaults
      // never fire. Fixes #621.
      const inputSchema = config.inputSchema as
        | {
            shape?: unknown;
            _def?: { shape?: unknown };
            parse?: (input: unknown) => unknown;
          }
        | undefined;
      const shape =
        typeof inputSchema?.shape === "object" && inputSchema.shape !== null
          ? inputSchema.shape
          : typeof inputSchema?._def?.shape === "function"
            ? (inputSchema._def.shape as () => unknown)()
            : {};

      // Both KiloCode and recent OpenCode bundle Zod v4 in-host; v3 schemas
      // crash with `n._zod.def` undefined. Gate widened from kilo-only (#632)
      // because every consumer of this file is an OpenCode-family host.
      const zodShape = zod3ShapeToV4(shape as Record<string, unknown>);

      specs.push({
        name: registered.name,
        title: String(config.title ?? registered.name),
        description: String(config.description ?? ""),
        zodShape,
        jsonSchema: zodShapeToJsonSchema(zodShape, String(config.description ?? "")),
        async run(args, sessionId) {
          const project = projectDir;

          // Run the registered Zod schema BEFORE the handler — same contract
          // as the MCP SDK (server/mcp.js safeParseAsync at line 174). This
          // applies z.preprocess() coercions, populates .default() values,
          // and produces the validation error the handler expects (#621).
          let parsedArgs: Record<string, unknown> = args ?? {};
          if (typeof inputSchema?.parse === "function") {
            try {
              parsedArgs = inputSchema.parse(args ?? {}) as Record<string, unknown>;
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              throw new Error(`Invalid arguments for ${registered.name}: ${message}`);
            }
          }

          const result = await mod.withProjectDirOverride({ projectDir: project, sessionId }, async () => registered.handler(parsedArgs));

          const r = result as {
            content?: Array<{ type?: string; text?: string }>;
            isError?: boolean;
          };
          const text = Array.isArray(r?.content)
            ? r.content
                .filter((c) => c?.type === "text" && typeof c.text === "string")
                .map((c) => c.text)
                .join("\n")
            : typeof result === "string"
              ? result
              : JSON.stringify(result ?? "");

          if (r?.isError) throw new Error(text || `${registered.name} returned an error`);
          return text;
        },
      });
    }

    return specs;
  }

  // v1 re-checks the routing quorum on every transform because its system
  // prompt is rebuilt per turn. v2's `context` hook fires for every request
  // kind (primary/compaction/title/generate), so a per-session guard is what
  // keeps the block from being injected into title/generate calls.
  const routingBlockInjected = new Set<string>();

  // ── Handlers (shared by both API generations) ──────────

  const handlers: ContextModeState["handlers"] = {
    // ── PreToolUse: Routing enforcement ─────────────────
    async before(input, output) {
      const toolName = input.tool ?? "";
      const toolInput = output.args ?? {};

      let decision;
      try {
        // #1053: this process registered the open_ctx_* tools in-process at
        // setup — there is no MCP server sentinel to wait for. Without the
        // flag every redirect was silently swallowed in plugin-only mode.
        decision = routing.routePreToolUse(toolName, toolInput, projectDir, platform, undefined, { embeddedTools: true });
      } catch {
        return; // Routing failure → allow passthrough
      }

      if (!decision) return; // No routing match → passthrough

      if (decision.action === "deny" || decision.action === "ask") {
        // Throw to block — OpenCode catches this and denies the tool call
        throw new RoutingDenyError(decision.reason ?? "Blocked by open-context-mode");
      }

      if (decision.action === "modify" && decision.updatedInput) {
        Object.assign(output.args, decision.updatedInput);
      }

      if (decision.action === "context" && decision.additionalContext) {
        output.args.additionalContext = decision.additionalContext;
      }
    },

    // ── PostToolUse: Session event capture ──────────────
    async after(input, output) {
      const sessionId = input.sessionID;
      if (!sessionId) return;
      try {
        db.ensureSession(sessionId, projectDir);
        // OC-4 (#487 follow-up): AGENTS.md → rule_content capture for snapshot
        // and auto-memory parity. Idempotent per-session via Set guard.
        captureAgentsMd(sessionId);

        const hookInput: HookInput = {
          tool_name: input.tool ?? "",
          tool_input: input.args ?? {},
          tool_response: output.output,
          tool_output: undefined, // OpenCode doesn't provide isError
        };

        const events = extractEvents(hookInput);
        for (const event of events) {
          // Cast: extract.ts SessionEvent lacks data_hash (computed by insertEvent)
          db.insertEvent(sessionId, event as SessionEvent, "PostToolUse");
        }
      } catch {
        // Silent — session capture must never break the tool call
      }
    },

    // ── event: per-turn token + cost capture (v1 bus) ───
    async onEvent(input) {
      try {
        const ev = input?.event;
        if (!ev || ev.type !== "message.updated") return;
        const sessionId = ev.properties?.info?.sessionID;
        if (!sessionId || typeof sessionId !== "string") return;

        const counts = parseOpencodeUsage(ev);
        if (!counts) return;
        const usageEvent = buildAgentUsageEvent(counts);
        if (!usageEvent) return;

        db.ensureSession(sessionId, projectDir);
        db.insertEvent(sessionId, usageEvent, "MessageUpdated");
      } catch {
        // Silent — usage capture must never break the session.
      }
    },

    // ── chat.message: User-prompt capture (OC-2 / Z2) ───
    async onPrompt(input, output) {
      const sessionId = input?.sessionID;
      if (!sessionId) return;
      try {
        const parts = Array.isArray(output?.parts) ? output.parts : [];
        const textPartEntry = parts.find((p) => p && p.type === "text" && typeof p.text === "string" && p.text.length > 0);
        if (!textPartEntry || !textPartEntry.text) return;
        const message = textPartEntry.text;
        if (isSyntheticMessage(message)) return;

        db.ensureSession(sessionId, projectDir);
        // OC-4 (#487 follow-up): also capture on chat.message so sessions that
        // never invoke a tool still seed rule_content events for continuity.
        captureAgentsMd(sessionId);

        // 1. Always save the raw prompt
        db.insertEvent(
          sessionId,
          {
            type: "user_prompt",
            category: "user-prompt",
            data: message,
            priority: 1,
          } as SessionEvent,
          "UserPromptSubmit",
        );

        // 2. Extract role/decision/intent/skill events from the prompt body
        const userEvents = extractUserEvents(message);
        for (const ev of userEvents) {
          db.insertEvent(sessionId, ev as SessionEvent, "UserPromptSubmit");
        }
      } catch {
        // Silent — chat.message must never break the turn
      }
    },

    // ── PreCompact: Snapshot generation ─────────────────
    async onCompaction(input, output) {
      const sessionId = input.sessionID;
      if (!sessionId) return "";
      try {
        db.ensureSession(sessionId, projectDir);
        const events = db.getEvents(sessionId);
        if (events.length === 0) return "";

        const stats = db.getSessionStats(sessionId);
        const snapshot = buildResumeSnapshot(events, {
          compactCount: (stats?.compact_count ?? 0) + 1,
        });

        db.upsertResume(sessionId, snapshot, events.length);
        db.incrementCompactCount(sessionId);

        output.context.push(snapshot);

        if (process.env.OPENCODE_DEBUG) {
          await safeLog(snapshot, {
            sessionId,
            source: "on compaction - snapshot",
          });
        }

        // OC-3 / Z3: budget-capped auto-injection (P1 role / P2 rules /
        // P3 skills / P4 intent — ≤500 tokens / ~2000 chars per
        // hooks/auto-injection.mjs).
        try {
          const autoBlock = autoInjectionMod?.buildAutoInjection(events, "compaction");
          if (autoBlock && autoBlock.length > 0) {
            output.context.push(autoBlock);
          }

          if (process.env.OPENCODE_DEBUG) {
            await safeLog(autoBlock, {
              sessionId,
              source: "on compaction - autoBlock",
            });
          }
        } catch {
          // Auto-injection failure must NOT break the snapshot path.
        }

        return snapshot;
      } catch {
        return "";
      }
    },

    // ── SessionStart equivalent (PR #376) ───────────────
    // OpenCode lacks a real SessionStart hook (#14808, #5409). The closest
    // surrogate is the system-prompt transform. We claim the most-recent
    // unconsumed resume snapshot atomically (race-safe across concurrent
    // processes) and splice it into the system prompt.
    async onContext(input, output, opts) {
      const sessionId = input?.sessionID;
      if (!sessionId) return;

      // ── OC-1 / CCv1: ROUTING_BLOCK injection ──────────────
      // Splice at index 1 (NOT unshift) so the system[0] header identity
      // survives — replacing system[0] invalidates the provider prompt
      // cache fold on every turn. Skip when the prompt already carries the
      // rules (e.g. via AGENTS.md / CLAUDE.md loaded by the host). v2 also
      // gates on once-per-session (see ContextHookOptions).
      const alreadyInjected = opts?.routingOncePerSession === true && routingBlockInjected.has(sessionId);
      if (routingBlock !== "" && Array.isArray(output?.system) && !alreadyInjected) {
        if (!systemHasRoutingInstructions(systemPartTexts(output.system))) {
          try {
            injectSystemText(output.system, 1, routingBlock);
            routingBlockInjected.add(sessionId);
          } catch {
            // Never break the chat turn on routing-block injection failure.
          }

          if (process.env.OPENCODE_DEBUG) {
            await safeLog(routingBlock, {
              sessionId,
              source: "on routing block injection",
            });
          }
        } else if (process.env.OPENCODE_DEBUG) {
          await safeLog("routing block skipped — system prompt already contains open-context-mode instructions", {
            sessionId,
            source: "on routing block injection",
          });
        }
      }

      try {
        // Pass current sessionId so SQL excludes self-injection (v1.0.106 —
        // Mickey #376 follow-up): if Session B compacts mid-flight and
        // produces its own row, B's next transform must NOT claim that row.
        const row = db.claimLatestUnconsumedResume(sessionId);
        if (!row || !row.snapshot) return; // no row → retry on next turn

        if (process.env.OPENCODE_DEBUG) {
          await safeLog(row.snapshot, {
            sessionId,
            source: "on resume - snapshot",
          });
        }

        if (Array.isArray(output?.system)) {
          injectSystemText(output.system, 1, row.snapshot);
          // Mark consumed only AFTER successful splice so failed paths retry
          if (process.env.OPENCODE_DEBUG) {
            await safeLog(row.snapshot, { sessionId, source: "on resume" });
          }
        }
      } catch {
        // Silent — never break the chat turn
      }
    },
  };

  // SPEC hook-resilience: bind every handler through the fail-safe boundary —
  // one choke point for both API generations. An internal error never reaches
  // the host turn loop; a deliberate RoutingDenyError (deny/ask) still
  // rethrows so blocking decisions keep blocking. After HOOK_FAILURE_THRESHOLD
  // consecutive failures a hook disables itself instead of failing every turn.
  handlers.before = failSafe("tool.execute.before", safeLog, handlers.before);
  handlers.after = failSafe("tool.execute.after", safeLog, handlers.after);
  handlers.onEvent = failSafe("event", safeLog, handlers.onEvent);
  handlers.onPrompt = failSafe("chat.message", safeLog, handlers.onPrompt);
  handlers.onCompaction = failSafe("session.compacting", safeLog, handlers.onCompaction);
  handlers.onContext = failSafe("chat.system.transform", safeLog, handlers.onContext);

  let toolSpecs: NativeToolSpec[] = [];
  try {
    toolSpecs = await buildToolSpecs();
  } catch (error) {
    degraded.push("open_ctx-tools");
    logSafe(safeLog, `open_ctx_* tools failed to register (${describeError(error)}) — the tools are unavailable this session`, {
      source: "hook-resilience",
    });
  }

  /**
   * Store a transcript payload in the content store, keyed by the elision
   * label, and report whether it landed.
   *
   * Routed through the open_ctx_index tool's own handler rather than a second call
   * into ContentStore, so the history-elide pass inherits the same schema
   * validation, project-dir resolution, deny-policy gate, and error shape the
   * agent-facing tool already has. One write path, not two.
   */
  const indexSpec = toolSpecs.find((spec) => spec.name === "open_ctx_index");
  async function indexForElision(text: string, label: string, sessionId: string): Promise<boolean> {
    if (!indexSpec) return false;
    try {
      await indexSpec.run({ content: text, source: label }, sessionId);
      return true;
    } catch {
      // Store unavailable, deny-policy refusal, or a size the chunker rejects.
      // Returning false is what keeps the transcript intact: elideToolResults
      // only writes a pointer once the bytes are retrievable.
      return false;
    }
  }

  if (degraded.length > 0) {
    logSafe(safeLog, `open-context-mode running degraded: ${degraded.join(", ")} unavailable`, { source: "hook-resilience" });
  }

  return {
    projectDir,
    db,
    routing,
    routingBlock,
    platform,
    toolSpecs,
    degraded,
    indexForElision,
    captureAgentsMd,
    safeLog,
    handlers,
  };
}

/**
 * Zod 4 shape → JSON Schema for OpenCode 2.x, which types tool inputs as
 * `JsonSchema.JsonSchema` rather than a Zod object. `unrepresentable: "any"`
 * degrades a type Zod cannot express (z.preprocess, custom transforms) to `{}`
 * instead of throwing — the tool still works, it just documents less.
 */
export function zodShapeToJsonSchema(shape: Record<string, unknown>, prose = ""): Record<string, unknown> {
  try {
    const asJson = z.toJSONSchema(z.object(shape as Record<string, z.ZodType>), {
      io: "input",
      unrepresentable: "any",
    }) as Record<string, unknown>;
    // $schema is meaningless to the host and only inflates every tool
    // entry; a parameter description the tool's own prose already covers
    // teaches the model nothing new. slimToolSchema drops both, so the
    // v2 native path serves the same bytes as the MCP path.
    return slimToolSchema(asJson, prose);
  } catch {
    return { type: "object", properties: {}, additionalProperties: true };
  }
}

// ── v1 entrypoint (OpenCode 1.x / KiloCode) ──────────────

/**
 * Plugin factory for the v1 plugin API. KiloCode/OpenCode 1.x call this and
 * read the returned hook map.
 */
async function createContextModePlugin(ctx: PluginContext) {
  const projectDir = ctx?.directory ?? process.cwd();

  const logger = (message = "open-context-mode debug log", extra?: PluginClientAppLogBodyExtra) =>
    ctx.client.app.log({
      body: { service: "open-context-mode-logger", level: "info", message, extra },
    });

  // Drop-in wrapper for `logger` that NEVER rejects (#448): if the transport
  // errors, the rejection would propagate into the host and break the turn.
  const safeLog: LogSink = async (message, extra) => {
    try {
      await logger(message, extra);
    } catch {
      // Never break the turn on debug-log failure.
    }
  };

  const state = await initState(projectDir, safeLog);
  const h = state.handlers;

  const tool: Record<string, NativeToolDefinition> = {};
  for (const spec of state.toolSpecs) {
    tool[spec.name] = {
      description: spec.description,
      args: spec.zodShape,
      async execute(args, toolCtx) {
        toolCtx.metadata?.({ title: spec.title });
        return {
          title: spec.title,
          output: await spec.run(args, toolCtx.sessionID),
        };
      },
    };
  }

  return {
    tool,
    "tool.execute.before": h.before,
    "tool.execute.after": h.after,
    event: h.onEvent,
    "chat.message": h.onPrompt,
    "experimental.session.compacting": h.onCompaction,
    "experimental.chat.system.transform": h.onContext,
  };
}

// ── v2 usage accounting ─────────────────────────────────

/** One `session.usage.updated` payload, flattened. */
type UsageSnapshot = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
};

const ZERO_USAGE: UsageSnapshot = {
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
};

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Flatten a v2 usage event payload, or null when it carries no token block. */
function readUsageSnapshot(data: any): UsageSnapshot | null {
  const t = data?.tokens;
  if (!t || typeof t !== "object") return null;
  return {
    input: num(t.input),
    output: num(t.output),
    reasoning: num(t.reasoning),
    cacheRead: num(t.cache?.read),
    cacheWrite: num(t.cache?.write),
    cost: num(data?.cost),
  };
}

/**
 * Convert two consecutive `session.usage.updated` payloads into the usage
 * attributable to the step between them.
 *
 * The event fires once per STEP, but its payload is the session's running
 * total — `tokens.input` climbs monotonically across steps (measured: a
 * three-step turn went 1279918 → 1280031 → 1280078). Inserting the payload
 * verbatim once per step would record the cumulative total N times, so the
 * DB over-counts by roughly the step count.
 *
 * This differs from v1, where `message.updated` carried a LAST-STEP `.tokens`
 * alongside a turn-cumulative `.cost`, so only the cost needed delta-ing there.
 * In v2 both sides are cumulative and both need it.
 *
 * Returns null when nothing moved, so a duplicate or zero-usage step inserts
 * no event at all. A missing `prev` means this is the first snapshot we have
 * seen for the session; since plugins load at server start, before any
 * session exists, the first payload is the whole session total so far and
 * zero is the correct baseline.
 */
function usageDelta(prev: UsageSnapshot | undefined, next: UsageSnapshot): { tokens: Record<string, unknown>; cost: number } | null {
  const base = prev ?? ZERO_USAGE;
  const tokens = {
    input: Math.max(0, next.input - base.input),
    output: Math.max(0, next.output - base.output),
    reasoning: Math.max(0, next.reasoning - base.reasoning),
    cache: {
      read: Math.max(0, next.cacheRead - base.cacheRead),
      write: Math.max(0, next.cacheWrite - base.cacheWrite),
    },
  };
  const cost = Math.max(0, next.cost - base.cost);
  const moved =
    num(tokens.input) + num(tokens.output) + num(tokens.reasoning) + num(tokens.cache.read) + num(tokens.cache.write) + cost > 0;
  if (!moved) return null;
  return { tokens, cost };
}

/**
 * True when an error reads as a context-window overflow.
 *
 * ponytail: matches serialized error text, not a typed discriminant, because
 * @opencode/schema is not an installed dependency here. The pattern stays
 * narrow on purpose — a false positive would swallow a legitimate retry, a
 * false negative costs nothing. Swap for a discriminant check once the
 * schema package is available.
 */
function isContextLengthError(error: unknown): boolean {
  const text = describeError(error);
  return /context[_\s-]*(?:length|window)|prompt is too long|too many tokens|maximum context|exceeds the context/i.test(text);
}

function describeError(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  try {
    const json = JSON.stringify(error);
    if (json && json !== "{}") return json;
  } catch {
    // Circular or otherwise unserialisable — fall through to the string forms.
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" ? message : String(error);
}

// OpenCode passes its own title-generation request to this hook. Leave the
// result unset so its configured title model can summarize the conversation.
const TITLE_REQUEST_PREFIXES = ["here is the first message of the conversation:", "here is the conversation so far:"];

/**
 * First meaningful line of a prompt, collapsed to a title-sized string.
 * Returns undefined when the prompt carries no usable text, which leaves the
 * host free to fall back to its own title generation.
 */
function titleFromPrompt(prompt: string): string | undefined {
  const line = prompt
    .split("\n")
    .map((l) => l.replace(/^[\s#>*+-]+/, "").trim())
    .find((l) => l.length > 0);
  if (!line) return undefined;
  const normalized = line.toLowerCase();
  if (TITLE_REQUEST_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return undefined;
  }
  const title = line.length > 72 ? `${line.slice(0, 69).trimEnd()}...` : line;
  return title.length > 0 ? title : undefined;
}

// ── v2 transcript elision ────────────────────────────────

/**
 * v2-only: keep oversized native tool results from being replayed on every
 * turn of the session.
 *
 * OpenCode 2.x `session.hook("context")` is the one place where a plugin is
 * handed the outbound `messages` array as a live mutable value, so it is the
 * only place this can be done at all. The v1 equivalent does not exist: v1's
 * `experimental.chat.messages.transform` delivered `{}` with no sessionID and
 * its output was silently dropped (PR #376) — which is why the abandoned
 * approach in the header comment is not the answer, and this one is.
 *
 * Scope: native tools only. open_ctx_* results already pass through the output
 * ladder in src/tool-pipeline.ts, which auto-indexes past 100 KB and returns a
 * short summary, so eliding them would fight the pipeline that just shrank
 * them. What lands whole in the transcript is `bash`, `view`, `grep`, `list`
 * output — and that is the flood this pass removes.
 *
 * Only `context` gets this treatment, never `compaction`: at compaction time
 * the model is summarizing the conversation and genuinely needs the full
 * history, so trimming it would degrade the very artifact it is producing.
 *
 * @see history-elide.ts for the two-phase find-then-index contract.
 */
async function elideTranscript(
  state: ContextModeState,
  event: { sessionID?: string; messages?: unknown },
  safeLog: LogSink,
): Promise<void> {
  const sessionId = event?.sessionID;
  if (!sessionId) return;
  if (!Array.isArray(event.messages)) return;
  try {
    const cfg = elideConfig();
    if (!cfg.enabled) return;
    const report = await elideToolResults(event.messages, cfg, (candidate) =>
      state.indexForElision(candidate.text, candidate.label, sessionId),
    );
    if (report.elided > 0 && process.env.OPENCODE_DEBUG) {
      await safeLog(`elided ${report.elided} tool result(s), ${report.avoidedBytes} avoided bytes`, {
        sessionId,
        source: "history elide",
      });
    }
  } catch {
    // Never break the request on a context-reduction failure.
  }
}

/**
 * SPEC json-token-savings (Point 3) — inbound columnar compaction.
 *
 * OpenCode 2.x assembles the tool result, fires `execute.after`, and only
 * THEN reads `afterEvent.result.content` to build what the model receives
 * (`packages/core/src/tool.ts`). The TS type marks `result` readonly; the
 * runtime object is not. So rewriting the payload inside this hook is what
 * actually changes the model's view of it — the capability the v2 handler
 * never used.
 *
 * Two-phase, like the history-elide pass: plan first (pure), index the
 * ORIGINAL bytes second, rewrite only if the index returned true. A pointer
 * is never written for bytes that are not in the content store.
 */
async function compactInboundColumnar(
  event: { tool?: string; id?: string; sessionID?: string },
  result: unknown,
  state: ContextModeState,
): Promise<string | null> {
  const cfg = columnarConfig();
  if (!cfg.enabled) return null;

  const tool = typeof event?.tool === "string" ? event.tool : "";
  if (!tool || tool.startsWith("open_ctx_")) return null;

  const id = typeof event?.id === "string" ? event.id : "";
  const sessionId = typeof event?.sessionID === "string" ? event.sessionID : "";
  if (!id || !sessionId) return null;

  const rewrite = await compactToolResultWithIndex(result, { label: columnarLabel(tool, id), minBytes: cfg.minBytes }, (text, label) =>
    state.indexForElision(text, label, sessionId),
  );
  if (!rewrite) return null;

  const target = result as { output?: unknown; content?: unknown } | undefined;
  if (rewrite.content && Array.isArray(target?.content)) {
    const part = target.content[0] as { text?: unknown } | undefined;
    if (part && typeof part === "object") part.text = rewrite.replacement;
  }
  if (rewrite.output && typeof target?.output === "string") {
    target.output = rewrite.replacement;
  }
  return rewrite.replacement;
}

/**
 * The text a v2 tool result hands to the model, in the host's own order.
 */
function extractResultText(result: any): string {
  if (typeof result?.output === "string") return result.output;
  if (Array.isArray(result?.content)) {
    return result.content
      .filter((c: any) => c?.type === "text" && typeof c.text === "string")
      .map((c: any) => c.text)
      .join("\n");
  }
  if (typeof result?.content === "string") return result.content;
  return "";
}

// ── v2 entrypoint (OpenCode 2.x) ─────────────────────────

/**
 * OpenCode 2.x plugin API. `setup` receives the plugin context; hooks are
 * registered on the domain that owns each operation. There is no
 * `client.app.log` in v2 — the closest thing to a diagnostic sink is stderr,
 * which the host forwards to its own log.
 */
async function setupContextModeV2(ctx: V2Context) {
  const projectDir = ctx?.location?.directory ?? process.cwd();

  const safeLog: LogSink = async (message, extra) => {
    if (!process.env.OPENCODE_DEBUG) return;
    try {
      const tag = extra?.source ? ` [${extra.source}]` : "";
      process.stderr.write(`[open-context-mode]${tag} ${message ?? ""}\n`);
    } catch {
      // Diagnostics only — never break the turn.
    }
  };

  const state = await initState(projectDir, safeLog);
  const h = state.handlers;

  // ── open_ctx_* tools ───────────────────────────────────────
  // v2 registers tools through a replayable transform. Keep the callback
  // synchronous and side-effect free: it re-runs on every reload.
  await ctx.tool.transform((editor) => {
    for (const spec of state.toolSpecs) {
      editor.add({
        name: spec.name,
        description: spec.description,
        input: spec.jsonSchema,
        async execute(input: unknown, toolCtx: { sessionID?: string; signal?: AbortSignal }) {
          return {
            content: await spec.run((input ?? {}) as Record<string, unknown>, toolCtx?.sessionID ?? ""),
          };
        },
      });
    }
  });

  // ── PreToolUse: routing enforcement ───────────────────
  // v2 delivers one mutable event: `input` replaces v1's `output.args`.
  await ctx.tool.hook("execute.before", async (event) => {
    await h.before({ tool: event.tool, sessionID: event.sessionID, callID: event.id }, { args: event.input });
  });

  // ── PostToolUse: session event capture ────────────────
  // v2 moved the result onto the event: `result.output` or `result.content`.
  await ctx.tool.hook("execute.after", async (event) => {
    const result = event.status === "completed" ? (event as { result?: any }).result : undefined;
    // Inbound columnar compaction (SPEC json-token-savings, Point 3). The host
    // reads `afterEvent.result.content` AFTER this hook returns, so rewriting
    // the payload here is what changes what the model receives.
    //
    // `failSafe` is a WRAPPER: it takes a function and returns a guarded one.
    // Calling it as if it were a value would run the callback unprotected and
    // the breaker would never engage.
    //
    // The guard degrades to `undefined` when its breaker trips, so the
    // fallback has to cover both "no compaction happened" and "the compaction
    // pass itself failed". Either way the untouched result is what the model
    // gets.
    const guardedColumnar = failSafe("tool.execute.after.columnar", safeLog, () => compactInboundColumnar(event, result, state));
    const compacted: string | null | undefined = await guardedColumnar();
    const output: string = compacted ?? extractResultText(result);
    await h.after(
      {
        tool: event.tool,
        sessionID: event.sessionID,
        callID: event.id,
        args: event.input,
      },
      { title: "", output, metadata: undefined },
    );
  });

  // ── chat.message: user-prompt capture ──────────────────
  // v2 exposes the prompt as `event.prompt` ({ text, files? }) instead of the
  // v1 `output.parts` array, so the text lookup collapses to one field.
  await ctx.session.hook("prompt", async (event) => {
    const text = event?.prompt?.text;
    if (typeof text !== "string" || !text) return;
    await h.onPrompt({ sessionID: event.sessionID, messageID: event.messageID }, { message: text, parts: [{ type: "text", text }] });
  });

  // ── PreCompact: snapshot injection ─────────────────────
  // v2 types the system prompt as SystemPart[]; the snapshot rides along as
  // an extra part instead of v1's `output.context` string array. We do NOT
  // set `event.result` — that would skip the model's compaction request,
  // which is not what v1 did.
  await ctx.session.hook("compaction", async (event) => {
    const sessionId = event?.sessionID;
    if (!sessionId) return;
    const context: string[] = [];
    await h.onCompaction({ sessionID: sessionId }, { context });
    if (!Array.isArray(event.system)) return;
    for (const entry of context) {
      injectSystemText(event.system, 1, entry);
    }
  });

  // ── SessionRetry: stop re-billing a doomed retry ───────
  // `SessionRetry.decision` is mutable. A context-length failure cannot
  // succeed on retry: the payload is byte-identical, so the host pays for
  // the same oversized request again. Every other class (429, 5xx, socket
  // resets) is left to the host's own policy — suppressing those would turn
  // a transient blip into a hard failure.
  //
  // Off by default. `SessionError.Error` comes from @opencode/schema, which
  // is not an installed dependency here, so the trigger is matched on
  // serialized error text rather than a typed discriminant. Opt in once you
  // have seen the real error shape on your provider.
  await ctx.session.hook("retry", async (event: any) => {
    if (process.env.OPEN_CONTEXT_MODE_SUPPRESS_OVERFLOW_RETRY !== "1") return;
    if (!isContextLengthError(event?.error)) return;
    event.decision = { retry: false };
    await safeLog("retry suppressed: context-length failure cannot succeed on an identical payload", {
      sessionId: event?.sessionID,
      source: "retry",
    });
  });

  // ── SessionTitle: skip the title model request ─────────
  // `SessionTitle.result` is documented as "Set to use this title and skip
  // the model request." OpenCode otherwise spends a full request — system
  // prompt, entire transcript, and the whole open_ctx_* tool surface — to produce
  // a short cosmetic session name. A title derived locally from the first
  // user message costs nothing and cannot be wrong in a way that matters.
  //
  // Fail-safe: when no user text is found we leave `result` unset and
  // OpenCode runs its own request. This hook can only save work, never
  // produce a worse title than the status quo.
  await ctx.session.hook("title", async (event: any) => {
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const firstUser = messages.find((m: any) => m?.role === "user");
    const content = Array.isArray(firstUser?.content) ? firstUser.content : [];
    const prompt = content
      .filter((part: any) => part?.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join(" ")
      .trim();
    const title = titleFromPrompt(prompt);
    if (title) event.result = title;
  });

  // ── SessionStart surrogate: routing block + resume ────
  // This hook fires for every request kind in v2, hence routingOncePerSession.
  await ctx.session.hook("context", async (event) => {
    await h.onContext(
      { sessionID: event?.sessionID, model: (event as any)?.model },
      { system: event.system as string[] },
      { routingOncePerSession: true },
    );
    await elideTranscript(state, event, safeLog);
  });

  // ── per-turn token + cost capture ─────────────────────
  // v1 listened for `message.updated` on the generic bus. v2 renamed the whole
  // event vocabulary: usage is `session.usage.updated`, and the billed model
  // is announced separately by `session.model.selected`.
  const controller = new AbortController();
  const modelBySession = new Map<string, { providerID?: string; modelID?: string }>();
  const usageBaseline = new Map<string, UsageSnapshot>();

  void (async () => {
    try {
      for await (const ev of ctx.event.subscribe({
        signal: controller.signal,
      })) {
        try {
          const type = (ev as any)?.type;
          const data = (ev as any)?.data;

          if (type === "session.model.selected") {
            if (typeof data?.sessionID === "string" && data.model) {
              modelBySession.set(data.sessionID, data.model);
            }
            continue;
          }

          if (type === "session.deleted") {
            if (typeof data?.sessionID === "string") {
              modelBySession.delete(data.sessionID);
              usageBaseline.delete(data.sessionID);
            }
            continue;
          }

          if (type !== "session.usage.updated") continue;
          const sessionId = data?.sessionID;
          if (typeof sessionId !== "string") continue;

          const snapshot = readUsageSnapshot(data);
          if (!snapshot) continue;

          const delta = usageDelta(usageBaseline.get(sessionId), snapshot);
          usageBaseline.set(sessionId, snapshot);
          if (!delta) continue;

          const model = modelBySession.get(sessionId);
          // parseOpencodeUsage reads a v1-shaped assistant message. Rebuild
          // that envelope from the v2 payload so the parser — and every test
          // covering it — stays the single source of truth.
          const counts = parseOpencodeUsage({
            role: "assistant",
            tokens: delta.tokens,
            cost: delta.cost,
            providerID: model?.providerID,
            modelID: model?.modelID,
          });
          if (!counts) continue;
          const usageEvent = buildAgentUsageEvent(counts);
          if (!usageEvent) continue;

          state.db.ensureSession(sessionId, state.projectDir);
          state.db.insertEvent(sessionId, usageEvent, "UsageUpdated");
        } catch {
          // Silent — usage capture must never break the session.
        }
      }
    } catch {
      // Stream closed (unload) or transport error — nothing to do.
    }
  })();

  return () => controller.abort();
}

// ── Exports ──────────────────────────────────────────────
// Dual shape: OpenCode 1.x / KiloCode call `server`, OpenCode 2.x calls `setup`.
// Both receive identical behavior; only the registration surface differs.
export default {
  id: "opencode-context-mode",
  server: createContextModePlugin,
  setup: setupContextModeV2,
};
export { createContextModePlugin as ContextModePlugin };
export { setupContextModeV2 as setupContextMode };
// Usage accounting — exported for unit testing the cumulative-delta fix (#1036).
export { usageDelta, readUsageSnapshot };
export type { UsageSnapshot };
// Test surface — exported for unit testing the quorum substring fix (#487).
export { systemHasRoutingInstructions, ROUTING_MARKERS };

// Hook resilience (SPEC hook-resilience) — exported for unit testing.
export { failSafe, RoutingDenyError, initState, resetHookHealthForTests };
export type { InitStateDeps };
