# syntax=docker/dockerfile:1.7
#
# Knoxville agent-core (openclaw vessel).
#
# Single-stage Node 24 image. The container runs one process group:
#   1. The shim (this repo's compiled TS) listens on :8080 and exposes the
#      HTTP/SSE contract the knoxville-ai-console already speaks.
#   2. The shim spawns `openclaw gateway` as a child process and proxies
#      conversation turns to it over the gateway WebSocket protocol.
#
# All per-agent configuration is delivered via env vars + Supabase Storage
# at boot — there is nothing role-specific in this image.

# --- prctl addon --------------------------------------------------------------
# A few lines of C (docker/knox-prctl.c) giving Node prctl(PR_SET_DUMPABLE) and
# prctl(PR_SET_NO_NEW_PRIVS). The shim and the openclaw gateway call it on
# themselves at startup so the exec tool's commands, which run as the same uid,
# cannot read their environment or memory through /proc (see
# src/openclaw/process-hardening.ts). Built in the full node image, which has a
# compiler and the Node-API headers; only the .so is copied into the runtime
# image (same Debian release, and Node-API is ABI-stable across Node versions).
FROM node:24-bookworm AS knox-prctl
WORKDIR /build
COPY docker/knox-prctl.c ./
RUN gcc -O2 -Wall -Wextra -Werror -shared -fPIC -I/usr/local/include/node \
      -o knox_prctl.node knox-prctl.c

FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    HOME=/home/agent \
    OPENCLAW_STATE_DIR=/home/agent/.openclaw \
    AGENT_HTTP_PORT=8080 \
    OPENCLAW_GATEWAY_PORT=18789

# bsdextrautils provides util-linux `script`, which the shim uses to
# allocate a PTY when driving OpenClaw's interactive `models auth login`
# (model-provider OAuth). See src/shim/oauth-session.ts.
#
# gosu lets the entrypoint start as root (to chown the Railway volume that
# mounts root-owned + empty over OPENCLAW_STATE_DIR) and then drop to the
# agent uid before exec'ing the Node process. See entrypoint.sh.
#
# git gives the agent a real checkout through the exec tool: clone, branch,
# commit, push. HTTPS only (no openssh-client); auth comes from the
# git-credential-env helper installed below, which reads KNOX_GITHUB_TOKEN.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl tini bsdextrautils gosu git \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 1001 agent \
 && useradd  --system --uid 1001 --gid 1001 --create-home --home-dir /home/agent --shell /bin/bash agent \
 && mkdir -p /app /home/agent/.openclaw/workspace/skills \
 && chown -R agent:agent /app /home/agent

# GitHub auth for git over HTTPS: a credential helper for github.com only
# (nothing for any other host). It returns KNOX_GITHUB_TOKEN when that org
# credential is bound to the agent; otherwise it asks the console's GitHub
# connector for a one-hour token for the requested repository, if the agent
# was granted it (see the helper's header). useHttpPath makes git send that
# repository's path. Not GITHUB_TOKEN / GH_TOKEN: openclaw strips those from
# every exec command's env, so the helper would never see them.
# Commit identity is not set here: the agent sets user.name/user.email in its
# checkout, or the GIT_AUTHOR_* / GIT_COMMITTER_* env vars supply it.
COPY docker/git-credential-env /usr/local/bin/git-credential-env
RUN chmod 755 /usr/local/bin/git-credential-env \
 && git config --system credential.https://github.com.helper env \
 && git config --system credential.https://github.com.useHttpPath true \
 && git config --system init.defaultBranch main

WORKDIR /app

# Install deps first (better layer caching).
COPY --chown=agent:agent package.json package-lock.json* ./
RUN npm install --omit=dev=false --no-audit --no-fund

# The shim spawns `openclaw` by bare name; child_process.spawn does not
# prepend node_modules/.bin to PATH the way `npm run` does, so the CLI
# must be globally installed for the gateway child to launch.
RUN npm install -g --no-audit --no-fund openclaw@2026.5.20

# The official voice-call plugin (phone numbers for agents) is NOT installed
# here: it is a pinned dependency in package.json ("@openclaw/voice-call"), so
# the `npm install` above puts it in /app/node_modules, where it resolves the
# same-version openclaw/plugin-sdk, and `npm prune --omit=dev` keeps it.
# src/provision/voice-call.ts loads it via plugins.load.paths when the agent has
# OPENCLAW_VOICE_CALL set. Keep its version EQUAL to the openclaw pin above
# (its plugin API floor is its own version), and bump both together.
#
# The official Brave Search plugin ("@openclaw/brave-plugin") is baked in the
# same way: openclaw does not bundle the Brave web_search provider, so without
# it an agent's BRAVE_API_KEY is ignored. src/provision/render-workspace.ts
# loads it on every agent. Same rule: keep its version EQUAL to the openclaw pin.

# Build the shim.
COPY --chown=agent:agent tsconfig.json ./
COPY --chown=agent:agent src ./src
# OpenClaw plugins shipped with the vessel (plain JS, not built by tsc). The
# delegated-credentials plugin is loaded via plugins.load.paths in openclaw.json
# (see src/provision/render-workspace.ts), so the dir must exist in the image.
COPY --chown=agent:agent openclaw-plugins ./openclaw-plugins
# Platform constitution — the shared "soul" every agent boots with. Read at
# runtime from /app/prompts/constitution.md (see loadConstitution in
# src/provision/render-workspace.ts) as the guaranteed fallback when Storage has
# no platform/constitution.md override. Not built by tsc, so copy it as-is.
COPY --chown=agent:agent prompts ./prompts
RUN npm run build && npm prune --omit=dev

# Record what the realtime voice SAYS in the voice-call plugin's call log (it
# only recorded the caller). Fails the build if the pinned plugin's code moved.
# See docker/patch-voice-call.mjs.
COPY --chown=agent:agent docker/patch-voice-call.mjs /app/docker/patch-voice-call.mjs
RUN node /app/docker/patch-voice-call.mjs /app/node_modules/@openclaw/voice-call

# Parallel tool calls failed with "file lock stale" on the session transcript:
# openclaw mistook its own in-flight session lock for an orphan and gave up
# instead of retrying. Patch both installs — the gateway runs the global one.
# Fails the build if the pinned code moved. See docker/patch-session-lock.mjs.
COPY --chown=agent:agent docker/patch-session-lock.mjs /app/docker/patch-session-lock.mjs
RUN node /app/docker/patch-session-lock.mjs /app/node_modules/openclaw "$(npm root -g)/openclaw"

# Tool Search (OPENCLAW_TOOL_SEARCH) hides EVERY tool behind search; keep the
# agent's listed everyday tools resident (OPENCLAW_TOOL_SEARCH_RESIDENT, written
# to the state dir at boot). Patch both installs; fails the build if the pinned
# code moved. See docker/patch-tool-search-resident.mjs.
COPY --chown=agent:agent docker/patch-tool-search-resident.mjs /app/docker/patch-tool-search-resident.mjs
RUN node /app/docker/patch-tool-search-resident.mjs /app/node_modules/openclaw "$(npm root -g)/openclaw"

# A new conversation connected to the agent's MCP servers one at a time
# (~6 s for four); connect them all at once. Patch both installs; fails the
# build if the pinned code moved. See docker/patch-mcp-parallel-start.mjs.
COPY --chown=agent:agent docker/patch-mcp-parallel-start.mjs /app/docker/patch-mcp-parallel-start.mjs
RUN node /app/docker/patch-mcp-parallel-start.mjs /app/node_modules/openclaw "$(npm root -g)/openclaw"

# --- Python toolchain for skills that declare `install.uv` -------------------
# node:24-bookworm-slim ships no Python, so skills whose openclaw frontmatter
# declares `requires.bins: [python3]` + `install.uv: [...]` (e.g.
# drivethru-graphic-artist: Pillow/rembg/onnxruntime, or drivethru-odoo: mcp)
# cannot run in the base image. Provide a self-contained Python runtime here:
#
#   * apt `python3` + `python3-venv` — the interpreter and venv module.
#   * A dedicated venv at /opt/skills-venv holding `uv` plus a WARM CACHE of the
#     heaviest skill libraries, pre-installed at build time so boot is fast and
#     works even when the network policy blocks outbound PyPI.
#
# IMPORTANT: this build-time `uv pip install` is only a cache/offline fallback —
# it is NOT how a skill's deps actually get provisioned. Skills are synced at
# RUNTIME (SkillSync reconciles workspace/skills/ at boot and live, without a
# restart), so the authoritative, generalized installer is the per-skill step
# in src/skills/deps.ts (`provisionSkillDepsFor` / `provisionSkillDeps`): it reads
# each installed SKILL.md's `metadata.openclaw.install.uv` and `uv pip install`s
# it into THIS venv (the interpreter bare `python3` resolves to). That means a
# newly-installed skill's deps are covered automatically without editing this
# list. The packages below just pre-warm the heavy graphic-artist deps so that
# common skill doesn't pay a ~1 GB download on its first boot; drop them if you
# prefer a slimmer image and always-on PyPI access.
#
# The venv lives in /opt (outside /home/agent). It is chowned to the agent uid
# below (with /opt/pw-browsers) so the runtime `provisionSkillDeps` step can
# write new packages into it as the unprivileged agent. Prepending its bin to
# PATH (below) makes bare `python3` / `uv` resolve here, so the skill's
# `python3 scripts/compose_mockup.py ...` finds the libraries.
#
# NOTE: this adds ~1 GB to the image (onnxruntime + scipy + scikit-image +
# opencv + numba pull a lot of transitive weight).
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/skills-venv \
 && /opt/skills-venv/bin/pip install --no-cache-dir --upgrade pip uv \
 && /opt/skills-venv/bin/uv pip install --no-cache \
      --python /opt/skills-venv/bin/python \
      'Pillow>=10.3,<12' 'rembg>=2.0.56,<3' 'onnxruntime>=1.18,<2'

# --- Warm-cache the MCP SDK for drivethru-odoo -------------------------------
# drivethru-odoo declares `install.uv: [mcp>=1.9.0]` in its SKILL.md, and the
# `mcp` SDK imports `anyio`. As with the graphic-artist deps above, the
# authoritative install is the RUNTIME provisionSkillDeps step
# (src/skills/deps.ts) — this build-time pre-bake is only a warm cache so that
# skill's first boot is fast and still works when the network policy blocks
# outbound PyPI. Pinned to the same `mcp>=1.9.0` the skill declares, so the
# runtime `uv pip install` is a no-op ("already satisfied") instead of an
# upgrade. anyio is listed explicitly even though `mcp` pulls it transitively,
# per the request to bake both in. These are light (a few MB), so unlike the
# ~1 GB graphic-artist stack there's little reason to drop them for a slimmer
# image.
RUN /opt/skills-venv/bin/uv pip install --no-cache \
      --python /opt/skills-venv/bin/python \
      'mcp>=1.9.0' anyio

# --- sportsinc-sportslink: API client + scanned-invoice PDF/OCR pipeline ------
# sportsinc-sportslink declares
# `install.uv: [requests>=2.28, pypdf>=4.0, pillow>=10.0, playwright>=1.40,
#               rapidocr-onnxruntime>=1.3]`
# in its SKILL.md. Same rationale as the mcp/anyio bake above: the authoritative
# install is the RUNTIME provisionSkillDeps step (src/skills/deps.ts), but
# pre-baking here means the Sports Inc payables flow still works when the
# network policy blocks outbound PyPI — otherwise the boot-time `uv pip install`
# soft-fails and the flow dies mid-run (sportslink.py exits `config_error`
# "the 'requests' package is required"; invoice_pdf.py cannot import pypdf).
# Every spec baked below is byte-identical to the skill's, so the runtime
# install is a no-op ("already satisfied") rather than an upgrade.
#
# Why the scanned-document path needs more than `requests`: Sports Inc scans
# some supplier invoices instead of receiving them as EDI, so the API returns
# header totals with no line items. Recovering those lines runs
#   portal download (playwright) → page split + image extract (pypdf, Pillow)
#   → OCR to text (rapidocr) → arithmetic reconciliation
# and a missing library anywhere in that chain leaves the document unbillable.
#
#   * pypdf      — reads the downloaded PDF, classifies pages, merges multi-page
#                  portal downloads. Pure Python, tiny.
#   * Pillow     — converts the embedded scan to PNG. SI's scans are JPEG 2000,
#                  so this needs a build with openjpeg; the PyPI manylinux
#                  wheels bundle it (`features.check_codec('jpg_2000')` is
#                  True). Already satisfied by the 'Pillow>=10.3,<12' baked for
#                  the graphic-artist stack, so it is NOT re-listed on the uv
#                  line below — re-resolving it here could float it past that
#                  `<12` bound. The build-time check asserts the codec is there.
#   * playwright — installed with Chromium in the block below.
#   * rapidocr-onnxruntime — the OCR engine (~16 MB), and the reason this bake
#                  matters most: it ships its PP-OCRv4 det/rec/cls .onnx models
#                  INSIDE the wheel, so once baked there is no first-use model
#                  download to be blocked. It reuses the onnxruntime already
#                  installed for rembg. Without it, ocr.py raises
#                  `OcrUnavailable` and a 300dpi image goes into context
#                  instead of text.
#
# The apt line is the part the runtime step CANNOT do (it runs unprivileged, as
# the agent uid — same constraint as the Chromium system libs below):
# rapidocr-onnxruntime depends on `opencv_python`, the FULL Qt-linked build, not
# `opencv-python-headless`. Its bundled Qt5Gui links against libGL/libSM/libICE,
# none of which are in node:24-bookworm-slim, so `import cv2` dies with
# "libGL.so.1: cannot open shared object file" and OCR silently falls back to
# images. libglib2.0-0 is listed for completeness (libgthread-2.0 comes from the
# same package); Chromium's install-deps below also pulls it.
#
# Adds ~100 MB, nearly all of it opencv-python.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libsm6 libice6 \
 && rm -rf /var/lib/apt/lists/* \
 && /opt/skills-venv/bin/uv pip install --no-cache \
      --python /opt/skills-venv/bin/python \
      'requests>=2.28' 'pypdf>=4.0' 'rapidocr-onnxruntime>=1.3' \
 && /opt/skills-venv/bin/python -c "import cv2, rapidocr_onnxruntime, pypdf; from PIL import features; assert features.check_codec('jpg_2000'), 'Pillow lacks JPEG 2000 support'"

# rembg downloads its ~170 MB u2net model on first use. Point its cache at the
# Railway persistence volume (OPENCLAW_STATE_DIR) so the one-time download
# survives restarts/redeploys instead of re-fetching into an ephemeral $HOME.
# entrypoint.sh creates + chowns this dir to the agent uid before dropping privs.
ENV U2NET_HOME=/home/agent/.openclaw/u2net

# --- Headless Chromium for Playwright-based skills ---------------------------
# For a browser skill (`install.uv: [playwright...]`), the runtime step in
# src/skills/deps.ts installs the `playwright` Python package into the venv and
# runs `python3 -m playwright install chromium` (idempotent — it reports
# "already installed" against the build pre-bake below). What that step CANNOT
# do is install the OS-level shared libraries Chromium needs (libglib-2.0.so.0,
# libnss3, ...): it runs unprivileged (agent uid). Without them a skill's
# `chromium.launch()` dies with "error while loading shared libraries:
# libglib-2.0.so.0: cannot open shared object file". Those system packages must
# be baked into the image, as root — which is what this block does.
#
# We add `playwright` to the skills-venv purely to reach its two build-time
# helpers:
#   * `playwright install-deps chromium` apt-installs the canonical Chromium
#     dependency set (system libs + rendering fonts like fonts-liberation /
#     fonts-unifont) that the Playwright project maintains per-distro, so we
#     track upstream instead of hand-pinning a package list that silently drifts
#     as Chromium's needs change.
#   * `playwright install chromium` pre-bakes the ~150 MB browser build into a
#     shared PLAYWRIGHT_BROWSERS_PATH (/opt/pw-browsers) so the first skill run
#     doesn't pay the download — and still works under network policies that
#     block the browser CDN at boot.
#
# The gateway spawns openclaw (and thus skills) with the container env, minus
# platform configuration (see src/openclaw/child-env.ts — image variables like
# this one pass through), so PLAYWRIGHT_BROWSERS_PATH below points a
# skill's own runtime Playwright at this baked build instead of the default
# $HOME/.cache/ms-playwright. /opt/pw-browsers is chowned to the agent uid so
# the build is usable without root; keeping it agent-writable also lets the
# agent download a matching build into the same dir in the rare case a skill
# installs a newer Playwright whose expected Chromium revision differs from the
# baked one (the system libs installed above stay valid across Chromium
# revisions, so that fallback never needs root).
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
# libatomic1 first: Playwright's bundled Node driver (1.65+) links against
# libatomic.so.1, which bookworm-slim doesn't ship, so `playwright install-deps`
# exits 127 before it can install anything. Also needed at runtime when a
# skill installs a newer Playwright into the venv.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libatomic1 \
 && /opt/skills-venv/bin/pip install --no-cache-dir 'playwright>=1.40' \
 && /opt/skills-venv/bin/python -m playwright install-deps chromium \
 && /opt/skills-venv/bin/python -m playwright install chromium \
 && rm -rf /var/lib/apt/lists/* \
 && chown -R agent:agent /opt/pw-browsers /opt/skills-venv

# --- Ollama binary for in-container LOCAL models -----------------------------
# Bake the `ollama` CLI/server so agents provisioned with LLM_PROVIDER=ollama
# can run a small model inside the container (no external API bill). We install
# ONLY the binary + its bundled CPU runner here — NO model weights. The multi-GB
# weights are pulled at RUNTIME, and ONLY for an agent actually set to a local
# model (see src/openclaw/ollama-process.ts → maybeStartOllama). An
# OpenAI/Anthropic/external-endpoint agent never starts ollama and never
# downloads a weight, so it pays only this one-time image cost.
#
# Uses Ollama's documented manual-install tarball (amd64 — Railway is amd64),
# extracted into /usr (→ /usr/bin/ollama + /usr/lib/ollama). Set the
# INSTALL_OLLAMA build arg to "false" to build a slimmer image with no local
# model support. OLLAMA_VERSION pins the release for reproducibility.
ARG INSTALL_OLLAMA=true
ARG OLLAMA_VERSION=0.5.7
RUN if [ "$INSTALL_OLLAMA" = "true" ]; then \
      set -eu; \
      arch="$(dpkg --print-architecture)"; \
      case "$arch" in \
        amd64) asset="ollama-linux-amd64.tgz" ;; \
        arm64) asset="ollama-linux-arm64.tgz" ;; \
        *) echo "unsupported arch for ollama: $arch" >&2; exit 1 ;; \
      esac; \
      curl -fsSL "https://github.com/ollama/ollama/releases/download/v${OLLAMA_VERSION}/${asset}" -o /tmp/ollama.tgz; \
      tar -C /usr -xzf /tmp/ollama.tgz; \
      rm -f /tmp/ollama.tgz; \
      ollama --version >/dev/null 2>&1 || true; \
    fi

# The prctl addon from the first stage. Root-owned and read-only to the agent
# uid, so nothing running as the agent can swap it for a no-op.
COPY --from=knox-prctl /build/knox_prctl.node /opt/knox-prctl/knox_prctl.node
RUN chmod 0755 /opt/knox-prctl && chmod 0644 /opt/knox-prctl/knox_prctl.node

# Drop runtime entrypoint last so iteration on it doesn't bust the npm layer.
COPY --chown=agent:agent entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# Per-user npm prefix so the agent can run `npm i -g <skill>` (clawhub
# installs, etc.) at runtime without root. The openclaw CLI itself was
# installed globally above (as root) and stays reachable via /usr/local/bin.
# Set this after all build-time `npm install -g` calls so they continue
# to land in /usr/local — only runtime installs use the user prefix.
ENV NPM_CONFIG_PREFIX=/home/agent/.npm-global \
    PATH=/home/agent/.npm-global/bin:/opt/skills-venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# Build-time npm ran as root with HOME=/home/agent, so the cache + any
# npm-touched dirs under /home/agent are root-owned. Reset ownership to
# the agent uid (and create the new global prefix dir while we're here)
# before dropping privileges, otherwise runtime `npm` hits EPERM.
RUN mkdir -p /home/agent/.npm-global \
 && chown -R agent:agent /home/agent

# NOTE: we deliberately do NOT `USER agent` here. Railway mounts the
# persistence volume root-owned + empty over OPENCLAW_STATE_DIR, and a
# non-root process can neither write to nor chown it. The container starts
# as root so entrypoint.sh can chown the mount, then drops to the agent uid
# via `gosu` before exec'ing Node. tini (PID 1) still reaps the openclaw
# grandchild on SIGTERM regardless of which uid runs the Node process.
# 8080: the shim (console HTTP/SSE contract). 3334: the voice-call plugin's
# webhook + realtime media stream, only listening for an agent with a phone
# (OPENCLAW_VOICE_CALL); its Railway voice domain must target 3334. Both bind
# 0.0.0.0. The gateway (18789) and the OpenRouter cost proxy (18790) are
# loopback-only.
EXPOSE 8080 3334

# Tini reaps the openclaw child cleanly when Railway sends SIGTERM.
ENTRYPOINT ["/usr/bin/tini", "--", "/app/entrypoint.sh"]
