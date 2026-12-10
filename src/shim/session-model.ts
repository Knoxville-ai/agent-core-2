/**
 * The model for one chat session (console migration 0330; CONSOLE_INTEGRATION.md
 * → "Session model").
 *
 * A person chatting with this agent in the console's synchronous chat may run
 * their own conversation on another model than the container's LLM_MODEL. The
 * console stores the choice on the conversation, re-checks it on every send,
 * and adds it to the POST /api/v1/conversations/<id>/messages body as `model`:
 *
 *   { id, provider, base_url, multimodal, file_input }
 *
 * The vessel runs THAT turn on it through openclaw's per-request
 * `x-openclaw-model` override (the same mechanism routine tasks use, see
 * task-runner.ts). openclaw applies the header to the run only and never stores
 * it on the session, so a conversation switched back to the agent's own model
 * (no `model` field) runs on `model.primary` again.
 *
 * The container holds one key, for LLM_PROVIDER at LLM_BASE_URL. The console
 * only offers models on that same provider and endpoint; this module checks it
 * again so a stale or forged value can't send a turn to a provider the key
 * doesn't work for. A value that doesn't fit is ignored and the turn runs on
 * LLM_MODEL, exactly as on a vessel that predates this.
 *
 * Only a person's own turn carries one: an agent caller (A2A), a platform
 * service turn, or any platform-originated message always runs on LLM_MODEL.
 */

import type { AgentEnv } from "../env.js";
import { resolveCapabilities, type ModelCapabilities } from "./model-capabilities.js";

export interface SessionModel {
  /** Catalog model id, without the provider (what token_usage.model records). */
  id: string;
  provider: string;
  /** "<provider>/<id>", the value of the x-openclaw-model header. */
  ref: string;
  /** Catalog capability overrides; null = the static table for `id`. */
  multimodal: boolean | null;
  fileInput: boolean | null;
}

/** Why a `model` on the body was not used, for the log. */
export type SessionModelRejection = "malformed" | "provider" | "endpoint";

export type SessionModelResult =
  | { model: SessionModel; rejected?: undefined }
  | { model: null; rejected?: SessionModelRejection };

function endpoint(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed ? trimmed.toLowerCase() : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

/**
 * The session model a message body asks for, when the vessel can honour it.
 * `{ model: null }` with no `rejected` means none was asked for (or it is the
 * container's own model, which needs no override).
 */
export function parseSessionModel(raw: unknown, env: Pick<AgentEnv, "LLM_PROVIDER" | "LLM_MODEL" | "LLM_BASE_URL">): SessionModelResult {
  if (raw === undefined || raw === null) return { model: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { model: null, rejected: "malformed" };
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const provider = typeof r.provider === "string" ? r.provider.trim() : "";
  if (!id || !provider) return { model: null, rejected: "malformed" };

  if (provider.toLowerCase() !== env.LLM_PROVIDER.trim().toLowerCase()) {
    return { model: null, rejected: "provider" };
  }
  if (endpoint(r.base_url) !== endpoint(env.LLM_BASE_URL)) {
    return { model: null, rejected: "endpoint" };
  }
  if (id === env.LLM_MODEL) return { model: null };

  return {
    model: {
      id,
      provider: env.LLM_PROVIDER,
      ref: `${env.LLM_PROVIDER}/${id}`,
      multimodal: bool(r.multimodal),
      fileInput: bool(r.file_input),
    },
  };
}

/**
 * The image / file capabilities of the model that will actually run the turn.
 * The container's LLM_MULTIMODAL / LLM_FILE_INPUT describe LLM_MODEL, so they
 * don't apply to a session model; its own catalog overrides do.
 */
export function turnCapabilities(env: AgentEnv, session: SessionModel | null): ModelCapabilities {
  if (session) {
    return resolveCapabilities(session.provider, session.id, {
      multimodal: session.multimodal ?? undefined,
      fileInput: session.fileInput ?? undefined,
    });
  }
  return resolveCapabilities(env.LLM_PROVIDER, env.LLM_MODEL, {
    multimodal: env.LLM_MULTIMODAL,
    fileInput: env.LLM_FILE_INPUT,
  });
}
