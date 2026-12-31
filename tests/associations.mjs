// Optional UI regression test. Run against an Airtrace instance with
// Playwright and Chromium installed in the test environment.
import { chromium } from "playwright";
import assert from "node:assert/strict";

const url = process.argv[2] || "http://127.0.0.1:18787/";
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const p = await context.newPage();
  const errors = [];
  p.on("pageerror", (err) => errors.push(err.message));
  await p.addInitScript(() => {
    window.EventSource = class {
      constructor() {
        const now = Date.now();
        this.timer = setInterval(
          () =>
            this.onmessage({
              data: JSON.stringify({
                now,
                start: now,
                scanning: true,
                bins: [[], []],
                networks: { ZHA: 15, Zigbee2MQTT: 25 },
                receiver: "Receiver B",
                senders: [
                  { channel: 15, id: "1234/0001", mhz: 2425 },
                  { channel: 15, id: "1234/0002", mhz: 2425 },
                  { channel: 25, id: "4321/F001", mhz: 2475 },
                  { channel: 25, id: "4321/F002", mhz: 2475 },
                  { channel: 25, id: "BBBB/F002", mhz: 2475 },
                  { channel: 0, id: "11:22:33:44:55:66", mhz: 2402 },
                  {
                    channel: 0,
                    id: "11:22:33:44:55:99",
                    mhz: 2402,
                    meta: "Fitness watch",
                  },
                ].map((r) => ({
                  ...r,
                  count: 1,
                  last: now,
                  history: [[0, 1]],
                })),
              }),
            }),
          500,
        );
      }
      close() {
        clearInterval(this.timer);
      }
    };
    localStorage.setItem(
      "airtrace.networks.v1",
      JSON.stringify({
        ZHA: { channel: 15, pan: "1234", devices: [{ name: "Contact model" }] },
        Zigbee2MQTT: {
          channel: 25,
          devices: [
            { name: "Old light", ieee: "0011223344556602", nwk: "F001" },
            { name: "Hall", ieee: "0011223344556603", nwk: "F002" },
          ],
        },
      }),
    );
  });
  let conflictingHistory = false, failHistory = false;
  await p.route("**/api/talkers?*", (r) => {
    const history =
      new URL(r.request().url()).searchParams.get("minutes") === "1440";
    if (history && failHistory) return r.fulfill({ status: 503, body: "History offline" });
    const senders = [
      {
        channel: 15,
        id: "1234/0001",
        meta: history ? "0011223344556601" : null,
      },
      {
        channel: 25,
        id: "4321/F001",
        meta: history ? "0011223344556602" : null,
      },
      { channel: 15, id: "1234/0002" },
      { channel: 25, id: "4321/F002" },
      { channel: 25, id: "BBBB/F002", meta: history && conflictingHistory ? "0011223344556603" : null },
      { channel: 0, id: "11:22:33:44:55:66" },
      { channel: 0, id: "11:22:33:44:55:99", meta: "Fitness watch" },
    ].map((x) => ({ ...x, ms: 3000, count: 3, windows: 1, last: Date.now() }));
    return r.fulfill({
      json: {
        receiver: "Receiver B",
        networks: { ZHA: 15, Zigbee2MQTT: 25 },
        senders,
        coverage: { 2425: 3000, 2475: 3000, 2402: 500 },
      },
    });
  });
  await p.goto(url, { waitUntil: "domcontentloaded" });
  await p.waitForSelector(".heard");
  await p.click("#matchLive");
  await p.waitForSelector(".sender");
  await p.fill(
    "#haResult",
    JSON.stringify({
      devices: [
        {
          source: "ZHA",
          address: "00:11:22:33:44:55:66:01",
          name: "Kitchen window",
        },
        {
          source: "Zigbee2MQTT",
          address: "0x0011223344556602",
          name: "Desk light",
        },
        {
          source: "Bluetooth",
          address: "11-22-33-44-55-66",
          name: "Fitness watch",
        },
      ],
    }),
  );
  await p.click("#haImport");
  assert.match(
    await p.innerText("#haMessage"),
    /1 ZHA · 1 Zigbee2MQTT · 1 Bluetooth/,
  );
  assert.deepEqual(await p.locator("#matchStats b").allTextContents(), [
    "1 matched",
    "2 matched",
    "1 matched",
    "0 matched",
  ]);
  const totals = (id) => p.locator("#" + id + " button span").allTextContents();
  assert.deepEqual(await totals("rankStatus"), ["4", "3"]);
  await p.selectOption("#senderGroup", "zigbee");
  assert.deepEqual(await totals("rankStatus"), ["3", "1", "1", "0"]);
  assert.match(await p.innerText("#matchStats"), /Inferred PAN 4321/);
  assert.match(await p.innerText("#matchStats"), /1 short address only/);
  await p.click('#rankStatus [data-status="home"]');
  assert.equal(await p.locator(".sender").count(), 1);
  assert.match(await p.innerText("#ranking"), /ZHA.*Ch 15/);
  await p.click('#rankStatus [data-status="other"]');
  assert.equal(await p.locator(".sender").count(), 1);
  assert.doesNotMatch(await p.innerText("#ranking"), /Hall|Zigbee2MQTT/);
  await p.selectOption("#senderGroup", "15");
  assert.equal(await p.locator(".sender").count(), 2);
  await p.click('#rankStatus [data-status="other"]');
  assert.equal(await p.locator(".sender").count(), 0);
  await p.click('#rankStatus [data-status="other"]');
  assert.equal(await p.locator(".sender").count(), 2);
  await p.selectOption("#senderGroup", "all");
  // Enter the first edit before the browser delivers the queued toggle.
  await p.evaluate(async () => {
    const settings = document.querySelector("#panSettings");
    const toggled = new Promise((resolve) =>
      settings.addEventListener("toggle", () => resolve(), { once: true }),
    );
    settings.querySelector("summary").click();
    await Promise.resolve();
    document.querySelector("#panZigbee2MQTT").value = "ffff";
    await toggled;
  });
  assert.equal(await p.inputValue("#panZHA"), "1234");
  await p.click("#panForm button");
  assert.match(await p.innerText("#panMessage"), /four hexadecimal/);
  await p.fill("#panZigbee2MQTT", "0x4321");
  await p.selectOption("#channelZigbee2MQTT", "24");
  await p.selectOption("#channelZigbee2MQTT", "25");
  assert.equal(await p.inputValue("#panZigbee2MQTT"), "0x4321");
  const other = await context.newPage();
  await other.goto(url);
  await other.evaluate(() => {
    const profile = Profiles.load();
    profile.networks.ZHA.pan = "ABCD";
    Profiles.save(profile);
  });
  await p.waitForFunction(() => document.querySelector("#panZHA").value === "ABCD");
  assert.equal(await p.inputValue("#panZigbee2MQTT"), "0x4321");
  await p.click("#panForm button");
  assert.equal(await p.evaluate(() => Profiles.load().networks.ZHA.pan), "ABCD");
  await other.close();
  await p.fill("#panZHA", "1234");
  await p.click("#panForm button");
  assert.match(await p.innerText("#matchStats"), /Saved PAN 4321/);
  assert.equal(
    await p.evaluate(
      () =>
        JSON.parse(localStorage.getItem("airtrace.profile.v1")).networks
          .Zigbee2MQTT.pan,
    ),
    "4321",
  );
  // The same short address appears on two PANs. Only one is Thread.
  await p.selectOption("#senderGroup", "thread");
  assert.match(await p.innerText("#senderInfo"), /Set the Thread channel/);
  await p.selectOption("#channelThread", "25");
  await p.click("#panForm button");
  assert.match(await p.innerText("#panMessage"), /both Thread/);
  await p.fill("#panThread", "FFFF");
  await p.click("#panForm button");
  assert.match(await p.innerText("#panMessage"), /four hexadecimal/);
  await p.fill("#panThread", "4321");
  await p.click("#panForm button");
  assert.match(await p.innerText("#panMessage"), /share a network ID/);
  assert.equal(await p.locator(".sender").count(), 0);
  assert(await p.evaluate(() => {
    const row = { channel: 25, id: "4321/F002" };
    return !lookup(row) && lookup({ ...row, meta: "0011223344556603" })?.name === "Hall";
  }), "Only a direct IEEE match can identify a device on a conflicting PAN");
  assert(await p.evaluate(() => {
    const row = counts.senders.find((r) => r.id === "4321/F002");
    const key = senderKey(row);
    row.meta = "0011223344556603";
    labels[key] = "Porch";
    drawTalkers();
    const single = () => $("inventory").textContent.includes("Porch") &&
      !$("inventory").textContent.includes("Hall");
    const linked = lookup(row)?.device?.name === "Hall" && single() &&
      !lookup({ ...row, meta: null })?.device;
    const original = { counts, identities };
    identities = new Map(identities);
    remember([row]);
    counts = { ...counts, senders: [] };
    showInventory();
    const quiet = single();
    counts = null;
    showInventory();
    const loading = single();
    identities.set(key, "");
    showInventory();
    const conflicting = !single();
    ({ counts, identities } = original);
    delete labels[key];
    delete row.meta;
    drawTalkers();
    return linked && quiet && loading && conflicting;
  }), "Renaming a direct IEEE match keeps one inventory entry on a shared PAN");
  await p.fill("#panThread", "0xbbbb");
  await p.click("#panForm button");
  assert.deepEqual(await p.evaluate(() => Profiles.load().networks.Thread), { channel: 25, pan: "BBBB" });
  assert.equal(await p.locator(".sender").count(), 1);
  assert.match(await p.innerText("#ranking"), /Thread · Ch 25/);
  assert.doesNotMatch(await p.innerText("#ranking"), /Hall|Zigbee2MQTT/);
  assert(await p.evaluate(() => {
    const pans = observedPans();
    return !threadSender({ channel: 15, id: "BBBB/F002" }, pans) &&
      !threadSender({ channel: 25, id: "BBBB/F002", wifi: "ap" }, pans) &&
      threadSender({ channel: 25, id: "BBBB/0011223344556603" }, pans);
  }));
  await p.click("[data-page=monitor]");
  await p.selectOption("#liveGroup", "thread");
  await p.waitForSelector("#liveRows .heard");
  assert.equal(await p.locator(".heard").count(), 1);
  assert.match(await p.innerText("#liveRows"), /Thread · Ch 25/);
  await p.click("#liveRows .heard");
  assert(await p.isVisible("#matterShort"));
  await p.fill("#newName", "Bedroom sensor");
  await p.check("#matterTag");
  await p.click("#labelForm .primary");
  assert.deepEqual(await p.evaluate(() => Profiles.load().matter), { "25-BBBB/F002": true });
  await p.selectOption("#liveGroup", "matterThread");
  assert.equal(await p.locator(".heard").count(), 1);
  assert.match(await p.textContent("#matterList"), /Bedroom sensor · Thread · Ch 25 · BBBB\/F002/);
  await p.click("#liveRows .heard");
  await p.click("#forgetLabel");
  assert.doesNotMatch(await p.textContent("#matterList"), /Bedroom sensor/);
  await p.selectOption("#liveGroup", "thread");
  // Reclassify the same frozen readings when returning to Monitor.
  await p.evaluate(() => freeze());
  const stamp = await p.evaluate(() => progress.now);
  const checkRefresh = async () => {
    assert(await p.evaluate(async () => {
      const original = { api, identities, identityReport, nextIdentityRefresh, nextReport };
      const net = saved.Zigbee2MQTT, pan = net.pan;
      const view = page;
      const row = (view === "monitor" ? progress : counts).senders.find((r) => r.id === "BBBB/F002");
      let requests = 0;
      try {
        delete net.pan;
        nextReport = Infinity;
        for (const failed of [true, false]) {
          api = async (path, options) => {
            if (path !== "talkers" || options?.minutes !== 1440) return original.api(path, options);
            requests++;
            if (failed) throw Error("History unavailable");
            return { senders: [] };
          };
          for (const meta of ["0011223344556603", ""]) {
            row.meta = meta;
            identities = new Map();
            remember([row]);
            nextIdentityRefresh = 0;
            const pending = refreshIdentities();
            changePage("channels");
            await pending;
            // History finished elsewhere. The retained evidence must apply
            // only when its own view is drawn again, before the next poll.
            changePage(view === "devices" ? "monitor" : "devices");
            if (!threadSender(row, observedPans())) return false;
            changePage(view);
            if (view === "devices") $("senderGroup").dispatchEvent(new Event("change"));
            const sender = describeSender(row, observedPans());
            if (sender.thread || sender.matter || panIdentities().get(senderKey(row)) !== meta) return false;
            if (document.querySelector(view === "devices" ? "#ranking .sender" : "#liveRows .heard")) return false;
          }
        }
        return requests === 4;
      } finally {
        delete row.meta;
        net.pan = pan;
        ({ api, identities, identityReport, nextIdentityRefresh, nextReport } = original);
        changePage(view);
      }
    }), "Switching pages during cached or failed day reports must preserve each view's evidence");
  };
  await checkRefresh();
  // Coming back after history expired must not flash an ambiguous sender
  // as Thread while the new day report is still loading.
  assert(await p.evaluate(async () => {
    const original = { api, refreshIdentities, identities, identityReport, nextIdentityRefresh };
    const net = saved.Zigbee2MQTT, pan = net.pan;
    try {
      changePage("channels");
      delete net.pan;
      // Return before the next status tick has purged the stale report.
      identityReport = { index: new Map(), expires: Date.now() - 1 };
      nextIdentityRefresh = 0;
      let finish, refresh;
      refreshIdentities = () => (refresh = original.refreshIdentities());
      api = (path, opts) => path === "talkers" && opts.minutes === 1440
        ? new Promise((resolve) => { finish = resolve; }) : original.api(path, opts);
      changePage("monitor");
      const hidden = () => !document.querySelector("#liveRows .heard");
      const pending = hidden();
      finish({ senders: [{ channel: 25, id: "BBBB/F002", meta: "0011223344556603" }] });
      await refresh;
      return pending && identityReport?.index.has("25-BBBB/F002") && hidden();
    } finally {
      net.pan = pan;
      ({ api, refreshIdentities, identities, identityReport, nextIdentityRefresh } = original);
      changePage("monitor");
    }
  }));
  // A paused map keeps its radio samples, but a late identity report or
  // an edit in another tab can change which labels those samples support.
  await p.click("[data-page=topology]");
  const mesh = p.locator('#topGraph .topVertex[aria-label="BBBB/F002"]');
  await mesh.waitFor();
  await p.click("#topPause");
  const mapStamp = await p.innerText("#topStatus");
  await p.click("#topFilters [data-filter=matterThread]");
  await mesh.click();
  const refreshMap = () => p.evaluate(async () => {
    delete saved.Zigbee2MQTT.pan;
    nextIdentityRefresh = 0;
    await refreshIdentities();
  });
  conflictingHistory = true;
  await refreshMap();
  assert.equal(await mesh.count(), 0);
  assert(await p.isVisible("#topEmpty"));
  assert(await p.isHidden("#topClose"));
  failHistory = true;
  await refreshMap();
  assert.equal(await mesh.count(), 0, "An outage must not clear a recent PAN conflict");
  failHistory = false;
  conflictingHistory = false;
  await refreshMap();
  assert.equal(await mesh.count(), 1);
  // Retries must not keep extending a stale day report.
  conflictingHistory = true;
  await refreshMap();
  failHistory = true;
  await refreshMap();
  assert.equal(await mesh.count(), 0);
  // Expiry must also run when status fails before the next history request.
  await p.waitForFunction(() => !busy);
  await p.evaluate(async () => {
    const original = api;
    try {
      api = async () => { throw Error("Collector offline"); };
      identityReport.expires = Date.now() - 1;
      await tick();
    } finally {
      api = original;
    }
  });
  assert.match(await p.innerText("#notice"), /Collector offline/);
  assert(await p.evaluate(() => !identityReport && !identities.has("25-BBBB/F002")));
  assert.equal(await mesh.count(), 0);
  assert.match(await p.innerText("#topEmpty"), /Thread matching paused/);
  await p.evaluate(() => openSender({ channel: 25, id: "BBBB/F002" }));
  assert.match(await p.innerText("#associationReason"), /Thread matching paused.*history/);
  assert.match(await p.innerText("#matterLabel"), /matching paused/);
  await p.click("#cancelLabel");
  for (let i = 0; i < 2; i++) {
    await refreshMap();
    assert.equal(await mesh.count(), 0, "Retries must not restore unchecked Thread tags");
  }
  // An explicit, distinct Zigbee PAN resolves the question even offline.
  await p.evaluate(() => {
    saved.Zigbee2MQTT.pan = "4321";
    topology.reclassify();
  });
  assert.equal(await mesh.count(), 1);
  failHistory = false;
  await refreshMap();
  assert.equal(await mesh.count(), 0, "Fresh conflict evidence still suppresses tags");
  conflictingHistory = false;
  await refreshMap();
  assert.equal(await mesh.count(), 1);
  const editor = await context.newPage();
  await editor.goto(url);
  const originalProfile = await editor.evaluate(() => Profiles.load());
  await editor.evaluate(() => {
    const next = Profiles.load();
    delete next.matter;
    Profiles.save(next);
  });
  await mesh.waitFor({ state: "detached" });
  await p.click("#topFilters [data-filter=thread]");
  assert.equal(await mesh.count(), 1);
  await editor.evaluate(() => {
    const next = Profiles.load();
    delete next.networks.Thread;
    Profiles.save(next);
  });
  await mesh.waitFor({ state: "detached" });
  await editor.evaluate((original) => Profiles.save(original), originalProfile);
  await mesh.waitFor();
  await editor.close();
  assert.equal(await p.innerText("#topStatus"), mapStamp);
  assert.equal(await p.evaluate(() => stream), null);
  await p.click("[data-page=devices]");
  await checkRefresh();
  await p.fill("#panThread", "CCCC");
  await p.click("#panForm button");
  assert.match(await p.textContent("#matterList"), /BBBB\/F002 · Inactive/);
  assert.match(await p.evaluate(() => {
    const channels = info.zigbee_channels;
    try {
      info.zigbee_channels = [25];
      return subsetNotice("matterThread", observedPans());
    } finally {
      info.zigbee_channels = channels;
    }
  }), /different network/);
  await p.fill("#panThread", "BBBB");
  await p.click("#panForm button");
  assert.doesNotMatch(await p.textContent("#matterList"), /Inactive/);
  await p.fill("#panThread", "");
  await p.selectOption("#channelThread", "");
  await p.click("#panForm button");
  assert.equal(await p.evaluate(() => Profiles.load().networks.Thread), undefined);
  await p.click("#matterSettings > summary");
  assert.match(await p.innerText("#matterList"), /Thread · Ch 25 · BBBB\/F002/);
  await p.click("#matterList button");
  assert.equal(await p.evaluate(() => Profiles.load().matter), undefined);
  await p.click("[data-page=monitor]");
  assert.equal(await p.evaluate(() => progress.now), stamp);
  assert.equal(await p.locator(".heard").count(), 0);
  assert.match(await p.innerText("#liveTotal"), /^0 senders/);
  await p.selectOption("#liveGroup", "matterThread");
  assert.equal(await p.locator(".heard").count(), 0);
  await p.evaluate(() => resume());
  await p.selectOption("#liveGroup", "all");
  await p.click("[data-page=devices]");
  await p.fill("#panZigbee2MQTT", "");
  await p.click("#panForm button");
  assert.match(await p.innerText("#matchStats"), /Inferred PAN 4321/);
  await p.selectOption("#senderGroup", "matched");
  assert.equal(await p.locator(".sender").count(), 4);
  assert.match(await p.innerText("#ranking"), /Recent IEEE/);
  assert.doesNotMatch(await p.innerText("#ranking"), /BBBB|55:99/);
  await p.click("[data-page=monitor]");
  await p.waitForFunction(
    () => document.querySelectorAll(".heard").length === 7,
  );
  assert.deepEqual(await totals("liveStatus"), ["4", "3"]);
  await p.selectOption("#liveGroup", "zigbee");
  assert.deepEqual(await totals("liveStatus"), ["3", "1", "1", "0"]);
  await p.click('#liveStatus [data-status="other"]');
  assert.equal(await p.locator(".heard").count(), 1);
  assert.doesNotMatch(await p.innerText("#liveRows"), /Hall|Zigbee2MQTT/);
  await p.click('#liveStatus [data-status="other"]');
  await p.selectOption("#liveGroup", "matched");
  await p.waitForFunction(
    () => document.querySelectorAll(".heard").length === 4,
  );
  assert.deepEqual((await p.locator(".heard b").allTextContents()).sort(), [
    "Desk light",
    "Fitness watch",
    "Hall",
    "Kitchen window",
  ]);
  assert.equal(
    await p.evaluate(() => saved.Zigbee2MQTT.devices[0].nwk),
    "F001",
  );
  assert(
    await p.evaluate(() => {
      const r = { id: "1234/0001", channel: 15 };
      remember([{ ...r, meta: "9999999999999999" }]);
      return (
        lookup(r) === null &&
        lookup({ ...r, id: "5678/0001", meta: "0011223344556601" }) === null
      );
    }),
  );
  assert.deepEqual(
    await p.evaluate(() => {
      const status = (id) =>
        describeSender({ channel: 25, id }, observedPans()).status;
      const results = [status("BBBB/F002"), status("4321/F099")];
      // Direct extended-address MAC senders also provide evidence. Contradictory
      // PANs must disable inference and any inherited short-address name.
      remember([{ channel: 25, id: "BBBB/0011223344556603" }]);
      results.push(
        status("BBBB/F002"),
        status("4321/F099"),
        status("FFFF/ABCD"),
      );
      saved.ZHA.channel = 25;
      saved.Zigbee2MQTT.pan = "4321";
      results.push(status("1234/1000"), status("CCCC/2000"));
      delete saved.ZHA.pan;
      results.push(status("CCCC/2000"));
      return results;
    }),
    [
      "other",
      "home",
      "unverified",
      "unverified",
      "unverified",
      "home",
      "other",
      "unverified",
    ],
  );
  assert(await p.evaluate(() => {
    saved.Thread = { channel: 25, pan: "ABCD" };
    saved.ZHA = { channel: 25, devices: [{ name: "Lamp", ieee: "0011223344556677" }] };
    const sender = { channel: 25, id: "ABCD/0001" };
    const identities = new Map([["25-ABCD/0001", "0011223344556677"]]);
    const grouped = observedPans({ identities, others: [{ band: "zigbee", channel: 25 }] });
    identities.set("25-DEAD/0002", "0011223344556677");
    const multiple = observedPans({ identities });
    return [grouped, multiple].every((pans) =>
      !threadSender(sender, pans) && pans.get("ZHA") === null && pans.get("Thread") === null);
  }), "Ambiguous Zigbee PANs and grouped rows must preserve positive evidence");
  assert(await p.evaluate(() => {
    const row = { channel: 25, id: "ABCD/0001" };
    const original = { profile, identities };
    try {
      profile = { ...profile, matter: { [senderKey(row)]: true } };
      identities = new Map();
      for (const history of [undefined, { identities: new Map() }]) {
        const index = history?.identities ?? identities;
        for (const meta of ["0011223344556677", "0011223344556688", "0011223344556677"]) {
          remember([{ ...row, meta }], index);
          const sender = describeSender(row, observedPans(history), history);
          if (sender.thread || sender.matter) return false;
        }
      }
    } finally {
      ({ profile, identities } = original);
    }
    const merged = { identities: new Map([[senderKey(row), ""]]) };
    const unrelated = { identities: new Map([["25-DEAD/0001", ""]]) };
    return !threadSender(row, observedPans(merged)) && threadSender(row, observedPans(unrelated));
  }), "IEEE conflicts on the saved PAN must not reactivate Thread or Matter tags");
  const offline = await browser.newPage();
  await offline.route("**/api/**", (route) => route.abort());
  await offline.goto(url + "#devices");
  assert.match(await offline.evaluate(() => {
    $("channelThread").value = "25";
    $("panThread").value = "1234";
    $("panForm").requestSubmit();
    return $("panMessage").textContent;
  }), /^Network IDs saved in this browser\.$/);
  await offline.close();
  assert.deepEqual(errors, []);
  console.log(
    "PASS: registry merge, recent IEEE, network isolation, BLE identity, conflict handling, Monitor and Devices",
  );
} finally {
  await browser.close();
}
