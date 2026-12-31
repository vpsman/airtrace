// Exercise import, matching, backups and masking with fictional senders only.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const url = process.argv[2] || "http://127.0.0.1:18787/";
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const p = await context.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.setDefaultTimeout(6500);
  const senders = ["client", "ap"].map((wifi, i) => ({
    wifi,
    ssid: wifi === "ap" ? "Private <network>" : null,
    id: "02:00:00:00:00:0" + (i + 1),
    channel: 12,
    mhz: 2467,
    count: 5,
    data: 5,
    beacons: 0,
    retries: 0,
    ms: 400,
    windows: 1,
    last: Date.now(),
    history: [[0, 5]],
  }));
  await p.addInitScript((senders) => {
    window.EventSource = class {
      constructor() {
        this.timer = setInterval(
          () =>
            this.onmessage?.({
              data: JSON.stringify({
                now: Date.now(),
                start: Date.now(),
                scanning: true,
                bins: [[], []],
                receiver: "A",
                senders,
              }),
            }),
          250,
        );
      }
      close() {
        clearInterval(this.timer);
      }
    };
  }, senders);
  await p.route("**/api/talkers?*", (r) =>
    r.fulfill({
      json: {
        receiver: "A",
        coverage: {},
        wifi: { coverage: { 12: 400 }, dropped: 7 },
        senders,
      },
    }),
  );
  await p.goto(url + "#devices", { waitUntil: "domcontentloaded" });
  await p.waitForSelector(".sender");
  await p.selectOption("#senderGroup", "wifi");
  assert.match(await p.innerText("#ranking"), /Private <network>/);
  await p.click("#wifiNetworks > summary");
  await p.click("#networkRows summary");
  assert.match(await p.textContent("#networkRows"), /Ungrouped/);
  await p.selectOption("#senderGroup", "wifiUngrouped");
  assert.equal(await p.locator("#ranking .sender").count(), 1);
  await p.selectOption("#senderGroup", "wifi");
  await p.click("#networkRows button[data-radio]");
  await p.fill("#groupName", "IoT");
  await p.click("#groupSave");
  await p.click("#groupDone");
  assert.deepEqual(await p.evaluate(() => enrolled().aps), []);
  await p.selectOption("#senderGroup", { label: "IoT" });
  assert.equal(await p.locator("#ranking .sender").count(), 1);
  await p.selectOption("#senderGroup", "wifi");
  await p.click("#matchDevices");
  assert(await p.locator("#wifiExport").evaluate((el) => el.open));
  const unifiClear = p.locator(".network:has(#channelUniFi) .clear");
  assert.equal(await unifiClear.getAttribute("aria-describedby"), "unifiRetention");
  assert(await p.isVisible("#unifiRetention"));
  assert.match(await p.innerText("#unifiRetention"), /clearing UniFi.*deletes all private client upload history/);
  await p.fill(
    "#wifiPaste",
    'Type\tName\tIP Address\tMAC Address\nWiFi\tLiving, "Room"\t192.0.2.40\t02:00:00:00:00:01\nWiFi\t=SUM(2)\t192.0.2.41\t02:00:00:00:00:04',
  );
  assert.match(await p.innerText("#wifiPreview"), /2 named clients/);
  const down = p.waitForEvent("download");
  await p.click("#wifiDownload");
  const file = await down;
  assert.equal(file.suggestedFilename(), "unifi-clients.csv");
  const csv = await readFile(await file.path(), "utf8");
  assert.equal(
    csv,
    '\uFEFFMAC Address,Name\r\n02:00:00:00:00:01,"Living, ""Room"""\r\n02:00:00:00:00:04,"\'=SUM(2)"\r\n',
  );
  assert.equal(await p.evaluate(() => saved.UniFi), undefined);
  await p.fill(
    "#wifiPaste",
    "\t\n\nKitchen speaker 00:01\n\t\n02:00:00:00:00:01\n\t\nDesk 00:04\n\t\n02:00:00:00:00:04",
  );
  assert.equal(await p.inputValue("#wifiName0"), "Kitchen speaker");
  assert.equal(await p.inputValue("#wifiName1"), "Desk");
  // The clipboard repeats aliases without a suffix and may end mid-row.
  // Use fictional addresses in the packaged test fixture.
  await p.fill(
    "#wifiPaste",
    "\t\n\nPlug 00:01\n\t\n02:00:00:00:00:01\n\t\n\nSwitch 00:02\n\t\n02:00:00:00:00:02\n\t\n\nRemote 00:03\n\t\n02:00:00:00:00:03\nOffice charger\n\t\n\nOffice charger\n\t\n02:00:00:00:00:04\n\t\n\nScreen 00:05\n\t\n02:00:00:00:00:05\n\t\n\nUnfinished 00:06",
  );
  assert.match(
    await p.innerText("#wifiPreview"),
    /5 named clients · 1 missing MAC/,
  );
  assert.deepEqual(
    await p
      .locator("#wifiReview input")
      .evaluateAll((nodes) => nodes.map((el) => el.value)),
    ["Plug", "Switch", "Remote", "Office charger", "Screen"],
  );
  await p.fill("#wifiName3", "Desk charger");
  await p.fill("#wifiName0", "");
  assert.match(
    await p.innerText("#wifiPreview"),
    /4 named clients · 1 unnamed/,
  );
  const edited = p.waitForEvent("download");
  await p.click("#wifiDownload");
  const editedCsv = await readFile(await (await edited).path(), "utf8");
  assert.match(editedCsv, /02:00:00:00:00:04,"Desk charger"/);
  assert.doesNotMatch(editedCsv, /Unfinished|Plug|Office charger/);
  await p.fill(
    "#wifiPaste",
    "Wi-Fi\n-54 dBm\nSwitch 00:01\nOther text\n02:00:00:00:00:01\nWi-Fi\nPhone\nUnknown field\n02:00:00:00:00:04\nScreen 00:05\n02:00:00:00:00:05",
  );
  assert.equal(await p.inputValue("#wifiName0"), "Switch");
  assert.equal(await p.inputValue("#wifiName1"), "");
  assert.equal(await p.inputValue("#wifiName2"), "Screen");
  await p.fill("#wifiPaste", "\tDesk 12:34\n\t02:00:00:00:00:04");
  assert.equal(await p.inputValue("#wifiName0"), "Desk 12:34");
  await p.fill("#wifiPaste", "\tDesk\n\t02:00:00:00:00:04\nMissing MAC");
  assert(await p.isDisabled("#wifiSave"));
  await p.fill("#wifiPaste", "02:00:00:00:00:01\nKitchen speaker");
  await p.fill("#wifiName0", "Kitchen speaker edited");
  await p.click("#wifiSave");
  assert.match(await p.innerText("#ranking"), /Kitchen speaker edited/);
  await p.fill("#wifiPaste", "Kitchen\t02:00:00:00:00:01");
  assert.equal(await p.inputValue("#wifiName0"), "Kitchen");
  await p.fill("#wifiPaste", "Not a device list");
  assert(await p.isDisabled("#wifiSave"));
  await p.click("#wifiReset");
  async function upload(input) {
    const chooser = p.waitForEvent("filechooser");
    await p
      .locator(".network")
      .filter({ hasText: "UniFi" })
      .locator(".upload")
      .click();
    await (
      await chooser
    ).setFiles({
      name: "devices.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(input),
    });
  }
  await upload(
    '\uFEFF"MAC Address","IP Address",Hostname,"Local DNS Record","Lease Type",Name,"Expiration Time"\r\n02-00-00-00-00-01,192.0.2.9,speaker,,,,""\r\n02:00:00:00:00:04,,,,,"Office, ""TV""",\r\nff:ff:ff:ff:ff:ff,,,,,Ignored,',
  );
  await p.waitForFunction(() =>
    document.querySelector("#importStatus").textContent.includes("1 skipped"),
  );
  assert.match(await p.innerText("#ranking"), /speaker/);
  assert.match(await p.innerText("#inventory"), /Office, "TV"/);
  await upload("BSSID,Name\n0200.0000.0002,Hall AP");
  await p.waitForFunction(() =>
    document.querySelector("#ranking").textContent.includes("Hall AP"),
  );
  assert.match(await p.innerText("#matchStats"), /UniFi\s*2 matched/);
  assert(
    await p.evaluate(() => {
      const net = Profiles.validate(JSON.parse(JSON.stringify(profile)))
        .networks.UniFi;
      const list = UniFi.parse(
        JSON.stringify({
          data: [
            {
              macAddress: "020000000001",
              name: "Music",
              type: "WIRELESS",
              bssid: "020000000002",
            },
            { macAddress: "020000000006", name: "Printer", type: "WIRED" },
          ],
        }),
      );
      const updated = Profiles.merge(net, { devices: list.devices });
      return (
        !JSON.stringify(net).includes("192.0.2.9") &&
        net.devices.length === 3 &&
        updated.devices.length === 3 &&
        updated.devices[0].name === "Music" &&
        !lookup({ wifi: "client", id: "02:00:00:00:00:02" }) &&
        !lookup({ channel: 0, id: "02:00:00:00:00:01" })
      );
    }),
  );
  await upload(
    "Name,MAC Address,SSID,Last Seen\nspeaker,020000000001,Private <network>,2024-01-01T10:00:00Z",
  );
  await p.waitForFunction(
    () =>
      saved.UniFi.links?.["02:00:00:00:00:01"]?.ssid === "Private <network>",
  );
  assert.match(
    await p.innerText("#ranking"),
    /SSID Private <network> · No AP link/,
  );
  assert.match(await p.textContent("#networkRows"), /SSID match only/);
  assert.equal(
    await p.evaluate(
      () =>
        UniFi.connections("MAC Address,SSID\n020000000001,Guest")[
          "02:00:00:00:00:01"
        ].ssid,
    ),
    "Guest",
  );
  await p.setInputFiles("#linkFile", {
    name: "connections.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "MAC Address,AP Name,SSID,BSSID,Last Seen\n02:00:00:00:00:01,UniFi hallway,Private <network>,02:00:00:00:00:02,2025-01-10T11:12:00Z",
    ),
  });
  await p.waitForFunction(() =>
    document.querySelector("#linkMessage").textContent.includes("1 updated"),
  );
  assert.match(await p.innerText("#ranking"), /Last AP · UniFi hallway/);
  assert.equal(await p.locator("#networkRows .linkedClient").count(), 1);
  assert(
    await p.evaluate(() => {
      const links = UniFi.connections(
        [
          "2025-03-02T03:04:05Z CEF:0|Ubiquiti|UniFi Network|9|402|WiFi Client Roamed|1|UNIFIclientMac=02:00:00:00:00:01 UNIFIconnectedToDeviceName=New AP UNIFIwifiName=Private SSID",
          "2025-03-01T03:04:05Z CEF:0|Ubiquiti|UniFi Network|9|400|WiFi Client Connected|1|UNIFIclientMac=02:00:00:00:00:01 UNIFIconnectedToDeviceName=Old AP",
          "2025-03-04T03:04:05Z CEF:0|Ubiquiti|UniFi Network|9|401|WiFi Client Disconnected|1|UNIFIclientMac=02:00:00:00:00:03 UNIFIlastConnectedToDeviceName=Old AP",
        ].join("\n"),
      );
      return (
        links["02:00:00:00:00:01"].ap === "New AP" &&
        links["02:00:00:00:00:03"].disconnected
      );
    }),
  );
  // A rejected start must leave local imports editable and allow a retry.
  await p.route("**/api/wifi/roaming", (route) => route.fulfill({ status: 404 }), { times: 1 });
  assert.equal(await p.evaluate(() => manageRoaming("start")), false);
  assert.equal(await p.evaluate(() => ownerValue()), null);
  assert(await p.isEnabled("#roamToggle"));
  const requests = [];
  // Delay the first commit while a different visible tab checks ownership.
  const starting = Promise.withResolvers();
  const allowCommit = Promise.withResolvers();
  let slot = 0;
  let inventory,
    discovery = false;
  let canDiscover = true;
  let disconnected = false;
  const when = Date.now();
  await context.route("**/api/wifi/roaming", async (route) => {
    if (disconnected) return route.fulfill({ status: 503, body: "" });
    const request = route.request();
    requests.push({
      body: request.postDataJSON(),
      header: request.headers()["x-airtrace-roaming"],
    });
    const body = request.postDataJSON();
    if (body.action === "start") {
      starting.resolve();
      await allowCommit.promise;
    }
    if (body.action === "status" && !inventory)
      return route.fulfill({ json: { active: false } });
    if (body.action === "discovery")
      discovery = body.discover;
    if (body.action === "stop")
      return route.fulfill({ json: { active: false } });
    if (body.action === "start" || body.action === "set")
      inventory = { clients: body.clients, aps: body.aps };
    await route.fulfill({
      json: {
        active: true,
        can_discover: canDiscover,
        discover: discovery,
        guests: discovery
          ? { "02:00:00:00:00:09": { at: when, ap: 0, previous: null } }
          : {},
        ...inventory,
        previous: slot ? { 0: 0 } : {},
        sampled: when,
        windows: 1 + slot,
        last: { 0: [when + slot, slot] },
        names: {
          0: [when, "Private <network>"],
          1: [when, "Private <network>"],
        },
      },
    });
  });
  await p.evaluate(() => {
    updateProfile({
      wifiGroups: {
        ...profile.wifiGroups,
        "02:00:00:00:00:03": "home",
        "02:00:00:00:00:05": "other",
      },
    });
    drawTalkers();
  });
  const pollingTab = await context.newPage();
  await pollingTab.goto(url + "#devices", { waitUntil: "domcontentloaded" });
  await pollingTab.waitForSelector(".rx", { state: "attached" });
  await p.bringToFront();
  // Simulate a lost start before the server commits. Expire the local
  // retry guard without waiting ten seconds, then check the inactive poll.
  await p.route("**/api/wifi/roaming", (route) => route.abort(), { times: 1 });
  assert.equal(await p.evaluate(() => manageRoaming("start")), false);
  const pending = await p.evaluate(() => {
    if (!startPending()) throw Error("Missing retry key");
    const key = ownerSession();
    localStorage.setItem(roamKey, "pending:0:" + key);
    return key;
  });
  await p.route("**/api/wifi/roaming", (route) =>
    route.fulfill({ json: { active: false } }), { times: 1 });
  assert(await p.evaluate(() => manageRoaming("status")));
  await p.click("#roamToggle");
  await starting.promise;
  assert.equal(requests[0].body.session, pending);
  await pollingTab.waitForFunction(() => !!roamSession && !syncing);
  assert(await pollingTab.evaluate(() => manageRoaming("status")));
  assert.equal(await pollingTab.evaluate(() => ownerSession()), requests[0].body.session);
  allowCommit.resolve();
  await p.waitForFunction(() => saved.UniFi.links["02:00:00:00:00:01"].radio);
  await pollingTab.waitForFunction(() => !!roamSession && ownerValue() === roamSession && !syncing);
  assert(await pollingTab.evaluate(() => manageRoaming("status")));
  assert(await pollingTab.evaluate(() => remoteRoaming.active));
  // Commit a stop but withhold its reply until the other tab has restarted.
  const stopped = Promise.withResolvers();
  const releaseStop = Promise.withResolvers();
  await pollingTab.route("**/api/wifi/roaming", async (route) => {
    if (route.request().postDataJSON().action !== "stop") return route.fallback();
    inventory = null;
    stopped.resolve();
    await releaseStop.promise;
    await route.fulfill({ json: { active: false } });
  });
  const lateStop = pollingTab.evaluate(() => manageRoaming("stop"));
  await stopped.promise;
  assert(await p.evaluate(() => manageRoaming("status")));
  assert(await p.evaluate(() => manageRoaming("start")));
  const restarted = requests.findLast((r) => r.body.action === "start").body.session;
  releaseStop.resolve();
  await lateStop;
  assert.equal(await p.evaluate(() => ownerValue()), restarted);
  assert.notEqual(restarted, requests[0].body.session);
  // A suspended server cannot confirm a stop. Explain recovery and keep
  // the only key that can manage the existing record once it resumes.
  await pollingTab.route("**/api/wifi/roaming", (route) => route.fulfill({ status: 404 }));
  await pollingTab.reload({ waitUntil: "domcontentloaded" });
  await pollingTab.waitForFunction(() => !syncing && roamError?.message.includes("Enable roaming"));
  await assert.rejects(pollingTab.evaluate(() => stopRoaming()), /Enable roaming/);
  assert.equal(await pollingTab.evaluate(() => ownerValue()), restarted);
  await pollingTab.close();
  assert.equal(requests[0].header, "2");
  assert.equal(requests[0].body.action, "start");
  assert.deepEqual(requests[0].body.clients, [
    "02:00:00:00:00:01",
    "02:00:00:00:00:04",
  ]);
  assert.deepEqual(requests[0].body.aps, [
    "02:00:00:00:00:02",
    "02:00:00:00:00:03",
  ]);
  assert.deepEqual(Object.keys(requests[0].body).sort(), [
    "action",
    "aps",
    "clients",
    "session",
  ]);
  assert.match(await p.innerText("#roamStatus"), /24.7 on server/);
  assert.equal(await p.getAttribute("#roamApply", "aria-describedby"), "applyRetention");
  assert(await p.isVisible("#applyRetention"));
  assert.match(await p.innerText("#applyRetention"), /deletes saved upload totals for clients and APs removed/);
  assert.equal(discovery, false);
  await p.click("#discoverToggle");
  await p.waitForFunction(() => remoteRoaming.discover && !syncing);
  assert.match(await p.textContent("#discoveredRows"), /02:00:00:00:00:09/);
  disconnected = true;
  assert.equal(await p.evaluate(() => manageRoaming("status")), false);
  assert.equal(await p.textContent("#discoveredRows"), "");
  assert.match(await p.textContent("#discoveryStatus"), /unavailable/);
  disconnected = false;
  assert(await p.evaluate(() => manageRoaming("status")));
  assert.match(await p.textContent("#ranking"), /2 linked clients/);
  assert(
    await p.evaluate(
      () =>
        !JSON.stringify(profile).includes("02:00:00:00:00:09") &&
        !enrolled().clients.includes("02:00:00:00:00:09"),
    ),
  );
  // A session can have a newer server inventory than its browser backup.
  assert.deepEqual(
    await p.evaluate(() => {
      const previous = saved;
      saved = {};
      linkView = null;
      try {
        const links = wifiLinks();
        return [
          links["02:00:00:00:00:01"].bssid,
          links["02:00:00:00:00:09"].bssid,
        ];
      } finally {
        saved = previous;
        linkView = null;
      }
    }),
    ["02:00:00:00:00:02", "02:00:00:00:00:02"],
  );
  // Hold a second tab's status at its previous value across an opt-out.
  const second = await context.newPage();
  await second.goto(url + "#devices", { waitUntil: "domcontentloaded" });
  await second.waitForFunction(() => remoteRoaming?.discover && !syncing);
  await second.evaluate(() => {
    document.removeEventListener("visibilitychange", syncRoaming);
    Object.defineProperty(document, "hidden", { get: () => true });
  });
  await p.bringToFront();
  const cancelChange = async (control, warning) => {
    const changes = () => requests.filter(r => r.body.action !== "status").length;
    const before = changes();
    let message;
    p.once("dialog", dialog => {
      message = dialog.message();
      return dialog.dismiss();
    });
    await control.click();
    assert.match(message, warning);
    assert.equal(changes(), before);
    assert.equal(await p.evaluate(() => ownerSession()), restarted);
  };
  await cancelChange(p.locator("#discoverToggle"), /discovery upload totals/);
  assert.equal(discovery, true);
  p.once("dialog", dialog => dialog.accept());
  await p.click("#discoverToggle");
  await p.waitForFunction(() => !remoteRoaming.discover && !syncing);
  assert.equal(requests.findLast((r) => r.body.action === "discovery").body.discover, false);
  assert.equal(await second.evaluate(() => remoteRoaming.discover), true);
  assert(await second.evaluate(() => manageRoaming("set")));
  assert(!("discover" in requests.findLast((r) => r.body.action === "set").body));
  assert.equal(discovery, false);
  assert.equal(await second.evaluate(() => remoteRoaming.discover), false);
  // Reverse race: the main tab removes one client and AP while the second
  // tab still holds the original inventory. Its toggle must send no addresses.
  const originalInventory = inventory;
  const reduced = { clients: ["02:00:00:00:00:01"], aps: ["02:00:00:00:00:02"] };
  assert(await p.evaluate(async (ids) => {
    const response = await fetch("/api/wifi/roaming", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Airtrace-Roaming": "2" },
      body: JSON.stringify({ action: "set", session: roamSession, ...ids }),
    });
    return response.ok;
  }, reduced));
  assert.deepEqual(inventory, reduced);
  assert.equal(await second.evaluate(() => remoteRoaming.aps.length), 2);
  assert(await second.evaluate(() => manageRoaming("discovery")));
  assert.deepEqual(Object.keys(requests.findLast((r) => r.body.action === "discovery").body).sort(),
    ["action", "discover", "session"]);
  assert.equal(discovery, true);
  assert.deepEqual(inventory, reduced);
  assert(await second.evaluate(() => manageRoaming("discovery")));
  assert.equal(discovery, false);
  assert.deepEqual(inventory, reduced);
  assert.doesNotMatch(await second.textContent("#roamStatus"), /Applying changes clears/);
  canDiscover = false;
  assert(await second.evaluate(() => manageRoaming("status")));
  assert.match(await second.textContent("#roamStatus"), /Applying changes clears.*upload totals/);
  canDiscover = true;
  await second.close();
  await p.waitForFunction(() => !syncing);
  assert(await p.evaluate(() => manageRoaming("status")));
  await cancelChange(p.locator("#roamApply"), /clients or APs left out will lose their saved upload totals/);
  assert.deepEqual(inventory, reduced);
  p.once("dialog", dialog => dialog.accept());
  await p.click("#roamApply");
  await p.waitForFunction(() => !syncing && remoteRoaming.aps.length === 2);
  assert.deepEqual(inventory, originalInventory);
  assert(!(await p.locator("#discoveryList").isVisible()));
  assert.doesNotMatch(await p.textContent("#ranking"), /02:00:00:00:00:09/);
  slot = 1;
  await p.evaluate(() => sessionStorage.clear());
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForFunction(
    () => saved.UniFi.links["02:00:00:00:00:01"].previous,
  );
  assert.equal(requests.at(-1).body.action, "status");
  assert.equal(requests.at(-1).body.session, restarted);
  assert(!("clients" in requests.at(-1).body));
  await p.selectOption("#senderGroup", "wifi");
  await p.locator("#wifiNetworks").evaluate((el) => (el.open = true));
  await p.locator("#wifiExport").evaluate((el) => (el.open = true));
  await p.waitForSelector("#ranking .sender");
  for (const selector of ["#ranking", "#inventory"]) {
    assert.match(
      await p.textContent(selector),
      /SSID Private <network> · Last heard · 02:00:00:00:00:03 · Previously Hall AP/,
    );
  }
  assert(
    await p.evaluate(() =>
      Profiles.validate(
        JSON.parse(JSON.stringify(profile)),
      ).networks.UniFi.links["02:00:00:00:00:01"].previous.endsWith(":02"),
    ),
  );
  // Cancelling must preserve both the server session and local connections.
  for (const control of [unifiClear, p.locator("#linkClear"), p.locator("#roamToggle")]) {
    await cancelChange(control, /deletes all private client upload history/);
    assert(await p.evaluate(() => !!saved.UniFi.links["02:00:00:00:00:01"]));
  }
  p.once("dialog", dialog => dialog.accept());
  await p.click("#roamToggle");
  await p.waitForFunction(() => !roamSession);
  await p.click("[data-page=monitor]");
  await p.selectOption("#liveGroup", "wifi");
  await p.waitForFunction(() =>
    document
      .querySelector("#liveRows")
      .textContent.includes("Previously Hall AP"),
  );
  assert.equal(requests.at(-1).body.action, "stop");
  await p.click("[data-page=devices]");
  await upload("MAC Address,Name\n020000000001,Other\n020000000001,Conflict");
  await p.waitForFunction(() =>
    document.querySelector("#importStatus").textContent.includes("Conflicting"),
  );
  await p.locator("#ranking .sender").filter({ hasText: "speaker" }).click();
  await p.check("#matterTag");
  await p.click("#labelForm .primary");
  await p.selectOption("#senderGroup", "matterWifi");
  assert.match(await p.innerText("#senderInfo"), /non-Matter traffic.*Omitted frames · 7/);
  assert.equal(await p.locator("#ranking .sender").count(), 1);
  assert(await p.evaluate(() => {
    const profile = Profiles.load();
    const [key] = Object.keys(profile.matter);
    return key.startsWith("client-") && !profile.overrides[key];
  }), "Tagging a Wi-Fi client keeps its imported name");
  assert.match(await p.textContent("#matterList"), /speaker · Wi-Fi · /);
  await p.click("#ranking .sender");
  await p.uncheck("#matterTag");
  await p.click("#labelForm .primary");
  assert.equal(await p.locator("#ranking .sender").count(), 0);
  assert.equal(await p.evaluate(() => Profiles.load().matter), undefined);
  await p.selectOption("#senderGroup", "wifi");
  await p.locator("#ranking .sender").filter({ hasText: "speaker" }).click();
  await p.fill("#newName", "My speaker");
  await p.locator("#newName").press("Enter");
  await p.evaluate(() => localStorage.setItem("airtrace.streamer", "on"));
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector(".sender .addressMask");
  assert.match(await p.innerText("#ranking"), /My speaker/);
  assert(
    !/02:00:00:00:00:0|Private &lt;network|UniFi hallway/.test(
      await p.content(),
    ),
  );
  await p.click("[data-page=monitor]");
  await p.selectOption("#liveGroup", "wifi");
  await p.waitForSelector(".heard.wifi .addressMask");
  assert.match(await p.innerText("#liveRows"), /Hall AP/);
  assert(
    !/02:00:00:00:00:0|Private &lt;network|UniFi hallway/.test(
      await p.content(),
    ),
  );
  // Each paste is for one physical AP. The name can span several BSSIDs
  // without replacing client records or creating any new client links.
  assert(await p.isHidden("#apExport"));
  await p.evaluate(() => localStorage.removeItem("airtrace.streamer"));
  await p.goto(url + "#devices");
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.click("#apExport > summary");
  const apInventory = () => p.evaluate(() => saved.UniFi);
  const before = await apInventory();
  const broadcast = (mode, ssid, freq, addr) =>
    `wifi0ap3  IEEE 802.11${mode}  ESSID:"${ssid}"  \r\n          Mode:Master  Frequency:${freq} GHz  Access Point: ${addr}`;
  const first = broadcast("beg", "Some SSID", "2.462", "AA:BB:CC:DD:EE:FF");
  const secondRadio = broadcast(
    "beg",
    "Some SSID",
    "2.462",
    "a2:bb:cc:dd:ee:ff",
  );
  const group = broadcast("ng", "Some SSID", "2.412", "A3:BB:CC:DD:EE:FF");
  const third = broadcast(
    "ng",
    "Guest <b>network</b>",
    "2.412",
    "B2:BB:CC:DD:EE:FF",
  );
  const other = broadcast("ax", "Other band", "5.18", "A4:BB:CC:DD:EE:FF");
  const boxes = p.locator("#apReview input");
  await p.fill(
    "#apPaste",
    [first, secondRadio, "--", group, other, third, first].join("\n"),
  );
  assert.equal(await boxes.count(), 4);
  assert.equal(await p.locator("#apReview input:checked").count(), 3);
  assert(await boxes.nth(2).isDisabled());
  assert.match(await p.innerText("#apReview"), /Ch 11/);
  assert.match(await p.innerText("#apReview"), /Ch 1\b/);
  assert.doesNotMatch(await p.innerText("#apReview"), /Other band/);
  assert.equal(await p.locator("#apReview b").count(), 0);
  assert(await p.isDisabled("#apSave"));
  await p.fill("#apName", "Living room AP");
  await boxes.nth(3).uncheck();
  await p.click("#apSave");
  const added = (await apInventory()).devices.slice(before.devices.length);
  assert.deepEqual(
    added,
    ["AA", "A2"].map((prefix) => ({
      name: "Living room AP",
      mac: prefix + ":BB:CC:DD:EE:FF",
      role: "ap",
    })),
  );
  assert.deepEqual((await apInventory()).links, before.links);
  assert.equal(await p.inputValue("#apPaste"), "");
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.locator("#apExport").evaluate((el) => (el.open = true));
  await p.fill("#apName", "Bedroom AP");
  await p.fill("#apPaste", first);
  assert(await p.isDisabled("#apSave"));
  assert.match(await p.innerText("#apReview"), /Saved as Living room AP/);
  await boxes.first().check();
  await p.click("#apSave");
  assert.deepEqual(
    (await apInventory()).devices.slice(-2).map((d) => d.name),
    ["Bedroom AP", "Living room AP"],
  );
  await p.fill("#apName", "Office AP");
  for (const input of [
    other,
    first + "\n" + first.replace("Some SSID", "Changed"),
    first.split("\n")[1],
    group,
  ]) {
    await p.fill("#apPaste", input);
    assert(await p.isDisabled("#apSave"));
  }
  await p.fill("#apPaste", third);
  assert(await p.isEnabled("#apSave"));
  await p.click("#apReset");
  assert(await p.isDisabled("#apSave"));
  assert.deepEqual(errors, []);
  console.log(
    "PASS UniFi clients, APs, matching, reimport, profile and live privacy",
  );
} finally {
  await browser.close();
}
