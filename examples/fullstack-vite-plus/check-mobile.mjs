import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { startNodeServer } from "@doeixd/uivm/node";
import { createPulseRuntime } from "./src/server/runtime.ts";

const browser = await chromium.launch({ channel: process.env.CHANNEL || undefined });
try {
  const runtime = createPulseRuntime({ dbPath: ":memory:" });
  const server = await startNodeServer({
    host: "127.0.0.1", port: 0, staticDir: resolve("dist"),
    handler: runtime.handler, ssr: runtime.ssr,
    onClose: () => runtime.close(),
  });
  try {
    for (const [width, height] of [[320, 568], [390, 844], [568, 320], [768, 1024]]) {
      const page = await browser.newPage({ viewport: { width, height }, isMobile: true, hasTouch: true });
      page.setDefaultTimeout(6000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      const menu = page.locator("[data-mobile-menu-toggle]");
      const projects = page.locator(".mobile-tabbar button");
      const close = page.getByRole("button", { name: "Close navigation menu" });
      const drawer = page.locator(".sidebar");
      const checkWidth = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      const open = async trigger => {
        await trigger.tap();
        await page.locator("body.drawer-open .sidebar.open").waitFor();
        await page.locator("main[inert]").waitFor({ state: "attached" });
        await page.locator(".sidebar-close-btn:focus").waitFor();
        assert.equal(await trigger.getAttribute("aria-expanded"), "true");
      };
      const closed = async () => {
        await drawer.waitFor({ state: "hidden" });
        assert.equal(await page.locator("body.drawer-open, main[inert]").count(), 0);
      };
      await page.goto(new URL("/projects/p-compiler/issues", server.url).href, { waitUntil: "domcontentloaded" });
      await page.locator("[data-open-issue]").first().waitFor();
      await checkWidth();
      assert.equal(await page.locator(".mobile-status-pill").count(), 0);
      await page.locator('.mobile-topbar [aria-label="Open command palette"]').tap();
      await page.locator(".palette-input").waitFor();
      await page.keyboard.press("Escape");
      await page.locator(".palette-input").waitFor({ state: "hidden" });
      await open(menu);
      await page.keyboard.press("Escape");
      await closed();
      assert(await menu.evaluate(el => document.activeElement === el));
      await open(projects);
      await page.touchscreen.tap(width - 8, height / 2);
      await closed();
      await open(menu);
      await drawer.locator("[data-theme-toggle]").tap();
      await close.tap();
      await closed();
      await open(projects);
      await drawer.locator('[data-nav-project="p-core"]').tap();
      await page.waitForURL("**/projects/p-core/issues");
      await closed();
      await page.locator("[data-open-issue]").first().tap();
      await page.locator("[data-add-comment]").waitFor();
      await checkWidth();
      await page.locator('.mobile-tabbar a[href$="/settings"]').tap();
      await page.waitForURL("**/projects/p-core/settings");
      await checkWidth();
      await open(menu);
      await page.goBack();
      await closed();
      await open(menu);
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.locator(".sidebar:not(.open)").waitFor();
      assert.equal(await page.locator("body.drawer-open, main[inert]").count(), 0);
      await page.setViewportSize({ width, height });
      await closed();
      assert.deepEqual(errors, []);
      console.log("Mobile navigation passed", width, height);
      await page.close();
    }
  } finally {
    // Disconnect SSE even if an assertion interrupted the current page.
    await Promise.all(browser.contexts().map(context => context.close()));
    await server.close();
  }
} finally { await browser.close(); }
