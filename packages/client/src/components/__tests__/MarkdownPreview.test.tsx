import {
  cleanup,
  fireEvent,
  render as renderComponent,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownPreview } from "../MarkdownPreview";
import { I18nProvider } from "../../i18n";

const render = (
  ui: Parameters<typeof renderComponent>[0],
  options?: Parameters<typeof renderComponent>[1],
) => renderComponent(ui, { wrapper: I18nProvider, ...options });

describe("MarkdownPreview", () => {
  it("selects whole inline items while leaving code blocks and linked menus alone", () => {
    const contextMenu = vi.fn();
    const { container } = render(
      <I18nProvider>
        <MarkdownPreview
          html={
            '<p><code>lo-teacher-v3-test</code> <code>docs/a file.md</code> <a href="/file"><code>linked.md</code></a> <code><a href="https://example.com">https://example.com</a></code></p><pre><code>block-word</code></pre>'
          }
          onContextMenu={contextMenu}
        />
      </I18nProvider>,
    );
    const code = container.querySelectorAll("code");
    const nestedLink = code[3]!.querySelector("a")!;
    fireEvent.doubleClick(code[0]!);
    expect(document.getSelection()?.toString()).toBe("lo-teacher-v3-test");
    fireEvent.doubleClick(code[1]!);
    expect(document.getSelection()?.toString()).toBe("docs/a file.md");
    fireEvent.doubleClick(code[4]!);
    expect(document.getSelection()?.toString()).toBe("docs/a file.md");
    document.getSelection()?.removeAllRanges();
    fireEvent.contextMenu(code[2]!);
    expect(contextMenu).toHaveBeenCalledTimes(1);
    const nestedLinkMenu = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
    });
    expect(fireEvent(nestedLink, nestedLinkMenu)).toBe(true);
    expect(screen.queryByRole("menuitem", { name: "Copy text" })).toBeNull();
    expect(contextMenu).toHaveBeenCalledTimes(2);
    const touchMenu = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(touchMenu, "pointerType", { value: "touch" });
    expect(fireEvent(code[0]!, touchMenu)).toBe(true);
    expect(screen.queryByRole("menuitem", { name: "Copy text" })).toBeNull();
    expect(contextMenu).toHaveBeenCalledTimes(3);
    fireEvent.contextMenu(code[0]!);
    expect(screen.getByRole("menuitem", { name: "Copy text" })).toBeTruthy();
    expect(contextMenu).toHaveBeenCalledTimes(3);
  });
  afterEach(() => {
    document.getSelection()?.removeAllRanges();
    cleanup();
  });

  it("copies the rendered selection as a semantic table", () => {
    render(
      <MarkdownPreview
        html={
          '<table class="source-table"><tbody><tr><th style="color: red">Header</th></tr></tbody></table>'
        }
      />,
    );
    const preview = screen.getByRole("region", { name: "Markdown preview" });
    const rendered = preview.querySelector("[data-markdown-rendered]");
    if (!rendered) {
      throw new Error("Expected rendered Markdown content");
    }
    const range = document.createRange();
    range.selectNodeContents(rendered);
    document.getSelection()?.addRange(range);
    const setData = vi.fn();

    fireEvent.copy(rendered, {
      clipboardData: { setData },
    });

    expect(setData).toHaveBeenCalledWith("text/plain", "Header");
    expect(setData).toHaveBeenCalledWith(
      "text/html",
      expect.stringMatching(
        /<table><tbody><tr><th\b[^>]*>Header<\/th><\/tr><\/tbody><\/table>/,
      ),
    );
  });

  it("preserves imperatively mounted media when the HTML is unchanged", () => {
    const html = '<span class="local-media-inline-preview"></span>';
    const { container, rerender } = render(
      <MarkdownPreview ariaLabel="Initial preview" html={html} />,
    );
    const mediaRoot = container.querySelector(".local-media-inline-preview");
    if (!mediaRoot) {
      throw new Error("Expected inline media preview root");
    }
    const image = document.createElement("img");
    mediaRoot.append(image);

    rerender(<MarkdownPreview ariaLabel="Updated preview" html={html} />);

    expect(container.querySelector("img")).toBe(image);
  });
});
