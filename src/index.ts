import { bootstrap } from "./boot/bootstrap.js";
import { loadEnv } from "./env.js";
import { resolveDataAccess } from "./agent-data/client.js";
import { log } from "./log.js";
import { gatewayHold } from "./openclaw/gateway-hold.js";
import { GatewayProcess, gatewayExitReason } from "./openclaw/gateway-process.js";
import { GatewayRecycler, recycleThresholdBytes } from "./openclaw/gateway-recycle.js";
import { maybeStartOllama } from "./openclaw/ollama-process.js";
import { hardenProcess } from "./openclaw/process-hardening.js";
import { refreshManifest } from "./provision/manifest.js";
import { restoreOAuthStore } from "./provision/oauth-store.js";
import { assertStateDirWritable } from "./provision/state-dir.js";
import { startCostProxy, costTrackingEnabled } from "./shim/cost-proxy.js";
import { WARMUP_AFTER_RELOAD_MS, warmWhenReady } from "./shim/gateway-warmup.js";
import { gatewayAuthToken } from "./openclaw/gateway-auth.js";
import { startShim } from "./shim/server.js";
import { UsageAccumulator } from "./shim/usage-telemetry.js";
import { bumpSkillRevs, openWhenGatewayReady, RefreshGate } from "./skills/refresh.js";
import { skillSyncFromEnv } from "./skills/sync.js";
import { resolveVoiceCall } from "./provision/voice-call.js";
import {
  CallLogTail,
  CallMirror,
  callMirrorStoreFromEnv,
  llmCompleteSummarizer,
  voiceCallsDir,
  voiceConversations,
} from "./voice/call-mirror.js";
import { cliSpeaker, PhoneNotifier, phoneNotify, telnyxSms } from "./voice/notify.js";
import { MessagingDB } from "./shim/supabase-db.js";

async function main(): Promise<void> {
  // First: make this process non-dumpable (and set no_new_privs) so the exec
  // tool's commands, which run under the same uid, can't read the platform
  // secrets in this process's environment or memory through /proc. See
  // openclaw/process-hardening.ts. Best-effort; the result is logged.
  const hardening = hardenProcess({ noNewPrivs: true });
  if (hardening.error) log.error("shim process hardening incomplete", { ...hardening });
  else log.info("shim process hardening", { ...hardening });

  const env = loadEnv();
  log.info("agent-core starting", {
    uid: env.AGENT_UID,
    org: env.AGENT_ORG,
    role: env.AGENT_ROLE,
    model: `${env.LLM_PROVIDER}/${env.LLM_MODEL}`,
    http_port: env.AGENT_HTTP_PORT,
    gateway_port: env.OPENCLAW_GATEWAY_PORT,
  });

  // 0a. Settle how this container reaches platform data, before anything
  //     reads Storage or the database and before any child process is spawned:
  //     the console's agent data API (scoped to this agent) when it provides
  //     one, else the database key. On the scoped path the platform-wide
  //     credentials are dropped from this process's environment, so the gateway
  //     and the tools it runs never inherit them.
  const dataAccess = await resolveDataAccess(env);
  log.info("platform data access", { mode: dataAccess });

  // 0. Fail loud if the persistence volume isn't writable. On Railway,
  //    OPENCLAW_STATE_DIR is a mounted volume that the entrypoint chowns to
  //    the agent uid before dropping privileges; a non-writable mount would
  //    silently lose all session/memory continuity, so we crash instead.
  assertStateDirWritable(env.OPENCLAW_STATE_DIR);

  // 0b. Start the OpenRouter cost proxy BEFORE bootstrap renders openclaw.json,
  //     so provisioning can point openclaw's OpenRouter baseUrl at a proxy that
  //     is already listening. The UsageAccumulator is shared with the shim: the
  //     proxy feeds it actual per-call costs and the message/task paths drain
  //     them onto each assistant row. Fail-OPEN — if the proxy can't bind we
  //     disable the flag so openclaw.json renders straight at OpenRouter and the
  //     vessel runs normally, just without actual-cost capture (the console
  //     falls back to its token estimate). Availability wins over cost data.
  const usage = new UsageAccumulator();
  const costProxy = await startCostProxy(env, usage);
  if (!costProxy && costTrackingEnabled(env)) {
    log.warn("cost proxy unavailable; disabling cost tracking for this boot");
    env.OPENROUTER_COST_TRACKING = false;
  }

  // 1. Bundle-driven bootstrap: fetch capabilities, reconcile skills, validate
  //    env, restore agent-owned memory (playbook.md + notes/, volume-wins),
  //    assemble SOUL.md (constitution + charter — or, before the agent has one,
  //    identity + system prompt + operator notes + playbook — + capabilities +
  //    delegation; no memory digest: the team's rules ride with every turn
  //    instead), and render the openclaw workspace. Throws on
  //    missing required creds, a capability skill with nothing to run, or (legacy
  //    path) skill version conflicts. The returned `memory` checkpoint is the one
  //    restored during boot — reuse it (do not construct a second, which would
  //    double-restore).
  //
  //    ONE SkillSync serves the whole process: the boot reconcile, the shim's
  //    POST /skills/sync nudge and the background poll all go through its
  //    single-flight reconciler. null when the platform MCP isn't configured.
  //    Every skills change reaches the gateway through ONE RefreshGate, which
  //    holds rev bumps until the gateway is watching openclaw.json (step 4c).
  const refreshGate = new RefreshGate((changes) => bumpSkillRevs(env.OPENCLAW_STATE_DIR, changes));
  const skillSync = skillSyncFromEnv(env, refreshGate);
  const { memory } = await bootstrap(env, { skillSync });

  // 2. Refresh the agent's manifest so the console sees the boot.
  //    Don't fail boot if Storage is briefly unavailable — log and move on.
  refreshManifest(env).catch((err) => {
    log.warn("manifest refresh failed (non-fatal)", { err: String(err) });
  });

  // 2b. If this agent uses model OAuth, restore the encrypted auth-profile
  //     store from Storage BEFORE the gateway boots so OpenClaw reads back
  //     the token minted on a prior container. Decryptable only because
  //     OPENCLAW_AUTH_PROFILE_SECRET_KEY is a stable per-agent secret.
  //     Non-fatal: a first-ever boot has nothing stored yet (the operator
  //     completes the OAuth flow afterwards via the console).
  if (env.LLM_AUTH_MODE === "oauth") {
    await restoreOAuthStore(env).catch((err) => {
      log.warn("oauth store restore failed (non-fatal)", { err: String(err) });
    });
  }

  // 2c. If this agent runs a LOCAL model (LLM_PROVIDER=ollama), start the
  //     in-container Ollama server and pull the weights BEFORE the gateway
  //     boots, so openclaw's first model call finds a live backend. No-op for
  //     every other provider — an API/external agent never starts Ollama or
  //     downloads weights. Fatal on failure: a local agent with no backend
  //     can't answer a turn. Weights persist on the volume (see ollama-process).
  const ollama = await maybeStartOllama(env);

  // 3. Spawn openclaw gateway as a child. The shim talks to it over the
  //    OpenAI-compatible HTTP endpoint on the same port (loopback), so no
  //    WebSocket client is needed in this process. Model turns wait on the
  //    gateway hold until it is ready, rather than failing on a refused
  //    connection (a task dispatched right after a restart, say).
  const proc = new GatewayProcess(env);
  gatewayHold.close();
  await proc.start();
  void proc.waitUntilReady().finally(() => gatewayHold.open());

  // 3a. Warm the gateway with one throwaway turn, so the first real
  //     conversation after a restart doesn't pay openclaw's one-time start-up.
  //     Free (the cost proxy answers its model call), so only when the proxy
  //     runs. Started from 4c, after the post-start skills refresh: that write
  //     makes openclaw hot-reload its config, and a reload throws away what a
  //     warm-up loaded. See shim/gateway-warmup.ts.
  const warmup =
    env.OPENCLAW_GATEWAY_WARMUP && costProxy
      ? (reason: string) =>
          warmWhenReady(
            proc,
            {
              url: `http://127.0.0.1:${env.OPENCLAW_GATEWAY_PORT}/v1/chat/completions`,
              token: gatewayAuthToken(env),
              // The same ref openclaw.json renders as model.primary.
              modelRef: `${env.LLM_PROVIDER}/${env.LLM_MODEL}`,
            },
            reason,
            WARMUP_AFTER_RELOAD_MS,
          )
      : null;

  // 4. Start the HTTP shim. /readyz won't return 200 until the gateway
  //    finishes its startup sidecars; Railway's healthcheck handles the
  //    wait. The shim shares the UsageAccumulator the cost proxy feeds.
  const shim = await startShim(env, proc, memory, usage, skillSync, refreshGate);

  // 4a. If the gateway dies (out of memory, killed), fail the tasks it was
  //     running before the container goes down, so they don't read `running`
  //     until the platform's reaper notices. The next boot's journal sweep
  //     (shim/task-journal.ts) covers a death the shim doesn't survive.
  proc.onUnexpectedExit(async (exit) => {
    await shim.failInFlightTasks(gatewayExitReason(exit));
  });

  // 4b. SkillSync safety poll: catches desired-state changes whose nudge was
  //     missed (vessel down or unreachable). A no-op round trip when nothing
  //     changed; SKILL_SYNC_POLL_MS=0 disables it.
  skillSync?.startPolling(env.SKILL_SYNC_POLL_MS);

  // 4c. Open the skills refresh gate once the gateway reports ready (plus a
  //     settle for its config watcher to attach) — a rev bump written earlier
  //     is missed (verified). Opening flushes whatever queued up (a nudge
  //     during startup) as one guaranteed skills.* change, forced even when
  //     nothing did, so a session resumed from the volume can't keep a skills
  //     snapshot from before the restart (see RefreshGate). From here on every
  //     skills change is a hot-reloaded rev bump — never a restart. The OAuth
  //     route closes and reopens the same gate around its in-process restart.
  void openWhenGatewayReady(refreshGate, proc).then(() => warmup?.("boot"));

  // 4d. Phone calls → console. When the agent has a phone, mirror every
  //     answered call into a console conversation (opened when it's answered,
  //     so a background task started mid-call has a thread to report to) and,
  //     when it ends, write the transcript, a summary and a memory. Fail-soft.
  const voice = resolveVoiceCall(env.OPENCLAW_VOICE_CALL, { publicUrl: env.VOICE_PUBLIC_URL });
  let callTail: CallLogTail | null = null;
  if (voice.render) {
    const scope = voice.render.entry.config.sessionScope === "per-call" ? "per-call" : "per-phone";
    voiceConversations.setKnownCallers(voice.render.callers);
    const mirrorStore = callMirrorStoreFromEnv(env);
    const mirror = new CallMirror({
      store: mirrorStore,
      agentUid: env.AGENT_UID,
      scope,
      callers: voice.render.callers,
      summarize: llmCompleteSummarizer(env),
    });
    voiceConversations.attach(mirror, Boolean(voice.render.sms));
    // Results of phone-started work reach the caller: spoken if they're still
    // on the line, texted (SMS on) once the call is over. See voice/notify.ts.
    const db = new MessagingDB(env);
    phoneNotify.current = new PhoneNotifier({
      byConversation: (id) => mirror.byConversation(id),
      speak: cliSpeaker(env),
      sms:
        voice.render.sms && process.env.TELNYX_API_KEY
          ? telnyxSms(voice.render.sms.from, process.env.TELNYX_API_KEY, voice.render.sms.messagingProfileId)
          : null,
      textable: new Set(voice.render.textable),
      note: async (conversationId, text) => {
        await db.insertMessage({
          conversationId,
          role: "assistant",
          content: text,
          status: "complete",
          systemGenerated: true,
          senderKind: "system",
          senderId: env.AGENT_UID,
        });
      },
      agentName: (await mirrorStore.agentDisplayName().catch(() => null)) ?? "",
    });
    callTail = new CallLogTail(voiceCallsDir(env), mirror);
    await callTail.start().catch((err) => {
      log.warn("phone call mirror not started (non-fatal)", { err: String(err) });
    });
  }

  // 4e. Hand back the memory the gateway keeps from every session it serves:
  //     restart it in place while the agent is idle, once it is over the
  //     threshold (openclaw/gateway-recycle.ts). Not on an agent with a phone:
  //     a call runs inside the gateway, and the shim can't see one in progress.
  const recycleBytes = recycleThresholdBytes(env.OPENCLAW_GATEWAY_RECYCLE_MB, proc.heap.effectiveMb);
  let recycler: GatewayRecycler | null = null;
  if (voice.render) {
    log.info("gateway recycle off: this agent has a phone");
  } else if (recycleBytes !== null) {
    recycler = new GatewayRecycler({
      gateway: proc,
      thresholdBytes: recycleBytes,
      isBusy: () => shim.busy(),
      hold: gatewayHold,
      restart: async () => {
        // Same dance as the OAuth restart: hold skills refreshes until the new
        // gateway is watching openclaw.json again.
        const epoch = refreshGate.close();
        try {
          await proc.restart("idle memory recycle");
          if (!(await proc.waitUntilReady())) log.warn("gateway not ready after recycle");
        } finally {
          void openWhenGatewayReady(refreshGate, proc, { epoch }).then(() => warmup?.("recycle"));
        }
      },
    });
    recycler.start();
  }

  // 5. Graceful shutdown.
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    log.info("shutdown requested", { signal });
    recycler?.stop();
    skillSync?.stopPolling();
    callTail?.stop();
    try {
      await shim.close();
    } catch (err) {
      log.warn("shim close failed", { err: String(err) });
    }
    if (costProxy) {
      await costProxy.close().catch((err) => {
        log.warn("cost proxy close failed", { err: String(err) });
      });
    }
    // Backstop: flush any agent-owned memory edited in the last turn before the
    // container stops (the per-turn checkpoint is the primary path).
    await memory.flush();
    await proc.stop();
    if (ollama) await ollama.stop();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  // Inline the error name + message into the msg field so it shows up
  // in log viewers that only render `msg` (Railway's tail view, etc.).
  // Stack stays in the extra field for richer log sinks.
  const summary =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : String(err);
  log.error(`fatal — ${summary}`, {
    name: err instanceof Error ? err.name : undefined,
    message: err instanceof Error ? err.message : undefined,
    stack: err instanceof Error ? err.stack : undefined,
  });
  process.exit(1);
});
