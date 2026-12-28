export function retryWindowsFileContention<T>(operation: () => T): T;
export function retryWindowsFileContentionAsync<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T>;
