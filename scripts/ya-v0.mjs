#!/usr/bin/env node
// acli: 1
/**
 * Thin acli: 1 driver for Yep Anywhere HTTP API v0.
 *
 * Connects via AGENT_YA_V0_SOCKET (Unix HTTP), AGENT_YA_V0_URL, or
 * AGENT_SERVER_URL (never guesses a port). Mirrors session-turn's exit codes
 * and JSONL streaming ergonomics for session creation, follow-up turns,
 * observation, and control.
 */

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const EXIT_SUCCESS = 0;
export const EXIT_USAGE = 2;
export const EXIT_NOT_FOUND_OR_DENIED = 4;
export const EXIT_PROVIDER_FAILURE = 10;
export const EXIT_TRANSPORT_FAILURE = 11;
export const EXIT_UNCERTAIN = 12;
export const EXIT_OBSERVER_TIMEOUT = 13;
export const EXIT_BLOCKED_ON_REQUEST = 14;

const MAX_WAIT_POLL_MS = 4_000;
const MAX_SESSION_PAGES = 50;
const STARTUP_RETRY_MS = 250;
/** How long a follow outlasts failing reads after a good one. */
const UNAVAILABLE_RETRY_MS = 120_000;

export class CliError extends Error {
  constructor(code, message, exitCode = EXIT_NOT_FOUND_OR_DENIED, details) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export function resolveConnection(flags, env = process.env) {
  const explicitSocket = flags.socket?.trim();
  const launchSocket = env.AGENT_YA_V0_SOCKET?.trim();
  const socketPath = explicitSocket || launchSocket;
  const explicitUrl = flags.url?.trim().replace(/\/+$/, "");
  const v0Url = env.AGENT_YA_V0_URL?.trim().replace(/\/+$/, "");
  const serverUrl = env.AGENT_SERVER_URL?.trim() || "";
  const explicitToken = flags.token?.trim() || "";
  const launchAuthorization = env.AGENT_YA_V0_AUTHORIZATION?.trim() || "";
  const launchToken = env.AGENT_YA_V0_TOKEN?.trim() || "";
  const serverToken = env.AGENT_SERVER_TOKEN?.trim() || "";
  const bearer = (token) => (token ? `Bearer ${token}` : "");
  const explicitAuthorization = bearer(explicitToken);

  if (explicitSocket || (!explicitUrl && socketPath)) {
    return {
      transport: "unix",
      socketPath,
      baseUrl: "http://127.0.0.1",
      authorization:
        explicitAuthorization ||
        (socketPath === launchSocket ? launchAuthorization : "") ||
        bearer(launchToken),
      customHeader: false,
    };
  }
  if (explicitUrl) {
    return {
      transport: "http",
      socketPath: "",
      baseUrl: explicitUrl,
      authorization:
        explicitAuthorization ||
        (!launchSocket && explicitUrl === v0Url ? launchAuthorization : "") ||
        bearer(launchToken || serverToken),
      customHeader: true,
    };
  }
  if (v0Url) {
    return {
      transport: "http",
      socketPath: "",
      baseUrl: v0Url,
      authorization:
        explicitAuthorization || launchAuthorization || bearer(launchToken),
      customHeader: false,
    };
  }
  if (serverUrl) {
    return {
      transport: "http",
      socketPath: "",
      baseUrl: serverUrl.replace(/\/+$/, ""),
      authorization: explicitAuthorization || bearer(serverToken),
      customHeader: true,
    };
  }
  throw new CliError(
    "connection_unconfigured",
    "No YA connection configured. Set AGENT_YA_V0_SOCKET, AGENT_YA_V0_URL, or AGENT_SERVER_URL, or pass --socket/--url.",
    EXIT_TRANSPORT_FAILURE,
  );
}

export function requestJson(
  conn,
  { method = "GET", pathname, query, body, headers = {}, timeoutMs = 30_000 },
) {
  const search = new URLSearchParams();
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== "") {
        search.set(k, String(v));
      }
    }
  }
  const qs = search.toString();
  const fullPath = qs ? `${pathname}?${qs}` : pathname;
  const payload = body === undefined ? null : JSON.stringify(body);

  const reqHeaders = {
    Accept: "application/json",
    ...(conn.customHeader ? { "X-Yep-Anywhere": "true" } : {}),
    ...(conn.authorization ? { Authorization: conn.authorization } : {}),
    ...(payload !== null
      ? {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        }
      : {}),
    ...headers,
  };

  return new Promise((resolve, reject) => {
    let options;
    let transportMod = http;

    if (conn.transport === "unix") {
      options = {
        socketPath: conn.socketPath,
        path: fullPath,
        method,
        headers: { Host: new URL(conn.baseUrl).host, ...reqHeaders },
        timeout: timeoutMs,
      };
    } else {
      const url = new URL(fullPath, `${conn.baseUrl}/`);
      transportMod = url.protocol === "https:" ? https : http;
      options = {
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      };
    }

    const rejectRequest = (err) => {
      reject(
        new CliError(
          "transport_error",
          `Request ${method} ${pathname} failed: ${err.message}`,
          EXIT_TRANSPORT_FAILURE,
        ),
      );
    };
    const req = transportMod.request(options, (res) => {
      const chunks = [];
      res.on("error", rejectRequest);
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        if (raw.length > 0) {
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = { raw };
          }
        }
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          data: parsed,
          raw,
        });
      });
    });

    req.on("timeout", () => {
      req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on("error", rejectRequest);

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

function classifyHttpError(status, data, pathname) {
  const apiErr = data?.error;
  const code =
    typeof apiErr?.code === "string" ? apiErr.code : `http_${status}`;
  const message =
    typeof apiErr?.message === "string"
      ? apiErr.message
      : typeof data?.message === "string"
        ? data.message
        : `HTTP ${status} from ${pathname}`;

  if (status === 400 || status === 422) {
    return new CliError(code, message, EXIT_USAGE, { status, body: data });
  }
  if (status === 401 || status === 403 || status === 404) {
    return new CliError(code, message, EXIT_NOT_FOUND_OR_DENIED, {
      status,
      body: data,
    });
  }
  return new CliError(code, message, EXIT_TRANSPORT_FAILURE, {
    status,
    body: data,
  });
}

async function apiResponse(conn, req) {
  const res = await requestJson(conn, req);
  if (res.status < 200 || res.status >= 300) {
    throw classifyHttpError(res.status, res.data, req.pathname);
  }
  return res;
}

async function apiJson(conn, req) {
  return (await apiResponse(conn, req)).data;
}

function encode(segment) {
  return encodeURIComponent(segment);
}

function serverBase(serverId) {
  return `/v0/servers/${encode(serverId)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeEmitter(format, stream = process.stdout) {
  return (record, textFallback) => {
    if (format === "text") {
      if (typeof textFallback === "string") {
        stream.write(`${textFallback}\n`);
      }
      return;
    }
    if (format === "pretty") {
      stream.write(`${JSON.stringify(record, null, 2)}\n`);
      return;
    }
    stream.write(`${JSON.stringify(record)}\n`);
  };
}

function extractMessageText(message) {
  if (!message || !Array.isArray(message.content)) return "";
  const parts = [];
  for (const block of message.content) {
    const kind = block?.kind ?? block?.type;
    if (kind === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (kind === "failure" && typeof block.message === "string") {
      parts.push(`[failure: ${block.message}]`);
    }
  }
  return parts.join("\n").trim();
}

function formatConversationText(conv) {
  const lines = [
    `session=${conv.sessionId} activity=${conv.activity} messages=${conv.messages?.length ?? 0}`,
  ];
  for (const msg of conv.messages ?? []) {
    const text = extractMessageText(msg);
    if (!text) continue;
    lines.push(
      `[${msg.role}${msg.state !== "complete" ? `:${msg.state}` : ""}] ${text}`,
    );
  }
  return lines.join("\n");
}

function formatScopeText(scope) {
  const file = scope.conversationFile;
  const said = (label, excerpt) =>
    excerpt
      ? [
          `[${label} ${excerpt.createdAt ?? "-"}] ${excerpt.text}${excerpt.truncated ? " […]" : ""}`,
        ]
      : [];
  return [
    `session=${scope.sessionId} provider=${scope.provider} state=${scope.state}`,
    `title: ${scope.title ?? "-"}`,
    file
      ? `conversation: ${file.path} (${file.bytes} bytes${file.complete ? "" : ", still being written"})`
      : "conversation: no file; use read",
    ...(scope.transcript?.path ? [`transcript: ${scope.transcript.path}`] : []),
    ...said("first user message", scope.firstUserMessage),
    ...said("latest user message", scope.latestUserMessage),
  ].join("\n");
}

function lastAgentMessage(conv) {
  const msgs = conv?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "agent") return msgs[i];
  }
  return null;
}

async function readStdinText() {
  if (process.stdin.isTTY) {
    throw new CliError(
      "missing_prompt",
      "Provide --prompt <text> or pipe prompt text on stdin.",
      EXIT_USAGE,
    );
  }
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readStdinJson() {
  try {
    return JSON.parse(await readStdinText());
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(
      "invalid_argument",
      `Standard input is not JSON: ${error.message}`,
      EXIT_USAGE,
    );
  }
}

function requiredId(positionals, cmd, usage) {
  if (positionals[1]) return positionals[1];
  throw new CliError(
    "missing_session_id",
    `Usage: ya-v0 ${cmd} ${usage}`,
    EXIT_USAGE,
  );
}

function postJson(conn, pathname, flags, body) {
  return apiJson(conn, {
    method: "POST",
    pathname,
    headers: { "Idempotency-Key": flags["idempotency-key"] || randomUUID() },
    body,
  });
}

/** Every item of a paged list, or one page when --limit or --cursor asks. */
async function* allItems(conn, pathname, flags, query = {}) {
  const limit = flags.limit
    ? parseNumber(flags.limit, "--limit", { min: 1, max: 100 })
    : undefined;
  let cursor = flags.cursor;
  const single = limit !== undefined || cursor !== undefined;
  do {
    const page = await apiJson(conn, {
      pathname,
      query: { ...query, limit: limit ?? 50, cursor },
    });
    yield* page.items ?? [];
    cursor = page.nextCursor;
  } while (cursor && !single);
}

function modelEfforts(model) {
  return (
    model.supportedReasoningEfforts?.map((effort) => effort.reasoningEffort) ??
    model.supportedEffortLevels ??
    []
  );
}

function compactSelection(selection) {
  if (!selection.accounts) {
    return {
      ...selection,
      ...(selection.models && {
        models: selection.models.map((model) =>
          model.supportedReasoningEfforts
            ? { ...model, supportedReasoningEfforts: modelEfforts(model) }
            : model,
        ),
      }),
    };
  }

  const {
    provider,
    routing,
    available,
    observedAt,
    defaultRouterId,
    policies,
  } = selection;
  const models = new Map();
  const accounts = selection.accounts.map((account) => {
    const modelIds = new Set();
    for (const model of account.models) {
      modelIds.add(model.id);
      const previous = models.get(model.id);
      const defaultEffort =
        previous?.defaultEffort ??
        model.defaultReasoningEffort ??
        model.defaultEffortLevel;
      const tierMap = new Map(
        (previous?.serviceTiers ?? []).map((tier) => [tier.id, tier]),
      );
      for (const tier of model.serviceTiers ?? []) {
        if (!tierMap.has(tier.id))
          tierMap.set(tier.id, {
            id: tier.id,
            ...(tier.name ? { name: tier.name } : {}),
          });
      }
      models.set(model.id, {
        id: model.id,
        name: previous?.name ?? model.name,
        efforts: [
          ...new Set([...(previous?.efforts ?? []), ...modelEfforts(model)]),
        ],
        defaultEffort,
        serviceTiers: [...tierMap.values()],
        supportsAutoMode:
          previous?.supportsAutoMode || model.supportsAutoMode || undefined,
      });
    }
    return {
      id: account.id,
      displayName: account.displayName,
      routerId: account.routerId,
      enabled: account.enabled,
      freshness: account.freshness,
      modelIds: [...modelIds],
      quota: account.quota,
      blocked: account.blocked,
      cooldownUntil: account.cooldownUntil,
      credits: account.credits,
      creditUse: account.creditUse,
    };
  });
  return {
    provider,
    routing,
    available,
    observedAt,
    defaultRouterId,
    routers: selection.routers?.map((router) => ({
      id: router.routerId,
      label: router.label,
      kind: router.kind,
      available: router.available,
      error: router.error,
      policies: router.policies,
      serviceTierSelection: router.serviceTierSelection,
      creditsSelection: router.creditsSelection,
      sessionSizeSelection: router.sessionSizeSelection,
    })),
    policies,
    pools: selection.pools?.map(
      ({ id, name, routerId, accountIds, policy }) => ({
        id,
        name,
        routerId,
        accountIds,
        policy,
      }),
    ),
    models: [...models.values()],
    accounts,
  };
}

function formatModelText(model) {
  const name = model.resolvedModel;
  const efforts =
    model.efforts ??
    model.supportedReasoningEfforts ??
    model.supportedEffortLevels;
  const tiers = model.serviceTiers?.map((tier) =>
    typeof tier === "string"
      ? tier
      : tier.name && tier.name.toLowerCase() !== tier.id.toLowerCase()
        ? `${tier.id}(${tier.name})`
        : tier.id,
  );
  return [
    name ? `${model.id} (${name})` : model.id,
    efforts?.length && `efforts=${efforts.join(",")}`,
    tiers?.length && `tiers=${tiers.join(",")}`,
  ]
    .filter(Boolean)
    .join("\t");
}

const ATTACHMENT_CHUNK_BYTES = 128 * 1024;

/** Stages local files in the target project and names them in the request. */
async function attachFiles(conn, serverId, projectId, flags) {
  const files = flags.attach;
  if (!files?.length) return {};
  const attachmentIds = [];
  for (const file of files) {
    let bytes;
    try {
      bytes = readFileSync(file);
    } catch (error) {
      throw new CliError(
        "invalid_argument",
        `Cannot read --attach ${file}: ${error.message}`,
        EXIT_USAGE,
      );
    }
    // A retry under the caller's key must name the same attachment again.
    const callerKey = flags["idempotency-key"];
    const key = callerKey
      ? createHash("sha256")
          .update(`${callerKey}:${attachmentIds.length}`)
          .digest("hex")
      : randomUUID();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let offset = 0;
    let staged;
    do {
      const chunk = bytes.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES);
      staged = await apiJson(conn, {
        method: "POST",
        pathname: `${serverBase(serverId)}/projects/${encode(projectId)}/attachments`,
        query: { offset },
        headers: { "Idempotency-Key": key },
        body: {
          name: path.basename(file),
          mimeType: "application/octet-stream",
          size: bytes.length,
          sha256,
          data: chunk.toString("base64"),
        },
      });
      offset += chunk.length;
    } while (!staged.attachmentId && offset < bytes.length);
    if (!staged.attachmentId)
      throw new CliError(
        "attachment_incomplete",
        `The server did not accept all of ${file}`,
      );
    attachmentIds.push(staged.attachmentId);
  }
  return { attachmentIds };
}

function candidatePaths(p) {
  const resolved = path.resolve(p);
  try {
    const real = realpathSync(resolved);
    return real === resolved ? [resolved] : [resolved, real];
  } catch {
    return [resolved];
  }
}

async function* projectPages(conn, serverId, limit) {
  let cursor;
  do {
    const page = await apiJson(conn, {
      pathname: `${serverBase(serverId)}/projects`,
      query: { limit: limit ?? 100, cursor },
    });
    yield page.items ?? [];
    cursor = page.nextCursor;
  } while (cursor && limit === undefined);
}

const API_CLIENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REVIEW_API_CLIENT_PATTERN = /^(?:.+[-_])?review(?:er)?$/i;

export function normalizeApiClient(value) {
  if (typeof value !== "string" || !API_CLIENT_PATTERN.test(value))
    return value;
  return REVIEW_API_CLIENT_PATTERN.test(value) ? "review" : value;
}

export function isTemporaryProjectPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const candidates = [
    tmpdir(),
    ...(path.sep === "/" ? ["/tmp", "/var/tmp"] : []),
  ];
  const roots = new Set();
  for (const root of candidates) {
    roots.add(root);
    try {
      roots.add(realpathSync(root));
    } catch {}
  }
  return [...roots]
    .map((root) => (root.endsWith(path.sep) ? root : `${root}${path.sep}`))
    .some((root) => resolved.startsWith(root) && resolved.length > root.length);
}

async function resolveProjectId(conn, serverId, { project, cwd }) {
  if (project) return project;
  const targetCandidates = candidatePaths(cwd || process.cwd());
  let best = null;
  for await (const items of projectPages(conn, serverId)) {
    for (const item of items) {
      if (!item.path) continue;
      const itemCandidates = candidatePaths(item.path);
      for (const t of targetCandidates) {
        for (const ip of itemCandidates) {
          if (ip === t) return item.id;
          if (
            t.startsWith(`${ip}${path.sep}`) &&
            (!best || ip.length > best.path.length)
          ) {
            best = { id: item.id, path: ip };
          }
        }
      }
    }
  }
  if (best) return best.id;
  throw new CliError(
    "project_not_found",
    `No YA project matched path ${targetCandidates[0]}. Run 'ya-v0 projects' to inspect available project IDs.`,
    EXIT_NOT_FOUND_OR_DENIED,
  );
}

function isReceiptSettled(receipt, expectDelivery = false) {
  if (!receipt) return false;
  if (receipt.state === "failed" || receipt.state === "uncertain") return true;
  if (receipt.state !== "accepted") return false;
  if (receipt.kind === "createSession") {
    return (
      typeof receipt.sessionId === "string" && receipt.sessionId.length > 0
    );
  }
  if (receipt.kind === "input" && expectDelivery) {
    return (
      receipt.delivery === "consumed" ||
      receipt.delivery === "cancelled" ||
      receipt.delivery === "uncertain" ||
      receipt.completion !== "unknown"
    );
  }
  return true;
}

function serverCommand(serverId, ...args) {
  return serverId === "self"
    ? ["ya-v0", ...args]
    : ["ya-v0", "--server", serverId, ...args];
}

function receiptRecovery(serverId, receiptId) {
  return {
    receiptId,
    resume: {
      command: serverCommand(serverId, "receipt", receiptId, "--follow"),
    },
  };
}

async function awaitReceipt(
  conn,
  serverId,
  initialReceipt,
  { timeoutSec = 120, expectDelivery = false, emit },
) {
  let receipt = initialReceipt;
  if (isReceiptSettled(receipt, expectDelivery)) return receipt;

  const deadline =
    timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : Number.POSITIVE_INFINITY;
  let after;

  while (!isReceiptSettled(receipt, expectDelivery)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const recovery = receiptRecovery(serverId, receipt.id);
      emit({
        type: "waitExpired",
        phase: "receipt",
        state: receipt.state,
        ...recovery,
      });
      throw new CliError(
        "observer_timeout",
        `Timed out waiting for receipt ${receipt.id} (state=${receipt.state}). Continue with: ${recovery.resume.command.join(" ")}`,
        EXIT_OBSERVER_TIMEOUT,
        recovery,
      );
    }
    const waitMs = Math.floor(
      Math.max(100, Math.min(MAX_WAIT_POLL_MS, remaining)),
    );
    const res = await apiJson(conn, {
      pathname: `${serverBase(serverId)}/receipts/${encode(receipt.id)}/follow`,
      query: { after, waitMs },
      timeoutMs: waitMs + 10_000,
    });
    if (res.cursor) after = res.cursor;
    if (res.receipt) {
      receipt = res.receipt;
      emit({ type: "receipt", receipt });
    }
  }
  return receipt;
}

function assertReceiptAccepted(serverId, receipt) {
  if (receipt.state === "failed") {
    throw new CliError(
      receipt.failure?.code || "provider_failed",
      receipt.failure?.message || `Receipt ${receipt.id} failed.`,
      EXIT_PROVIDER_FAILURE,
      { receipt },
    );
  }
  if (receipt.state === "uncertain") {
    const command = serverCommand(serverId, "receipt", receipt.id);
    throw new CliError(
      "uncertain_after_acceptance",
      `Receipt ${receipt.id} is uncertain. Inspect with: ${command.join(" ")}`,
      EXIT_UNCERTAIN,
      { receipt },
    );
  }
}

async function fetchPendingRequests(conn, serverId, sessionId) {
  try {
    const res = await apiJson(conn, {
      pathname: `${serverBase(serverId)}/sessions/${encode(sessionId)}/requests`,
    });
    return res.items ?? [];
  } catch {
    return [];
  }
}

function resumeFollowCommand(serverId, sessionId, cursor, timeoutSec) {
  const cmd = serverCommand(serverId, "follow", sessionId);
  if (cursor) cmd.push("--after", cursor);
  if (timeoutSec > 0) cmd.push("--timeout", String(timeoutSec));
  return cmd;
}

async function followSessionTurn(
  conn,
  serverId,
  sessionId,
  {
    afterCursor,
    timeoutSec = 1800,
    baselineRevision = null,
    baselineAgentId = null,
    requireChange = false,
    allowStartupRetry = false,
    failOnRequest = true,
    emit,
  },
) {
  const startedAt = Date.now();
  const deadline =
    timeoutSec > 0 ? startedAt + timeoutSec * 1000 : Number.POSITIVE_INFINITY;
  const startupRetryDeadline = allowStartupRetry ? startedAt + 15_000 : 0;
  // A read that missed its deadline on a busy host says nothing of the turn.
  let unavailableSince = null;
  let cursor = afterCursor || undefined;
  let sawActivityChange = !requireChange;
  let lastConv = null;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const cmd = resumeFollowCommand(serverId, sessionId, cursor, timeoutSec);
      emit({
        type: "waitExpired",
        sessionId,
        cursor: cursor ?? null,
        activity: lastConv?.activity ?? "unknown",
        resume: { command: cmd },
      });
      return EXIT_OBSERVER_TIMEOUT;
    }

    const waitMs = Math.floor(
      Math.max(100, Math.min(MAX_WAIT_POLL_MS, remaining)),
    );
    const res = await requestJson(conn, {
      pathname: `${serverBase(serverId)}/sessions/${encode(sessionId)}/conversation/follow`,
      query: { after: cursor, waitMs },
      timeoutMs: waitMs + 10_000,
    });

    const errCode = res.data?.error?.code;
    if (res.status === 503) unavailableSince ??= Date.now();
    if (
      (res.status === 409 && errCode === "session_not_ready") ||
      (res.status === 503 &&
        // Once read, a session is there: any of these is a server that reloads.
        (lastConv !== null
          ? Date.now() - unavailableSince < UNAVAILABLE_RETRY_MS
          : errCode === "conversation_unavailable" &&
            Date.now() < startupRetryDeadline))
    ) {
      await sleep(
        Math.min(STARTUP_RETRY_MS, Math.max(50, deadline - Date.now())),
      );
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw classifyHttpError(
        res.status,
        res.data,
        `${serverBase(serverId)}/sessions/${sessionId}/conversation/follow`,
      );
    }

    unavailableSince = null;
    const payload = res.data;
    if (payload.cursor) cursor = payload.cursor;
    const conv = payload.conversation;
    if (!conv) continue;
    lastConv = conv;

    const latestAgent = lastAgentMessage(conv);
    const revChanged =
      baselineRevision !== null && conv.revision !== baselineRevision;
    const agentChanged =
      latestAgent !== null && latestAgent.id !== baselineAgentId;
    if (
      conv.activity === "working" ||
      conv.activity === "waiting" ||
      revChanged ||
      agentChanged
    ) {
      sawActivityChange = true;
    }

    if (payload.changed || !afterCursor) {
      emit(
        {
          type: "conversation",
          sessionId,
          cursor: cursor ?? null,
          activity: conv.activity,
          revision: conv.revision,
          messageCount: conv.messages?.length ?? 0,
          pendingRequests: conv.pendingRequests ?? [],
          lastAgent: latestAgent
            ? {
                id: latestAgent.id,
                state: latestAgent.state,
                text: extractMessageText(latestAgent),
              }
            : null,
        },
        null,
      );
    }

    const hasPending =
      conv.activity === "waiting" || (conv.pendingRequests?.length ?? 0) > 0;
    if (failOnRequest && hasPending) {
      const items = await fetchPendingRequests(conn, serverId, sessionId);
      const record = {
        type: "blocked",
        sessionId,
        cursor: cursor ?? null,
        activity: conv.activity,
        requests: items.length > 0 ? items : (conv.pendingRequests ?? []),
      };
      emit(
        record,
        `blocked on pending request (${record.requests.map((r) => `${r.kind}:${r.id ?? "?"}`).join(", ")})`,
      );
      return EXIT_BLOCKED_ON_REQUEST;
    }

    const agentSettled =
      latestAgent &&
      (latestAgent.state === "complete" || latestAgent.state === "interrupted");
    // An immediate reap can beat the next follow read. A saved conversation
    // alone cannot distinguish a stopped worker from an unavailable live one.
    let stopped = false;
    if (
      conv.activity === "unknown" &&
      !hasPending &&
      agentChanged &&
      latestAgent.state === "complete" &&
      conv.messages.at(-1) === latestAgent
    ) {
      const detail = await requestJson(conn, {
        pathname: `${serverBase(serverId)}/sessions/${encode(sessionId)}`,
        timeoutMs: Math.max(100, Math.min(4000, deadline - Date.now())),
      });
      stopped = detail.status === 200 && detail.data?.state === "not-running";
    }
    if (
      sawActivityChange &&
      (conv.activity === "idle" || stopped) &&
      (agentSettled || revChanged)
    ) {
      const text = latestAgent ? extractMessageText(latestAgent) : "";
      emit(
        {
          type: "terminal",
          outcome: "completed",
          sessionId,
          cursor: cursor ?? null,
          revision: conv.revision,
          activity: conv.activity,
          message: latestAgent,
          text,
        },
        text || `(idle; ${conv.messages?.length ?? 0} messages)`,
      );
      return EXIT_SUCCESS;
    }
  }
}

function parseNumber(
  raw,
  name,
  { min = 0, max = Number.POSITIVE_INFINITY } = {},
) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new CliError(
      "invalid_argument",
      `${name} must be a number between ${min} and ${max}`,
      EXIT_USAGE,
    );
  }
  return n;
}

function newTaskHeader(flags, positionals) {
  const action = flags["on-exceed"];
  const above = flags.above;
  if (!flags["new-task"] && action === undefined && above === undefined)
    return "";
  if (
    positionals[0] !== "send" ||
    positionals.length !== 2 ||
    !flags["new-task"]
  ) {
    throw new CliError(
      "invalid_argument",
      "Usage: ya-v0 send <sessionId> --new-task [--above <threshold>] [--on-exceed compact|clear]",
      EXIT_USAGE,
    );
  }
  if (flags.compact || flags.clear || flags.instructions !== undefined) {
    throw new CliError(
      "invalid_argument",
      "Cannot combine --new-task with --compact, --clear, or --instructions",
      EXIT_USAGE,
    );
  }
  if (action !== undefined && action !== "compact" && action !== "clear") {
    throw new CliError(
      "invalid_argument",
      "--on-exceed must be compact or clear",
      EXIT_USAGE,
    );
  }
  if (above !== undefined && above !== "always") {
    const [, digits, unit] = /^(\d+)(k|%)?$/.exec(above.toLowerCase()) ?? [];
    const count = Number(digits) * (unit === "k" ? 1000 : 1);
    if (!Number.isSafeInteger(count) || (unit === "%" && count > 100)) {
      throw new CliError(
        "invalid_argument",
        "--above requires a token count (e.g. 150k), 0–100%, or always",
        EXIT_USAGE,
      );
    }
  }
  return ["/new-task", action, above].filter(Boolean).join(" ");
}

/** How and by when a sent input should reach a session that is working. */
function sendDelivery(flags) {
  const { delivery } = flags;
  const steerAfter = flags["steer-after"];
  if (delivery === undefined && steerAfter === undefined)
    return flags.compact || flags["new-task"] ? {} : { delivery: "steer" };
  const invalid = (message) =>
    new CliError("invalid_argument", message, EXIT_USAGE);
  if (flags["new-task"])
    throw invalid(
      "--new-task needs an idle session, so --delivery and --steer-after do not apply",
    );
  if (
    delivery !== undefined &&
    !["deferred", "patient", "steer"].includes(delivery)
  )
    throw invalid("--delivery must be deferred, patient or steer");
  if (flags.compact && (delivery === "steer" || steerAfter !== undefined))
    throw invalid("Compaction runs between turns and cannot be steered");
  if (delivery === "steer" && steerAfter !== undefined)
    throw invalid("--steer-after goes with --delivery deferred or patient");
  const seconds =
    steerAfter === undefined
      ? undefined
      : parseNumber(steerAfter, "--steer-after", { min: 1, max: 86_400 });
  if (seconds !== undefined && !Number.isInteger(seconds))
    throw invalid("--steer-after must be a whole number of seconds");
  return {
    ...(delivery ? { delivery } : {}),
    ...(seconds === undefined ? {} : { steerAfterSeconds: seconds }),
  };
}

/** What a caller needs to know before it counts on queued input being read. */
function sessionLoad(session) {
  const { busyness } = session;
  const queued = busyness
    ? Object.values(busyness.queuedByDelivery).reduce((a, b) => a + b, 0)
    : session.queuedInputs;
  return {
    state: session.state,
    ...(queued === undefined ? {} : { queued }),
    ...(busyness?.inTurnDurationMs == null
      ? {}
      : { turnSeconds: Math.round(busyness.inTurnDurationMs / 1000) }),
    ...(busyness?.compactionBlocked ? { compactionBlocked: true } : {}),
  };
}

function formatAge(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m`
    : `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** Only what is unusual: a running turn's age, a queue. */
function formatLoad(load) {
  return [
    ...(load.turnSeconds === undefined
      ? []
      : [`turn=${formatAge(load.turnSeconds)}`]),
    ...(load.queued ? [`queued=${load.queued}`] : []),
    ...(load.compactionBlocked ? ["compaction-blocked"] : []),
  ].join(" ");
}

async function assertDeliveryDeadline(conn, base) {
  const { inputDeliveryDeadline } = await apiJson(conn, {
    pathname: `${base}/capabilities`,
  });
  if (inputDeliveryDeadline !== true)
    throw new CliError(
      "unsupported",
      "This server has no delivery deadlines; it needs an update or a restart. Nothing was sent. Use --delivery deferred to queue it for the turn's end. Before --delivery steer, cancel or wait for your own queued input: this server lets a steer pass it",
      EXIT_NOT_FOUND_OR_DENIED,
    );
}

/** The target's load after a send; the send stands whether or not it reads. */
async function readSessionLoad(conn, base, sessionId) {
  try {
    return sessionLoad(
      await apiJson(conn, {
        pathname: `${base}/sessions/${encode(sessionId)}`,
        timeoutMs: 5_000,
      }),
    );
  } catch {
    return undefined;
  }
}

async function sendPrompt(flags, header) {
  const text = flags.prompt ?? (await readStdinText());
  if (!header) return text;
  if (!text.trim() || /^\s*\/(?:new-task|clear)(?:\s|$)/.test(text)) {
    throw new CliError(
      "invalid_argument",
      "--new-task requires a prompt without a /new-task or /clear header",
      EXIT_USAGE,
    );
  }
  return `${header}\n${text}`;
}

/** The answers for a question request, by the key of each of its questions. */
async function questionAnswers(conn, base, [, sessionId, requestId], flags) {
  if (flags.answers !== undefined && flags.answer)
    throw new CliError(
      "invalid_argument",
      "Give either --answer or --answers, not both. Nothing was sent",
      EXIT_USAGE,
    );
  if (flags.answers !== undefined) {
    let answers;
    try {
      answers = JSON.parse(flags.answers);
    } catch {}
    if (!answers || typeof answers !== "object" || Array.isArray(answers))
      throw new CliError(
        "invalid_argument",
        "--answers takes a JSON object of answers by question",
        EXIT_USAGE,
      );
    return answers;
  }
  if (!flags.answer) return undefined;
  const { items = [] } = await apiJson(conn, {
    pathname: `${base}/sessions/${encode(sessionId)}/requests`,
  });
  const request = items.find(({ id }) => id === requestId);
  if (!request)
    throw new CliError(
      "request_not_pending",
      "That request is no longer pending. Nothing was sent",
      EXIT_NOT_FOUND_OR_DENIED,
    );
  const questions = request.toolInput?.questions ?? [];
  if (request.kind !== "question" || !Array.isArray(questions))
    throw new CliError(
      "invalid_argument",
      "That request asks for permission, not for an answer: use --allow or --deny. Nothing was sent",
      EXIT_USAGE,
    );
  if (questions.length !== flags.answer.length)
    throw new CliError(
      "invalid_argument",
      `Give one --answer for each question, in this order: ${JSON.stringify(questions.map(({ question }) => question))}. Nothing was sent`,
      EXIT_USAGE,
    );
  return Object.fromEntries(
    questions.map(({ id, question }, index) => [
      id || question,
      flags.answer[index],
    ]),
  );
}

const VALUE_FLAGS = new Set(
  `server socket url token
  match project cwd limit cursor related-cursor state topic
  provider routing router-id router-pool-id router-account-id router-policy
  router pool account model thinking permission-mode service-tier
  worktree api-client title boot-text boot-file idle-timeout
  prompt attach idempotency-key instructions above on-exceed delivery steer-after
  wait-timeout timeout after tail-compactions
  session wait-id source label summary eta expires resource log inspect unit pid
  status outcome resolves-wait
  around before answer answers since role`.split(/\s+/),
);
const BOOL_FLAGS = new Set(
  `json pretty text acli-quiet help raw all
  boot-none stop-on-idle detach compact new-task follow no-block-exit
  allow approve deny clear direct related keep-alive`.split(/\s+/),
);

const REPEATABLE_FLAGS = new Set([
  "attach",
  "resource",
  "inspect",
  "resolves-wait",
  "answer",
]);

export function parseArgs(argv) {
  const flags = {
    server: "self",
    format: null,
    acliQuiet: false,
    help: false,
  };
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inlineVal = eq === -1 ? null : arg.slice(eq + 1);
    if (
      [
        "new-task",
        "above",
        "on-exceed",
        "idle-timeout",
        "stop-on-idle",
      ].includes(key) &&
      key in flags
    ) {
      throw new CliError("invalid_argument", `Duplicate --${key}`, EXIT_USAGE);
    }

    if (BOOL_FLAGS.has(key)) {
      if (inlineVal !== null) {
        throw new CliError(
          "invalid_argument",
          `Flag --${key} does not take a value`,
          EXIT_USAGE,
        );
      }
      if (key === "json" || key === "pretty" || key === "text") {
        if (flags.format && flags.format !== key) {
          throw new CliError(
            "invalid_argument",
            "Cannot combine --json, --pretty, and --text",
            EXIT_USAGE,
          );
        }
        flags.format = key;
      } else if (key === "acli-quiet") {
        flags.acliQuiet = true;
      } else {
        flags[key] = true;
      }
      continue;
    }

    if (VALUE_FLAGS.has(key)) {
      let val = inlineVal;
      if (val === null) {
        if (i + 1 >= argv.length) {
          throw new CliError(
            "invalid_argument",
            `Missing value for --${key}`,
            EXIT_USAGE,
          );
        }
        val = argv[++i];
      }
      if (REPEATABLE_FLAGS.has(key)) flags[key] = [...(flags[key] ?? []), val];
      else flags[key] = val;
      continue;
    }

    throw new CliError("unknown_flag", `Unknown option --${key}`, EXIT_USAGE);
  }

  return { flags, positionals };
}

const HELP_TEXT = `Usage: ya-v0 <command> [options]
Yep Anywhere HTTP API v0. YA sessions supply the connection in the environment.

Quickstart
  ya-v0 status
  ya-v0 projects --match "$PWD"
  echo "Fix X" | ya-v0 new --cwd "$PWD" --model opus --detach
  ya-v0 follow <sessionId>
  echo "Also Y" | ya-v0 send <sessionId>

Core commands
  status         Show caller, connection and access.
  servers        List local and peer servers.
  projects       List projects or resolve a checkout path.
  models         List models, effort levels and routing choices.
  sessions       List sessions, with paging.
  search         Find text in recent sessions.
  new            Start a native session.
  send           Send a prompt or compact a session.
  follow         Wait for a reply or pending request.
  read           Read a conversation snapshot.
  session        Show session state, settings and routing.
  relationships  Inspect creators, children and related sessions.
  requests       List pending permission requests and questions.
  respond        Approve or deny a permission request.
  cancel         Interrupt an active turn.
  stop           Stop a session's provider process.
  receipt        Read or follow an operation receipt.

Other commands
  Metadata       title, label, inbox-visibility, inbox, scope
  Routing/admin  capabilities, providers, usage, router-account, inputs, cancel-input
  Schedules      schedules, schedule
  Waits          wait, waits (external work a session awaits)
  Boss           roster, adopt, release
  API docs       api-help, api-schema

Global options
  --server <id> (default self)
  --json / --pretty / --text (JSONL for pipes, pretty for terminals)
  --socket <path> / --url <url> / --token <token> (explicit connection)
  --acli-quiet (suppress stderr banner)

Exit codes
  0 success, 2 usage, 4 missing/denied, 10 provider failure, 11 transport failure,
  12 uncertain, 13 wait expired, 14 blocked on a request.

Run 'ya-v0 <command> --help' (or 'ya-v0 help <command>') for full options and examples.

acli: 1
`;

const KEY_HELP = "[--idempotency-key <key>]";
const CONTROL_HELP = `${KEY_HELP} [--detach] [--wait-timeout <s> | --timeout <s>]
Waits for receipt acceptance or failure (30s by default, 0 waits indefinitely).
--detach returns the initial receipt. Use 'ya-v0 receipt <receiptId> --follow'.
If observation fails after submission, exits 12 with a resume command.`;
const TURN_HELP = `${KEY_HELP} --detach --wait-timeout <s> --no-block-exit
--detach waits for acceptance. Reply wait: 1800s (0 unlimited).`;
const COMMAND_HELP = {
  status: `
Show the caller, current session, connection and operations allowed by the target.
  $ ya-v0 status --server peer`,
  servers: `
List the receiving server and its addressable peers. Use their IDs with --server.
  $ ya-v0 servers --json`,
  projects: ` [--match <path>] [--limit <n>]
List project IDs and paths, or find the project containing a path. Lists every
page by default. --limit (1–100) requests one page.
  $ ya-v0 projects --match "$PWD"`,
  models: ` --provider <id> [--routing direct|aar] [--raw]
List model IDs, efforts and service tiers. Default routing is direct.
The default output is compact. AAR lists models once and references them by ID
from each account. Use --text for model lines or --raw for the full /selection payload.
  $ ya-v0 models --provider claude --routing aar`,
  sessions: ` [--project <id> | --cwd <path>] [--api-client <name>] [--limit <n>] [--cursor <c>] [--all]
List sessions, optionally filtered by project or API client. --limit is the page
size (1–100, default 50). Follow a cursor or use --all for up to ${MAX_SESSION_PAGES} pages.
The continuation and incomplete-catalog hints go to stderr.
  $ ya-v0 sessions --project p1 --limit 100 --all`,
  search: ` <text> [--since <when>] [--before <when>] [--provider <id>]
       [--project <id> | --cwd <path>] [--role user|assistant] [--limit <n>] [--raw]
Find text in session titles and in what the user and the agents wrote, newest
session first. The default range is the last 24 hours. --since and --before take
an age such as 90m, 6h or 3d, or an RFC 3339 time. --limit (1–100, default 20)
is the number of sessions. Read around a hit with the command it prints with
--text. This session is left out. What could not be searched goes to stderr.
--raw is for exceptional use, when YA's session catalog may have missed or
misdated a session: it reads the providers' own files by modification time and
matches whole records, tool calls and output included.
  $ ya-v0 search "permission prompt" --since 3d --provider antigravity --text`,
  new: ` [options]
Prompt via stdin/--prompt; uses saved New Session defaults.
  --project <id> | --cwd <path> (no /tmp) --worktree <path>
  --provider <id> --model <id> --thinking <level>
  --permission-mode <default|acceptEdits|plan|bypassPermissions|auto>
  --routing <direct|aar> --service-tier <id> --router-policy <id>
  --router-id|--router <id> --router-pool-id|--pool <id>
  --router-account-id|--account <id>
  --api-client <name> (*-review->review) --title <text> --attach <file>...
  --stop-on-idle|--idle-timeout <s>
  --boot-none|--boot-text <text>|--boot-file <path>
  ${TURN_HELP}
  $ ya-v0 new --prompt 'Hi'`,
  send: ` <sessionId> [--prompt <text> | --compact] [options]
Send a prompt from stdin or --prompt. Unkeyed, it can resume a stopped session.
  --attach <file> (repeatable) --instructions <text> (for --compact)
  --new-task [--above <150k|60%|always>] [--on-exceed compact|clear]
  --resolves-wait <waitId> (repeatable; completes the wait it answers)
  --delivery steer|deferred|patient (now [default], turn end, idle)
  --steer-after <s> (queue, steer if turn still runs)
  ${TURN_HELP}
delivery=unknown is accepted, not read. --compact waits for its receipt.
  $ ya-v0 send s1 --prompt 'Skip step 2' --detach`,
  follow: ` <sessionId> [--after <cursor>] [--timeout <s>] [--no-block-exit]
Wait for a turn to settle. Resume from a conversation cursor with --after.
Default timeout is 1800s (0 is unlimited). --no-block-exit waits through requests.
  $ ya-v0 follow s1 --timeout 90`,
  read: ` <sessionId> [--limit <1–100>] [--tail-compactions <1–20>]
       <sessionId> --around <messageId>|latest [--before <0–10>] [--after <0–10>]
Read a conversation snapshot. Bound the message count or compaction tail.
--around reads the messages near one (default 2 on each side), such as the one
that asked a question: the part of ask=<messageId>:<index> before the last colon.
  $ ya-v0 read s1 --around m42 --before 3
  $ ya-v0 read s1 --limit 20 --tail-compactions 1`,
  session: ` <sessionId>
Show a session's state, settings, routing and labels. Use --pretty to inspect the document.
  $ ya-v0 session s1 --pretty`,
  relationships: ` <sessionId> [--limit <n>] [--cursor <c>] [--related] [--related-cursor <c>]
Show the session's creator and children. --related includes recorded links, with
a separate cursor and the same page size.
  $ ya-v0 relationships s1 --related --limit 20`,
  requests: ` <sessionId>
List pending permissions and questions with their request IDs and whether you may respond.
  $ ya-v0 requests s1 --text`,
  respond: ` <sessionId> <requestId> --allow|--approve|--deny
       <sessionId> <requestId> --answer <text>... | --answers <json>
Approve or deny a permission request. --approve is an alias for --allow.
Answer a question with one --answer per part, in the order requests lists them,
or --answers {"<id or text>": "<answer>" or [...]}. --deny skips it.
${CONTROL_HELP}
  $ ya-v0 respond s1 req1 --allow`,
  cancel: ` <sessionId>
Interrupt an active turn.
${CONTROL_HELP}
  $ ya-v0 cancel s1 --timeout 15`,
  stop: ` <sessionId>
Stop the provider process. The session can be resumed.
${CONTROL_HELP}
  $ ya-v0 stop s1 --detach`,
  receipt: ` <receiptId> [--follow] [--timeout <s>]
Read an operation receipt. --follow waits for acceptance or failure.
Default follow timeout is 120s (0 is unlimited).
  $ ya-v0 receipt r1 --follow --timeout 60`,
  title: ` <sessionId> <title> | <sessionId> --clear
Rename a session, or clear its custom title. ${KEY_HELP}
  $ ya-v0 title s1 "Fix deployment"`,
  label: ` <sessionId> <label>... | <sessionId> --clear
Replace all session labels, or clear them. ${KEY_HELP}
  $ ya-v0 label s1 backend urgent`,
  "inbox-visibility": ` <sessionId> default|active-only|attention-only|--clear
Set or clear the session's Inbox visibility override. ${KEY_HELP}
  $ ya-v0 inbox-visibility s1 active-only`,
  inbox: `
Show the target server's Inbox grouped by priority. --text shows the document.
  $ ya-v0 inbox --pretty`,
  scope: ` <sessionId>
Refresh and print the conversation file path, first and latest user messages,
and the transcript path when available.
  $ ya-v0 scope s1 --text`,
  capabilities: `
Show the operations and optional features implemented on the target server.
  $ ya-v0 capabilities --server peer --pretty`,
  providers: ` [--limit <n>] [--cursor <c>]
List configured provider harnesses and their controls. --limit (1–100) or
--cursor requests one page. The default lists every page.
  $ ya-v0 providers --text`,
  usage: ` [--provider <id>]
Show remaining direct-login subscription limits. Claude and Codex are read now.
Antigravity reports the last observation.
  $ ya-v0 usage --provider claude --text`,
  "router-account": ` <sessionId> (--pool <id> --account <id> [--router <id>] | --direct)
Switch a session's router account or move to direct login. Waits for the receipt.
${KEY_HELP}
  $ ya-v0 router-account s1 --pool p1 --account a1`,
  inputs: ` <sessionId>
List inputs the session has not been given yet, with their IDs, delivery and
deadline. Use cancel-input to remove one that a newer message supersedes.
  $ ya-v0 inputs s1 --text`,
  "cancel-input": ` <sessionId> <inputId> ${KEY_HELP}
Cancel a queued input and print its receipt. Use receipt --follow to wait for it.
  $ ya-v0 cancel-input s1 input1`,
  schedules: ` [--project <id>] [--state active|paused|completed] [--limit <n>] [--cursor <c>]
List schedules. By default reads every page. --limit (1–100) or --cursor reads one page.
  $ ya-v0 schedules --state active`,
  schedule: ` create | show|runs|update|pause|resume|delete|run <scheduleId>
Create or update from JSON on stdin. See 'ya-v0 api-help createSchedule' for fields.
Only schedule work the user requested. For runs, use --limit <n> or --cursor <c> for one page.
Writes accept ${KEY_HELP}.
  $ ya-v0 schedule create < schedule.json
  $ ya-v0 schedule runs sched1 --limit 10`,
  wait: ` add|list|update|resolve [--session <id>] [options]
Track work outside the session, such as a job or remote worker, that will notify it.
A wait is a visible note: it starts and wakes nothing. The work wakes the session with
'ya-v0 send <sessionId> --resolves-wait <waitId>'. Default session: the calling one.
  add --label <text> [--wait-id <id>] [--source <name>] [--summary <text>]
    [--eta <when>] [--expires <when>] [--resource <tag>]... [--log <path>]
    [--state <path>] [--inspect <label:log|json|file|url:path>]...
    [--unit <name>] [--pid <n>] [--keep-alive]
  list [--status pending|resolved|all] [--all] [--limit <n>] [--cursor <c>]
  update <waitId> [--summary <text>] [--eta <when>] [--expires <when>] [--resource <tag>]...
    [--keep-alive]
  resolve <waitId> [--status completed|failed|cancelled] [--outcome <text>]
--keep-alive stops YA from closing the idle session until the wait settles or expires
(24 h by default, 30 days at most). Use it when a schedule or a job must reach a live session.
<when> is a duration from now (90s, 30m, 4h, 2d, 1w) or RFC 3339 with an offset or Z.
Writes accept ${KEY_HELP}; use RFC 3339 times with it, so a retry is identical.
  $ ya-v0 wait add --label 'g11 eval' --wait-id job:g11 --eta 4h --log run.log
  $ ya-v0 wait add --label 'weekday schedule' --keep-alive --expires 30d
  $ ya-v0 wait resolve job:g11 --status failed --outcome 'out of memory'`,
  waits: ` [--session <id>] [--status pending|resolved|all] [--all]
Same as 'ya-v0 wait list'.
  $ ya-v0 waits --session s1 --text`,
  roster: `
List sessions managed by the calling project boss, across projects, with state,
running turn age and queued inputs. Exits 11 if the catalog is incomplete.
  $ ya-v0 roster --text`,
  adopt: ` <sessionId> ${KEY_HELP}
Put a session under the calling project boss. Use roster to inspect membership.
  $ ya-v0 adopt s1`,
  release: ` <sessionId> ${KEY_HELP}
Remove a session from its boss. Use roster to inspect membership.
  $ ya-v0 release s1`,
  "api-help": ` [<operation> | --topic <sessions|create|control|schedules|errors>]
Print the target's HTTP API help. Use a case-sensitive operation ID or a topic
for focused help.
  $ ya-v0 api-help createSession
  $ ya-v0 api-help --topic control`,
  "api-schema": ` [<operation>]
Print the target's OpenAPI JSON. Pass a case-sensitive operation ID to focus the
response. Omitting it can produce a large document.
  $ ya-v0 api-schema createSession`,
  help: ` [<command>]
Show the command index or full options and examples for one command.
  $ ya-v0 help new`,
};

function showHelp(cmd) {
  if (!cmd) process.stdout.write(HELP_TEXT);
  else {
    if (!Object.hasOwn(COMMAND_HELP, cmd)) throw unknownCommand(cmd);
    const receipt = [
      "new",
      "send",
      "respond",
      "cancel",
      "stop",
      "receipt",
      "router-account",
    ].includes(cmd);
    const turn = ["new", "send", "follow"].includes(cmd);
    const observerTimeout =
      turn || cmd === "receipt" || cmd === "router-account";
    process.stdout.write(
      `Usage: ya-v0 ${cmd}${COMMAND_HELP[cmd]}
Global options: ya-v0 --help
Exit: 0 OK, 2 usage, 4 denied/missing, 11 transport${receipt ? ", 10 failure, 12 uncertain" : ""}${observerTimeout ? ", 13 timeout" : ""}${turn ? ", 14 blocked" : ""}.
acli: 1
`,
    );
  }
  return EXIT_SUCCESS;
}

function unknownCommand(cmd) {
  return new CliError(
    "unknown_command",
    `Unknown command '${cmd}'. Run 'ya-v0 --help' for usage.`,
    EXIT_USAGE,
  );
}

function launchIdleTimeout(flags, cmd) {
  const timeout = flags["idle-timeout"];
  if (timeout === undefined && !flags["stop-on-idle"]) return;
  if (
    cmd !== "new" ||
    (timeout !== undefined &&
      (flags["stop-on-idle"] ||
        !/^\d+(?:\.\d+)?$/.test(timeout) ||
        Number(timeout) > Number.MAX_SAFE_INTEGER / 1000))
  ) {
    throw new CliError(
      "invalid_argument",
      "Use ya-v0 new with either --stop-on-idle or --idle-timeout <nonnegative seconds>",
      EXIT_USAGE,
    );
  }
  return flags["stop-on-idle"] ? 0 : Number(timeout);
}

/** Rejects a blank folder, which would otherwise resolve to this directory. */
function assertWorktreeFlag(worktree) {
  if (worktree !== undefined && !worktree.trim())
    throw new CliError(
      "invalid_argument",
      "--worktree needs the path of an existing linked Git worktree",
      EXIT_USAGE,
    );
}

function routerFlag(flags, key, alias) {
  if (flags[key] !== undefined && flags[alias] !== undefined) {
    throw new CliError(
      "invalid_argument",
      `Specify only one of --${key} and --${alias}`,
      EXIT_USAGE,
    );
  }
  return flags[key] ?? flags[alias];
}

/**
 * The folder as the target server knows it. Only a relative path to a server
 * on this machine is relative to this directory.
 */
function targetWorktreePath(worktree, conn, serverId) {
  const { hostname } = new URL(conn.baseUrl);
  const local =
    serverId === "self" &&
    (conn.transport === "unix" ||
      hostname === "localhost" ||
      hostname === "[::1]" ||
      /^127(?:\.\d+){3}$/.test(hostname));
  return local && !path.isAbsolute(worktree)
    ? path.resolve(worktree)
    : worktree;
}

const DURATION_MS = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** Date.parse carries an impossible day, such as February 30, into March. */
function parseTime(text) {
  const [, year, month, day] =
    /^(\d{4})-(\d{2})-(\d{2})T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/i.exec(text) ?? [];
  if (!day) return Number.NaN;
  const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
  const real =
    date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() + 1 === Number(month) &&
    date.getUTCDate() === Number(day);
  return real ? Date.parse(text) : Number.NaN;
}

/** A duration from now (before it with -1), or an RFC 3339 time, as the latter. */
export function parseWhen(value, flag, now = Date.now(), direction = 1) {
  const text = value.trim();
  const at = /^(?:\d+(?:\.\d+)?[smhdw])+$/.test(text)
    ? [...text.matchAll(/([\d.]+)([smhdw])/g)].reduce(
        (sum, [, count, unit]) =>
          sum + direction * Number(count) * DURATION_MS[unit],
        now,
      )
    : parseTime(text);
  const date = new Date(at);
  if (Number.isNaN(date.getTime()))
    throw new CliError(
      "invalid_argument",
      `${flag} needs a duration such as 30m, 4h or 2d, or an RFC 3339 time with an offset or Z`,
      EXIT_USAGE,
    );
  return date.toISOString();
}

const MAX_SEARCH_PAGES = 50;

/** Follows pages, which can be empty, until enough sessions matched. */
async function searchSessions(conn, serverId, { flags, positionals, emit }) {
  const q = positionals.slice(1).join(" ").trim();
  if (!q)
    throw new CliError(
      "missing_argument",
      "Usage: ya-v0 search <text>",
      EXIT_USAGE,
    );
  const limit = flags.limit
    ? parseNumber(flags.limit, "--limit", { min: 1, max: 100 })
    : 20;
  const now = Date.now();
  const query = {
    q,
    since: parseWhen(flags.since ?? "24h", "--since", now, -1),
    before: flags.before
      ? parseWhen(flags.before, "--before", now, -1)
      : new Date(now).toISOString(),
    provider: flags.provider,
    role: flags.role,
    raw: flags.raw ? "true" : undefined,
    projectId:
      flags.project || flags.cwd
        ? await resolveProjectId(conn, serverId, flags)
        : undefined,
  };
  let cursor = flags.cursor;
  let found = 0;
  let searched = 0;
  let candidates = 0;
  let incomplete = false;
  const titleOnly = new Set();
  const unread = [];
  for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    const data = await apiJson(conn, {
      pathname: `${serverBase(serverId)}/session-search`,
      query: { ...query, limit: limit - found, cursor },
    });
    for (const item of data.items) emit(item, formatSearchText(item));
    found += data.items.length;
    searched += data.coverage.searched;
    candidates = data.coverage.candidates;
    for (const provider of data.coverage.titleOnly) titleOnly.add(provider);
    unread.push(...data.coverage.unread);
    incomplete ||= data.catalog?.complete === false;
    cursor = data.nextCursor;
    if (!cursor || found >= limit) break;
  }
  const hints = [
    `searched ${searched} of ${candidates} ${flags.raw ? "files" : "sessions"} changed since ${query.since}`,
  ];
  if (cursor)
    hints.push(
      `more to search: pass --cursor '${cursor}' --since ${query.since} --before ${query.before}`,
    );
  else if (searched < candidates && !flags.cursor)
    hints.push("the rest changed during the search: search again");
  if (titleOnly.size)
    hints.push(`only titles searched for ${[...titleOnly].join(", ")}`);
  if (unread.length)
    hints.push(
      `${unread.length} not read whole: ${unread.slice(0, 10).join(", ")}${unread.length > 10 ? ", …" : ""}`,
    );
  if (incomplete)
    hints.push("catalog incomplete, so missing entries are uncertain");
  process.stderr.write(`# ${hints.join(". ")}\n`);
  return EXIT_SUCCESS;
}

function formatSearchText(item) {
  const more = item.matchCount - item.matches.length;
  return [
    [
      item.sessionId,
      item.provider,
      item.updatedAt,
      item.title ?? item.file ?? "",
    ].join("\t"),
    ...item.matches.map(
      (match) =>
        `  ${match.field}${match.line ? `:${match.line}` : ""}\t${match.timestamp ?? "-"}\t${match.preview.replace(/\s+/g, " ")}${match.messageId ? `\n    ya-v0 read ${item.sessionId} --around ${match.messageId}` : ""}`,
    ),
    ...(more > 0 ? [`  and ${more} earlier`] : []),
  ].join("\n");
}

/** The session named, or the one this launch belongs to. */
async function waitSession(conn, serverId, flags) {
  if (flags.session) return flags.session;
  const me = await apiJson(conn, { pathname: "/v0/me" });
  const own = serverId === "self" || serverId === me.server?.id;
  if (own && me.session?.id) return me.session.id;
  throw new CliError(
    "missing_session_id",
    own
      ? "This connection has no session of its own; pass --session <id>"
      : "The calling session is not on that server; pass --session <id>",
    EXIT_USAGE,
  );
}

async function assertSessionWaits(conn, base) {
  const { sessionWaits } = await apiJson(conn, {
    pathname: `${base}/capabilities`,
  });
  if (sessionWaits !== true)
    throw new CliError(
      "unsupported",
      "The target server does not support session waits",
    );
}

/** The fields `wait add` and `wait update` share. */
function waitTimingFields(flags) {
  return {
    ...(flags.summary !== undefined ? { summary: flags.summary } : {}),
    ...(flags.eta !== undefined
      ? { expectedAt: parseWhen(flags.eta, "--eta") }
      : {}),
    ...(flags.expires !== undefined
      ? { expiresAt: parseWhen(flags.expires, "--expires") }
      : {}),
    ...(flags.resource ? { resources: flags.resource } : {}),
    ...(flags["keep-alive"] ? { keepAlive: true } : {}),
  };
}

/** Another reader has another working directory, so files are absolute. */
function inspectEntry(label, kind, target) {
  const isUrl = kind === "url" || /^https?:/i.test(target);
  return { label, kind, path: isUrl ? target : path.resolve(target) };
}

function waitInspectFields(flags) {
  const inspect = [
    ...(flags.log ? [inspectEntry("log", "log", flags.log)] : []),
    ...(flags.state ? [inspectEntry("state", "json", flags.state)] : []),
    ...(flags.inspect ?? []).map((entry) => {
      const [, label, kind, target] =
        /^([^:]+):(log|json|file|url):(.+)$/.exec(entry) ?? [];
      if (!target)
        throw new CliError(
          "invalid_argument",
          "--inspect needs <label>:<log|json|file|url>:<path>",
          EXIT_USAGE,
        );
      return inspectEntry(label, kind, target);
    }),
  ];
  return inspect.length ? { inspect } : {};
}

function waitLivenessFields(flags) {
  if (flags.pid === undefined && !flags.unit) return {};
  const pid = Number(flags.pid);
  if (flags.pid !== undefined && !/^[1-9]\d{0,9}$/.test(flags.pid))
    throw new CliError(
      "invalid_argument",
      "--pid needs a process id",
      EXIT_USAGE,
    );
  return {
    liveness: {
      kind: flags.pid === undefined ? "systemd-user-service" : "pid",
      ...(flags.pid === undefined ? {} : { pid }),
      ...(flags.unit ? { unit: flags.unit } : {}),
      // The server may be another host, where this pid means something else.
      host: hostname(),
    },
  };
}

/** One line of plain text: another program's text must not drive a terminal. */
function printable(value) {
  return String(value).replace(/[\p{Cc}\u2028\u2029]/gu, (char) => {
    const named = { "\n": "\\n", "\r": "\\r", "\t": "\\t" }[char];
    return named ?? `\\u${char.codePointAt(0).toString(16).padStart(4, "0")}`;
  });
}

function formatWait(wait) {
  return [
    wait.waitId,
    `${wait.status}${wait.overdue ? " (overdue)" : ""}`,
    wait.label,
    `${wait.expectedAt ? `eta=${wait.expectedAt} ` : ""}expires=${wait.expiresAt}${wait.keepAlive ? " keep-alive" : ""}`,
  ]
    .map(printable)
    .join("\t");
}

function waitUsage() {
  return new CliError(
    "invalid_argument",
    "Usage: ya-v0 wait add --label <text> | list | update <waitId> | resolve <waitId>. See 'ya-v0 wait --help'.",
    EXIT_USAGE,
  );
}

/** What a `wait` write sends below the session's waits, checked first. */
function waitWrite(verb, waitId, flags) {
  if (verb === "add") {
    if (waitId || !flags.label?.trim()) throw waitUsage();
    return {
      suffix: "",
      body: {
        source: flags.source ?? "custom",
        label: flags.label,
        ...(flags["wait-id"] ? { waitId: flags["wait-id"] } : {}),
        ...waitTimingFields(flags),
        ...waitInspectFields(flags),
        ...waitLivenessFields(flags),
      },
    };
  }
  if (!waitId) throw waitUsage();
  if (verb === "update") {
    const body = waitTimingFields(flags);
    if (!Object.keys(body).length) throw waitUsage();
    return { suffix: `/${encode(waitId)}/update`, body };
  }
  return {
    suffix: `/${encode(waitId)}/resolve`,
    body: {
      ...(flags.status ? { status: flags.status } : {}),
      ...(flags.outcome !== undefined ? { outcome: flags.outcome } : {}),
    },
  };
}

async function runWait({ conn, serverId, flags, positionals, emit }) {
  const base = serverBase(serverId);
  const [verb, waitId, ...rest] =
    positionals[0] === "waits"
      ? ["list", ...positionals.slice(1)]
      : positionals.slice(1);
  if (!["add", "list", "update", "resolve"].includes(verb) || rest.length)
    throw waitUsage();
  if (verb === "list") {
    if (waitId || (flags.all && flags.status && flags.status !== "all"))
      throw waitUsage();
    const sessionId = await waitSession(conn, serverId, flags);
    for await (const wait of allItems(
      conn,
      `${base}/sessions/${encode(sessionId)}/waits`,
      flags,
      { status: flags.all ? "all" : flags.status },
    ))
      emit(wait, formatWait(wait));
    return EXIT_SUCCESS;
  }
  const { suffix, body } = waitWrite(verb, waitId, flags);
  const sessionId = await waitSession(conn, serverId, flags);
  if (verb === "add") await assertSessionWaits(conn, base);
  const wait = await postJson(
    conn,
    `${base}/sessions/${encode(sessionId)}/waits${suffix}`,
    flags,
    body,
  );
  emit(wait, formatWait(wait));
  return EXIT_SUCCESS;
}

/**
 * Refuses a resume whose waits could not be settled after it, while nothing is
 * sent yet. Only a peer adds such limits to what the resume itself needs.
 */
async function assertWaitsResolvable(conn, serverId, waitIds) {
  if (serverId === "self") return;
  const me = await apiJson(conn, { pathname: "/v0/me" });
  if (serverId === me.server?.id) return;
  const refuse = (reason) => {
    throw new CliError(
      "wait_not_resolvable",
      `The session is stopped, so its waits need resolveWait after a resume, but ${reason}. Nothing was sent; retry without --resolves-wait to send the prompt alone.`,
    );
  };
  const slashed = waitIds.find((waitId) => waitId.includes("/"));
  if (slashed !== undefined)
    refuse(`another server's path cannot name wait ${printable(slashed)}`);
  const { operations } = await apiJson(conn, {
    pathname: `${serverBase(serverId)}/access`,
  });
  if (!operations?.includes("resolveWait"))
    refuse("that server does not grant it");
}

/**
 * Resuming takes no resolvesWaitIds, so settle those waits after the resume is
 * accepted. The prompt is already sent, so a failure is reported, not thrown:
 * failing the command would invite a retry that sends the prompt twice.
 */
async function resolveAnsweredWaits(conn, base, sessionId, waitIds) {
  const waitResolutionErrors = [];
  for (const waitId of waitIds) {
    try {
      await postJson(
        conn,
        `${base}/sessions/${encode(sessionId)}/waits/${encode(waitId)}/resolve`,
        {},
        {},
      );
    } catch (error) {
      if (["wait_not_found", "wait_already_resolved"].includes(error?.code))
        continue;
      const message = error?.message ?? String(error);
      waitResolutionErrors.push({
        waitId,
        code: error?.code ?? "unknown",
        message,
      });
      process.stderr.write(
        `Prompt accepted, but wait ${printable(waitId)} was not resolved: ${printable(message)}\n`,
      );
    }
  }
  return waitResolutionErrors.length
    ? {
        unresolvedWaitIds: waitResolutionErrors.map(({ waitId }) => waitId),
        waitResolutionErrors,
      }
    : {};
}

export async function runCli(argv, env = process.env) {
  const { flags, positionals } = parseArgs(argv);
  const cmd = positionals[0];
  if (flags.help || !cmd || cmd === "help")
    return showHelp(cmd === "help" ? positionals[1] : cmd);

  const taskHeader = newTaskHeader(flags, positionals);
  const idleTimeoutSeconds = launchIdleTimeout(flags, cmd);
  assertWorktreeFlag(flags.worktree);
  const format = flags.format || (process.stdout.isTTY ? "pretty" : "json");
  if (!flags.acliQuiet && !env.ACLI_QUIET) {
    process.stderr.write("# acli: 1\n");
  }
  const emit = makeEmitter(format);
  // Text output has no line of its own for these, so it shows the document.
  const emitDocument = (doc) => emit(doc, JSON.stringify(doc, null, 2));
  const conn = resolveConnection(flags, env);
  const serverId = flags.server || "self";
  const base = serverBase(serverId);

  switch (cmd) {
    case "status": {
      const [root, me, access] = await Promise.all([
        apiJson(conn, { pathname: "/v0" }),
        apiJson(conn, { pathname: "/v0/me" }),
        apiJson(conn, { pathname: `${base}/access` }),
      ]);
      const ops = access.operations ?? [];
      const result = {
        transport: conn.transport,
        endpoint: conn.transport === "unix" ? conn.socketPath : conn.baseUrl,
        serverId: root.serverId,
        revision: root.revision,
        principal: me.principal ?? access.principal,
        session: me.session ?? null,
        managementEnabled:
          ops.includes("createSession") && ops.includes("createInput"),
        operations: ops,
      };
      emit(
        result,
        `server=${result.serverId} revision=${result.revision} management=${result.managementEnabled} endpoint=${result.endpoint}`,
      );
      return EXIT_SUCCESS;
    }

    case "api-help":
    case "api-schema": {
      const help = cmd === "api-help";
      const doc = await apiJson(conn, {
        pathname: help
          ? `${base}/help`
          : `${serverId === "self" ? "/v0" : base}/schema`,
        query: {
          operation: positionals[1],
          topic: help ? flags.topic : undefined,
        },
      });
      // Markdown reads, and counts, worse as one JSON string.
      if (help && typeof doc?.raw === "string")
        process.stdout.write(`${doc.raw}\n`);
      else emitDocument(doc);
      return EXIT_SUCCESS;
    }

    case "capabilities":
    case "inbox": {
      emitDocument(await apiJson(conn, { pathname: `${base}/${cmd}` }));
      return EXIT_SUCCESS;
    }

    case "providers": {
      for await (const item of allItems(conn, `${base}/providers`, flags))
        emit(item, item.id);
      return EXIT_SUCCESS;
    }

    case "session":
    case "relationships": {
      const sessionId = requiredId(positionals, cmd, "<sessionId>");
      const detail = `${base}/sessions/${encode(sessionId)}`;
      emitDocument(
        await apiJson(
          conn,
          cmd === "session"
            ? { pathname: detail }
            : {
                pathname: `${detail}/relationships`,
                query: {
                  limit: flags.limit,
                  cursor: flags.cursor,
                  ...(flags.related
                    ? {
                        includeRelated: true,
                        relatedLimit: flags.limit,
                        relatedCursor: flags["related-cursor"],
                      }
                    : {}),
                },
              },
        ),
      );
      return EXIT_SUCCESS;
    }

    case "label":
    case "inbox-visibility": {
      const sessionId = requiredId(positionals, cmd, "<sessionId> <value>");
      const values = positionals.slice(2);
      if (
        Boolean(flags.clear) === values.length > 0 ||
        (cmd === "inbox-visibility" && values.length > 1)
      )
        throw new CliError(
          "invalid_argument",
          cmd === "label"
            ? "Usage: ya-v0 label <sessionId> <label>... | --clear"
            : "Usage: ya-v0 inbox-visibility <sessionId> default|active-only|attention-only | --clear",
          EXIT_USAGE,
        );
      const value = flags.clear ? null : cmd === "label" ? values : values[0];
      emit(
        await postJson(
          conn,
          `${base}/sessions/${encode(sessionId)}/metadata`,
          flags,
          cmd === "label" ? { labels: value } : { inboxVisibility: value },
        ),
        `updated ${sessionId}`,
      );
      return EXIT_SUCCESS;
    }

    case "router-account": {
      const sessionId = requiredId(positionals, cmd, "<sessionId>");
      const named = Boolean(flags.pool && flags.account);
      if (
        named === Boolean(flags.direct) ||
        (flags.direct && (flags.pool || flags.account || flags.router))
      )
        throw new CliError(
          "invalid_argument",
          "Usage: ya-v0 router-account <sessionId> --pool <id> --account <id> [--router <id>] | --direct",
          EXIT_USAGE,
        );
      const receipt = await postJson(
        conn,
        `${base}/sessions/${encode(sessionId)}/router-account`,
        flags,
        flags.direct
          ? { direct: true }
          : {
              routerPoolId: flags.pool,
              routerAccountId: flags.account,
              ...(flags.router ? { routerId: flags.router } : {}),
            },
      );
      const settled = await awaitReceipt(conn, serverId, receipt, { emit });
      assertReceiptAccepted(serverId, settled);
      emit(settled, `receipt=${settled.id} state=${settled.state}`);
      return EXIT_SUCCESS;
    }

    case "schedules": {
      const query = { projectId: flags.project, state: flags.state };
      for await (const item of allItems(
        conn,
        `${base}/schedules`,
        flags,
        query,
      ))
        emit(item, `${item.id}\t${item.state ?? ""}\t${item.name ?? ""}`);
      return EXIT_SUCCESS;
    }

    case "schedule": {
      const [, verb, id] = positionals;
      const root = `${base}/schedules`;
      const usage = new CliError(
        "invalid_argument",
        "Usage: ya-v0 schedule create | show|runs|update|pause|resume|delete|run <scheduleId>",
        EXIT_USAGE,
      );
      if (verb === "create" ? id : !id) throw usage;
      const one = `${root}/${encode(id ?? "")}`;
      if (verb === "show") emitDocument(await apiJson(conn, { pathname: one }));
      else if (verb === "runs")
        for await (const run of allItems(conn, `${one}/runs`, flags))
          emitDocument(run);
      else if (verb === "create" || verb === "update")
        emitDocument(
          await postJson(
            conn,
            verb === "create" ? root : `${one}/update`,
            flags,
            await readStdinJson(),
          ),
        );
      else if (["pause", "resume", "delete", "run"].includes(verb))
        emitDocument(await postJson(conn, `${one}/${verb}`, flags, {}));
      else throw usage;
      return EXIT_SUCCESS;
    }

    case "wait":
    case "waits":
      return await runWait({ conn, serverId, flags, positionals, emit });

    case "servers": {
      const data = await apiJson(conn, { pathname: "/v0/servers" });
      for (const item of data.items ?? []) {
        emit(item, `${item.id}\t${item.label || item.hostname || ""}`);
      }
      return EXIT_SUCCESS;
    }

    case "projects": {
      if (flags.match) {
        const projectId = await resolveProjectId(conn, serverId, {
          cwd: flags.match,
        });
        emit({ projectId, matchedPath: path.resolve(flags.match) }, projectId);
        return EXIT_SUCCESS;
      }
      const limit = flags.limit
        ? parseNumber(flags.limit, "--limit", { min: 1, max: 100 })
        : undefined;
      for await (const items of projectPages(conn, serverId, limit)) {
        for (const item of items)
          emit(item, `${item.id}\t${item.path ?? item.name ?? ""}`);
      }
      return EXIT_SUCCESS;
    }

    case "models": {
      if (!flags.provider) {
        throw new CliError(
          "missing_provider",
          "--provider is required",
          EXIT_USAGE,
        );
      }
      const { data, raw } = await apiResponse(conn, {
        pathname: `${base}/selection`,
        query: {
          provider: flags.provider,
          routing: flags.routing || "direct",
        },
      });
      if (flags.raw) process.stdout.write(raw);
      else {
        const selection = compactSelection(data);
        if (format === "text") {
          for (const model of selection.models ?? [])
            emit(model, formatModelText(model));
        } else emit(selection);
      }
      return EXIT_SUCCESS;
    }

    case "usage": {
      const data = await apiJson(conn, {
        pathname: `${base}/provider-usage`,
        query: { provider: flags.provider },
      });
      for (const item of data.items ?? []) {
        const lines = (item.windows ?? []).map((w) =>
          [
            item.provider,
            w.label ?? w.category ?? "account",
            w.windowMinutes ? `${w.windowMinutes / 60}h` : "-",
            `${Math.round(w.remainingPercent)}% left`,
            w.resetsAt
              ? `${Date.parse(w.resetsAt) > Date.now() ? "resets" : "already reset"} ${w.resetsAt}`
              : "-",
            `read ${item.observedAt}`,
          ].join("\t"),
        );
        emit(item, lines.join("\n") || `${item.provider}\t${item.status}`);
      }
      return EXIT_SUCCESS;
    }

    case "sessions": {
      const projectId =
        flags.project || flags.cwd
          ? await resolveProjectId(conn, serverId, flags)
          : undefined;
      const limit = flags.limit
        ? parseNumber(flags.limit, "--limit", { min: 1, max: 100 })
        : 50;
      let cursor = flags.cursor;
      let incomplete = false;
      let repeatedCursor = false;
      const maxPages = flags.all ? MAX_SESSION_PAGES : 1;
      const seenSessions = new Set();
      const seenCursors = new Set();
      for (let page = 0; page < maxPages; page++) {
        if (flags.all) seenCursors.add(cursor);
        const data = await apiJson(conn, {
          pathname: `${base}/sessions`,
          query: { projectId, limit, cursor },
        });
        const apiClientFilter = normalizeApiClient(flags["api-client"]);
        for (const item of data.items ?? []) {
          if (
            apiClientFilter &&
            normalizeApiClient(item.apiClient) !== apiClientFilter
          )
            continue;
          if (flags.all) {
            if (seenSessions.has(item.id)) continue;
            seenSessions.add(item.id);
          }
          emit(
            item,
            [
              item.id,
              item.provider ?? "",
              item.apiClient ?? "-",
              item.title ?? "",
              [item.state ?? "", formatLoad(sessionLoad(item))]
                .filter(Boolean)
                .join(" "),
            ].join("\t"),
          );
        }
        incomplete ||= data.catalog?.complete === false;
        cursor = data.nextCursor;
        if (!cursor) break;
        if (seenCursors.has(cursor)) {
          repeatedCursor = true;
          break;
        }
      }
      const hints = [];
      if (repeatedCursor)
        hints.push(
          `session pagination stopped because cursor ${cursor} repeated`,
        );
      else if (cursor)
        hints.push(
          `more sessions available: pass --cursor ${cursor}${flags.all ? ` --all (${maxPages}-page cap reached)` : " or --all"}`,
        );
      if (incomplete)
        hints.push("catalog incomplete, so missing entries are uncertain");
      if (hints.length) process.stderr.write(`# ${hints.join(". ")}\n`);
      return EXIT_SUCCESS;
    }

    case "search":
      return searchSessions(conn, serverId, { flags, positionals, emit });

    case "new": {
      const router = routerFlag(flags, "router-id", "router");
      const pool = routerFlag(flags, "router-pool-id", "pool");
      const account = routerFlag(flags, "router-account-id", "account");
      const bootChoices = [
        Boolean(flags["boot-none"]),
        flags["boot-text"] !== undefined,
        flags["boot-file"] !== undefined,
      ].filter(Boolean).length;
      if (bootChoices > 1) {
        throw new CliError(
          "invalid_argument",
          "Specify at most one of --boot-none, --boot-text, or --boot-file",
          EXIT_USAGE,
        );
      }
      const prompt =
        flags.prompt !== undefined ? flags.prompt : await readStdinText();
      if (!flags.project) {
        const rawCwd = flags.cwd || process.cwd();
        if (candidatePaths(rawCwd).some(isTemporaryProjectPath)) {
          throw new CliError(
            "temporary_cwd",
            `Refusing temporary directory ${path.resolve(rawCwd)} as --cwd; pass --cwd <owning-repo> (add the folder in YA first to use --project <id>, or use --worktree <path> for a worktree).`,
            EXIT_USAGE,
          );
        }
      }
      const projectId = await resolveProjectId(conn, serverId, flags);
      if (flags.worktree !== undefined) {
        const { createSessionWorktree } = await apiJson(conn, {
          pathname: `${base}/capabilities`,
        });
        if (!createSessionWorktree)
          throw new CliError(
            "worktree_unsupported",
            "This server is too old to start a session in a worktree; update Yep Anywhere there",
          );
      }

      if (
        flags.routing !== undefined &&
        flags.routing !== "direct" &&
        flags.routing !== "aar"
      ) {
        throw new CliError(
          "invalid_argument",
          "--routing must be direct or aar",
          EXIT_USAGE,
        );
      }
      const body = {
        projectId,
        ...(flags.worktree !== undefined
          ? {
              worktreePath: targetWorktreePath(flags.worktree, conn, serverId),
            }
          : {}),
        idleTimeoutSeconds,
        ...(flags.provider ? { provider: flags.provider } : {}),
        prompt,
        ...(flags.model ? { model: flags.model } : {}),
        ...(flags.thinking ? { thinking: flags.thinking } : {}),
        ...(flags["permission-mode"]
          ? { permissionMode: flags["permission-mode"] }
          : {}),
        ...(flags.routing === "direct" ? { routing: "direct" } : {}),
        ...(flags["service-tier"]
          ? { serviceTier: flags["service-tier"] }
          : {}),
        ...(router ? { routerId: router } : {}),
        ...(pool ? { routerPoolId: pool } : {}),
        ...(account ? { routerAccountId: account } : {}),
        ...(flags["router-policy"]
          ? { routerPolicy: flags["router-policy"] }
          : {}),
        ...(flags["api-client"]
          ? { apiClient: normalizeApiClient(flags["api-client"]) }
          : {}),
        ...(flags.title !== undefined ? { title: flags.title } : {}),
        ...(await attachFiles(conn, serverId, projectId, flags)),
      };
      if (flags["boot-none"]) {
        body.bootInstructions = { text: "" };
      } else if (flags["boot-text"] !== undefined) {
        body.bootInstructions = { text: flags["boot-text"] };
      } else if (flags["boot-file"] !== undefined) {
        body.bootInstructions = { path: path.resolve(flags["boot-file"]) };
      }

      const idempotencyKey = flags["idempotency-key"] || randomUUID();
      const initialReceipt = await apiJson(conn, {
        method: "POST",
        pathname: `${base}/sessions`,
        headers: { "Idempotency-Key": idempotencyKey },
        body,
      });
      const waitTimeout = parseNumber(
        flags["wait-timeout"] ?? 1800,
        "--wait-timeout",
      );

      const settled = await awaitReceipt(conn, serverId, initialReceipt, {
        timeoutSec: waitTimeout > 0 ? Math.min(waitTimeout, 120) : 120,
        emit,
      });
      assertReceiptAccepted(serverId, settled);

      const acceptedRecord = {
        type: "accepted",
        sessionId: settled.sessionId,
        receiptId: settled.id,
        idempotencyKey,
        projectId: settled.projectId,
        provider: settled.launch?.provider ?? flags.provider,
        ...(settled.launch ? { launch: settled.launch } : {}),
      };
      emit(
        acceptedRecord,
        flags.detach
          ? `session=${settled.sessionId} receipt=${settled.id}`
          : null,
      );
      if (flags.detach) return EXIT_SUCCESS;

      return await followSessionTurn(conn, serverId, settled.sessionId, {
        timeoutSec: waitTimeout,
        requireChange: true,
        allowStartupRetry: true,
        failOnRequest: !flags["no-block-exit"],
        emit,
      });
    }

    case "send": {
      const sessionId = requiredId(positionals, cmd, "<sessionId>");

      if (flags.compact && flags.attach)
        throw new CliError(
          "invalid_argument",
          "--attach goes with a prompt, not --compact",
          EXIT_USAGE,
        );
      const delivery = sendDelivery(flags);
      if (delivery.steerAfterSeconds) await assertDeliveryDeadline(conn, base);
      const resolvesWaitIds = flags["resolves-wait"];
      if (resolvesWaitIds) await assertSessionWaits(conn, base);

      // Snapshot current revision/last agent message before sending so we wait for a new reply.
      let baselineRevision = null;
      let baselineAgentId = null;
      if (!flags.detach && !flags.compact) {
        try {
          const snap = await apiJson(conn, {
            pathname: `${base}/sessions/${encode(sessionId)}/conversation`,
          });
          baselineRevision = snap.revision ?? null;
          baselineAgentId = lastAgentMessage(snap)?.id ?? null;
        } catch {
          // Session may be launching or unavailable; continue without baseline.
        }
      }

      const body = flags.compact
        ? {
            type: "compact",
            ...(flags.instructions ? { instructions: flags.instructions } : {}),
          }
        : {
            type: "prompt",
            text: await sendPrompt(flags, taskHeader),
            ...(flags.attach
              ? await attachFiles(
                  conn,
                  serverId,
                  (
                    await apiJson(conn, {
                      pathname: `${base}/sessions/${encode(sessionId)}`,
                    })
                  ).projectId,
                  flags,
                )
              : {}),
          };
      const idempotencyKey = flags["idempotency-key"] || randomUUID();
      const post = (operation, content) =>
        apiJson(conn, {
          method: "POST",
          pathname: `${base}/sessions/${encode(sessionId)}/${operation}`,
          headers: { "Idempotency-Key": idempotencyKey },
          body: content,
        });
      let resumed = false;
      const initialReceipt = await post("inputs", {
        ...body,
        ...delivery,
        ...(resolvesWaitIds ? { resolvesWaitIds } : {}),
      }).catch(async (error) => {
        // Nothing was accepted: the session has no process, so its next
        // prompt goes with starting one. The caller's own key names one
        // operation, and a retry under two could send the prompt twice.
        if (
          error?.code === "session_not_running" &&
          body.type === "prompt" &&
          !flags["idempotency-key"]
        ) {
          if (resolvesWaitIds)
            await assertWaitsResolvable(conn, serverId, resolvesWaitIds);
          resumed = true;
          return post("resume", {
            prompt: body.text,
            ...(body.attachmentIds
              ? { attachmentIds: body.attachmentIds }
              : {}),
          });
        }
        throw error;
      });
      const waitTimeout = parseNumber(
        flags["wait-timeout"] ?? 1800,
        "--wait-timeout",
      );

      const settled = await awaitReceipt(conn, serverId, initialReceipt, {
        timeoutSec: waitTimeout > 0 ? Math.min(waitTimeout, 240) : 240,
        expectDelivery: Boolean(flags.compact),
        emit,
      });
      assertReceiptAccepted(serverId, settled);
      const unresolved =
        resumed && resolvesWaitIds
          ? await resolveAnsweredWaits(conn, base, sessionId, resolvesWaitIds)
          : {};
      const load =
        flags.detach && !resumed
          ? await readSessionLoad(conn, base, settled.sessionId || sessionId)
          : undefined;

      emit(
        {
          type: "accepted",
          sessionId: settled.sessionId || sessionId,
          receiptId: settled.id,
          idempotencyKey,
          delivery: settled.delivery,
          completion: settled.completion,
          ...load,
          ...unresolved,
        },
        flags.detach || flags.compact
          ? `accepted receipt=${settled.id} delivery=${settled.delivery} completion=${settled.completion}${load ? [` state=${load.state}`, formatLoad({ ...load, queued: undefined }), `queued=${load.queued ?? "unknown"}`].filter(Boolean).join(" ") : ""}`
          : null,
      );
      if (load?.turnSeconds !== undefined && load.queued >= 1) {
        const srv = serverId === "self" ? "" : ` --server ${serverId}`;
        const thisInputQueued =
          settled.input?.status === "queued" ||
          (settled.input === undefined &&
            settled.delivery !== "consumed" &&
            settled.delivery !== "cancelled");
        const queuedWithoutSteer =
          thisInputQueued &&
          !flags.compact &&
          !delivery.steerAfterSeconds &&
          delivery.delivery !== "steer";
        if (queuedWithoutSteer && load.queued === 1)
          process.stderr.write(
            `# Queued behind an active turn (turn=${formatAge(load.turnSeconds)}) and will not be read until it ends. Cancel with 'ya-v0${srv} cancel-input ${sessionId} ${settled.id}' and resend with '--delivery steer' if it should reach the turn now.\n`,
          );
        else if (queuedWithoutSteer)
          process.stderr.write(
            `# ${load.queued} inputs wait behind this active turn (turn=${formatAge(load.turnSeconds)}) and will not be read until it ends. List them with 'ya-v0${srv} inputs ${sessionId}', drop superseded ones with 'ya-v0${srv} cancel-input ${sessionId} <inputId>', or use '--delivery steer' to reach the turn now.\n`,
          );
        else if (load.queued > 1)
          process.stderr.write(
            `# ${load.queued} inputs wait behind this turn. List them with 'ya-v0${srv} inputs ${sessionId}' and drop superseded ones with 'ya-v0${srv} cancel-input ${sessionId} <inputId>'\n`,
          );
      }
      if (flags.detach || flags.compact) return EXIT_SUCCESS;

      return await followSessionTurn(
        conn,
        serverId,
        settled.sessionId || sessionId,
        {
          timeoutSec: waitTimeout,
          baselineRevision,
          baselineAgentId,
          requireChange: true,
          failOnRequest: !flags["no-block-exit"],
          emit,
        },
      );
    }

    case "follow": {
      const sessionId = requiredId(positionals, cmd, "<sessionId>");
      const timeoutSec = parseNumber(flags.timeout ?? 1800, "--timeout");
      return await followSessionTurn(conn, serverId, sessionId, {
        afterCursor: flags.after,
        timeoutSec,
        requireChange: false,
        failOnRequest: !flags["no-block-exit"],
        emit,
      });
    }

    case "read": {
      const sessionId = requiredId(positionals, cmd, "<sessionId>");
      const neighbors = (flag) =>
        flags[flag] === undefined
          ? undefined
          : parseNumber(flags[flag], `--${flag}`, { min: 0, max: 10 });
      const conv = await apiJson(conn, {
        pathname: `${base}/sessions/${encode(sessionId)}/conversation`,
        query: {
          around: flags.around,
          before: neighbors("before"),
          after: neighbors("after"),
          maxMessages: flags.limit
            ? parseNumber(flags.limit, "--limit", { min: 1, max: 100 })
            : undefined,
          tailCompactions: flags["tail-compactions"]
            ? parseNumber(flags["tail-compactions"], "--tail-compactions", {
                min: 1,
                max: 20,
              })
            : undefined,
        },
      });
      emit(conv, formatConversationText(conv));
      return EXIT_SUCCESS;
    }

    case "scope": {
      const sessionId = requiredId(positionals, cmd, "<sessionId>");
      const scope = await apiJson(conn, {
        pathname: `${base}/sessions/${encode(sessionId)}/scope`,
      });
      emit(scope, formatScopeText(scope));
      return EXIT_SUCCESS;
    }

    case "roster": {
      // An older server ignores the filter and would list every session.
      const capabilities = await apiJson(conn, {
        pathname: `${base}/capabilities`,
      });
      if (!capabilities.sessionBossFilter) {
        throw new CliError(
          "unsupported",
          "This server cannot list the sessions under a boss; it needs an update or a restart",
          EXIT_NOT_FOUND_OR_DENIED,
        );
      }
      let cursor;
      do {
        const data = await apiJson(conn, {
          pathname: `${base}/sessions`,
          query: { boss: "caller", limit: 100, cursor },
        });
        if (data.catalog?.complete === false) {
          throw new CliError(
            "catalog_not_ready",
            "The server is still reading its sessions, so this list could be incomplete; try again shortly",
            EXIT_TRANSPORT_FAILURE,
          );
        }
        for (const item of data.items ?? []) {
          emit(
            item,
            [
              item.id,
              item.state ?? "",
              item.provider ?? "",
              item.title ?? "",
              ...[formatLoad(sessionLoad(item))].filter(Boolean),
            ].join("\t"),
          );
        }
        cursor = data.nextCursor ?? undefined;
      } while (cursor);
      return EXIT_SUCCESS;
    }

    case "adopt":
    case "release": {
      const sessionId = requiredId(positionals, cmd, "<sessionId>");
      const session = await postJson(
        conn,
        `${base}/sessions/${encode(sessionId)}/metadata`,
        flags,
        {
          boss: cmd === "adopt" ? "caller" : null,
        },
      );
      emit(
        session,
        `${cmd === "adopt" ? "adopted" : "released"} ${session.id}\t${session.title ?? ""}`,
      );
      return EXIT_SUCCESS;
    }

    case "title": {
      const [, sessionId, title, ...rest] = positionals;
      // A blank title would clear the current one without saying so.
      const valid = flags.clear
        ? title === undefined
        : title?.trim() && !rest.length;
      if (!sessionId || !valid) {
        throw new CliError(
          "invalid_argument",
          'Usage: ya-v0 title <sessionId> "<title>" (quoted, not blank) or ya-v0 title <sessionId> --clear',
          EXIT_USAGE,
        );
      }
      const session = await postJson(
        conn,
        `${base}/sessions/${encode(sessionId)}/metadata`,
        flags,
        {
          title: flags.clear ? null : title,
        },
      );
      emit(session, `titled ${session.id}\t${session.title ?? ""}`);
      return EXIT_SUCCESS;
    }

    case "receipt": {
      const receiptId = positionals[1];
      if (!receiptId) {
        throw new CliError(
          "missing_receipt_id",
          "Usage: ya-v0 receipt <receiptId>",
          EXIT_USAGE,
        );
      }
      const initial = await apiJson(conn, {
        pathname: `${base}/receipts/${encode(receiptId)}`,
      });
      if (!flags.follow) {
        emit(
          initial,
          `receipt=${initial.id} kind=${initial.kind} state=${initial.state} session=${initial.sessionId ?? "-"}`,
        );
        return initial.state === "failed"
          ? EXIT_PROVIDER_FAILURE
          : initial.state === "uncertain"
            ? EXIT_UNCERTAIN
            : EXIT_SUCCESS;
      }
      const timeoutSec = parseNumber(flags.timeout ?? 120, "--timeout");
      const settled = await awaitReceipt(conn, serverId, initial, {
        timeoutSec,
        emit,
      });
      assertReceiptAccepted(serverId, settled);
      emit(
        settled,
        `receipt=${settled.id} kind=${settled.kind} state=${settled.state} session=${settled.sessionId ?? "-"}`,
      );
      return EXIT_SUCCESS;
    }

    case "requests": {
      const sessionId = requiredId(positionals, cmd, "<sessionId>");
      const data = await apiJson(conn, {
        pathname: `${base}/sessions/${encode(sessionId)}/requests`,
      });
      for (const item of data.items ?? []) {
        emit(
          item,
          `${item.id}\t${item.kind}\tcanRespond=${item.canRespond}\t${item.description}`,
        );
      }
      return EXIT_SUCCESS;
    }

    case "respond":
    case "cancel":
    case "stop": {
      const sessionId = positionals[1];
      const requestId = positionals[2];
      let operation = cmd;
      let body = {};
      if (cmd === "respond") {
        if (!sessionId || !requestId)
          throw new CliError(
            "missing_arguments",
            "Usage: ya-v0 respond <sessionId> <requestId> --allow|--deny",
            EXIT_USAGE,
          );
        const answers = await questionAnswers(conn, base, positionals, flags);
        const allow = Boolean(flags.allow || flags.approve || answers);
        if (allow === Boolean(flags.deny))
          throw new CliError(
            "invalid_argument",
            "Specify exactly one of --allow or --deny, or answer a question",
            EXIT_USAGE,
          );
        operation = `requests/${encode(requestId)}/response`;
        body = { response: allow ? "approve" : "deny", answers };
      } else {
        requiredId(positionals, cmd, "<sessionId>");
      }
      const timeoutFlag =
        flags["wait-timeout"] !== undefined ? "wait-timeout" : "timeout";
      const timeoutSec = parseNumber(
        flags[timeoutFlag] ?? 30,
        `--${timeoutFlag}`,
      );
      const receipt = await postJson(
        conn,
        `${base}/sessions/${encode(sessionId)}/${operation}`,
        flags,
        body,
      );
      let settled = receipt;
      if (!flags.detach && !isReceiptSettled(receipt)) {
        emit({ type: "receipt", receipt });
        try {
          settled = await awaitReceipt(conn, serverId, receipt, {
            timeoutSec,
            emit,
          });
        } catch (error) {
          const recovery = receiptRecovery(serverId, receipt.id);
          const message =
            error instanceof Error ? error.message : String(error);
          const followError =
            error instanceof CliError ? error.code : undefined;
          throw new CliError(
            "uncertain_after_acceptance",
            followError === "observer_timeout"
              ? message
              : `Could not follow accepted receipt ${receipt.id}: ${message}. Continue with: ${recovery.resume.command.join(" ")}`,
            EXIT_UNCERTAIN,
            {
              ...(error instanceof CliError ? error.details : undefined),
              followError,
              ...recovery,
            },
          );
        }
      }
      assertReceiptAccepted(serverId, settled);
      emit(settled, `${cmd} receipt=${settled.id} state=${settled.state}`);
      return EXIT_SUCCESS;
    }

    case "inputs": {
      const sessionId = requiredId(positionals, cmd, "<sessionId>");
      const data = await apiJson(conn, {
        pathname: `${base}/sessions/${encode(sessionId)}/inputs`,
      });
      for (const item of data.items ?? []) {
        emit(
          item,
          [
            item.id,
            item.type,
            item.delivery ?? "-",
            item.status,
            item.createdAt,
            item.deliveryDeadlineAt
              ? `steer-at=${item.deliveryDeadlineAt}`
              : "-",
            (item.text ?? "").replace(/\s+/g, " ").slice(0, 80),
          ].join("\t"),
        );
      }
      return EXIT_SUCCESS;
    }

    case "cancel-input": {
      const sessionId = positionals[1];
      const inputId = positionals[2];
      if (!sessionId || !inputId) {
        throw new CliError(
          "missing_arguments",
          "Usage: ya-v0 cancel-input <sessionId> <inputId>",
          EXIT_USAGE,
        );
      }
      const receipt = await postJson(
        conn,
        `${base}/sessions/${encode(sessionId)}/inputs/${encode(inputId)}/cancel`,
        flags,
        {},
      );
      emit(
        receipt,
        `cancel-input receipt=${receipt.id} state=${receipt.state}`,
      );
      return EXIT_SUCCESS;
    }

    default:
      throw unknownCommand(cmd);
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMain) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const exitCode =
        err instanceof CliError ? err.exitCode : EXIT_TRANSPORT_FAILURE;
      const code = err instanceof CliError ? err.code : "unexpected_error";
      const message = err instanceof Error ? err.message : String(err);
      const envelope = {
        ok: false,
        exit_code: exitCode,
        error: {
          code,
          message,
          ...(err instanceof CliError && err.details
            ? { details: err.details }
            : {}),
        },
      };
      process.stderr.write(`${JSON.stringify(envelope)}\n`);
      process.exitCode = exitCode;
    });
}
