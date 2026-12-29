// Run against a local Airtrace instance with Playwright and Chromium.
import { chromium } from "playwright";
import assert from "node:assert/strict";
const url = process.argv[2] || "http://127.0.0.1:18787/";
const browser = await chromium.launch();
try {
  const p = await browser.newPage();
  p.setDefaultTimeout(12000);
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  // Freeze the simulation clock so Wi-Fi sampling windows are repeatable.
  await p.clock.setFixedTime(1781251200000);
  await p.goto(url + "?demo#devices", { waitUntil: "domcontentloaded" });
  await p.waitForSelector(".audioSender");
  assert.deepEqual(await p.locator(".audioSender .speed b").allTextContents(), [
    "366.67",
    "302.00",
  ]);
  assert.equal(await p.locator("#ranking .sender").count(), 18);
  await p.click('#coverageStats [data-group="wifi"]');
  assert.equal(await p.locator("#ranking .sender").count(), 7);
  await p.selectOption("#senderGroup", "ap");
  assert.match(
    await p.innerText("#ranking"),
    /Wi-Fi AP · Ch 6.*5659 data.*6917 beacons.*546 retries/,
  );
  assert.equal(await p.innerText("#ranking .speed b"), "20.96");
  await p.selectOption("#senderGroup", "wifiData");
  assert.deepEqual(await p.locator("#ranking .speed b").allTextContents(), [
    "13.50",
    "9.43",
    "5.68",
    "4.71",
    "2.17",
    "1.30",
    "0.62",
  ]);
  await p.selectOption("#senderGroup", "client");
  assert.equal(await p.locator("#ranking .sender").count(), 4);
  assert.match(await p.innerText("#ranking"), /Wi-Fi client · Ch 6/);
  await p.click('#coverageStats [data-group="audio"]');
  assert.equal(await p.locator("#ranking .sender").count(), 2);
  assert.equal(await p.inputValue("#senderGroup"), "audio");
  await p.click('[data-audio="tx"]');
  assert(await p.evaluate(() => document.activeElement.id === "audioPanel"));
  await p.selectOption("#senderGroup", "ble");
  assert.equal(await p.locator(".audioSender").count(), 0);
  await p.selectOption("#senderGroup", "audio");
  await p.click('#rankStatus [data-status="known"]');
  assert.equal(await p.locator(".audioSender").count(), 2);
  await p.evaluate(() => {
    nextReport = Infinity;
    counts.audio = {
      ms: 2500,
      tx: 1000,
      ack: 0,
      at: Date.now() - 50000,
      last_ack: null,
      fresh: false,
    };
    drawTalkers();
  });
  assert.equal(await p.innerText('[data-audio="rx"] .speed b'), "0");
  assert.match(await p.innerText('[data-audio="rx"]'), /stale[\s\S]*None/);
  for (const width of [390, 320]) {
    await p.setViewportSize({ width, height: 860 });
    assert((await p.evaluate(() => document.body.scrollWidth)) <= width);
  }
  await p.evaluate(() => sessionStorage.setItem("airtrace.demo.streamer", "on"));
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector(".audioSender");
  assert.equal(await p.locator(".audioSender .addressMask").count(), 0);
  assert.equal(await p.locator(".audioSender").count(), 2);
  await p.selectOption("#senderGroup", "wifi");
  assert.equal(await p.locator("#ranking .addressMask").count(), 7);
  assert.doesNotMatch(await p.innerText("#ranking"), /02:00:/);
  await p.addInitScript(() => {
    window.EventSource = class {
      constructor() {
        this.timer = setInterval(() => {
          const now = Date.now();
          this.onmessage?.({
            data: JSON.stringify({
              now,
              start: now,
              scanning: true,
              bins: [[], []],
              senders: [
                {
                  channel: 0,
                  id: "02:00:00:00:00:03",
                  count: 2,
                  last: now,
                  history: [[0, 2]],
                  mhz: 2402,
                },
              ],
              audio: {
                at: now - 2000,
                last_ack: null,
                tx: 740,
                ack: 0,
                ms: 2000,
                fresh: true,
                history: [[2, 740, 0]],
              },
            }),
          });
        }, 250);
      }
      close() {
        clearInterval(this.timer);
      }
    };
  });
  await p.evaluate(() => localStorage.setItem("airtrace.streamer", "on"));
  await p.goto(url, { waitUntil: "domcontentloaded" });
  await p.waitForSelector("#liveRows .audioSender");
  assert.equal(
    await p.locator(".heard.audioSender .protocol").first().evaluate(
      (el) => getComputedStyle(el).color,
    ),
    "rgb(196, 165, 255)",
  );
  assert.equal(await p.locator("#liveRows .heard").count(), 3);
  assert.match(
    await p.innerText("#liveTotal"),
    /2 frames · 740 TX packets · 0 ACKs/,
  );
  assert.match(
    await p.innerText("#liveRows .heard:first-child"),
    /Wireless audio transmitter/,
  );
  await p.selectOption("#liveGroup", "ble");
  assert.equal(await p.locator("#liveRows .audioSender").count(), 0);
  await p.selectOption("#liveGroup", "named");
  assert.equal(await p.locator("#liveRows .audioSender").count(), 2);
  await p.selectOption("#liveGroup", "audio");
  assert.equal(await p.locator("#liveRows .heard").count(), 2);
  assert.equal(await p.locator("#liveRows .addressMask").count(), 0);
  assert.deepEqual(await p.locator("#liveRows .heard").evaluateAll(rows =>
    rows.map(row => row.traceData.dots.length > 0)), [true, false]);
  assert.equal(await p.innerText('#liveRows [data-audio="rx"] .seen'), "None");
  assert((await p.evaluate(() => document.body.scrollWidth)) <= 320);
  await p.click('#liveRows [data-audio="tx"]');
  assert(
    await p.evaluate(
      () => document.activeElement.id === "audioPanel" && page === "devices",
    ),
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS: TX and RX rate ranking, filters, audio link, missing ACKs, stale data, mobile, privacy",
  );
} finally {
  await browser.close();
}
