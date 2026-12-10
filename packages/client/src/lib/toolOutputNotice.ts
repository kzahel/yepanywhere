/** Match complete provider envelopes only. Ordinary output stays verbatim. */
export function parseToolOutputNotice(text: string) {
  if (text.startsWith("<persisted-output>")) {
    const match =
      /^<persisted-output>\r?\nOutput too large \(([^)\r\n]+)\)\. Full output saved to: ([^\r\n]+)\r?\n\r?\nPreview \(([^)\r\n]+)\):\r?\n([\s\S]*?)\r?\n<\/persisted-output>\s*$/.exec(
        text,
      );
    if (!match?.[2] || !/^(?:\/|[A-Za-z]:[\\/])/.test(match[2])) return;
    return {
      title: "Output truncated",
      metadata: `${match[1]} · Preview (${match[3]})`,
      output: match[4] ?? "",
      path: match[2],
    };
  }
  if (!text.startsWith("[Message] ")) return;
  const match =
    /^\[Message\] [^\r\n]*?content=Task id "[^"\r\n]+\/(task-\d+)" finished with result:\r?\nDuration: ([^\r\n]+)\r?\nCommand exited with code 0\.\r?\n\r?\nCommand output:\r?\n([\s\S]*?)\r?\n\r?\nLog: (file:\/\/\/[^\r\n]+)$/.exec(
      text,
    );
  if (!match?.[1] || !match[4]) return;
  try {
    const url = new URL(match[4]);
    if (url.hostname || url.search || url.hash) return;
    const path = decodeURIComponent(url.pathname).replace(
      /^\/(?=[A-Za-z]:\/)/,
      "",
    );
    return {
      title: "Command finished",
      metadata: `Task ${match[1].slice(5)} · ${match[2]} · Exit 0`,
      output: match[3] ?? "",
      path,
    };
  } catch {
    return;
  }
}
