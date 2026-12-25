import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
} from "react";

/**
 * Entering and leaving the full-pane message box: an outside collapse (the
 * approval panel) restores it, and the parent receives a restore control.
 */
export function useFullPaneComposer({
  externalCollapsed,
  setFullPane,
  setUserCollapsed,
  textareaRef,
  onFullPaneControlsReady,
}: {
  externalCollapsed: boolean | undefined;
  setFullPane: Dispatch<SetStateAction<boolean>>;
  setUserCollapsed: (collapsed: boolean) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onFullPaneControlsReady:
    | ((controls: { restore: () => void } | null) => void)
    | undefined;
}) {
  useEffect(() => {
    if (externalCollapsed) setFullPane(false);
  }, [externalCollapsed, setFullPane]);

  const restoreFullPane = useCallback(() => setFullPane(false), [setFullPane]);

  const fullPaneControls = useMemo(
    () => ({ restore: restoreFullPane }),
    [restoreFullPane],
  );

  useEffect(() => {
    onFullPaneControlsReady?.(fullPaneControls);
    return () => onFullPaneControlsReady?.(null);
  }, [fullPaneControls, onFullPaneControlsReady]);

  return useCallback(() => {
    if (externalCollapsed) return;
    setUserCollapsed(false);
    setFullPane((current) => !current);
    textareaRef.current?.focus();
  }, [externalCollapsed, setFullPane, setUserCollapsed, textareaRef]);
}
