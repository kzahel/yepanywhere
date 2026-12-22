import { lstatSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { RouterEndpoint } from "./agent-auth-router-connection.js";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AgentAuthRouterIssueCode,
  AgentAuthRouterLimitReset,
  AgentAuthRouterLimitResets,
} from "@yep-anywhere/shared/agent-auth-router";

export class RouterUnavailable extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: AgentAuthRouterIssueCode = "operation-rejected",
    /** AAR refused because the account's login expired or was cleared. */
    readonly loginRequired = false,
  ) {
    super(message);
  }
}
/** The router explicitly refused commit because its pool evidence changed. */
export class RouterPoolEvidenceChanged extends RouterUnavailable {}

/** The new pin is already saved when shutdown fails. */
export class RouterSwitchShutdownFailed extends RouterUnavailable {}

/**
 * A refusal from the launch's router step, which precedes any provider
 * start. Creation records it as a known failure, not uncertain delivery.
 */
export class RouterRefusedBeforeProvider extends RouterUnavailable {
  constructor(
    /** The refusal as raised, so callers can keep its classification. */
    readonly refusal: RouterUnavailable,
  ) {
    super(refusal.status, refusal.message, refusal.code, refusal.loginRequired);
  }
}
/** The account itself is fine; only its owner can restore its login. */
export function routerLoginRequired(accountName?: string): RouterUnavailable {
  return new RouterUnavailable(
    409,
    `The pinned router account${accountName ? ` (${accountName})` : ""} needs to sign in again: its login in AAR expired or was cleared. Sign that account in again in AAR, then retry. This session's pin will not change.`,
    "account-unavailable",
    true,
  );
}
/**
 * AAR's owner has left an experimental provider off. Only they can turn it on,
 * and a routed session keeps its pin meanwhile.
 */
export function routerProviderDisabled(provider: string): RouterUnavailable {
  const name = provider === "antigravity" ? "Antigravity" : "This provider's";
  return new RouterUnavailable(
    409,
    `${name} routing is turned off in AAR. The router owner can turn it on in AAR Settings; then retry. Routed sessions keep their pins.`,
    "unsupported",
  );
}
/** AAR's own default control socket, used when the owner names none. */
export function defaultRouterSocket(): string {
  return join(homedir(), ".agent-auth-router", "control.sock");
}

export function validateRouterSocket(socketPath: string): void {
  if (process.platform === "win32")
    throw new RouterUnavailable(
      409,
      "Local router requires macOS or Linux",
      "unsupported",
    );
  for (const [path, socket] of [
    [dirname(socketPath), false],
    [socketPath, true],
  ] as const) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(path);
    } catch {
      throw routerOffline();
    }
    if (
      st.isSymbolicLink() ||
      (socket ? !st.isSocket() : !st.isDirectory()) ||
      st.uid !== process.getuid?.() ||
      st.mode & 0o077
    )
      throw new RouterUnavailable(
        409,
        "Router socket must be private and owned by the YA server user. Fix its ownership and permissions, then retry.",
        "unsafe-socket",
      );
  }
}
export function routerOffline() {
  return new RouterUnavailable(
    503,
    "Router unavailable. Start AAR on the YA server and check its socket in Settings → Providers, then retry. This session will keep its pinned account.",
    "unavailable",
  );
}
/**
 * Only 4xx policy refusals are the router's own decisions; 5xx bodies may
 * describe upstream failures and stay generic. Accepted reasons are short
 * plain text, so they cannot carry tokens, paths or markup.
 */
function rejectionReason(
  status: number | undefined,
  body: Buffer,
): string | undefined {
  if (!status || status < 400 || status >= 500) return undefined;
  try {
    const { error } = JSON.parse(body.toString()) as { error?: unknown };
    if (
      typeof error === "string" &&
      /^[A-Za-z][A-Za-z ,;:'()-]{0,159}$/.test(error)
    )
      return error;
  } catch {
    /* Generic message below. */
  }
  return undefined;
}
/** AAR 2026-11 refuses a lapsed or cleared login with a 409 code. */
function rejectedForLogin(status: number | undefined, body: Buffer): boolean {
  if (status !== 409) return false;
  try {
    const { code } = JSON.parse(body.toString()) as { code?: unknown };
    return code === "login_required" || code === "not_enrolled";
  } catch {
    return false;
  }
}
/**
 * AAR `credits-v1` refuses a pool session with `credits_required` when the
 * only accounts it could use would spend paid Codex credits. Returns the
 * reported balances, or undefined for any other refusal.
 */
function creditBalances(
  status: number | undefined,
  body: Buffer,
): string[] | undefined {
  if (status !== 409) return undefined;
  try {
    const { code, creditAccounts } = JSON.parse(body.toString()) as {
      code?: unknown;
      creditAccounts?: unknown;
    };
    if (code !== "credits_required") return undefined;
    return (Array.isArray(creditAccounts) ? creditAccounts : [])
      .slice(0, 8)
      .map((a) => (a as { creditBalance?: unknown } | null)?.creditBalance)
      .filter(
        (b): b is string =>
          typeof b === "string" && /^-?\d{1,15}(\.\d{1,12})?$/.test(b),
      );
  } catch {
    return undefined;
  }
}
/** The refusal a session can overcome by starting again with credits allowed. */
export function routerCreditsRequired(balances: string[]): RouterUnavailable {
  const balance = balances.length
    ? ` (balance ${balances.map((b) => String(Math.floor(Number(b)))).join(", ")})`
    : "";
  return new RouterUnavailable(
    409,
    `Included usage is used up on every account this session could use, but Codex credits are available${balance}. To spend them, create the session again with routerAllowCredits: true (YA v0 API, Codex pool sessions). No account was substituted.`,
    "credits-required",
  );
}
/** AAR 2026-11 refuses an experimental provider its owner left off with a 409 code. */
function disabledProvider(
  status: number | undefined,
  body: Buffer,
): string | undefined {
  if (status !== 409) return undefined;
  try {
    const { code, provider } = JSON.parse(body.toString()) as {
      code?: unknown;
      provider?: unknown;
    };
    return code === "provider_disabled" && typeof provider === "string"
      ? provider
      : undefined;
  } catch {
    return undefined;
  }
}
export function hostedRouterOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RouterUnavailable(
      400,
      "Enter a valid HTTPS router URL",
      "invalid-url",
    );
  }
  if (
    value.length > 2048 ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new RouterUnavailable(
      400,
      "Use a bare HTTPS router URL without credentials, a path, query or fragment",
      "invalid-url",
    );
  return url.origin;
}
export function routerTransportFailure(
  endpoint: RouterEndpoint,
  error?: Error & { code?: string },
) {
  if (typeof endpoint === "string") return routerOffline();
  const host = new URL(endpoint.origin).host;
  if (
    error?.code &&
    /CERT|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(
      error.code,
    )
  )
    return new RouterUnavailable(
      503,
      `The certificate for ${host} could not be verified. Check its hostname, validity and certificate chain.`,
      "certificate-invalid",
    );
  return new RouterUnavailable(
    503,
    `Can't reach ${host}. Check the router and retry. Sessions keep their pinned accounts.`,
    "unavailable",
  );
}
/** Neither transport follows redirects or changes credential surfaces. */
export async function routerRequest<T>(
  endpoint: RouterEndpoint,
  path: string,
  credential?: string,
  body?: object,
  {
    timeoutMs = 20_000,
    maxBytes = 1024 * 1024,
  }: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<T> {
  if (typeof endpoint === "string") validateRouterSocket(endpoint);
  else hostedRouterOrigin(endpoint.origin);
  return new Promise<T>((resolveResult, reject) => {
    const remote =
      typeof endpoint !== "string" ? new URL(endpoint.origin) : undefined;
    const request = (remote ? https : http).request(
      {
        ...(remote
          ? {
              hostname: remote.hostname.replace(/^\[|\]$/g, ""),
              port: remote.port || 443,
              protocol: "https:",
              rejectUnauthorized: true,
            }
          : { socketPath: endpoint as string }),
        path: remote ? `/control${path}` : path,
        method: body ? "POST" : "GET",
        headers: {
          host: remote?.host ?? "localhost",
          "content-type": "application/json",
          ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        },
      },
      (response) => {
        let size = 0;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes)
            response.destroy(new Error("oversized response"));
          else chunks.push(chunk);
        });
        response.on("error", () => reject(routerTransportFailure(endpoint)));
        response.on("end", () => {
          if (response.statusCode !== 200) {
            if (rejectedForLogin(response.statusCode, Buffer.concat(chunks)))
              return reject(routerLoginRequired());
            const turnedOff = disabledProvider(
              response.statusCode,
              Buffer.concat(chunks),
            );
            if (turnedOff) return reject(routerProviderDisabled(turnedOff));
            const balances = creditBalances(
              response.statusCode,
              Buffer.concat(chunks),
            );
            if (balances) return reject(routerCreditsRequired(balances));
            const reason = rejectionReason(
              response.statusCode,
              Buffer.concat(chunks),
            );
            const Refusal =
              path === "/v1/bindings/commit" &&
              response.statusCode === 409 &&
              reason ===
                "pool evidence changed; refresh and start a new session"
                ? RouterPoolEvidenceChanged
                : RouterUnavailable;
            return reject(
              new Refusal(
                response.statusCode ?? 503,
                response.statusCode === 401
                  ? "Router connection revoked. Finish disconnecting in Settings → Providers, then reconnect for new sessions. Existing sessions cannot adopt a new pairing."
                  : `Router rejected the operation${reason ? ` (${reason})` : ""}. Check the pinned account and model in Settings → Providers, then retry. No account was substituted.`,
                response.statusCode === 401
                  ? "revoked"
                  : response.statusCode === 403 &&
                      pendingPairing(Buffer.concat(chunks))
                    ? "pairing-pending"
                    : "operation-rejected",
              ),
            );
          }
          try {
            resolveResult(JSON.parse(Buffer.concat(chunks).toString()) as T);
          } catch {
            reject(
              new RouterUnavailable(
                502,
                "Invalid router response. Check the AAR version and retry.",
                "protocol-mismatch",
              ),
            );
          }
        });
      },
    );
    const timer = setTimeout(
      () => request.destroy(new Error("deadline")),
      timeoutMs,
    );
    request.on("close", () => clearTimeout(timer));
    request.on("error", (error) =>
      reject(routerTransportFailure(endpoint, error)),
    );
    request.end(body ? JSON.stringify(body) : undefined);
  });
}

function sanitizeLimitResets(
  value: unknown,
): AgentAuthRouterLimitResets | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.observedAt !== "string") return undefined;
  const resets: AgentAuthRouterLimitReset[] = [];
  if (Array.isArray(raw.resets)) {
    for (const item of raw.resets.slice(0, 64)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      if (typeof row.available !== "number" || !Number.isFinite(row.available))
        continue;
      resets.push({
        label:
          typeof row.label === "string"
            ? row.label.slice(0, 120)
            : row.label === null
              ? null
              : null,
        available: row.available,
        total:
          typeof row.total === "number" && Number.isFinite(row.total)
            ? row.total
            : null,
        expiresAt:
          typeof row.expiresAt === "string" ? row.expiresAt.slice(0, 64) : null,
        usableNow: typeof row.usableNow === "boolean" ? row.usableNow : null,
      });
    }
  }
  return {
    observedAt: raw.observedAt.slice(0, 64),
    available:
      typeof raw.available === "number" && Number.isFinite(raw.available)
        ? raw.available
        : null,
    resets,
    ...(typeof raw.error === "string" && raw.error.length > 0
      ? { error: raw.error.slice(0, 200) }
      : {}),
  };
}

/**
 * Normalize AAR `/v1/overview` account entries: strip filesystem path fields
 * (`home`, `credentialStore`) while safely passing through `loginExpiresAt`
 * and `quota.limitResets`.
 */
export function sanitizeRouterOverview<T>(overview: T): T {
  if (!overview || typeof overview !== "object" || Array.isArray(overview))
    return overview;
  const record = overview as Record<string, unknown>;
  if (!Array.isArray(record.accounts)) return overview;
  return {
    ...record,
    accounts: record.accounts.map((entry: unknown) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry))
        return entry;
      const {
        home: _home,
        credentialStore: _credentialStore,
        loginExpiresAt,
        quota,
        ...rest
      } = entry as Record<string, unknown>;
      const normalizedLoginExpiresAt =
        loginExpiresAt === null
          ? null
          : typeof loginExpiresAt === "string" && loginExpiresAt.length > 0
            ? loginExpiresAt.slice(0, 64)
            : undefined;
      let normalizedQuota = quota;
      if (quota && typeof quota === "object" && !Array.isArray(quota)) {
        const { limitResets, ...quotaRest } = quota as Record<string, unknown>;
        const sanitizedResets = sanitizeLimitResets(limitResets);
        normalizedQuota = {
          ...quotaRest,
          ...(sanitizedResets ? { limitResets: sanitizedResets } : {}),
        };
      }
      return {
        ...rest,
        ...(normalizedLoginExpiresAt !== undefined
          ? { loginExpiresAt: normalizedLoginExpiresAt }
          : {}),
        ...(quota !== undefined ? { quota: normalizedQuota } : {}),
      };
    }),
  } as T;
}

function pendingPairing(body: Buffer): boolean {
  try {
    return JSON.parse(body.toString()).code === "pairing_pending";
  } catch {
    return false;
  }
}
