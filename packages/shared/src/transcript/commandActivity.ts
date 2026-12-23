import { getPathBasename } from "./pathBasename.js";

const COMMAND_WRAPPERS = new Set(["command", "env", "exec", "sudo", "time"]);
const SETUP_COMMAND = /^(?:cd|export|popd|pushd)\b/;

function splitShellPreviewSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  const finishSegment = () => {
    const segment = current.trim();
    if (segment) segments.push(segment);
    current = "";
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (!char) continue;

    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      current += char;
      escaping = true;
      continue;
    }
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }

    const next = command[index + 1];
    if (char === ";" || char === "|" || (char === "&" && next === "&")) {
      finishSegment();
      if ((char === "|" || char === "&") && next === char) index += 1;
      continue;
    }
    current += char;
  }
  finishSegment();
  return segments;
}

/**
 * The words of the command segment an activity name shows: the first segment
 * that is not shell setup, without its wrappers and variable assignments.
 */
function commandActivityTokens(command: string): string[] {
  const segments = splitShellPreviewSegments(
    command.replace(/\s+/g, " ").trim(),
  );
  const segment =
    segments.find((candidate) => !SETUP_COMMAND.test(candidate)) ??
    segments[0] ??
    "";
  const tokens = segment.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
  let executableIndex = 0;
  while (executableIndex < tokens.length) {
    const token = tokens[executableIndex] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      executableIndex += 1;
      continue;
    }
    if (COMMAND_WRAPPERS.has(token)) {
      executableIndex += 1;
      continue;
    }
    break;
  }
  return tokens.slice(executableIndex);
}

function compactPathToken(token: string): string {
  const quote =
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
      ? token[0]
      : "";
  const unquoted = quote ? token.slice(1, -1) : token;
  if (
    !unquoted.startsWith("/") &&
    !unquoted.startsWith("./") &&
    !unquoted.startsWith("../")
  ) {
    return token;
  }
  const basename = getPathBasename(unquoted);
  return quote ? `${quote}${basename}${quote}` : basename;
}

/** The clipped line that names a command in an activity summary. */
export function compactCommandActivityPreview(command: string): string {
  return commandActivityTokens(command).map(compactPathToken).join(" ");
}
