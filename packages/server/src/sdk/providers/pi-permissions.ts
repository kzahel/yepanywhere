/**
 * YA's permission-mode bridge for pi.
 *
 * pi runs its tools without asking anyone. YA's pi extension
 * (pi-yep-anywhere-extension.mjs) gates each `tool_call` when YA launches pi
 * with `YEP_PI_PERMISSION_GATE=1`: it opens an RPC `input` dialog titled
 * `yep-anywhere:tool-approval` whose placeholder carries the call as JSON, and
 * blocks the tool until the dialog answers. This module answers it through
 * YA's `onToolApproval`, which applies the session's standing permission mode
 * and rules at the moment of each call, so a mode change takes effect on the
 * next tool call without restarting pi.
 *
 * Every dialog gets an answer. pi waits indefinitely on an unanswered dialog,
 * so a malformed request, a missing callback, a throw or an aborted session
 * all deny the tool rather than leaving it pending, and dialogs from other
 * extensions are cancelled because a headless session has no one to show
 * them to.
 */

import { getLogger } from "../../logging/logger.js";
import type { CanUseTool, ToolApprovalResult } from "../types.js";
import type { PiExtensionUiRequest, PiRpcClient } from "./pi-rpc-client.js";
import { normalizePiTool } from "./pi-tools.js";

/** Dialog title the extension uses; repeated in pi-yep-anywhere-extension.mjs. */
export const PI_TOOL_APPROVAL_TITLE = "yep-anywhere:tool-approval";
/** Launch marker that enables the extension's gate; set only with a callback. */
export const PI_PERMISSION_GATE_ENV = "YEP_PI_PERMISSION_GATE";

/** pi dialog methods that block until answered; the rest are fire-and-forget. */
const PI_DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

/**
 * pi tools YA classifies under another canonical name for approval only.
 * pi's `find` takes `{ pattern, path?, limit? }`, the same as Glob, so plan and
 * default modes treat it as the read-only search it is.
 */
const PI_APPROVAL_ALIASES: Record<string, string> = { find: "Glob" };

/** The decision the extension parses from the dialog's value. */
export type PiToolApprovalDecision =
  | { allow: true }
  | { allow: false; reason: string; terminate?: true };

interface PiToolApprovalRequest {
  toolCallId?: string;
  toolName: string;
  input: unknown;
}

function parseApprovalRequest(
  placeholder: unknown,
): PiToolApprovalRequest | undefined {
  if (typeof placeholder !== "string") return undefined;
  try {
    const parsed = JSON.parse(placeholder) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return undefined;
    if (typeof parsed.toolName !== "string" || !parsed.toolName) {
      return undefined;
    }
    return {
      toolName: parsed.toolName,
      input: parsed.input,
      ...(typeof parsed.toolCallId === "string"
        ? { toolCallId: parsed.toolCallId }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/** The canonical tool name and input YA's mode rules classify. */
export function piToolForApproval(
  toolName: string,
  input: unknown,
): { name: string; input: Record<string, unknown> } {
  const normalized = normalizePiTool(toolName, input);
  return {
    name: PI_APPROVAL_ALIASES[normalized.name] ?? normalized.name,
    input: normalized.input,
  };
}

/**
 * The decision for YA's result. `updatedInput` is not applied: it is expressed
 * in YA's canonical fields, and pi's tool runs on its own.
 */
export function piDecisionFor(
  result: ToolApprovalResult,
): PiToolApprovalDecision {
  if (result.behavior === "allow") return { allow: true };
  return {
    allow: false,
    reason: result.message || "Denied by user",
    // A plain "No" stops the turn, as it does for Claude.
    ...(result.interrupt ? { terminate: true as const } : {}),
  };
}

/**
 * Answer pi's extension dialogs for this session; returns a detach function
 * that leaves later dialogs cancelled rather than unanswered.
 */
export function attachPiPermissionBridge(
  client: PiRpcClient,
  options: { onToolApproval?: CanUseTool; signal: AbortSignal },
): () => void {
  const log = getLogger();
  let detached = false;
  const cancelPending = new Set<() => void>();

  const answer = (id: string, fields: Record<string, unknown>) => {
    try {
      client.sendExtensionResponse({
        type: "extension_ui_response",
        id,
        ...fields,
      });
    } catch (error) {
      // pi has exited; nothing is waiting for the answer any more.
      log.debug({ id, error }, "pi: extension dialog answer not delivered");
    }
  };
  const decide = (id: string, decision: PiToolApprovalDecision) =>
    answer(id, { value: JSON.stringify(decision) });

  const approve = async (request: PiExtensionUiRequest) => {
    let settled = false;
    const settleOnce = (decision: PiToolApprovalDecision) => {
      if (settled) return;
      settled = true;
      decide(request.id, decision);
    };
    const call = parseApprovalRequest(request.placeholder);
    if (!call) {
      settleOnce({
        allow: false,
        reason: "Yep Anywhere could not read the tool approval request",
      });
      return;
    }
    const { onToolApproval, signal } = options;
    if (!onToolApproval || detached || signal.aborted) {
      settleOnce({
        allow: false,
        reason: "Yep Anywhere is not accepting tool approvals for this session",
      });
      return;
    }
    const tool = piToolForApproval(call.toolName, call.input);
    const onCancel = () => {
      settleOnce({ allow: false, reason: "Yep Anywhere session ended" });
    };
    cancelPending.add(onCancel);
    signal.addEventListener("abort", onCancel, { once: true });
    let decision: PiToolApprovalDecision;
    try {
      decision = piDecisionFor(
        await onToolApproval(tool.name, tool.input, { signal }),
      );
    } catch (error) {
      log.warn(
        { toolName: tool.name, toolCallId: call.toolCallId, error },
        "pi: tool approval failed; denying the tool",
      );
      decision = {
        allow: false,
        reason: "Yep Anywhere could not decide on this tool call",
      };
    } finally {
      cancelPending.delete(onCancel);
      signal.removeEventListener("abort", onCancel);
    }
    // An abort or detach while the decision was pending wins over an allow.
    if ((detached || signal.aborted) && decision.allow) {
      decision = { allow: false, reason: "Yep Anywhere session ended" };
    }
    settleOnce(decision);
  };

  client.onExtensionRequest((request) => {
    if (!PI_DIALOG_METHODS.has(request.method)) return;
    if (request.method === "input" && request.title === PI_TOOL_APPROVAL_TITLE)
      void approve(request);
    else answer(request.id, { cancelled: true });
  });

  return () => {
    if (detached) return;
    detached = true;
    for (const cancel of Array.from(cancelPending)) {
      cancel();
    }
    cancelPending.clear();
  };
}
