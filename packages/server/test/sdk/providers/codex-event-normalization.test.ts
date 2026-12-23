import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileTranscriptProjection } from "@yep-anywhere/shared/transcript/compiler";
import { getLogger } from "../../../src/logging/logger.js";
import { logSDKMessage } from "../../../src/sdk/messageLogger.js";
import { CodexProvider } from "../../../src/sdk/providers/codex.js";
import * as codexApprovals from "../../../src/sdk/providers/codex-approvals.js";
import * as codexItemConversion from "../../../src/sdk/providers/codex-item-conversion.js";
import * as codexLiveEventConversion from "../../../src/sdk/providers/codex-live-event-conversion.js";
import * as codexThreadParams from "../../../src/sdk/providers/codex-thread-params.js";
import * as codexTurnConsumer from "../../../src/sdk/providers/codex-turn-consumer.js";
import {
  CODEX_LIVE_TOOL_OUTPUT_HEAD_CHARS,
  CODEX_LIVE_TOOL_OUTPUT_TAIL_CHARS,
} from "../../../src/sdk/providers/codex-live-event-conversion.js";
import {
  codexAgentMessageDeltaFixtures,
  codexContextCompactionFixtures,
  codexInterruptedTurnFixtures,
  codexRawFunctionCallFixtures,
  createLiveEventState,
} from "./codex-event-fixtures.js";
import { codexConfigBuilders } from "./codex-config-source.js";

vi.mock("../../../src/sdk/messageLogger.js", () => ({
  logSDKMessage: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(logSDKMessage).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CodexProvider Event Normalization", () => {
  // Test helper to create a provider and access internal methods
  function createTestProvider(): CodexProvider {
    return new CodexProvider();
  }

  it("should have correct provider interface", () => {
    const provider = createTestProvider();

    expect(provider.name).toBe("codex");
    expect(provider.displayName).toBe("Codex");
    expect(typeof provider.isInstalled).toBe("function");
    expect(typeof provider.isAuthenticated).toBe("function");
    expect(typeof provider.getAuthStatus).toBe("function");
    expect(typeof provider.startSession).toBe("function");
  });

  it("logs raw Codex app-server notifications for sdk raw logging", () => {
    const provider = codexTurnConsumer as unknown as {
      logRawCodexNotification: (
        sessionId: string,
        notification: { method: string; params?: unknown },
      ) => void;
    };
    const notification = {
      method: "item/commandExecution/outputDelta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "item-1",
        delta: "chunk",
      },
    };

    provider.logRawCodexNotification("session-1", notification);

    expect(logSDKMessage).toHaveBeenCalledOnce();
    expect(logSDKMessage).toHaveBeenCalledWith(
      "session-1",
      {
        _rawSource: "codex_app_server_notification",
        ...notification,
      },
      { provider: "codex" },
    );
  });

  it("identifies live delta notifications for the backend suppression toggle", () => {
    const provider = codexTurnConsumer as unknown as {
      shouldSuppressLiveDeltaNotification: (
        notification: {
          method: string;
          params?: unknown;
        },
        options: {
          cwd: string;
          shouldEmitLiveDeltas?: () => boolean;
        },
      ) => boolean;
    };
    const liveDeltaMethods = [
      "item/agentMessage/delta",
      "item/plan/delta",
      "item/reasoning/summaryTextDelta",
      "item/reasoning/textDelta",
      "item/commandExecution/outputDelta",
      "item/fileChange/outputDelta",
    ];

    try {
      vi.stubEnv("YEP_CODEX_DISABLE_LIVE_DELTAS", "false");

      for (const method of liveDeltaMethods) {
        expect(
          provider.shouldSuppressLiveDeltaNotification(
            { method },
            {
              cwd: "/tmp",
            },
          ),
        ).toBe(false);
      }

      for (const method of liveDeltaMethods) {
        expect(
          provider.shouldSuppressLiveDeltaNotification(
            { method },
            { cwd: "/tmp", shouldEmitLiveDeltas: () => false },
          ),
        ).toBe(true);
      }

      vi.stubEnv("YEP_CODEX_DISABLE_LIVE_DELTAS", "true");

      for (const method of liveDeltaMethods) {
        expect(
          provider.shouldSuppressLiveDeltaNotification(
            { method },
            {
              cwd: "/tmp",
            },
          ),
        ).toBe(true);
      }
      expect(
        provider.shouldSuppressLiveDeltaNotification(
          {
            method: "item/completed",
          },
          { cwd: "/tmp", shouldEmitLiveDeltas: () => false },
        ),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("normalizes command execution tool_use and tool_result to Read shape", () => {
    const provider = codexItemConversion as unknown as {
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertItemToSDKMessages(
      {
        id: "call-read",
        type: "command_execution",
        command: "cat src/example.ts",
        aggregated_output: "line 1\nline 2",
        exit_code: 0,
        status: "completed",
      },
      "session-1",
      "turn-1",
      "item/completed",
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]?.message).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-read",
          name: "Read",
          input: { file_path: "src/example.ts" },
        },
      ],
    });
    expect(messages[1]?.message).toMatchObject({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call-read",
          content: "line 1\nline 2",
        },
      ],
    });
    expect(messages[1]?.toolUseResult).toMatchObject({
      type: "text",
      file: {
        filePath: "src/example.ts",
      },
    });
  });

  it("normalizes shell-launcher wrapped command execution to Read shape", () => {
    const provider = codexItemConversion as unknown as {
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertItemToSDKMessages(
      {
        id: "call-read-wrapped",
        type: "command_execution",
        command: "/bin/bash -lc \"sed -n '10,12p' src/example.ts\"",
        aggregated_output: "line 10\nline 11\nline 12",
        exit_code: 0,
        status: "completed",
      },
      "session-1",
      "turn-1",
      "item/completed",
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]?.message).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-read-wrapped",
          name: "Read",
          input: { file_path: "src/example.ts", offset: 10, limit: 3 },
        },
      ],
    });
    expect(messages[1]?.toolUseResult).toMatchObject({
      type: "text",
      file: {
        filePath: "src/example.ts",
        startLine: 10,
      },
    });
  });

  it("normalizes PowerShell Get-Content command execution to Read shape", () => {
    const provider = codexItemConversion as unknown as {
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertItemToSDKMessages(
      {
        id: "call-read-pwsh",
        type: "command_execution",
        command: String.raw`"C:\Users\sox\AppData\Local\Microsoft\WindowsApps\pwsh.exe" -Command 'Get-Content -Path CLAUDE.md -TotalCount 20'`,
        aggregated_output: "# Yep Anywhere\n\nFor cross-project context",
        exit_code: 0,
        status: "completed",
      },
      "session-1",
      "turn-1",
      "item/completed",
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]?.message).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-read-pwsh",
          name: "Read",
          input: { file_path: "CLAUDE.md", offset: 1, limit: 20 },
        },
      ],
    });
    expect(messages[1]?.toolUseResult).toMatchObject({
      type: "text",
      file: {
        filePath: "CLAUDE.md",
        startLine: 1,
      },
    });
  });

  it("derives command display actions from command and cwd", () => {
    const provider = codexItemConversion as unknown as {
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const absolutePath = String.raw`C:\Users\sox\Documents\code\yepanywhere\CLAUDE.md`;
    const cwd = String.raw`C:\Users\sox\Documents\code\yepanywhere`;
    const messages = provider.convertItemToSDKMessages(
      {
        id: "call-read-action",
        type: "command_execution",
        cwd,
        command: String.raw`"C:\Users\sox\AppData\Local\Microsoft\WindowsApps\pwsh.exe" -Command 'Get-Content -Path CLAUDE.md -TotalCount 20'`,
        commandActions: [
          {
            type: "read",
            command: "Get-Content -Path CLAUDE.md -TotalCount 20",
            name: "CLAUDE.md",
            path: absolutePath,
          },
        ],
        aggregated_output: "# Yep Anywhere\n\nFor cross-project context",
        exit_code: 0,
        status: "completed",
      },
      "session-1",
      "turn-1",
      "item/completed",
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]?.message).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-read-action",
          name: "Read",
          input: { file_path: "CLAUDE.md", offset: 1, limit: 20 },
          _displayActions: [
            {
              kind: "read",
              path: "CLAUDE.md",
              absolutePath,
              name: "CLAUDE.md",
              startLine: 1,
              endLine: 20,
            },
          ],
        },
      ],
    });
    expect(messages[1]?.toolUseResult).toMatchObject({
      type: "text",
      file: {
        filePath: "CLAUDE.md",
        startLine: 1,
      },
    });
  });

  it("normalizes heredoc command execution as Write with structured file result", () => {
    const provider = codexItemConversion as unknown as {
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const content = "line 1\nline 2\n";
    const messages = provider.convertItemToSDKMessages(
      {
        id: "call-write",
        type: "command_execution",
        command: `cat > src/generated.ts <<'EOF'\n${content}EOF`,
        aggregated_output: "",
        exit_code: 0,
        status: "completed",
      },
      "session-1",
      "turn-2",
      "item/completed",
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]?.message).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-write",
          name: "Write",
          input: {
            file_path: "src/generated.ts",
            content,
          },
        },
      ],
    });

    const resultBlock = ((
      messages[1]?.message as { content?: unknown[] } | undefined
    )?.content ?? [])[0] as Record<string, unknown>;
    expect(resultBlock.type).toBe("tool_result");
    expect(resultBlock.tool_use_id).toBe("call-write");
    expect(resultBlock.is_error).toBeUndefined();
    expect(messages[1]?.toolUseResult).toMatchObject({
      type: "text",
      file: {
        filePath: "src/generated.ts",
        content,
        numLines: 2,
        startLine: 1,
        totalLines: 2,
      },
    });
  });

  it("marks a declined file change as an error result", () => {
    const provider = codexItemConversion as unknown as {
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertItemToSDKMessages(
      {
        id: "file-change-declined",
        type: "file_change",
        changes: [{ kind: "update", path: "src/a.ts" }],
        status: "declined",
      },
      "session-1",
      "turn-2",
      "item/completed",
    );
    const resultMessage = messages[1]?.message as
      | { content?: unknown[] }
      | undefined;
    const resultBlock = (resultMessage?.content ?? [])[0] as Record<
      string,
      unknown
    >;

    expect(resultBlock).toMatchObject({
      type: "tool_result",
      tool_use_id: "file-change-declined",
      is_error: true,
    });
  });

  it("normalizes no-match ripgrep exit code as non-error Grep result", () => {
    const provider = codexItemConversion as unknown as {
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertItemToSDKMessages(
      {
        id: "call-grep",
        type: "command_execution",
        command: "rg -n missing_pattern src",
        aggregated_output: "",
        exit_code: 1,
        status: "completed",
      },
      "session-1",
      "turn-2",
      "item/completed",
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]?.message).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-grep",
          name: "Grep",
          input: { pattern: "missing_pattern", path: "src" },
        },
      ],
    });

    const resultBlock = ((
      messages[1]?.message as { content?: unknown[] } | undefined
    )?.content ?? [])[0] as Record<string, unknown>;
    expect(resultBlock.type).toBe("tool_result");
    expect(resultBlock.tool_use_id).toBe("call-grep");
    expect(resultBlock.is_error).toBeUndefined();
    expect(messages[1]?.toolUseResult).toMatchObject({
      mode: "files_with_matches",
      numFiles: 0,
    });
  });

  it("prefers reasoning summaries over raw reasoning content", () => {
    const provider = codexItemConversion as unknown as {
      normalizeThreadItem: (item: unknown) => Record<string, unknown> | null;
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const normalized = provider.normalizeThreadItem({
      id: "reason-1",
      type: "reasoning",
      summary: ["Short summary"],
      content: ["internal raw reasoning"],
    });

    expect(normalized).toMatchObject({
      id: "reason-1",
      type: "reasoning",
      text: "Short summary",
    });
    expect(
      provider.convertItemToSDKMessages(
        normalized,
        "session-1",
        "turn-1",
        "item/completed",
      ),
    ).toMatchObject([{ uuid: "reason-1" }]);
  });

  it.each([
    "request_user_input_async",
    "send_user_message_async",
    "send_message_to_user_async",
  ])("keeps live %s calls distinct from their async messages", (name) => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };
    const state = createLiveEventState();
    const convert = (method: string, item: unknown) =>
      provider.convertNotificationToSDKMessages(
        { method, params: { threadId: "thread-1", turnId: "turn-1", item } },
        "session-1",
        new Map(),
        state,
      );
    const messages = [
      ...convert("rawResponseItem/completed", {
        type: "function_call",
        name,
        call_id: "call-async",
        arguments: "{}",
      }),
      ...convert("item/completed", {
        type: "agentMessage",
        id: "call-async",
        text: "Choose a mode",
        delivery: "async",
      }),
      ...convert("rawResponseItem/completed", {
        type: "function_call_output",
        call_id: "call-async",
        output: '{"accepted":true}',
      }),
    ];
    expect(messages.map((m) => m.uuid)).toEqual([
      "call-async-tool-call",
      "call-async",
      "call-async-result",
    ]);
    const diagnostic = vi.fn();
    const items = compileTranscriptProjection(messages, undefined, {
      onUnmatchedToolResult: diagnostic,
    });
    expect(diagnostic).not.toHaveBeenCalled();
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_call",
          id: "call-async",
          status: "complete",
        }),
        expect.objectContaining({ type: "text", text: "Choose a mode" }),
      ]),
    );
  });

  it("renders asynchronously delivered agent messages", () => {
    const provider = codexItemConversion as unknown as {
      normalizeThreadItem: (item: unknown) => Record<string, unknown> | null;
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const normalized = provider.normalizeThreadItem({
      id: "async-message-1",
      type: "agentMessage",
      text: "Choose a mode\n- Safe\n- Fast",
      delivery: "async",
      questions: [
        { title: "Choose a mode", options: ["Safe", "Fast"] },
        { title: "Anything else?", options: null },
      ],
    });

    expect(normalized).toMatchObject({
      id: "async-message-1",
      type: "agent_message",
      text: "Choose a mode\n- Safe\n- Fast",
      delivery: "async",
      questions: [
        { title: "Choose a mode", options: ["Safe", "Fast"] },
        { title: "Anything else?", options: null },
      ],
    });
    expect(
      provider.convertItemToSDKMessages(
        normalized,
        "session-1",
        "turn-1",
        "item/completed",
      ),
    ).toMatchObject([
      {
        type: "assistant",
        uuid: "async-message-1",
        message: {
          role: "assistant",
          content: "Choose a mode\n- Safe\n- Fast",
        },
        codexAgentMessageDelivery: "async",
        codexAsyncQuestions: [
          { title: "Choose a mode", options: ["Safe", "Fast"] },
          { title: "Anything else?", options: null },
        ],
      },
    ]);
  });

  it("marks live messages whose files are on another computer", () => {
    const convert = (fileEnvironment: unknown) => {
      const item = codexItemConversion.normalizeThreadItem({
        id: "message-1",
        type: "agentMessage",
        text: "[a](a.md)",
        fileEnvironment,
      });
      if (!item) throw new Error("Expected an agent message");
      return codexItemConversion.convertItemToSDKMessages(
        item,
        "session-1",
        "turn-1",
        "item/completed",
      )[0];
    };
    expect(
      convert({ environmentId: "r", cwd: "/remote", workspaceRoots: [] }),
    ).toMatchObject({ codexFileLinkBase: null });
    expect(convert(null)).not.toHaveProperty("codexFileLinkBase");
  });

  it("shows live standalone function outputs without inventing a call", () => {
    const provider = codexItemConversion as unknown as {
      normalizeThreadItem: (item: unknown) => Record<string, unknown> | null;
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const normalized = provider.normalizeThreadItem({
      id: "function-output-1",
      type: "functionCallOutput",
      name: "notifications",
      namespace: "slack",
      output: [{ type: "input_text", text: "new message" }],
    });

    expect(normalized).toMatchObject({
      id: "function-output-1",
      type: "function_call_output",
      name: "notifications",
      namespace: "slack",
    });
    expect(
      provider.convertItemToSDKMessages(
        normalized,
        "session-1",
        "turn-1",
        "item/completed",
      ),
    ).toMatchObject([
      {
        type: "system",
        subtype: "tool_output",
        uuid: "function-output-1",
        content: "new message",
        codexToolName: "notifications",
        codexToolNamespace: "slack",
      },
    ]);
  });

  it("declares experimentalApi during initialize when enabled", () => {
    const provider = createTestProvider() as unknown as {
      createInitializeParams: (
        experimentalApiEnabled: boolean,
      ) => Record<string, unknown>;
    };

    const params = provider.createInitializeParams(true);

    expect(params).toMatchObject({
      clientInfo: {
        title: null,
        version: "dev",
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    expect((params.clientInfo as { name?: unknown }).name).toEqual(
      expect.any(String),
    );
    expect(params.capabilities).not.toHaveProperty("extensions");
  });

  it("declares the MCP Apps extension only when views are hosted", () => {
    const provider = createTestProvider() as unknown as {
      createInitializeParams: (
        experimentalApiEnabled: boolean,
        clientName: string | undefined,
        mcpAppViews: boolean,
      ) => { capabilities: Record<string, unknown> | null };
    };

    expect(
      provider.createInitializeParams(true, undefined, true).capabilities,
    ).toEqual({
      experimentalApi: true,
      extensions: {
        "io.modelcontextprotocol/ui": {
          mimeTypes: ["text/html;profile=mcp-app"],
        },
      },
    });
    expect(
      provider.createInitializeParams(false, undefined, true).capabilities,
    ).toBeNull();
  });

  it("carries an MCP tool's declared view beside its unchanged arguments", () => {
    const provider = codexItemConversion as unknown as {
      normalizeThreadItem: (item: Record<string, unknown>) => unknown;
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<{ message?: { content?: Array<Record<string, unknown>> } }>;
    };
    const base = {
      id: "call-1",
      type: "mcpToolCall",
      server: "weather",
      tool: "forecast",
      status: "inProgress",
      arguments: { city: "Oslo" },
    };
    const toolUse = (item: Record<string, unknown>) =>
      provider.convertItemToSDKMessages(
        provider.normalizeThreadItem(item),
        "session-1",
        "turn-1",
        "item/started",
      )[0]?.message?.content?.[0];

    expect(
      toolUse({
        ...base,
        mcpAppUi: {
          resourceUri: "ui://weather/forecast",
          preferredModelDisplayMode: "fullscreen",
        },
      }),
    ).toMatchObject({
      name: "weather:forecast",
      input: { city: "Oslo" },
      _mcpApp: {
        server: "weather",
        tool: "forecast",
        resourceUri: "ui://weather/forecast",
        displayMode: "fullscreen",
      },
    });
    expect(
      toolUse({ ...base, mcpAppResourceUri: "ui://weather/legacy" }),
    ).toMatchObject({
      input: { city: "Oslo" },
      _mcpApp: { resourceUri: "ui://weather/legacy", displayMode: "inline" },
    });
    expect(toolUse(base)).not.toHaveProperty("_mcpApp");
  });

  it("records and recovers an unsupported experimental initialize", async () => {
    const infoLog = vi
      .spyOn(getLogger(), "info")
      .mockImplementation(() => undefined);
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("unsupported capabilities"))
      .mockResolvedValueOnce({ userAgent: "fake-codex" });
    const provider = createTestProvider() as unknown as {
      initializeAppServer: (appServer: {
        request: typeof request;
      }) => Promise<boolean>;
    };

    await expect(provider.initializeAppServer({ request })).resolves.toBe(
      false,
    );
    expect(request).toHaveBeenNthCalledWith(
      1,
      "initialize",
      expect.objectContaining({
        capabilities: { experimentalApi: true },
      }),
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      "initialize",
      expect.objectContaining({ capabilities: null }),
    );
    expect(infoLog).toHaveBeenCalledWith(
      {
        component: "codex-provider",
        event: "codex_experimental_api_unavailable",
        error: "unsupported capabilities",
      },
      "Codex initialize with experimentalApi failed; retrying without capabilities",
    );
  });

  it("inherits the thread reasoning-summary mode on ordinary turns", () => {
    const provider = codexConfigBuilders() as unknown as {
      createTurnStartParams: (
        threadId: string,
        userPrompt: string,
        options: { effort?: unknown; thinking?: unknown },
      ) => Record<string, unknown>;
    };

    const params = provider.createTurnStartParams(
      "thread-1",
      "test prompt",
      {},
    );

    expect(params).toMatchObject({ threadId: "thread-1" });
    expect(params).not.toHaveProperty("summary");
  });

  it("pairs every turn approval override with its native sandbox policy", () => {
    const provider = codexThreadParams as unknown as {
      normalizePermissionMode: (permissionMode?: string) => string;
      mapPermissionModeToThreadPolicy: (permissionMode?: string) => {
        approvalPolicy: string;
        sandbox: string;
      };
      buildTurnPermissionParams: (
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
        workspaceWriteSandboxPolicy?: Record<string, unknown>,
      ) => Record<string, unknown>;
    };

    expect(
      ["default", "acceptEdits", "plan", "bypassPermissions", "auto"].map(
        (mode) => {
          const effectiveMode = provider.normalizePermissionMode(mode);
          return {
            mode,
            effectiveMode,
            params: provider.buildTurnPermissionParams(
              provider.mapPermissionModeToThreadPolicy(effectiveMode),
            ),
          };
        },
      ),
    ).toEqual([
      {
        mode: "default",
        effectiveMode: "default",
        params: {
          approvalPolicy: "on-request",
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          },
        },
      },
      {
        mode: "acceptEdits",
        effectiveMode: "acceptEdits",
        params: {
          approvalPolicy: "on-request",
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          },
        },
      },
      {
        mode: "plan",
        effectiveMode: "plan",
        params: {
          approvalPolicy: "on-request",
          sandboxPolicy: { type: "readOnly", networkAccess: false },
        },
      },
      {
        mode: "bypassPermissions",
        effectiveMode: "bypassPermissions",
        params: {
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" },
        },
      },
      {
        mode: "auto",
        effectiveMode: "default",
        params: {
          approvalPolicy: "on-request",
          sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          },
        },
      },
    ]);

    expect(
      provider.buildTurnPermissionParams(
        {
          approvalPolicy: "on-request",
          sandbox: "workspace-write",
        },
        {
          type: "workspaceWrite",
          writableRoots: ["/configured-write-root"],
          networkAccess: true,
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
      ),
    ).toEqual({
      approvalPolicy: "on-request",
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: ["/configured-write-root"],
        networkAccess: true,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      },
    });
    expect(
      provider.buildTurnPermissionParams({
        approvalPolicy: "on-request",
        sandbox: "read-only",
      }),
    ).toEqual({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    expect(
      provider.buildTurnPermissionParams({
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      }),
    ).toEqual({
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
  });

  it("builds stable thread policy params with limited history", () => {
    const provider = codexConfigBuilders() as unknown as {
      createThreadStartParams: (
        options: { model?: string; cwd: string },
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
      ) => Record<string, unknown>;
    };
    const threadParams = codexThreadParams as unknown as {
      mapPermissionModeToThreadPolicy: (permissionMode?: string) => {
        approvalPolicy: string;
        sandbox: string;
      };
    };
    const bypassPolicy =
      threadParams.mapPermissionModeToThreadPolicy("bypassPermissions");

    const start = provider.createThreadStartParams(
      { model: "gpt-5.2-codex", cwd: "/tmp" },
      { approvalPolicy: "on-request", sandbox: "workspace-write" },
    );
    const bypassStart = provider.createThreadStartParams(
      { model: "gpt-5.5", cwd: "/tmp" },
      bypassPolicy,
    );

    expect(start).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
      experimentalRawEvents: false,
    });
    expect(bypassStart).toMatchObject({
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      experimentalRawEvents: false,
    });
    expect(start.persistExtendedHistory).toBeUndefined();
    expect(bypassStart.persistExtendedHistory).toBeUndefined();
    expect(start.permissionProfile).toBeUndefined();
    expect(bypassStart.permissionProfile).toBeUndefined();
  });

  it("builds stable resume params with limited history", () => {
    const provider = codexConfigBuilders() as unknown as {
      createThreadResumeParams: (
        options: { resumeSessionId?: string; model?: string; cwd: string },
        sessionId: string,
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
        experimentalApiEnabled?: boolean,
      ) => Record<string, unknown>;
    };

    const resume = provider.createThreadResumeParams(
      {
        resumeSessionId: "thread-1",
        model: "gpt-5.2-codex",
        cwd: "/tmp",
      },
      "thread-1",
      { approvalPolicy: "on-request", sandbox: "workspace-write" },
    );

    expect(resume).toMatchObject({
      threadId: "thread-1",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
    });
    expect(resume.excludeTurns).toBeUndefined();
    expect(resume.persistExtendedHistory).toBeUndefined();
    expect(resume.permissionProfile).toBeUndefined();
  });

  it("uses experimental excludeTurns after Codex negotiation succeeds", () => {
    const provider = codexConfigBuilders() as unknown as {
      createThreadResumeParams: (
        options: { resumeSessionId?: string; model?: string; cwd: string },
        sessionId: string,
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
        experimentalApiEnabled?: boolean,
      ) => Record<string, unknown>;
    };

    const resume = provider.createThreadResumeParams(
      {
        resumeSessionId: "thread-1",
        model: "gpt-5.2-codex",
        cwd: "/tmp",
      },
      "thread-1",
      { approvalPolicy: "on-request", sandbox: "workspace-write" },
      true,
    );

    expect(resume).toMatchObject({
      threadId: "thread-1",
      excludeTurns: true,
    });
    expect(resume.persistExtendedHistory).toBeUndefined();
  });

  it("applies the configured reasoning-summary mode to every thread path", () => {
    type ThreadBuilders = {
      createThreadStartParams: (
        options: { cwd: string },
        policy: { approvalPolicy: string; sandbox: string },
      ) => Record<string, unknown>;
      createThreadResumeParams: (
        options: { resumeSessionId: string; cwd: string },
        sessionId: string,
        policy: { approvalPolicy: string; sandbox: string },
      ) => Record<string, unknown>;
      createThreadForkParams: (
        options: { nativeSessionId: string; cwd: string },
        policy: { approvalPolicy: string; sandbox: string },
      ) => Record<string, unknown>;
    };
    const policy = {
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    };

    expect(
      (
        codexConfigBuilders() as unknown as ThreadBuilders
      ).createThreadStartParams({ cwd: "/tmp" }, policy),
    ).toMatchObject({ config: { model_reasoning_summary: "auto" } });

    const provider = codexConfigBuilders({
      reasoningSummary: "detailed",
    }) as unknown as ThreadBuilders;
    expect(
      provider.createThreadStartParams({ cwd: "/tmp" }, policy),
    ).toMatchObject({ config: { model_reasoning_summary: "detailed" } });
    expect(
      provider.createThreadResumeParams(
        { resumeSessionId: "thread-1", cwd: "/tmp" },
        "thread-1",
        policy,
      ),
    ).toMatchObject({ config: { model_reasoning_summary: "detailed" } });
    expect(
      provider.createThreadForkParams(
        { nativeSessionId: "thread-1", cwd: "/tmp" },
        policy,
      ),
    ).toMatchObject({ config: { model_reasoning_summary: "detailed" } });
  });

  it("applies V1 subagent nesting depth to every thread path", () => {
    type ThreadBuilders = {
      createThreadStartParams: (
        options: { cwd: string },
        policy: { approvalPolicy: string; sandbox: string },
      ) => Record<string, unknown>;
      createThreadResumeParams: (
        options: { resumeSessionId: string; cwd: string },
        sessionId: string,
        policy: { approvalPolicy: string; sandbox: string },
      ) => Record<string, unknown>;
      createThreadForkParams: (
        options: { nativeSessionId: string; cwd: string },
        policy: { approvalPolicy: string; sandbox: string },
      ) => Record<string, unknown>;
    };
    const policy = {
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    };

    const provider = codexConfigBuilders({
      subagentMaxDepth: 4,
    }) as unknown as ThreadBuilders;
    expect(
      provider.createThreadStartParams({ cwd: "/tmp" }, policy),
    ).toMatchObject({ config: { agents: { max_depth: 4 } } });
    expect(
      provider.createThreadResumeParams(
        { resumeSessionId: "thread-1", cwd: "/tmp" },
        "thread-1",
        policy,
      ),
    ).toMatchObject({ config: { agents: { max_depth: 4 } } });
    expect(
      provider.createThreadForkParams(
        { nativeSessionId: "thread-1", cwd: "/tmp" },
        policy,
      ),
    ).toMatchObject({ config: { agents: { max_depth: 4 } } });

    expect(
      (
        codexConfigBuilders({
          subagentMaxDepth: null,
        }) as unknown as ThreadBuilders
      ).createThreadStartParams({ cwd: "/tmp" }, policy),
    ).not.toHaveProperty("config.agents");
  });

  it("suppresses the unavailable desktop browser skill for every thread path", () => {
    const provider = codexConfigBuilders() as unknown as {
      createThreadStartParams: (
        options: { cwd: string },
        policy: { approvalPolicy: string; sandbox: string },
      ) => Record<string, unknown>;
      createThreadResumeParams: (
        options: { resumeSessionId: string; cwd: string },
        sessionId: string,
        policy: { approvalPolicy: string; sandbox: string },
      ) => Record<string, unknown>;
      createThreadForkParams: (
        options: { nativeSessionId: string; cwd: string },
        policy: { approvalPolicy: string; sandbox: string },
      ) => Record<string, unknown>;
    };
    const policy = {
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    };
    const expectedConfig = {
      skills: {
        config: [
          {
            name: "browser:control-in-app-browser",
            enabled: false,
          },
        ],
      },
    };

    const start = provider.createThreadStartParams({ cwd: "/tmp" }, policy);
    const resume = provider.createThreadResumeParams(
      { resumeSessionId: "thread-1", cwd: "/tmp" },
      "thread-1",
      policy,
    );
    const fork = provider.createThreadForkParams(
      { nativeSessionId: "thread-1", cwd: "/tmp" },
      policy,
    );

    expect(start).toMatchObject({ config: expectedConfig });
    expect(resume).toMatchObject({ config: expectedConfig });
    expect(fork).toMatchObject({ config: expectedConfig });
  });

  it.each([
    ["provider-default", undefined],
    ["disabled", false],
    ["enabled", true],
  ] as const)(
    "applies %s plan-tool mode to every thread path",
    (mode, enabled) => {
      const provider = codexConfigBuilders({
        planToolMode: mode,
      }) as unknown as {
        createThreadStartParams: (
          options: { cwd: string },
          policy: { approvalPolicy: string; sandbox: string },
        ) => Record<string, unknown>;
        createThreadResumeParams: (
          options: { resumeSessionId: string; cwd: string },
          sessionId: string,
          policy: { approvalPolicy: string; sandbox: string },
        ) => Record<string, unknown>;
        createThreadForkParams: (
          options: { nativeSessionId: string; cwd: string },
          policy: { approvalPolicy: string; sandbox: string },
        ) => Record<string, unknown>;
      };
      const policy = {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
      };

      const start = provider.createThreadStartParams({ cwd: "/tmp" }, policy);
      const resume = provider.createThreadResumeParams(
        { resumeSessionId: "thread-1", cwd: "/tmp" },
        "thread-1",
        policy,
      );
      const fork = provider.createThreadForkParams(
        { nativeSessionId: "thread-1", cwd: "/tmp" },
        policy,
      );

      for (const request of [start, resume, fork]) {
        if (enabled === undefined) {
          expect(request).not.toHaveProperty("config.tools.update_plan");
        } else {
          expect(request).toMatchObject({
            config: { tools: { update_plan: { enabled } } },
          });
        }
      }
    },
  );

  it("pins thread-scope reasoning effort via config when effort is requested", () => {
    const provider = codexConfigBuilders() as unknown as {
      createThreadStartParams: (
        options: {
          model?: string;
          cwd: string;
          effort?: string;
          thinking?: { type: string };
        },
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
        experimentalApiEnabled?: boolean,
      ) => Record<string, unknown>;
      createThreadResumeParams: (
        options: {
          resumeSessionId?: string;
          model?: string;
          cwd: string;
          effort?: string;
          thinking?: { type: string };
        },
        sessionId: string,
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
      ) => Record<string, unknown>;
      createTurnStartParams: (
        threadId: string,
        userPrompt: string,
        options: {
          model?: string;
          cwd: string;
          effort?: string;
          thinking?: { type: string };
        },
      ) => Record<string, unknown>;
    };

    const start = provider.createThreadStartParams(
      { model: "gpt-5.4-codex", cwd: "/tmp", effort: "max" },
      { approvalPolicy: "on-request", sandbox: "workspace-write" },
    );
    const startXhigh = provider.createThreadStartParams(
      { model: "gpt-5.4-codex", cwd: "/tmp", effort: "xhigh" },
      { approvalPolicy: "on-request", sandbox: "workspace-write" },
    );
    const resume = provider.createThreadResumeParams(
      {
        resumeSessionId: "thread-1",
        model: "gpt-5.4-codex",
        cwd: "/tmp",
        effort: "high",
      },
      "thread-1",
      { approvalPolicy: "on-request", sandbox: "workspace-write" },
    );
    const omitted = provider.createThreadStartParams(
      { model: "gpt-5.4-codex", cwd: "/tmp" },
      { approvalPolicy: "on-request", sandbox: "workspace-write" },
    );
    const disabled = provider.createThreadStartParams(
      {
        model: "gpt-5.4-codex",
        cwd: "/tmp",
        effort: "high",
        thinking: { type: "disabled" },
      },
      { approvalPolicy: "on-request", sandbox: "workspace-write" },
    );
    const turn = provider.createTurnStartParams("thread-1", "hello", {
      model: "gpt-5.4-codex",
      cwd: "/tmp",
      effort: "low",
      thinking: { type: "adaptive" },
    });
    const disabledTurn = provider.createTurnStartParams("thread-1", "hello", {
      model: "gpt-5.4-codex",
      cwd: "/tmp",
      effort: "high",
      thinking: { type: "disabled" },
    });

    expect(start).toMatchObject({
      config: { model_reasoning_effort: "xhigh" },
    });
    expect(startXhigh).toMatchObject({
      config: { model_reasoning_effort: "xhigh" },
    });
    expect(resume).toMatchObject({
      config: { model_reasoning_effort: "high" },
    });
    expect(omitted).toMatchObject({
      config: {
        skills: {
          config: [
            {
              name: "browser:control-in-app-browser",
              enabled: false,
            },
          ],
        },
      },
    });
    expect(disabled).toMatchObject({
      config: { model_reasoning_effort: "none" },
    });
    expect(turn).toMatchObject({ effort: "low" });
    expect(disabledTurn).toMatchObject({ effort: "none" });
  });

  it("sets a total-context auto-compact limit only when requested", () => {
    const provider = codexConfigBuilders() as unknown as {
      createThreadStartParams: (
        options: {
          cwd: string;
          compactAtContextTokenLimit?: number;
        },
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
      ) => { config?: Record<string, unknown> };
      createThreadResumeParams: (
        options: {
          resumeSessionId: string;
          cwd: string;
          compactAtContextTokenLimit?: number;
        },
        sessionId: string,
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
      ) => { config?: Record<string, unknown> };
    };
    const policy = {
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    };

    const start = provider.createThreadStartParams(
      { cwd: "/tmp", compactAtContextTokenLimit: 136_000 },
      policy,
    );
    const resume = provider.createThreadResumeParams(
      {
        resumeSessionId: "thread-1",
        cwd: "/tmp",
        compactAtContextTokenLimit: 204_000,
      },
      "thread-1",
      policy,
    );
    const omitted = provider.createThreadStartParams({ cwd: "/tmp" }, policy);

    expect(start.config).toMatchObject({
      model_auto_compact_token_limit: 136_000,
      model_auto_compact_token_limit_scope: "total",
    });
    expect(resume.config).toMatchObject({
      model_auto_compact_token_limit: 204_000,
      model_auto_compact_token_limit_scope: "total",
    });
    expect(omitted.config).not.toHaveProperty("model_auto_compact_token_limit");
    expect(omitted.config).not.toHaveProperty(
      "model_auto_compact_token_limit_scope",
    );
  });

  it("passes service tier only when explicitly requested", () => {
    const provider = codexConfigBuilders() as unknown as {
      createThreadStartParams: (
        options: {
          model?: string;
          cwd: string;
          serviceTier?: string;
        },
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
      ) => Record<string, unknown>;
      createThreadResumeParams: (
        options: {
          resumeSessionId?: string;
          model?: string;
          cwd: string;
          serviceTier?: string;
        },
        sessionId: string,
        policy: {
          approvalPolicy: string;
          sandbox: string;
        },
      ) => Record<string, unknown>;
      createTurnStartParams: (
        threadId: string,
        userPrompt: string,
        options: {
          model?: string;
          cwd: string;
          serviceTier?: string;
        },
      ) => Record<string, unknown>;
    };

    const policy = { approvalPolicy: "on-request", sandbox: "workspace-write" };
    const defaultStart = provider.createThreadStartParams(
      { model: "gpt-5.5", cwd: "/tmp" },
      policy,
    );
    const priorityStart = provider.createThreadStartParams(
      { model: "gpt-5.5", cwd: "/tmp", serviceTier: "priority" },
      policy,
    );
    const defaultResume = provider.createThreadResumeParams(
      { resumeSessionId: "thread-1", model: "gpt-5.5", cwd: "/tmp" },
      "thread-1",
      policy,
    );
    const priorityResume = provider.createThreadResumeParams(
      {
        resumeSessionId: "thread-1",
        model: "gpt-5.5",
        cwd: "/tmp",
        serviceTier: "priority",
      },
      "thread-1",
      policy,
    );
    const defaultTurn = provider.createTurnStartParams("thread-1", "hello", {
      model: "gpt-5.5",
      cwd: "/tmp",
    });
    const priorityTurn = provider.createTurnStartParams("thread-1", "hello", {
      model: "gpt-5.5",
      cwd: "/tmp",
      serviceTier: "priority",
    });

    expect(defaultStart.serviceTier).toBeUndefined();
    expect(defaultResume.serviceTier).toBeUndefined();
    expect(defaultTurn.serviceTier).toBeUndefined();
    expect(priorityStart).toMatchObject({ serviceTier: "priority" });
    expect(priorityResume).toMatchObject({ serviceTier: "priority" });
    expect(priorityTurn).toMatchObject({ serviceTier: "priority" });
  });

  it("accumulates agent message deltas into a stable streaming assistant message", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const liveEventState = createLiveEventState();

    const first = provider.convertNotificationToSDKMessages(
      codexAgentMessageDeltaFixtures.firstNotification,
      "session-1",
      new Map(),
      liveEventState,
    );
    const second = provider.convertNotificationToSDKMessages(
      codexAgentMessageDeltaFixtures.secondNotification,
      "session-1",
      new Map(),
      liveEventState,
    );

    expect(first[0]).toMatchObject(
      codexAgentMessageDeltaFixtures.expectedFirstMessage,
    );
    expect(second[0]).toMatchObject(
      codexAgentMessageDeltaFixtures.expectedSecondMessage,
    );
  });

  it("shows a live content-filter block under its durable message id", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };
    const developerMessage = (id: string, text: string) => ({
      method: "rawResponseItem/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          type: "message",
          id,
          role: "developer",
          content: [{ type: "input_text", text }],
        },
      },
    });
    const convert = (notification: { method: string; params?: unknown }) =>
      provider.convertNotificationToSDKMessages(
        notification,
        "session-1",
        new Map(),
        createLiveEventState(),
      );

    expect(
      convert(
        developerMessage(
          "msg-filter",
          "<content_filter_guidance>\nOffer a permitted alternative.\n</content_filter_guidance>",
        ),
      ),
    ).toEqual([
      expect.objectContaining({
        type: "system",
        subtype: "content_filter_block",
        uuid: "msg-filter",
        content: "Offer a permitted alternative.",
      }),
    ]);
    expect(
      convert(
        developerMessage("msg-env", "<multi_agent_mode>x</multi_agent_mode>"),
      ),
    ).toEqual([]);
  });

  it("bounds live command-output snapshots to a head and tail window", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };
    const liveEventState = createLiveEventState();
    const chunk = `${"x".repeat(8191)}\n`;
    const chunkCount = 128;
    let last: Record<string, unknown> | undefined;
    let largestSnapshot = 0;
    for (let index = 0; index < chunkCount; index += 1) {
      const delta = index === 0 ? `FIRST${chunk.slice(5)}` : chunk;
      [last] = provider.convertNotificationToSDKMessages(
        {
          method: "item/commandExecution/outputDelta",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            itemId: "cmd-1",
            delta: index === chunkCount - 1 ? `${chunk.slice(4)}LAST` : delta,
          },
        },
        "session-1",
        new Map(),
        liveEventState,
      );
      largestSnapshot = Math.max(largestSnapshot, JSON.stringify(last).length);
    }

    const content =
      (last?.message as { content: Array<{ content: string }> } | undefined)
        ?.content[0]?.content ?? "";
    const totalChars = chunk.length * chunkCount;
    const omitted =
      totalChars -
      CODEX_LIVE_TOOL_OUTPUT_HEAD_CHARS -
      CODEX_LIVE_TOOL_OUTPUT_TAIL_CHARS;
    expect(last).toMatchObject({ _isStreaming: true });
    expect(content.startsWith("FIRST")).toBe(true);
    expect(content.endsWith("LAST")).toBe(true);
    expect(content).toContain(
      `${omitted} characters omitted from the live preview`,
    );
    expect(largestSnapshot).toBeLessThan(
      CODEX_LIVE_TOOL_OUTPUT_HEAD_CHARS +
        CODEX_LIVE_TOOL_OUTPUT_TAIL_CHARS +
        2048,
    );
  });

  it("surfaces Codex context compaction thread items", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const liveEventState = createLiveEventState();
    const started = provider.convertNotificationToSDKMessages(
      codexContextCompactionFixtures.startedNotification,
      "session-1",
      new Map(),
      liveEventState,
    );
    const completed = provider.convertNotificationToSDKMessages(
      codexContextCompactionFixtures.completedNotification,
      "session-1",
      new Map(),
      liveEventState,
    );

    expect(started[0]).toMatchObject(
      codexContextCompactionFixtures.expectedStartedMessage,
    );
    expect(completed[0]).toMatchObject(
      codexContextCompactionFixtures.expectedCompletedMessage,
    );
  });

  it("surfaces raw Codex compaction response items as compact boundaries", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertNotificationToSDKMessages(
      codexContextCompactionFixtures.rawResponseCompletedNotification,
      "session-1",
      new Map(),
      createLiveEventState(),
    );

    expect(messages[0]).toMatchObject(
      codexContextCompactionFixtures.expectedRawResponseCompletedMessage,
    );
  });

  it("surfaces interrupted live Codex turns as visible system boundaries", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertNotificationToSDKMessages(
      codexInterruptedTurnFixtures.notification,
      "session-1",
      new Map(),
      createLiveEventState(),
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject(
      codexInterruptedTurnFixtures.expectedMessage,
    );

    expect(
      messages.some((message) => message.subtype === "turn_complete"),
    ).toBe(false);
    expect(
      compileTranscriptProjection(
        messages as Parameters<typeof compileTranscriptProjection>[0],
      )[0],
    ).toMatchObject(codexInterruptedTurnFixtures.expectedRenderMessage);
  });

  it("normalizes raw response function calls and outputs into tool messages", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const liveEventState = createLiveEventState();
    const toolUse = provider.convertNotificationToSDKMessages(
      codexRawFunctionCallFixtures.toolUseNotification,
      "session-1",
      new Map(),
      liveEventState,
    );
    const toolResult = provider.convertNotificationToSDKMessages(
      codexRawFunctionCallFixtures.toolResultNotification,
      "session-1",
      new Map(),
      liveEventState,
    );

    expect(toolUse[0]).toMatchObject(
      codexRawFunctionCallFixtures.expectedToolUseMessage,
    );
    expect(toolResult[0]).toMatchObject(
      codexRawFunctionCallFixtures.expectedToolResultMessage,
    );
  });

  it("surfaces live Codex checklist updates as completed plan tools", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const liveEventState = createLiveEventState();
    const first = provider.convertNotificationToSDKMessages(
      {
        method: "turn/plan/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          explanation: "Start with the contracts.",
          plan: [
            { step: "Read the contracts", status: "inProgress" },
            { step: "Implement the fix", status: "pending" },
          ],
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );
    const second = provider.convertNotificationToSDKMessages(
      {
        method: "turn/plan/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          explanation: null,
          plan: [
            { step: "Read the contracts", status: "completed" },
            { step: "Implement the fix", status: "inProgress" },
          ],
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );

    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    expect(
      compileTranscriptProjection([...first, ...second] as Parameters<
        typeof compileTranscriptProjection
      >[0]),
    ).toMatchObject([
      {
        type: "tool_call",
        id: "codex-plan-turn-1-1",
        toolName: "UpdatePlan",
        toolInput: {
          explanation: "Start with the contracts.",
          plan: [
            { step: "Read the contracts", status: "in_progress" },
            { step: "Implement the fix", status: "pending" },
          ],
        },
        status: "complete",
      },
      {
        type: "tool_call",
        id: "codex-plan-turn-1-2",
        toolName: "UpdatePlan",
        toolInput: {
          plan: [
            { step: "Read the contracts", status: "completed" },
            { step: "Implement the fix", status: "in_progress" },
          ],
        },
        status: "complete",
      },
    ]);
  });

  it("marks live result-backed tools incomplete when a turn completes first", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const liveEventState = createLiveEventState();
    const toolMessages = provider.convertNotificationToSDKMessages(
      {
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "cmd-1",
            type: "commandExecution",
            command: "sleep 15",
            status: "inProgress",
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );
    const turnMessages = provider.convertNotificationToSDKMessages(
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            items: [],
            status: "interrupted",
            error: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );

    expect(turnMessages[0]).toMatchObject({
      type: "system",
      subtype: "codex_tool_orphans",
      orphanedToolUseIds: ["cmd-1"],
    });
    expect(turnMessages[1]).toMatchObject({
      type: "system",
      subtype: "turn_aborted",
      content: "Conversation interrupted",
      codexTurnId: "turn-1",
    });

    const deniedTurnMessages = provider.convertNotificationToSDKMessages(
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-2",
            items: [],
            status: "interrupted",
            error: {
              message: "Guardian denied too many actions",
              codexErrorInfo: "tooManyDenials",
            },
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );
    expect(deniedTurnMessages[0]).toMatchObject({
      type: "system",
      subtype: "turn_aborted",
      content: "Guardian denied too many actions",
    });

    const renderItems = compileTranscriptProjection([
      ...toolMessages,
      ...turnMessages,
    ] as Parameters<typeof compileTranscriptProjection>[0]);
    expect(renderItems[0]).toMatchObject({
      type: "tool_call",
      id: "cmd-1",
      status: "incomplete",
    });
    expect(
      renderItems.some(
        (item) =>
          item.type === "system" &&
          item.subtype === "turn_aborted" &&
          item.content === "Conversation interrupted",
      ),
    ).toBe(true);
  });

  it("keeps Codex background process handles from reviving orphaned work", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const liveEventState = createLiveEventState();
    const toolUse = provider.convertNotificationToSDKMessages(
      {
        method: "rawResponseItem/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "function_call",
            name: "exec_command",
            call_id: "cmd-1",
            arguments: '{"cmd":"sleep 20","tty":true}',
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );
    const toolStarted = provider.convertNotificationToSDKMessages(
      {
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "cmd-1",
            type: "commandExecution",
            command: "sleep 20",
            status: "inProgress",
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );
    const backgroundHandle = provider.convertNotificationToSDKMessages(
      {
        method: "rawResponseItem/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "function_call_output",
            call_id: "cmd-1",
            output:
              "Chunk ID: abc\nWall time: 1.0 seconds\nProcess running with session ID 123\nOutput:\n",
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );
    const turnMessages = provider.convertNotificationToSDKMessages(
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            items: [],
            status: "interrupted",
            error: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );

    expect(turnMessages[0]).toMatchObject({
      type: "system",
      subtype: "codex_tool_orphans",
      orphanedToolUseIds: ["cmd-1"],
    });

    const renderItems = compileTranscriptProjection([
      ...toolUse,
      ...toolStarted,
      ...backgroundHandle,
      ...turnMessages,
    ] as Parameters<typeof compileTranscriptProjection>[0]);
    expect(renderItems[0]).toMatchObject({
      type: "tool_call",
      id: "cmd-1",
      status: "incomplete",
    });
  });

  it("does not mark completed live result-backed tools orphaned", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const liveEventState = createLiveEventState();
    const toolStarted = provider.convertNotificationToSDKMessages(
      {
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "cmd-1",
            type: "commandExecution",
            command: "printf done",
            status: "inProgress",
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );
    const toolCompleted = provider.convertNotificationToSDKMessages(
      {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            id: "cmd-1",
            type: "commandExecution",
            command: "printf done",
            aggregatedOutput: "done",
            exitCode: 0,
            status: "completed",
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );
    const turnMessages = provider.convertNotificationToSDKMessages(
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            items: [],
            status: "completed",
            error: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
        },
      },
      "session-1",
      new Map(),
      liveEventState,
    );

    expect(
      turnMessages.some((message) => message.subtype === "codex_tool_orphans"),
    ).toBe(false);

    const renderItems = compileTranscriptProjection([
      ...toolStarted,
      ...toolCompleted,
      ...turnMessages,
    ] as Parameters<typeof compileTranscriptProjection>[0]);
    expect(renderItems[0]).toMatchObject({
      type: "tool_call",
      id: "cmd-1",
      status: "complete",
    });
  });

  it("normalizes dynamic tool calls with namespace and output content", () => {
    const provider = codexItemConversion as unknown as {
      convertItemToSDKMessages: (
        item: unknown,
        sessionId: string,
        turnId: string,
        sourceEvent: "item/started" | "item/completed",
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertItemToSDKMessages(
      {
        id: "call-dynamic",
        type: "dynamic_tool_call",
        namespace: "web",
        tool: "search",
        arguments: { query: "codex release" },
        status: "completed",
        success: true,
        content_items: [{ type: "inputText", text: "Search completed" }],
      },
      "session-1",
      "turn-1",
      "item/completed",
    );

    expect(messages).toHaveLength(2);
    expect(messages[0]?.message).toMatchObject({
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "call-dynamic",
          name: "web:search",
          input: { query: "codex release" },
        },
      ],
    });
    expect(messages[1]?.message).toMatchObject({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call-dynamic",
          content: "Search completed",
        },
      ],
    });
  });

  it("does not emit rate limit errors when hasCredits is false but usage is below 100%", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertNotificationToSDKMessages(
      {
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            primary: {
              usedPercent: 21,
              resetsAt: 1772721801,
            },
            credits: {
              hasCredits: false,
              unlimited: false,
              balance: null,
            },
          },
        },
      },
      "session-1",
      new Map(),
      createLiveEventState(),
    );

    expect(messages).toEqual([]);
  });

  it("does not emit synthetic errors for exhausted usage snapshots", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertNotificationToSDKMessages(
      {
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            primary: {
              used_percent: 100,
              resets_at: 1772721801,
            },
            credits: {
              has_credits: false,
              unlimited: false,
              balance: null,
            },
          },
        },
      },
      "session-1",
      new Map(),
      createLiveEventState(),
    );

    expect(messages).toEqual([]);
  });

  it("emits errors from codex error notifications", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertNotificationToSDKMessages(
      {
        method: "error",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          willRetry: false,
          error: {
            message:
              "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.",
            codexErrorInfo: "usageLimitExceeded",
          },
        },
      },
      "session-1",
      new Map(),
      createLiveEventState(),
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "error",
      uuid: "codex-error-turn-1",
      session_id: "session-1",
      error:
        "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.",
      codexWillRetry: false,
      codexTurnId: "turn-1",
      codexErrorScope: "turn",
    });
  });

  it("preserves automatic retry details from codex error notifications", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertNotificationToSDKMessages(
      {
        method: "error",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          willRetry: true,
          error: {
            message: "Reconnecting... 2/5",
            additionalDetails: "stream disconnected before completion",
            codexErrorInfo: {
              responseStreamDisconnected: { httpStatusCode: 502 },
            },
          },
        },
      },
      "session-1",
      new Map(),
      createLiveEventState(),
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "error",
      uuid: "codex-error-turn-1",
      error: "Reconnecting... 2/5",
      codexAdditionalDetails: "stream disconnected before completion",
      codexWillRetry: true,
      codexErrorScope: "turn",
    });
  });

  it("surfaces a misalignment explanation as the codex error detail", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertNotificationToSDKMessages(
      {
        method: "error",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          willRetry: false,
          error: {
            message:
              "This request was blocked due to a misalignment policy violation.",
            codexErrorInfo: "misalignmentPolicyViolation",
            misalignment: {
              errorType: "some_new_category",
              detailedExplanation:
                "The requested change would disable an audit control.",
              steer: { message: "Continue without disabling the control." },
            },
          },
        },
      },
      "session-1",
      new Map(),
      createLiveEventState(),
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "error",
      error: "This request was blocked due to a misalignment policy violation.",
      codexErrorInfo: "misalignmentPolicyViolation",
      codexAdditionalDetails:
        "The requested change would disable an audit control.",
      codexWillRetry: false,
    });
  });

  it("preserves synthetic app-server process exit errors without turn ids", () => {
    const provider = codexLiveEventConversion as unknown as {
      convertNotificationToSDKMessages: (
        notification: { method: string; params?: unknown },
        sessionId: string,
        usageByTurnId: Map<string, unknown>,
        liveEventState: ReturnType<typeof createLiveEventState>,
      ) => Array<Record<string, unknown>>;
    };

    const messages = provider.convertNotificationToSDKMessages(
      {
        method: "error",
        params: {
          error: {
            message: "Codex app-server exited (code=1, signal=null)",
          },
          willRetry: false,
          codexProcessExit: true,
        },
      },
      "session-1",
      new Map(),
      createLiveEventState(),
    );

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "error",
      error: "Codex app-server exited (code=1, signal=null)",
      codexWillRetry: false,
      codexErrorScope: "app_server_process",
    });
  });

  it("treats a synthetic app-server exit as terminal without a turn id", () => {
    expect(
      codexTurnConsumer.isTurnTerminalNotification(
        {
          method: "error",
          params: {
            error: {
              message: "Codex app-server exited (code=1, signal=null)",
            },
            willRetry: false,
            codexProcessExit: true,
          },
        },
        "turn-1",
      ),
    ).toBe(true);
  });

  it("grants requested permissions for only the requesting bypass turn", async () => {
    const provider = codexApprovals as unknown as {
      handleServerRequestApproval: (
        request: { method: string; id: number; params?: unknown },
        options: { permissionMode?: string },
        signal: AbortSignal,
        permissionMode?: string,
      ) => Promise<Record<string, unknown>>;
    };

    const response = await provider.handleServerRequestApproval(
      {
        method: "item/permissions/requestApproval",
        id: 1,
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "permission-1",
          cwd: "/tmp/project",
          reason: "Need unrestricted filesystem for GPU tooling",
          permissions: {
            network: { enabled: true },
            fileSystem: {
              entries: [
                {
                  path: { type: "special", value: { kind: "root" } },
                  access: "write",
                },
              ],
            },
          },
        },
      },
      { permissionMode: "default" },
      new AbortController().signal,
      "bypassPermissions",
    );

    expect(response).toMatchObject({
      scope: "turn",
      permissions: {
        network: { enabled: true },
        fileSystem: {
          entries: [
            {
              path: { type: "special", value: { kind: "root" } },
              access: "write",
            },
          ],
        },
      },
    });
  });

  it("does not let launch bypass override an Ask turn permission request", async () => {
    const onToolApproval = vi.fn(async () => ({
      behavior: "deny" as const,
    }));
    const provider = codexApprovals as unknown as {
      handleServerRequestApproval: (
        request: { method: string; id: number; params?: unknown },
        options: {
          permissionMode?: string;
          onToolApproval?: typeof onToolApproval;
        },
        signal: AbortSignal,
        permissionMode?: string,
      ) => Promise<Record<string, unknown>>;
    };

    const response = await provider.handleServerRequestApproval(
      {
        method: "item/permissions/requestApproval",
        id: 1,
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "permission-1",
          cwd: "/tmp/project",
          reason: "Need network",
          permissions: { network: { enabled: true } },
        },
      },
      { permissionMode: "bypassPermissions", onToolApproval },
      new AbortController().signal,
      "default",
    );

    expect(onToolApproval).toHaveBeenCalledWith(
      "Permissions",
      expect.any(Object),
      expect.objectContaining({ permissionMode: "default" }),
    );
    expect(response).toEqual({ permissions: {}, scope: "turn" });
  });

  it("surfaces Codex user-input requests and returns answers by question id", async () => {
    const onToolApproval = vi.fn(
      async (
        _toolName: string,
        _input: unknown,
        _options: { signal: AbortSignal; permissionMode?: string },
      ) => ({
        behavior: "allow" as const,
        updatedInput: {
          answers: {
            "secret-id": "swordfish",
            "Choose checks": ["Unit", "Types"],
          },
        },
      }),
    );
    const provider = codexApprovals as unknown as {
      handleServerRequestApproval: (
        request: { method: string; id: number; params?: unknown },
        options: {
          permissionMode?: string;
          onToolApproval?: typeof onToolApproval;
        },
        signal: AbortSignal,
        permissionMode?: string,
      ) => Promise<Record<string, unknown>>;
    };

    const response = await provider.handleServerRequestApproval(
      {
        method: "item/tool/requestUserInput",
        id: 2,
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "question-1",
          isBlocking: false,
          autoResolutionMs: null,
          questions: [
            {
              id: "secret-id",
              header: "Secret",
              question: "Enter the token",
              isOther: true,
              isSecret: true,
              options: null,
            },
            {
              id: "checks-id",
              header: "Checks",
              question: "Choose checks",
              isOther: false,
              isSecret: false,
              options: [
                { label: "Unit", description: "Run unit tests" },
                { label: "Types", description: "Run typecheck" },
              ],
            },
          ],
        },
      },
      { permissionMode: "bypassPermissions", onToolApproval },
      new AbortController().signal,
      "default",
    );

    expect(onToolApproval).toHaveBeenCalledWith(
      "AskUserQuestion",
      expect.objectContaining({
        isBlocking: false,
        questions: [
          expect.objectContaining({
            id: "secret-id",
            isSecret: true,
            isOther: true,
          }),
          expect.objectContaining({
            id: "checks-id",
            isSecret: false,
            isOther: false,
          }),
        ],
      }),
      expect.objectContaining({ permissionMode: "default" }),
    );
    expect(response).toEqual({
      answers: {
        "secret-id": { answers: ["swordfish"] },
        "checks-id": { answers: ["Unit", "Types"] },
      },
    });
  });

  it("treats pre-0.147 user-input requests as blocking", async () => {
    const onToolApproval = vi.fn(async () => ({
      behavior: "allow" as const,
      updatedInput: { answers: { "question-1": "Answer" } },
    }));
    const provider = codexApprovals as unknown as {
      handleServerRequestApproval: (
        request: { method: string; id: number; params?: unknown },
        options: { onToolApproval?: typeof onToolApproval },
        signal: AbortSignal,
        permissionMode?: string,
      ) => Promise<Record<string, unknown>>;
    };

    const response = await provider.handleServerRequestApproval(
      {
        method: "item/tool/requestUserInput",
        id: 3,
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "question-1",
          autoResolutionMs: null,
          questions: [
            {
              id: "question-1",
              header: "Question",
              question: "Legacy request?",
              options: null,
            },
          ],
        },
      },
      { onToolApproval },
      new AbortController().signal,
      "default",
    );

    expect(onToolApproval).toHaveBeenCalledWith(
      "AskUserQuestion",
      expect.objectContaining({ isBlocking: true }),
      expect.objectContaining({ permissionMode: "default" }),
    );
    expect(response).toEqual({
      answers: { "question-1": { answers: ["Answer"] } },
    });
  });
});
