import { afterEach, describe, expect, it, vi } from "vitest";
import { handleServerRequestApproval } from "../../../src/sdk/providers/codex-approvals.js";
import { log } from "../../../src/sdk/providers/codex-log.js";
import type { McpServerElicitationRequestParams } from "../../../src/sdk/providers/codex-protocol/index.js";
import type { CanUseTool, PermissionMode } from "../../../src/sdk/types.js";
import {
  MessageQueue,
  Process,
  createMockIterator,
  toUrlProjectId,
} from "../../process.test-support.js";

const context = {
  serverName: "inventory",
  threadId: "thread-1",
  turnId: "turn-1",
  environmentId: null,
  message: "Confirm the request",
};
const confirmation = {
  ...context,
  mode: "form",
  requestedSchema: { type: "object", properties: {} },
  _meta: null,
} satisfies McpServerElicitationRequestParams;
const toolApproval = {
  ...confirmation,
  message: "Allow the inventory MCP server to run tool lookup?",
  _meta: {
    codex_approval_kind: "mcp_tool_call",
    tool_name: "lookup",
    tool_description: "Find an inventory record",
    tool_params: { sku: "419" },
    persist: ["session", "always"],
  },
} satisfies McpServerElicitationRequestParams;
const urlRequest = {
  ...context,
  mode: "url",
  url: "https://example.test/authorize?scope=inventory",
  elicitationId: "auth-1",
  _meta: null,
} satisfies McpServerElicitationRequestParams;

const accepted = { action: "accept", content: {}, _meta: null };
const declined = { action: "decline", content: null, _meta: null };
const cancelled = { action: "cancel", content: null, _meta: null };
const interrupted = {
  ...cancelled,
  _meta: { codex_approval_cancellation_reason: "interrupted" },
};

function form(properties: Record<string, unknown>, required?: unknown) {
  return {
    ...confirmation,
    requestedSchema: { type: "object", properties, required },
  };
}

function handle(
  params: unknown,
  onToolApproval?: CanUseTool,
  signal = new AbortController().signal,
  permissionMode: PermissionMode = "default",
) {
  return handleServerRequestApproval(
    { id: 12, method: "mcpServer/elicitation/request", params },
    { cwd: "/test", onToolApproval },
    signal,
    permissionMode,
  );
}

function approving(answers?: Record<string, unknown>) {
  return vi.fn<CanUseTool>().mockResolvedValue({
    behavior: "allow",
    updatedInput: answers === undefined ? undefined : { answers },
  });
}

function expectWarning() {
  return vi.spyOn(log, "warn").mockImplementation(() => {});
}

afterEach(() => vi.restoreAllMocks());

describe("Codex MCP elicitation", () => {
  it("bridges tool approvals with a concise argument preview and one-off acceptance", async () => {
    const approve = approving({ persist: "always" });
    const signal = new AbortController().signal;
    await expect(
      handle(toolApproval, approve, signal, "bypassPermissions"),
    ).resolves.toEqual(accepted);
    expect(approve).toHaveBeenCalledExactlyOnceWith(
      "inventory:lookup",
      {
        ...context,
        message: toolApproval.message,
        summary: '{"sku":"419"}',
        toolName: "lookup",
        arguments: { sku: "419" },
        description: "Find an inventory record",
      },
      { signal, permissionMode: "bypassPermissions" },
    );
    const input = approve.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(Object.keys(input)[0]).toBe("summary");
  });

  it.each([
    ["inventory", "inventory:mcp_tool"],
    [undefined, "McpTool"],
  ])(
    "falls back for missing tool names on %s",
    async (serverName, expectedName) => {
      const approve = approving();
      await expect(
        handle(
          {
            ...toolApproval,
            serverName,
            _meta: {
              codex_approval_kind: "mcp_tool_call",
              tool_name: " ",
              tool_description: "Look up a record",
            },
          },
          approve,
        ),
      ).resolves.toEqual(accepted);
      expect(approve).toHaveBeenCalledWith(
        expectedName,
        expect.objectContaining({ summary: "Look up a record" }),
        expect.anything(),
      );
    },
  );

  it.each([
    [confirmation, "inventory:elicitation", {}],
    [
      { ...confirmation, mode: undefined, serverName: undefined, turnId: null },
      "McpElicitation",
      {},
    ],
    [urlRequest, "inventory:url", null],
    [
      {
        ...urlRequest,
        mode: undefined,
        serverName: "",
        url: "http://example.test/",
      },
      "McpUrl",
      null,
    ],
  ])(
    "accepts tagged and legacy confirmations and URLs (case %#)",
    async (params, name, content) => {
      const approve = approving();
      await expect(handle(params, approve)).resolves.toEqual({
        ...accepted,
        content,
      });
      const details =
        "url" in params
          ? { url: params.url, elicitationId: params.elicitationId }
          : {};
      expect(approve).toHaveBeenCalledWith(
        name,
        expect.objectContaining({
          ...details,
          message: params.message,
          threadId: params.threadId,
          turnId: params.turnId,
          serverName: params.serverName || undefined,
        }),
        expect.anything(),
      );
    },
  );

  it("maps every primitive form type and returns answers by field key", async () => {
    const properties = {
      note: { type: "string", title: "Details", minLength: 2 },
      active: { type: "boolean" },
      archived: { type: "boolean" },
      price: { type: "number", minimum: 0, maximum: 100 },
      count: { type: "integer" },
      status: { type: "string", enum: ["open", "closed"] },
      color: { type: "string", enum: ["b", "r"], enumNames: ["Blue"] },
      priority: {
        type: "string",
        oneOf: [
          { const: "1", title: "2" },
          { const: "2", title: "1" },
        ],
      },
      zones: {
        type: "array",
        items: { type: "string", enum: ["west", "east"] },
      },
      tags: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        items: {
          anyOf: [
            { const: "a", title: "Alpha, Beta" },
            { const: "b", title: "Gamma" },
          ],
        },
      },
      unused: { type: "string", default: "default" },
    };
    const approve = approving({
      note: "User text",
      active: "Yes",
      archived: ["No"],
      price: " 1.25e1 ",
      count: "-7",
      status: "closed",
      color: "Blue",
      priority: "2",
      zones: ["east"],
      tags: ["Alpha, Beta", "Gamma"],
      unexpected: "ignore me",
    });
    await expect(
      handle(form(properties, ["note", "active", "price"]), approve),
    ).resolves.toEqual({
      ...accepted,
      content: {
        note: "User text",
        active: true,
        archived: false,
        price: 12.5,
        count: -7,
        status: "closed",
        color: "b",
        priority: "1",
        zones: ["east"],
        tags: ["a", "b"],
      },
    });
    expect(approve).toHaveBeenCalledWith(
      "AskUserQuestion",
      expect.objectContaining({
        ...context,
        questions: expect.arrayContaining([
          expect.objectContaining({
            id: "note",
            question: "Details",
            multiSelect: false,
            isOther: true,
            options: [],
          }),
          expect.objectContaining({
            id: "active",
            multiSelect: false,
            isOther: false,
            options: [
              { label: "Yes", description: "" },
              { label: "No", description: "" },
            ],
          }),
          expect.objectContaining({
            id: "tags",
            multiSelect: true,
            isOther: false,
            options: [
              { label: "Alpha, Beta", description: "" },
              { label: "Gamma", description: "" },
            ],
          }),
        ]),
      }),
      expect.anything(),
    );
  });

  it("safely preserves form keys that collide with object or panel keys", async () => {
    const params = form(
      { ["__proto__"]: { type: "string" }, ":__proto__": { type: "boolean" } },
      ["__proto__"],
    );
    const approve = approving({ ":__proto__": "Data", "::__proto__": "Yes" });
    await expect(handle(params, approve)).resolves.toEqual({
      ...accepted,
      content: { ["__proto__"]: "Data", ":__proto__": true },
    });
  });

  it.each([
    ["required answer missing", { type: "string" }, {}],
    ["empty numeric text", { type: "number" }, { value: " " }],
    ["non-finite number", { type: "number" }, { value: "1e999" }],
    ["invalid number syntax", { type: "number" }, { value: "0x10" }],
    ["out-of-bounds number", { type: "number", maximum: 1 }, { value: "1.2" }],
    ["fractional integer", { type: "integer" }, { value: "1.5" }],
    ["unsafe integer", { type: "integer" }, { value: "9007199254740993" }],
    [
      "multiple single-select answers",
      { type: "boolean" },
      { value: ["Yes", "No"] },
    ],
    ["invalid boolean", { type: "boolean" }, { value: "maybe" }],
    ["unknown enum value", { type: "string", enum: ["one"] }, { value: "two" }],
    [
      "invalid multi-select item",
      { type: "array", items: { enum: ["one"] } },
      { value: ["one", "two"] },
    ],
    [
      "too few items",
      { type: "array", minItems: 2, items: { enum: ["one", "two"] } },
      { value: ["one", "one"] },
    ],
  ])(
    "cancels malformed submitted answers: %s",
    async (_name, schema, answers) => {
      const warn = expectWarning();
      await expect(
        handle(form({ value: schema }, ["value"]), approving(answers)),
      ).resolves.toEqual(cancelled);
      expect(warn).toHaveBeenCalledWith(
        { requestId: 12 },
        expect.stringContaining("answers"),
      );
    },
  );

  it.each([
    ["missing params", undefined],
    ["non-record params", []],
    ["missing thread", { ...confirmation, threadId: undefined }],
    ["invalid turn", { ...confirmation, turnId: 1 }],
    ["missing message", { ...confirmation, message: undefined }],
    ["missing form schema", { ...confirmation, requestedSchema: undefined }],
    [
      "ambiguous legacy payload",
      { ...confirmation, mode: undefined, url: urlRequest.url },
    ],
    ["unsupported OpenAI form", { ...confirmation, mode: "openai/form" }],
    [
      "unsupported alternate OpenAI form",
      { ...confirmation, mode: "openaiForm" },
    ],
    [
      "unsupported user verification",
      { ...confirmation, mode: "openai/userVerification" },
    ],
    ["unknown mode", { ...confirmation, mode: "unknown" }],
    ["missing URL", { ...urlRequest, url: undefined }],
    ["missing URL request ID", { ...urlRequest, elicitationId: undefined }],
    ["malformed URL", { ...urlRequest, url: "https://" }],
    ["relative URL", { ...urlRequest, url: "/authenticate" }],
    ["unsafe scheme", { ...urlRequest, url: "javascript:alert(1)" }],
    ["non-HTTP scheme", { ...urlRequest, url: "file:///private/auth" }],
    ["required field absent", form({}, ["value"])],
    ["inherited required field", form({}, ["toString"])],
    ["malformed required", form({ value: { type: "string" } }, "value")],
    ["object field", form({ value: { type: "object" } })],
    [
      "array without enums",
      form({ value: { type: "array", items: { type: "string" } } }),
    ],
    [
      "array with non-string choices",
      form({ value: { type: "array", items: { enum: [1] } } }),
    ],
    ["malformed field", form({ value: { type: "string", title: [] } })],
    ["malformed enum", form({ value: { type: "string", enum: "red" } })],
    ["empty enum", form({ value: { type: "string", enum: [] } })],
    [
      "ambiguous enum labels",
      form({
        value: {
          type: "string",
          enum: ["a", "b"],
          enumNames: ["Same", "Same"],
        },
      }),
    ],
    [
      "invalid numeric bound",
      form({ value: { type: "number", minimum: "1" } }),
    ],
  ])("cancels without prompting: %s", async (_name, params) => {
    const warn = expectWarning();
    const approve = approving();
    await expect(handle(params, approve)).resolves.toEqual(cancelled);
    expect(approve).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([
    ["tool", toolApproval, interrupted],
    ["confirmation", confirmation, cancelled],
    ["form", form({ value: { type: "string" } }), cancelled],
    ["URL", urlRequest, cancelled],
  ])(
    "distinguishes denial and abort for %s requests",
    async (_kind, params, onAbort) => {
      const deny = vi
        .fn<CanUseTool>()
        .mockResolvedValue({ behavior: "deny", interrupt: true });
      await expect(handle(params, deny)).resolves.toEqual(declined);
      const preAborted = approving();
      await expect(
        handle(params, preAborted, AbortSignal.abort()),
      ).resolves.toEqual(onAbort);
      expect(preAborted).not.toHaveBeenCalled();

      const controller = new AbortController();
      const decision = Promise.withResolvers<Awaited<ReturnType<CanUseTool>>>();
      const pending = handle(params, () => decision.promise, controller.signal);
      controller.abort();
      await expect(pending).resolves.toEqual(onAbort);
      decision.resolve({ behavior: "allow" });
    },
  );

  it("declines when the approval callback is unavailable or fails", async () => {
    const warn = expectWarning();
    const broken = vi
      .fn<CanUseTool>()
      .mockRejectedValue(new Error("callback failed"));
    await expect(handle(toolApproval)).resolves.toEqual(declined);
    await expect(handle(toolApproval, broken)).resolves.toEqual(declined);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 12 }),
      expect.stringContaining("callback failed"),
    );
  });
});

describe("Codex MCP elicitation through Process", () => {
  function createProcess() {
    return new Process(createMockIterator([]), {
      queue: new MessageQueue(),
      projectPath: "/test",
      projectId: toUrlProjectId("/test"),
      sessionId: "sess-1",
      provider: "codex",
      idleTimeoutMs: 100,
      permissions: { deny: ["inventory:blocked(*)", "AskUserQuestion(*)"] },
      interruptFn: async () => true,
    });
  }

  it("uses the live mode and deny rules for tools, and still asks questions in Bypass", async () => {
    const process = createProcess();
    const approve = process.handleToolApproval.bind(process);
    const pending = handle(
      toolApproval,
      approve,
      new AbortController().signal,
      "bypassPermissions",
    );
    expect(process.getPendingInputRequest()).toMatchObject({
      type: "tool-approval",
      toolName: "inventory:lookup",
    });
    process.setPermissionMode("bypassPermissions");
    await expect(pending).resolves.toEqual(accepted);
    await expect(handle(toolApproval, approve)).resolves.toEqual(accepted);

    const blocked = {
      ...toolApproval,
      _meta: { ...toolApproval._meta, tool_name: "blocked" },
    };
    await expect(
      handle(
        blocked,
        approve,
        new AbortController().signal,
        "bypassPermissions",
      ),
    ).resolves.toEqual(declined);
    expect(process.getPendingInputRequest()).toBeNull();

    const pendingForm = handle(
      form({ include: { type: "boolean" } }, ["include"]),
      approve,
      new AbortController().signal,
      "bypassPermissions",
    );
    const question = process.getPendingInputRequest();
    expect(question).toMatchObject({
      type: "question",
      toolName: "AskUserQuestion",
    });
    expect(
      process.respondToInput(question!.id, "approve", { include: "No" }),
    ).toBe(true);
    await expect(pendingForm).resolves.toEqual({
      ...accepted,
      content: { include: false },
    });
  });

  it("marks a stopped turn as interrupted even when the session signal remains live", async () => {
    const process = createProcess();
    const signal = new AbortController().signal;
    const approve = process.handleToolApproval.bind(process);
    const pending = handle(toolApproval, approve, signal);
    expect(process.getPendingInputRequest()).not.toBeNull();
    await expect(process.interrupt()).resolves.toBe(true);
    expect(signal.aborted).toBe(false);
    await expect(pending).resolves.toEqual(interrupted);
    expect(process.getPendingInputRequest()).toBeNull();
  });
});
