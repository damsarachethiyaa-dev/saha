// Two people in two real browser windows. Start the system first: docker compose up -d --build --wait
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright-core";

const BASE = process.env.BASE ?? "http://localhost:8099";
const PICTURES = process.env.PICTURES;
let browser: Browser;
before(async () => { browser = await chromium.launch({ channel: "chrome" }); });
after(() => browser.close());

const contexts: BrowserContext[] = [];
const errors: string[] = [];
async function window(name: string, color: number, size = { width: 1280, height: 860 }, dark = false): Promise<Page> {
  const context = await browser.newContext({ viewport: size, colorScheme: dark ? "dark" : "light", permissions: ["clipboard-read", "clipboard-write"] });
  contexts.push(context);
  await context.addInitScript((me) => { localStorage.me ??= me; }, JSON.stringify({ name, color }));
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  return page;
}
// Also after a failure, so that no test ever finds windows of another one.
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
  assert.deepEqual(errors.splice(0), []);
});
const textOf = (page: Page) => page.locator(".cm-content").evaluate((e) => [...e.querySelectorAll(".cm-line")].map((l) => {
  const copy = l.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(".caret, .cm-placeholder").forEach((c) => c.remove());
  return copy.textContent;
}).join("\n").replaceAll("\u2060", ""));
async function hasText(page: Page, text: string): Promise<void> {
  const giveUp = Date.now() + 10_000;
  while ((await textOf(page)) !== text) {
    if (Date.now() > giveUp) assert.equal(await textOf(page), text);
    await page.waitForTimeout(50);
  }
}
const status = (page: Page, text: string | RegExp) => page.getByRole("status").filter({ hasText: text }).waitFor({ timeout: 15_000 });
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
async function newDocument(page: Page): Promise<string> {
  await page.goto(BASE);
  await button(page, "New document").click();
  await status(page, "Saved");
  return page.url();
}

test("two people write at the same time, see each other, and chat", async () => {
  const [nimali, kasun] = [await window("Nimali", 14), await window("Kasun", 212)];
  const link = await newDocument(nimali);
  await nimali.locator(".cm-content").click();
  await nimali.keyboard.type("# Trip to Ella\n\nWe leave on **Friday** morning.\n");
  await status(nimali, "Saved");

  await button(nimali, "Share").click();
  await button(nimali, "Copy link").first().click();
  assert.equal(await nimali.evaluate(() => navigator.clipboard.readText()), link);
  await nimali.keyboard.press("Escape");

  await kasun.goto(link);
  await hasText(kasun, "# Trip to Ella\n\nWe leave on **Friday** morning.\n");
  await kasun.locator(".cm-content").click();
  await kasun.keyboard.press("Control+End");
  await Promise.all([
    kasun.keyboard.type("\n## To bring\n\n- Rain jackets\nසිංහල කෝපි", { delay: 15 }),
    nimali.locator(".cm-line").first().click().then(() => nimali.keyboard.press("End")).then(() => nimali.keyboard.type(" and back", { delay: 40 })),
  ]);
  const both = "# Trip to Ella and back\n\nWe leave on **Friday** morning.\n\n## To bring\n\n- Rain jackets\n- සිංහල කෝපි";
  // The editor writes the second "- " by itself.
  await hasText(nimali, both);
  await hasText(kasun, both);
  assert.equal(await nimali.title(), "Trip to Ella and back · Saha");
  await nimali.locator(".caret", { hasText: "Kasun" }).waitFor();
  await kasun.locator(".caret", { hasText: "Nimali" }).waitFor();

  await kasun.getByPlaceholder("Message").fill("Shall we take the 5:55 train?");
  await button(kasun, "Send").click();
  await nimali.getByText("Shall we take the 5:55 train?").waitFor();
  await nimali.getByPlaceholder("Message").fill("Yes, I will book it.");
  await button(nimali, "Send").click();
  await kasun.getByText("Yes, I will book it.").waitFor();

  // Undo takes back only your own words.
  await kasun.locator(".cm-content").focus();
  await kasun.keyboard.press("Control+End");
  await kasun.waitForTimeout(700);
  await kasun.keyboard.type(" oops");
  await hasText(nimali, `${both} oops`);
  await kasun.keyboard.press("Control+z");
  await hasText(nimali, both);
  if (PICTURES) {
    await kasun.locator(".cm-line").nth(5).click({ clickCount: 3 });
    await nimali.waitForTimeout(400);
    await nimali.screenshot({ path: `${PICTURES}/document.png` });
  }
});

test("what is written offline survives closing the browser tab", async () => {
  const [one, two] = [await window("One", 145), await window("Two", 280)];
  const link = await newDocument(one);
  await one.locator(".cm-content").click();
  await one.keyboard.type("start");
  await status(one, "Saved");
  await two.goto(link);
  await hasText(two, "start");

  await one.context().setOffline(true);
  await status(one, /Offline/);
  await one.keyboard.type(" offline words");
  await two.locator(".cm-content").click();
  await two.keyboard.press("Control+Home");
  await two.keyboard.type("meanwhile ");
  await status(two, "Saved");
  await one.waitForTimeout(600);
  await one.close();

  const again = await contexts[0]!.newPage();
  await contexts[0]!.setOffline(false);
  await again.goto(link);
  await status(again, "Saved");
  await hasText(again, "meanwhile start offline words");
  await hasText(two, "meanwhile start offline words");
});

test("the reading link cannot change anything", async () => {
  const [writer, reader] = [await window("Writer", 14), await window("Reader", 95)];
  await newDocument(writer);
  await writer.locator(".cm-content").click();
  await writer.keyboard.type("For everybody to read");
  await button(writer, "Share").click();
  const link = await writer.getByLabel("Can read").inputValue();
  await reader.goto(link);
  await status(reader, "You can read this document");
  await hasText(reader, "For everybody to read");
  assert.equal(await reader.locator(".cm-content").getAttribute("contenteditable"), "false");
  assert.equal(await reader.getByPlaceholder("Message").count(), 0);
});

test("an earlier text can be brought back from the history", async () => {
  const page = await window("Historian", 45);
  await newDocument(page);
  await page.locator(".cm-content").click();
  await page.keyboard.type("The first idea");
  await status(page, "Saved");
  await page.waitForTimeout(5_500);
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Something worse");
  await status(page, "Saved");
  await button(page, "History").click();
  await page.locator(".old").filter({ hasText: "Something worse" }).waitFor();
  await page.getByRole("slider").press("ArrowLeft");
  await page.locator(".old").filter({ hasText: "The first idea" }).waitFor();
  if (PICTURES) await page.screenshot({ path: `${PICTURES}/history.png` });
  await button(page, "Bring this text back").click();
  await hasText(page, "The first idea");
  await page.locator(".cm-content").focus();
  await page.keyboard.press("Control+z");
  await hasText(page, "Something worse");
});

test("it works on a phone, in the dark, and wrong links are explained", async () => {
  const phone = await window("Phone", 330, { width: 390, height: 844 }, true);
  await phone.goto(BASE);
  await phone.waitForTimeout(6_500);
  if (PICTURES) await phone.screenshot({ path: `${PICTURES}/start-phone.png` });
  await newDocument(phone);
  await phone.locator(".cm-content").click();
  await phone.keyboard.type("# On my phone\nIt fits.");
  await button(phone, /^You are/).click();
  await phone.getByLabel("Your name", { exact: true }).fill("Pocket");
  await phone.getByLabel("violet").check();
  await button(phone, "Done").click();
  await button(phone, /^Chat/).click();
  await phone.getByPlaceholder("Message").fill("hello");
  await button(phone, "Send").click();
  await phone.locator(".chat li", { hasText: "Pocket" }).waitFor();
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scrolling");
  if (PICTURES) await phone.screenshot({ path: `${PICTURES}/document-phone.png` });
  await phone.goto(`${BASE}/d/${"a".repeat(22)}`);
  await phone.getByText("This document does not exist.").waitFor();
  await phone.goto(BASE);
  await phone.getByRole("link", { name: "On my phone" }).click();
  await hasText(phone, "# On my phone\nIt fits.");
});
