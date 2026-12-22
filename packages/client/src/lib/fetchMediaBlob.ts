import { getSourceRuntimeRegistry } from "./sourceRuntime";
import { toSourceTransportApiPath } from "./sourceTransportPaths";

export async function fetchMediaBlob(
  apiPath: string,
  transport = getSourceRuntimeRegistry().getCurrentSourceRuntime().transport,
  signal?: AbortSignal,
): Promise<Blob> {
  const transportPath = toSourceTransportApiPath(apiPath);
  if (
    signal &&
    transport.capabilities.streamedResponses &&
    transport.fetchStream
  ) {
    return (await transport.fetchStream(transportPath, { signal })).blob();
  }
  return signal
    ? transport.fetchBlob(transportPath, signal)
    : transport.fetchBlob(transportPath);
}
