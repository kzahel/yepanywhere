import type { ProviderName } from "@yep-anywhere/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ToastProvider } from "../../contexts/ToastContext";
import { I18nProvider } from "../../i18n";
import { usePermissionModeAdvisory } from "../usePermissionModeAdvisory";

function Picker({
  provider,
  onSelect,
}: {
  provider: ProviderName;
  onSelect: (mode: string) => void;
}) {
  const select = usePermissionModeAdvisory(provider, onSelect);
  return (
    <>
      <textarea />
      <button type="button" onClick={() => select("default")}>
        Ask
      </button>
      <button type="button" onClick={() => select("auto")}>
        Auto
      </button>
    </>
  );
}

const pick = (provider: ProviderName) => {
  const onSelect = vi.fn();
  render(
    <I18nProvider>
      <ToastProvider>
        <Picker provider={provider} onSelect={onSelect} />
      </ToastProvider>
    </I18nProvider>,
  );
  const composer = screen.getByRole("textbox");
  composer.focus();
  return { composer, onSelect };
};

it("notes what Auto costs with Antigravity, and leaves focus alone", () => {
  const { composer, onSelect } = pick("antigravity");
  fireEvent.click(screen.getByText("Ask"));
  expect(screen.queryByText(/extra context and tokens/)).toBeNull();
  fireEvent.click(screen.getByText("Auto"));
  expect(screen.getByText(/extra context and tokens/)).toBeTruthy();
  expect(onSelect.mock.calls).toEqual([["default"], ["auto"]]);
  expect(document.activeElement).toBe(composer);
});

it("says nothing for other providers", () => {
  const { onSelect } = pick("claude");
  fireEvent.click(screen.getByText("Auto"));
  expect(onSelect).toHaveBeenCalledWith("auto");
  expect(screen.queryByText(/extra context and tokens/)).toBeNull();
});
