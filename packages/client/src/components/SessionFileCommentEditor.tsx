import {
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { SessionFileCommentDraft } from "../lib/sessionFileComments";
import { ReviewCommentEditor } from "../pages/ReviewCommentWindow";
import { ReviewCommentInlineLayout } from "../pages/ReviewCommentSplitLayout";
import { Button } from "./ui/Button";

export function MarkdownInlineCommentHost({
  afterBlock,
  children,
  editor,
  previewRef,
}: {
  afterBlock: number | undefined;
  children: ReactNode;
  editor: ReactNode | null;
  previewRef: RefObject<HTMLDivElement | null>;
}) {
  const [portalTarget, setPortalTarget] = useState<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (afterBlock === undefined) {
      setPortalTarget(null);
      return;
    }
    const preview = previewRef.current;
    if (!preview) {
      setPortalTarget(null);
      return;
    }
    const host = preview.ownerDocument.createElement("div");
    host.dataset.reviewCommentInlineHost = "";
    const mount = () => {
      const blocks = preview.querySelectorAll<HTMLElement>(
        "[data-markdown-rendered] > :not([data-review-comment-inline-host])",
      );
      const block = blocks.item(afterBlock);
      if (block && block.nextElementSibling !== host) block.after(host);
    };
    mount();
    if (!host.isConnected) {
      setPortalTarget(null);
      return;
    }
    const observer = new MutationObserver(mount);
    observer.observe(preview, { childList: true, subtree: true });
    setPortalTarget(host);
    return () => {
      observer.disconnect();
      host.remove();
    };
  }, [afterBlock, previewRef]);

  return (
    <div ref={previewRef}>
      {children}
      {portalTarget
        ? createPortal(
            <ReviewCommentInlineLayout editor={editor} />,
            portalTarget,
            "session-file-comment-editor",
          )
        : null}
    </div>
  );
}

export function SessionFileCommentEditor({
  busy,
  cancelLabel,
  draft,
  error,
  onCancel,
  onChange,
  onPersist,
  onSend,
  placeholder,
  sendLabel,
}: {
  busy: boolean;
  cancelLabel: string;
  draft: SessionFileCommentDraft;
  error: string | null;
  onCancel: (id: string) => void;
  onChange: (id: string, text: string) => void;
  onPersist: () => void;
  onSend: (id: string) => void;
  placeholder: string;
  sendLabel: string;
}) {
  const [text, setText] = useState(draft.text);
  return (
    <ReviewCommentEditor
      anchorLabel={draft.location}
      snippet={draft.quote}
      text={text}
      placeholder={placeholder}
      autoFocus={!draft.preserveSelection}
      error={error}
      onBlur={onPersist}
      onChange={(nextText) => {
        setText(nextText);
        onChange(draft.id, nextText);
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Enter" ||
          event.shiftKey ||
          event.nativeEvent.isComposing
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onSend(draft.id);
      }}
      actions={
        <>
          <Button onClick={() => onCancel(draft.id)} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button
            variant="primary"
            onClick={() => onSend(draft.id)}
            disabled={!text.trim() || busy}
          >
            {sendLabel}
          </Button>
        </>
      }
    />
  );
}
