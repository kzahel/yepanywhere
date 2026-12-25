import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { SessionRowMetadataWriter } from "./useSessionRowActions";

/** The inline rename field of a session row: its text, focus and save. */
export function useSessionRowRename({
  sessionId,
  displayTitle,
  canRename,
  writeMetadata,
  onSaved,
  onRename,
  onRenamingChange,
}: {
  sessionId: string;
  displayTitle: string;
  canRename: boolean;
  writeMetadata: SessionRowMetadataWriter;
  onSaved: (title: string) => void;
  onRename: (() => void) | undefined;
  onRenamingChange:
    | ((sessionId: string, renaming: boolean) => void)
    | undefined;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const isSavingRef = useRef(false);

  // Take focus in the commit that creates the rename input rather than a
  // timer later: entering edit mode means the user is about to type, and a
  // key struck before focus arrives reaches the session list instead. The
  // select() keeps rename's replace-the-title behaviour.
  const attachRenameInput = useCallback((input: HTMLInputElement | null) => {
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  useLayoutEffect(() => {
    if (!isEditing || !onRenamingChange) return;
    onRenamingChange(sessionId, true);
    return () => onRenamingChange(sessionId, false);
  }, [isEditing, onRenamingChange, sessionId]);

  const cancelEditing = () => {
    if (isSavingRef.current) return;
    setIsEditing(false);
    setRenameValue("");
  };

  const saveRename = async () => {
    const trimmedTitle = renameValue.trim();
    if (!trimmedTitle || isSaving) return;
    if (trimmedTitle === displayTitle) {
      cancelEditing();
      return;
    }
    isSavingRef.current = true;
    setIsSaving(true);
    try {
      await writeMetadata({ title: trimmedTitle });
      onSaved(trimmedTitle);
      setIsEditing(false);
      onRename?.();
    } catch (err) {
      console.error("Failed to rename session:", err);
    } finally {
      setIsSaving(false);
      isSavingRef.current = false;
    }
  };

  const handleBlur = () => {
    if (isSavingRef.current) return;
    if (!renameValue.trim() || renameValue.trim() === displayTitle) {
      cancelEditing();
      return;
    }
    void saveRename();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void saveRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelEditing();
    }
  };

  const startRename = () => {
    setRenameValue(displayTitle);
    setIsEditing(true);
  };

  return {
    isEditing,
    startRename: canRename ? startRename : undefined,
    renameInputProps: {
      ref: attachRenameInput,
      value: renameValue,
      onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
        setRenameValue(e.target.value),
      onBlur: handleBlur,
      onKeyDown: handleKeyDown,
      disabled: isSaving,
    },
  };
}
