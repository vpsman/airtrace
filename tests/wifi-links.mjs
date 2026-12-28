// All addresses and connections in this test are fictional.
import { chromium } from "playwright";
import assert from "node:assert/strict";
const url = process.argv[2] || "http://127.0.0.1:18787/";
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const p = await context.newPage();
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
  await p.route("**/api/status?*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), can_discover: true } });
  });
  await p.goto(url + "#devices", { waitUntil: "domcontentloaded" });
  await p.waitForSelector(".sender");
  await p.selectOption("#senderGroup", "wifi");
  const categories = (id) =>
    p.locator("#" + id + " button span").allTextContents();
  await p.selectOption("#senderGroup", "all");
  assert.deepEqual(await categories("rankStatus"), ["2", "4"]);
  await p.click('#rankStatus [data-status="unverified"]');
  assert.equal(await p.locator('#ranking [data-label^="ap-"]').count(), 0);
  await p.selectOption("#senderGroup", "wifi");
  assert.deepEqual(await categories("rankStatus"), ["2", "0", "4"]);
  assert.doesNotMatch(
    await p.innerText("#rankStatus"),
    /Unverified|Other networks/,
  );
  const ap = (i, list = "#ranking") =>
    p.locator(list + ' [data-label="ap-' + addr(i) + '"]');
  assert.match(await ap(1).innerText(), /No client links recorded/);
  // Automatic links work with an empty profile and follow the exact radio
  // across a roam, even when the two APs have the same SSID.
  let discovery = false;
  await p.route("**/api/wifi/roaming", (route) => {
    const request = route.request().postDataJSON();
    if (request.action === "stop") return route.fulfill({ json: { active: false } });
    if (request.action === "start") {
      assert.deepEqual(request.clients, []);
      assert.deepEqual(request.aps, []);
    }
    if (request.action === "discovery") discovery = request.discover;
    return route.fulfill({
      json: {
        active: true, can_discover: true, discover: discovery,
        clients: [], aps: [], windows: 1, names: {}, last: {},
        guests: discovery
          ? { [addr(3)]: { at: Date.now(), ap: addr(2), previous: addr(1) } }
          : {},
      },
    });
  });
  await p.click("#wifiNetworks > summary");
  await p.click("#roamToggle");
  await p.click("#discoverToggle");
  await p.waitForFunction(() => remoteRoaming?.discover && !syncing);
  assert.deepEqual(await categories("rankStatus"), ["2", "1", "3"]);
  assert.match(await ap(2).innerText(), /1 linked client/);
  assert.match(await ap(1).innerText(), /Past clients only/);
  assert.match(await p.textContent("#discoveredRows"), /Previously 02:00:00:00:00:01/);
  assert.equal(await p.evaluate(() => profile.networks.UniFi), undefined);
  // Discovery-only AP edges must survive streamer mode without exposing
  // either radio, the SSID or any address in the inspector or SVG.
  await p.evaluate(() => localStorage.setItem("airtrace.streamer", "on"));
  await p.goto(url + "#topology");
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector("#topGraph .topEdge", { state: "attached" });
  assert.equal(await p.locator("#topGraph .topEdge").count(), 1);
  await p.click("#topInfo .topLink");
  assert.match(await p.innerText("#topInfo"), /Sender \d+/);
  assert.doesNotMatch(await p.innerHTML("#topology"), /02:00:|One SSID/);
  assert.equal(await p.evaluate(() => profile.networks.UniFi), undefined);
  await p.evaluate(() => localStorage.removeItem("airtrace.streamer"));
  await p.goto(url + "#devices");
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForFunction(() => remoteRoaming?.discover && !syncing);
  await p.selectOption("#senderGroup", "wifi");
  await p.click("#wifiNetworks > summary");
  p.once("dialog", dialog => dialog.accept());
  await p.click("#roamToggle");
  await p.waitForFunction(() => !remoteRoaming && !syncing);
  await p.click("#wifiNetworks > summary");
  assert.deepEqual(await categories("rankStatus"), ["2", "0", "4"]);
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
  await p.click(`#networkRows button[data-radio="${addr(1)}"]`);
  const createGroup = async (name) => {
    await p.fill("#groupName", name);
    await p.click("#groupSave");
  };
  await createGroup("IoT");
  await createGroup("Phones");
  await createGroup(" iOt ");
  assert.match(await p.textContent("#groupError"), /unique/);
  await createGroup("Ungrouped");
  assert.match(await p.textContent("#groupError"), /reserved/);
  assert.equal(await p.locator("#groupList input:checked").count(), 2);
  await p.click("#groupDone");
  assert.match(await ap(1).innerText(), /IoT · Phones/);
  assert.doesNotMatch(await ap(2).innerText(), /Unknown/);
  assert.deepEqual(await p.evaluate(() => enrolled()), {
    clients: [],
    aps: [],
  });
  await p.selectOption("#senderGroup", { label: "IoT" });
  assert.equal(await p.locator("#ranking .sender").count(), 3);
  assert.equal(await pairs.count(), 2);
  await p.selectOption("#senderGroup", "wifiUngrouped");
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
  const chip = p.locator("#apGroupChips button").filter({ hasText: "IoT" });
  assert.equal(await chip.getAttribute("aria-pressed"), "true");
  await chip.click();
  assert.equal(await chip.getAttribute("aria-pressed"), "false");
  assert.deepEqual(await p.evaluate(() => enrolled()), {
    clients: [],
    aps: [],
  });
  await chip.click();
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
  await p.selectOption("#liveGroup", { label: "Phones" });
  assert.equal(await p.locator("#liveRows .heard").count(), 2);
  await p.selectOption("#liveGroup", "wifiUngrouped");
  assert.equal(await p.locator("#liveRows .heard").count(), 2);
  assert.match(await p.innerText("#liveRows"), /02:00:00:00:00:04/);
  await p.selectOption("#liveGroup", { label: "IoT" });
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
  await p.click("#editApGroups");
  await p.locator("#groupList input").last().check();
  await p.click('[aria-label="Rename Phones"]');
  await p.fill("#groupName", "Phones <test>");
  await p.click("#groupSave");
  assert(await p.locator("#groupEditor").evaluate((el) => el.scrollWidth <= el.clientWidth));
  await p.click("#groupDone");
  await p.click("#cancelLabel");
  await p.selectOption("#liveGroup", { label: "Phones <test>" });
  assert.equal(await p.locator("#liveRows .heard").count(), 4);
  assert.equal(await p.locator("#liveRows test").count(), 0);
  const other = await context.newPage();
  await other.goto(url, { waitUntil: "domcontentloaded" });
  await other.evaluate(() => saveGroups(apGroups().map((g) =>
    g.name === "Phones <test>" ? { ...g, name: "Phones" } : g)));
  await other.close();
  await p.waitForFunction(() =>
    document.querySelector("#liveGroup").selectedOptions[0]?.textContent === "Phones");
  assert.equal(await p.locator("#liveRows .heard").count(), 4);
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector(".heard");
  await p.selectOption("#liveGroup", { label: "Phones" });
  await ap(1, "#liveRows").click();
  await p.click("#editApGroups");
  p.once("dialog", (dialog) => dialog.accept());
  await p.click('[aria-label="Delete Phones"]');
  assert.equal(await p.inputValue("#liveGroup"), "wifi");
  assert.equal(await p.locator("#groupList .groupRow").count(), 1);
  await p.click("#groupDone");
  await p.click("#cancelLabel");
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
