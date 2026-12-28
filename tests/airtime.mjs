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
  assert.equal(await rows.count(), 15);
  assert.match(await p.innerText("#airWifi"), /frames timed/);
  assert.match(await p.innerText("#airWifi"), /Wi-Fi 6 .*multi-stream frames/);
  assert.match(await p.innerText("#airWifi"), /40 MHz frames may be missed/);
  assert.match(await p.innerText("#airRows"), /Wi-Fi AP/);
  assert.match(await p.innerText("#airRows"), /Wi-Fi client/);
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
    bars.map((b) => [[...b.parentElement.children].indexOf(b), b === document.activeElement])), [[1, true]]);
  await p.keyboard.press("Escape");
  assert(await p.isHidden("#airTip"));
  const bars = p.locator(".airBars button");
  await bars.nth(3).click();
  await bars.nth(21).hover();
  const hovered = await p.innerText("#airTip");
  await p.evaluate(() => airtime.draw());
  assert.equal(await p.innerText("#airTip"), hovered);
  await p.mouse.move(1, 1);
  // At 03:00 UTC the seven-day window drops its earliest four-hour bucket.
  assert.deepEqual(await p.evaluate(async () => {
    const real = Date.now, midnight = Math.ceil(real() / 86400000) * 86400000;
    const bars = () => [...document.querySelectorAll(".airBars button")];
    const advance = async (minutes) => {
      Date.now = () => midnight + minutes * 60000;
      await airtime.refresh();
    };
    try {
      await advance(178);
      bars().at(-1).focus();
      const bucket = document.activeElement.dataset.bucket;
      await advance(180);
      const result = [bars().indexOf(document.activeElement), document.activeElement.dataset.bucket === bucket];
      bars()[0].focus();
      await advance(420);
      return [...result, bars().indexOf(document.activeElement), document.getElementById("airTip").hidden];
    } finally {
      Date.now = real;
    }
  }), [41, true, 0, false]);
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
  assert.equal(await p.innerText(".airWinner .airNetwork"), "Garden Wi-Fi");
  await p.fill("#airSearch", "garden wi-fi");
  assert.equal(await rows.count(), 2);
  assert.deepEqual(await rows.locator(".airIdentity b").allTextContents(), ["Studio AP", "Loft AP"]);
  await p.fill("#airSearch", "");
  await rows.first().click();
  await p.click("#airRows button[data-sender]");
  await p.fill("#newName", "Lab <radio>");
  await p.click("#labelForm .primary");
  assert.equal(await p.innerText(".airWinner h2"), "Lab <radio>");
  assert.equal(await p.innerText(".airWinner .airNetwork"), "Garden Wi-Fi");
  assert.equal(await p.locator("#airRows details[open]").count(), 1);
  await p.click('[data-metric="us"]');
  assert.equal(await p.inputValue("#airBand"), "wifi");
  assert.equal(await rows.count(), 7);
  assert.match(await p.innerText(".airWinner"), /Est\./);
  assert.match(await p.innerText("#airTrendTitle"), /Captured airtime/);
  await p.selectOption("#airBand", "");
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
  assert(await p.evaluate(() => {
    const ap = { wifi: "ap", id: "02:00:00:00:00:01", ssid: "Café" };
    const alias = senderAlias(ap);
    return ["Upstairs Cafe", "Upstairs Caf\u200bé", "Upstairs CAFE\u0301", "Ca\u3164fe", "Ca\uffa0fe"].every(
      name => streamerTitle(ap, { name }) === alias,
    ) && streamerTitle({ ...ap, ssid: "Cafe." }, { name: "Cafe." }) === alias
      && streamerTitle({ ...ap, ssid: "Café-Guest" }, { name: "Cafe Guest" }) === alias
      && streamerTitle(ap, { name: "Upstairs" }) === "Upstairs";
  }));
  await p.evaluate(() => {
    // HTML collapses consecutive spaces, so both labels display the SSID.
    labels["ap-02:00:00:00:00:01"] = "Garden  Wi-Fi";
    labels["ap-02:00:00:00:00:03"] = "Upstairs GARDEN Wi-Fi";
    airtime.draw();
  });
  for (const metric of ["us", "count"]) {
    await p.click('[data-metric="' + metric + '"]');
    await p.selectOption("#airBand", "wifi");
    await p.focus(".airBars button");
    assert.doesNotMatch(await p.innerText("#airtime"), /Garden Wi-Fi/i);
    assert.doesNotMatch(await p.innerHTML("#airtime"), /DE:00:|A132|02:00:00:|Kitchen speaker|Garden\s+Wi-Fi/i);
    assert.equal(await rows.locator(".airMasked").count(), 3);
    assert.equal(await p.locator(".airWinner .airMasked").evaluate(
      el => getComputedStyle(el, "::before").filter), "blur(3px)");
    await p.fill("#airSearch", "garden wi-fi");
    assert.equal(await rows.count(), 0);
    await p.fill("#airSearch", "");
    await p.selectOption("#airBand", "");
    assert.doesNotMatch(await p.innerHTML("#airtime"), /DE:00:|A132|02:00:00:|Kitchen speaker|Garden Wi-Fi/i);
    assert.equal(await p.locator("#airRows button").count(), 0);
  }
  // Accents, word-final sigma and compatibility spellings in saved AP labels.
  await p.evaluate(() => {
    labels["ap-02:00:00:00:00:01"] = "Upstairs CAFE\u0301";
    labels["ap-02:00:00:00:00:03"] = "Upstairs ΦΩΣ.AP";
    labels["ap-02:00:00:00:00:05"] = "Upstairs ＳＴＲＡＳＳＥ";
    const original = api;
    api = async (path, options) => {
      const result = await original(path, options);
      if (path === "airtime") {
        result.senders.find(r => r.id === "02:00:00:00:00:01").ssid = "Café";
        result.senders.find(r => r.id === "02:00:00:00:00:03").ssid = "ΦΩΣ";
        result.senders.find(r => r.id === "02:00:00:00:00:05").ssid = "Straße";
      }
      return result;
    };
  });
  await p.click('[data-days="1"]');
  await rows.first().waitFor();
  await p.selectOption("#airBand", "wifi");
  for (const metric of ["us", "count"]) {
    await p.click('[data-metric="' + metric + '"]');
    await p.focus(".airBars button");
    assert.equal(await rows.locator(".airMasked").count(), 3);
    assert.doesNotMatch((await p.innerHTML("#airtime")).normalize("NFKC"), /Upstairs|Café|ΦΩΣ|Straße|Strasse/i);
    for (const query of ["cafe\u0301", "φως", "strasse"]) {
      await p.fill("#airSearch", query);
      assert.equal(await rows.count(), 0);
    }
    await p.fill("#airSearch", "");
  }
  // Lookalikes, visually blank symbols and an expired SSID must all keep
  // the same AP numbers across both rankings.
  const apNumbers = await p.evaluate(() => {
    const ids = ["01", "03", "05"].map(n => "02:00:00:00:00:" + n);
    const numbers = ids.map(id => senderAlias({ wifi: "ap", id }));
    labels["ap-" + ids[0]] = "C\u0430fé"; // Cyrillic a
    labels["ap-" + ids[1]] = "Φ\u2800ΩΣ";
    labels["ap-" + ids[2]] = "Private office";
    const original = api;
    api = async (...args) => {
      const result = await original(...args);
      if (args[0] === "airtime") result.senders.find(r => r.id === ids[2]).ssid = null;
      return result;
    };
    return numbers.sort();
  });
  await p.click('[data-days="7"]');
  await rows.first().waitFor();
  for (const metric of ["us", "count"]) {
    await p.click('[data-metric="' + metric + '"]');
    await p.focus(".airBars button");
    assert.equal(await rows.locator(".airMasked").count(), 2);
    const titles = rows.filter({ hasText: "Wi-Fi AP" }).locator(".airIdentity b");
    assert.deepEqual((await titles.allTextContents()).sort(), apNumbers);
    assert.doesNotMatch(await p.innerHTML("#airtime"), /C\u0430fé|Φ\u2800ΩΣ|Private office/);
    await p.fill("#airSearch", "Private office");
    assert.equal(await rows.count(), 0);
    await p.fill("#airSearch", "");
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
  // The local example starts with both packet listeners disabled.
  await p.goto((process.argv[2] || "http://127.0.0.1:18787/") + "#airtime");
  await p.waitForSelector('#airMessage:has-text("[talkers]")');
  assert.match(await p.innerText("#airMessage"), /\[wifi\]/);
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
  await p.goto((process.argv[2] || "http://127.0.0.1:18787/") + "?test=leaders#airtime");
  await p.waitForSelector('.airWinner h2:text("Reading light")');
  assert.equal(await p.innerText(".airRing strong"), "50%");
  assert.equal(await p.innerText("#airCount"), "300 of 601");
  assert.match(await p.innerText("#airWifi"), /0 of 601 frames timed/);
  assert(await p.isVisible("#airSampling"));
  await p.click('[data-metric="count"]');
  await p.selectOption("#airBand", "wifi");
  assert.equal(await p.innerText("#airCount"), "300 of 301");
  assert(await p.isVisible("#airSampling"));
  await p.click('[data-metric="us"]');
  assert(await p.isHidden("#airReport"));
  assert.match(await p.innerText("#airMessage"), /Choose Frames/);
  await p.selectOption("#airBand", "zigbee");
  assert(await p.isHidden("#airSampling"));
  assert.equal(await p.innerText(".airRing strong"), "100%");
  assert.match(await p.innerText(".airWinner"), /Only sender heard/);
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
  assert.deepEqual(await p.evaluate((light) => ["1234", "FFFF", "ABCD"].map((pan) => {
    const short = { ...light, id: "1234/1234", meta: null };
    const history = { identities: new Map(), networks: {}, senders: [
      light, short, { ...light, id: pan + "/9999", meta: "" },
    ] };
    remember(history.senders, history.identities);
    return lookup(short, observedPans(history), history)?.name ?? null;
  }), light), ["Short match", "Short match", null]);
  // A mixed time range can still have a Wi-Fi leader. Untimed frames
  // never dilute the per-frame estimate or extend its sample denominator.
  const ssid = "Café <b> & patio".padEnd(31, "W");
  await p.route("**/api/airtime?*", (r) => r.fulfill({ json: {
    start: now - 7200000, now, size: 2, step: 3600000, networks: {}, wifi_dropped: 3, wifi_timing_errors: 2,
    coverage: [{ band: "wifi", channel: 1, ms: [3000, 2000], timed_ms: [0, 2000] }],
    senders: [light, { band: "wifi", wifi: "ap", id: "02:00:00:00:00:01", channel: 6, ssid,
      timed_channel: 1, count: 1200, timed: 600, us: 900000, ms: 5000, timed_ms: 2000,
      last: now, series: [[500, 0], [700, 900000]] }],
  } }));
  await p.click('[data-days="1"]');
  await p.waitForSelector('.airWinner:has-text("Wi-Fi AP")');
  assert.equal(await p.innerText(".airWinner h2"), ssid);
  assert.equal(await rows.first().locator(".airIdentity b").innerText(), ssid);
  assert.equal(await p.locator(".airWinner h2 b").count(), 0);
  assert.match(await p.innerText("#airLegend"), /Café <b> & patio/);
  await p.fill("#airSearch", "CAFE\u0301");
  assert.equal(await rows.count(), 1);
  await p.fill("#airSearch", "");
  for (const width of [390, 1440]) {
    await p.setViewportSize({ width, height: 900 });
    await p.locator(".airBars button").last().hover();
    const tipRow = p.locator("#airTip span").filter({ hasText: ssid });
    assert(await tipRow.evaluate(el => {
      const row = el.getBoundingClientRect(), amount = el.querySelector("b").getBoundingClientRect();
      return amount.top < row.top + 4 && amount.right <= row.right && row.height < amount.height * 1.5;
    }), "Keep the value on the same line as a long SSID at " + width);
  }
  assert.equal(await p.innerText(".airRing strong"), "75%");
  assert.match(await p.innerText("#airWifi"), /600 of 1,200 frames timed.*dropped 3/);
  assert.match(await p.innerText("#airWifi"), /Ignored 2 invalid timing records/);
  assert.match(await rows.first().innerText(), /Ch 1/);
  assert.equal(await rows.first().locator(".airSpeed").innerText(), "450.00");
  await rows.first().click();
  assert.match(await p.innerText("#airRows"), /1.5 ms per timed frame/);
  await p.click("#airRows button[data-sender]");
  assert.match(await p.innerText("#senderId"), /Wi-Fi AP · Ch 1 ·/);
  await p.click("#cancelLabel");
  await p.selectOption("#airBand", "wifi");
  assert.match(await p.innerText(".airWinner"), /Only timed sender/);
  const gap = p.locator(".airBars .gap");
  assert.equal(await gap.count(), 1);
  assert.match(await gap.getAttribute("aria-label"), /No timed samples/);
  await gap.hover();
  assert.match(await p.innerText("#airTip"), /No timed samples/);
  await p.click('[data-metric="count"]');
  assert.equal(await p.locator(".airBars .gap").count(), 0);
  assert.equal(await p.innerText(".airWinner b"), "1,200 frames");
  assert.match(await rows.first().innerText(), /Ch 6/);
  await p.click("#airRows button[data-sender]");
  assert.match(await p.innerText("#senderId"), /Wi-Fi AP · Ch 6 ·/);
  await p.click("#cancelLabel");
  // A near-total share must stay distinct from a sole sender's 100%.
  await p.route("**/api/airtime?*", (r) => r.fulfill({ json: {
    start: now - 3600000, now, size: 1, step: 3600000, networks: {},
    coverage: [{ band: "wifi", channel: 1, ms: [60000] }],
    senders: [1999, 1].map((count, i) => ({
      band: "wifi", wifi: "client", id: "02:00:00:00:00:0" + (i + 1), channel: 1,
      count, us: null, ms: 60000, last: now, series: [[count, 0]],
    })),
  } }));
  await p.click('[data-days="7"]');
  await p.waitForSelector('.airWinner b:text("1,999 frames")');
  assert.equal(await p.innerText(".airRing strong"), ">99.9%");
  assert.equal(await rows.first().locator(".airMeter b").innerText(), ">99.9%");
  // The server can indicate a broadcast without sending its name to the tab.
  await p.route("**/api/airtime?*", (r) => r.fulfill({ json: {
    start: now - 3600000, now, size: 1, step: 3600000, networks: {},
    coverage: [{ band: "wifi", channel: 1, ms: [1000], timed_ms: [1000] }],
    senders: [1, 2].map(i => ({
      band: "wifi", wifi: "ap", id: "02:00:00:00:00:0" + i, channel: 1, timed_channel: 1,
      count: 1, timed: 1, us: 2000 / i, ms: 1000, timed_ms: 1000, last: now,
      series: [[1, 2000 / i]], ...(i === 1 ? { ssid_masked: true } : {}),
    })),
  } }));
  await p.evaluate(() => localStorage.setItem("airtrace.streamer", "on"));
  const request = p.waitForRequest(r => r.url().includes("/api/airtime?"));
  await p.reload();
  assert.equal(new URL((await request).url()).searchParams.get("mask_ssids"), "true");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.locator(".airMasked").count(), 1);
  assert.equal(await p.locator(".airWinner .airMasked").count(), 1);
  assert.deepEqual(errors, []);
  console.log("PASS airtime ranking, trends, periods, search, labels, navigation and privacy");
} finally {
  await browser.close();
}
