import {
  FRAME_SCROLL,
  type FrameScroll,
  readFrameScroll,
  trackFrameScroll,
} from "@yep-anywhere/shared/find/frameScroll";
import { type SyntheticEvent, useLayoutEffect, useRef } from "react";

/** Remember only this viewer's current document, never a session-wide URL map. */
export function useArtifactScroll(
  identity: string | undefined,
  reloadKey: number,
) {
  const previous = useRef<{
    frame: HTMLIFrameElement;
    key: number;
    position?: FrameScroll;
    stop?: () => void;
  } | null>(null);
  useLayoutEffect(() => {
    if (!identity) return;
    return () => {
      previous.current?.stop?.();
      previous.current = null;
    };
  }, [identity]);

  return ({ currentTarget: frame }: SyntheticEvent<HTMLIFrameElement>) => {
    if (!identity) return;
    const old = previous.current;
    old?.stop?.();
    const saved = old && old.key !== reloadKey ? old.position : undefined;
    const current: NonNullable<typeof previous.current> = {
      frame,
      key: reloadKey,
      position: saved,
    };
    previous.current = current;
    if (frame.hasAttribute("srcdoc")) {
      const doc = frame.contentDocument;
      if (doc)
        current.stop = trackFrameScroll(doc, saved, (position) => {
          current.position = position;
        });
      return;
    }
    // A second load of the same element is an in-frame navigation. Its
    // position must not be applied to the original URL on the next reload.
    if (old?.frame === frame || !frame.contentWindow) return;
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      const position = readFrameScroll(event.data);
      if (position) current.position = position;
    };
    current.stop = () => channel.port1.close();
    frame.contentWindow.postMessage(
      { protocol: FRAME_SCROLL, saved },
      new URL(frame.src).origin,
      [channel.port2],
    );
  };
}
