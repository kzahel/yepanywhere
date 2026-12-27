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

    const req = transportMod.request(options, (res) => {
      const chunks = [];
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
    req.on("error", (err) => {
      reject(
        new CliError(
          "transport_error",
          `Request ${method} ${pathname} failed: ${err.message}`,
          EXIT_TRANSPORT_FAILURE,
        ),
      );
    });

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
  if (status === 409 || status === 503) {
    return new CliError(code, message, EXIT_TRANSPORT_FAILURE, {
      status,
      body: data,
    });
  }
  return new CliError(code, message, EXIT_TRANSPORT_FAILURE, {
    status,
    body: data,
  });
}

async function apiJson(conn, req) {
  const res = await requestJson(conn, req);
  if (res.status < 200 || res.status >= 300) {
    throw classifyHttpError(res.status, res.data, req.pathname);
  }
  return res.data;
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
      emit({
        type: "waitExpired",
        phase: "receipt",
        receiptId: receipt.id,
        state: receipt.state,
        resume: {
          command: ["ya-v0", "receipt", receipt.id, "--follow"],
        },
      });
      throw new CliError(
        "observer_timeout",
        `Timed out waiting for receipt ${receipt.id} (state=${receipt.state}); continue with: ya-v0 receipt ${receipt.id} --follow`,
        EXIT_OBSERVER_TIMEOUT,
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

function assertReceiptAccepted(receipt) {
  if (receipt.state === "failed") {
    throw new CliError(
      receipt.failure?.code || "provider_failed",
      receipt.failure?.message || `Receipt ${receipt.id} failed.`,
      EXIT_PROVIDER_FAILURE,
      { receipt },
    );
  }
  if (receipt.state === "uncertain") {
    throw new CliError(
      "uncertain_after_acceptance",
      `Receipt ${receipt.id} is uncertain. Inspect with: ya-v0 receipt ${receipt.id}`,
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

function resumeFollowCommand(sessionId, cursor, timeoutSec) {
  const cmd = ["ya-v0", "follow", sessionId];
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
      const cmd = resumeFollowCommand(sessionId, cursor, timeoutSec);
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

export function parseArgs(argv) {
  const flags = {
    server: "self",
    format: null,
    acliQuiet: false,
    help: false,
  };
  const positionals = [];
  const valueFlags = new Set([
    "server",
    "socket",
    "url",
    "token",
    "match",
    "provider",
    "routing",
    "project",
    "cwd",
    "worktree",
    "api-client",
    "limit",
    "model",
    "thinking",
    "permission-mode",
    "title",
    "service-tier",
    "router-pool-id",
    "router-account-id",
    "router-policy",
    "boot-text",
    "boot-file",
    "idle-timeout",
    "prompt",
    "idempotency-key",
    "wait-timeout",
    "timeout",
    "after",
    "tail-compactions",
    "instructions",
    "above",
    "on-exceed",
    "attach",
    "router",
    "pool",
    "account",
    "state",
    "cursor",
    "related-cursor",
  ]);
  const boolFlags = new Set([
    "json",
    "pretty",
    "text",
    "acli-quiet",
    "help",
    "boot-none",
    "stop-on-idle",
    "detach",
    "compact",
    "new-task",
    "follow",
    "allow",
    "clear",
    "approve",
    "deny",
    "no-block-exit",
    "direct",
    "related",
  ]);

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

    if (boolFlags.has(key)) {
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

    if (valueFlags.has(key)) {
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
      if (key === "attach") flags.attach = [...(flags.attach ?? []), val];
      else flags[key] = val;
      continue;
    }

    throw new CliError("unknown_flag", `Unknown option --${key}`, EXIT_USAGE);
  }

  return { flags, positionals };
}

const HELP_TEXT = `Usage: ya-v0 <command> [options]

Thin acli driver for Yep Anywhere HTTP API v0 (local Unix socket, loopback, or peer servers).
Inside a YA session the connection comes from the environment.

Typical use:
  ya-v0 status                       Which session is this, and what may it do?
  ya-v0 projects --match "$PWD"      This directory's projectId.
  echo "Fix X" | ya-v0 new --cwd "$PWD" --model opus --detach
                                     Start a session; prints its id at once.
  ya-v0 follow <sessionId>           Wait until it finishes or needs an answer.
  echo "Also Y" | ya-v0 send <sessionId>
                                     Follow up and wait for the reply.

Global options:
  --server <id>         Target serverId (default: self)
  --socket <path>       Explicit Unix HTTP socket (overrides AGENT_YA_V0_SOCKET)
  --url <url>           Explicit base URL (overrides AGENT_YA_V0_URL / AGENT_SERVER_URL)
  --token <token>       Explicit bearer token
  --json                Compact JSONL output (default for pipes/agents)
  --pretty              Indented JSON output
  --text                Human/agent readable summary where supported
  --acli-quiet          Suppress stderr acli banner

Commands:
  status
      Inspect /v0, /v0/me, and effective /v0/servers/<server>/access.
  servers
      List addressable servers (self + peers).
  projects [--match <path>]
      List projects, or resolve a path/cwd to its matching projectId.
  capabilities
      What the target server implements.
  providers
      List provider harnesses and the controls each supports.
  api-help [<operation>]
      The HTTP API's own help, for exact fields (e.g. createSchedule).
  models --provider <codex|claude|antigravity> [--routing <direct|aar>]
      List valid model IDs and supported thinking levels from /selection.
  usage [--provider <id>]
      Remaining 5-hour, weekly and model limits of direct subscription logins.
      Claude and Codex are read now; Antigravity shows YA's last reading only.
  sessions [--project <id>] [--cwd <path>] [--api-client <name>] [--limit N]
      List sessions.
  new [--provider <id>] [--model <id|short name>] [options]
      Create a native session. Prompt from --prompt <text> or stdin.
      Without --provider the model picks it (opus, sol, or a saved short name);
      without either, the server's saved New Session defaults apply.
      Options: --project <id> | --cwd <path>, --thinking <lvl>,
        --worktree <path> (run in this existing linked Git worktree of the
        project; the path is on the target server),
        --permission-mode <default|acceptEdits|plan|bypassPermissions|auto>,
        --routing <direct>, --service-tier <id>, --api-client <name>,
        --title <title> (not needed for antigravity, which titles its own),
        --stop-on-idle | --idle-timeout <seconds> (0 stops when safely idle).
        Default: server idle limit capped at prompt cache expiry + 60s.
        Stopping releases the process. Session history remains resumable.
        --attach <file> (repeatable; sends a local file with the prompt),
        --boot-none | --boot-text <str> | --boot-file <abs-path>,
        --idempotency-key <key>, --detach, --wait-timeout <s> (default: 1800),
        --no-block-exit.
  send <sessionId> [options]
      Queue a follow-up prompt (from --prompt or stdin) or --compact. A
      prompt without --idempotency-key resumes a session that is not running.
      --new-task [--above 150k|60%|always] [--on-exceed compact|clear]
        Add a /new-task line before the prompt (default compact at 150k).
        Keep any sender prefix at the start of the prompt.
      Options: --attach <file> (repeatable), --compact, --instructions <text>,
        --idempotency-key <key>,
        --detach, --wait-timeout <s> (default: 1800), --no-block-exit.
  follow <sessionId> [--after <cursor>] [--timeout <s>] [--no-block-exit]
      Follow conversation updates until idle, blocked (exit 14), or timeout (exit 13).
  read <sessionId> [--limit N] [--tail-compactions N]
      Read current compact conversation snapshot.
  session <sessionId>
      Show one session: state, settings, routing, labels.
  relationships <sessionId> [--related]
      What created it and what it started; --related adds recorded links.
      Options: --limit <n>, --cursor <c>, --related-cursor <c>
  inbox
      This server's Inbox, in priority tiers.
  scope <sessionId>
      Bring a session's readable conversation file up to date and print its
      path, with the user's first and latest messages and the transcript path.
  roster
      For a project's boss session: list the sessions under it, from every
      project, with their state.
  adopt <sessionId>
      For a project's boss session: put a session under it.
  release <sessionId>
      For a project's boss session: take a session out from under it.
  title <sessionId> <title> | title <sessionId> --clear
      Rename a session, or bring back its own title.
  label <sessionId> <label>... | --clear
      Replace a session's labels, or remove them all.
  inbox-visibility <sessionId> default|active-only|attention-only | --clear
      Choose when a session appears in the Inbox.
  router-account <sessionId> --pool <id> --account <id> [--router <id>] | --direct
      Move a session to another router account, or to the direct login.
  schedules [--project <id>] [--state active|paused|completed]
      List schedules. Create or change one only when the user asked for
      scheduled work, never for your own polling or retries.
  schedule create | update <scheduleId>
      From JSON on stdin; see ya-v0 api-help createSchedule for the fields.
  schedule show|runs|pause|resume|delete|run <scheduleId>
      Inspect, pause, resume, delete, or run once now.
  receipt <receiptId> [--follow] [--timeout <s>]
      Read or follow an operation receipt.
  requests <sessionId>
      List pending permission requests or blocking questions.
  respond <sessionId> <requestId> --allow|--deny [--idempotency-key <key>]
      Approve or deny a pending permission request.
  inputs <sessionId>
      List pending queued inputs for a session.
  cancel-input <sessionId> <inputId> [--idempotency-key <key>]
      Cancel a pending queued input.
  cancel <sessionId> [--idempotency-key <key>]
      Interrupt an active turn.
  stop <sessionId> [--idempotency-key <key>]
      Stop a session's provider process.

Exit codes:
  0  success / completed
  2  usage or argument error
  4  not found, unauthorized, or v0 management disabled
  10 provider or launch failure
  11 transport failure before acceptance
  12 uncertain delivery after acceptance
  13 observer wait timeout expired (turn continues)
  14 blocked on pending permission request or question

acli: 1
`;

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

export async function runCli(argv, env = process.env) {
  const { flags, positionals } = parseArgs(argv);
  const cmd = positionals[0];
  if (flags.help || !cmd || cmd === "help") {
    process.stdout.write(HELP_TEXT);
    return EXIT_SUCCESS;
  }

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

    case "api-help": {
      const doc = await apiJson(conn, {
        pathname: `${base}/help`,
        query: { operation: positionals[1] },
      });
      // Markdown reads, and counts, worse as one JSON string.
      if (typeof doc?.raw === "string") process.stdout.write(`${doc.raw}\n`);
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
      assertReceiptAccepted(settled);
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
      const data = await apiJson(conn, {
        pathname: `${base}/selection`,
        query: {
          provider: flags.provider,
          routing: flags.routing || "direct",
        },
      });
      if (format === "text") {
        for (const m of data.models ?? []) {
          const efforts = Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts
                .map((e) => e.reasoningEffort)
                .join(",")
            : Array.isArray(m.supportedEffortLevels)
              ? m.supportedEffortLevels.join(",")
              : "";
          process.stdout.write(
            `${m.id}${m.resolvedModel ? ` (${m.resolvedModel})` : ""}${efforts ? `\tefforts=${efforts}` : ""}\n`,
          );
        }
      } else {
        emit(data);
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
          ? await resolveProjectId(conn, serverId, {
              project: flags.project,
              cwd: flags.cwd,
            })
          : undefined;
      const limit = flags.limit
        ? parseNumber(flags.limit, "--limit", { min: 1, max: 100 })
        : 50;
      const data = await apiJson(conn, {
        pathname: `${base}/sessions`,
        query: { projectId, limit },
      });
      let items = data.items ?? [];
      if (flags["api-client"]) {
        items = items.filter((s) => s.apiClient === flags["api-client"]);
      }
      for (const item of items) {
        emit(
          item,
          `${item.id}\t${item.provider ?? ""}\t${item.apiClient ?? "-"}\t${item.title ?? ""}`,
        );
      }
      return EXIT_SUCCESS;
    }

    case "new": {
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
      const projectId = await resolveProjectId(conn, serverId, {
        project: flags.project,
        cwd: flags.cwd,
      });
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
        ...(flags.routing ? { routing: flags.routing } : {}),
        ...(flags["service-tier"]
          ? { serviceTier: flags["service-tier"] }
          : {}),
        ...(flags["router-pool-id"]
          ? { routerPoolId: flags["router-pool-id"] }
          : {}),
        ...(flags["router-account-id"]
          ? { routerAccountId: flags["router-account-id"] }
          : {}),
        ...(flags["router-policy"]
          ? { routerPolicy: flags["router-policy"] }
          : {}),
        ...(flags["api-client"] ? { apiClient: flags["api-client"] } : {}),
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
      const waitTimeout =
        flags["wait-timeout"] !== undefined
          ? parseNumber(flags["wait-timeout"], "--wait-timeout", { min: 0 })
          : 1800;

      const settled = await awaitReceipt(conn, serverId, initialReceipt, {
        timeoutSec: waitTimeout > 0 ? Math.min(waitTimeout, 120) : 120,
        emit,
      });
      assertReceiptAccepted(settled);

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
      const sessionId = positionals[1];
      if (!sessionId) {
        throw new CliError(
          "missing_session_id",
          "Usage: ya-v0 send <sessionId>",
          EXIT_USAGE,
        );
      }

      if (flags.compact && flags.attach)
        throw new CliError(
          "invalid_argument",
          "--attach goes with a prompt, not --compact",
          EXIT_USAGE,
        );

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
      const initialReceipt = await post("inputs", body).catch((error) => {
        // Nothing was accepted: the session has no process, so its next
        // prompt goes with starting one. The caller's own key names one
        // operation, and a retry under two could send the prompt twice.
        if (
          error?.code === "session_not_running" &&
          body.type === "prompt" &&
          !flags["idempotency-key"]
        )
          return post("resume", {
            prompt: body.text,
            ...(body.attachmentIds
              ? { attachmentIds: body.attachmentIds }
              : {}),
          });
        throw error;
      });
      const waitTimeout =
        flags["wait-timeout"] !== undefined
          ? parseNumber(flags["wait-timeout"], "--wait-timeout", { min: 0 })
          : 1800;

      const settled = await awaitReceipt(conn, serverId, initialReceipt, {
        timeoutSec: waitTimeout > 0 ? Math.min(waitTimeout, 240) : 240,
        expectDelivery: Boolean(flags.compact),
        emit,
      });
      assertReceiptAccepted(settled);

      emit(
        {
          type: "accepted",
          sessionId: settled.sessionId || sessionId,
          receiptId: settled.id,
          idempotencyKey,
          delivery: settled.delivery,
          completion: settled.completion,
        },
        flags.detach || flags.compact
          ? `accepted receipt=${settled.id} delivery=${settled.delivery} completion=${settled.completion}`
          : null,
      );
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
      const sessionId = positionals[1];
      if (!sessionId) {
        throw new CliError(
          "missing_session_id",
          "Usage: ya-v0 follow <sessionId>",
          EXIT_USAGE,
        );
      }
      const timeoutSec =
        flags.timeout !== undefined
          ? parseNumber(flags.timeout, "--timeout", { min: 0 })
          : 1800;
      return await followSessionTurn(conn, serverId, sessionId, {
        afterCursor: flags.after,
        timeoutSec,
        requireChange: false,
        failOnRequest: !flags["no-block-exit"],
        emit,
      });
    }

    case "read": {
      const sessionId = positionals[1];
      if (!sessionId) {
        throw new CliError(
          "missing_session_id",
          "Usage: ya-v0 read <sessionId>",
          EXIT_USAGE,
        );
      }
      const conv = await apiJson(conn, {
        pathname: `${base}/sessions/${encode(sessionId)}/conversation`,
        query: {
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
      const sessionId = positionals[1];
      if (!sessionId) {
        throw new CliError(
          "missing_session_id",
          "Usage: ya-v0 scope <sessionId>",
          EXIT_USAGE,
        );
      }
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
            `${item.id}\t${item.state ?? ""}\t${item.provider ?? ""}\t${item.title ?? ""}`,
          );
        }
        cursor = data.nextCursor ?? undefined;
      } while (cursor);
      return EXIT_SUCCESS;
    }

    case "adopt":
    case "release": {
      const sessionId = positionals[1];
      if (!sessionId) {
        throw new CliError(
          "missing_session_id",
          `Usage: ya-v0 ${cmd} <sessionId>`,
          EXIT_USAGE,
        );
      }
      const session = await apiJson(conn, {
        method: "POST",
        pathname: `${base}/sessions/${encode(sessionId)}/metadata`,
        headers: {
          "Idempotency-Key": flags["idempotency-key"] || randomUUID(),
        },
        body: { boss: cmd === "adopt" ? "caller" : null },
      });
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
      const session = await apiJson(conn, {
        method: "POST",
        pathname: `${base}/sessions/${encode(sessionId)}/metadata`,
        headers: {
          "Idempotency-Key": flags["idempotency-key"] || randomUUID(),
        },
        body: { title: flags.clear ? null : title },
      });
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
      const timeoutSec =
        flags.timeout !== undefined
          ? parseNumber(flags.timeout, "--timeout", { min: 0 })
          : 120;
      const settled = await awaitReceipt(conn, serverId, initial, {
        timeoutSec,
        emit,
      });
      assertReceiptAccepted(settled);
      emit(
        settled,
        `receipt=${settled.id} kind=${settled.kind} state=${settled.state} session=${settled.sessionId ?? "-"}`,
      );
      return EXIT_SUCCESS;
    }

    case "requests": {
      const sessionId = positionals[1];
      if (!sessionId) {
        throw new CliError(
          "missing_session_id",
          "Usage: ya-v0 requests <sessionId>",
          EXIT_USAGE,
        );
      }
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

    case "respond": {
      const sessionId = positionals[1];
      const requestId = positionals[2];
      if (!sessionId || !requestId) {
        throw new CliError(
          "missing_arguments",
          "Usage: ya-v0 respond <sessionId> <requestId> --allow|--deny",
          EXIT_USAGE,
        );
      }
      const allow = Boolean(flags.allow || flags.approve);
      const deny = Boolean(flags.deny);
      if (allow === deny) {
        throw new CliError(
          "invalid_argument",
          "Specify exactly one of --allow or --deny",
          EXIT_USAGE,
        );
      }
      const idempotencyKey = flags["idempotency-key"] || randomUUID();
      const receipt = await apiJson(conn, {
        method: "POST",
        pathname: `${base}/sessions/${encode(sessionId)}/requests/${encode(requestId)}/response`,
        headers: { "Idempotency-Key": idempotencyKey },
        body: { response: allow ? "approve" : "deny" },
      });
      emit(receipt, `respond receipt=${receipt.id} state=${receipt.state}`);
      return EXIT_SUCCESS;
    }

    case "inputs": {
      const sessionId = positionals[1];
      if (!sessionId) {
        throw new CliError(
          "missing_session_id",
          "Usage: ya-v0 inputs <sessionId>",
          EXIT_USAGE,
        );
      }
      const data = await apiJson(conn, {
        pathname: `${base}/sessions/${encode(sessionId)}/inputs`,
      });
      for (const item of data.items ?? []) {
        emit(item, `${item.id}\t${item.type ?? ""}\t${item.state ?? ""}`);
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
      const receipt = await apiJson(conn, {
        method: "POST",
        pathname: `${base}/sessions/${encode(sessionId)}/inputs/${encode(inputId)}/cancel`,
        headers: {
          "Idempotency-Key": flags["idempotency-key"] || randomUUID(),
        },
        body: {},
      });
      emit(
        receipt,
        `cancel-input receipt=${receipt.id} state=${receipt.state}`,
      );
      return EXIT_SUCCESS;
    }

    case "cancel":
    case "stop": {
      const sessionId = positionals[1];
      if (!sessionId) {
        throw new CliError(
          "missing_session_id",
          `Usage: ya-v0 ${cmd} <sessionId>`,
          EXIT_USAGE,
        );
      }
      const receipt = await apiJson(conn, {
        method: "POST",
        pathname: `${base}/sessions/${encode(sessionId)}/${cmd}`,
        headers: {
          "Idempotency-Key": flags["idempotency-key"] || randomUUID(),
        },
        body: {},
      });
      const settled = await awaitReceipt(conn, serverId, receipt, {
        timeoutSec: 30,
        emit,
      });
      assertReceiptAccepted(settled);
      emit(settled, `${cmd} receipt=${settled.id} state=${settled.state}`);
      return EXIT_SUCCESS;
    }

    default:
      throw new CliError(
        "unknown_command",
        `Unknown command '${cmd}'. Run 'ya-v0 --help' for usage.`,
        EXIT_USAGE,
      );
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
