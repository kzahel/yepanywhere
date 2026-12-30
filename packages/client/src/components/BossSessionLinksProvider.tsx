import {
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";
import { BossSessionLinksContext } from "../contexts/BossSessionLinksContext";
import type { DraftControls } from "../hooks/useDraftPersistence";
import { useProjectBosses } from "../hooks/useProjectBosses";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { toBrowserAppHref } from "../lib/appHref";
import {
  BOSS_SESSION_LINK_ATTRIBUTE,
  type BossSessionLink,
  createBossSessionLinks,
  insertSessionReference,
} from "../lib/bossSessionLinks";
import { sessionPagePath } from "../lib/sessionPagePath";
import { useSessionHoverCard } from "./SessionHoverCardTarget";

interface HoveredLink {
  element: HTMLElement;
  link: BossSessionLink;
  clientX: number;
}

/**
 * Makes ids of the sessions under this boss work as links in its prose: the
 * sidebar's card on hover, the session on a click, and the id into the
 * composer on a right-click.
 */
export function BossSessionLinksProvider({
  sessionId,
  projectId,
  draftControlsRef,
  children,
}: {
  sessionId: string;
  projectId: string;
  draftControlsRef: RefObject<DraftControls | null>;
  children: ReactNode;
}) {
  const { bosses, members } = useProjectBosses();
  const basePath = useRemoteBasePath();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const isBoss = bosses.some((boss) => boss.sessionId === sessionId);
  // Rows change with every report; the prose only needs whom to link.
  const rosterKey = isBoss
    ? JSON.stringify(
        members
          .filter((member) => member.projectId === projectId)
          .map((member) => ({
            sessionId: member.sessionId,
            projectId: member.projectId,
            sessionProjectId: member.sessionProjectId,
            title: member.title,
          })),
      )
    : "[]";
  const [hovered, setHovered] = useState<HoveredLink | null>(null);
  const value = useMemo(() => {
    const links = createBossSessionLinks(
      JSON.parse(rosterKey),
      (linkedProjectId, linkedSessionId) => {
        const path = sessionPagePath(
          basePath,
          linkedProjectId,
          linkedSessionId,
        );
        return { path, href: toBrowserAppHref(path) };
      },
    );
    if (!links) return null;
    const linkAt = (target: EventTarget | null) => {
      const element =
        target instanceof Element
          ? target.closest<HTMLElement>(`[${BOSS_SESSION_LINK_ATTRIBUTE}]`)
          : null;
      const link = links.find(
        element?.getAttribute(BOSS_SESSION_LINK_ATTRIBUTE) ?? "",
      );
      return element && link ? { element, link } : null;
    };
    return {
      links,
      onClick(event: MouseEvent) {
        const at = linkAt(event.target);
        if (!at) return false;
        const plain =
          event.button === 0 &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey;
        if (plain) {
          event.preventDefault();
          void navigateRef.current(at.link.path);
        }
        return true;
      },
      onContextMenu(event: MouseEvent) {
        const at = linkAt(event.target);
        if (!at) return false;
        const controls = draftControlsRef.current;
        // A finger's long press and Shift keep the browser's own menu.
        const byTouch =
          event.nativeEvent instanceof globalThis.PointerEvent &&
          event.nativeEvent.pointerType === "touch";
        if (event.shiftKey || byTouch || !controls) return true;
        event.preventDefault();
        event.stopPropagation();
        const caret = insertSessionReference(
          controls,
          at.element.textContent ?? "",
        );
        setHovered(null);
        // Now, not after a frame: the next key may come first.
        controls.focus?.({ preventScroll: true });
        controls.setSelectionRange?.(caret, caret);
        return true;
      },
      onPointerOver(event: ReactPointerEvent) {
        if (event.pointerType === "touch") return;
        const at = linkAt(event.target);
        if (at) setHovered({ ...at, clientX: event.clientX });
      },
    };
  }, [rosterKey, basePath, draftControlsRef]);
  const leave = useCallback(
    (element: HTMLElement) =>
      setHovered((current) => (current?.element === element ? null : current)),
    [],
  );
  return (
    <BossSessionLinksContext value={value}>
      {children}
      {hovered && (
        <HoveredSessionCard
          key={hovered.link.sessionId}
          hovered={hovered}
          onLeave={leave}
        />
      )}
    </BossSessionLinksContext>
  );
}

/** The card for a link in rendered HTML, which has no component of its own. */
function HoveredSessionCard({
  hovered: { element, link, clientX },
  onLeave,
}: {
  hovered: HoveredLink;
  onLeave: (element: HTMLElement) => void;
}) {
  const targetRef = useRef<HTMLElement>(element);
  targetRef.current = element;
  const { card, handlers } = useSessionHoverCard({
    sessionId: link.sessionId,
    fallback: { projectId: link.projectId, title: link.title ?? "" },
    targetRef,
  });
  const latest = useRef({ handlers, open: false });
  latest.current = { handlers, open: card !== null };
  const enteredAt = useRef(clientX);
  enteredAt.current = clientX;
  useEffect(() => {
    latest.current.handlers.onPointerEnter({
      pointerType: "mouse",
      clientX: enteredAt.current,
      relatedTarget: null,
    });
    const move = (event: PointerEvent) =>
      latest.current.handlers.onPointerMove(event);
    const out = (event: PointerEvent) => {
      latest.current.handlers.onPointerLeave(event);
      // An open card stays while the pointer is on it, and closes itself.
      if (!latest.current.open) onLeave(element);
    };
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerleave", out);
    return () => {
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerleave", out);
    };
  }, [element, onLeave]);
  return card;
}
