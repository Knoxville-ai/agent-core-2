import { describe, expect, it } from "vitest";

import type { AgentEnv } from "../env.js";
import { parseSessionModel, turnCapabilities } from "./session-model.js";

const env = {
  LLM_PROVIDER: "openrouter",
  LLM_MODEL: "qwen/qwen3.7-plus",
  LLM_BASE_URL: undefined,
} as unknown as AgentEnv;

describe("parseSessionModel", () => {
  it("is null with no reason when the body asks for nothing", () => {
    expect(parseSessionModel(undefined, env)).toEqual({ model: null });
    expect(parseSessionModel(null, env)).toEqual({ model: null });
  });

  it("builds the x-openclaw-model ref from the container's provider", () => {
    const { model } = parseSessionModel(
      { id: "anthropic/claude-opus-4", provider: "OpenRouter", base_url: null, multimodal: true, file_input: null },
      env,
    );
    expect(model).toEqual({
      id: "anthropic/claude-opus-4",
      provider: "openrouter",
      ref: "openrouter/anthropic/claude-opus-4",
      multimodal: true,
      fileInput: null,
    });
  });

  it("needs no override for the container's own model", () => {
    expect(parseSessionModel({ id: "qwen/qwen3.7-plus", provider: "openrouter" }, env)).toEqual({ model: null });
  });

  it("refuses another provider: the container's key wouldn't work", () => {
    expect(parseSessionModel({ id: "gpt-5", provider: "openai" }, env)).toEqual({ model: null, rejected: "provider" });
  });

  it("refuses another endpoint, ignoring a trailing slash and case", () => {
    const routed = { ...env, LLM_BASE_URL: "https://Gateway.example/v1" } as AgentEnv;
    expect(parseSessionModel({ id: "x/y", provider: "openrouter", base_url: null }, routed).rejected).toBe("endpoint");
    expect(parseSessionModel({ id: "x/y", provider: "openrouter", base_url: "https://gateway.example/v1/" }, routed).model?.id).toBe("x/y");
  });

  it("refuses a malformed value", () => {
    for (const raw of ["openrouter/x", [], {}, { id: "x" }, { provider: "openrouter" }, { id: 3, provider: "openrouter" }]) {
      expect(parseSessionModel(raw, env)).toEqual({ model: null, rejected: "malformed" });
    }
  });
});

describe("turnCapabilities", () => {
  it("uses the session model's catalog overrides, not the container's flags", () => {
    const withFlags = { ...env, LLM_MULTIMODAL: false, LLM_FILE_INPUT: false } as AgentEnv;
    const caps = turnCapabilities(withFlags, {
      id: "x/y",
      provider: "openrouter",
      ref: "openrouter/x/y",
      multimodal: true,
      fileInput: true,
    });
    expect(caps).toEqual({ multimodal: true, fileInput: true });
  });

  it("falls back to the container's model and flags with no session model", () => {
    const withFlags = { ...env, LLM_MULTIMODAL: true, LLM_FILE_INPUT: false } as AgentEnv;
    expect(turnCapabilities(withFlags, null)).toEqual({ multimodal: true, fileInput: false });
  });
});
