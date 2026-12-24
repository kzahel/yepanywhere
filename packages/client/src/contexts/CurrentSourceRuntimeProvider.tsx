import { type ReactNode, useMemo } from "react";
import { DraftSyncBridge } from "../components/DraftSyncBridge";
import { useClientSummarySourceKey } from "../lib/clientSummaryStore";
import { getSourceRuntimeRegistry } from "../lib/sourceRuntime";
import { SourceRuntimeProvider } from "../lib/sourceRuntimeReact";

interface CurrentSourceRuntimeProviderProps {
  children: ReactNode;
}

export function CurrentSourceRuntimeProvider({
  children,
}: CurrentSourceRuntimeProviderProps) {
  const sourceKey = useClientSummarySourceKey();
  const registry = getSourceRuntimeRegistry();
  const runtime = useMemo(
    () => registry.getOrCreateSourceRuntime(sourceKey),
    [registry, sourceKey],
  );
  return (
    <SourceRuntimeProvider runtime={runtime}>
      <DraftSyncBridge />
      {children}
    </SourceRuntimeProvider>
  );
}
