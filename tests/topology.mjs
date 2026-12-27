// Run against a temporary Airtrace instance with Playwright and Chromium.
import { chromium } from "playwright";
import assert from "node:assert/strict";
const url = process.argv[2] || "http://127.0.0.1:18787/";
const browser = await chromium.launch();
try {
  const p = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.setDefaultTimeout(10000);
  const graph = p.locator("#topGraph"),
    panel = p.locator("#topInfo");
  const links = graph.locator(".topEdge");
  const node = (name) => graph.getByRole("button", { name, exact: true });
  const filter = (k) => p.locator(`#topFilters [data-filter="${k}"]`);
  await p.goto(url + "?demo#topology");
  await node("Desk lamp").waitFor();
  assert.equal(await links.count(), 7);
  assert.equal(await graph.locator("[data-node]").count(), 11);
  assert.equal(await graph.locator(".topVertex").count(), 11);
  assert.equal(await graph.locator(".root").count(), 4);
  assert.equal(await graph.locator(".root[aria-label='Home hub']").count(), 1);
  assert.equal(await p.evaluate(() => window.scrollY), 0);
  assert.equal(await p.isVisible("#history"), false);
  await node("Desk lamp").press("Enter");
  assert.match(await panel.innerText(), /Home hub/);
  assert.match(await panel.innerText(), /Kitchen sensor/);
  assert.match(await panel.innerText(), /Unicast frame/);
  await p.click("#topClose");
  await filter("wifi").click();
  assert.equal(await links.count(), 4);
  await node("Work laptop").click();
  assert.match(await panel.innerText(), /Studio AP/);
  await p.click("#topPause");
  const before = await panel.innerHTML();
  assert.equal(await p.evaluate(() => stream), null);
  await p.waitForTimeout(1150);
  assert.equal(await panel.innerHTML(), before);
  await p.click("#topPause");
  await p.waitForFunction(() => topStatus.textContent === "Live");
  await filter("ble").click();
  assert.equal(await links.count(), 0);
  await node("Headphones").click();
  assert.match(await panel.innerText(), /Pairings/);
  await p.fill("#topQuery", "tracker");
  assert.equal(await graph.locator("[data-node]").count(), 1);
  await p.fill("#topQuery", "nothing-here");
  assert(await p.isVisible("#topEmpty"));
  await p.fill("#topQuery", "");
  await filter("audio").click();
  await node("Transmitter").waitFor();
  assert.equal(await links.count(), 1);
  await filter("").click();
  await p.click('[data-zoom="out"]');
  assert.match(await p.getAttribute("#topScene", "transform"), /scale\(0\.5\)/);
  await p.click('[data-zoom="fit"]');
  await p.click('[data-zoom="in"]');
  assert.match(await p.getAttribute("#topScene", "transform"), /scale\(1\.5\)/);
  await p.click('[data-zoom="fit"]');
  assert.match(await p.getAttribute("#topScene", "transform"), /scale\(1\)/);

  // Topology can run while a separate monitor snapshot remains frozen.
  await p.click('[data-page="monitor"]');
  await p.waitForSelector("#liveRows .heard");
  await p.click("#pause");
  const stamp = await p.evaluate(() => progress.now);
  await p.click('[data-page="topology"]');
  await node("Home hub").waitFor();
  await p.click('[data-page="monitor"]');
  assert.equal(await p.evaluate(() => progress.now), stamp);
  assert.equal(await p.evaluate(() => stream), null);
  await p.click('[data-page="topology"]');
  await p.evaluate(() => sessionStorage.setItem("airtrace.demo.streamer", "on"));
  await p.reload();
  await node("Desk lamp").waitFor();
  await node("Desk lamp").click();
  assert.doesNotMatch(
    await p.innerHTML("#topology"),
    /02:00:|DE:00:|A132|CAFE|Garden Wi-Fi|Workshop|Kitchen speaker|8273/,
  );
  await filter("wifi").click();
  assert.equal(await links.count(), 0);
  await filter("").click();
  for (const width of [1000, 700, 390, 320]) {
    await p.setViewportSize({ width, height: 844 });
    assert(await p.evaluate(() => document.body.scrollWidth <= innerWidth));
  }

  // Exercise the live EventSource path with controlled observations.
  await p.addInitScript(() => {
    window.EventSource = class {
      constructor(url) {
        this.url = url;
        window.events = this;
      }
      close() {}
    };
  });
  await p.goto(url + "#topology");
  const send = async (n, peer = true) =>
    p.evaluate(
      ({ n, peer }) => {
        const now = (window.lastTick || Date.now()) + 2000;
        window.lastTick = now;
        const senders = Array.from({ length: n }, (_, i) => ({
          id: "ABCD/" + i.toString(16).padStart(4, "0").toUpperCase(),
          channel: 15,
          mhz: 2425,
          count: 1,
          last: now,
          history: [[0, 1]],
        }));
        if (n) {
          senders[0].peers = [
            ["0001", now],
            ["FFFF", now],
          ];
          if (!peer) senders[1].channel = 16;
          // No observed short address on this PAN corresponds to FFFF.
          senders.push({ ...senders[0], id: "CAFE/0001", peers: [] });
        }
        window.events.onmessage({ data: JSON.stringify({ now, senders }) });
      },
      { n, peer },
    );
  await p.setViewportSize({ width: 1440, height: 900 });
  await send(3, false);
  assert.equal(await links.count(), 0);
  await send(3);
  assert.equal(await links.count(), 1);
  // Exercise the default combined view at a realistic site size.
  await p.evaluate(() => {
    const now = window.lastTick + 2000;
    window.lastTick = now;
    const senders = Array.from({ length: 72 }, (_, i) => ({
      id:
        i < 45
          ? "02:00:00:00:01:" + i.toString(16).padStart(2, "0")
          : "BCDE/" + (i - 45).toString(16).padStart(4, "0"),
      wifi: i < 34 ? "ap" : i < 45 ? "client" : undefined,
      channel: i < 45 ? 6 : 15,
      mhz: i < 45 ? 2437 : 2425,
      last: now,
      count: 1,
    }));
    window.events.onmessage({ data: JSON.stringify({ now, senders }) });
  });
  for (const width of [390, 1440]) {
    await p.setViewportSize({ width, height: 900 });
    await p.waitForFunction(
      (width) => topGraph.viewBox.baseVal.width === width,
      width === 390 ? 420 : 1000,
    );
    assert.equal(await graph.locator("[data-node]").count(), 72);
    assert(
      await graph.evaluate((el) => {
        const bounds = el.getBoundingClientRect();
        return [...el.querySelectorAll(".surface")].every((v) => {
          const box = v.getBoundingClientRect();
          return (
            box.left >= bounds.left &&
            box.right <= bounds.right &&
            box.top >= bounds.top &&
            box.bottom <= bounds.bottom
          );
        });
      }),
    );
  }
  await send(75);
  assert.equal(await graph.locator("[data-node]").count(), 76);
  await send(105);
  await graph.getByRole("button", { name: /more/ }).click();
  assert.equal(await graph.locator("[data-node]").count(), 96);
  await p.click("#topNext");
  assert.equal(await p.innerText("#topPage"), "2 / 2");
  await p.evaluate(() => window.events.onerror());
  assert.match(await p.innerText("#topStatus"), /Reconnecting/);
  await send(0);
  assert(await p.isVisible("#topEmpty"));
  assert.equal(await links.count(), 0);
  // A client page continues to show the AP from the preceding page.
  await p.evaluate(() => {
    const now = window.lastTick + 2000;
    const ap = {
      id: "02:00:00:00:00:01",
      wifi: "ap",
      ssid: "Office",
      channel: 6,
      mhz: 2437,
      last: now,
      count: 1,
    };
    saved.UniFi = { devices: [], links: {} };
    const clients = Array.from({ length: 100 }, (_, i) => {
      const id = "02:00:00:00:01:" + i.toString(16).padStart(2, "0").toUpperCase();
      saved.UniFi.links[id] = { bssid: ap.id, at: now };
      return { ...ap, id, ssid: null, wifi: "client" };
    });
    window.events.onmessage({ data: JSON.stringify({ now, senders: [ap, ...clients] }) });
  });
  await filter("wifi").click();
  assert.equal(await links.count(), 95);
  await p.click("#topNext");
  assert.equal(await node("Office").count(), 1);
  assert.equal(await links.count(), 5);
  assert.deepEqual(errors, []);
  console.log(
    "PASS topology evidence, pause isolation, privacy, navigation, layouts, paging and recovery",
  );
} finally {
  await browser.close();
}
