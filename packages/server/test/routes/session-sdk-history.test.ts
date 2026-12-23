import {
  isChildFrame,
  withoutChildFrames,
} from "@yep-anywhere/shared/transcript/childFrame";
import { expect, it } from "vitest";
import { markSubagent } from "../../src/augments/message-utils.js";
import { sdkMessagesToClientMessages } from "../../src/routes/session-sdk-history.js";
import type { SDKMessage } from "../../src/sdk/types.js";

it("keeps child frames recognizable in the live-history fallback", () => {
  const frame = (uuid: string, fields: object) =>
    ({
      type: "assistant",
      uuid,
      message: { role: "assistant", content: [{ type: "text", text: uuid }] },
      ...fields,
    }) as unknown as SDKMessage;
  const history = [
    frame("parent", { parent_tool_use_id: null }),
    frame("legacy", { parent_tool_use_id: "toolu_1" }),
    frame("sidechain", { agentId: "agent-1", isSidechain: true }),
    frame("main-agent", { agentId: "agent-1", isSidechain: false }),
  ];
  const messages = sdkMessagesToClientMessages(history);
  expect(messages).toHaveLength(4);
  expect(withoutChildFrames(messages).map(({ uuid }) => uuid)).toEqual([
    "parent",
    "main-agent",
  ]);
  // The live stream marks exactly the frames that the client drops.
  for (const message of history)
    expect(markSubagent(message as object & typeof message).isSubagent).toBe(
      isChildFrame(message) || undefined,
    );
});
