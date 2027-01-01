import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useSlideArrowKeys } from "../useSlideArrowKeys";

afterEach(cleanup);

it("leaves the arrows to a focused Fit/100% control", () => {
  const onStep = vi.fn();
  function Viewer() {
    const [scale, setScale] = useState("fit");
    useSlideArrowKeys(true, onStep);
    return (
      <>
        <SegmentedControl
          aria-label="Scale"
          options={[
            { value: "fit", label: "Fit" },
            { value: "actual", label: "100%" },
          ]}
          value={scale}
          onChange={setScale}
        />
        <button type="button">Zoom in</button>
      </>
    );
  }
  render(<Viewer />);
  const actual = screen.getByRole("radio", { name: "100%" });
  fireEvent.keyDown(screen.getByRole("radio", { name: "Fit" }), {
    key: "ArrowRight",
  });
  expect(actual.getAttribute("aria-checked")).toBe("true");
  expect(document.activeElement).toBe(actual);
  expect(onStep).not.toHaveBeenCalled();

  fireEvent.keyDown(screen.getByRole("button"), { key: "ArrowRight" });
  expect(onStep).toHaveBeenCalledExactlyOnceWith(1);
});
