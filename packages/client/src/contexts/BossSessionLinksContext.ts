import { createContext, type MouseEvent, type PointerEvent } from "react";
import type { BossSessionLinks } from "../lib/bossSessionLinks";

/**
 * Session ids the current boss session's prose links, and what to do on them.
 * Null outside a boss session. The value changes only with the roster.
 */
export const BossSessionLinksContext = createContext<{
  links: BossSessionLinks;
  /** Each returns true when the event was on such a link and is handled. */
  onClick(event: MouseEvent): boolean;
  onContextMenu(event: MouseEvent): boolean;
  onPointerOver(event: PointerEvent): void;
} | null>(null);
