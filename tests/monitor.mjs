// Run against a local Airtrace test instance with Playwright and Chromium.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { after, test } from "node:test";

const url = process.argv[2] || "http://127.0.0.1:18787/";
const browser = await chromium.launch();
after(() => browser.close());

async function newPage(t) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await context.newPage();
  const errors = [];
  context.on("weberror", (e) => errors.push(e.error().message));
  context.setDefaultTimeout(5500);
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  return p;
}

const selectedWidth = (p) => p.getAttribute("#wifiWidth [aria-pressed=true]", "value");

test("Quick sweep finishes across the spectrum while the receiver listens", async (t) => {
  const p = await newPage(t);
  await p.addInitScript(() => {
    window.EventSource = class { close() {} };
  });
  await p.goto(url);
  await p.waitForSelector(".rx");
  const now = Date.now();
  await p.clock.install({ time: new Date(now) });
  await p.clock.pauseAt(new Date(now + 1000));
  await p.evaluate(() => {
    window.sweep = (n, m, start = 1) => {
      const bins = [Array(n).fill(-60 - start), Array(m).fill(-75)];
      const radios = bins.map((row, i) => ({
        receiver: info.receivers[i].name, connected: true, enabled: true,
        start: i ? 1 : start, wideband: i === 0, scanning: row.length < 1670,
        tuning: row.length === 1670 ? 2412 : null,
      }));
      stream.onmessage({ data: JSON.stringify({ now: Date.now(), radios, bins, senders: [] }) });
    };
  });
  const edges = () => p.evaluate(() => liveTrace().rows.map((r) => r?.edge ?? 0));
  // Opening on an idle receiver shows the completed sweep without replay.
  await p.evaluate(() => sweep(1670, 720, 0));
  assert.deepEqual(await edges(), [1670, 720]);
  assert.equal(await p.evaluate(() => liveTrace().rows[0].scanning), false);

  // Reconnect while the next sweep is active, starting with its first batch.
  await p.evaluate(() => stream.onerror());
  let previous = 0;
  for (const n of [114, 300, 480, 660, 840, 1020, 1200, 1380]) {
    await p.evaluate((n) => sweep(n, 720), n);
    await p.clock.runFor(100);
    const [edge, conventional] = await edges();
    assert(edge > previous && edge < n);
    assert.equal(conventional, 720);
    await p.clock.runFor(150);
    assert.deepEqual(await edges(), [n, 720]);
    previous = n;
  }

  await p.evaluate(() => sweep(1670, 1670));
  assert.equal(await p.textContent("#sweepNow .phase"), "Listening");
  await p.clock.runFor(100);
  const [last, iq] = await edges();
  assert(last > 1380 && last < 1670);
  assert.equal(iq, 1670);
  assert.equal(await p.evaluate(() => liveTrace().rows[1].scanning), false);
  await p.evaluate(() => sweep(1670, 1670));
  const [repeated] = await edges();
  assert(repeated >= last && repeated < 1670, "Repeated samples preserve the moving edge");
  await p.clock.runFor(160);
  const painted = () => p.evaluate(() => {
    const g = $("spectrum").getContext("2d"), w = $("waterfall").getContext("2d");
    const fillText = w.fillText;
    const result = { right: false, strip: "" };
    try {
      w.fillText = function (text, ...args) {
        if (["LIVE", "HOLD"].includes(text)) result.strip = text;
        return fillText.call(this, text, ...args);
      };
      draw(true);
      // The dot is centred on the last grid line. Its right half must be
      // visible in the margin, beyond the clipped plot and cursor line.
      const x = (g.canvas.clientWidth - 14 + 1) * devicePixelRatio;
      const pixels = g.getImageData(x, 0, 1, g.canvas.height).data;
      result.right = pixels.some((v, i) => i % 4 === 3 && v === 255);
      return result;
    } finally {
      w.fillText = fillText;
    }
  });
  assert.deepEqual(await edges(), [1670, 1670]);
  assert.deepEqual(await painted(), { right: true, strip: "LIVE" });
  await p.clock.runFor(200);
  assert.deepEqual(await painted(), { right: false, strip: "HOLD" });
  assert.equal(await p.evaluate(() => liveTrace().rows[0].scanning), false);

  // A slower refresh can deliver an entire new sweep in one update.
  await p.evaluate(() => sweep(1670, 1670, 2));
  await p.clock.runFor(100);
  const [partial] = await edges();
  assert(partial > 0 && partial < 1670);
  // A new sweep can arrive before the completed trace has reached the edge.
  await p.evaluate(() => sweep(114, 1670, 3));
  assert.equal(await p.textContent("#sweepNow .phase"), "Sweeping");
  await p.clock.runFor(160);
  assert.deepEqual(await painted(), { right: true, strip: "LIVE" });
  assert.equal(await p.evaluate(() => liveTrace().rows[0].bins[1669]), -62);
  await p.evaluate(() => sweep(300, 1670, 3));
  assert.deepEqual(await edges(), [1670, 1670]);
  await p.clock.runFor(240);
  const [resumed] = await edges();
  assert(resumed > 0 && resumed < 300);
  assert.equal(await p.evaluate(() => liveTrace().rows[0].bins[0]), -63);
  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.evaluate(() => sweep(1670, 1670, 3));
  assert.deepEqual(await edges(), [1670, 1670]);
  assert.deepEqual(await painted(), { right: false, strip: "HOLD" });
});

test("Wi-Fi selection before the first receiver status", async (t) => {
  const p = await newPage(t);
  let releaseStatus;
  const ready = new Promise((resolve) => { releaseStatus = resolve; });
  await p.route(/\/api\/status\?/, async (route) => {
    await ready;
    await route.continue();
  });
  await p.goto(url, { waitUntil: "domcontentloaded" });
  // The user can choose a channel before the receiver list arrives.
  await p.selectOption("#range", "wifi6");
  assert(await p.isVisible("#wifiWidth"));
  assert(await p.isHidden("#wifiWindow"));
  await p.click("[data-page=channels]");
  await p.selectOption("#protocol", "Bluetooth LE");
  assert(await p.isHidden("#wifiWidth"));
  await p.selectOption("#protocol", "Wi-Fi");
  assert(await p.isVisible("#wifiWidth"));
  await p.click("[data-page=monitor]");
  releaseStatus();
  await p.waitForSelector("#wifiWindow");
  assert.match(await p.innerText("#wifiWindow"), /2427–2447 MHz/);
});

test("Wi-Fi storage failure, dismissal and retry", async (t) => {
  const p = await newPage(t);
  await p.goto(url);
  await p.waitForSelector(".rx");
  await p.click("[data-page=channels]");
  assert.equal(await selectedWidth(p), "20");
  // A healthy status poll must not dismiss a storage failure.
  const failWidthSave = () => p.evaluate(() => {
    const save = Storage.prototype.setItem;
    try {
      Storage.prototype.setItem = () => { throw new DOMException("Full", "QuotaExceededError"); };
      document.querySelector('#wifiWidth [value="10"]').click();
    } finally {
      Storage.prototype.setItem = save;
    }
  });
  const widthError = p.getByText(/Unable to save Wi-Fi width/);
  await failWidthSave();
  await p.waitForResponse(r => r.url().includes("/api/status?") && r.ok());
  await p.waitForFunction(() => !busy);
  assert(await widthError.isVisible());
  assert.match(await widthError.innerText(), /browser storage/i);
  assert.match(await widthError.innerText(), /10 MHz applies only in this tab/);
  assert.equal(await selectedWidth(p), "10");
  assert.match(await p.innerText("#channelHint"), /10 MHz Wi-Fi/);
  assert.equal(await p.evaluate(() => storedWifiWidth()), 20);
  // Restoring from cache must preserve a tab-only choice and its warning.
  await p.evaluate(() => {
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    dispatchEvent(new StorageEvent("storage", { key: wifiWidthKey, newValue: "20" }));
  });
  assert.equal(await selectedWidth(p), "10");
  assert(await widthError.isVisible());
  await p.locator("#dismissWifiWidthError").press("Enter");
  assert(await widthError.isHidden());
  assert(await p.evaluate(() => document.activeElement.matches("#wifiWidth [aria-pressed=true]")));
  await failWidthSave();
  await p.selectOption("#protocol", "Bluetooth LE");
  assert(await widthError.isHidden());
  await p.selectOption("#protocol", "Wi-Fi");
  await failWidthSave();
  await p.click("[data-page=monitor]");
  assert(await widthError.isHidden());
  await p.click("[data-page=channels]");
  await failWidthSave();
  assert(await widthError.isVisible());
  await p.click('#wifiWidth [value="10"]');
  assert(await widthError.isHidden());
  assert.equal(await p.evaluate(() => storedWifiWidth()), 10);

  // Once another tab saves the same choice, the warning is no longer true.
  await p.click('#wifiWidth [value="20"]');
  await failWidthSave();
  assert(await widthError.isVisible());
  const other = await p.context().newPage();
  await other.goto(url);
  await other.click("[data-page=channels]");
  await other.click('#wifiWidth [value="10"]');
  await widthError.waitFor({ state: "hidden" });
  assert.equal(await selectedWidth(p), "10");
  assert.equal(await p.evaluate(() => storedWifiWidth()), 10);
});

test("A cached Monitor picks up newer Wi-Fi settings before storage events arrive", async (t) => {
  const p = await newPage(t);
  await p.goto(url);
  await p.waitForSelector(".rx");
  await p.selectOption("#range", "wifi6");
  // The server uses no-store, so simulate restoring a frozen page. Writing
  // from this document changes storage without delivering a storage event.
  await p.evaluate(() => {
    localStorage.setItem(wifiWidthKey, "5");
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  assert.equal(await selectedWidth(p), "5");
  assert.match(await p.innerText("#wifiWindow"), /2434\.5–2439\.5 MHz/);
  // The browser can also restore the menu without changing the saved width.
  await p.evaluate(() => {
    range.value = "wifi1";
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  assert.match(await p.innerText("#wifiWindow"), /2409\.5–2414\.5 MHz/);
});

test("Wi-Fi windows, cross-tab focus and map dragging", async (t) => {
  const p = await newPage(t);
  await p.goto(url);
  await p.waitForSelector(".rx");
  const initialProfile = await p.evaluate(() => localStorage.getItem(Profiles.key));
  await p.click("[data-page=channels]");
  await p.click('#wifiWidth [value="10"]');
  await p.click("#channelsList [data-range=wifi6]");
  assert.deepEqual(await p.evaluate(() => span()), [640, 840]);
  assert.equal(await p.locator("#channelGuide .wifi button").count(), 3);
  await p.evaluate(() => { window.beforeWidth = stream; });
  await p.click('#wifiWidth [value="5"]');
  assert(await p.evaluate(() => stream instanceof EventSource && stream === window.beforeWidth),
    "changing Wi-Fi width keeps the existing live connection");
  // A 0.25.0 tab rejects unknown profile keys. Width must not touch its data.
  assert.equal(await p.evaluate(() => localStorage.getItem(Profiles.key)), initialProfile);
  assert.deepEqual(await p.evaluate(() => span()), [690, 790]);
  assert.equal(await p.locator("#channelGuide .wifi button").count(), 1);
  assert.match(await p.innerText("#wifiWindow"), /2434\.5–2439\.5 MHz/);
  // A delayed storage event from another tab must not override the last write.
  await p.evaluate(() => {
    dispatchEvent(new StorageEvent("storage", {
      key: wifiWidthKey, newValue: "10", storageArea: localStorage,
    }));
  });
  assert.equal(await selectedWidth(p), "5");
  const other = await p.context().newPage();
  await other.goto(url, { waitUntil: "domcontentloaded" });
  await other.click("[data-page=channels]");
  assert.equal(await other.getAttribute("#wifiWidth [aria-pressed=true]", "value"), "5");
  const setOtherWidth = (width) => other.click(`#wifiWidth [value="${width}"]`);
  await p.focus("#channelGuide [data-range=wifi6]");
  await setOtherWidth("10");
  await p.waitForFunction(() => span()[0] === 640);
  assert.equal(await p.evaluate(() => document.activeElement.dataset.range), "wifi6");
  await p.focus("#channelGuide [data-range=wifi5]");
  await setOtherWidth("5");
  await p.waitForFunction(() => span()[0] === 690);
  assert.equal(await p.evaluate(() => document.activeElement.dataset.range), "wifi6");
  await setOtherWidth("10");
  await p.waitForFunction(() => span()[0] === 640);
  await p.click("[data-page=map]");
  const marker = p.locator("#pins button").first();
  await marker.press("ArrowRight");
  const beforeDrag = await p.evaluate(() => positions[0][0]);
  await marker.hover();
  await p.mouse.down();
  const point = await marker.boundingBox();
  await p.mouse.move(point.x + 75, point.y);
  await setOtherWidth("5");
  await p.waitForFunction(() => wifiWidth === 5);
  await p.mouse.up();
  assert(await p.evaluate((x) => Profiles.load().map.positions[0][0] > x, beforeDrag));
  await other.close();
  await p.click("[data-page=channels]");
  assert.equal(await selectedWidth(p), "5");
});

test("Wi-Fi selection survives invalid profile data and Back navigation", async (t) => {
  const p = await newPage(t);
  await p.goto(url);
  // Width is independent of the profile. Ignore invalid saved widths.
  await p.evaluate(() => {
    localStorage.setItem(Profiles.key, "unreadable");
    localStorage.setItem(wifiWidthKey, "40");
  });
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector("#profileWarning");
  await p.selectOption("#range", "wifi6");
  assert.equal(await selectedWidth(p), "20");
  await p.click('#wifiWidth [value="5"]');
  assert.equal(await selectedWidth(p), "5");
  assert.equal(await p.evaluate(() => localStorage.getItem(Profiles.key)), "unreadable");
  // Chromium restores the menu on Back without firing its change handler.
  await p.goto(url + "?demo");
  await p.goBack();
  assert.equal(await p.inputValue("#range"), "wifi6");
  assert(await p.isVisible("#wifiWidth"));
  assert.equal(await selectedWidth(p), "5");
  // Chromium restores unnamed menus too. Check the names explicitly because
  // WebKit can otherwise restore values from the dynamic channel menus here.
  assert.equal(await p.getAttribute("#kind", "name"), "kind");
  assert.equal(await p.getAttribute("#protocol", "name"), "protocol");
  assert.equal(await p.inputValue("#kind"), "all");
  await p.click("[data-page=channels]");
  assert.equal(await p.inputValue("#protocol"), "Wi-Fi");
  assert(await p.isVisible("#wifiWidth"));
  await p.waitForSelector('#channelsList [data-range="wifi6"]');
  assert.match(await p.innerText("#channelHint"), /5 MHz Wi-Fi/);
});

test("Back restores the demo channel and occupancy before the next refresh", async (t) => {
  const p = await newPage(t);
  await p.goto(url + "?demo");
  await p.waitForSelector(".rx");
  await p.selectOption("#range", "wifi6");
  await p.goto("about:blank");
  await p.goBack();
  assert.equal(await p.inputValue("#range"), "wifi6");
  assert(await p.isVisible("#wifiWidth"));
  assert(await p.isVisible("#wifiWindow"));
  assert.match(await p.innerText("#wifiWindow"), /2427–2447 MHz/);
});

async function pausedDemo(t) {
  const p = await newPage(t);
  await p.goto(url + "?demo");
  await p.waitForSelector("#liveRows .heard");
  await p.click("#pause");
  await p.click("#prev");
  return p;
}

test("Narrowing a Wi-Fi window keeps only pins inside the new span", async (t) => {
  const p = await pausedDemo(t);
  await p.selectOption("#range", "wifi6");
  // A third of the way across 20 MHz is about 3.3 MHz below the centre.
  const spectrum = p.locator("#spectrum");
  const x = await spectrum.evaluate((el) => 62 + (el.clientWidth - 76) / 3);
  await spectrum.click({ position: { x, y: 40 } });
  const reading = await p.innerText("#cursor");
  assert.match(reading, /2433\.\d+ MHz.*pinned/);
  await p.click('#wifiWidth [value="10"]');
  assert.equal(await p.innerText("#cursor"), reading);
  await p.click('#wifiWidth [value="5"]');
  assert.doesNotMatch(await p.innerText("#cursor"), /pinned/);
});

test("Wi-Fi keyboard zoom, waterfall readings and frequency labels", async (t) => {
  const p = await pausedDemo(t);
  // A keyboard zoom can leave the pointer over the same waterfall pixel.
  await p.selectOption("#range", "wifi6");
  await p.click('#wifiWidth [value="20"]');
  await p.focus('#wifiWidth [value="5"]');
  const waterfall = p.locator("#waterfall");
  const position = await waterfall.evaluate((el) => ({ x: 62 + (el.clientWidth - 76) / 4, y: 25 }));
  await waterfall.hover({ position });
  assert.match(await waterfall.getAttribute("title"), /243[12]\.\d+ MHz/);
  await p.keyboard.press("Enter");
  assert.equal(await selectedWidth(p), "5");
  assert.equal(await waterfall.getAttribute("title"), "");
  await waterfall.hover({ position: { ...position, x: position.x + 1 } });
  const tooltip = await waterfall.getAttribute("title");
  assert.match(tooltip, /2435\.\d+ MHz/);
  await p.keyboard.press("Enter");
  assert.equal(await waterfall.getAttribute("title"), tooltip,
    "reselecting the same width preserves the current reading");
  // The 5 MHz window has half-MHz edges on both plots.
  const labels = await p.evaluate(() => {
    const ticks = { spectrum: [], waterfall: [] };
    const proto = CanvasRenderingContext2D.prototype;
    const original = proto.fillText;
    try {
      proto.fillText = function (value, ...args) {
        ticks[this.canvas.id]?.push(String(value));
        return original.call(this, value, ...args);
      };
      draw();
    } finally {
      proto.fillText = original;
    }
    return ticks;
  });
  for (const [plot, ticks] of Object.entries(labels)) {
    const axis = ticks.map(Number).filter((n) => n > 2400).sort((a, b) => a - b);
    assert(axis.includes(2437), plot + " missing centre frequency");
    assert.deepEqual(axis, axis.map((_, i) => 2434.5 + i * 5 / (axis.length - 1)),
      plot + " ticks run evenly between both edges");
  }
});

test("Wi-Fi occupancy across widths on the same recorded sweeps", async (t) => {
  const p = await pausedDemo(t);
  // Place a 5 MHz signal on channel 6 in the paused history. All three
  // windows must use those same bins, without advancing the playback cursor.
  const recorded = await p.evaluate(() => {
    for (const f of frames)
      for (const r of f.rows)
        if (r) r.bins.fill(r.floor).fill(r.floor + info.busy, 690, 790);
    return cur().t;
  });
  await p.click("[data-page=channels]");
  for (const [width, percent] of [[5, 100], [20, 25], [10, 50]]) {
    await p.click(`#wifiWidth [value="${width}"]`);
    assert.match(await p.innerText("#channelHint"), new RegExp(width + " MHz Wi-Fi"));
    const row = p.locator(".chan:has([data-range=wifi6])");
    assert.equal(await row.locator(".between span:last-child").first().innerText(), percent + "%");
    assert.equal(await p.innerText("#summary [data-range=wifi6] > span:last-child"), percent + "%");
  }
  await p.click("#channelsList [data-range=wifi6]");
  assert.match(await p.innerText("#wifiWindow"), /A 50%/);
  await p.click('#wifiWidth [value="20"]');
  assert.equal(await selectedWidth(p), "20");
  assert.deepEqual(await p.evaluate(() => span()), [540, 940]);
  assert.match(await p.innerText("#wifiWindow"), /A 25%/);
  assert.equal(await p.evaluate(() => paused && cur().t), recorded);
  // Exercise every trace colour and wrap the readings on a narrow screen.
  await p.setViewportSize({ width: 320, height: 900 });
  const readings = await p.evaluate(() => {
    const receivers = info.receivers, rows = frames[idx].rows;
    try {
      info.receivers = Array(8).fill(receivers[0]);
      frames[idx].rows = Array(8).fill(rows.find(Boolean));
      renderSpectrum();
      const panel = $("wifiWindow");
      return [panel.innerText, panel.scrollWidth <= panel.clientWidth];
    } finally {
      info.receivers = receivers;
      frames[idx].rows = rows;
      renderSpectrum();
    }
  });
  assert.match(readings[0], /H 25%/);
  assert(readings[1], "eight occupancy readings fit the panel");
});

test("Monitor keeps a monotonic server clock across refresh changes", async (t) => {
  const p = await newPage(t);
  await p.goto(url);
  await p.waitForFunction(() => Number.isFinite(progress?.monotonic_ms));
  const first = await p.evaluate(() => progress.monotonic_ms);
  await p.waitForFunction(t => progress.monotonic_ms > t, first);
  const [last, anchor] = await p.evaluate(() => [progress.monotonic_ms, senderClock.start]);
  await p.selectOption("#liveInterval", "500");
  await p.waitForFunction(t => progress.monotonic_ms > t, last);
  assert.equal(await p.evaluate(() => senderClock.start), anchor);
});

test("Live senders combines five minutes of captures with a rolling minute and respects pause", async (t) => {
  const p = await newPage(t);
  await p.addInitScript(() => {
    window.EventSource = class { close() {} };
  });
  await p.goto(url);
  await p.waitForSelector(".rx");
  await p.evaluate(() => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    window.sample = (ms, count, gap = 0, age = 10 + Math.floor(ms / 1000), stamp = ms) => {
      const sender = {
        id: "02:12:34:56:78:9A", channel: 0, mhz: 2402, count,
        last: start + ms - ms % 1000 - age * 1000,
        history: count ? [[age, count]] : [],
      };
      if (gap) {
        sender.history.push([sender.history[0][0] + gap, count]);
        sender.count += count;
      }
      const radios = [{ receiver: "Receiver A", enabled: true, connected: true, start }];
      stream.onmessage({ data: JSON.stringify({
        now: start + ms, monotonic_ms: stamp ?? undefined, radios, bins: [[]], senders: [sender],
      }) });
    };
    sample(-2000, 9);
    sample(0, 9, 289);
    if (Math.abs(senderElapsed) > 0.01) throw Error("First frame used a stale snapshot");
  });
  const plot = p.locator("#liveRows .senderTrace canvas");
  const dots = () => plot.evaluate(canvas =>
    canvas.closest(".heard").traceData.dots.map(([age]) => 300 - age));
  assert.deepEqual(await dots(), [1, 290]);
  assert.equal(await p.innerText("#liveRows .frameCount"), "18");
  assert.match(await p.innerText("#liveTotal"), /18 frames in 300 s/);
  assert.match(await p.locator("#liveRows .heard").getAttribute("aria-label"), /18 frames in 300 seconds/);
  assert.deepEqual(await p.evaluate(() => {
    const { rolling } = senderTrace({
      history: [[0, 2], [59, 3], [60, 4], [299, 8]], prior: [[300, 2], [359, 7]],
    });
    return [rolling[0], rolling[1], rolling[60], rolling[239], rolling[240], rolling[299]];
  }), [5, 7, 4, 0, 8, 10]);
  assert.deepEqual(await p.evaluate(() => {
    const { counts, dots, rolling } = senderTrace({ history: [[300, 3]], prior: [[300, 5]] });
    return [counts[300], dots, rolling[300]];
  }), [3, [[300, 2]], 8], "A partial oldest second shares the trend but only plots in-window captures");
  assert(await p.evaluate(() => {
    const { rolling, points } = senderTrace({ history: [[0, 1]], prior: [[360, 3]] });
    return rolling[0] === 1 && rolling.slice(1).every(n => n === 0) &&
      points.every(([, y]) => Number.isFinite(y));
  }), "A partial sixth minute cannot subtract from the visible trace");
  await p.evaluate(() => { sample(0, 9); sample(0, 10); });
  assert.equal(await p.innerText("#liveRows .frameCount"), "10");
  const slot = p.locator("#liveRows .senderTrace");
  await slot.hover({ position: { x: (await slot.boundingBox()).width * 0.98, y: 15 } });
  assert.match(await slot.getAttribute("title"), /10 in the trailing 60 s/);
  await p.evaluate(() => sample(0, 11));
  assert.match(await slot.getAttribute("title"), /11 in the trailing 60 s/, "A stationary pointer keeps a live reading");
  // Capture the actual drawing coordinates across an idle gap and
  // uneven updates, including a new dot and a ten-second refresh.
  assert(await plot.evaluate(async canvas => {
    const g = canvas.getContext("2d"), arc = g.arc;
    let x;
    g.arc = function(cx, cy, ...args) {
      if (cy === 29 && (x == null || cx < x)) x = cx;
      return arc.call(this, cx, cy, ...args);
    };
    const frame = () => new Promise(requestAnimationFrame);
    try {
      const start = await frame();
      const first = x;
      let prev = x;
      const speed = (canvas.getBoundingClientRect().width - 6) / 300000;
      for (;;) {
        x = null;
        const time = await frame();
        if (x == null || x >= prev || Math.abs(first - x - (time - start) * speed) > 0.01) return false;
        prev = x;
        if (time - start >= 1250) break;
      }
      const refresh = document.querySelector("#liveInterval");
      refresh.value = "10000";
      x = null;
      refresh.onchange();
      if (Math.abs(x - prev) > 0.01) return false;
      // Deliver delayed snapshots at one instant, then advance by ten seconds.
      const timeline = document.timeline;
      const at = timeline.currentTime;
      try {
        for (const [ms, age, gap, delta] of [[500, 10, 0, 0], [1000, 0, 11, 0],
            [1250, 0, 11, 0], [11250, 10, 11, 10000]]) {
          Object.defineProperty(timeline, "currentTime", { configurable: true, value: at + delta });
          x = null;
          sample(ms, 11, gap, age);
          if (x == null || Math.abs(x - prev + delta * speed) > 0.03) return false;
        }
      } finally {
        delete timeline.currentTime;
      }
      return true;
    } finally {
      g.arc = arc;
    }
  }), "A retained dot scrolls at a constant speed across uneven snapshots");
  await p.evaluate(() => sample(13500, 10, 0, 59));
  assert.deepEqual(await dots(), [241]);
  await p.evaluate(() => sample(14000, 10, 0, 60));
  assert.deepEqual(await dots(), [240], "A flat total does not hide a bucket change");
  assert.equal(await plot.evaluate(c => c.closest(".heard").traceData.rolling[0]), 0);
  const edges = await plot.evaluate(canvas => {
    const g = canvas.getContext("2d"), arc = g.arc;
    let opacity;
    g.arc = function(x, y, ...args) {
      if (y === 29) opacity = this.globalAlpha;
      return arc.call(this, x, y, ...args);
    };
    try {
      sample(15000, 3, 0, 59, null);
    } finally {
      g.arc = arc;
    }
    sample(300750, 3, 0, 300);
    const slot = canvas.closest(".senderTrace");
    const box = slot.getBoundingClientRect();
    senderPointerX = box.right - 3 - (300 + senderElapsed) * (box.width - 6) / 300;
    senderReading(slot);
    const hover = slot.title;
    const row = canvas.closest(".heard");
    sample(300750, 900, 0, 0);
    const tip = row.tip;
    freeze();
    paintNow();
    return { opacity, hover, jump: row.tip - tip };
  });
  assert.deepEqual(edges, {
    opacity: 1, hover: "300 s ago · 3 frames captured · 3 in the trailing 60 s", jump: 0,
  });
  await p.evaluate(() => resume());
  assert(await p.evaluate(() => {
    // Replay a slowly draining queue, then a clock step. Server time and
    // packet arrival time are independently controlled in this replay.
    const timeline = document.timeline;
    const start = timeline.currentTime;
    let time = start;
    Object.defineProperty(timeline, "currentTime", { configurable: true, get: () => time });
    try {
      stream.onerror();
      sample(10000, 9, 0, 10, 0);
      let previous = 10;
      for (let i = 1; i <= 48; i++) {
        time = start + 3000 + i * 187.5;
        const age = 10 + Math.floor(i / 4);
        sample(10000 + i * 250, 9, 0, age, i * 250);
        const position = age + senderElapsed;
        if (position <= previous || Math.abs(position - (10 + (time - start) / 1000)) > 0.02) return false;
        previous = position;
      }
      // Keep the same capture as wall time steps in both directions.
      for (const [ms, stamp] of [[42500, 12250], [20500, 12500]]) {
        time += 250;
        sample(ms, 9, 0, 22, stamp);
        if (Math.abs(22 + senderElapsed - previous - 0.25) > 0.02) return false;
        previous = 22 + senderElapsed;
      }
      // Buffered startup can span frames. A suspended browser can also
      // fall minutes behind even though the stream stays connected.
      stream.onerror();
      sample(0, 9, 0, 1);
      for (const stamp of [10000, 20000, 620000]) {
        time += 20;
        sample(stamp, 9, 0, 1);
        if (Math.abs(senderElapsed) > 0.01) return false;
        time += 20;
        drawSenderPlots();
        if (senderElapsed <= 0) return false;
      }
      stream.onerror();
      // An older server returns elapsed whole seconds and only one minute.
      // Its snapshots cannot support clock-second interpolation.
      for (const ms of [10750, 11000, 11250]) {
        time += 250;
        sample(ms, 9, 0, Math.floor((ms - 5250) / 1000), null);
        const row = document.querySelector("#liveRows .heard");
        if (senderElapsed !== 0 || row.drawnAt != null || row.traceData.rolling ||
            row.traceData.dots[0][0] !== (ms === 11250 ? 6 : 5) ||
            !row.getAttribute("aria-label").includes("9 frames in 60 seconds") ||
            !$("liveTotal").textContent.includes("9 frames in 60 s") ||
            !$("liveSpan").textContent.includes("60 s")) return false;
      }
      sample(12000, 9, 0, 7);
      if (!$("liveSpan").textContent.includes("5 min") || $("liveRows").firstElementChild.drawnAt == null) return false;
    } finally {
      delete timeline.currentTime;
    }
    stream.onerror();
    sample(1750, 9, 0, 0);
    sample(11750, 9, 0, 0);
    if (Math.abs(senderElapsed - 0.75) > 0.01) return false;
    const slot = document.querySelector("#liveRows .senderTrace");
    senderPointerX = slot.getBoundingClientRect().right - 3;
    senderReading(slot);
    if (!slot.title.includes("Latest reading · 9 frames captured")) return false;
    const elapsed = senderElapsed;
    freeze();
    return senderElapsed === elapsed;
  }), "A draining backlog keeps moving, clock changes and grouped reconnects align the tip, and pause holds it");
  assert.equal(await plot.evaluate(c => c.closest(".heard").drawnAt), null);
  assert.deepEqual(await dots(), [300]);
  // Expanding can resize the graph without changing the list's outer box.
  await p.setViewportSize({ width: 960, height: 900 });
  const frozenTip = await plot.evaluate(c => c.closest(".heard").tip);
  for (const expanded of [true, false]) {
    await p.click("#liveFocus");
    const size = await plot.evaluate(async c => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return [c.width, Math.round(c.getBoundingClientRect().width * Math.max(2, devicePixelRatio))];
    });
    assert.equal(size[0], size[1], expanded ? "Expanded paused trace" : "Collapsed paused trace");
    assert.equal(await plot.evaluate(c => c.closest(".heard").tip), frozenTip);
  }
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.evaluate(() => resume());
  await p.evaluate(() => { sample(15000, 9, 0, 12); sample(16000, 9, 10, 13); });
  assert.equal(await plot.evaluate(c => c.closest(".heard").drawnAt), null);
  assert.deepEqual(await dots(), [277, 287]);
  assert.equal(await p.innerText("#liveRows .frameCount"), "18");
  await p.evaluate(() => sample(61000, 9));
  assert.deepEqual(await dots(), [229], "A quiet sender retains captures older than a minute");
  assert.equal(await p.innerText("#liveRows .frameCount"), "9");
  await p.evaluate(() => sample(300000, 0));
  assert.deepEqual(await dots(), []);
  assert(await plot.evaluate(canvas => {
    const button = canvas.closest(".heard");
    button.traceData = senderTrace({ history: [[10, 5]] });
    senderPlot(button, null);
    const g = canvas.getContext("2d");
    const y = Math.floor(17 * canvas.height / 34);
    return !g.getImageData(0, 0, Math.floor(canvas.width * 0.94), y).data.some(Boolean);
  }), "The trace is flat before a sparse burst");
  assert(await p.evaluate(() => {
    const { points } = senderTrace({ history: [[41, 20], [102, 20]] });
    return points.some(([age, y]) => age === 42 && y === 20);
  }), "A one-second dip stays visible");
});

test("Monitor sizing, paging, focus, responsive layout, saved settings and playback", async (t) => {
  const p = await newPage(t);
  await p.route(/\/api\/(status|frames)\?/, async (route) => {
    const r = await route.fetch({
      url: route.request().url().replace("demo=false", "demo=true"),
    });
    const data = await r.json();
    if (data.receivers) {
      data.receivers.forEach((rx, i) => {
        rx.name = "Receiver " + String.fromCharCode(65 + i);
        rx.address = "192.0.2." + (i + 1) + ":1234";
      });
      data.health.forEach((h) => (h.connected = true));
    }
    return route.fulfill({ json: data });
  });
  await p.addInitScript(() => {
    const names = [
      "Studio north",
      "Kitchen speaker",
      "Hallway motion",
      "Living room TV",
      "Garden office",
      "Window contact",
      "Reading light",
      "Bedroom climate",
      "Desk headphones",
      "Lounge",
      "Dining room",
      "Entry sensor",
    ];
    const now = Date.now(),
      labels = {};
    const senders = Array.from({ length: 124 }, (_, i) => {
      const wifi = ["ap", "client", null, "client", "ap", null][i % 6];
      const channel = wifi ? [1, 6, 11][i % 3] : i % 4 ? 15 : 0;
      const id =
        !wifi && channel
          ? "1234/" + (4096 + i).toString(16).toUpperCase()
          : "02:00:00:00:00:" + i.toString(16).padStart(2, "0").toUpperCase();
      if (names[i] && i !== 9) labels[(wifi || channel) + "-" + id] = names[i];
      const count = Math.floor(1200 / (1 + i * 0.29));
      return {
        id,
        channel,
        wifi,
        mhz: wifi ? 2407 + channel * 5 : channel ? 2425 : 2402,
        count,
        data: count,
        retries: 0,
        beacons: 0,
        last: now - 700 * i,
        history: Array.from({ length: 60 }, (_, sec) => [
          sec,
          (1 + (((i + 7) * (sec + 2) * 31) % 47) / 2) | 0,
        ]).filter(([sec]) => (sec * (i + 5) + i) % 13 < 9 - (i % 7)),
      };
    });
    if (!localStorage.getItem("airtrace.profile.v1"))
      localStorage.setItem("airtrace.senderNames.v1", JSON.stringify(labels));
    window.EventSource = class {
      constructor(url) {
        this.url = url;
        const bins = [1090, 820].map((n, k) =>
          Array.from({ length: n }, (_, i) =>
            Math.round(
              -88 +
                Math.sin(i * 113) * 4 +
                Math.cos(i * 5.2) * 2 +
                Math.pow(Math.sin(i / 145 + k * 0.1), 8) * 23 +
                Math.pow(Math.cos(i / 70), 60) * 15,
            ),
          ),
        );
        const radios = bins.map((_, i) => ({
          receiver: "Receiver " + (i ? "B" : "A"),
          enabled: true,
          connected: true,
          scanning: true,
          start: now,
        }));
        window.emit = (n = 124) =>
          this.onmessage({
            data: JSON.stringify({
              now,
              monotonic_ms: now,
              bins,
              radios,
              senders: senders.slice(0, n),
            }),
          });
        this.timer = setInterval(() => window.emit(), 1000);
      }
      close() {
        clearInterval(this.timer);
      }
    };
  });
  await p.goto(url, { waitUntil: "domcontentloaded" });
  await p.waitForSelector("#liveRows .heard");
  const rows = p.locator("#liveRows .heard");
  async function aligned() {
    await p.waitForFunction(() => {
      const bottom = (selector) =>
        document.querySelector(selector).getBoundingClientRect().bottom;
      return (
        Math.abs(bottom("#instruments .chart:last-child") - bottom("#airNow")) <
          1 &&
        [...document.querySelectorAll("#instruments canvas")].every(
          (el) =>
            el.clientHeight >= 160 &&
            el.height === Math.floor(el.clientHeight * devicePixelRatio),
        )
      );
    });
  }
  assert.equal(await p.locator("#range option").count(), 149);
  assert(await p.isVisible(".tools #liveInterval"));
  assert.equal(await p.inputValue("#liveInterval"), "250");
  assert.equal(await p.evaluate(() => stream.url), "/api/live?interval_ms=250&activity_s=300");
  assert.match(await p.innerText("#liveTotal"), /124 senders in 5 min .* in 300 s/);
  assert.deepEqual(
    await p.evaluate(() => {
      const quiet = progress.senders.slice(0, 2).map((r, i) => ({
        ...r,
        count: 0,
        history: [],
        last: progress.now - (i ? 65_000 : 220_000),
      }));
      return rankLive(quiet, null).list.map((r) => progress.now - r.last);
    }),
    [65_000, 220_000],
  );
  for (const [type, color] of [
    ["ble", "rgb(138, 186, 255)"],
    ["zigbee", "rgb(255, 104, 101)"],
    ["wifi", "rgb(83, 228, 195)"],
  ]) {
    for (const selector of [
      `.heard.${type} .protocol`,
      `#summary .${type} > span:first-child`,
      `#channelGuide .${type} > span`,
    ]) {
      assert.equal(
        await p.locator(selector).first().evaluate((el) => getComputedStyle(el).color),
        color,
        selector,
      );
    }
    assert.equal(
      await p.locator(`#summary .${type} .line b`).first().evaluate(
        (el) => getComputedStyle(el).backgroundColor,
      ),
      color,
      `${type} activity bar`,
    );
  }
  assert.match(await rows.nth(8).innerText(), /Bluetooth LE · Ch 37/);
  assert.equal(await p.locator("#channelGuide .ble button").count(), 3);
  assert(await p.isHidden("#wifiWidth"));
  for (const [key, fc] of [
    ["wifi6", 2437],
    ["zigbee15", 2425],
    ["zigbee25", 2475],
    ["ble38", 2426],
  ]) {
    const item = p.locator(`#summary [data-range="${key}"]`);
    assert.equal(await item.getAttribute("data-fc"), String(fc));
    await item.locator(".line").click();
    assert.equal(await p.inputValue("#range"), key);
    await p.click(`#channelGuide [data-range="${key}"]`);
    assert.equal(await p.inputValue("#range"), "0");
  }
  await p.selectOption("#range", "ble11");
  assert.deepEqual(await p.evaluate(() => span()), [460, 660]);
  await p.selectOption("#range", "ble37");
  assert.deepEqual(await p.evaluate(() => span()), [0, 140]);
  await p.click("#channelGuide [data-range=zigbee11]");
  assert.equal(await p.inputValue("#range"), "zigbee11");
  await p.click("[data-page=channels]");
  assert(await p.isHidden("#liveInterval"));
  await p.selectOption("#protocol", "Bluetooth LE");
  assert(await p.isHidden("#wifiWidth"));
  await p.focus("#channelsList [data-fc='2480']");
  await p.keyboard.down("Space");
  await p.evaluate(() => {
    const previous = info.busy;
    info.busy = 70;
    render();
    info.busy = previous;
  });
  assert.equal(await p.evaluate(() => document.activeElement.dataset.fc), "2480");
  await p.keyboard.up("Space");
  assert.equal(await p.inputValue("#range"), "ble39");
  assert(await p.isHidden("#wifiWidth"));
  assert(await p.isHidden("#wifiWindow"));
  await p.click("#channelGuide [data-range=zigbee26]");
  assert.equal(await p.inputValue("#range"), "zigbee26");
  await p.selectOption("#range", "wifi13");
  await p.click('#wifiWidth [value="5"]');
  assert.deepEqual(await p.evaluate(() => span()), [1390, 1490]);
  await p.evaluate(() => window.scrollTo(0, 0));
  const widths = [1440, 1280, 1080, 1024, 1000, 820, 620, 390, 320];
  for (const width of widths) {
    await p.setViewportSize({ width, height: 900 });
    await p.waitForTimeout(120);
    if (width >= 1000) await aligned();
    const range = await p.locator("#range").boundingBox();
    const refresh = await p.locator("#liveInterval").boundingBox();
    assert(Math.abs(range.y - refresh.y) < 2, "refresh alignment at " + width);
    assert(range.x + range.width <= refresh.x, "refresh overlap at " + width);
    assert(await p.isVisible("#wifiWidth"));
    await p.focus(width <= 910 ? "#pause" : "#range");
    await p.keyboard.press("Tab");
    assert(await p.locator('#wifiWidth [value="5"]').evaluate((b) => b === document.activeElement),
      "width buttons follow the visible toolbar order at " + width);
    if (process.env.MONITOR_SHOTS && [1440, 1080, 390].includes(width))
      await p.screenshot({
        path: "/tmp/airtrace-monitor-" + width + ".png",
        fullPage: width === 390,
      });
    assert(
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      "overflow at " + width,
    );
  }
  await p.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await rows.count(), 12);
  for (const size of ["8", "16", "24", "40", "12"]) {
    await p.selectOption("#liveSize", size);
    await aligned();
  }
  assert(
    await p
      .locator("#liveRows")
      .evaluate((el) => el.scrollHeight === el.clientHeight),
  );
  await p.click("#liveNext");
  assert.match(await p.innerText("#liveRange"), /13–24 of 124/);
  await p.selectOption("#liveSize", "100");
  assert.equal(await rows.count(), 100);
  await aligned();
  await p.locator("#liveRows").evaluate((el) => (el.scrollTop = 720));
  await p.evaluate(() => window.scrollTo(0, 1200));
  assert(
    await p
      .locator("#liveNext")
      .evaluate((el) => el.getBoundingClientRect().top >= 0),
  );
  await p.click("#liveNext");
  assert.equal(await rows.count(), 24);
  assert.equal(await p.locator("#liveRows").evaluate((el) => el.scrollTop), 0);
  assert(
    await rows.first().evaluate((el) => el.getBoundingClientRect().top >= 0),
  );
  await p.evaluate(() => window.emit(4));
  assert.equal(await rows.count(), 4);
  await aligned();
  assert(await p.isDisabled("#liveBack"));
  await p.evaluate(() => window.emit());
  await p.selectOption("#liveSize", "16");
  await p.click("#liveNext");
  await p.selectOption("#liveSort", "name");
  assert(await p.isDisabled("#liveBack"));
  await p.click("#liveFocus");
  assert(await p.isHidden("#spectrum"));
  assert(await p.isVisible("#liveInterval"));
  await p.setViewportSize({ width: 390, height: 900 });
  assert(await p.isHidden("#range"));
  assert(await p.isHidden("#wifiWidth"));
  const refresh = await p.locator("#liveInterval").boundingBox();
  const pause = await p.locator("#pause").boundingBox();
  assert(Math.abs(refresh.y - pause.y) < 2, "expanded mobile toolbar");
  await p.keyboard.press("Escape");
  assert(await p.isVisible("#spectrum"));
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.selectOption("#liveInterval", "2000");
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector(".heard", { timeout: 11000 });
  assert.equal(await p.inputValue("#liveSize"), "16");
  assert.equal(await p.inputValue("#liveInterval"), "2000");
  assert.equal(await selectedWidth(p), "5");
  assert(await p.isHidden("#wifiWidth"));
  assert.equal(await p.evaluate(() => stream.url), "/api/live?interval_ms=2000&activity_s=300");
  assert.equal(await rows.count(), 16);
  await p.click("#liveNext");
  const snapshot = await rows.allInnerTexts();
  await p.click("#pause");
  assert(await p.isHidden("#liveInterval"));
  assert(await p.isVisible("#airNow"));
  assert(await p.isVisible("#waterfall"));
  assert(await p.isVisible("#senderSnapshot"));
  assert.equal(
    await p.innerText("#senderSnapshot"),
    await p.evaluate(() => "Paused at " + dateTime(progress.now)),
  );
  await p.evaluate(() => window.emit(2)); // A queued message from the closed stream.
  await p.click("#prev");
  assert.equal(await p.evaluate(() => {
    const t = cur().t + 845;
    $("date").value = iso(t);
    return $("date").validity.stepMismatch || Date.parse($("date").value) !== t;
  }), false, "History preserves the exact sweep time");
  await p.click("[data-page=channels]");
  await p.click("[data-page=monitor]");
  assert.deepEqual(await rows.allInnerTexts(), snapshot);
  await p.click("#liveBack");
  assert.match(await p.innerText("#liveRange"), /1–16 of 124/);
  await p.selectOption("#liveGroup", "ble");
  assert.equal(await p.locator("#liveRows .heard.ble").count(), 10);
  await p.selectOption("#liveGroup", "all");
  await p.click("#pause");
  await p.evaluate(() => window.emit(2));
  assert(await p.isHidden("#senderSnapshot"));
  assert(await p.isVisible("#liveInterval"));
  assert.equal(await rows.count(), 2);
  await p.click("#liveFocus");
  await p.click("#pause");
  assert(await p.isHidden("#spectrum"));
  assert(await p.isVisible("#senderSnapshot"));
  await p.unrouteAll({ behavior: "wait" });
});

test("Bluetooth Classic and LE distinguish access codes, frames and channel energy", async (t) => {
  const p = await newPage(t);
  await p.goto(url + "?demo#devices");
  await p.waitForSelector("#classicStats");
  assert.match(await p.innerText("#classicStats"), /79\/79 channels sampled .* access codes/);
  assert.match(await p.innerText("#bleStats"), /40\/40 channels sampled .* data frames/);
  await p.click("#classicStats");
  await p.waitForSelector(".btSample");
  assert.match(await p.innerText("#channelHint"), /1 MHz Bluetooth Classic/);
  assert.equal(await p.locator("#channelsList .chan").count(), 79);
  assert.match(await p.locator(".chan").first().innerText(), /2402 MHz/);
  assert.match(await p.locator(".chan").last().innerText(), /2480 MHz/);
  await p.click("#channelsList [data-range=classic0]");
  assert.equal(await p.inputValue("#range"), "classic0");
  assert.equal(await p.textContent("#range option:checked"), "Bluetooth 0 · 2402 MHz");
  assert.equal(await p.textContent("#channelGuide .classic > span"), "Bluetooth");
  assert.equal(await p.getAttribute("#channelGuide [data-range=classic1]", "aria-label"),
    "Bluetooth 1 · 2403 MHz");
  await p.click("#channelGuide [data-range=classic1]");
  assert.equal(await p.inputValue("#range"), "classic1");
  await p.click("[data-page=channels]");
  await p.selectOption("#protocol", "Bluetooth LE");
  assert.equal(await p.locator("#channelsList .chan").count(), 40);
  assert.match(await p.innerText("#bluetoothHint"), /requests/);
});

test("Bluetooth counts refresh while spectrum playback stays paused", async (t) => {
  const p = await pausedDemo(t);
  await p.click("[data-page=channels]");
  await p.selectOption("#protocol", "Bluetooth Classic");
  await p.waitForSelector(".btSample");
  const recorded = await p.evaluate(() => {
    const read = simulation.read;
    simulation.read = (path, options) =>
      path === "talkers" ? { bluetooth: {} } : read(path, options);
    nextBluetooth = 0;
    return cur().t;
  });
  await p.waitForSelector('#bluetoothHint:has-text("No Bluetooth samples")');
  assert.equal(await p.evaluate(() => paused && cur().t), recorded);
  assert.equal(await p.locator(".btSample").first().innerText(), "Unsampled");
});

test("One listener displays both simultaneous Bluetooth frequencies", async (t) => {
  const p = await newPage(t);
  await p.addInitScript(() => {
    window.EventSource = class {
      constructor() {
        const now = Date.now();
        const radios = [{
          receiver: "Receiver A", enabled: true, connected: true, scanning: false,
          tuning: 2404, paired_mhz: 2412, bluetooth_only: true, start: now,
        }];
        this.timer = setInterval(() => this.onmessage({
          data: JSON.stringify({ now, radios, bins: [[]], senders: [] }),
        }), 100);
      }
      close() { clearInterval(this.timer); }
    };
  });
  await p.goto(url);
  await p.waitForFunction(() => document.querySelector("#tuneNow").textContent.includes("2404 + 2412 MHz"));
  assert.match(await p.innerText("#sweepNow"), /Bluetooth 2404 \+ 2412 MHz/);
  assert.equal(await p.evaluate(() => channelLabel(2403, "Receiver A", true)), "Bluetooth 1");
  assert.equal(await p.evaluate(() => channelLabel(2402, "Receiver A", true)), "Bluetooth 0 / BLE 37");
});

test("Bluetooth Classic and LE senders can share an address and have independent labels", async (t) => {
  const p = await newPage(t);
  await p.addInitScript(() => {
    window.EventSource = class {
      constructor() {
        const now = Date.now();
        const sender = {
          id: "02:12:34:56:78:9A", channel: 0, count: 1, last: now, history: [[0, 1]],
        };
        const senders = [{ ...sender, band: "classic", mhz: 2403 }, { ...sender, mhz: 2402 }];
        const radios = [{ receiver: "Receiver A", enabled: true, connected: true, start: now }];
        this.timer = setInterval(() => this.onmessage({
          data: JSON.stringify({ now, radios, bins: [[]], senders }),
        }), 250);
      }
      close() { clearInterval(this.timer); }
    };
  });
  await p.goto(url);
  await p.waitForSelector("#liveRows .heard.classic");
  const rows = p.locator("#liveRows .heard");
  assert.equal(await rows.count(), 2);
  await p.selectOption("#liveGroup", "classic");
  assert.equal(await rows.count(), 1);
  assert.match(await p.textContent("#liveClassic .row b"), /Bluetooth Classic activity/);
  assert.match(await p.textContent("#openClassic"), /Bluetooth Classic discovery/);
  assert.match(await rows.innerText(), /Bluetooth Classic/i);
  await rows.click();
  await p.fill("#newName", "Desk headphones");
  await p.click("#labelForm .primary");
  await p.waitForSelector('#liveRows .heard.classic:has-text("Desk headphones")');
  await p.selectOption("#liveGroup", "ble");
  assert.equal(await rows.count(), 1);
  assert.match(await rows.innerText(), /Bluetooth LE/i);
  assert.doesNotMatch(await rows.innerText(), /Desk headphones/);
  await p.reload();
  await p.selectOption("#liveGroup", "classic");
  await p.waitForSelector('#liveRows .heard.classic:has-text("Desk headphones")');
});

test("Passive discovery shows known addresses and suppresses ambiguous matches", async (t) => {
  const p = await newPage(t);
  const address = "02:12:34:56:78:9A";
  const at = Date.now() - 1000;
  await p.route("**/api/talkers?*", async (route) => {
    const response = await route.fetch();
    const report = await response.json();
    report.classic_known = { [address]: at };
    report.classic_links = { [0x56789a]: [12, at] };
    report.bluetooth = { 2403: { classic: 12, ms: 100 } };
    report.radios = [{receiver: "Receiver A", passive_fhs: 42, tuning: 2402, bluetooth_only: true}];
    await route.fulfill({ json: report });
  });
  await p.goto(url);
  await p.click("[data-page=devices]");
  assert.match(await p.textContent("#classicDiscovery summary"), /Bluetooth Classic discovery/);
  await p.click("#classicDiscovery summary");
  await p.waitForSelector('#classicDevices:has-text("Possible link")');
  assert.match(await p.innerText("#classicDevices"), /02:12:34:56:78:9A/);
  assert.match(await p.innerText("#classicMessage"), /42 on-board/);
  assert.match(await p.textContent("#listener"), /Bluetooth Classic 0 \/ BLE 37 · 2402 MHz/);
  assert.equal(await p.locator("#importClassic").count(), 0);
  assert.equal(await p.evaluate(() => classicDevices({
    classic_known: { "02:12:34:56:78:9A": 1, "02:AA:BB:56:78:9A": 2 },
    classic_links: { [0x56789a]: [12, 3] },
  }, 4).length), 0);
});

test("Known devices shows separate Bluetooth Classic and LE activity for one address", async (t) => {
  const p = await newPage(t);
  await p.goto(url + "#devices");
  await p.waitForFunction(() => counts?.senders);
  const activity = await p.evaluate(() => {
    const id = "02:12:34:56:78:9A";
    saved.Bluetooth = { devices: [{ mac: id, name: "Headphones" }] };
    const sender = { id, channel: 0, ms: 1000, count: 2, last: Date.now(), windows: 1 };
    counts.radios = [{ receiver: "Receiver A", enabled: true, connected: true }];
    counts.senders = [sender, { ...sender, band: "classic", count: 3 }];
    drawTalkers();
    return document.querySelector("#inventory").textContent;
  });
  assert.match(activity, /Bluetooth Classic · 3 frames · 3\.00\/s/);
  assert.match(activity, /BLE · 2 frames · 2\.00\/s/);
});
