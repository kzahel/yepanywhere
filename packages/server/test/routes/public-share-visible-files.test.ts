import {
  type AppMessage,
  type AppSession,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import { visibleTranscriptFilePaths } from "../../src/routes/public-share-visible-files.js";

const projectId = toUrlProjectId("/work/project");

function visible(...messages: unknown[]): string[] {
  const session = { messages: messages as AppMessage[] } as AppSession;
  return [...visibleTranscriptFilePaths(session, projectId)].sort();
}

const user = (content: unknown, fields = {}) => ({
  type: "user",
  message: { role: "user", content },
  ...fields,
});
const assistant = (...content: unknown[]) => ({
  type: "assistant",
  message: { role: "assistant", content },
});

describe("visibleTranscriptFilePaths", () => {
  it("takes rendered links and media, but no text, foreign or private link", () => {
    const html = [
      `<a href="/projects/${projectId}/file?path=docs%2Fa%20%26%20b.md&amp;line=3">a</a>`,
      `<img src="/api/local-image?path=shots%2Fone.png">`,
      `<a href="/projects/${toUrlProjectId("/work/other")}/file?path=other.md">b</a>`,
      `<a href="https://example.com/api/local-file?path=remote.md">c</a>`,
      `<a href="/projects/${projectId}/file?path=p.md" data-ya-path="p.md" data-ya-private-project-file-link="true">d</a>`,
      '<code>&lt;a href="/api/local-file?path=quoted.md"&gt;</code>',
    ].join("");
    expect(
      visible(assistant({ type: "text", text: "mentioned.md", _html: html })),
    ).toEqual(["docs/a & b.md", "shots/one.png"]);
  });

  it("takes attachments and local media from a user turn", () => {
    expect(
      visible(
        user(
          [
            "See ![shot](shots/two.png), [notes](notes.md) and `![no](code.png)`",
            "",
            "User uploaded files:",
            "- [a.pdf](</data/a (1).pdf>) (2 KB, application/pdf)",
            "- old.png (1 KB, image/png): /data/old.png",
          ].join("\n"),
          { _projectPathLinks: [{ text: "x.ts", filePath: "src/x.ts" }] },
        ),
        user([{ type: "input_image", file_path: "/data/pasted.png" }]),
      ),
    ).toEqual([
      "/data/a (1).pdf",
      "/data/old.png",
      "/data/pasted.png",
      "shots/two.png",
      "src/x.ts",
    ]);
  });

  it("takes the files tool rows name, not paths inside other tools", () => {
    expect(
      visible(
        assistant(
          {
            type: "tool_use",
            id: "1",
            name: "Read",
            input: { file_path: "Makefile" },
          },
          {
            type: "tool_use",
            id: "2",
            name: "view_image",
            input: { path: "v.png" },
          },
          {
            type: "tool_use",
            id: "3",
            name: "Edit",
            input: {
              _rawPatch: "*** Update File: p1.ts\n@@\n*** Move to: p2.ts",
            },
          },
          {
            type: "tool_use",
            id: "4",
            name: "Task",
            input: { path: "task.md" },
          },
          {
            type: "tool_use",
            id: "5",
            name: "Bash",
            input: {
              command: "cat linked.txt hidden.txt",
              _projectPathLinks: [
                { text: "linked.txt", filePath: "linked.txt" },
              ],
            },
            _displayActions: [
              { kind: "read", path: "shown.txt", name: "shown.txt" },
            ],
          },
        ),
        user(
          [{ type: "tool_result", tool_use_id: "1", content: "in-output.md" }],
          {
            toolUseResult: { file: { filePath: "/work/project/Makefile" } },
          },
        ),
        user([{ type: "tool_result", tool_use_id: "4", content: "" }], {
          toolUseResult: { filePath: "child-output.md" },
        }),
      ),
    ).toEqual([
      "/work/project/Makefile",
      "Makefile",
      "linked.txt",
      "p1.ts",
      "p2.ts",
      "shown.txt",
      "v.png",
    ]);
  });
});
