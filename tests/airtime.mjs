// Run with Playwright against the offline demo and the local example server.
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
  assert([42, 43].includes(await p.locator(".airBars button").count()));
  await p.focus(".airBars button");
  await p.keyboard.press("ArrowRight");
  assert(await p.isVisible("#airTip"));
  assert.match(await p.innerText("#airTip"), /Desk lamp/);
  await p.evaluate(() => airtime.draw());
  assert(await p.isVisible("#airTip"));
  // Force the same DOM replacement as a refresh with new counts.
  await p.evaluate(() => {
    document.getElementById("airChart").rendered = null;
    airtime.draw();
  });
  assert(await p.isVisible("#airTip"));
  assert.deepEqual(await p.locator('.airBars [tabindex="0"]').evaluateAll((bars) =>
    bars.map((b) => [b.dataset.slot, b === document.activeElement])), [["1", true]]);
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
    await p.mouse.move(1, 1);
    await p.setViewportSize({ width, height: 860 });
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width);
    for (const i of [-2, 12]) {
      const bar = p.locator(".airBars button").nth(i);
      await bar.hover();
      await p.waitForSelector("#airTip");
      const b = await bar.boundingBox(), tip = await p.locator("#airTip").boundingBox();
      assert(tip.x + tip.width <= b.x || tip.x >= b.x + b.width ||
        tip.y >= b.y + b.height || tip.y + tip.height <= b.y, JSON.stringify({width, b, tip}));
    }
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
  // A direct link has no live stream to supply the imported network's channel.
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.addInitScript(() => localStorage.setItem("airtrace.networks.v1", JSON.stringify({
    ZHA: { devices: [
      { name: "Reading light", ieee: "0011223344556677" },
      { name: "Short match", nwk: "1234" },
      { name: "Older device", ieee: "0011223344556699" },
    ] },
  })));
  const now = Date.now();
  const light = { id: "1234/5678", meta: "0011223344556677", channel: 15, band: "zigbee",
    count: 100, us: 300000, ms: 60000, series: [[100, 300000]], last: now, windows: 1 };
  const detailed = [];
  p.on("request", (r) => { if (r.url().includes("/api/talkers?")) detailed.push(r.url()); });
  await p.route("**/api/talkers?*", (r) => r.fulfill({ json: {
    networks: { ZHA: 15 }, senders: [light, { ...light, id: "1234/9999", meta: null }], coverage: { 2425: 60000 },
  } }));
  await p.route("**/api/airtime?*", (r) => r.fulfill({ json: {
    start: now - 3600000, now, size: 1, step: 3600000, limit: 300, networks: { ZHA: 15 },
    coverage: [{ band: "zigbee", channel: 15, ms: [60000] }, { band: "ble", channel: 0, ms: [12000] }],
    senders: [light, ...Array.from({ length: 300 }, (_, i) => ({
      id: "ble-" + i, band: "ble", channel: 0, count: 2, us: 500, ms: 12000, last: now,
      series: [[2, 500]],
    })), ...Array.from({ length: 300 }, (_, i) => ({
      id: "wifi-" + i, band: "wifi", wifi: "client", channel: 1, count: 2, us: null,
      ms: 60000, last: now, series: [[2, 0]],
    }))],
    others: [
      { band: "ble", channel: 0, senders: 300, count: 600, us: 150000, series: [[600, 150000]], min_ms: 12000, max_ms: 12000 },
      { band: "wifi", channel: 0, senders: 1, count: 1, us: null, series: [[1, 0]], min_ms: 12000, max_ms: 12000 },
    ],
  } }));
  await p.goto((process.argv[2] || "http://127.0.0.1:18787/") + "#airtime");
  await p.waitForSelector('.airWinner h2:text("Reading light")');
  assert.equal(await p.innerText(".airRing strong"), "50%");
  assert.equal(await p.innerText("#airCount"), "300 of 601");
  assert(await p.isVisible("#airSampling"));
  await p.click('[data-metric="count"]');
  await p.selectOption("#airBand", "wifi");
  assert.equal(await p.innerText("#airCount"), "300 of 301");
  assert(await p.isVisible("#airSampling"));
  await p.click('[data-metric="us"]');
  await p.selectOption("#airBand", "zigbee");
  assert(await p.isHidden("#airSampling"));
  assert.equal(await p.innerText(".airRing strong"), "100%");
  assert.deepEqual(detailed, []);
  await p.click("[data-page=devices]");
  await p.click('#ranking [data-label="15-1234/5678"]');
  await p.fill("#newName", "Renamed lamp");
  await p.click("#labelForm .primary");
  await p.click("[data-page=airtime]");
  assert.equal(await p.innerText(".airWinner h2"), "Renamed lamp");
  // An omitted sender might carry contradictory PAN evidence. Keep exact
  // IEEE matches, and never borrow these observations for the Devices list.
  await p.route("**/api/airtime?*", (r) => r.fulfill({ json: {
    start: now - 3600000, now, size: 1, step: 3600000, limit: 300, networks: { ZHA: 15 },
    coverage: [{ band: "zigbee", channel: 15, ms: [60000] }],
    senders: [
      { ...light, id: "1234/1234", meta: null },
      { ...light, id: "1234/9999", meta: "0011223344556699" },
      ...Array.from({ length: 298 }, (_, i) => ({ ...light, id: "1234/" + String(i).padStart(4, "0"), meta: null })),
    ],
    others: [{ band: "zigbee", channel: 15, senders: 1, count: 1, us: 608, series: [[1, 608]], min_ms: 60000, max_ms: 60000 }],
  } }));
  await p.click('[data-days="1"]');
  await p.waitForSelector('#airRows summary:has-text("Older device")');
  assert.doesNotMatch(await p.innerText("#airRows"), /Short match/);
  await rows.first().click();
  await p.click("#airRows button[data-sender]");
  await p.fill("#newName", "Saved name");
  await p.click("#labelForm .primary");
  assert.doesNotMatch(await p.textContent("#ranking"), /Older device/);
  await p.click("[data-page=devices]");
  assert.doesNotMatch(await p.innerText("#ranking"), /Older device/);
  // No inventory channel or TOML network label. Use the MQTT bridge channel.
  // A conflicting identity on a second PAN must block short-address inference.
  await p.addInitScript(() => {
    localStorage.removeItem("airtrace.networks.v1");
    const profile = JSON.parse(localStorage.getItem("airtrace.profile.v1"));
    profile.networks = { Zigbee2MQTT: profile.networks.ZHA };
    profile.overrides = {};
    localStorage.setItem("airtrace.profile.v1", JSON.stringify(profile));
  });
  await p.route("**/api/status?*", async (r) => {
    const status = await (await r.fetch()).json();
    await r.fulfill({ json: { ...status, zigbee2mqtt_channel: 15 } });
  });
  await p.route("**/api/airtime?*", (r) => r.fulfill({ json: {
    start: now - 3600000, now, size: 1, step: 3600000, networks: {},
    coverage: [{ band: "zigbee", channel: 15, ms: [60000] }],
    senders: [light, { ...light, id: "1234/1234", meta: null }, { ...light, id: "ABCD/9999", meta: "" }],
  } }));
  await p.goto((process.argv[2] || "http://127.0.0.1:18787/") + "?test=conflict#airtime");
  await p.waitForSelector('.airWinner h2:text("Reading light")');
  assert.doesNotMatch(await p.innerText("#airRows"), /Short match/);
  assert.deepEqual(errors, []);
  console.log("PASS airtime ranking, trends, periods, search, labels, navigation and privacy");
} finally {
  await browser.close();
}
