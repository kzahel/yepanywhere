import { expect, it } from "vitest";
import { parseToolOutputNotice } from "../toolOutputNotice";

const completion = [
  '[Message] timestamp=2026-12-10T08:44:59Z sender=id/task-754 priority=MESSAGE_PRIORITY_HIGH content=Task id "id/task-754" finished with result:',
  "Duration: 18s",
  "Command exited with code 0.",
  "",
  "Command output:",
  "one",
  "two",
  "",
  "Log: file:///space%20here/task-754.log",
].join("\n");

it("uses only the final local log locator on a successful completion", () => {
  expect(parseToolOutputNotice(completion)).toEqual({
    title: "Command finished",
    metadata: "Task 754 · 18s · Exit 0",
    output: "one\ntwo",
    path: "/space here/task-754.log",
  });
  for (const changed of [
    completion.replace("code 0", "code 1"),
    completion.replace("file:///", "file://host/"),
    completion.replace("%20", "%xx"),
    completion + "\nMore diagnostic information",
  ])
    expect(parseToolOutputNotice(changed)).toBeUndefined();
});

it("retains the delivered preview and the saved file in a Claude output envelope", () => {
  const wrapper =
    "<persisted-output>\r\nOutput too large (38KB). Full output saved to: C:\\Logs\\result.txt\r\n\r\nPreview (first 2KB):\r\nfirst\r\nsecond\r\n</persisted-output>";
  expect(parseToolOutputNotice(wrapper)).toMatchObject({
    path: "C:\\Logs\\result.txt",
    output: "first\r\nsecond",
    title: "Output truncated",
  });
  expect(
    parseToolOutputNotice(wrapper.replace("</persisted-output>", "")),
  ).toBeUndefined();
});
