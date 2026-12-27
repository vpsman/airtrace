// All addresses and connections in this test are fictional.
import { chromium } from "playwright";
import assert from "node:assert/strict";
const url = process.argv[2] || "http://127.0.0.1:18787/";
const browser = await chromium.launch();
try {
  const p = await browser.newPage();
  p.setDefaultTimeout(5500);
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  const addr = (n) => "02:00:00:00:00:0" + n;
  const senders = [1, 2, 3, 4, 5, 6].map((n) => ({
    wifi: n < 3 ? "ap" : "client",
    id: addr(n),
    ssid: n < 3 ? "One SSID" : null,
    channel: 6,
    mhz: 2437,
    count: 5,
    data: 5,
    beacons: 0,
    retries: 0,
    windows: 1,
    ms: 400,
    last: Date.now(),
    history: [[0, 5]],
  }));
  await p.addInitScript((senders) => {
    window.EventSource = class {
      constructor() {
        this.t = setInterval(
          () =>
            this.onmessage?.({
              data: JSON.stringify({
                now: Date.now(),
                bins: [[], []],
                senders,
              }),
            }),
          250,
        );
      }
      close() {
        clearInterval(this.t);
      }
    };
  }, senders);
  await p.route("**/api/talkers?*", (r) =>
    r.fulfill({
      json: {
        receiver: "A",
        coverage: {},
        wifi: { coverage: { 6: 400 }, dropped: 0 },
        senders,
      },
    }),
  );
  await p.goto(url + "#devices", { waitUntil: "domcontentloaded" });
  await p.waitForSelector(".sender");
  await p.selectOption("#senderGroup", "wifi");
  const categories = (id) =>
    p.locator("#" + id + " button span").allTextContents();
  assert.deepEqual(await categories("rankStatus"), ["2", "0", "4"]);
  assert.doesNotMatch(
    await p.innerText("#rankStatus"),
    /Unverified|Other networks/,
  );
  const ap = (i, list = "#ranking") =>
    p.locator(list + ' [data-label="ap-' + addr(i) + '"]');
  assert.match(await ap(1).innerText(), /No client links recorded/);
  await p.click("#matchDevices");
  const file = p.waitForEvent("filechooser");
  await p.click("#linkUnverified");
  await (
    await file
  ).setFiles({
    name: "links.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      [
        "MAC Address,BSSID,SSID,Status,Last Seen",
        addr(3) + "," + addr(1) + ",One SSID,Connected,2025-03-01T10:00:00Z",
        addr(4) + "," + addr(1) + ",One SSID,Connected,2025-03-01T10:10:00Z",
        addr(5) + "," + addr(1) + ",One SSID,Disconnected,2025-03-01T10:15:00Z",
        addr(6) + ",,One SSID,Connected,2025-03-01T10:25:00Z",
      ].join("\n"),
    ),
  });
  await p.waitForFunction(
    () => saved.UniFi?.links?.["02:00:00:00:00:03"]?.unverified,
  );
  assert.deepEqual(await p.evaluate(() => enrolled()), {
    clients: [],
    aps: [],
  });
  assert.equal(await p.locator("#ranking .sender").count(), 6);
  assert.deepEqual(await categories("rankStatus"), ["2", "2", "2"]);
  await p.click('#rankStatus [data-status="unlinked"]');
  assert.equal(await p.locator("#ranking .sender").count(), 2);
  assert.match(await p.innerText("#ranking"), /Disconnected/);
  assert.doesNotMatch(
    await p.innerText("#ranking"),
    /Unverified Wi-Fi|Other networks/,
  );
  await p.click('#rankStatus [data-status="unlinked"]');
  assert.equal(await p.locator("#ranking .sender").count(), 6);
  assert.match(await ap(1).innerText(), /2 linked clients/);
  assert.match(await ap(2).innerText(), /No client links recorded/);
  await p.selectOption("#senderGroup", "wifiLinked");
  assert.equal(await p.locator("#ranking .sender").count(), 3);
  const pairs = p.locator("#pairRows .pairRow");
  assert.equal(await pairs.count(), 2);
  assert.deepEqual(await pairs.first().locator("b").allTextContents(), [
    addr(4),
    addr(1),
  ]);
  assert.match(await pairs.first().textContent(), /Unverified import/);
  await p.selectOption("#senderGroup", "wifi");
  await p.locator("#wifiNetworks > summary").click();
  await p.locator("#networkRows > details > summary").first().click();
  await p.check(`[data-radio="${addr(1)}"]`);
  assert.deepEqual(await p.evaluate(() => enrolled()), {
    clients: [],
    aps: [],
  });
  await p.selectOption("#senderGroup", "wifiHome");
  assert.equal(await p.locator("#ranking .sender").count(), 3);
  assert.equal(await pairs.count(), 2);
  await p.selectOption("#senderGroup", "wifiOther");
  assert.equal(await p.locator("#ranking .sender").count(), 1);
  assert.equal(await pairs.count(), 0);
  await p.selectOption("#senderGroup", "wifiLinked");
  await ap(1).click();
  assert.deepEqual(
    await p.locator("#apClients .apPeer strong").allTextContents(),
    [addr(4), addr(3), addr(5)],
  );
  assert.match(await p.innerText("#apClients"), /Disconnected/);
  await p.click("#cancelLabel");
  await p.click("[data-page=monitor]");
  await p.selectOption("#liveGroup", "wifi");
  await p.waitForSelector(".heard");
  assert.deepEqual(await categories("liveStatus"), ["2", "2", "2"]);
  await p.click('#liveStatus [data-status="linked"]');
  assert.equal(await p.locator("#liveRows .heard").count(), 2);
  await p.selectOption("#liveGroup", "wifiLinked");
  assert.equal(await p.locator("#liveRows .heard").count(), 3);
  assert.match(await ap(1, "#liveRows").innerText(), /2 linked clients/);
  const link = p.locator(
    `#liveRows [data-label="client-${addr(4)}"] .summaryLine`,
  );
  assert((await link.innerText()).startsWith("→ " + addr(1)));
  await ap(1, "#liveRows").click();
  assert(await p.isChecked("#myApToggle"));
  await p.uncheck("#myApToggle");
  assert.deepEqual(await p.evaluate(() => enrolled()), {
    clients: [],
    aps: [],
  });
  await p.check("#myApToggle");
  await p.evaluate(() => {
    const net = saved.UniFi,
      links = { ...net.links },
      mac = "02:00:00:00:00:04";
    links[mac] = {
      ...links[mac],
      bssid: "02:00:00:00:00:02",
      previous: links[mac].bssid,
      at: Date.now(),
    };
    updateProfile({ networks: { ...saved, UniFi: { ...net, links } } });
  });
  assert.match(await p.innerText("#apClients"), /Last linked here\s+1/);
  assert.match(await p.innerText("#apClients"), /Moved to 02:00:00:00:00:02/);
  await p.waitForFunction(() =>
    document
      .querySelector('[data-label="client-02:00:00:00:00:04"] .summaryLine')
      ?.textContent.startsWith("→ 02:00:00:00:00:02"),
  );
  await p.click("#cancelLabel");
  await p.selectOption("#liveGroup", "wifiOther");
  assert.equal(await p.locator("#liveRows .heard").count(), 2);
  assert.match(await p.innerText("#liveRows"), /02:00:00:00:00:04/);
  await p.selectOption("#liveGroup", "wifiHome");
  assert.equal(await p.locator("#liveRows .heard").count(), 2);
  assert.doesNotMatch(await p.innerText("#liveRows"), /02:00:00:00:00:04/);
  await p.selectOption("#liveGroup", "wifiLinked");
  await p.setViewportSize({ width: 360, height: 800 });
  await ap(2, "#liveRows").click();
  assert.equal(await p.locator("#apClients .apPeer").count(), 1);
  assert(
    await p
      .locator("#labelSender")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  );
  await p.evaluate(() => localStorage.setItem("airtrace.streamer", "on"));
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector(".heard");
  assert.doesNotMatch(
    await p.content(),
    /02:00:00:00:00:0|One SSID|2 linked clients/,
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS reverse links, exact AP, unnamed clients, offline, roaming, isolation and privacy",
  );
} finally {
  await browser.close();
}
