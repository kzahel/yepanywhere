import { randomUUID } from "node:crypto";
import type {
  PermissionRules,
  UserQuestionAnswers,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type {
  PermissionMode,
  SDKMessage,
  ToolApprovalResult,
  UserMessage,
} from "../sdk/types.js";
import {
  buildAskUserQuestionPrompt,
  getModeBasedToolApproval,
  isAskUserQuestionTool,
} from "./modeToolApproval.js";
import type {
  ProcessIdentity,
  ProcessLifecycleState,
} from "./process-lifecycle-state.js";
import { checkPermissionRules } from "./tool-permission-rules.js";
import type { InputRequest } from "./types.js";

/**
 * Pending tool approval request.
 * The SDK's canUseTool callback creates this and waits for respondToInput.
 */
interface PendingToolApproval {
  request: InputRequest;
  resolve: (result: ToolApprovalResult) => void;
}

/**
 * One process's permission mode and the tool approvals and questions waiting
 * on the user. The oldest request is the one shown; the rest wait their turn.
 */
export class ProcessToolApprovals {
  /** Pending tool approval requests (from canUseTool callback) - supports concurrent approvals */
  private pendingToolApprovals: Map<string, PendingToolApproval> = new Map();

  /** Order of pending approval request IDs for FIFO processing */
  private pendingToolApprovalQueue: string[] = [];

  /** Current permission mode for tool approvals */
  private _permissionMode: PermissionMode = "default";

  /** Codex mode applied at the latest successful thread or turn boundary. */
  private _appliedPermissionMode: PermissionMode | undefined;

  /** Permission rules for tool filtering (deny/allow patterns from API caller) */
  private _permissions: PermissionRules | undefined;

  /** Version counter for permission mode changes (for multi-tab sync) */
  private _modeVersion = 0;

  constructor(
    private readonly identity: ProcessIdentity,
    private readonly lifecycle: ProcessLifecycleState,
    /** Sends a denial's instructions to a provider that cannot return them. */
    private readonly queueFollowUp: (message: UserMessage) => {
      success: boolean;
      error?: string;
    },
    options: { permissionMode?: PermissionMode; permissions?: PermissionRules },
  ) {
    this._permissionMode = options.permissionMode ?? "default";
    this._permissions = options.permissions;
  }

  get permissionMode(): PermissionMode {
    return this._permissionMode;
  }

  get appliedPermissionMode(): PermissionMode | undefined {
    return this._appliedPermissionMode;
  }

  get permissions(): PermissionRules | undefined {
    return this._permissions;
  }

  get modeVersion(): number {
    return this._modeVersion;
  }

  get pendingCount(): number {
    return this.pendingToolApprovals.size;
  }

  /**
   * Update the standing permission mode for this process.
   * Increments modeVersion, emits for multi-tab sync, and applies the selected
   * approval policy to requests already waiting for user input.
   */
  setPermissionMode(mode: PermissionMode): void {
    this._permissionMode = mode;
    this._modeVersion++;
    this.lifecycle.emit({
      type: "mode-change",
      mode,
      version: this._modeVersion,
    });
    this.applySelectedModeToPendingApprovals();
  }

  /**
   * Record the permission mode accepted at a provider turn boundary.
   * This intentionally remains separate from the standing selector value.
   */
  setAppliedPermissionMode(mode: PermissionMode): void {
    if (this._appliedPermissionMode === mode) {
      return;
    }
    this._appliedPermissionMode = mode;
    this.lifecycle.emit({ type: "mode-applied", mode });
  }

  /**
   * Handle tool approval request from SDK's canUseTool callback.
   * This is called by the Supervisor when creating the session.
   * Behavior depends on current permission mode:
   * - default: Ask user for approval
   * - acceptEdits: Auto-approve Edit/Write tools, ask for others
   * - plan: Auto-approve read-only tools (Read, Glob, Grep, etc.), prompt for others
   * - bypassPermissions: Auto-approve all tools except AskUserQuestion
   */
  async handleToolApproval(
    toolName: string,
    input: unknown,
    options: {
      signal: AbortSignal;
      permissionMode?: PermissionMode;
    },
  ): Promise<ToolApprovalResult> {
    console.log(
      `[handleToolApproval] toolName=${toolName}, permissionMode=${this._permissionMode}, providerPermissionMode=${options.permissionMode ?? this._permissionMode}`,
    );

    // Check if aborted
    if (options.signal.aborted) {
      return {
        behavior: "deny",
        message: "Operation aborted",
        interrupt: true,
      };
    }

    const isUserQuestion = isAskUserQuestionTool(toolName);

    // Provider-native interviews are user questions, not permission decisions.
    // Always surface them so allow/deny rules cannot silently answer them.
    if (!isUserQuestion) {
      // Check permission rules (deny/allow patterns) before mode-based logic
      const permissionResult = checkPermissionRules(
        this._permissions,
        toolName,
        input,
      );
      if (permissionResult) {
        return permissionResult;
      }
    }

    // The provider may keep its sandbox/policy fixed for the active turn, but
    // YA's approval bridge follows the selected standing mode immediately.
    const modeApproval = getModeBasedToolApproval(
      this._permissionMode,
      toolName,
      input,
      isUserQuestion,
    );
    if (modeApproval) {
      return modeApproval;
    }

    // Default behavior: ask user for approval or an interview answer.
    const request: InputRequest = {
      id: randomUUID(),
      sessionId: this.identity.sessionId,
      type: isUserQuestion ? "question" : "tool-approval",
      prompt: isUserQuestion
        ? buildAskUserQuestionPrompt(input)
        : `Allow ${toolName}?`,
      toolName,
      toolInput: input,
      timestamp: new Date().toISOString(),
    };

    // Add to the pending approvals map and queue
    // The first pending approval is shown to the user, others wait in queue
    const isFirstPending = this.pendingToolApprovals.size === 0;

    // Create a promise that will be resolved by respondToInput
    return new Promise<ToolApprovalResult>((resolve) => {
      this.pendingToolApprovals.set(request.id, { request, resolve });
      this.pendingToolApprovalQueue.push(request.id);

      // Handle abort signal
      const onAbort = () => {
        if (this.pendingToolApprovals.has(request.id)) {
          this.pendingToolApprovals.delete(request.id);
          this.pendingToolApprovalQueue = this.pendingToolApprovalQueue.filter(
            (id) => id !== request.id,
          );
          // If this was the current request being shown, emit the next one
          if (isFirstPending) {
            this.emitNextPendingApproval();
          }
          resolve({
            behavior: "deny",
            message: "Operation aborted",
            interrupt: true,
          });
        }
      };

      options.signal.addEventListener("abort", onAbort, { once: true });

      // Only emit state change for the first pending approval
      // Subsequent approvals wait in queue until the first is resolved
      if (isFirstPending) {
        this.lifecycle.setState({ type: "waiting-input", request });
      }
    });
  }

  /**
   * Emit the next pending approval to the client, or transition to running if none left.
   */
  private emitNextPendingApproval(): void {
    const nextId = this.pendingToolApprovalQueue[0];
    if (nextId !== undefined) {
      const next = this.pendingToolApprovals.get(nextId);
      if (next) {
        this.lifecycle.setState({
          type: "waiting-input",
          request: next.request,
        });
        return;
      }
    }
    // No more pending approvals
    this.lifecycle.transitionToInTurnForWake("tool-approval-resolved");
  }

  /** Apply a newly selected standing mode to approvals already awaiting input. */
  private applySelectedModeToPendingApprovals(): void {
    let resolvedAny = false;
    for (const requestId of this.pendingToolApprovalQueue) {
      const pending = this.pendingToolApprovals.get(requestId);
      if (!pending) {
        continue;
      }
      const request = pending.request;
      const result = getModeBasedToolApproval(
        this._permissionMode,
        request.toolName ?? "",
        request.toolInput,
        request.type !== "tool-approval",
      );
      if (!result) {
        continue;
      }
      pending.resolve(result);
      this.pendingToolApprovals.delete(requestId);
      resolvedAny = true;
    }

    if (resolvedAny) {
      this.pendingToolApprovalQueue = this.pendingToolApprovalQueue.filter(
        (requestId) => this.pendingToolApprovals.has(requestId),
      );
      this.emitNextPendingApproval();
      return;
    }

    // Legacy mock harness requests do not install a callback promise. They
    // still obey Bypass, and obey Accept edits when the mock names its tool.
    if (
      this.pendingToolApprovals.size === 0 &&
      this.lifecycle.state.type === "waiting-input" &&
      getModeBasedToolApproval(
        this._permissionMode,
        this.lifecycle.state.request.toolName ?? "",
        this.lifecycle.state.request.toolInput,
        this.lifecycle.state.request.type !== "tool-approval",
      )
    ) {
      this.lifecycle.transitionToInTurnForWake("tool-approval-resolved");
    }
  }

  /**
   * Respond to a pending input request (tool approval).
   * Called from the API when user approves/denies a tool.
   * For AskUserQuestion, answers can be passed to update the tool input.
   * For deny with feedback, the feedback message is passed to the SDK.
   * Works for both real SDK (canUseTool callback) and mock SDK (input_request message).
   */
  respondToInput(
    requestId: string,
    response: "approve" | "deny",
    answers?: UserQuestionAnswers,
    feedback?: string,
  ): boolean {
    const pending = this.pendingToolApprovals.get(requestId);

    // For mock SDK: check if requestId matches the state's request
    if (!pending) {
      if (
        this.lifecycle.state.type === "waiting-input" &&
        this.lifecycle.state.request.id === requestId
      ) {
        // Mock SDK case - just transition back to idle/running
        this.lifecycle.transitionToInTurnForWake("tool-approval-resolved");
        return true;
      }
      return false;
    }

    // Build the result with optional updated input for AskUserQuestion.
    // If deny has feedback, use that as the message.
    const trimmedFeedback = feedback?.trim();
    const denyMessage = trimmedFeedback || "User denied permission";
    // If user just clicked "No" without feedback, set interrupt: true to stop retrying.
    // If user provided feedback, set interrupt: false so Claude can incorporate the guidance.
    const shouldInterrupt = response === "deny" && !trimmedFeedback;
    const result: ToolApprovalResult = {
      behavior: response === "approve" ? "allow" : "deny",
      message: response === "deny" ? denyMessage : undefined,
      interrupt: response === "deny" ? shouldInterrupt : undefined,
    };

    // If answers provided (AskUserQuestion), pass them as updatedInput
    if (answers && response === "approve") {
      const originalInput = pending.request.toolInput as {
        questions?: unknown[];
      };
      result.updatedInput = {
        ...originalInput,
        answers,
      };
    }

    // If EnterPlanMode is approved, switch to plan mode
    if (
      response === "approve" &&
      pending.request.toolName === "EnterPlanMode"
    ) {
      this.setPermissionMode("plan");
    }

    // If ExitPlanMode is approved, switch back to default mode
    if (response === "approve" && pending.request.toolName === "ExitPlanMode") {
      this.setPermissionMode("default");
    }

    pending.resolve(result);
    this.pendingToolApprovals.delete(requestId);
    this.pendingToolApprovalQueue = this.pendingToolApprovalQueue.filter(
      (id) => id !== requestId,
    );

    const codexApproval =
      this.identity.provider === "codex" ||
      this.identity.provider === "codex-oss";
    if (response === "deny" && trimmedFeedback && codexApproval) {
      const queued = this.queueFollowUp({
        text: `I denied that request. Instead: ${trimmedFeedback}`,
      });
      if (!queued.success) {
        getLogger().warn(
          {
            sessionId: this.identity.sessionId,
            processId: this.identity.id,
            error: queued.error,
          },
          "Failed to queue Codex deny feedback follow-up message",
        );
      }
    }

    // Emit the next pending approval, or transition to running if none left
    this.emitNextPendingApproval();

    return true;
  }

  /**
   * Get the current pending input request (first in queue), if any.
   * Works for both real SDK (canUseTool callback) and mock SDK (input_request message).
   */
  getPendingInputRequest(): InputRequest | null {
    if (this.lifecycle.state.type === "waiting-input") {
      return this.lifecycle.state.request;
    }
    return null;
  }

  resolvePendingToolApprovals(message: string): void {
    for (const pending of this.pendingToolApprovals.values()) {
      pending.resolve({
        behavior: "deny",
        message,
        interrupt: true,
        cancelled: true,
      });
    }
    this.pendingToolApprovals.clear();
    this.pendingToolApprovalQueue = [];
  }

  /**
   * Handle input_request message from mock SDK.
   * Real SDK uses canUseTool callback instead.
   */
  handleInputRequest(message: SDKMessage): void {
    if (!message.input_request) return;

    const request: InputRequest = {
      id: message.input_request.id,
      sessionId: this.identity.sessionId,
      type: message.input_request.type as InputRequest["type"],
      prompt: message.input_request.prompt,
      options: message.input_request.options,
      toolName: message.input_request.toolName,
      toolInput: message.input_request.toolInput,
      timestamp: new Date().toISOString(),
    };

    if (
      getModeBasedToolApproval(
        this._permissionMode,
        request.toolName ?? "",
        request.toolInput,
        request.type !== "tool-approval",
      )
    ) {
      return;
    }

    this.lifecycle.setState({ type: "waiting-input", request });
  }
}
