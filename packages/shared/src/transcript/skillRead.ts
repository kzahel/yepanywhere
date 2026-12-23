/**
 * The skill a shell command reads. Only a literal leading `cat` operand counts,
 * never a path mentioned in code or a search query. A trailing command keeps
 * the read from being all that the command does.
 */
export function readSkillCommand(
  command: string,
): { name: string; onlyRead: boolean } | undefined {
  const match =
    /^cat\s+(?:'([^']+)'|"([^"$`]+)"|([^\s;|&<>"'$`]+))(?=\s|;|$)([\s\S]*)$/.exec(
      command,
    );
  if (!match) return undefined;
  const path = match[1] ?? match[2] ?? match[3] ?? "";
  const segments = path.split(/[\\/]/);
  const name = segments.at(-2);
  if (!name || segments.at(-1) !== "SKILL.md") return undefined;
  return { name, onlyRead: ["", ";"].includes((match[4] ?? "").trim()) };
}
