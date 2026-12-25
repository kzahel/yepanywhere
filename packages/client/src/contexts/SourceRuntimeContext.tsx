import { useClientSummarySourceKey } from "../lib/clientSummaryStore";
import { useSourceRuntimeContextValue } from "../lib/sourceRuntimeReact";
import { getSourceRuntimeRegistry } from "../lib/sourceRuntime";
import type { YaSourceRuntime } from "../lib/sourceRuntimeTypes";

export { SourceRuntimeProvider } from "../lib/sourceRuntimeReact";

export function useCurrentSourceRuntime(): YaSourceRuntime {
  const runtime = useSourceRuntimeContextValue();
  const fallbackSourceKey = useClientSummarySourceKey();
  return (
    runtime ??
    getSourceRuntimeRegistry().getOrCreateSourceRuntime(fallbackSourceKey)
  );
}
