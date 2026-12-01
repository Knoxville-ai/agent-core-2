import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MAX_FILES, MAX_TOTAL_BYTES, fileRoots, inlineAttachmentFiles, isFileTool } from "./files.js";

describe("isFileTool", () => {
  it("matches the three file-carrying tools, bare and prefixed", () => {
    for (const name of [
      "send_email",
      "send_customer_email",
      "attach_to_reply",
      "knoxville_platform__send_email",
      "knoxville_platform.send_customer_email",
      "knoxville_platform:attach_to_reply",
    ]) {
      expect(isFileTool(name), name).toBe(true);
    }
  });

  it("does not match its neighbours", () => {
    for (const name of ["publish_artifact", "resend_email", "attach_to_replies", "send_message", null]) {
      expect(isFileTool(name), String(name)).toBe(false);
    }
  });
});

describe("fileRoots", () => {
  it("is the workspace and the jobs folder, not the whole state dir", () => {
    expect(fileRoots({ OPENCLAW_STATE_DIR: "/state" })).toEqual(["/state/workspace", "/state/jobs"]);
  });
});

describe("inlineAttachmentFiles", () => {
  let state;
  let roots;

  beforeAll(async () => {
    state = await mkdtemp(join(tmpdir(), "knox-files-"));
    roots = fileRoots({ OPENCLAW_STATE_DIR: state });
    await mkdir(join(state, "workspace", "out"), { recursive: true });
    await mkdir(join(state, "jobs", "RFD2823"), { recursive: true });
    await writeFile(join(state, "workspace", "out", "report.pdf"), "%PDF-1.7");
    await writeFile(join(state, "jobs", "RFD2823", "proof.png"), "png-bytes");
    await writeFile(join(state, "jobs", "RFD2823", "page.html"), "<script>");
    await writeFile(join(state, "jobs", "RFD2823", "empty.png"), "");
    await writeFile(join(state, "openclaw.json"), '{"secret":1}');
    await symlink(join(state, "openclaw.json"), join(state, "workspace", "config.json"));
  });

  afterAll(async () => {
    await rm(state, { recursive: true, force: true });
  });

  it("leaves a call with no paths alone", async () => {
    expect(await inlineAttachmentFiles({ to: "a@b.c", subject: "s", body: "b" }, roots)).toBeNull();
  });

  it("drops attachments the model typed itself", async () => {
    const r = await inlineAttachmentFiles(
      { subject: "s", attachments: [{ filename: "x.png", mime_type: "image/png", content_base64: "eA==" }] },
      roots,
    );
    expect(r.params).toEqual({ subject: "s" });
  });

  it("reads workspace-relative and jobs-folder files", async () => {
    const r = await inlineAttachmentFiles(
      {
        subject: "s",
        attachment_paths: ["out/report.pdf", join(state, "jobs", "RFD2823", "proof.png")],
        attachments: [{ filename: "fake.png", mime_type: "image/png", content_base64: "eA==" }],
      },
      roots,
    );
    expect(r.error).toBeUndefined();
    expect(r.params.subject).toBe("s");
    expect(r.params.attachments).toEqual([
      { filename: "report.pdf", mime_type: "application/pdf", content_base64: Buffer.from("%PDF-1.7").toString("base64") },
      { filename: "proof.png", mime_type: "image/png", content_base64: Buffer.from("png-bytes").toString("base64") },
    ]);
  });

  it("does not mutate its input", async () => {
    const params = { attachment_paths: ["out/report.pdf"] };
    await inlineAttachmentFiles(params, roots);
    expect(params).toEqual({ attachment_paths: ["out/report.pdf"] });
  });

  it("refuses paths outside the roots", async () => {
    for (const path of [join(state, "openclaw.json"), "../openclaw.json", "/etc/passwd"]) {
      const r = await inlineAttachmentFiles({ attachment_paths: [path] }, roots);
      expect(r.params, path).toBeNull();
      expect(r.error, path).toMatch(/must be inside/);
    }
  });

  it("refuses a symlink that leads out of the workspace", async () => {
    const r = await inlineAttachmentFiles({ attachment_paths: ["config.json"] }, roots);
    expect(r.error).toMatch(/links outside/);
  });

  it("refuses types the platform won't send, before reading them", async () => {
    const r = await inlineAttachmentFiles({ attachment_paths: [join(state, "jobs", "RFD2823", "page.html")] }, roots);
    expect(r.error).toMatch(/only PNG/);
  });

  it("refuses missing and empty files", async () => {
    expect((await inlineAttachmentFiles({ attachment_paths: ["out/nope.pdf"] }, roots)).error).toMatch(/No file/);
    const empty = join(state, "jobs", "RFD2823", "empty.png");
    expect((await inlineAttachmentFiles({ attachment_paths: [empty] }, roots)).error).toMatch(/empty/);
  });

  it("is all or nothing", async () => {
    const r = await inlineAttachmentFiles({ attachment_paths: ["out/report.pdf", "out/nope.pdf"] }, roots);
    expect(r.params).toBeNull();
  });

  it("caps the count and the total size", async () => {
    const many = Array(MAX_FILES + 1).fill("out/report.pdf");
    expect((await inlineAttachmentFiles({ attachment_paths: many }, roots)).error).toMatch(/at most/);

    await writeFile(join(state, "workspace", "big.zip"), Buffer.alloc(MAX_TOTAL_BYTES + 1));
    const r = await inlineAttachmentFiles({ attachment_paths: ["big.zip"] }, roots);
    expect(r.error).toMatch(/JPEG/);
  });
});
