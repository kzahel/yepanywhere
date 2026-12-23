/** The file a raw patch header line names, or undefined for any other line. */
export function rawPatchHeaderPath(line: string): string | undefined {
  return (
    /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s+(.+?)\s*$/
      .exec(line)?.[1]
      ?.trim() || undefined
  );
}
