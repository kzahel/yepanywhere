import { render } from "@testing-library/react";
import { Component, type ReactNode, useState } from "react";

/** React's "not wrapped in act(...)" error. */
export function emitActError(): void {
  let update: (value: number) => void = () => {};
  function Counter() {
    const [value, setValue] = useState(0);
    update = setValue;
    return value;
  }
  render(<Counter />);
  update(1);
}

/** React's deprecated-lifecycle warning, once per class name. */
export function emitLifecycleWarning(): void {
  const Legacy = {
    Legacy: class extends Component {
      override componentWillMount() {}
      override render(): ReactNode {
        return null;
      }
    },
  }.Legacy;
  render(<Legacy />);
}
