import { generateUUID } from "./uuid";

const FOREGROUND_KEY = "draft-sync-foreground";
const TAB_ID = generateUUID();

/**
 * The tab holding the window focus claims it in the storage its siblings
 * share, so a background tab can tell that someone may be typing there.
 */
function claimForeground(): void {
  try {
    localStorage.setItem(FOREGROUND_KEY, TAB_ID);
  } catch {
    /* Without storage there are no siblings to protect. */
  }
}
function releaseForeground(): void {
  try {
    if (localStorage.getItem(FOREGROUND_KEY) === TAB_ID)
      localStorage.removeItem(FOREGROUND_KEY);
  } catch {
    /* Without storage there are no siblings to protect. */
  }
}
let foregroundClaimInstalled = false;
export function installForegroundClaim(): void {
  if (foregroundClaimInstalled) return;
  foregroundClaimInstalled = true;
  if (document.hasFocus()) claimForeground();
  window.addEventListener("focus", claimForeground);
  window.addEventListener("blur", releaseForeground);
  window.addEventListener("pagehide", releaseForeground);
}
export function uninstallForegroundClaim(): void {
  if (!foregroundClaimInstalled) return;
  foregroundClaimInstalled = false;
  window.removeEventListener("focus", claimForeground);
  window.removeEventListener("blur", releaseForeground);
  window.removeEventListener("pagehide", releaseForeground);
  releaseForeground();
}
/** True while another tab sharing this origin's storage holds the focus. */
export function siblingForeground(): boolean {
  if (document.hasFocus()) return false;
  try {
    const tab = localStorage.getItem(FOREGROUND_KEY);
    return !!tab && tab !== TAB_ID;
  } catch {
    return false;
  }
}
