import { UI_KEYS } from "./storageKeys";

const FONT_ROWS = [
  [UI_KEYS.outputUiFont, UI_KEYS.outputUiWebFont],
  [UI_KEYS.titleFont, UI_KEYS.titleWebFont],
  [UI_KEYS.outputProseFont, UI_KEYS.outputProseWebFont],
  [UI_KEYS.outputFixedFont, UI_KEYS.outputFixedWebFont],
] as const;

function isLocalFontSource(source: unknown): boolean {
  if (typeof source !== "string" || !/^\s*\w+:/i.test(source)) return false;
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return true;
  }
  if (url.protocol !== "https:" || url.username || url.password) return true;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (/^\[/.test(host)) {
    return /^\[(::|f[cd]|fe[89ab])/i.test(host);
  }
  if (
    !host.includes(".") ||
    /\.(localhost|local|localdomain|lan|internal|home\.arpa|ts\.net)$/.test(
      host,
    )
  )
    return true;
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || !octets.every(Number.isInteger)) return false;
  const [first, second = 0] = octets;
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 100 && second >= 64 && second <= 127)
  );
}

/** An active WebFont choice and its local URL must stay together. */
export function localWebFontKeys(
  settings: Readonly<Record<string, unknown>>,
  other?: Readonly<Record<string, unknown>>,
): Set<string> {
  const keys = new Set<string>();
  for (const [choice, config] of FONT_ROWS) {
    const stored = settings[config];
    if (typeof stored !== "string") continue;
    try {
      const font = JSON.parse(stored);
      if (
        !isLocalFontSource(font?.source) &&
        !isLocalFontSource(font?.italicUrl)
      )
        continue;
    } catch {
      // A damaged font configuration cannot be restored on another client.
    }
    keys.add(config);
    if (settings[choice] === "webfont" || other?.[choice] === "webfont")
      keys.add(choice);
  }
  return keys;
}
