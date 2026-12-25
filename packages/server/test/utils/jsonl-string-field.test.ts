import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readJsonlRecordStringField } from "../../src/utils/jsonl-string-field.js";

async function readCwd(text: string, end = Buffer.byteLength(text)) {
  const dir = await mkdtemp(join(tmpdir(), "jsonl-string-field-"));
  try {
    const path = join(dir, "records.jsonl");
    await writeFile(path, text);
    const file = await open(path);
    try {
      return await readJsonlRecordStringField(file, 0, end, "cwd");
    } finally {
      await file.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("readJsonlRecordStringField", () => {
  it.each([
    ["a plain field", '{"cwd":"/a"}\n', "/a"],
    [
      "escapes in the value",
      '{"cwd":"C:\\\\a \\"b\\" \\u00e9"}\n',
      'C:\\a "b" é',
    ],
    [
      "a field after nested ones",
      '{"p":{"cwd":"in"},"l":["cwd"],"cwd":"/a"}\n',
      "/a",
    ],
    [
      "the name inside a string",
      '{"t":"\\"cwd\\":\\"no\\"","cwd":"/a"}\n',
      "/a",
    ],
    ["the name as a value", '{"t":"cwd","u":"no","cwd":"/a"}\n', "/a"],
    [
      "a value past one chunk",
      `{"t":"${"x".repeat(70_000)}","cwd":"/a"}\n`,
      "/a",
    ],
  ])("finds %s", async (_name, text, value) => {
    expect(await readCwd(text)).toEqual({ value, nextRecord: null });
  });

  it.each([
    ["only a nested field", '{"p":{"cwd":"in"}}\n'],
    ["a value that is not a string", '{"cwd":5,"t":"x"}\n'],
    ["an empty value", '{"cwd":""}\n'],
    ["a value over the size limit", `{"cwd":"${"x".repeat(40_000)}"}\n`],
    ["a record that is an array", '["cwd","/a"]\n'],
  ])("reports the next record after %s", async (_name, text) => {
    expect(await readCwd(`${text}{"cwd":"/next"}\n`)).toEqual({
      value: null,
      nextRecord: text.length,
    });
  });

  it("does not read past the given end", async () => {
    expect(await readCwd('{"cwd":"/a"}\n', 10)).toEqual({
      value: null,
      nextRecord: null,
    });
  });
});
