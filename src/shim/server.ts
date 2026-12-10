import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { log } from "../log.js";
import type { AgentEnv } from "../env.js";
import type { GatewayProcess } from "../openclaw/gateway-process.js";
import type { MemoryCheckpoint } from "../provision/agent-memory.js";
import { HttpError, verifyBearer } from "./auth.js";
import { classifyRoute, enforceBearerPolicy } from "./bearer-policy.js";
import { CancelRegistry } from "./cancel-registry.js";
import { OAuthSessionManager } from "./oauth-session.js";
import {
  handleFilesList,
  handleFilesPlaceholder,
  handleFilesRead,
  requireGatewayToken,
} from "./routes-files.js";
import { handleHealth, handleReady } from "./routes-health.js";
import { handleInterrupt } from "./routes-interrupt.js";
import { handleSendMessage } from "./routes-messages.js";
import {
  handleTaskCancel,
  handleTaskList,
  handleTaskStart,
  type TasksDeps,
} from "./routes-tasks.js";
import { TaskRunner } from "./task-runner.js";
import { TurnRules } from "./turn-rules.js";
import { DelegatedCredentialStore } from "./delegated-credentials.js";
import {
  handleDelegatedCredentialsLookup,
  handleLlmUsageIngest,
  handleSessionBind,
  handleToolCallIngest,
  requirePluginToken,
} from "./routes-internal.js";
import { UsageAccumulator } from "./usage-telemetry.js";
import { ToolCallHub } from "./tool-telemetry.js";
import { routeSkills, type SkillsRouteDeps } from "./routes-skills.js";
import type { RefreshGate } from "../skills/refresh.js";
import type { SkillSync } from "../skills/sync.js";
import {
  handleOAuthComplete,
  handleOAuthStart,
  handleOAuthStatus,
  type OAuthDeps,
} from "./routes-oauth.js";
import { MessagingDB } from "./supabase-db.js";
import {
  TurnLocks,
  turnPublisher,
  type TurnPublisher,
} from "./turn-live.js";
import { sendJson } from "./util.js";
import { voiceConversations } from "../voice/call-mirror.js";
import { phoneNotify } from "../voice/notify.js";
import { createPolicyRuntime, logPolicyRuntime, routePolicy, sessionIdsFor, type PolicyRuntime } from "./routes-policy.js";
import { handlePlatformMcpForward, isPlatformMcpForwardPath } from "./platform-mcp-forward.js";

interface ServerHandle {
  close: () => Promise<void>;
}

export async function startShim(
  env: AgentEnv,
  gateway: GatewayProcess,
  memory: MemoryCheckpoint,
  // Per-turn prompt-cache/model-call rollup, written by the loopback usage
  // ingest route (fed by the knox-usage-telemetry openclaw plugin) and — when
  // cost tracking is on — by the OpenRouter cost proxy. Read by the message +
  // task paths when they finalize an assistant row. Passed in from boot so the
  // proxy (started before the shim) shares the same instance; a fresh one is
  // created when omitted, which keeps standalone callers and tests simple.
  usageAccumulator?: UsageAccumulator,
  // The SkillSync instance boot reconciled with (null/omitted when the platform
  // MCP isn't configured). Shared so a POST /skills/sync nudge joins the same
  // single-flight reconciler the background poll uses.
  skillSync?: SkillSync | null,
  // The process-wide skills refresh gate (see ../skills/refresh.ts): the
  // deprecated /skills/install + DELETE routes bump revs through it too, so a
  // call that lands while the gateway is still starting isn't lost.
  refreshGate?: RefreshGate,
): Promise<ServerHandle> {
  const db = new MessagingDB(env);
  const cancels = new CancelRegistry();
  // Chat turns outlive the request that starts them (turn-live.ts): one at a
  // time per conversation, saved as they stream, deltas broadcast to whoever is
  // following the conversation.
  const turns: TurnDeps = {
    turns: new TurnLocks(),
    publisher: turnPublisher(env),
  };
  // A turn lives in this process only, so any row a previous process left
  // `streaming` (or queued as `pending`) will never finish. Close those out
  // before accepting requests, so no turn of ours can match.
  const orphaned = await db.failOrphanedTurns(env.AGENT_UID);
  if (orphaned > 0) {
    log.warn("closed turns orphaned by a previous process", { rows: orphaned });
  }
  // Per-turn delegated-credential store, shared between the message route
  // (writer) and the loopback lookup route (reader for the gateway plugin).
  const delegatedCreds = new DelegatedCredentialStore();
  const usage = usageAccumulator ?? new UsageAccumulator();
  // Per-turn tool-call tracking, fed by the knox-tool-telemetry openclaw plugin
  // over the /internal/tool-call loopback route. Shared between the message +
  // task paths (which register each turn's context) and the loopback route
  // (which records the calls). Records to `agent_tool_calls`; the console renders
  // them live in the session over realtime. Gated by AGENT_TOOL_CALL_TRACKING.
  const toolCalls = new ToolCallHub({
    db,
    orgId: env.AGENT_ORG,
    agentUid: env.AGENT_UID,
    enabled: env.AGENT_TOOL_CALL_TRACKING,
  });
  // The team's rules, loaded into every model turn (turn-rules.ts): chat turns
  // and wake-ups, task and routine runs, and phone consults (through the
  // session-policy plugin). One instance, so they share the last good rule set.
  const turnRules = new TurnRules({ agentUid: env.AGENT_UID, source: db });
  // Long-running task executor. Detached from every HTTP request: the task
  // routes hand work to it and return 202, and it reports back to the platform
  // on its own schedule (see task-runner.ts).
  // Per-session tool rules, the approval gate on direct connector tools and
  // the phone step-up (SEC-019/021/023), asked by the knox-session-policy
  // plugin over the /internal/tool-policy loopback route.
  const policyRuntime = createPolicyRuntime(env, db, turnRules);
  logPolicyRuntime(env);
  const taskRunner = new TaskRunner({
    env,
    db,
    memory,
    delegatedCreds,
    usage,
    toolCalls,
    sessionPolicy: policyRuntime.policy,
    rules: turnRules,
  });
  const oauth: OAuthDeps = {
    env,
    db,
    sessions: new OAuthSessionManager(env),
    gateway,
    ...(refreshGate ? { refreshGate } : {}),
  };
  const skills: SkillsRouteDeps = {
    env,
    sync: skillSync ?? null,
    ...(refreshGate ? { refresh: (changes) => refreshGate.push(changes) } : {}),
  };

  const server = createServer((req, res) => {
    void route(
      req,
      res,
      env,
      db,
      cancels,
      oauth,
      memory,
      delegatedCreds,
      taskRunner,
      usage,
      toolCalls,
      skills,
      turns,
      policyRuntime,
    ).catch((err) => {
      if (err instanceof HttpError) {
        // Don't try to send JSON after an SSE stream has started.
        if (!res.headersSent) {
          sendJson(res, err.status, { ok: false, error: err.message });
        } else {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      } else {
        log.error("unhandled shim error", { err: String(err) });
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: "internal error" });
        } else {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(env.AGENT_HTTP_PORT, "0.0.0.0", () => {
      log.info("shim listening", { port: env.AGENT_HTTP_PORT });
      resolve({
        close: async () => {
          // Stop live chat turns and give them a moment to write their final
          // state (partial reply, `interrupted`). Anything that misses the
          // window is closed out by the next boot's failOrphanedTurns.
          cancels.abortAll();
          const drained = await turns.turns.drain(5_000);
          if (!drained) log.warn("chat turns still running at shutdown");
          await taskRunner.shutdown();
          await new Promise<void>((r) => {
            server.close(() => r());
          });
        },
      });
    });
  });
}

interface TurnDeps {
  turns: TurnLocks;
  publisher: TurnPublisher;
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  env: AgentEnv,
  db: MessagingDB,
  cancels: CancelRegistry,
  oauth: OAuthDeps,
  memory: MemoryCheckpoint,
  delegatedCreds: DelegatedCredentialStore,
  taskRunner: TaskRunner,
  usage: UsageAccumulator,
  toolCalls: ToolCallHub,
  skills: SkillsRouteDeps,
  turns: TurnDeps,
  policy: PolicyRuntime,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = (req.method ?? "GET").toUpperCase();

  // Public endpoints (no auth).
  if (path === "/healthz" || path === "/health") return handleHealth(res);
  if (path === "/readyz") return handleReady(res, env);

  // Operator filesystem inspection (the console's Files tab). Authed with
  // the gateway token rather than a user JWT — the console *server* is the
  // only caller and the token never reaches a browser. Handled BEFORE the
  // JWT gate below so the conversation/oauth routes stay JWT-only.
  if (path === "/files/list" || path === "/files/read") {
    if (method !== "GET") throw new HttpError(405, "method not allowed");
    requireGatewayToken(req.headers.authorization, env);
    return path === "/files/list"
      ? handleFilesList(url, res, env)
      : handleFilesRead(url, res, env);
  }

  // Loopback credential lookup for the gateway's before_tool_call plugin.
  // Authed with the plugin loopback token (only the gateway process holds it)
  // and bound to an exact session key; returns the delegated creds staged for
  // that session's current turn so the plugin can inject them into its exec
  // call. The only caller is the in-container gateway plugin over loopback.
  if (path === "/internal/delegated-credentials") {
    if (method !== "GET") throw new HttpError(405, "method not allowed");
    return handleDelegatedCredentialsLookup(url, req, res, env, delegatedCreds);
  }

  // Per-model-call token usage from the knox-usage-telemetry openclaw plugin.
  // Same plugin loopback token as the credential lookup above.
  if (path === "/internal/llm-usage") {
    if (method !== "POST") throw new HttpError(405, "method not allowed");
    return handleLlmUsageIngest(req, res, env, usage);
  }

  // openclaw session id ↔ session key, from the knox-usage-telemetry plugin, so
  // the cost proxy can apply a task's own reasoning effort. Same plugin token.
  if (path === "/internal/session-bind") {
    if (method !== "POST") throw new HttpError(405, "method not allowed");
    return handleSessionBind(req, res);
  }

  // Per-tool-call telemetry from the knox-tool-telemetry openclaw plugin. Same
  // plugin loopback token as the usage ingest above. Records
  // each tool call the agent makes to `agent_tool_calls` for in-session
  // surfacing, audit, and per-tool-call billing.
  if (path === "/internal/tool-call") {
    if (method !== "POST") throw new HttpError(405, "method not allowed");
    return handleToolCallIngest(req, res, env, toolCalls);
  }

  // Session tool policy, phone step-up and the session context for prompt
  // building (knox-session-policy plugin). Same plugin loopback token as the
  // routes above. See routes-policy.ts.
  if (await routePolicy(path, method, url, req, res, env, policy)) return;

  // openclaw's console MCP traffic, forwarded with the console's per-session
  // headers (platform-mcp-forward.ts), and the git credential helper's
  // GitHub connector request. Authed with the derived console MCP forward
  // token from openclaw.json; session headers only from plugin-issued tickets.
  if (isPlatformMcpForwardPath(path)) {
    return handlePlatformMcpForward(
      req,
      res,
      {
        env,
        tickets: policy.tickets,
        resolveSession: (sessionKey) => sessionIdsFor(policy, sessionKey),
      },
      path,
    );
  }

  // Which console conversation a live phone call's voice session belongs to,
  // for the knox-report-outcome plugin: a platform tool called mid-call
  // (start_task, report_outcome, ...) gets that conversation stamped on, so a
  // background task's card and result land in the call's thread. Same plugin
  // loopback token as the routes above. See ../voice/call-mirror.ts.
  if (path === "/internal/voice-conversation") {
    if (method !== "GET") throw new HttpError(405, "method not allowed");
    requirePluginToken(req.headers.authorization);
    return sendJson(res, 200, voiceConversations.lookup(url.searchParams.get("session_key")));
  }

  // Live skill management (console operator surface). Gateway-token authed like
  // /files/*, handled before the JWT gate. POST /skills/sync is the console's
  // nudge into SkillSync; the install/remove pair is the deprecated ClawHub path
  // for older consoles. Nothing here restarts the gateway — changes reach every
  // session on its next turn via a hot-reloaded skills.* config bump.
  if (path === "/skills" || path.startsWith("/skills/")) {
    return routeSkills(path, method, req, res, skills);
  }

  // Everything below requires a valid bearer JWT, and the route-level rules
  // for what that token may reach (bearer-policy.ts).
  const principal = await verifyBearer(req.headers.authorization, env);
  await enforceBearerPolicy(principal, classifyRoute(path, method), env, db);

  // Model-provider OAuth control surface (operator-only; see routes-oauth).
  if (path === "/api/v1/auth/oauth/status") {
    if (method !== "GET") throw new HttpError(405, "method not allowed");
    return handleOAuthStatus(env, res);
  }
  if (path === "/api/v1/auth/oauth/start") {
    if (method !== "POST") throw new HttpError(405, "method not allowed");
    return handleOAuthStart(principal, req, res, oauth);
  }
  if (path === "/api/v1/auth/oauth/complete") {
    if (method !== "POST") throw new HttpError(405, "method not allowed");
    return handleOAuthComplete(principal, req, res, oauth);
  }

  // POST /api/v1/conversations/:id/{messages,interrupt}
  const convMatch = /^\/api\/v1\/conversations\/([^/]+)\/(messages|interrupt)$/.exec(
    path,
  );
  if (convMatch) {
    const conversationId = convMatch[1]!;
    const sub = convMatch[2]!;
    if (method !== "POST") {
      throw new HttpError(405, "method not allowed");
    }
    if (sub === "messages") {
      return handleSendMessage(conversationId, principal, req, res, {
        env,
        db,
        cancels,
        memory,
        delegatedCreds,
        usage,
        toolCalls,
        ...turns,
        sessionPolicy: policy.policy,
        rules: policy.rules,
        onTurnComplete: (info) => phoneNotify.current?.handle(info),
      });
    }
    if (sub === "interrupt") {
      return handleInterrupt(conversationId, principal, req, res, {
        env,
        db,
        cancels,
      });
    }
  }

  // Long-running tasks (console migration 0047). Same bearer gate as the
  // messaging routes — a task start is authorized exactly like the synchronous
  // turn it replaces — but it NEVER runs the work inline: it 202s and the
  // runner takes over, so the task outlives this request by design.
  if (path === "/api/v1/tasks" || path.startsWith("/api/v1/tasks/")) {
    const tasks: TasksDeps = { env, db, runner: taskRunner };
    if (path === "/api/v1/tasks") {
      if (method === "POST") return handleTaskStart(principal, req, res, tasks);
      if (method === "GET") return handleTaskList(res, tasks);
      throw new HttpError(405, "method not allowed");
    }
    const cancelMatch = /^\/api\/v1\/tasks\/([^/]+)\/cancel$/.exec(path);
    if (cancelMatch) {
      if (method !== "POST") throw new HttpError(405, "method not allowed");
      return handleTaskCancel(cancelMatch[1]!, principal, req, res, tasks);
    }
    throw new HttpError(404, `no route for ${method} ${path}`);
  }

  // /api/v1/agents/:uid/files/...  (legacy attachment surface — placeholder)
  if (/^\/api\/v1\/agents\/[^/]+\/files(\/|$)/.test(path)) {
    return handleFilesPlaceholder(req, res);
  }

  throw new HttpError(404, `no route for ${method} ${path}`);
}
