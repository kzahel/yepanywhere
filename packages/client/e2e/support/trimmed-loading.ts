import type { Locator, Page } from "@playwright/test";
import { SERVER_CAPABILITIES } from "../../../shared/src/index.js";
import { routeWithDrain } from "./managed-routes.js";

/** Rows whose body has not arrived, and the messages about loading them. */
export const ABSENT_BODIES =
  "[data-absent-body], [data-absent-bodies-status], [data-absent-bodies-announcement]";

/** Set Settings > Development > Trimmed conversation loading for new pages. */
export async function setTrimmedLoading(page: Page, enabled: boolean) {
  await page.addInitScript((enabled) => {
    localStorage.setItem(
      "yep-anywhere-trimmed-conversation-loading",
      String(enabled),
    );
  }, enabled);
}

/**
 * As a server from before the capability. A client without a release version,
 * as in a CI checkout, is sent capability names instead of bits.
 */
export async function withoutTrimmedLoadingSupport(page: Page) {
  await routeWithDrain(page, "**/api/version*", async (route) => {
    const response = await route.fetch();
    const version = (await response.json()) as {
      capabilities?: string[];
      capabilityBits?: [word: number, bits: number][];
    };
    const { id, name } = SERVER_CAPABILITIES.condensedSessionDetail;
    version.capabilities = version.capabilities?.filter(
      (advertised) => advertised !== name,
    );
    version.capabilityBits = version.capabilityBits?.map(([word, bits]) => [
      word,
      word === Math.floor(id / 32) ? (bits & ~(1 << (id % 32))) >>> 0 : bits,
    ]);
    await route.fulfill({ response, json: version });
  });
}

export const toggleConversationView = (page: Page) =>
  page
    .locator(
      "[data-message-input-toolbar] [data-conversation-view-toolbar-button]",
    )
    .first()
    .click();

export interface TypingSample {
  /** The composer's text two frames after the key. */
  value: string;
  ms: number;
  focused: boolean;
}

/** Type one real key at a time, sampling when each one shows. */
export async function typeAndSample(
  page: Page,
  composer: Locator,
  text: string,
  onKey: (index: number) => Promise<void> | void,
): Promise<TypingSample[]> {
  const samples = await composer.evaluateHandle((element) => {
    const input = element as HTMLTextAreaElement;
    const taken: TypingSample[] = [];
    input.addEventListener("keydown", (event) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          taken.push({
            value: input.value,
            ms: performance.now() - event.timeStamp,
            focused: input === document.activeElement,
          }),
        ),
      ),
    );
    return taken;
  });
  for (const [index, character] of [...text].entries()) {
    await onKey(index);
    await page.keyboard.type(character, { delay: 20 });
    await page.waitForTimeout(40);
  }
  await page.waitForFunction(
    ([taken, count]) => (taken as TypingSample[]).length === count,
    [samples, text.length] as const,
  );
  return samples.jsonValue();
}
