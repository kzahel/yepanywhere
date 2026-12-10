import {
  createContext,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useContext,
  useRef,
  useState,
} from "react";
import { useI18n } from "../i18n";
import { ComposerInsertContext } from "./ComposerInsertContext";

interface SelectionReply {
  excerpt: string;
  /** Freeze the live range before the textarea takes focus. */
  prepare: () => (() => boolean) | null;
}

export const PublishMobileSelectionReply = createContext<
  ((reply: SelectionReply | null) => void) | null
>(null);
const MobileSelectionReply = createContext<SelectionReply | null>(null);

export function SessionComposerProvider({
  insert,
  children,
}: {
  insert: (text: string) => unknown;
  children: ReactNode;
}) {
  const [reply, publish] = useState<SelectionReply | null>(null);
  return (
    <ComposerInsertContext value={insert}>
      <PublishMobileSelectionReply value={publish}>
        <MobileSelectionReply value={reply}>{children}</MobileSelectionReply>
      </PublishMobileSelectionReply>
    </ComposerInsertContext>
  );
}

export function useMobileComposerReply(enabled = true) {
  const source = useContext(MobileSelectionReply);
  const reply = enabled ? source : null;
  const { t } = useI18n();
  const pending = useRef<{
    field: HTMLTextAreaElement;
    apply: () => boolean;
  } | null>(null);
  const cancel = () => {
    pending.current = null;
  };
  return {
    placeholder: reply?.excerpt
      ? t("sessionTapComposerToReply", { excerpt: reply.excerpt })
      : undefined,
    handlers: {
      onPointerDownCapture(event: PointerEvent) {
        cancel();
        const field = event.target;
        if (
          event.pointerType !== "touch" ||
          !event.isPrimary ||
          !(field instanceof HTMLTextAreaElement) ||
          !field.hasAttribute("data-composer-input") ||
          field.disabled ||
          field.readOnly
        )
          return;
        const apply = reply?.prepare();
        if (apply) pending.current = { field, apply };
      },
      onContextMenuCapture: cancel,
      onPointerCancelCapture: cancel,
      onClickCapture(event: MouseEvent) {
        const tap = pending.current;
        cancel();
        if (
          tap &&
          reply &&
          event.detail > 0 &&
          event.target === tap.field &&
          !tap.field.disabled &&
          !tap.field.readOnly &&
          tap.apply()
        ) {
          tap.field.focus();
        }
      },
    },
  };
}
