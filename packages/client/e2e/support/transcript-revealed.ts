import { expect, type Page } from "@playwright/test";

/** Waits until the transcript has finished mounting its rows in batches. */
export async function transcriptRevealed(page: Page): Promise<void> {
  await expect(page.locator("[data-message-list]")).not.toHaveAttribute(
    "aria-busy",
    "true",
  );
}
