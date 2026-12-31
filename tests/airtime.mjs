// Run with Playwright against the offline demo and the local example server.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const browser = await chromium.launch();
try {
  // Touch sends pointerleave before click. A second tap on a focused bar
  // won't fire focusin again, and rotation invalidates the old position.
  const phone = await browser.newPage({ hasTouch:true, viewport:{width:375, height:667} });
  await phone.goto(pathToFileURL("web/index.html").href + "#airtime");
  const interval = phone.locator(".airBars button").nth(12);
  const popup = phone.locator("#airTip");
  for (const [width, height] of [[375, 667], [375, 500], [320, 480], [320, 440]]) {
    await phone.setViewportSize({width, height});
    await interval.evaluate(el => el.scrollIntoView({block:"center"}));
    for (let i = 0; i < 3; i++) {
      await interval.tap();
      const b = await interval.boundingBox(), tip = await popup.boundingBox();
      assert(tip && tip.y >= 0 && tip.y + tip.height <= height &&
        (tip.y >= b.y + b.height || tip.y + tip.height <= b.y), JSON.stringify({width, height, i, b, tip}));
    }
    await phone.setViewportSize({width:height, height:width});
    await popup.waitFor({state:"hidden", timeout:3000});
  }
  await phone.setViewportSize({width:390, height:844});
  await interval.evaluate(el => el.scrollIntoView({block:"center"}));
  // Some browsers dispatch click without focusing a tapped button.
  await interval.evaluate(el => {
    el.blur();
    el.addEventListener("mousedown", e => e.preventDefault(), {once:true});
  });
  await interval.tap();
  assert(await interval.evaluate(el => el !== document.activeElement));
  assert(await popup.isVisible());
  await phone.locator("#airTrendTitle").tap();
  assert(await popup.isHidden(), "Tapping outside must dismiss the tooltip without focusout");
  await interval.tap();
  assert(await popup.isVisible());
  await interval.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().bottom - 8));
  await popup.waitFor({state:"hidden", timeout:3000});
  await phone.evaluate(() => airtime.draw());
  assert(await popup.isHidden(), "Eight pixels of a focused bar must not reopen the tooltip");
  await interval.evaluate(el => el.scrollIntoView({block:"center"}));
  await interval.tap();
  assert(await popup.isVisible());
  await phone.locator("#airRows summary").nth(5).evaluate(el => el.scrollIntoView({block:"start"}));
  assert(await interval.evaluate(el => el === document.activeElement && el.getBoundingClientRect().bottom < 0));
  await popup.waitFor({state:"hidden", timeout:3000});
  await phone.evaluate(() => airtime.draw());
  assert(await popup.isHidden(), "Refreshing an off-screen bar must not put its tooltip over the rankings");
  await phone.close();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await context.newPage();
  const errors = [];
  p.on("pageerror", (err) => errors.push(err.message));
  p.setDefaultTimeout(4500);
  await p.goto(pathToFileURL("web/index.html").href + "#airtime");
  const rows = p.locator("#airRows summary");
  await rows.first().waitFor();
  assert.equal(await p.evaluate(() => scrollY), 0);
  const selectedPeriod = p.locator("#airPeriod [aria-pressed=true]");
  assert.equal(await selectedPeriod.innerText(), "24h");
  await p.click('[data-days="7"]');
  assert.equal(await rows.count(), 18);
  const palette = await p.locator("#airLegend span").evaluateAll(items =>
    items.map(el => el.style.getPropertyValue("--tone")));
  assert.equal(palette.length, 9);
  assert.equal(new Set(palette).size, 9);
  assert.equal(await p.locator("#airLegend span").last().textContent(), "Others");
  assert.deepEqual(await p.locator(".airRing circle").evaluateAll(arcs =>
    arcs.slice(1).map(arc => arc.getAttribute("stroke"))), palette);
  assert.deepEqual(await p.locator("#airRows details").evaluateAll(items =>
    items.slice(0, 9).map(el => el.style.getPropertyValue("--tone"))), palette);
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
  assert.deepEqual(await p.locator("#airTip span:not(.airTipTotal)").evaluateAll(items =>
    items.map(el => el.style.getPropertyValue("--tone"))), palette);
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
  const radioOptions = [
    "All radios", "Wi-Fi", "Wi-Fi APs", "Wi-Fi clients", "Zigbee / Thread", "Thread · saved PAN",
    "Zigbee / Thread · Ch 15", "Zigbee / Thread · Ch 25", "Matter over Thread", "Matter over Wi-Fi", "Bluetooth LE", "Bluetooth Classic",
  ];
  assert.deepEqual(await p.locator("#airBand option").allTextContents(), radioOptions);
  await p.selectOption("#airBand", "classic");
  assert.equal(await rows.count(), 1);
  assert.match(await rows.first().innerText(), /Bluetooth Classic/i);
  await p.selectOption("#airBand", "ble");
  assert.equal(await rows.count(), 4);
  const before = await rows.nth(1).innerText();
  await p.fill("#airSearch", await rows.nth(1).locator(".airIdentity b").textContent());
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.first().innerText(), before);
  await p.selectOption("#airBand", { label: "Zigbee / Thread · Ch 25" });
  assert.equal(await rows.count(), 2);
  const channel = await rows.allInnerTexts();
  await p.selectOption("#airBand", "thread");
  assert.deepEqual(await rows.allInnerTexts(), channel);
  assert.match(channel[0], /Thread · Ch 25/);
  assert(await p.isHidden("#airWifi"));
  await p.selectOption("#airBand", "zigbee");
  assert.equal(await rows.count(), 6);
  for (const filter of ["matterThread", "matterWifi"]) {
    await p.selectOption("#airBand", filter);
    assert.equal(await rows.count(), 1);
    assert.match(await rows.first().innerText(), / · Matter/);
    assert.match(await p.innerText("#airSubset"), /All sampled traffic/);
    assert.equal(await p.innerText(".airRing strong"), "100%");
    await p.click('[data-metric="count"]');
    assert.equal(await rows.count(), 1);
    assert.equal(await p.inputValue("#airBand"), filter);
    await p.click('[data-metric="us"]');
  }
  await p.selectOption("#airBand", "wifi");
  // The current hour may have no samples yet. Both roles share Wi-Fi coverage.
  const gapBuckets = () => p.locator(".airBars .gap").evaluateAll(items => items.map(b => b.dataset.bucket));
  const wifiGaps = await gapBuckets();
  for (const [label, count, subtitle] of [["Wi-Fi APs", 3, "Wi-Fi AP"], ["Wi-Fi clients", 4, "Wi-Fi client"]]) {
    await p.selectOption("#airBand", { label });
    assert.equal(await rows.count(), count);
    assert.equal(await rows.filter({ hasText: subtitle }).count(), count);
    assert.equal(await p.locator("#airLegend span").count(), count);
    assert.deepEqual(await gapBuckets(), wifiGaps);
    assert(await p.isVisible("#airWifi"), label + " timing note should be visible");
    assert((await p.innerText("#airWifi")).startsWith(label));
  }
  await p.click('[data-metric="count"]');
  assert.equal(await p.inputValue("#airBand"), "client");
  assert.deepEqual(await p.locator("#airBand option").allTextContents(), [...radioOptions, "Wireless audio"]);
  assert.equal(await rows.count(), 4);
  await p.selectOption("#airBand", "");
  assert.equal(await rows.count(), 20);
  await p.selectOption("#airBand", "wifi");
  assert.equal(await rows.count(), 7);
  assert.equal(await p.locator("#airLegend span").count(), 7);
  assert.doesNotMatch(await p.innerText("#airLegend"), /Others/);
  assert.equal(await p.innerText(".airWinner .airNetwork"), "Garden Wi-Fi");
  await p.fill("#airSearch", "garden wi-fi");
  assert.equal(await rows.count(), 2);
  assert.deepEqual(await rows.locator(".airIdentity b").allTextContents(), ["Studio AP", "Loft AP"]);
  // Restoring the first list before reopening the second AP used to
  // clamp the scroll position to the temporarily shorter document.
  await rows.first().click();
  await rows.last().click();
  const firstList = p.locator("#airRows details[open] .airClients ol").first();
  await firstList.waitFor();
  const shift = await firstList.evaluate(el => {
    el.focus({preventScroll:true});
    window.scrollBy(0, el.getBoundingClientRect().top - 400);
    const top = el.getBoundingClientRect().top;
    document.getElementById("airRows").rendered = null;
    airtime.draw();
    return el.getBoundingClientRect().top - top;
  });
  assert(Math.abs(shift) < 1);
  assert(await firstList.evaluate(el => el === document.activeElement));
  // Simulate Loft leading before a refresh. When Studio overtakes it,
  // keep the focused Loft list in view even though Studio is more central.
  await p.fill("#airSearch", "");
  const loft = p.locator("#airRows details[open] .airClients ol").last();
  const keptInView = await loft.evaluate(el => {
    const board = document.getElementById("airRows");
    board.prepend(el.closest("details"));
    el.focus({preventScroll:true});
    window.scrollBy(0, el.getBoundingClientRect().top - 150);
    board.rendered = null;
    airtime.draw();
    const box = el.getBoundingClientRect();
    return el === document.activeElement && box.top >= 0 && box.bottom <= innerHeight;
  });
  assert(keptInView);
  await p.fill("#airSearch", "garden wi-fi");
  await rows.last().click();
  await rows.first().click();
  await p.fill("#airSearch", "");
  await rows.first().click();
  const clients = p.locator("#airRows details[open] .airClients");
  await clients.locator("li").first().waitFor();
  assert.deepEqual(await clients.locator("bdi").allTextContents(), ["Work laptop", "Phone"]);
  assert.match(await clients.innerText(), /Client frames · 2/);
  assert.doesNotMatch(await clients.innerText(), /Tablet|Guest laptop/);
  const clientTrend = clients.locator("li").first().locator(".airPattern");
  assert.equal(await clientTrend.locator("i").count(), 24);
  assert.match(await clientTrend.getAttribute("aria-label"), /Peak interval .* frames/);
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
  // The existing rows survive the redraw until the reopened AP receives its toggle event.
  await clients.locator(".airClientHead b").filter({hasText:"Client airtime"}).waitFor();
  assert.match(await clients.innerText(), /Client airtime · 2/);
  assert.equal(await clients.locator(".airMeter i").first().evaluate(el => el.style.width), "100%");
  await p.selectOption("#airBand", "");
  for (const width of [1440, 1160, 986, 768, 390, 320]) {
    await p.mouse.move(1, 1);
    await p.setViewportSize({ width, height: 860 });
    assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width);
    assert(await clientTrend.isVisible(), width);
    assert(await clients.locator("ol").evaluate(el => el.scrollWidth <= el.clientWidth), width);
    assert(await p.locator("nav").evaluate(nav => nav.scrollWidth <= nav.clientWidth), width);
    for (const i of [-2, 12]) {
      const bar = p.locator(".airBars button").nth(i);
      await bar.hover();
      await p.waitForSelector("#airTip");
      const b = await bar.boundingBox(), tip = await p.locator("#airTip").boundingBox();
      assert(tip.x + tip.width <= b.x || tip.x >= b.x + b.width ||
        tip.y >= b.y + b.height || tip.y + tip.height <= b.y, JSON.stringify({width, b, tip}));
    }
  }
  // A full eight-sender breakdown plus Others must fit even when there
  // isn't enough space above or below the entire chart and legend.
  for (const metric of ["count", "us"]) {
    await p.click(`[data-metric="${metric}"]`);
    for (const [width, height, y] of [[375, 667, 250], [320, 568, 10], [320, 568, 350],
      [844, 390, 10], [568, 320, 80]]) {
      await p.setViewportSize({ width, height });
      await p.locator("#airTrend").evaluate((panel, y) =>
        window.scrollBy(0, panel.getBoundingClientRect().top - y), y);
      const bar = p.locator(".airBars button").nth(11);
      await bar.click();
      await p.waitForSelector("#airTip .airTipTotal");
      const b = await bar.boundingBox(), tip = await p.locator("#airTip").boundingBox();
      const fits = tip.x >= 0 && tip.x + tip.width <= width && tip.y >= 0 && tip.y + tip.height <= height;
      const clear = tip.x + tip.width <= b.x || tip.x >= b.x + b.width ||
        tip.y >= b.y + b.height || tip.y + tip.height <= b.y;
      assert(fits && clear, JSON.stringify({metric, width, b, tip}));
    }
  }
  await p.setViewportSize({ width: 320, height: 860 });
  await p.click("[data-page=monitor]");
  await p.waitForSelector("#liveRows .heard");
  // The first Monitor frame after resizing can be slow on headless Chromium.
  await p.click('[data-go="airtime"]', { timeout: 15000 });
  assert(await p.isVisible("#airReport"));
  await p.evaluate(() => sessionStorage.setItem("airtrace.demo.streamer", "on"));
  await p.setViewportSize({ width: 1366, height: 860 });
  await p.reload();
  await rows.first().waitFor();
  assert(await p.locator("#source").evaluate(source => {
    const label = new Range();
    label.selectNodeContents(source);
    return label.getClientRects().length === 1 && document.documentElement.scrollWidth <= innerWidth;
  }));
  await p.setViewportSize({ width: 320, height: 860 });
  // A short Zigbee ID must not turn a decimal serial into an address.
  // "ce-" in Office is part of the name, not another MAC octet.
  await p.evaluate(() => {
    labels["15-A132/8273"] = "Device123456789012";
    labels["0-DE:00:00:00:00:01"] = "Office-DE-00-00-00-00-01";
    labels["ap-02:00:00:00:00:01"] = "Office-02:00:00:00:00:01";
    labels["client-02:00:00:00:00:02"] = "Laptop020000000002aabbccddeeff";
    airtime.draw();
  });
  const savedNames = await rows.locator(".airIdentity b").allTextContents();
  assert(savedNames.includes("Device123456789012"));
  assert.equal(savedNames.filter(name => name === "Office").length, 2);
  assert(savedNames.includes("Laptop"));
  assert.doesNotMatch(await p.innerHTML("#airtime"), /020000000002|aabbccddeeff|DE-00-00-00|02:00:00:/i);
  assert.equal(await p.evaluate(() =>
    streamName("020000000002020000000009", "Hidden", "02:00:00:00:00:02")), "Hidden");
  const cases = [
    ["Desk A132/8273_sensor", "8273", "Desk sensor"],
    ["Desk PAN A132/8273", "8273", "Desk"],
    ["Desk PAN 0xA132 / NWK 0x8273", "8273", "Desk"],
    ["Desk PAN=A132 NWK=8273", "8273", "Desk"],
    ["Desk (PAN A132, NWK 8273)", "8273", "Desk"],
    ["Lamp PAN A132/8273x", "8273", "Lamp x"],
    ["Desk ABCD/BEEF", "8273", "Desk"],
    ["Desk PAN 1920/1080", "8273", "Desk"],
    ["00:12 4B:00:01:02 plug", "8273", "plug"],
    ["Bridge F0:9F:C2:1A:BB:4C F2:9F:C2:1A:BB:4D", "8273", "Bridge"],
    ["AP F0-9F-C2-1A-BB-4C_F2-9F-C2-1A-BB-4D", "8273", "AP"],
    ["Plug F0:9F:C2:1A:BB:4C 01", "8273", "Plug 01"],
    ["Lamp 00:12:4b:00:01:02:03:04 12", "8273", "Lamp 12"],
    ["Bridge 00:12 4B:00:01:02:03:04", "8273", "Bridge"],
    ["Bridge 00:12 4B:00:01:02:03:04 12", "8273", "Bridge 12"],
    ["Plug F0:9F:C2 1A:BB:4C 01", "8273", "Plug 01"],
    ["Hub 00:12:4B:00 01:02:03:04 77", "8273", "Hub 77"],
    ["Port 12 F0 9F C2 1A BB 4C", "8273", "Port"],
    ["AP F0:9F:C2:1A:BB:4C:55:66", "F0:9F:C2:1A:BB:4C", "AP"],
    ["Plug F0:9F:C2/1A:BB:4C:01:02", "F0:9F:C2:1A:BB:4C", "Plug"],
    ...["02:00:00 00:00:01-12-34", "0200.0000.0001.1234", "0200000000011234"]
      .map(id => ["Plug " + id, "02:00:00:00:00:01", "Plug"]),
    ["F0:9F:C2:1A:BB:4C | F2:9F:C2:1A:BB:4D", "8273", "Hidden"],
    ["💡 F0:9F:C2:1A:BB:4C", "F0:9F:C2:1A:BB:4C", "💡"],
    ["Plug F0 9F C2 1A BB 4C 01 02", "F0:9F:C2:1A:BB:4C", "Plug"],
    ["Lamp, F0:9F:C2:1A:BB:4C", "F0:9F:C2:1A:BB:4C", "Lamp"],
    ["Plug F0:9F:C2:1A:BB:4C:01", "F0:9F:C2:1A:BB:4C", "Plug 01"],
    ["Studio f09f.c21a.bb4c / 2024", "F0:9F:C2:1A:BB:4C", "Studio / 2024"],
    ["F09F.C21A.BB4C / F29F.C21A.BB4D", "F0:9F:C2:1A:BB:4C", "Hidden"],
    ["Lamp 00124B0001020304/8273", "8273", "Lamp"],
    ["Lamp 0012 4B00 0102 0304 / 8273", "8273", "Lamp"],
    ...["-", ":", "_", " ", "."].map(sep =>
      ["Printer " + ["f09f", "c21a", "bb4c"].join(sep), "8273", "Printer"]),
    ["Cafe F09F-C21A-BB4C / F29F.C21A.BB4D", "8273", "Cafe"],
    ["Garage AABB0C-1DEE4F", "8273", "Garage"],
    ["Hall c34157-0197fc / F04AF7D15DD5FEF5", "C3:41:57:01:97:FC", "Hall"],
    ["Hall c34157-0197fc/8273", "8273", "Hall"],
    ...[":", "-", "_", " ", "."].flatMap(sep => [
      ["Hall " + "C341570197FC".match(/../g).join(sep) + "/A1B2", "A1B2", "Hall"],
      ["Hall " + "00124B0001020304".match(/../g).join(sep) + " / NWK 0xa1b2", "A1B2", "Hall"],
    ]),
    ["Hall A1B2", "A1B2", "Hall A1B2"],
    ["Hall C3:41:57:01:97:FC / 2024", "A1B2", "Hall / 2024"],
    ["Hall C3:41:57:01:97:FC/A1B2.3456.789A", "A1B2", "Hall"],
    ["Hall C3:41:57:01:97:FC/A132/A1B2", "A1B2", "Hall"],
    ["Garage 020000-000001", "02:00:00:00:00:01", "Garage"],
    ["Bridge F09F-C21A-BB4C F29F-C21A-BB4D", "F0:9F:C2:1A:BB:4C", "Bridge"],
    ["Desk 94:D1:5D:33:85:4D 7C_CC_1D_96_42_B6", "94:D1:5D:33:85:4D", "Desk"],
    ["Office 1234-5678-9012", "8273", "Office 1234-5678-9012"],
    ["F0:9F:C2:1A:BB:4C / F2:9F:C2:1A:BB:4D", "8273", "Hidden"],
    ["Office 12 DE:00:00:00:00:02", "8273", "Office 12"],
    ...["Coffee / Beef", "Cafe / Beef", "Coffee / Cafe area", "Decade / 2024", "Camera 12.06.24 10.15.30",
      "Screen 1920x1080", "TV 1920/1080", "Season 2024/2025", "Cafe / 2024",
      "2024 / Cafe", "Room 1201/1202"].map(name => [name, "8273", name]),
    ["Laptop_02_00_00_00_00_02", "02:00:00:00:00:02", "Laptop"],
    ["Bed [DE:00:00:00:00:02]", "1234", "Bed"],
    ...["DE0000000002", "ab1234567890", "BCDDC2123458", "ACDE48001122",
      "DE.00.00.00.00.02", "DE 00 00 00 00 02"].map(mac => ["Desk " + mac, "DE:00:00:00:00:01", "Desk"]),
    ...["Japan-2024", "Kitchen Frypan-1234", "Flat 1201 / 1202 sensor",
      "Year 2023 / 2024 archive"].map(name => [name, "8273", name]),
    ["Office-DE-00-00-00-00-02", "DE:00:00:00:00:01", "Office"],
    ["Bed-00-12-4B-00-01-02-03-04", "1234", "Bed"],
    ["Desk DE.00.00.00.00.01", "DE:00:00:00:00:01", "Desk"],
    ["Desk DE 00 00 00 00 01", "DE:00:00:00:00:01", "Desk"],
    ...["Device1234567890", "Coffee123456789", "Cafe12345678"].map(name => [name, "8273", name]),
  ];
  assert.deepEqual(await p.evaluate(examples => examples.map(([name, id]) =>
    streamName(name, "Hidden", id)), cases), cases.map(([, , expected]) => expected));
  for (const name of ["Desk 1234 / 8273", "DeskA132/8273", "Desk0x8273", "Desk0xA132/0x8273"]) {
    // The observed address can itself be the IEEE. In that case use the
    // inventory's short address when stripping identifiers from the name.
    assert.deepEqual(await p.evaluate(name => {
      const ieee = "00124B0001020304";
      return [
        streamerTitle({channel:15, id:"1234/8273"}, {name, device:{ieee}}),
        streamerTitle({channel:15, id:"1234/" + ieee}, {name, device:{ieee, nwk:"8273"}}),
      ];
    }, name), ["Desk", "Desk"], name);
  }
  await p.evaluate(() => {
    for (const key of ["15-A132/8273", "0-DE:00:00:00:00:01", "ap-02:00:00:00:00:01", "client-02:00:00:00:00:02"])
      delete labels[key];
    airtime.draw();
  });
  // Saved names remain visible. The network mask contains only fixed dots,
  // even if a viewer removes the blur or inspects the screenshot closely.
  await p.selectOption("#airBand", "wifi");
  assert.equal(await p.innerText(".airWinner h2"), "Studio AP");
  await p.evaluate(() => {
    labels["ap-02:00:00:00:00:01"] = "Garden studio (02:00:00:00:00:01)";
    airtime.draw();
  });
  for (const metric of ["us", "count"]) {
    await p.click('[data-metric="' + metric + '"]');
    await p.focus(".airBars button");
    assert.equal(await p.innerText(".airWinner h2"), "Garden studio");
    assert.match(await p.innerText("#airLegend"), /Garden studio/);
    assert.match(await p.innerText("#airTip"), /Garden studio/);
    assert.match(await p.innerText("#airRows"), /Loft AP/);
    assert.match(await p.innerText("#airRows"), /Work laptop/);
    assert.equal(await rows.locator(".airMasked").count(), 3);
    const masks = await p.locator("#airtime .airMasked").evaluateAll(els =>
      els.map(el => {
        const style = getComputedStyle(el, "::before");
        return [el.textContent, style.content, style.filter];
      }));
    assert.deepEqual(masks, Array(4).fill(["", '"••••••••••••"', "blur(3px)"]));
    const leaderMask = p.locator(".airWinner .airMasked");
    const rowMask = rows.first().locator(".airMasked");
    await leaderMask.click();
    assert.equal(await leaderMask.textContent(), "Garden Wi-Fi");
    assert.equal(await rowMask.textContent(), "");
    // Keep focus on the same leader, without carrying a reveal across a redraw.
    await leaderMask.focus();
    const leaderToken = await leaderMask.getAttribute("data-reveal");
    await p.evaluate(() => {
      document.getElementById("airLeader").rendered = null;
      airtime.draw();
    });
    assert.equal(await leaderMask.getAttribute("data-reveal"), leaderToken);
    assert(await leaderMask.evaluate(el => el === document.activeElement));
    assert.equal(await leaderMask.textContent(), "");
    await p.keyboard.press("Space");
    assert.equal(await leaderMask.textContent(), "Garden Wi-Fi");
    await rowMask.click();
    assert.equal(await leaderMask.textContent(), "");
    assert.equal(await rowMask.textContent(), "Garden Wi-Fi");
    assert.equal(await p.locator("#airRows details[open]").count(), 0);
    await rowMask.click();
    assert.equal(await rowMask.textContent(), "");
    await rowMask.focus();
    await p.keyboard.press(metric === "us" ? "Space" : "Enter");
    assert.equal(await rowMask.textContent(), "Garden Wi-Fi");
    await p.keyboard.press("Escape");
    assert.equal(await rowMask.textContent(), "");
    await p.fill("#airSearch", "Phone");
    assert.equal(await rows.count(), 1);
    await p.fill("#airSearch", "");
    // While reading the client list only the bottom of the AP header
    // might be on screen. Redrawing the row should not scroll it to the top.
    await rows.first().focus();
    await p.keyboard.press("Enter");
    await clients.locator("li").first().waitFor();
    const headerTop = await rows.first().evaluate(el => {
      window.scrollBy(0, el.getBoundingClientRect().bottom - 10);
      return el.getBoundingClientRect().top;
    });
    assert(headerTop < 0);
    await p.evaluate(() => {
      document.getElementById("airRows").rendered = null;
      airtime.draw();
    });
    assert(await rows.first().evaluate((el, top) => el === document.activeElement &&
      Math.abs(el.getBoundingClientRect().top - top) < 1, headerTop));
    const address = p.locator("#airRows details[open] .airDetail .addressMask");
    const clientMask = clients.locator(".addressMask").first();
    await clientMask.click();
    assert.equal(await clientMask.textContent(), "02:00:00:00:00:02");
    assert.equal(await address.textContent(), "");
    assert.match(await clients.innerText(), /Work laptop/);
    await address.click();
    assert.equal(await address.textContent(), "02:00:00:00:00:01");
    assert.equal(await clientMask.textContent(), "");
    await p.evaluate(() => window.dispatchEvent(new Event("blur")));
    assert.equal(await address.textContent(), "");
    assert.doesNotMatch(await p.innerHTML("#airtime"), /02:00:00:|Garden Wi-Fi/i);
    assert.equal(await p.locator("#airRows [data-sender]").count(), 0);
    await rows.first().locator(".airChevron").click();
    for (const [query, count] of [["garden studio", 1], ["Loft AP", 2], ["garden wi-fi", 0], ["02:00:", 0]]) {
      await p.fill("#airSearch", query);
      assert.equal(await rows.count(), count);
    }
    await p.fill("#airSearch", "");
  }
  await p.selectOption("#airBand", "");
  assert.match(await p.innerText("#airRows"), /Desk lamp/);
  assert.match(await p.innerText("#airRows"), /Headphones/);
  assert.doesNotMatch(await p.innerHTML("#airtime"), /DE:00:|A132|02:00:00:|Kitchen speaker|Garden Wi-Fi/i);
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
  assert.equal(await selectedPeriod.innerText(), "24h");
  // A saved period must still be a button offered by this server.
  await p.evaluate(() => localStorage.setItem("airtrace.airtimeDays", "90"));
  const periodRequest = () => p.waitForRequest(r => r.url().includes("/api/airtime?"))
    .then(r => new URL(r.url()).searchParams.get("days"));
  const fallback = periodRequest();
  await p.reload();
  assert.equal(await fallback, "1");
  assert.equal(await selectedPeriod.innerText(), "24h");
  // A failed write still changes the report. Re-selecting the same
  // period after storage recovers saves it for the next visit.
  await p.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key !== "airtrace.airtimeDays") return set.call(this, key, value);
      Storage.prototype.setItem = set;
      throw new DOMException("Storage full", "QuotaExceededError");
    };
  });
  const weekly = periodRequest();
  await p.click('[data-days="7"]');
  assert.equal(await weekly, "7");
  assert(await p.isVisible("#airPeriodError"));
  await p.click('[data-days="7"]');
  assert(await p.isHidden("#airPeriodError"));
  // The hosted demo shares the live origin, but never its period setting.
  await p.goto(new URL("?demo#airtime", p.url()).href);
  assert.equal(await selectedPeriod.innerText(), "24h");
  await p.click('[data-days="14"]');
  assert.equal(await p.evaluate(() => localStorage.getItem("airtrace.airtimeDays")), "7");
  const detailed = [];
  p.on("request", (r) => { if (r.url().includes("/api/talkers?")) detailed.push(r.url()); });
  await p.route("**/api/talkers?*", (r) => r.fulfill({ json: {
    networks: { ZHA: 15 }, senders: [light, { ...light, id: "1234/9999", meta: null }], coverage: { 2425: 60000 },
  } }));
  const leaders = {
    start: now - 3600000, now, size: 1, step: 3600000, limit: 300, networks: { ZHA: 15 },
    coverage: [{ band: "zigbee", channel: 15, ms: [60000] }, { band: "ble", channel: 0, ms: [12000] },
      { band: "wifi", channel: 1, ms: [60000], timed_ms: [0] }],
    senders: [light, ...Array.from({ length: 300 }, (_, i) => ({
      id: "ble-" + i, band: "ble", channel: 0, count: 2, us: 500, ms: 12000, last: now,
      series: [[2, 500]],
    })), ...["ap", "client"].flatMap(wifi => Array.from({ length: 300 }, (_, i) => ({
      id: wifi + "-" + i, band: "wifi", wifi, channel: 1, count: 2, us: null,
      ms: 60000, last: now, series: [[2, 0]],
    })))],
    others: [
      { band: "ble", channel: 0, senders: 300, count: 600, us: 150000, series: [[600, 150000]], min_ms: 12000, max_ms: 12000 },
      { band: "wifi", wifi: "client", channel: 0, senders: 1, count: 1, us: null, series: [[1, 0]], min_ms: 12000, max_ms: 12000 },
      { band: "wifi", wifi: "ap", channel: 0, senders: 2, count: 2, us: null, series: [[2, 0]], min_ms: 60000, max_ms: 60000 },
    ],
  };
  await p.route("**/api/airtime?*", (r) => r.fulfill({ json: leaders }));
  await p.goto((process.argv[2] || "http://127.0.0.1:18787/") + "?test=leaders#airtime");
  await p.waitForSelector('.airWinner h2:text("Reading light")');
  assert.equal(await selectedPeriod.innerText(), "7d");
  assert.equal(await p.innerText(".airRing strong"), "50%");
  assert.equal(await p.innerText("#airCount"), "300 of 601");
  assert.match(await p.innerText("#airWifi"), /0 of 1,203 frames timed/);
  assert(await p.isVisible("#airSampling"));
  await p.click('[data-metric="count"]');
  await p.selectOption("#airBand", "wifi");
  assert.equal(await p.innerText("#airCount"), "300 of 603");
  assert.equal(await p.innerText("#airTrendTitle"), "Captured frames · 1,203");
  assert(await p.isVisible("#airSampling"));
  await p.selectOption("#airBand", "ap");
  assert.equal(await p.innerText("#airCount"), "300 of 302");
  assert.equal(await p.innerText("#airTrendTitle"), "Captured frames · 602");
  assert(await p.isHidden("#airSampling"));
  await p.selectOption("#airBand", "client");
  assert.equal(await p.innerText("#airCount"), "300 of 301");
  assert.equal(await p.innerText("#airTrendTitle"), "Captured frames · 601");
  await p.click('[data-metric="us"]');
  assert(await p.isHidden("#airReport"));
  assert.match(await p.innerText("#airMessage"), /Choose Frames.*No frames from Wi-Fi clients have timing data/);
  await p.selectOption("#airBand", "wifi");
  assert.match(await p.innerText("#airMessage"), /No Wi-Fi frames have timing data/);
  // Replay the same 603 senders with timed frames, including both omitted groups.
  leaders.coverage.find(c => c.band === "wifi").timed_ms = [60000];
  for (const r of [...leaders.senders, ...leaders.others]) {
    if (r.band !== "wifi") continue;
    r.timed = r.count;
    r.us = r.count * (r.wifi === "ap" ? 500 : 250);
    r.series = [[r.count, r.us]];
    if (r.senders) Object.assign(r, { min_timed_ms: r.min_ms, max_timed_ms: r.max_ms });
    else Object.assign(r, { timed_channel: r.channel, timed_ms: r.ms });
  }
  await p.click('[data-days="14"]');
  await p.waitForSelector("#airReport");
  for (const [filter, count, time] of [["wifi", 603, "451.25 ms"], ["ap", 302, "301 ms"], ["client", 301, "150.25 ms"]]) {
    await p.selectOption("#airBand", filter);
    assert.equal(await p.innerText("#airCount"), "300 of " + count);
    assert.equal(await p.innerText("#airTrendTitle"), "Captured airtime · " + time);
    assert((await bars.first().getAttribute("aria-label")).endsWith(" · " + time + " airtime"));
  }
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
      { ...light, id: "ABCD/1234", meta: null },
      ...Array.from({ length: 297 }, (_, i) => ({ ...light, id: "1234/" + String(i).padStart(4, "0"), meta: null })),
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
  // The Thread view uses the original channel coverage, but cannot
  // attribute anonymous aggregates or other PANs to the saved network.
  await p.evaluate(() => commitNetworks({ ...saved, Thread: { channel: 15, pan: "ABCD" } }));
  await p.click("[data-page=airtime]");
  await p.selectOption("#airBand", "thread");
  assert(await p.isHidden("#airReport"));
  assert.match(await p.innerText("#airMessage"), /Thread matching paused.*[Gg]rouped/);
  await p.selectOption("#airBand", "matterThread");
  assert.match(await p.innerText("#airMessage"), /Thread matching paused/);
  // A distinct saved Zigbee PAN permits individual matches even with grouped rows.
  await p.evaluate(() => commitNetworks({ ...saved, ZHA: { ...saved.ZHA, pan: "1234" } }));
  await p.selectOption("#airBand", "thread");
  assert.equal(await rows.count(), 1);
  assert.equal(await p.innerText("#airTrendTitle"), "Captured airtime · 300 ms");
  assert.match(await p.innerText("#airSubset"), /Partial totals/);
  assert.equal(await p.locator(".airBars .gap").count(), 0);
  await p.click('[data-metric="count"]');
  assert.equal(await p.inputValue("#airBand"), "thread");
  assert.match(await p.innerText("#airTrendTitle"), /100$/);
  await p.selectOption("#airBand", "zigbee");
  assert(await p.isHidden("#airSubset"));
  // No inventory channel or TOML network label. Use the MQTT bridge channel.
  // A conflicting identity on a second PAN must block short-address inference.
  await p.evaluate(() => {
    localStorage.removeItem("airtrace.networks.v1");
    const profile = JSON.parse(localStorage.getItem("airtrace.profile.v1"));
    delete profile.networks.ZHA.pan;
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
  assert.equal(await selectedPeriod.innerText(), "24h");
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
    coverage: [{ band: "wifi", channel: 1, ms: [3000, 2000], timed_ms: [0, 2000] },
      { band: "zigbee", channel: 15, ms: [60000, 0] }],
    senders: [light, { band: "wifi", wifi: "ap", id: "02:00:00:00:00:01", channel: 6, ssid,
      timed_channel: 1, count: 1200, timed: 600, us: 900000, ms: 5000, timed_ms: 2000,
      last: now, series: [[500, 0], [700, 900000]] },
      { band: "wifi", wifi: "client", id: "02:00:00:00:00:02", channel: 1,
        count: 100, timed: 0, us: null, ms: 5000, last: now, series: [[100, 0]] }],
  } }));
  await p.click('[data-days="14"]');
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
  assert.match(await p.innerText("#airWifi"),
    /600 of 1,300 frames timed\. Untimed frames contribute counts only\. Receiver limits dropped 3/);
  assert.doesNotMatch(await p.innerText("#airWifi"), /Across all Wi-Fi/);
  assert.match(await p.innerText("#airWifi"), /Airtrace ignored 2 invalid timing records/);
  await p.selectOption("#airBand", "client");
  assert(await p.isHidden("#airReport"));
  assert.match(await p.innerText("#airMessage"), /Choose Frames/);
  assert(await p.isVisible("#airWifi"));
  const clientNote = await p.innerText("#airWifi");
  assert.match(clientNote, /0 of 100 frames timed\. Untimed frames contribute counts only\./);
  assert.match(clientNote, /Across all Wi-Fi, receiver limits dropped 3 frames and Airtrace ignored 2 invalid timing records/);
  await p.click('[data-metric="count"]');
  assert.equal(await p.innerText(".airRing strong"), "100%");
  assert.match(await bars.last().getAttribute("aria-label"), / · 0 frames/);
  await p.selectOption("#airBand", "ap");
  assert.equal(await p.innerText("#airTrendTitle"), "Captured frames · 1,200");
  assert.match(await p.innerText("#airWifi"), /600 of 1,200 frames timed\. Untimed frames contribute counts only\./);
  await p.click('[data-metric="us"]');
  // Zigbee samples cannot supply missing Wi-Fi timing.
  assert.match(await bars.first().getAttribute("aria-label"), / · No timed samples$/);
  await p.selectOption("#airBand", "");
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
  // A start conflict can mean another tab just started tracking with
  // our key. Only a failed status check makes tracking unavailable.
  await p.route("**/api/wifi/roaming", r => r.fulfill({ status:409 }), { times:1 });
  assert.equal(await p.evaluate(() => manageRoaming("start")), false);
  await p.evaluate(() => airtime.refreshClients());
  assert.match(await clients.innerText(), /Checking Wi-Fi tracking access/);
  await p.route("**/api/wifi/roaming", r => r.fulfill({ status:500 }), { times:1 });
  await p.evaluate(() => syncRoaming());
  assert.match(await clients.innerText(), /Tracking status unavailable/);
  await p.evaluate(() => {
    localStorage.removeItem(roamKey);
    resetRoamingOwner();
  });
  // A near-total share must stay distinct from a sole sender's 100%.
  const clientReport = {
    start: now - 7200000, now, size: 2, step: 3600000, networks: {}, wifi_dropped: 1, wifi_timing_errors: 1,
    coverage: [{ band: "wifi", channel: 1, ms: [60000, 0] }, { band: "ble", channel: 0, ms: [0, 1000] }],
    senders: [1999, 1].map((count, i) => ({
      band: "wifi", wifi: "client", id: "02:00:00:00:00:0" + (i + 1), channel: 1,
      count, us: null, ms: 60000, last: now - 3600000, series: [[count, 0]],
    })),
  };
  await p.route("**/api/airtime?*", (r) => r.fulfill({ json: clientReport }));
  await p.click('[data-days="7"]');
  await p.waitForSelector('.airWinner b:text("1,999 frames")');
  assert.equal(await p.innerText(".airRing strong"), ">99.9%");
  assert.equal(await rows.first().locator(".airMeter b").innerText(), ">99.9%");
  // An interval with only BLE samples must show a gap for Wi-Fi clients.
  await p.selectOption("#airBand", "client");
  assert.match(await bars.last().getAttribute("aria-label"), / · No samples$/);
  await p.selectOption("#airBand", "ap");
  assert(await p.isHidden("#airReport"));
  assert.equal(await p.innerText("#airMessage"), "No frames recorded from Wi-Fi APs in this period.");
  assert(await p.isVisible("#airWifi"));
  assert.match(await p.innerText("#airWifi"),
    /^Across all Wi-Fi, receiver limits dropped 1 frame and Airtrace ignored 1 invalid timing record\./);
  // With no senders, the warning identifies Wi-Fi in All radios.
  clientReport.senders = [];
  clientReport.wifi_timing_errors = 0;
  await p.reload();
  await p.waitForSelector("#airWifi");
  assert.equal(await p.inputValue("#airBand"), "");
  assert.match(await p.innerText("#airWifi"), /^Across all Wi-Fi, receiver limits dropped 1 frame\./);
  await p.selectOption("#airBand", "wifi");
  assert.match(await p.innerText("#airWifi"), /^Receiver limits dropped 1 frame\./);
  // The server can indicate a broadcast without sending its name to the tab.
  let reportNow = now, start = now - 4 * 3600000, ahead = 0, swapLeader = false;
  await p.route("**/api/airtime?*", (r) => r.fulfill({ json: {
    start, now:reportNow, size: 4, step: 3600000, networks: {},
    coverage: [{ band: "wifi", channel: 1, ms: [250,250,250,250], timed_ms: [250,250,250,250] }],
    senders: (swapLeader ? [2, 1] : [1, 2]).map((i, rank) => ({
      band: "wifi", wifi: "ap", id: "02:00:00:00:00:0" + i, channel: 1, timed_channel: 1,
      count: 1 + (reportNow - now) / 60000, timed: 1, us: 2000 / (rank + 1), ms: 1000, timed_ms: 1000, last: reportNow,
      series: [[1, 2000 / (rank + 1)]], ...(rank === 0 ? { ssid_masked: true } : {}),
    })).concat(Array.from({length:ahead}, (_, i) => ({
      band:"wifi", wifi:"client", id:"02:00:00:00:02:" + i.toString(16).padStart(2,"0"),
      channel:1, timed_channel:1, count:2, timed:2, us:4000, ms:1000, timed_ms:1000,
      last:reportNow, series:[[2,4000]],
    }))),
  } }));
  await p.evaluate(() => localStorage.setItem("airtrace.streamer", "on"));
  const request = p.waitForRequest(r => r.url().includes("/api/airtime?"));
  await p.reload();
  assert.equal(new URL((await request).url()).searchParams.get("mask_ssids"), "true");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.locator(".airMasked").count(), 1);
  assert.equal(await p.locator(".airWinner .airMasked").count(), 1);
  assert.match(await p.innerText(".airWinner h2"), /^Sender \d+$/);
  await p.evaluate(() => {
    labels["ap-02:00:00:00:00:01"] = "Studio 192.168.1.12 (020000000001)";
    labels["ap-02:00:00:00:00:02"] = "Coffee 123456789012 (02:00:00:00:00:02)";
    airtime.draw();
  });
  assert.deepEqual(await rows.locator(".airIdentity b").allTextContents(),
    ["Studio 192.168.1.12", "Coffee 123456789012"]);
  assert.doesNotMatch(await p.innerHTML("#airtime"), /020000000001|02:00:00:/);
  await p.evaluate(() => {
    labels["ap-02:00:00:00:00:01"] = "Device123456789012";
    labels["ap-02:00:00:00:00:02"] = "Coffee020000000002";
    airtime.draw();
  });
  assert.deepEqual(await rows.locator(".airIdentity b").allTextContents(),
    ["Device123456789012", "Coffee"]);
  assert.doesNotMatch(await p.innerHTML("#airtime"), /020000000002/);
  await p.evaluate(() => {
    labels["ap-02:00:00:00:00:01"] = "Workshop";
    labels["ap-02:00:00:00:00:02"] = "Office (west)";
    airtime.draw();
  });
  for (const metric of ["us", "count"]) {
    await p.click('[data-metric="' + metric + '"]');
    assert.deepEqual((await rows.locator(".airIdentity b").allTextContents()).sort(), ["Office (west)", "Workshop"]);
    assert.equal(await rows.filter({ hasText: "Office" }).locator(".airMasked").count(), 0);
    assert.equal(await rows.filter({ hasText: "Workshop" }).locator(".airMasked").count(), 1);
    assert.doesNotMatch(await p.innerHTML("#airtime"), /02:00:00:/);
  }
  // Only the selected AP's SSID is requested. A slow old response must not
  // re-open a cancelled reveal, even after clicking the same button again.
  const replies = [];
  await p.route("**/api/airtime?*", r => {
    if (!r.request().headers()["x-airtrace-reveal-ap"]) return r.fallback();
    replies.push(r);
  });
  const mask = rows.filter({ hasText: "Workshop" }).locator(".airMasked");
  await mask.click();
  await p.waitForSelector('.airMasked:has-text("Loading")');
  await p.keyboard.press("Escape");
  await mask.click();
  for (let i = 0; i < 100 && replies.length < 2; i++) await p.waitForTimeout(20);
  assert.equal(replies.length, 2);
  assert(replies.every(r => r.request().headers()["x-airtrace-reveal-ap"] === "02:00:00:00:00:01"));
  await replies[1].fulfill({ json: ssid });
  await p.waitForSelector('.airMasked:has-text("Café")');
  await replies[0].fulfill({ json: "Old name" });
  await p.waitForLoadState("networkidle");
  assert.equal(await mask.textContent(), ssid);
  assert.equal(await mask.locator("b").count(), 0);
  await p.waitForSelector('.airMasked[aria-pressed=true]', { state: "hidden", timeout: 11500 });
  assert.equal(await mask.textContent(), "");
  assert.doesNotMatch(await p.innerHTML("#airtime"), /Old name|Café|02:00:00:/);
  // The owner-only ranking is independent of the public top 300. Simulate
  // two clients with different frame and airtime leaders plus an untimed one.
  await rows.first().locator(".airChevron").click();
  await clients.filter({ hasText: /24.7 tracking|manages Wi-Fi/ }).waitFor();
  assert.match(await clients.innerText(), /24.7 tracking|manages Wi-Fi/);
  const session = "1".repeat(32);
  const posts = [], guests = {};
  let crossHour = false, empty = false, release, promote = false, failure = 0;
  let resumeStatus, removeClient = false, statusFailure = 0;
  const checking = new Promise(resolve => { resumeStatus = resolve; });
  const delayed = new Promise(resolve => { release = resolve; });
  let resolvePending;
  const pending = new Promise(resolve => { resolvePending = resolve; });
  await p.route("**/api/wifi/roaming", async route => {
    const body = route.request().postDataJSON();
    assert.equal(body.session, session);
    assert.equal(route.request().headers()["x-airtrace-roaming"], "2");
    if (body.action === "status" && failure === 409) await checking;
    if (body.action === "status" && statusFailure) return route.fulfill(
      statusFailure === "inactive" ? { json:{ active:false } } : { status:statusFailure });
    if (body.action === "status") return route.fulfill({ json: {
      active:true, discover:true, guests, clients:[], aps:[], last:{}, names:{}, windows:1, sampled:now,
    } });
    posts.push(body);
    if (body.ap.endsWith("02")) { resolvePending(route); return; }
    if (posts.length === 2) await delayed;
    if (failure) return route.fulfill({ status: failure });
    if (empty) return route.fulfill({ json: { discover:true, start, clients:{} } });
    if (crossHour) {
      crossHour = false;
      start += 3600000;
      reportNow += 3600000;
      return route.fulfill({ json: { discover:true, start, clients:{} } });
    }
    return route.fulfill({ json: { discover:true, start, clients:{
      ...Object.fromEntries(Array.from({length:removeClient ? 36 : 37}, (_, i) => [
        "02:00:00:00:01:" + i.toString(16).padStart(2, "0"),
        promote && i === 36
          ? { count:50000, timed:50000, us:50000000, last:now, series:{3:[50000,50000000]} }
          : { count:1, timed:0, us:0, last:now, series:{3:[1,0]} },
      ])),
      "02:00:00:00:00:11": { count:40001, timed:40001, us:10000100, last:now,
        series:{0:[32000,2000000],1:[1,100],3:[8000,8000000]} },
      "02:00:00:00:00:12": { count:20000, timed:18000, us:30000000, last:now,
        series:{0:[2000,0],1:[6000,20000000],3:[12000,10000000]} },
      "02:00:00:00:00:13": { count:5, timed:0, us:0, last:now, series:{3:[5,0]} },
    } } });
  });
  await p.evaluate(session => {
    labels["client-02:00:00:00:00:12"] = "Living room";
    labels["client-02:00:00:00:00:11"] = "Desk";
    localStorage.setItem(roamKey, session);
    roamSession = session;
    return syncRoaming();
  }, session);
  await clients.locator("li").first().waitFor();
  assert.deepEqual(posts[0], {action:"clients", session, ap:"02:00:00:00:00:01", days:7});
  assert.equal(await clients.locator("bdi").first().textContent(), "Desk");
  const heights = rank => clients.locator("li").nth(rank - 1).locator(".airPattern i")
    .evaluateAll(bars => bars.map(b => b.style.height));
  // A single upload next to a blank interval must survive pixel rounding.
  const deskHeights = () => clients.locator("li").filter({hasText:"Desk"}).locator(".airPattern i")
    .evaluateAll(bars => bars.map(b => b.getBoundingClientRect().height));
  assert.deepEqual(await deskHeights(), [28, 1, 0, 7]);
  assert.deepEqual(await heights(3), ["0%", "0%", "0%", "100%"]);
  await p.click('[data-metric="us"]');
  await clients.locator("bdi").first().filter({hasText:"Living room"}).waitFor();
  assert.equal(await clients.locator("bdi").first().textContent(), "Living room");
  assert.equal(await clients.locator(".airMeter b").first().textContent(), "75%");
  assert.deepEqual(await heights(1), ["", "100%", "0%", "50%"]);
  assert.match(await clientTrend.locator(".untimed").getAttribute("title"), /Untimed/);
  assert.match(await clientTrend.locator("i").last().getAttribute("title"), /10 s/);
  assert.deepEqual(await deskHeights(), [7, 1, 0, 28]);
  assert.deepEqual(await heights(3), ["0%", "0%", "0%", ""]);
  const untimedTrend = clients.locator("li").nth(2).locator(".airPattern");
  assert.equal(await untimedTrend.getAttribute("aria-label"), "No timed uploads");
  assert.equal(await untimedTrend.locator(".untimed:last-child").count(), 1);
  assert.match(await clients.innerText(), /Untimed/);
  assert.match(await clients.innerText(), /24 hours of inactivity/);
  assert.doesNotMatch(await p.innerHTML("#airtime"), /02:00:00:/);
  assert.equal(posts.length, 1, "Re-sort the same client report when the metric changes");
  const lastMask = clients.locator(".addressMask").last();
  // Simulate a browser that doesn't automatically focus clicked buttons.
  await lastMask.evaluate(el =>
    el.addEventListener("mousedown", e => e.preventDefault(), { once:true }));
  await lastMask.click();
  const position = () => clients.evaluate(panel => [
    panel.querySelector("ol")?.scrollTop, document.activeElement === panel.querySelector("li:last-child button"),
    panel.querySelectorAll("li").length,
  ]);
  const initial = await position();
  assert(initial[0] > 0 && initial[1] && initial[2] === 40);
  guests["02:00:00:00:02:01"] = { since:now, at:now, ap:"02:00:00:00:00:02" };
  await p.evaluate(() => syncRoaming());
  assert.equal(await lastMask.getAttribute("aria-pressed"), "true");
  assert.deepEqual(await position(), initial);
  assert.equal(posts.length, 1);
  await p.keyboard.press("Escape");
  let elapsed = 0;
  const advance = () => p.evaluate(async minutes => {
    const clock = Date.now;
    Date.now = () => clock() + minutes * 60000;
    try { await airtime.refresh(); } finally { Date.now = clock; }
  }, elapsed += 2);
  const nextClients = () => p.waitForRequest(r => r.url().endsWith("/api/wifi/roaming") &&
    r.postDataJSON().action === "clients");
  reportNow += 60000;
  const background = nextClients();
  await advance();
  await background;
  assert.deepEqual(await position(), initial);
  // A refresh between pointer down and up must not eat the conceal click.
  await lastMask.click();
  const held = await lastMask.elementHandle();
  const box = await lastMask.boundingBox();
  await p.mouse.move(box.x + 8, box.y + 8);
  await p.mouse.down();
  const delivered = p.waitForResponse(r => r.url().endsWith("/api/wifi/roaming") &&
    r.request().postDataJSON().action === "clients");
  release();
  await (await delivered).finished();
  await p.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert(await held.evaluate(button => button.isConnected));
  await p.mouse.up();
  await p.waitForFunction(() => !document.querySelector('.airClients [aria-pressed="true"]'));
  assert.deepEqual(await position(), initial);
  assert.doesNotMatch(await p.innerHTML("#airtime"), /02:00:00:/);
  // When the client fetch rolls over into a new hour, reload the parent
  // and rank against the corrected window.
  const list = clients.locator("ol");
  await list.focus();
  await list.evaluate(el => el.scrollTop = 400);
  const nextStart = start + 3600000;
  crossHour = true;
  reportNow += 60000;
  await advance();
  await p.waitForFunction(t => document.getElementById("airDates").textContent.startsWith(
    dateTime(t).slice(0,-3)), nextStart);
  await clients.locator("li").first().waitFor();
  assert.equal(posts.length, 4);
  assert(await list.evaluate(el => el === document.activeElement && el.scrollTop === 400));
  // A keyboard user can keep following a station that moved from last to first.
  const masksByRank = clients.locator(".addressMask");
  await masksByRank.nth(38).focus();
  await p.keyboard.press("Tab");
  const clientToken = await lastMask.getAttribute("data-reveal");
  assert(await lastMask.evaluate(el => el.matches(":focus-visible")));
  promote = true;
  reportNow += 60000;
  await advance();
  await p.waitForFunction(token => {
    const button = document.querySelector(".airClients li:first-child button");
    return button?.dataset.reveal === token && button === document.activeElement;
  }, clientToken);
  assert(await masksByRank.first().evaluate(el => {
    const box = el.getBoundingClientRect(), list = el.closest("ol").getBoundingClientRect();
    return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
  }));
  // Follow the same client back down after a pointer click, too.
  await list.focus();
  await masksByRank.first().click();
  assert(await masksByRank.first().evaluate(el => el.matches(":focus:not(:focus-visible)")));
  promote = false;
  reportNow += 60000;
  await advance();
  await p.waitForFunction(token => {
    const button = document.querySelector(".airClients li:last-child button");
    return button?.dataset.reveal === token && button === document.activeElement;
  }, clientToken);
  assert(await lastMask.evaluate(el => {
    const box = el.getBoundingClientRect(), list = el.closest("ol").getBoundingClientRect();
    return box.top >= list.top - 1 && box.bottom <= list.bottom + 1;
  }));
  await p.keyboard.press("Escape");
  // If the station disappears, the keyboard stays in its client list.
  removeClient = true;
  reportNow += 60000;
  await advance();
  await p.waitForFunction(() => document.querySelectorAll(".airClients li").length === 39);
  assert(await list.evaluate(el => el.matches(":focus-visible")));
  // A visible control outside the rankings takes precedence over a
  // client list when a refresh moves its AP down the page.
  const chartButton = p.locator(".airBars button").first();
  await chartButton.evaluate(el => {
    el.focus({preventScroll:true});
    window.scrollBy(0, el.getBoundingClientRect().top - 40);
  });
  ahead = 2;
  reportNow += 60000;
  await advance();
  assert(await chartButton.evaluate(el => el === document.activeElement && el.getBoundingClientRect().top >= 0));
  await list.focus();
  // A focused list follows its AP past the first 25 rows, even when the
  // reader hasn't clicked More.
  await list.evaluate(el => el.scrollIntoView({block:"center"}));
  const listTop = () => list.evaluate(el => el.getBoundingClientRect().top);
  const beforeRerank = await listTop();
  ahead = 25;
  reportNow += 60000;
  await advance();
  await p.waitForSelector("#airRows details[open] summary .airRank:text-is('26')");
  assert.equal(await rows.count(), 27);
  assert(await p.isHidden("#airMore"));
  assert.equal(await p.locator(".airWinner .airMasked").count(), 0);
  assert(Math.abs(await listTop() - beforeRerank) < 1);
  assert(await list.evaluate(el => {
    const box = el.getBoundingClientRect();
    return el === document.activeElement && box.top < innerHeight && box.bottom > 0;
  }));
  // A normal refresh must not snap a partially visible list to the top.
  const viewport = p.viewportSize();
  await p.setViewportSize({width:viewport.width, height:400});
  await list.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top + 80));
  const beforeRefresh = await listTop();
  assert(beforeRefresh < 0 && beforeRefresh > -100);
  const refreshed = nextClients();
  reportNow += 60000;
  await advance();
  await refreshed;
  assert(Math.abs(await listTop() - beforeRefresh) < 1);
  await p.setViewportSize(viewport);
  // A tall viewport can fit most of the list entirely below its midpoint.
  await list.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().bottom - innerHeight - 80));
  const clipped = await listTop();
  assert(clipped > viewport.height / 2);
  assert(await list.evaluate(el => Math.abs(el.getBoundingClientRect().bottom - innerHeight - 80) < 1));
  ahead = 26;
  reportNow += 60000;
  await advance();
  assert(Math.abs(await listTop() - clipped) < 1);
  // Even with list focus, seeing a sliver doesn't mean the reader is
  // following the AP. Scrolling back to the list should restore following.
  await list.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top - innerHeight + 8));
  const focusedEdge = await p.evaluate(() => scrollY);
  ahead = 27;
  reportNow += 60000;
  await advance();
  assert(Math.abs(await p.evaluate(() => scrollY) - focusedEdge) < 1);
  await list.evaluate(el => el.scrollIntoView({block:"center"}));
  await masksByRank.first().focus();
  await list.evaluate(el => el.scrollTop = 800);
  for (const control of [masksByRank.first(), p.locator("#airSearch")]) {
    await control.evaluate(el => el.focus({ preventScroll:true }));
    const reading = await listTop();
    ahead++;
    reportNow += 60000;
    await advance();
    assert(Math.abs(await listTop() - reading) < 1);
    assert(await list.evaluate(el => el.scrollTop === 800));
  }
  // Other browsers may leave focus outside an open AP. Keep it expanded
  // across another batch boundary, without pulling focus back into the list.
  await clients.locator(".airClientHead").click();
  assert(await list.evaluate(el => !el.closest("details").matches(":focus-within")));
  // Seeing just the edge of a list shouldn't pull the reader away from
  // the surrounding rankings when that AP moves.
  await list.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top - innerHeight + 8));
  const nearEdge = await p.evaluate(() => scrollY);
  assert(Math.abs(await listTop() - (viewport.height - 8)) < 1);
  ahead = 35;
  reportNow += 60000;
  await advance();
  await p.waitForSelector("#airRows details[open] summary .airRank:text-is('36')");
  assert(Math.abs(await p.evaluate(() => scrollY) - nearEdge) < 1);
  // A fully visible list below the midpoint still counts as being read.
  await list.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().bottom - innerHeight + 60));
  const belowCenter = await listTop();
  assert(belowCenter > viewport.height / 2);
  ahead = 40;
  reportNow += 60000;
  await advance();
  await p.waitForSelector("#airRows details[open] summary .airRank:text-is('41')");
  assert(Math.abs(await listTop() - belowCenter) < 1);
  // A tap can leave focus on the header after it has scrolled out of sight.
  await p.setViewportSize({width:viewport.width, height:440});
  const header = p.locator("#airRows details[open] summary");
  await header.evaluate(el => {
    el.focus({preventScroll:true});
    window.scrollBy(0, el.getBoundingClientRect().bottom + 2);
  });
  const belowHeader = await listTop();
  assert(await header.evaluate(el => el.getBoundingClientRect().bottom < 0));
  ahead = 45;
  reportNow += 60000;
  await advance();
  await p.waitForSelector("#airRows details[open] summary .airRank:text-is('46')");
  assert(Math.abs(await listTop() - belowHeader) < 1);
  assert(await header.evaluate(el => el === document.activeElement && el.getBoundingClientRect().bottom < 0));
  await header.evaluate(el => el.blur());
  await p.setViewportSize(viewport);
  await list.evaluate(el => el.scrollIntoView({block:"center"}));
  const readingTop = await listTop();
  ahead = 50;
  reportNow += 60000;
  await advance();
  await p.waitForSelector("#airRows details[open] summary .airRank:text-is('51')");
  assert(Math.abs(await listTop() - readingTop) < 1);
  assert.equal(await clients.locator("li").count(), 39);
  assert(await list.evaluate(el => !el.closest("details").matches(":focus-within")));
  ahead = 0;
  removeClient = false;
  reportNow += 60000;
  await advance();
  await p.waitForFunction(() => document.querySelectorAll(".airClients li").length === 40);
  // Keep the scroll container focused through a transient error and recovery.
  await list.focus();
  await list.evaluate(el => el.scrollTop = 400);
  failure = 500;
  reportNow += 60000;
  await advance();
  await clients.locator('[role="status"]').waitFor();
  assert.equal(await clients.locator("li").count(), 40);
  assert(await list.evaluate(el => el === document.activeElement && el.scrollTop === 400));
  failure = 0;
  reportNow += 60000;
  await advance();
  await clients.locator('[role="status"]').waitFor({state:"hidden"});
  assert(await list.evaluate(el => el === document.activeElement && el.scrollTop === 400));
  failure = 409;
  reportNow += 60000;
  const accessCheck = p.waitForRequest(r => r.url().endsWith("/api/wifi/roaming") &&
    r.postDataJSON().action === "status");
  await advance();
  await clients.locator("ol").waitFor({state:"hidden"});
  assert.match(await clients.innerText(), /Checking Wi-Fi tracking access/);
  await accessCheck;
  failure = 0;
  statusFailure = 500;
  resumeStatus();
  // The scope is already empty. Resolve the pending message immediately
  // even when the status check returns no report.
  await clients.filter({ hasText:"Tracking status unavailable" }).waitFor();
  for (const [result, message] of [
    [404, /Tracking status unavailable/],
    ["inactive", /start 24.7 tracking/],
    [409, /manages Wi-Fi tracking/],
  ]) {
    statusFailure = result;
    await p.evaluate(() => {
      if (!roamSession) resetRoamingOwner();
      return syncRoaming();
    });
    assert.match(await clients.innerText(), message);
    assert.equal(await clients.locator("li").count(), 0);
  }
  statusFailure = 0;
  empty = true;
  await p.evaluate(session => {
    localStorage.setItem(roamKey, session);
    resetRoamingOwner();
    return syncRoaming();
  }, session);
  await clients.filter({hasText:"No client uploads recorded"}).waitFor();
  assert.match(await clients.innerText(), /Beacons and downloads count toward the AP/);
  empty = false;
  reportNow += 60000;
  await advance();
  await clients.locator("li").first().waitFor();
  const fetchClients = p.waitForRequest(r => r.url().endsWith("/api/wifi/roaming") &&
    r.postDataJSON().ap?.endsWith("02"));
  await rows.nth(1).locator(".airChevron").click();
  await fetchClients;
  await p.waitForSelector(".airClients:has-text('Loading')");
  // Clearing all storage in a second tab dispatches a null storage key.
  const otherTab = await context.newPage();
  await otherTab.goto(new URL("/api/status", p.url()).href);
  await otherTab.evaluate(() => localStorage.clear());
  await p.waitForFunction(() => !roamSession && !remoteRoaming);
  await otherTab.close();
  await (await pending).fulfill({ json: { clients:{"02:00:00:00:00:11":{count:20, timed:20, us:3000}} } });
  await p.waitForLoadState("networkidle");
  assert.equal(await p.locator(".airClients li").count(), 0);
  // A replacement leader must not inherit a pending reveal or its keyboard focus.
  const winner = p.locator(".airWinner .airMasked");
  const oldToken = await winner.getAttribute("data-reveal");
  const lateReveal = Promise.withResolvers();
  await p.route("**/api/airtime?*", r => r.request().headers()["x-airtrace-reveal-ap"]
    ? lateReveal.resolve(r) : r.fallback());
  await winner.focus();
  await p.keyboard.press("Space");
  await p.waitForSelector('.airWinner .airMasked:has-text("Loading")');
  swapLeader = true;
  reportNow += 60000;
  await advance();
  assert.notEqual(await winner.getAttribute("data-reveal"), oldToken);
  await (await lateReveal.promise).fulfill({ json: "Old name" });
  await p.waitForLoadState("networkidle");
  assert(await winner.evaluate(el => el !== document.activeElement && el.textContent === ""));
  assert.doesNotMatch(await p.innerHTML("#airtime"), /Old name/);
  assert.deepEqual(errors, []);
  console.log("PASS airtime ranking, trends, periods, search, labels, navigation and privacy");
} finally {
  await browser.close();
}
