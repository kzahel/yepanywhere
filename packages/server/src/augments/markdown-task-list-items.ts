import type { StateCore } from "markdown-it";

export function renderTaskListItems(state: StateCore): void {
  const pendingItems: boolean[] = [];
  for (const token of state.tokens) {
    if (token.type === "list_item_open") {
      pendingItems.push(true);
      continue;
    }
    if (token.type === "list_item_close") {
      pendingItems.pop();
      continue;
    }
    if (
      token.type !== "inline" ||
      pendingItems.length === 0 ||
      !pendingItems[pendingItems.length - 1]
    ) {
      continue;
    }

    pendingItems[pendingItems.length - 1] = false;
    const first = token.children?.[0];
    if (first?.type !== "text") continue;
    const match = /^\[([ xX])\]\s+/.exec(first.content);
    if (!match) continue;

    first.content = first.content.slice(match[0].length);
    const checkbox = new state.Token("html_inline", "", 0);
    checkbox.content = `<input${match[1]?.toLowerCase() === "x" ? ' checked=""' : ""} disabled="" type="checkbox"> `;
    token.children?.unshift(checkbox);
  }
}
