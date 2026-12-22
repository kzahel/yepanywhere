import { expect, it } from "vitest";
import { claudeChildDiagnostics } from "../../../src/sdk/providers/claude-child-diagnostics.js";
import { claudeGatewayAuthEnvironment } from "../../../src/services/gatewayServiceAuth.js";

it("keeps routed startup errors while redacting split and escaped values", () => {
  const token = "synthetic-router-secret";
  const baseUrl = "https://router.invalid/router/base";
  const header = 'header "canary"';
  const diagnostics = claudeChildDiagnostics(
    { bindingId: "binding", accountId: "account", token, baseUrl },
    {
      ANTHROPIC_CUSTOM_HEADERS: `x-aar-gateway-token: ${token}\nX-Custom: ${header}`,
    },
  );
  diagnostics.append(
    `Invalid JSON provided to --settings\ntoken=${token.slice(0, 9)}`,
  );
  diagnostics.append(`${token.slice(9)}\nendpoint=${baseUrl}/messages`);
  diagnostics.append(`\norigin=${encodeURIComponent(new URL(baseUrl).origin)}`);
  diagnostics.append(`\nheader=${JSON.stringify(header)}`);
  expect(diagnostics.tail()).toBe(
    'Invalid JSON provided to --settings\ntoken=[redacted]\nendpoint=[redacted]/messages\norigin=[redacted]\nheader="[redacted]"',
  );
});

it("does not publish a clipped routed diagnostic", () => {
  const diagnostics = claudeChildDiagnostics(
    {
      bindingId: "binding",
      accountId: "account",
      token: "private-token",
      baseUrl: "https://router.invalid",
    },
    {},
  );
  diagnostics.append("x".repeat(65_530) + "private");
  diagnostics.append("-token");
  expect(diagnostics.tail()).toBe("[Claude stderr exceeded diagnostic limit]");
});

it("redacts a gateway key but not the placeholder sent without one", () => {
  const launch = (apiKey?: string) =>
    claudeChildDiagnostics(undefined, {
      YEP_CLAUDE_GATEWAY: "1",
      ...claudeGatewayAuthEnvironment(apiKey ? { apiKey } : {}),
    });
  const keyed = launch("sk-gateway");
  expect(keyed.sensitive).toBe(true);
  keyed.append("401 for sk-gate");
  keyed.append("way");
  expect(keyed.tail()).toBe("401 for [redacted]");

  const open = launch();
  expect(open.sensitive).toBe(false);
  open.append("a dummy failure");
  expect(open.tail()).toBe("a dummy failure");

  // The same text is a secret once a user configures it.
  const same = launch("dummy");
  expect(same.sensitive).toBe(true);
  same.append("refused dummy");
  expect(same.tail()).toBe("refused [redacted]");
});
