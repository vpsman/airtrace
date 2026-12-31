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
  const view = (k) => p.locator(`#wifiView [data-view="${k}"]`);
  await p.goto(url + "?demo#topology");
  await node("Desk lamp").waitFor();
  assert.equal(await links.count(), 8);
  assert.equal(await graph.locator("[data-node]").count(), 13);
  assert.equal(await graph.locator(".topVertex").count(), 13);
  assert.equal(await graph.locator(".root").count(), 4);
  assert.equal(await graph.locator(".root[aria-label='Home hub']").count(), 1);
  assert.match(await panel.locator(".topHub").innerText(), /Zigbee2MQTT · Ch 15/);
  assert.match(await node("Home hub").locator("text").first().textContent(), /Zigbee2MQTT|Z2M/);
  assert.equal(await p.evaluate(() => window.scrollY), 0);
  assert.equal(await p.isVisible("#history"), false);
  assert.equal(await graph.locator(".hopRing").count(), 3);
  assert.equal(await graph.locator(".laneDivider").count(), 3);
  await node("Desk lamp").press("Enter");
  assert.equal(await graph.locator(".topEdge.direct").count(), 2);
  assert.equal(await graph.locator(".topVertex.dim").count(), 10);
  await p.click("#topFocus");
  assert.equal(await graph.locator("[data-node]").count(), 3);
  assert.equal(await graph.locator(".centre.chosen").count(), 1);
  await p.keyboard.press("Escape");
  assert.equal(await graph.locator("[data-node]").count(), 13);
  assert.match(await panel.innerText(), /Home hub/);
  assert.match(await panel.innerText(), /Kitchen sensor/);
  assert.match(await panel.innerText(), /Unicast frame/);
  await p.click("#topClose");
  await filter("thread").click();
  assert.equal(await graph.locator(".topVertex").count(), 2);
  assert.equal(await links.count(), 1);
  assert.equal(await graph.locator(".root").count(), 0);
  await p.fill("#topQuery", "Desk lamp");
  assert(await p.isVisible("#topEmpty"));
  await p.fill("#topQuery", "");
  for (const kind of ["matterThread", "matterWifi"]) {
    await filter(kind).click();
    assert.equal(await graph.locator(".topVertex").count(), 1);
    assert.equal(await panel.locator(".topCounts strong").nth(1).textContent(), "1");
    assert.match(await panel.innerText(), /untagged neighbours/);
    await graph.locator(".topVertex").click();
    assert.match(await panel.innerText(), kind === "matterThread" ? /Matter over Thread/ : /Matter over Wi-Fi/);
  }
  // A neighbour can fall outside the search, the Matter filter, or both.
  async function follow(kind, query, from, to, expectedFilter = kind, expectedQuery = "") {
    await filter(kind).click();
    await p.fill("#topQuery", query);
    await node(from).click();
    await p.click("#topFocus");
    await node(to).click();
    await p.click("#topFocus");
    assert.equal(await p.inputValue("#topQuery"), expectedQuery);
    assert.equal(await filter(expectedFilter).getAttribute("aria-pressed"), "true");
    assert.equal(await graph.locator(".chosen").getAttribute("aria-label"), to);
  }
  await follow("matterWifi", "Matter", "Tablet", "Loft AP", "wifi");
  await follow("wifi", "Matter", "Tablet", "Loft AP");
  await follow("", "Matter", "Tablet", "Loft AP");
  await follow("thread", "1401", "B420/1401", "B420/1400");
  await follow("thread", "B420", "B420/1401", "B420/1400", "thread", "B420");
  await p.fill("#topQuery", "");

  await p.evaluate(() => { profile.matter["25-B420/1400"] = true; });
  await filter("matterThread").click();
  await node("B420/1400").waitFor();
  await follow("matterThread", "1401", "B420/1401", "B420/1400");

  // The demo hop goes from 1401 to 1400. Tag only its destination.
  await p.evaluate(() => { delete profile.matter["25-B420/1401"]; });
  await filter("matterThread").click();
  await node("B420/1401").waitFor({ state: "detached" });
  await panel.locator(".topLink").click();
  assert.equal(await filter("matterThread").getAttribute("aria-pressed"), "true");
  assert.equal(await graph.locator(".chosen").getAttribute("aria-label"), "B420/1400");
  await panel.locator(".topLink").click();
  assert.equal(await graph.locator(".chosen").getAttribute("aria-label"), "B420/1401");
  await p.evaluate(() => {
    delete profile.matter["25-B420/1400"];
    profile.matter["25-B420/1401"] = true;
  });
  await filter("wifi").click();
  assert.equal(await links.count(), 4);
  assert.equal(await view("hybrid").getAttribute("aria-pressed"), "true");
  assert.equal(await node("Studio AP").locator(".topSub").textContent(), "Garden Wi-Fi");
  assert.deepEqual((await node("Loft AP").locator(".topSub").allTextContents()).sort(), [
    "Garden Wi-Fi",
    "Guest",
  ]);
  await node("Phone").click();
  assert.match(await panel.innerText(), /Last AP.*Studio AP.*Garden Wi-Fi.*Previous AP.*Loft AP/is);
  await p.click("#topClose");
  await node("Work laptop").click();
  assert.match(await panel.innerText(), /Studio AP/);
  const position = (name) =>
    node(name).evaluate((el) => {
      const { e: x, f: y } = el.transform.baseVal.getItem(0).matrix;
      return { x, y };
    });
  const laptop = await position("Work laptop"),
    phone = await position("Phone"),
    studio = await position("Studio AP");
  assert(laptop.x < studio.x && studio.x < phone.x && phone.x < (await position("Tablet")).x);
  assert(laptop.y === phone.y && laptop.y > studio.y);
  const sender = await node("Work laptop").getAttribute("data-node");
  const dot = graph.locator(`.topFlow[data-origin="${sender}"]`);
  assert.equal(await dot.evaluate((el) => getComputedStyle(el).animationName), "none");
  await p.emulateMedia({ reducedMotion: "no-preference" });
  assert.equal(await dot.evaluate((el) => getComputedStyle(el).animationName), "topTravel");
  await p.click("#topPause");
  assert.equal(await dot.evaluate((el) => getComputedStyle(el).animationPlayState), "paused");
  const before = await panel.innerHTML();
  assert.equal(await p.evaluate(() => stream), null);
  await p.waitForTimeout(1150);
  assert.equal(await panel.innerHTML(), before);
  await view("network").click();
  assert.equal(await graph.locator(".wifiBoundary").count(), 2);
  assert.deepEqual((await graph.locator(".wifiHeading title").allTextContents()).sort(), [
    "Garden Wi-Fi",
    "Guest",
  ]);
  assert.equal(await graph.locator(".root").count(), 3);
  assert.equal(await links.count(), 4);
  assert.equal(await node("Work laptop").evaluate((el) => el.classList.contains("chosen")), true);
  await view("ap").click();
  assert.equal(await graph.locator(".root").count(), 2);
  assert.equal(await links.count(), 4);
  await node("Loft AP").click();
  assert.equal(await panel.locator(".topBroadcast").count(), 2);
  assert.equal(await panel.locator(".topLink").count(), 2);
  assert.match(await panel.innerText(), /Tablet/);
  assert.match(await panel.innerText(), /Guest laptop/);
  assert.equal(await p.evaluate(() => stream), null);
  await view("hybrid").click();
  assert.equal(await node("Loft AP").count(), 2);
  await p.click("#topPause");
  await p.waitForFunction(() => topStatus.textContent === "Live");
  await filter("ble").click();
  assert(await p.isHidden("#wifiView"));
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
  const standardWidth = await graph.evaluate((el) => el.clientWidth);
  await p.click('[data-zoom="out"]');
  assert.equal(await p.innerText("#topZoomLevel"), "Wide");
  assert((await graph.evaluate((el) => el.clientWidth)) > standardWidth);
  assert(await p.isDisabled('[data-zoom="out"]'));
  await node("Work laptop").hover();
  assert.equal(await p.innerText("#topHint"), "Work laptop");
  await node("Work laptop").click();
  assert(await panel.isVisible());
  await p.click("#topClose");
  await p.click('[data-zoom="fit"]');
  await p.click('[data-zoom="in"]');
  assert.match(await p.getAttribute("#topScene", "transform"), /scale\(1\.25\)/);
  await p.click('[data-zoom="fit"]');
  assert.match(await p.getAttribute("#topScene", "transform"), /scale\(1\)/);

  // The wheel follows the pointer even when another node is selected.
  await p.click("#topPause");
  await node("Work laptop").click();
  const lamp = node("Desk lamp").locator(".surface");
  const centre = () =>
    lamp.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return [rect.x + rect.width / 2, rect.y + rect.height / 2];
    });
  const cursor = await centre();
  await p.mouse.move(...cursor);
  const wheel = async (delta, level) => {
    await p.mouse.wheel(0, delta);
    await p.waitForFunction((expected) => topZoomLevel.textContent === expected, level);
  };
  await wheel(-100, "125%");
  assert((await centre()).every((value, i) => Math.abs(value - cursor[i]) < 1));
  await wheel(-100, "150%");
  assert((await centre()).every((value, i) => Math.abs(value - cursor[i]) < 1));
  await wheel(100, "125%");
  await wheel(100, "100%");
  await wheel(100, "Wide");
  await wheel(-100, "100%");
  assert.equal(await p.evaluate(() => window.scrollY), 0);
  assert.equal(await p.evaluate(() => stream), null);
  await p.click("#topPause");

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
    /02:00:|DE:00:|A132|B420|CAFE|Garden Wi-Fi|Workshop|Kitchen speaker|8273/,
  );
  await filter("wifi").click();
  assert.equal(await links.count(), 4);
  await node("Work laptop").click();
  assert.match(await panel.innerText(), /Studio AP/);
  await panel.locator(".topLink").click();
  assert.match(await panel.innerText(), /Work laptop/);
  const privateWifi = /02:00:|Garden Wi-Fi|Guest<|SSID/;
  assert.doesNotMatch(await p.innerHTML("#topology"), privateWifi);
  await view("network").click();
  assert.equal(await graph.locator(".wifiHeading").count(), 2);
  for (const heading of await graph.locator(".wifiHeading title").allTextContents())
    assert.match(heading, /^Network \d+$/);
  assert.doesNotMatch(await p.innerHTML("#topology"), privateWifi);
  await view("ap").click();
  await node("Loft AP").click();
  await node("Loft AP").hover();
  assert.match(await p.innerText("#topHint"), /Loft AP/);
  assert.equal(await links.count(), 4);
  assert.equal(await panel.locator(".topBroadcast").count(), 2);
  assert.doesNotMatch(await p.innerHTML("#topology"), privateWifi);
  for (const privateQuery of ["02:00:", "Garden Wi-Fi"]) {
    await p.fill("#topQuery", privateQuery);
    assert.equal(await graph.locator("[data-node]").count(), 0);
  }
  await p.fill("#topQuery", "");
  await view("hybrid").click();
  await filter("").click();
  for (const width of [1000, 700, 390, 320]) {
    await p.setViewportSize({ width, height: 844 });
    assert(await p.evaluate(() => document.body.scrollWidth <= innerWidth));
  }

  await p.setViewportSize({ width: 390, height: 844 });
  await node("Loft AP").locator(".topSub").nth(1).waitFor({ state: "attached" });
  assert.equal(new Set(await node("Loft AP").locator(".topSub").allTextContents()).size, 2);
  await node("Guest laptop").locator("text").nth(1).waitFor({ state: "attached" });
  assert.equal(await node("Guest laptop").locator("text").count(), 2);
  assert.equal(
    (await node("Guest laptop").locator("text:not(.topSub)").allTextContents()).join(" "),
    "Guest laptop",
  );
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
  // Beacons alone do not count. Each end of a link has its own speed.
  await p.evaluate(() => {
    const now = (window.lastTick = Date.now() + 2000);
    const senders = [0, 1, 4, 16, 64, 256, 1000].map((data, i) => ({
      wifi: "ap",
      ssid: "Radio " + i,
      id: "02:00:00:00:01:0" + i,
      channel: 6,
      mhz: 2437,
      count: data + 100,
      data,
      beacons: 100,
      last: now,
      history: [[0, data + 100]],
    }));
    saved.UniFi = { devices: [], links: {} };
    const clients = senders.map((ap, i) => {
      const id = "02:00:00:00:02:0" + i;
      saved.UniFi.links[id] = { bssid: ap.id, at: now };
      return { ...ap, wifi: "client", ssid: null, id, data: 4, count: 4, beacons: 0 };
    });
    window.events.onmessage({ data: JSON.stringify({ now, senders: [...senders, ...clients] }) });
  });
  const dots = await graph
    .locator(".topFlow.reverse")
    .evaluateAll((els) =>
      els.map((el) => [
        el.style.display,
        parseFloat(el.style.animationDuration),
        parseFloat(el.style.strokeWidth),
      ]),
    );
  assert.equal(dots[0][0], "none");
  assert.deepEqual(
    dots.slice(1).map((a) => a[1]),
    [6, 4, 2.6, 1.6, 0.9, 0.9],
  );
  assert.deepEqual(
    dots.slice(1).map((a) => a[2]),
    [3, 3.5, 4, 4.5, 5, 5],
  );
  assert.deepEqual(
    await graph
      .locator(".topFlow:not(.reverse)")
      .evaluateAll((els) => els.map((el) => el.style.animationDuration)),
    Array(7).fill("4s"),
  );
  assert.match(await node("Radio 2").locator("title").textContent(), /4 data frames in 60s/);
  // Shared SSIDs group networks, but only a saved AP name combines radios.
  // Even on a combined AP, animate each link using the actual BSSID.
  await p.evaluate(() => {
    const now = (window.lastTick += 2000);
    const senders = [];
    saved.UniFi = { devices: [], links: {} };
    for (const [i, ssid] of ["A & <B>", "Guest", "A & <B>", "", ""].entries()) {
      const mac = "02:00:00:00:03:0" + i;
      const id = "02:00:00:00:04:0" + i;
      if (i < 2) saved.UniFi.devices.push({ name: "Hall AP", role: "ap", mac });
      saved.UniFi.links[id] = { bssid: mac, at: now };
      const data = i === 0 ? 1 : 256;
      const ap = { id: mac, channel: 6, mhz: 2437, last: now, wifi: "ap", ssid, count: data, data };
      senders.push(ap, { ...ap, wifi: "client", id, ssid: null });
    }
    window.events.onmessage({ data: JSON.stringify({ now, senders }) });
  });
  await view("network").click();
  assert.equal(await graph.locator(".wifiHeading").count(), 4);
  assert.equal(await graph.locator(".wifiHeading title").filter({ hasText: "A & <B>" }).count(), 1);
  await view("ap").click();
  assert.equal(await graph.locator(".root").count(), 4);
  assert.equal(await links.count(), 5);
  assert.deepEqual(
    await graph
      .locator(".topFlow.reverse[data-client]")
      .evaluateAll((els) => els.map((el) => el.style.animationDuration).sort()),
    ["0.9s", "6s"],
  );
  await node("Hall AP").click();
  assert.equal(await panel.locator(".topLink").count(), 2);
  assert.match(await panel.innerText(), /A & <B>/);
  await p.click("#topClose");
  await view("hybrid").click();
  await send(3, false);
  assert.equal(await links.count(), 0);
  await send(3);
  assert.equal(await links.count(), 1);
  // Reversing a Zigbee observation must not reset motion or drop a
  // cross-link. Keep the same path while the sender gets busier.
  assert(
    await p.evaluate(() => {
      function mesh(reverse) {
        const now = (window.lastTick += 2000);
        const senders = ["0000", "0001", "0002"].map((id, i) => ({
          id: "ABCD/" + id,
          channel: 15,
          mhz: 2425,
          count: reverse ? 64 : 1,
          last: now,
          peers: [[(reverse ? ["0002", "0000", "0001"] : ["0001", "0002", "0000"])[i], now]],
        }));
        window.events.onmessage({ data: JSON.stringify({ now, senders }) });
      }
      mesh(false);
      const dot = topGraph.querySelector(".topFlow");
      if (!dot || dot.style.animationDuration !== "6s") return false;
      mesh(true);
      return dot === topGraph.querySelector(".topFlow") && dot.style.animationDuration === "1.6s";
    }),
  );
  assert.equal(await links.count(), 3);
  assert.equal(await graph.locator(".topFlow").count(), 6);
  // A crowded second hop used to truncate every name to the radial spacing.
  await p.evaluate(() => {
    const now = (window.lastTick += 2000);
    const short = (i) => i.toString(16).padStart(4, "0").toUpperCase();
    const senders = Array.from({ length: 32 }, (_, i) => {
      const id = "D00D/" + short(i);
      labels["15-" + id] = i ? "Bedroom motion sensor " + i : "Home hub";
      return {
        id,
        channel: 15,
        mhz: 2425,
        count: 1,
        last: now,
        peers: i ? [[short(i <= 8 ? 0 : 1 + (i % 8)), now]] : [],
      };
    });
    window.events.onmessage({ data: JSON.stringify({ now, senders }) });
  });
  assert.equal(await graph.locator(".hopRing").count(), 2);
  const readable = () =>
    graph
      .locator(".topVertex")
      .evaluateAll(
        (vertices) =>
          vertices.filter(
            (v) =>
              [...v.querySelectorAll("text:not(.topSub)")].map((t) => t.textContent).join(" ") ===
              v.getAttribute("aria-label"),
          ).length,
      );
  assert((await readable()) >= 24);
  assert.equal(await links.count(), 31);
  await node("Bedroom motion sensor 11").hover();
  assert.equal(await p.innerText("#topHint"), "Bedroom motion sensor 11");
  await wheel(-100, "125%");
  await wheel(-100, "150%");
  assert((await readable()) >= 30);
  await p.click('[data-zoom="fit"]');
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
      (phone) =>
        phone ? topGraph.viewBox.baseVal.width === 420 : topGraph.viewBox.baseVal.width > 610,
      width === 390,
    );
    assert.equal(await graph.locator("[data-node]").count(), 72);
    assert.equal(await graph.locator("text[textLength]").count(), 0);
    assert(
      await graph
        .locator(".topVertex text")
        .evaluateAll(
          (labels) =>
            labels.length >= 72 &&
            labels.every(
              (el) => parseFloat(getComputedStyle(el).fontSize) * el.getScreenCTM().a >= 11.9,
            ),
        ),
    );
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
  const fold = graph.locator("[data-fold=zigbee]");
  await fold.click();
  assert.equal(await graph.locator("[data-node]").count(), 2);
  await fold.press("Enter");
  assert.equal(await graph.locator("[data-node]").count(), 76);
  await send(105);
  await p.click('[data-zoom="out"]');
  assert.equal(await graph.locator("[data-node]").count(), 106);
  await p.click('[data-zoom="fit"]');
  await graph.getByRole("button", { name: /more/ }).click();
  assert.equal(await graph.locator("[data-node]").count(), 96);
  await p.evaluate(() => window.events.onerror());
  assert.match(await p.innerText("#topStatus"), /Reconnecting/);
  assert.equal(
    await graph
      .locator(".topFlow")
      .first()
      .evaluate((el) => getComputedStyle(el).animationPlayState),
    "paused",
  );
  await p.click("#topNext");
  assert.equal(await p.innerText("#topPage"), "2 / 2");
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
  // A live rename can remove a selected AP from the search on page two.
  const rooms = (renamed) => p.evaluate((renamed) => {
    const now = (window.lastTick += 3000);
    const senders = Array.from({ length: 102 }, (_, i) => ({
      id: "02:BB:CC:DD:EE:" + i.toString(16).padStart(2, "0").toUpperCase(),
      wifi: "ap",
      ssid: renamed && i === 96 ? "Library" : "Room " + i,
      channel: 6, mhz: 2437, last: now, count: 1,
    }));
    window.events.onmessage({ data: JSON.stringify({ now, senders }) });
  }, renamed);
  await rooms(false);
  await p.fill("#topQuery", "Room");
  await p.click("#topNext");
  await node("Room 96").press("Enter");
  await rooms(true);
  assert.equal(await p.innerText("#topPage"), "2 / 2");
  assert.equal(await p.inputValue("#topQuery"), "Room");
  assert.equal(await panel.locator("#topClose").count(), 0);

  // Follow a Thread link across the Networks overview's 96-sender limit.
  await filter("").click();
  await p.evaluate(() => {
    const now = (window.lastTick += 3000);
    saved.Thread = { channel: 25, pan: "B420" };
    const addr = (i) => (0x3000 + i).toString(16).toUpperCase();
    const senders = Array.from({ length: 100 }, (_, i) => ({
      id: "B420/" + addr(i), channel: 25, mhz: 2475, last: now, count: 1,
      peers: i < 99 ? [[addr(i + 1), now]] : [],
    }));
    window.events.onmessage({ data: JSON.stringify({ now, senders }) });
  });
  await p.fill("#topQuery", "B420");
  assert.equal(await node("B420/3060").count(), 0);
  await node("B420/305F").press("Enter");
  await p.click("#topFocus");
  await node("B420/3060").press("Enter");
  await p.click("#topFocus");
  assert.equal(await graph.locator(".chosen").getAttribute("aria-label"), "B420/3060");
  assert.equal(await node("B420/305F").count(), 1);
  assert.equal(await graph.locator(".topEdge.direct").count(), 1);
  assert.equal(await graph.locator(".topVertex").count(), 96);
  assert.equal(await filter("").getAttribute("aria-pressed"), "true");
  // 3004 has recorded neighbours, but neither is tagged for this view.
  await p.evaluate(() => {
    profile.matter = { "25-B420/3000": true, "25-B420/3001": true, "25-B420/3004": true };
    topology.reclassify();
  });
  await filter("matterThread").click();
  assert.match(await graph.locator(".otherRadios").textContent(), /No visible links · 1/);
  await node("B420/3004").press("Enter");
  assert.equal(await panel.locator(".topLink").count(), 2);
  await filter("").click();
  await p.evaluate(() => { delete profile.matter; });
  await p.evaluate(() => { delete saved.Thread; });
  await p.fill("#topQuery", "");
  assert.match(await p.evaluate(() => window.events.url), /topology=true/);
  // A configured coordinator stays visible without a recent transmission.
  // The second PAN on the same channel must not inherit its network label.
  const meshSnapshot = async (mode) =>
    p.evaluate((mode) => {
      const now = (window.lastTick += 3000);
      const networks = { ZHA: 15, Zigbee2MQTT: 25 };
      saved.ZHA = { pan: "A100", devices: [] };
      saved.Zigbee2MQTT = { devices: [], ...(mode === "unknown" ? {} : { pan: "B200" }) };
      if (mode === "ambiguous") saved.ZHA = { channel: 25, pan: "B200", devices: [] };
      const row = (id, channel, peers = []) => ({
        id,
        channel,
        mhz: center(channel),
        count: 7,
        last: now,
        peers,
      });
      const senders = [
        row("A100/0000", 15),
        row("A100/0011", 15, [["0000", now]]),
        row("C300/0000", 25),
        row("C300/0044", 25),
        row("B200/0011", 25, [["0000", now - (mode === "fresh" ? 500 : 3600000)]]),
      ];
      if (mode !== "silent")
        senders.push({ ...row("B200/0000", 25), count: 0, last: now - 900000 });
      window.events.onmessage({ data: JSON.stringify({ now, senders, networks }) });
    }, mode);
  await meshSnapshot("silent");
  assert.equal(await panel.locator(".topHub").count(), 3);
  assert.equal(await links.count(), 1);
  assert.match(await panel.innerText(), /Zigbee2MQTT · Ch 25/);
  await graph.locator("[data-fold=zigbee]").click();
  assert.equal(await graph.locator(".root").count(), 3);
  await panel.locator(".topHub").filter({ hasText: "Zigbee2MQTT" }).click();
  assert.match(await panel.innerText(), /Not heard in 24h/);
  assert.match(await panel.innerText(), /Recorded links · 0/i);
  await p.click("#topClose");
  await meshSnapshot("history");
  assert.equal(await links.count(), 2);
  assert.equal(await graph.locator(".historical").count(), 1);
  assert.equal(
    await graph
      .locator(".historical .topFlow")
      .first()
      .evaluate((el) => getComputedStyle(el).display),
    "none",
  );
  await meshSnapshot("fresh");
  assert.equal(await graph.locator(".historical").count(), 0);
  await p.fill("#topQuery", "z2m");
  assert.equal(await graph.locator(".root").count(), 1);
  await p.fill("#topQuery", "");
  await meshSnapshot("unknown");
  assert.doesNotMatch(await panel.innerText(), /Zigbee2MQTT/);
  await meshSnapshot("ambiguous");
  assert.doesNotMatch(await panel.innerText(), /Zigbee2MQTT|ZHA/);
  await p.click('[data-page="monitor"]');
  assert.doesNotMatch(await p.evaluate(() => window.events.url), /topology=true/);
  await p.click('[data-page="topology"]');
  assert.match(await p.evaluate(() => window.events.url), /topology=true/);
  assert.deepEqual(errors, []);
  console.log(
    "PASS topology evidence, pause isolation, privacy, navigation, layouts, paging and recovery",
  );
} finally {
  await browser.close();
}
