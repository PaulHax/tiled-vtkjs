import type { Page } from "playwright";
import { expect } from "vitest";

export const waitForStatus = async (page: Page, status: string) => {
  await page
    .locator(`body:is([data-status="${status}"],[data-error])`)
    .waitFor({ state: "attached" });
  expect(await page.locator("body").getAttribute("data-error")).toBeNull();
};

export const sendEvent = (page: Page, event: string) =>
  page.evaluate((name) => {
    window.dispatchEvent(new Event(name));
  }, event);
