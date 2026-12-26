import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../i18n";
import { ProviderBadge } from "../ProviderBadge";

afterEach(() => {
  cleanup();
});

function renderBadge(props: Parameters<typeof ProviderBadge>[0]) {
  return render(
    <I18nProvider>
      <ProviderBadge {...props} />
    </I18nProvider>,
  );
}

describe("ProviderBadge", () => {
  it.each([
    ["gemini-4-neon", "4-neon"],
    ["gemini-4-helium", "4-helium"],
    ["gemini-2.5-pro", "2.5P"],
  ])(
    "omits redundant Gem prefix for %s in full and condensed pills",
    (model, expected) => {
      for (const condensed of [false, true]) {
        const { container } = renderBadge({
          provider: "antigravity",
          model,
          condensed,
        });
        const root = container.querySelector("[data-provider-badge]");
        expect(root?.textContent).toBe(expected);
        expect(root?.getAttribute("title")).toContain(model);
        cleanup();
      }
    },
  );

  it("falls back cleanly when a Gemini badge has no modelLabel or no model", () => {
    const emptyLabel = renderBadge({
      provider: "antigravity",
      model: "gemini-",
    });
    expect(
      emptyLabel.container.querySelector("[data-provider-badge]")?.textContent,
    ).toBe("Gem");
    cleanup();

    const noModel = renderBadge({ provider: "antigravity" });
    expect(
      noModel.container.querySelector("[data-provider-badge]")?.textContent,
    ).toBe("Agy");
  });

  it.each([
    ["claude-opus-5-5", "Cl ◐ 5.5"],
    ["gpt-6.1-sol", "Cd So 6.1"],
  ])(
    "keeps non-Gemini Antigravity model prefixes intact for %s",
    (model, expected) => {
      for (const condensed of [false, true]) {
        const { container } = renderBadge({
          provider: "antigravity",
          model,
          condensed,
        });
        expect(
          container.querySelector("[data-provider-badge]")?.textContent,
        ).toBe(expected);
        cleanup();
      }
    },
  );
});
