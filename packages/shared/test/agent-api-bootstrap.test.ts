import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  agentApiBootstrapInstructions,
  agentApiCommandInstructions,
  findAgentApiBootstrapInstructions,
  stripAgentApiBootstrapPrefix,
} from "../src/agent-api-bootstrap.js";

/** Git on Windows can check the fixtures out with CRLF line endings. */
const fixture = (name: string) =>
  readFileSync(
    new URL(`./fixtures/agent-api-bootstrap-${name}.txt`, import.meta.url),
    "utf8",
  )
    .replace(/\r\n/g, "\n")
    .trimEnd();
const previous = fixture("2026-11-01");
const legacy = fixture("legacy");
const december = ["command", "http"].flatMap((variant) =>
  ["posix", "windows"].map((shell) =>
    fixture(`2026-12-27-${variant}-${shell}`),
  ),
);
describe("exact historical API bootstrap presentation", () => {
  it("preserves actual user prose, whitespace and headings after the old injected prefix", () => {
    const task =
      "  Fix this.\n\n[Yep Anywhere API]\nThis heading is part of my request.  ";
    expect(stripAgentApiBootstrapPrefix(`${legacy}\n\n${task}`)).toBe(task);
    expect(stripAgentApiBootstrapPrefix(`${previous}\n\n${task}`)).toBe(task);
    expect(
      stripAgentApiBootstrapPrefix(
        `${agentApiBootstrapInstructions(false)}\n\n${task}`,
      ),
    ).toBe(task);
    for (const shipped of december) {
      expect(stripAgentApiBootstrapPrefix(`${shipped}\n\n${task}`)).toBe(task);
      expect(findAgentApiBootstrapInstructions(`Rules\n\n${shipped}`)).toBe(
        shipped,
      );
    }
    for (const windows of [false, true]) {
      const command = agentApiCommandInstructions(windows);
      expect(stripAgentApiBootstrapPrefix(`${command}\n\n${task}`)).toBe(task);
      expect(findAgentApiBootstrapInstructions(`Rules\n\n${command}`)).toBe(
        command,
      );
    }
  });
  it("keeps the introduction short without dropping its authority rules", () => {
    for (const windows of [false, true]) {
      const variants = [
        { text: agentApiCommandInstructions(windows), authority: "status" },
        { text: agentApiBootstrapInstructions(windows), authority: "/v0/me" },
      ];
      for (const { text, authority } of variants) {
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(850);
        for (const rule of [
          `Determine current launch authority from ${authority}`,
          "Acceptance is not delivery or completion",
          "Never copy peer credentials, guess a port",
          "/v0/help",
        ])
          expect(text).toContain(rule);
      }
    }
  });
  it("keeps partial, quoted and user-authored lookalikes intact", () => {
    for (const text of [
      "[Yep Anywhere API]\nMy own request",
      legacy,
      `${legacy}\nMy own request`,
      `Please inspect this:\n\n${legacy}\n\nDo not remove it.`,
      legacy.replace("Inspect your owning", "Inspect my owning") + "\n\nTask",
    ]) {
      expect(stripAgentApiBootstrapPrefix(text)).toBe(text);
    }
  });
});
