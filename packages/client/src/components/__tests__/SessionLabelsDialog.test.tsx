// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import {
  SessionLabelsDialog,
  type SessionLabelsDialogProps,
} from "../SessionLabelsDialog";

function renderDialog(props: Partial<SessionLabelsDialogProps> = {}) {
  const onSave = vi.fn<SessionLabelsDialogProps["onSave"]>(async () => {});
  const onClose = vi.fn();
  render(
    <I18nProvider>
      <SessionLabelsDialog onSave={onSave} onClose={onClose} {...props} />
    </I18nProvider>,
  );
  return { onSave, onClose };
}

const input = () => screen.getByLabelText("Add labels") as HTMLInputElement;
const save = () => screen.getByRole("button", { name: "Save" });

afterEach(() => cleanup());

describe("SessionLabelsDialog", () => {
  it("normalizes typed labels and saves them with the chosen visibility", async () => {
    const { onSave, onClose } = renderDialog({ labels: ["supervisor"] });
    fireEvent.change(input(), { target: { value: " Implementor, reviewer " } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(input().value).toBe("");
    // A label already applied is not added twice.
    fireEvent.change(input(), { target: { value: "REVIEWER" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    fireEvent.click(
      screen.getByRole("radio", { name: /Hide when done \(active only\)/ }),
    );
    await act(async () => fireEvent.click(save()));
    expect(onSave).toHaveBeenCalledWith({
      labels: ["supervisor", "implementor", "reviewer"],
      inboxVisibility: "active-only",
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("rejects invalid labels before they reach the server", () => {
    const { onSave } = renderDialog();
    fireEvent.change(input(), { target: { value: "ok, -bad" } });
    expect(screen.getByText(/"-bad" is not a valid label/)).toBeTruthy();
    expect((save() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(
      screen.queryByRole("button", { name: "Remove label ok" }),
    ).toBeNull();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("caps the label count", () => {
    renderDialog({
      labels: Array.from({ length: 16 }, (_, index) => `l${index}`),
    });
    fireEvent.change(input(), { target: { value: "one-more" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(
      screen.getByText("A session can have at most 16 labels."),
    ).toBeTruthy();
    expect(input().value).toBe("one-more");
  });

  it("offers known and common labels not yet applied", async () => {
    const { onSave } = renderDialog({
      labels: ["reviewer"],
      knownLabels: ["triage"],
    });
    expect(
      screen.queryByRole("button", { name: "Add label reviewer" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add label triage" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Add label implementor" }),
    );
    expect(
      screen.queryByRole("button", { name: "Add label triage" }),
    ).toBeNull();
    await act(async () => fireEvent.click(save()));
    expect(onSave).toHaveBeenCalledWith({
      labels: ["reviewer", "triage", "implementor"],
    });
  });

  it("sends only what changed since it opened, and skips a no-op save", async () => {
    const onSave = vi.fn<SessionLabelsDialogProps["onSave"]>(async () => {});
    const onClose = vi.fn();
    const dialog = (labels: string[]) => (
      <I18nProvider>
        <SessionLabelsDialog
          labels={labels}
          inboxVisibility="default"
          onSave={onSave}
          onClose={onClose}
        />
      </I18nProvider>
    );
    const view = render(dialog(["reviewer"]));
    // A concurrent edit elsewhere updates the row while the dialog is open;
    // the comparison baseline stays what the user opened.
    view.rerender(dialog(["reviewer", "elsewhere"]));
    await act(async () => fireEvent.click(save()));
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("radio", { name: /Hide when done \(active only\)/ }),
    );
    await act(async () => fireEvent.click(save()));
    // Visibility alone: the labels the user never touched are not resent.
    expect(onSave).toHaveBeenCalledWith({ inboxVisibility: "active-only" });
  });

  it("clears labels and restores default visibility", async () => {
    const { onSave } = renderDialog({
      labels: ["implementor", "reviewer"],
      inboxVisibility: "attention-only",
    });
    expect(
      (
        screen.getByRole("radio", {
          name: /^Attention only/,
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Remove label implementor" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Remove label reviewer" }),
    );
    expect(screen.getByText("No labels")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("radio", { name: /Default \(all tiers\)/ }),
    );
    await act(async () => fireEvent.click(save()));
    expect(onSave).toHaveBeenCalledWith({
      labels: [],
      inboxVisibility: "default",
    });
  });

  it("keeps the dialog open with an error when saving fails", async () => {
    const { onSave, onClose } = renderDialog();
    onSave.mockRejectedValueOnce(new Error("HTTP 400"));
    fireEvent.click(screen.getByRole("button", { name: "Add label reviewer" }));
    await act(async () => fireEvent.click(save()));
    expect(screen.getByRole("alert").textContent).toContain("HTTP 400");
    expect(onClose).not.toHaveBeenCalled();
  });
});
