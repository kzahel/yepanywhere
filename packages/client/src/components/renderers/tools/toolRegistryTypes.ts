import type { ReactNode } from "react";
import type { RenderContext } from "../types";
import type { PreparedToolDisplay } from "./defineTool";
import type { DisplayRecord } from "./prepareDisplay";

/** What the tool_use and tool_result blocks ask of the tool registry. */
export interface ToolRegistry {
  prepare(toolName: string, record: DisplayRecord): PreparedToolDisplay;
  renderToolUse(
    name: string,
    input: unknown,
    context: RenderContext,
  ): ReactNode;
  renderToolResult(
    name: string,
    result: unknown,
    isError: boolean,
    context: RenderContext,
    input?: unknown,
  ): ReactNode;
}
