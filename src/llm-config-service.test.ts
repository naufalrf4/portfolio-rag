import { describe, expect, it } from "bun:test";
import {
  DEFAULT_AGENT_CONFIG,
  resolveAgentConfig,
  resolveLlmConfig,
  readAdminLlmConfig,
  type AgentConfig,
} from "./llm-config-service";
import { RagServiceError } from "./errors";

const disabledBookingConfig: AgentConfig = {
  ...DEFAULT_AGENT_CONFIG,
  enabledTools: DEFAULT_AGENT_CONFIG.enabledTools.filter((tool) => tool !== "booking"),
};

function adminResponse(agentConfig: unknown) {
  return {
    main: { provider: "openai-compatible", baseUrl: "https://llm.example.test", apiKey: "test", model: "test" },
    fallback: null,
    embedding: { provider: "openai-compatible", baseUrl: "https://llm.example.test", apiKey: "test", model: "test" },
    embeddingDimension: 1536,
    agentConfig: agentConfig as AgentConfig,
  };
}

describe("resolveLlmConfig", () => {
  it("preserves the configured model and rejects production fallback on malformed data or an outage", async () => {
    const data = adminResponse(disabledBookingConfig);
    const saved = await resolveLlmConfig(async () => data, true);
    expect(saved.embedding.model).toBe(data.embedding.model);
    for (const broken of [{ main: {} }, { embedding: {} }, { fallback: "bad" }]) {
      await expect(resolveLlmConfig(
        async () => readAdminLlmConfig({ success: true, data: { ...data, ...broken } }), true,
      )).rejects.toMatchObject({ code: "ADMIN_LLM_CONFIG_ERROR" });
    }
    await expect(resolveLlmConfig(async () => { throw new Error("offline"); }, true))
      .rejects.toMatchObject({ code: "ADMIN_LLM_CONFIG_UNAVAILABLE", statusCode: 503 });
  });

  it("only permits production provider fallback for explicit initial setup, even with an environment key", () => {
    const result = Bun.spawnSync({
      cmd: [process.execPath, "--no-env-file", "-e", `
        import { readAdminLlmConfig, resolveLlmConfig } from "./llm-config-service";
        const load = (data) => async () => readAdminLlmConfig({success:true, data});
        const invalid = await resolveLlmConfig(load({})).catch(error => error.code);
        const setup = await resolveLlmConfig(load(null));
        const dev = await resolveLlmConfig(load({}), false);
        console.log(JSON.stringify([invalid, setup.embedding.model, dev.embedding.model]));
      `],
      cwd: import.meta.dir,
      env: { APP_ENV: "production", OPENAI_API_KEY: "test", EMBEDDING_MODEL: "fixture" },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain('["ADMIN_LLM_CONFIG_ERROR","fixture","fixture"]');
    const logs = result.stdout.toString() + result.stderr.toString();
    expect(logs).toContain("Invalid Admin LLM config response.");
    expect(logs).toContain("Admin LLM config is not available.");
  });
});

describe("resolveAgentConfig", () => {
  it("only treats an explicit successful null response as first-time setup", async () => {
    for (const payload of [{}, { success: true, data: {} }, { success: false, data: null }]) {
      await expect(resolveAgentConfig(async () => readAdminLlmConfig(payload), true))
        .rejects.toMatchObject({ code: "ADMIN_LLM_CONFIG_ERROR" });
    }
    expect(await resolveAgentConfig(
      async () => readAdminLlmConfig({ success: true, data: null }), true,
    )).toEqual(DEFAULT_AGENT_CONFIG);
  });

  it("rejects incomplete provider slots before caching the Admin response", () => {
    const config = adminResponse(disabledBookingConfig);
    for (const broken of [
      { main: {} }, { embedding: "ok" }, { fallback: [] },
      { main: { ...config.main, model: "" } }, { embedding: { ...config.embedding, apiKey: null } },
      { main: { ...config.main, provider: "unknown" } }, { embeddingDimension: 0 },
    ]) {
      expect(() => readAdminLlmConfig({ success: true, data: { ...config, ...broken } }))
        .toThrow("Invalid Admin LLM config");
    }
    const gemini = { ...config.main, provider: "gemini", baseUrl: "" };
    expect(readAdminLlmConfig({ success: true, data: { ...config, main: gemini } }).main).toEqual(gemini);
  });

  it("keeps Admin tool restrictions when loading a valid saved configuration", async () => {
    const result = await resolveAgentConfig(
      async () => readAdminLlmConfig({ success: true, data: adminResponse(disabledBookingConfig) }),
      true,
    );

    expect(result.enabledTools).not.toContain("booking");
  });

  it("fails closed in production when the Admin configuration cannot be read", async () => {
    const unavailable = new RagServiceError("Admin API unavailable", "ADMIN_LLM_CONFIG_ERROR", 502);

    await expect(
      resolveAgentConfig(async () => Promise.reject(unavailable), true)
    ).rejects.toBe(unavailable);
  });

  it("preserves defaults for a not-yet-created configuration and local development fallback", async () => {
    const missing = new RagServiceError("No LLM config found", "ADMIN_LLM_CONFIG_NOT_FOUND", 502);

    expect(await resolveAgentConfig(async () => Promise.reject(missing), true)).toEqual(
      DEFAULT_AGENT_CONFIG
    );
    expect(
      await resolveAgentConfig(async () => Promise.reject(new Error("offline")), false)
    ).toEqual(DEFAULT_AGENT_CONFIG);
  });

  it("rejects an invalid saved tool list in production instead of re-enabling defaults", async () => {
    const invalid = { ...disabledBookingConfig, enabledTools: ["booking", "unknown"] };

    await expect(
      resolveAgentConfig(async () => adminResponse(invalid), true)
    ).rejects.toMatchObject({ code: "ADMIN_AGENT_CONFIG_INVALID", statusCode: 502 });
  });
});
