import { afterEach, describe, expect, it, vi } from "vitest";
import { highlightWorker } from "../../src/highlighting/highlight-worker-host.js";
import {
  __test__,
  getLanguageForPath,
  highlightCode,
  highlightFile,
} from "../../src/highlighting/index.js";

const { MAX_LINES } = __test__;

afterEach(() => {
  vi.restoreAllMocks();
  __test__.clearCache();
});

describe("getLanguageForPath", () => {
  describe("edge cases", () => {
    it("returns null for unknown extension", () => {
      expect(getLanguageForPath("/path/to/file.unknown")).toBeNull();
    });

    it("returns null for file without extension", () => {
      expect(getLanguageForPath("/path/to/Makefile")).toBeNull();
    });

    it("handles case insensitivity for extension", () => {
      expect(getLanguageForPath("/path/to/FILE.TS")).toBe("typescript");
      expect(getLanguageForPath("/path/to/FILE.PY")).toBe("python");
    });

    it("handles multiple dots in filename", () => {
      expect(getLanguageForPath("/path/to/file.test.ts")).toBe("typescript");
      expect(getLanguageForPath("/path/to/app.module.ts")).toBe("typescript");
    });

    it("returns null for empty path", () => {
      expect(getLanguageForPath("")).toBeNull();
    });

    it("handles paths with special characters", () => {
      expect(getLanguageForPath("/path/to/my file [1].ts")).toBe("typescript");
    });
  });
});

describe("highlightCode", () => {
  it("returns highlighted HTML for known language", async () => {
    const result = await highlightCode("const x = 1;", "typescript");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    expect(result.html).toContain("<pre");
    expect(result.html).toContain("shiki");
    expect(result.language).toBe("typescript");
    expect(result.truncated).toBe(false);
  });

  it("returns null for unknown language", async () => {
    const result = await highlightCode("some code", "unknownlang");

    expect(result).toBeNull();
  });

  it("accepts ts as a valid Shiki language directly", async () => {
    const result = await highlightCode("const x = 1;", "ts");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    // Shiki has both 'ts' and 'typescript' as valid bundled languages.
    // Since 'ts' is found in bundledLanguages, it's used directly without
    // going through EXTENSION_TO_LANG mapping.
    expect(result.language).toBe("ts");
  });

  it("uses EXTENSION_TO_LANG for unknown Shiki languages", async () => {
    // 'htm' is not a Shiki bundled language but maps to 'html' via EXTENSION_TO_LANG
    const result = await highlightCode("<html></html>", "htm");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    expect(result.language).toBe("html");
  });

  it("handles empty code", async () => {
    const result = await highlightCode("", "typescript");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    expect(result.lineCount).toBe(1);
  });

  it("counts lines correctly", async () => {
    const code = "line1\nline2\nline3";
    const result = await highlightCode(code, "typescript");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    expect(result.lineCount).toBe(3);
  });

  // The worker is stubbed so the boundary is checked on the exact text handed to
  // it, without tokenizing 10,000 lines; the real worker's truncated render is
  // covered by src/highlighting/index.test.ts.
  it.each([
    { extraLines: 0, truncated: false },
    { extraLines: 1, truncated: true },
  ])(
    "sends at most MAX_LINES to the worker with $extraLines extra lines",
    async ({ extraLines, truncated }) => {
      const highlight = vi
        .spyOn(highlightWorker, "highlight")
        .mockResolvedValue("<pre></pre>");
      const lines = Array.from(
        { length: MAX_LINES + extraLines },
        (_, i) => `// line ${i}`,
      );

      const result = await highlightCode(lines.join("\n"), "typescript");

      expect(highlight).toHaveBeenCalledExactlyOnceWith(
        lines.slice(0, MAX_LINES).join("\n"),
        "typescript",
      );
      expect(result).toMatchObject({
        truncated,
        lineCount: MAX_LINES + extraLines,
      });
    },
  );

  it("highlights different languages correctly", async () => {
    const pythonResult = await highlightCode("def foo(): pass", "python");
    const jsResult = await highlightCode("function foo() {}", "javascript");
    const goResult = await highlightCode("func main() {}", "go");

    expect(pythonResult).not.toBeNull();
    expect(jsResult).not.toBeNull();
    expect(goResult).not.toBeNull();

    if (pythonResult === null) throw new Error("Expected pythonResult");
    if (jsResult === null) throw new Error("Expected jsResult");
    if (goResult === null) throw new Error("Expected goResult");

    expect(pythonResult.language).toBe("python");
    expect(jsResult.language).toBe("javascript");
    expect(goResult.language).toBe("go");
  });

  it("handles special characters in code", async () => {
    const result = await highlightCode("<div>Hello & World</div>", "html");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    // Shiki uses hex entity encoding (&#x3C; for <, &#x26; for &)
    // rather than named entities (&lt;, &amp;)
    expect(result.html).toContain("&#x3C;"); // < escaped
    expect(result.html).toContain("&#x26;"); // & escaped
  });

  it("handles unicode in code", async () => {
    const result = await highlightCode('const emoji = "🚀";', "typescript");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    expect(result.html).toBeTruthy();
  });

  it("uses CSS variables theme", async () => {
    const result = await highlightCode("const x = 1;", "typescript");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    // CSS variables theme outputs style attributes with var(--shiki-...)
    expect(result.html).toContain("--shiki");
  });

  it("highlights diff content", async () => {
    const diffCode = `@@ -1,3 +1,3 @@
 context
-old
+new`;

    const result = await highlightCode(diffCode, "diff");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    expect(result.language).toBe("diff");
  });
});

describe("highlightFile", () => {
  it("highlights file based on extension", async () => {
    const result = await highlightFile("const x = 1;", "/path/to/file.ts");

    expect(result).not.toBeNull();
    if (result === null) throw new Error("Expected result");
    expect(result.language).toBe("typescript");
  });

  it("returns null for unknown file type", async () => {
    const result = await highlightFile("some content", "/path/to/file.unknown");

    expect(result).toBeNull();
  });

  it("returns null for file without extension", async () => {
    const result = await highlightFile("content", "/path/to/Dockerfile");

    expect(result).toBeNull();
  });
});
