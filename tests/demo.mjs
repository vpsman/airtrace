// Run against a local Airtrace instance with Playwright and Chromium.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
const url = process.argv[2] || "http://127.0.0.1:18787/";
const offline = pathToFileURL(
  execFileSync("python3", ["packaging/demo.py"], { encoding: "utf8" }).trim(),
).href;
const browser = await chromium.launch();
try {
  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  p.setDefaultTimeout(8000);
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("request", (r) => {
    if (r.url().includes("/api/") || (p.url() === offline && r.url() !== offline))
      errors.push(r.url());
  });
  await p.addInitScript(() => {
    localStorage.setItem("airtrace.profile.v1", "untouched");
    localStorage.setItem("airtrace.wifiWidth", "10");
  });
  // Emulate a static project site under a subdirectory, with no backend.
  await p.route("https://example.test/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = path.match(/^\/airtrace\/(app\.css|app\.js|profile\.js|demo\.js|airtime\.js|topology\.js)?$/);
    if (!file) return route.abort();
    return route.fulfill({ path: "web/" + (file[1] || "index.html") });
  });
  for (const address of [url + "?demo", "https://example.test/airtrace/", offline]) {
    await p.goto(address);
    await p.waitForSelector("#liveRows .heard");
    assert.match(await p.innerText("#source"), address === url + "?demo" ? /Exit/ : /Restart/);
    assert(await p.isVisible("#sweepNow .readout"));
    assert(await p.isVisible("#waterfall"));
    assert(await p.isVisible("#tuneNow"));
    assert.equal(await p.locator("#radios .line").count(), 2);
    assert.equal(await p.locator("#liveRows .heard").count(), 12);
    assert.equal(await p.evaluate(() => frames.length), 120);
    assert(
      await p.evaluate(() =>
        frames.every((f) =>
          f.rows.some((row) => row?.bins.length === 1670 && row.bins.every(Number.isFinite)),
        ),
      ),
    );
    const start = await p.evaluate(() => progress.now);
    assert.equal(await p.inputValue("#liveInterval"), "250");
    await p.waitForFunction((t) => progress.now > t + 500, start);
    assert(await p.evaluate(() => {
      const { audio, now } = progress;
      const complete = audio.history.filter((_, i) => audio.at - (i + 1) * 2000 >= now - 300000);
      return audio.history.length === 150 && audio.ms === complete.length * 2000 &&
        audio.tx === complete.reduce((sum, [, tx]) => sum + tx, 0) &&
        audio.ack === complete.reduce((sum, [, , ack]) => sum + ack, 0);
    }), "Monitor plots completion dots but counts only full audio intervals");
    assert(await p.evaluate(async () => {
      const original = Date.now;
      const wall = original() + 3600000;
      let feed;
      try {
        Date.now = () => wall;
        const tick = await new Promise(resolve => { feed = simulation.stream(1000, resolve, 5); });
        return tick.now === simulation.read("status", {}).now &&
          tick.monotonic_ms < wall - 3500000 && wall - tick.audio.at < 2000 &&
          tick.audio.last_ack === tick.audio.at &&
          tick.senders.every(r => wall - r.last < 97000 && (!r.peers || r.peers[0][1] === r.last));
      } finally {
        feed?.close();
        Date.now = original;
      }
    }), "Wall time labels agree with history after sleep while capture ages stay continuous");
    await p.evaluate(() => {
      progress.radios.forEach((r, i) => {
        if (!r.scanning) return;
        const t = r.start + 12500;
        const original = Date.now;
        try {
          Date.now = () => t;
          const row = simulation.read("frames", { after: t - 1 })[0].rows[i];
          if (!progress.bins[i].every((v, k) => row.bins[k] === v))
            throw Error("Recorded sweep differs from live samples");
        } finally {
          Date.now = original;
        }
      });
    });
    await p.click("#pause");
    for (const group of ["ble", "classic", "wifi", "audio", "zigbee", "thread", "matterThread", "matterWifi", "matched", "wifiLinked"]) {
      await p.selectOption("#liveGroup", group);
      assert(await p.isVisible("#liveRows .heard"), group);
      if (group === "matterThread" || group === "matterWifi") {
        const status = group === "matterThread" ? "other" : "unlinked";
        const toggle = p.locator(`#liveStatus [data-status="${status}"]`);
        await toggle.click();
        assert.match(await p.innerText("#liveRows"), /No senders match this status/);
        await toggle.click();
        assert(await p.isVisible("#liveRows .heard"));
      }
    }
    const frozen = await p.innerText("#liveRows");
    await p.click("#prev");
    assert.equal(await p.innerText("#liveRows"), frozen);
    await p.click("#pause");
    await p.waitForSelector("#liveRows .heard");
    await p.click("[data-page=devices]");
    await p.waitForSelector("#signals .signal");
    await p.waitForSelector("#ranking button[data-label]");
    for (const filter of ["matterThread", "matterWifi"]) {
      await p.selectOption("#senderGroup", filter);
      assert.equal(await p.locator("#ranking .sender").count(), 1);
      assert.match(await p.innerText("#ranking"), /Matter/);
      assert(await p.isHidden("#wifiNetworks"));
      assert.equal(await p.locator('#rankStatus [data-status="ap"]').count(), 0);
      assert.match(await p.evaluate((value) => subsetNotice(value, observedPans()), filter), /No matching activity/);
    }
    await p.selectOption("#senderGroup", "all");
    await p.click("#wifiNetworks > summary");
    assert(await p.evaluate(() => {
      const lists = () => [...document.querySelectorAll("#networkRows details details > summary")]
        .filter((s) => s.textContent === "1 client records");
      const [first, second] = lists();
      first.closest("#networkRows > details").open = true;
      first.click();
      first.focus();
      counts.senders.find((s) => s.wifi === "ap").count++;
      drawTalkers();
      const open = lists().filter((s) => s.parentElement.open);
      return !!second && open.length === 1 && open[0] === document.activeElement &&
        open[0].closest("#networkRows > details").open;
    }), "Keep only the selected network's client list open and focused");
    await p.click("#wifiNetworks > summary");
    for (const selector of ["#coverageStats [data-group=wifi]", "#ranking button[data-label]", "#ranking [data-audio=tx]"]) {
      const preserved = await p.evaluate((selector) => {
        const button = document.querySelector(selector);
        button.focus();
        counts.wifi.coverage[1] += 1000;
        counts.audio.tx++;
        drawTalkers();
        return document.activeElement.matches(selector) &&
          JSON.stringify(document.activeElement.dataset) === JSON.stringify(button.dataset);
      }, selector);
      assert(preserved, selector);
    }
    await p.keyboard.press("Tab");
    await p.focus("#signals .signal");
    assert(await p.evaluate(() => {
      const { time, peak } = document.activeElement.dataset;
      reportTime = null;
      refreshDevices();
      return document.activeElement.dataset.time === time &&
        document.activeElement.dataset.peak === peak;
    }), "Keep the focused result while the report is loading");
    await p.waitForFunction(() => reportTime === cur().t);
    assert(await p.evaluate(() => document.activeElement.matches("#signals .signal")));
    // A new sweep can move the last row on page one onto page two.
    assert(await p.evaluate(() => {
      const row = document.querySelectorAll("#signals .signal")[11];
      row.focus();
      const key = row.dataset.signal;
      const signals = report.signals;
      [signals[11], signals[12]] = [signals[12], signals[11]];
      showSignals(true);
      if (offset !== 12 || document.activeElement.dataset.signal !== key) return false;
      document.activeElement.scrollIntoView({ block: "center" });
      [signals[11], signals[12]] = [signals[12], signals[11]];
      showSignals(true);
      const rect = document.activeElement.getBoundingClientRect();
      return offset === 0 && document.activeElement.dataset.signal === key &&
        rect.top >= -1 && rect.bottom <= innerHeight + 1;
    }), "Follow the focused signal across pages");
    const { oldest, recent, events } = await p.evaluate(() => {
      const { now, first, last } = simulation.read("status", {});
      const original = Date.now;
      try {
        Date.now = () => now;
        return {
          oldest: simulation.read("activity", { before: first }),
          recent: simulation.read("activity", { before: last }),
          events: simulation.read("events", { before: last }).slice(0, 60),
        };
      } finally {
        Date.now = original;
      }
    });
    assert.equal(oldest.times.length, 1);
    assert.equal(oldest.signals.length, 1);
    assert.equal(oldest.signals[0].kind, "unknown");
    assert.equal(oldest.coverage.reduce((sum, r) => sum + r.rows, 0), 1);
    assert.equal(recent.signals.reduce((sum, s) => sum + s.hits, 0), events.length);
    const hops = await p.evaluate(() => simulation.read("devices", {}).audio.channels);
    for (const s of recent.signals) {
      const hits = events.filter((e) => e.rx === s.rx && e.peak === s.peak);
      assert.equal(s.hits, hits.length);
      assert.equal(s.last, hits[0].t);
      assert.equal(s.t, hits.sort((a, b) => b.db - a.db)[0].t);
      const overlap = hops.some((fc) => Math.abs(fc - s.mhz) <= 1);
      assert.equal(s.audio, overlap ? s.hits : 0);
      if (overlap || s.mhz === 2480) assert.equal(s.kind, "unknown");
    }
    await p.selectOption("#kind", "overlap");
    assert.match(await p.innerText("#signals"), /overlaps/);
    await p.selectOption("#kind", "all");
    await p.click("#moreSignals");
    await p.focus("#types [data-kind=ble]");
    await p.evaluate(() => {
      reportTime = null;
      refreshDevices();
    });
    await p.waitForFunction(() => reportTime === cur().t);
    assert.equal(await p.evaluate(() => document.activeElement.dataset.kind), "ble");
    assert.equal(await p.innerText("#signalPage"), "13–14 of 14");
    await p.click("#pause");
    assert.match(await p.innerText("#hopHint"), /Sweep completion/);
    await p.click("#prev");
    await p.waitForFunction(() => reportTime === cur().t && reportTime < info.last);
    assert(await p.evaluate(() => {
      $("pause").click();
      return !paused && !document.querySelector("#signals .signal") && !report;
    }), "Clear historical candidates before live data arrives");
    await p.waitForFunction(() => reportTime === cur()?.t && !!report);
    await p.waitForSelector("#ranking .sender");
    assert(await p.isHidden("#roamPanel"));
    await p.click("[data-page=events]");
    await p.waitForSelector("#eventList .event");
    assert.match(await p.innerText("#eventList"), /In Zigbee \/ Thread channel 25/);
    assert.match(await p.innerText("#eventList"), /Wi-Fi Ch /);
    assert(await p.evaluate(() => {
      const list = $("eventList"), original = list.innerText, interval = latestEvents;
      refreshWifiWidth(5);
      const changed = list.innerText !== original && latestEvents === interval;
      refreshWifiWidth(20);
      return changed && list.innerText === original;
    }), "Width changes must relabel the same events");
    const event = p.locator("#eventList .event").nth(2);
    const when = await event.getAttribute("data-time");
    await p.click(`#eventList [data-time="${when}"]`);
    await p.waitForFunction((t) => paused && cur().t === +t, when);
    await p.click("[data-page=map]");
    assert.match(await p.innerText("#area"), /dB above floor/);
    await p.selectOption("#mapChannel", "2437");
    assert.equal(await p.inputValue("#freq"), "2437");
    assert.match(await p.innerText("#area"), /Peak across 20 MHz/);
    await p.evaluate(() => refreshWifiWidth(5));
    assert.match(await p.innerText("#area"), /Peak across 5 MHz/);
    await p.evaluate(() => refreshWifiWidth(20));
    await p.selectOption("#mapChannel", "2475");
    assert.equal(await p.inputValue("#freq"), "2475");
    assert.match(await p.innerText("#area"), /Peak across 2 MHz/);
    await p.fill("#freq", "2474.5");
    assert.equal(await p.inputValue("#mapChannel"), "");
    assert.match(await p.innerText("#area"), /Peak within ±125 kHz/);
    await p.click("[data-page=channels]");
    await p.selectOption("#protocol", "Thread");
    const windows = await p.innerText("#channelsList");
    await p.selectOption("#protocol", "Zigbee");
    assert.equal(await p.innerText("#channelsList"), windows);
    await p.selectOption("#protocol", "Wi-Fi");
    await p.click('#wifiWidth [value="5"]');
    await p.click("#channelsList [data-fc='2437']");
    assert.deepEqual(await p.evaluate(() => span()), [690, 790]);
    assert(await p.isVisible("#spectrum"));
    assert.equal(await p.evaluate(() => localStorage.getItem("airtrace.profile.v1")), "untouched");
    assert.equal(await p.evaluate(() => localStorage.getItem("airtrace.wifiWidth")), "10");
    // The demo must ignore a live tab's saved width, even on a cached restore.
    await p.evaluate(() => {
      dispatchEvent(new StorageEvent("storage", { key: "airtrace.wifiWidth", newValue: "10", storageArea: localStorage }));
      dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    assert.deepEqual(await p.evaluate(() => span()), [690, 790]);
    assert(await p.isHidden("#notice"));
    await p.reload();
    await p.waitForSelector(".rx");
    assert.equal(await p.getAttribute("#wifiWidth [aria-pressed=true]", "value"), "20");
    await p.click("[data-page=topology]");
    await p.waitForSelector("#topGraph .topEdge");
    assert.equal(await p.locator("#topGraph [data-node]").count(), 13);
    assert.equal(await p.getAttribute('#wifiView [data-view="hybrid"]', "aria-pressed"), "true");
    const loft = p.locator('#topGraph [aria-label="Loft AP"]');
    assert.deepEqual((await loft.locator(".topSub").allTextContents()).sort(), ["Garden Wi-Fi", "Guest"]);
    await p.click('#wifiView [data-view="network"]');
    assert.equal(await p.locator("#topGraph .wifiBoundary").count(), 2);
    await p.click('#wifiView [data-view="ap"]');
    assert.equal(await loft.count(), 1);
    await p.locator("#topGraph").hover();
    await p.mouse.wheel(0, -100);
    await p.waitForFunction(() => topZoomLevel.textContent === "125%");
  }
  assert.deepEqual(errors, []);
  console.log("PASS embedded and standalone demo, sweep replay, senders, navigation and isolation");
} finally {
  await browser.close();
}
