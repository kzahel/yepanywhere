import { expect, it } from "vitest";
import { withoutEncryptedAgentText } from "./encryptedAgentText.js";

const token = `gAAAAAB${"synthetic-ciphertext_".repeat(20)}==`;
const input = (message: string) => ({ task_name: "probe", message });

it.each(["spawn_agent", "send_message", "followup_task"])(
  "drops the message that Codex encrypts for %s",
  (tool) => {
    const record = input(token);
    const shown = withoutEncryptedAgentText(tool, record);
    expect(shown).toEqual({ task_name: "probe" });
    // Repeated projections of one record keep the item's identity.
    expect(withoutEncryptedAgentText(tool, record)).toBe(shown);
    expect(
      withoutEncryptedAgentText(tool, input(`${token.slice(0, 200)}…`)),
    ).toEqual({ task_name: "probe" });
  },
);

it.each([
  ["the shortest token", `gAAAAAB${"x".repeat(91)}==`],
  ["one padding character", `gAAAAAB${"x".repeat(112)}=`],
  ["no padding", `gAAAAAB${"x".repeat(133)}`],
])("drops a message of any valid length: %s", (_, message) => {
  expect(message.length % 4).toBe(0);
  expect(withoutEncryptedAgentText("send_message", input(message))).toEqual({
    task_name: "probe",
  });
});

it("keeps everything that a reader can read", () => {
  for (const [tool, record] of [
    // Plain text about the prefix, also from providers sharing the tool name.
    ["spawn_agent", input("gAAAA is how a Fernet token starts")],
    ["spawn_agent", input("gAAAA")],
    ["send_message", input(`Decode ${token} for me`)],
    ["spawn_agent", { description: token, prompt: token }],
    // Codex does not encrypt the message of its older tool.
    ["send_input", input(token)],
    ["Bash", { command: token, message: token }],
  ] as const)
    expect(withoutEncryptedAgentText(tool, record)).toBe(record);
});
