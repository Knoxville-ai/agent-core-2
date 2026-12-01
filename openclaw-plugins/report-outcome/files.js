// Files an agent hands to a person (console migration 0307), split out from
// index.js so it can be unit-tested without the OpenClaw SDK.
//
// Three platform tools carry files: send_email, send_customer_email and
// attach_to_reply. The model names files in its workspace as
// `attachment_paths`; this module reads them and adds their bytes as
// `attachments: [{ filename, mime_type, content_base64 }]`, the same way
// publish_artifact's `file_path` is swapped for the page (artifact.js). The
// model never types base64 and the console never sees a container path.
//
// Before this, none of those tools could carry a file at all: an agent asked
// to "email me the mockup" sent "Attached is the proof" with nothing attached,
// and "send it here" produced "Here's the proof:" and nothing after it.

import { realpath, stat, readFile } from "node:fs/promises";
import { basename, extname, join, sep } from "node:path";
import { homedir } from "node:os";

import { resolveInside, workspaceDir } from "./artifact.js";

/** The platform tools that take `attachment_paths`. Same namespacing rules as outcome.js. */
const FILE_TOOL_SUFFIX = /(^|[.:/]|__)(send_email|send_customer_email|attach_to_reply)$/;

/** Mirrors MAX_AGENT_FILES / MAX_AGENT_FILE_BYTES in the console (src/lib/agent-files/policy.ts). */
export const MAX_FILES = 5;
export const MAX_TOTAL_BYTES = 3_000_000;

/** The types the console accepts, by extension. Anything else is refused here, before it is read. */
export const MIME_BY_EXTENSION = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** True when `toolName` takes `attachment_paths` (bare or prefixed). */
export function isFileTool(toolName) {
  return typeof toolName === "string" && FILE_TOOL_SUFFIX.test(toolName);
}

/**
 * The folders a file may come from: the workspace, and the jobs folder beside
 * it, where skills put their output (e.g. jobs/RFD2823/). Not the rest of the
 * state dir, which holds the agent's config and session transcripts.
 */
export function fileRoots(env = process.env) {
  const state = env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw");
  return [workspaceDir(env), join(state, "jobs")];
}

/** The absolute path `filePath` names inside one of `roots`, or null. Relative paths are workspace-relative. */
function resolveInRoots(filePath, roots) {
  for (const root of roots) {
    const abs = resolveInside(filePath, root);
    if (abs) return { abs, root };
  }
  return null;
}

/**
 * Read the files a call names. Returns `{ attachments }` or `{ error }` with a
 * sentence the model can act on. All or nothing.
 */
export async function readAttachmentFiles(paths, roots, fs = { realpath, stat, readFile }) {
  if (!Array.isArray(paths) || paths.length === 0) return { attachments: [] };
  if (paths.length > MAX_FILES) {
    return { error: `Attach at most ${MAX_FILES} files per call; got ${paths.length}.` };
  }
  const where = roots.join(" or ");
  const checked = [];
  let total = 0;
  for (const filePath of paths) {
    const found = typeof filePath === "string" ? resolveInRoots(filePath, roots) : null;
    if (!found) {
      return { error: `Can't attach ${filePath}: files must be inside ${where}. Nothing was sent.` };
    }
    const mime = MIME_BY_EXTENSION[extname(found.abs).toLowerCase()];
    if (!mime) {
      return {
        error:
          `Can't attach ${filePath}: only PNG, JPEG, GIF, WebP, PDF, TXT, CSV, JSON, ZIP, ` +
          `DOCX, XLSX and PPTX files can be sent. Nothing was sent.`,
      };
    }
    let real;
    let realRoot;
    try {
      [real, realRoot] = await Promise.all([fs.realpath(found.abs), fs.realpath(found.root)]);
    } catch {
      return { error: `No file at ${filePath}. Nothing was sent.` };
    }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      return { error: `Can't attach ${filePath}: it links outside ${found.root}. Nothing was sent.` };
    }
    let info;
    try {
      info = await fs.stat(real);
    } catch {
      return { error: `No file at ${filePath}. Nothing was sent.` };
    }
    if (!info.isFile()) return { error: `${filePath} is not a file. Nothing was sent.` };
    if (info.size === 0) return { error: `${filePath} is empty. Nothing was sent.` };
    total += info.size;
    if (total > MAX_TOTAL_BYTES) {
      return {
        error:
          `The files come to more than ${MAX_TOTAL_BYTES / 1_000_000} MB. Make them smaller ` +
          `(save an image as a JPEG, or scale it down) and try again. Nothing was sent.`,
      };
    }
    checked.push({ real, filename: basename(found.abs), mime });
  }
  const attachments = [];
  for (const file of checked) {
    const bytes = await fs.readFile(file.real);
    attachments.push({
      filename: file.filename,
      mime_type: file.mime,
      content_base64: Buffer.from(bytes).toString("base64"),
    });
  }
  return { attachments };
}

/**
 * The call's params with the named files added as `attachments`, or null when
 * there is nothing to add (no paths). The runtime is authoritative: any
 * `attachments` the model wrote itself are replaced. On a read error, `error`
 * says why and the call should be blocked. The input object is never mutated.
 */
export async function inlineAttachmentFiles(params, roots, fs) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return null;
  const paths = params.attachment_paths;
  if (!Array.isArray(paths) || paths.length === 0) {
    if (params.attachments === undefined) return null;
    // Files the model typed itself are never sent: only the runtime reads files.
    const { attachments: _dropped, ...rest } = params;
    return { params: rest };
  }
  const read = await readAttachmentFiles(paths, roots, fs);
  if ("error" in read) return { params: null, error: read.error };
  return { params: { ...params, attachments: read.attachments } };
}
