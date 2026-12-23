import { useState } from "react";

/** A row's title as just renamed here, until the row's own title moves. */
export function useOptimisticRowTitle(title: string | null) {
  const [localTitle, setLocalTitle] = useState<string | undefined>(undefined);
  // Once the row's own title moves, a kept rename would hide later changes,
  // such as the title being cleared elsewhere.
  const [observedTitle, setObservedTitle] = useState(title);
  if (observedTitle !== title) {
    setObservedTitle(title);
    setLocalTitle(undefined);
  }
  return [localTitle, setLocalTitle] as const;
}
