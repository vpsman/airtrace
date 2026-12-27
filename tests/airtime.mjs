// Run with Node.js and Playwright against the offline dashboard.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const browser = await chromium.launch();
try {
  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  p.on("pageerror", (err) => errors.push(err.message));
  p.setDefaultTimeout(4500);
  await p.goto(pathToFileURL("web/index.html").href + "#airtime");
  const rows = p.locator("#airRows summary");
  await rows.first().waitFor();
  assert.equal(await p.evaluate(() => scrollY), 0);
  assert.equal(await p.innerText("#airPeriod [aria-pressed=true]"), "7d");
  assert.equal(await rows.count(), 8);
  assert.equal(await p.innerText(".airWinner h2"), "Desk lamp");
  assert.equal(await rows.first().locator(".airIdentity b").textContent(), "Desk lamp");
  assert.equal(await rows.first().locator(".airMeter b").textContent(),
    await p.innerText(".airRing strong"));
  assert.deepEqual(await p.locator(".airBars button").count(), 42);
  await p.focus(".airBars button");
  await p.keyboard.press("ArrowRight");
  assert(await p.isVisible("#airTip"));
  assert.match(await p.innerText("#airTip"), /Desk lamp/);
  await p.keyboard.press("Escape");
  assert(await p.isHidden("#airTip"));
  await p.click("[data-days='1']");
  assert.equal(await p.locator(".airBars button").count(), 24);
  await p.selectOption("#airBand", "ble");
  assert.equal(await rows.count(), 4);
  const before = await rows.nth(1).innerText();
  await p.fill("#airSearch", await rows.nth(1).locator(".airIdentity b").textContent());
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.first().innerText(), before);
  await p.selectOption("#airBand", "25");
  assert(await p.isHidden("#airReport"));
  assert.match(await p.innerText("#airMessage"), /No senders/);
  await p.selectOption("#airBand", "");
  await p.click('[data-metric="count"]');
  assert.equal(await rows.count(), 17);
  await p.selectOption("#airBand", "wifi");
  assert.equal(await rows.count(), 7);
  await rows.first().click();
  await p.click("#airRows button[data-sender]");
  await p.fill("#newName", "Lab <radio>");
  await p.click("#labelForm .primary");
  assert.equal(await p.innerText(".airWinner h2"), "Lab <radio>");
  assert.equal(await p.locator("#airRows details[open]").count(), 1);
  await p.click('[data-metric="us"]');
  assert.equal(await p.inputValue("#airBand"), "");
  for (const width of [1440, 1160, 986, 768, 390, 320]) {
    await p.setViewportSize({ width, height: 860 });
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width);
  }
  await p.click("[data-page=monitor]");
  await p.waitForSelector("#liveRows .heard");
  await p.click('[data-go="airtime"]');
  assert(await p.isVisible("#airReport"));
  await p.evaluate(() => sessionStorage.setItem("airtrace.demo.streamer", "on"));
  await p.reload();
  await rows.first().waitFor();
  for (const metric of ["us", "count"]) {
    await p.click('[data-metric="' + metric + '"]');
    assert.doesNotMatch(await p.innerHTML("#airtime"), /DE:00:|A132|02:00:00:|Kitchen speaker/);
    assert.equal(await p.locator("#airRows button").count(), 0);
  }
  assert.deepEqual(errors, []);
  console.log("PASS airtime ranking, trends, periods, search, labels, navigation and privacy");
} finally {
  await browser.close();
}
