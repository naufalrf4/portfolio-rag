import { describe, expect, test } from "bun:test";
import { readNoulProbability, redactDirectIdentifiers } from "./jev-guardrails";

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
});
