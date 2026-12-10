import type { IncomingMessage, ServerResponse } from "node:http";

import { log } from "../log.js";
import type { AgentEnv } from "../env.js";
import { HttpError, type Principal } from "./auth.js";
import { crossOrgAgentAllowed } from "./cross-org-callers.js";
import { detectDelegatedTurn } from "./delegated-credentials.js";
import type { TaskRunner, TaskSpec } from "./task-runner.js";
import type { MessagingDB } from "./supabase-db.js";
import { readJsonBody, sendJson } from "./util.js";
import { parseReasoningEffort } from "./reasoning-effort.js";
import { parseDisabledTools } from "./task-tools.js";

/**
 * The vessel's long-running task surface (console migration 0047).
 *
 *   POST /api/v1/tasks              → accept a task, 202 immediately
 *   POST /api/v1/tasks/:id/cancel   → ask a running task to stop
 *   GET  /api/v1/tasks              → what this vessel is working on
 *
 * The contract that matters is the 202: this endpoint MUST NOT do the work
 * inline. It validates, hands the task to the runner, and returns. Everything
 * after that flows back to the platform over the task callback API, which is
 * what lets a task outlive every timeout between here and the caller.
 *
 * Auth is the same bearer gate as the messaging routes (a platform-minted user
 * JWT, or an A2A agent token on a delegated call), so a task start is
 * authorized exactly like the synchronous turn it replaces. The console also
 * binds the token to the task (`task_id`, `task_org_id`, `task_callback_url`
 * claims): such a token works only for that task's start and cancel, only in
 * this agent's org, and only with the callback URL it names. Under
 * AGENT_BEARER_POLICY=platform-only the binding is required (bearer-policy.ts).
 */

interface TaskStartBody {
  task_id?: unknown;
  instructions?: unknown;
  title?: unknown;
  conversation_id?: unknown;
  callback_url?: unknown;
  callback_token?: unknown;
  deadline_at?: unknown;
  delegated?: unknown;
  shares_credentials?: unknown;
  model?: unknown;
  reasoning_effort?: unknown;
  disabled_tools?: unknown;
  resume_prompt?: unknown;
  routine_bounded?: unknown;
}

export interface TasksDeps {
  env: AgentEnv;
  db: MessagingDB;
  runner: TaskRunner;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Origin of a URL for logging — never the path, which carries the task id, and
 *  never the query. Returns the raw value when it will not parse, since an
 *  unparseable callback URL is itself the thing worth seeing. */
function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return `(unparseable: ${url.slice(0, 60)})`;
  }
}

export async function handleTaskStart(
  principal: Principal,
  req: IncomingMessage,
  res: ServerResponse,
  deps: TasksDeps,
): Promise<void> {
  const body = (await readJsonBody<TaskStartBody>(req)) ?? {};

  const taskId = str(body.task_id);
  const instructions = str(body.instructions);
  const callbackUrl = str(body.callback_url);
  const callbackToken = str(body.callback_token);
  if (!taskId) throw new HttpError(400, "task_id required");
  if (!instructions) throw new HttpError(400, "instructions required");
  if (!callbackUrl) throw new HttpError(400, "callback_url required");
  if (!callbackToken) throw new HttpError(400, "callback_token required");

  const conversationId = str(body.conversation_id);

  if (principal.kind === "service") {
    // bearer-policy.ts already keeps service tokens off this route.
    throw new HttpError(403, "token is not valid for this route");
  }

  // A token minted for this task start: the task, its org (checked in
  // bearer-policy.ts) and where it reports back are all part of the signed
  // token, so none of them can be swapped in the body.
  if (principal.task) {
    if (principal.task.taskId !== taskId) {
      throw new HttpError(403, "token is bound to another task");
    }
    if (!principal.task.callbackUrl || principal.task.callbackUrl !== callbackUrl) {
      throw new HttpError(403, "callback_url does not match the task token");
    }
  } else {
    // Transition (AGENT_BEARER_POLICY=legacy-org-check): an older console
    // sends a token that is not bound to the task. A same-org agent may start
    // one; a cross-org agent only inside a conversation that carries its
    // drive-thru or delegation binding (authorizeTaskConversation). A user
    // session token has passed the org-membership check in bearer-policy.ts.
    if (principal.kind === "agent" && principal.orgId !== deps.env.AGENT_ORG && !conversationId) {
      throw new HttpError(403, "cross-org task requires a conversation");
    }
    log.info("task start with an unbound token (older console)", {
      task_id: taskId,
      principal_kind: principal.kind,
      source: principal.source,
    });
  }

  // Whether this task's turns are delegated decides which lane it runs in (see
  // TaskRunner), so we do not take the platform's word for it alone: the
  // request must ALSO look like a delegated call under the same two-signal test
  // the message path uses — a verified agent principal plus the platform's
  // caller-kind header. A spoofed body flag can therefore only ever downgrade a
  // task into the ordinary lane, never smuggle one into the credential lane.
  const detected = detectDelegatedTurn(
    req.headers,
    principal.kind,
    conversationId ?? "",
  );
  const delegated = body.delegated === true && detected.delegated;
  if (body.delegated === true && !delegated) {
    log.warn("task start claimed delegation the request does not support", {
      task_id: taskId,
      principal_kind: principal.kind,
    });
  }

  // A delegated task without a conversation has no credential scope to inherit
  // (the platform's broker authorizes off the conversation), so it would run
  // with no secrets and fail confusingly deep inside a skill. Reject it here,
  // where the reason is legible.
  if (delegated && !conversationId) {
    throw new HttpError(
      400,
      "a delegated task requires conversation_id (it is the credential scope)",
    );
  }

  if (conversationId) {
    // Same authorization the message path applies — a task must not be able to
    // reach a conversation its caller could not message.
    await authorizeTaskConversation(conversationId, principal, deps);
  }

  const spec: TaskSpec = {
    taskId,
    instructions,
    title: str(body.title),
    conversationId,
    callbackUrl,
    callbackToken,
    deadlineAt: str(body.deadline_at),
    delegated,
    // Only meaningful in AGENT_DELEGATED_TASK_MODE=serial, where it keeps a
    // delegation that shares nothing out of the serialized lane. Default to
    // "assume it might" when the platform doesn't say, so an older console
    // never accidentally un-serializes a task that does carry secrets.
    sharesCredentials: delegated && body.shares_credentials !== false,
    // Per-request model override ("<provider>/<model>"), when the platform
    // pinned this task (e.g. a routine) to a specific model. Absent → the
    // vessel's container-default model.
    model: str(body.model),
    // Per-task reasoning effort (a routine's setting). Anything but a known
    // effort is ignored, so the agent-wide value applies.
    reasoningEffort: parseReasoningEffort(body.reasoning_effort),
    // Tools this task turns off (a routine's setting). Bad entries are dropped;
    // none left → every tool.
    disabledTools: parseDisabledTools(body.disabled_tools),
    // Set only when the platform is re-dispatching a task that paused on a human
    // escalation (0048): the human's decision, delivered as the resume turn.
    resumePrompt: str(body.resume_prompt),
    // A routine's parallel run (console 0122): the platform already capped how
    // many of these run at once, so it gets the routine lane instead of
    // queueing behind AGENT_MAX_CONCURRENT_TASKS. Every caller here holds a
    // platform-signed token, and the lane has its own hard ceiling, so the
    // flag can shift where a task runs but never how much the vessel takes on.
    routineBounded: body.routine_bounded === true,
  };

  if (!deps.runner.accepting) {
    // The gateway died and this process is reporting its tasks before it
    // exits; a task accepted now could never run.
    throw new HttpError(503, "the agent's runtime is restarting; retry shortly");
  }
  if (!deps.runner.accept(spec)) {
    throw new HttpError(
      429,
      `task queue is full (${deps.env.AGENT_MAX_QUEUED_TASKS}); retry later`,
    );
  }

  log.info("task started", {
    task_id: taskId,
    delegated,
    conversation_id: conversationId,
    // Null unless the platform pinned this task to a specific model.
    model: spec.model ?? null,
    reasoning_effort: spec.reasoningEffort ?? null,
    disabled_tools: spec.disabledTools?.length ?? 0,
    // The origin we will report progress and results to. Logged because a
    // wrong one is invisible otherwise: the task runs perfectly, every callback
    // is refused, and the platform sees a task that never finishes. If this
    // reads as localhost or the platform's own internal host, that is the bug.
    callback_origin: safeOrigin(callbackUrl),
    active: deps.runner.activeCount,
  });

  // 202 = "accepted, not done". The platform treats anything else as a failed
  // start, so this status is part of the contract, not a detail.
  sendJson(res, 202, { ok: true, task_id: taskId, accepted: true });
}

export async function handleTaskCancel(
  taskId: string,
  _principal: Principal,
  req: IncomingMessage,
  res: ServerResponse,
  deps: TasksDeps,
): Promise<void> {
  await readJsonBody<Record<string, unknown>>(req).catch(() => null);
  const cancelled = deps.runner.cancel(taskId);
  // Not finding the task is not an error: the platform's flag is authoritative
  // and this poke is only about reaction time. A task that already finished, or
  // that lives on another replica, is simply nothing to do here.
  sendJson(res, 200, { ok: true, task_id: taskId, cancelling: cancelled });
}

export function handleTaskList(res: ServerResponse, deps: TasksDeps): void {
  sendJson(res, 200, {
    ok: true,
    active: deps.runner.activeCount,
    queued: deps.runner.queuedCount,
    max_concurrent: deps.env.AGENT_MAX_CONCURRENT_TASKS,
    tasks: deps.runner.snapshot(),
  });
}

/**
 * Authorize a task against its conversation.
 *
 * Mirrors `authorizeConversation` in routes-messages: the conversation must
 * exist, belong to this agent, and — for a cross-org agent principal — carry the
 * drive-thru or delegation connection that permits the call
 * (crossOrgAgentAllowed). Kept as its own function because a task start has no
 * message body to validate and no SSE stream to fail into.
 */
async function authorizeTaskConversation(
  conversationId: string,
  principal: Principal,
  deps: TasksDeps,
): Promise<void> {
  const conversation = await deps.db.getConversation(conversationId);
  if (!conversation) throw new HttpError(404, "conversation not found");
  if (conversation.agent_uid !== deps.env.AGENT_UID || conversation.org_id !== deps.env.AGENT_ORG) {
    throw new HttpError(403, "conversation belongs to another agent");
  }
  if (conversation.archived_at) throw new HttpError(409, "conversation archived");

  if (principal.kind === "service") {
    throw new HttpError(403, "token is not valid for this route");
  }
  if (principal.kind === "agent") {
    const sameOrg = principal.orgId === deps.env.AGENT_ORG;
    if (!sameOrg && !crossOrgAgentAllowed(conversation)) {
      throw new HttpError(
        403,
        "cross-org task requires a drive-thru or delegation connection on the conversation",
      );
    }
    return;
  }

  const inOrg = await deps.db.userInOrg(principal.userId, deps.env.AGENT_ORG);
  // An anonymous/MCP conversation has no owning user; knowledge of its id is
  // the capability, matching the platform's own rule.
  if (!inOrg && conversation.user_id !== null && conversation.user_id !== principal.userId) {
    throw new HttpError(403, "not authorized for this conversation");
  }
}
