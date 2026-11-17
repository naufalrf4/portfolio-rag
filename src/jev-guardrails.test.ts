import { describe, expect, test } from "bun:test";
import { DEFAULT_AGENT_CONFIG } from "./llm-config-service";
import { assessWithJev, readNoulProbability, redactDirectIdentifiers } from "./jev-guardrails";

describe("JEv guardrail response handling", () => {
  test("reads only valid Noul probabilities", () => {
    expect(readNoulProbability({ risk: { noul: 0.9 } }, "risk")).toBe(0.9);
    expect(readNoulProbability({ risk: { noul: 2 } }, "risk")).toBe(0);
    expect(readNoulProbability({}, "risk")).toBe(0);
  });

  test("redacts direct email and phone identifiers before sending state", () => {
    const redacted = redactDirectIdentifiers("Email me at user@example.com or call +1 (555) 222-1234");
    expect(redacted).not.toContain("user@example.com");
    expect(redacted).not.toContain("555");
    expect(redacted).toContain("[email]");
    expect(redacted).toContain("[phone]");
  });

  test("uses the Admin-provided key and sends redacted text to JEv", async () => {
    const originalFetch = globalThis.fetch;
    let authorization = "";
    let submittedState = "";
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      authorization = new Headers(init?.headers).get("Authorization") ?? "";
      const body = JSON.parse(String(init?.body)) as { state: string };
      submittedState = body.state;
      return new Response(JSON.stringify({
        answers: {
          blocked: { noul: 0.01 },
          portfolio_search: { noul: 0.95 },
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;

    try {
      const result = await assessWithJev(
        "Email me at user@example.com or call +1 (555) 222-1234",
        DEFAULT_AGENT_CONFIG,
        "admin-managed-jev-key",
      );
      expect(authorization).toBe("Bearer admin-managed-jev-key");
      expect(submittedState).not.toContain("user@example.com");
      expect(submittedState).not.toContain("555");
      expect(result.needsPortfolioSearch).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
