import type { RouterLaunch } from "../../services/AgentAuthRouter.js";
import { isSecretGatewayToken } from "../../services/gatewayServiceAuth.js";

const MAX_STDERR = 64 * 1024;

/** Redact before truncation and after joining chunks, which can split a token. */
export function claudeChildDiagnostics(
  route: RouterLaunch | undefined,
  env: NodeJS.ProcessEnv,
) {
  const gatewayKey =
    !route && env.YEP_CLAUDE_GATEWAY === "1"
      ? env.ANTHROPIC_AUTH_TOKEN
      : undefined;
  /** Whether this child holds a credential YA supplied. */
  const sensitive = Boolean(route) || isSecretGatewayToken(gatewayKey);
  const secrets = new Set<string>();
  function add(value: string | undefined) {
    if (!value?.trim()) return;
    secrets.add(value);
    secrets.add(JSON.stringify(value).slice(1, -1));
    try {
      secrets.add(encodeURIComponent(value));
    } catch {
      // An unpaired surrogate still has literal and JSON representations.
    }
  }
  if (sensitive) add(gatewayKey);
  if (route) {
    add(route.token);
    const endpoints = [
      route.baseUrl,
      route.modelCatalogUrl,
      env.ANTHROPIC_BASE_URL,
    ];
    for (const endpoint of endpoints) {
      if (!endpoint) continue;
      add(endpoint);
      try {
        const url = new URL(endpoint);
        add(url.origin);
        add(url.host);
      } catch {
        // Keep the literal value even if the inherited endpoint is malformed.
      }
    }
    add(env.ANTHROPIC_AUTH_TOKEN);
    add(env.ANTHROPIC_API_KEY);
    add(env.CLAUDE_CODE_OAUTH_TOKEN);
    add(env.ANTHROPIC_CUSTOM_HEADERS);
    for (const line of env.ANTHROPIC_CUSTOM_HEADERS?.split(/\r?\n/) ?? []) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const value = line.slice(colon + 1).trim();
      add(value);
      add(/^(?:Bearer|Basic)\s+(.+)$/i.exec(value)?.[1]);
    }
  }

  const values = [...secrets].sort((left, right) => right.length - left.length);
  const redact = (message: string): string => {
    if (sensitive) {
      message = message.replace(
        /(\b(?:authorization|x-api-key|x-aar-gateway-token)["']?\s*[:=]\s*)[^\r\n]*/gi,
        "$1[redacted]",
      );
    }
    for (const value of values)
      message = message.replaceAll(value, "[redacted]");
    return message;
  };
  let stderr = "";
  let overflowed = false;
  return {
    sensitive,
    redact,
    append(chunk: string) {
      if (!sensitive) {
        stderr = (stderr + chunk).slice(-4000);
        return;
      }
      if (overflowed) return;
      if (stderr.length + chunk.length > MAX_STDERR) {
        // A clipped value can no longer be matched reliably.
        overflowed = true;
        stderr = "";
      } else {
        stderr += chunk;
      }
    },
    tail() {
      if (overflowed) return "[Claude stderr exceeded diagnostic limit]";
      return redact(stderr).trim().slice(-4000) || undefined;
    },
  };
}
