// Run with Node.js and Playwright against an isolated Airtrace test instance.
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const url = process.argv[2] || "http://127.0.0.1:18787/";
const browser = await chromium.launch();

// CI supplies the 0.25.0 web directory. Serve it only in the tab left open
// across the upgrade so both versions share browser storage and the same API.
async function checkUpgrade(directory) {
  const context = await browser.newContext();
  const old = await context.newPage(), current = await context.newPage();
  const errors = [];
  context.on("weberror", (e) => errors.push(e.error().message));
  const html = await readFile(directory + "/index.html", "utf8");
  await old.route(url, (route) => route.fulfill({
    contentType: "text/html", body: html.replace(" data-standalone", ""),
  }));
  await old.route(/\/[a-z]+\.(css|js)$/, (route) =>
    route.fulfill({ path: directory + new URL(route.request().url()).pathname }));
  await old.goto(url);
  await old.waitForSelector(".rx");
  assert.equal(await old.locator("#wifiWidth").count(), 0);
  await current.goto(url);
  await current.waitForSelector(".rx");
  await current.click("[data-page=channels]");
  for (const [width, rows] of [["5", "16"], ["10", "24"], ["20", "12"]]) {
    await current.click(`#wifiWidth [value="${width}"]`);
    const room = "Studio " + width;
    await current.evaluate((name) => updateProfile({ receiverDescriptions: { A: name } }), room);
    await old.waitForFunction((name) => profile.receiverDescriptions?.A === name, room);
    await old.selectOption("#liveSize", rows, { force: true });
    await current.waitForFunction((size) => profile.preferences.liveSize === size, rows);
    assert.equal(await current.evaluate(() => Profiles.load().receiverDescriptions.A), room);
    assert.equal(await current.getAttribute("#wifiWidth [aria-pressed=true]", "value"), width);
  }
  assert.deepEqual(errors, []);
  await context.close();
  console.log("PASS: edits survive across 0.25.0 and current tabs at all Wi-Fi widths");
}

try {
  if (process.argv[3]) await checkUpgrade(process.argv[3]);
  const context = await browser.newContext();
  const p = await context.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.addInitScript(() => {
    if (!sessionStorage.seeded) {
      const store = (k, v) =>
        localStorage.setItem("airtrace." + k, JSON.stringify(v));
      store("networks.v1", {
        ZHA: {
          channel: 15,
          devices: [
            {
              name: "PrivateWindow",
              ieee: "0011223344556601",
              model: "PrivateModel",
            },
          ],
        },
        Bluetooth: {
          devices: [
            {
              name: "PrivateWatch (11:22:33:44:55:66)",
              mac: "11:22:33:44:55:66",
            },
          ],
        },
      });
      store("senderNames.v1", { "15-1234/1345": "PrivateLabel" });
      store("positions.live", [
        [17, 31],
        [55, 82],
      ]);
      const c = document.createElement("canvas");
      localStorage.setItem("airtrace.plan", c.toDataURL("image/jpeg"));
      localStorage.setItem("airtrace.ratio", "2");
      localStorage.setItem("airtrace.liveSort", "recent");
      localStorage.setItem("airtrace.liveInterval", "5000");
      sessionStorage.seeded = "yes";
    }
    window.EventSource = class {
      constructor() {
        const now = Date.now();
        queueMicrotask(() =>
          this.onmessage({
            data: JSON.stringify({
              now,
              start: now,
              scanning: true,
              bins: [[], []],
              networks: { ZHA: 15 },
              radios: ["PrivateReceiver", "Demo B"].map((receiver) => ({
                receiver, enabled: true, connected: true, scanning: true, start: now,
              })),
              senders: [
                {
                  channel: 15,
                  id: "1234/1345",
                  mhz: 2425,
                  count: 5,
                  last: now,
                  history: [[0, 5]],
                  meta: "0011223344556601",
                },
                {
                  channel: 0,
                  id: "11:22:33:44:55:66",
                  mhz: 2402,
                  count: 2,
                  last: now,
                  history: [[0, 2]],
                  meta: "PrivateAdvert",
                },
                {
                  channel: 0,
                  id: "AA:BB:CC:DD:EE:FF",
                  mhz: 2402,
                  count: 1,
                  last: now,
                  history: [[0, 1]],
                  meta: "PrivateAdvert",
                },
              ],
            }),
          }),
        );
      }
      close() {}
    };
  });
  await p.route("**/api/status?*", async (r) => {
    const response = await r.fetch({
      url: r.request().url().replace("demo=false", "demo=true"),
    });
    const data = await response.json();
    data.receivers[0] = {
      name: "PrivateReceiver",
      description: "Living room",
      address: "192.0.2.1:1234",
    };
    data.health[0].error = "PrivateError";
    await r.fulfill({ json: data });
  });
  await p.route("**/api/talkers?*", (r) =>
    r.fulfill({
      json: {
        receiver: "PrivateReceiver",
        error: "PrivateError",
        coverage: { 2425: 1000, 2402: 1000 },
        networks: { ZHA: 15 },
        senders: [
          { channel: 15, id: "1234/1345", meta: "0011223344556601" },
          { channel: 0, id: "11:22:33:44:55:66", meta: "PrivateAdvert" },
        ].map((x) => ({
          ...x,
          last: Date.now(),
          count: 5,
          ms: 1000,
          windows: 1,
        })),
      },
    }),
  );
  await p.goto(url, { waitUntil: "domcontentloaded" });
  await p.waitForSelector(".heard");
  await p.waitForSelector(".rx");
  const receiver = p.locator(".rx strong").first();
  assert.equal(await receiver.textContent(), "PrivateReceiver - Living room");
  await p.click("#editReceivers");
  const location = p.locator("#receiverFields input").first();
  assert.equal(await location.inputValue(), "Living room");
  const room = 'Office "west" <desk>';
  await location.fill("  " + room + "  ");
  await p.click("#receiverForm button");
  await p.click("#close");
  const display = "PrivateReceiver - " + room;
  assert.equal(await receiver.textContent(), display);
  assert.equal(await p.locator("#legend button").first().textContent(), display);
  assert.equal(await p.locator("#layer option").nth(1).textContent(), display);
  assert.equal(await p.locator("#pins button").first().getAttribute("title"), display);
  assert((await p.textContent("#tuneNow")).includes(display));
  await p.reload({ waitUntil: "domcontentloaded" });
  await p.waitForSelector(".heard");
  assert.equal(await receiver.textContent(), display);
  await p.click("#settings");
  await location.fill("");
  await p.click("#receiverForm button");
  assert.equal(await receiver.textContent(), "PrivateReceiver - Living room");
  await p.locator("#receiverFields input").nth(1).fill("Bedroom");
  await p.click("#receiverForm button");
  await p.click("#close");
  const radio = "02:00:00:00:00:01";
  const legacy = await p.evaluate((ap) => {
    const old = { ...Profiles.empty(), wifiGroups: { [ap]: "home" } };
    const fromCheckbox = Profiles.validate({ ...old, myAps: [ap] });
    const cleared = Profiles.validate({ ...old, myAps: [] });
    const deleted = Profiles.validate({ ...old, apGroups: [] });
    return [fromCheckbox.apGroups, Profiles.validate(old).apGroups,
      cleared.apGroups, deleted.apGroups, deleted.wifiGroups];
  }, radio);
  const validThread = await p.evaluate(() => [
    { channel: 11, pan: "0000" }, { channel: 26, pan: "FFFE" },
    { channel: 10, pan: "1234" }, { channel: 27, pan: "1234" },
    { channel: 15, pan: "FFFF" }, { channel: 15 }, { pan: "1234" },
    { channel: 15, pan: "1234", devices: [] },
  ].map(Thread => {
    try {
      Profiles.validate({ ...Profiles.empty(), networks: { Thread } });
      return true;
    } catch {
      return false;
    }
  }));
  assert.deepEqual(validThread, [true, true, false, false, false, false, false, false]);
  assert.deepEqual(await p.evaluate(() => [
    "client-02:00:00:00:00:01", "25-ABCD/1111", "11-ABCD/0011223344556677",
    "ap-02:00:00:00:00:01", "0-02:00:00:00:00:01", "15-FFFF/1111", "27-ABCD/1111",
  ].map(key => {
    try {
      Profiles.validate({ ...Profiles.empty(), matter: { [key]: true } });
      return true;
    } catch {
      return false;
    }
  })), [true, true, true, false, false, false, false]);
  const migrated = [{ id: "home", name: "My Wi-Fi", aps: [radio] }];
  assert.deepEqual(legacy, [migrated, migrated, [], [], { [radio]: "home" }]);
  assert.match(await p.innerText("#liveRows"), /PrivateLabel/);
  assert.equal(await p.inputValue("#liveInterval"), "5000");
  assert.equal(await p.inputValue("#liveSort"), "recent");
  assert.equal(
    await p.evaluate(() => localStorage.getItem("airtrace.networks.v1")),
    null,
  );
  await p.click("#matchLive");
  await p.fill(
    "#haResult",
    JSON.stringify({
      devices: [
        { source: "ZHA", name: "RegistryName", address: "0011223344556601" },
      ],
    }),
  );
  await p.click("#haImport");
  const file = {
    name: "diag.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        devices: [
          { name: "DiagnosticsName", ieee: "0011223344556601", nwk: "0x1345" },
        ],
      }),
    ),
  };
  const pick = p.waitForEvent("filechooser");
  await p.locator(".upload").first().click();
  await (await pick).setFiles(file);
  await p.waitForFunction(() => saved.ZHA.devices[0].nwk === "1345");
  assert.equal(await p.locator("#inventory>div").count(), 2);
  assert.match(await p.innerText("#inventory"), /PrivateLabel/);
  await p.click("[data-page=monitor]");
  await p.evaluate((ap) => saveGroups([
    { id: "home", name: "IoT", aps: [ap] },
    { id: "1234567890abcdef", name: "Phones", aps: [ap] },
  ]), radio);
  await p.selectOption("#range", "wifi6");
  await p.click('#wifiWidth [value="5"]');
  await p.click("#settings");
  assert.equal(await p.isChecked("#privacyToggle"), false);
  const down = p.waitForEvent("download");
  await p.click("#backupExport");
  const bytes = await readFile(await (await down).path());
  const original = JSON.parse(bytes);
  assert(!("wifiWidth" in original.preferences), "Backups must remain readable by 0.25.0");
  assert.deepEqual(original.receiverDescriptions, { "Demo B": "Bedroom" });
  assert(!bytes.toString().includes("Living room"));
  assert.deepEqual(original.apGroups.map((g) => g.aps), [[radio], [radio]]);
  assert.equal(original.map.positions[0][0], 17);
  assert.equal(original.overrides["15-1234/1345"], "PrivateLabel");
  assert.equal(original.networks.ZHA.devices.length, 1);
  assert.equal(original.networks.ZHA.devices[0].name, "RegistryName");
  assert(!bytes.toString().includes("PrivateReceiver"));
  assert(!bytes.toString().includes("PrivateError"));
  const load = async (buffer) =>
    p.setInputFiles("#backupFile", {
      name: "backup.json",
      mimeType: "application/json",
      buffer,
    });
  await load(Buffer.from(JSON.stringify({
    ...original, receiverDescriptions: { "Demo B": "x".repeat(65) },
  })));
  await p.waitForFunction(() => document.querySelector("#backupMessage").textContent);
  assert(await p.isHidden("#restorePanel"));
  await load(Buffer.from(JSON.stringify({
    ...original, apGroups: [{ ...original.apGroups[0], aps: ["invalid"] }],
  })));
  await p.waitForFunction(() => document.querySelector("#backupMessage").textContent);
  assert(await p.isHidden("#restorePanel"));
  await load(
    Buffer.from(
      JSON.stringify({
        ...original,
        map: { ...original.map, image: "https://example.invalid/plan.jpg" },
      }),
    ),
  );
  await p.waitForFunction(
    () => document.querySelector("#backupMessage").textContent.length > 0,
  );
  assert(await p.isHidden("#restorePanel"));
  await p.click("#close");
  await p.selectOption("#liveInterval", "250");
  await p.click('#wifiWidth [value="10"]');
  await p.click("#settings");
  await load(bytes);
  await p.click("#cancelRestore");
  assert.equal(await p.inputValue("#liveInterval"), "250");
  await load(bytes);
  const reload = async (selector) => {
    await Promise.all([p.waitForEvent("domcontentloaded"), p.click(selector)]);
    await p.waitForSelector(".rx");
  };
  await reload("#restoreBackup");
  assert.equal(await p.getAttribute("#wifiWidth [aria-pressed=true]", "value"), "10");
  assert.equal(await p.inputValue("#liveInterval"), "5000");
  assert.deepEqual(await p.locator("#liveGroup optgroup option").allTextContents(),
    ["IoT", "Phones", "Ungrouped"]);
  assert.deepEqual(
    await p.evaluate(() =>
      JSON.parse(localStorage.getItem("airtrace.profile.v1")),
    ),
    original,
  );
  const liveHeights = () =>
    p.locator("#liveRows .heard").evaluateAll((rows) => rows.map((r) => r.offsetHeight));
  await p.waitForSelector(".heard");
  const normalHeights = await liveHeights();
  await p.click("#settings");
  await reload("#privacyToggle");
  await p.waitForSelector("#privacyBadge");
  assert(await p.isHidden("#editReceivers"));
  const preview = await context.newPage();
  await preview.goto(url + "?demo");
  await preview.waitForSelector(".rx");
  await preview.click("#settings");
  assert.equal(await preview.isChecked("#privacyToggle"), false);
  assert.match(await preview.textContent("#system"), /Demo A/);
  for (const checked of [true, false]) {
    await Promise.all([
      preview.waitForEvent("domcontentloaded"),
      preview.click("#privacyToggle"),
    ]);
    await preview.waitForSelector(".rx");
    await preview.click("#settings");
    assert.equal(await preview.isChecked("#privacyToggle"), checked);
    assert.equal(await p.evaluate(() => localStorage.getItem("airtrace.streamer")), "on");
    assert(await p.isVisible("#privacyBadge"));
  }
  await preview.close();
  await p.bringToFront();
  await p.waitForSelector(".heard");
  assert.match(await p.innerText("#liveRows"), /Sender 00/);
  assert.match(await p.innerText("#liveRows"), /PrivateLabel/);
  assert.match(await p.innerText("#liveRows"), /PrivateWatch/);
  const clean = async () => {
    const html = await p.locator("body").innerHTML();
    assert.doesNotMatch(html, /Living room|Bedroom/);
    assert(
      !/Private(?:Window|Model|Receiver|Advert|Error)|RegistryName|DiagnosticsName|192\.0\.2\.1|11:22:33:44:55:66|AA:BB:CC:DD:EE:FF|0011223344556601|1234\/1345|PAN 1234|data:image\/jpeg/.test(
        html,
      ),
      "Leaked sensitive data in rendered markup",
    );
  };
  await clean();
  const watch = p
    .locator(".heard")
    .filter({ hasText: "PrivateWatch" })
    .locator(".addressMask");
  const windowSensor = p
    .locator(".heard")
    .filter({ hasText: "PrivateLabel" })
    .locator(".addressMask");
  assert.deepEqual(await liveHeights(), normalHeights);
  // Changing the address must have no effect on the pixels of the mask.
  const pixels = await windowSensor.screenshot();
  const changeAddress = (address) => p.evaluate((value) => {
    progress.senders[0].meta = value;
    paintNow();
  }, address);
  await changeAddress("FFFFFFFFFFFFFFFF");
  assert.equal(await windowSensor.textContent(), "");
  assert((await windowSensor.screenshot()).equals(pixels));
  await changeAddress("0011223344556601");
  const checkReveal = async (button, row) => {
    const height = () => button.evaluate((b, selector) => b.closest(selector).offsetHeight, row);
    const masked = await height();
    await button.click();
    assert.equal(await height(), masked);
    assert(await button.evaluate((b) => b.scrollWidth <= b.clientWidth));
  };
  const viewport = p.viewportSize();
  await p.setViewportSize({ width: 320, height: 800 });
  await checkReveal(watch, ".heard");
  await p.keyboard.press("Escape");
  await p.setViewportSize(viewport);
  await watch.click();
  assert.match(await watch.innerText(), /11:22:33:44:55:66/);
  await p.evaluate(() => {
    progress.senders[1].count = 100;
    progress.senders[1].last += 5000;
    paintNow();
  });
  assert.match(await watch.innerText(), /11:22:33:44:55:66/);
  await windowSensor.click();
  assert.doesNotMatch(await watch.innerText(), /11:22/);
  assert.match(await windowSensor.innerText(), /0011223344556601/);
  await windowSensor.click();
  await clean();
  await watch.focus();
  await p.keyboard.press("Enter");
  assert.match(await watch.innerText(), /11:22:33:44:55:66/);
  await p.keyboard.press("Escape");
  await clean();
  await p.click("#settings");
  await clean();
  assert(await p.isHidden("#backups"));
  assert(await p.isHidden("#receiverForm"));
  await p.click("#close");
  for (const page of ["devices", "channels", "events", "map", "monitor"]) {
    await p.click("[data-page=" + page + "]");
    if (page === "devices") {
      await p.waitForSelector(".sender");
      assert(await p.isVisible("#knownDevices"));
      assert(await p.isHidden("#importPanel"));
      assert.match(await p.innerText("#ranking"), /PrivateWatch/);
      assert.match(await p.innerText("#inventory"), /PrivateLabel/);
      const savedWatch = p
        .locator("#inventory>div")
        .filter({ hasText: "PrivateWatch" })
        .locator(".addressMask");
      await checkReveal(savedWatch, "#inventory > div");
      assert.match(await savedWatch.innerText(), /11:22:33:44:55:66/);
      await p.evaluate(() => window.dispatchEvent(new Event("blur")));
      await clean();
      const rankedWatch = p
        .locator(".sender")
        .filter({ hasText: "PrivateWatch" })
        .locator(".addressMask");
      await checkReveal(rankedWatch, ".sender");
      assert.match(await rankedWatch.innerText(), /11:22:33:44:55:66/);
      await p.waitForFunction(
        () => !document.querySelector('[aria-pressed="true"].addressMask'),
        null,
        { timeout: 14000 },
      );
      await clean();
    }
    if (page === "map") assert(await p.evaluate(() => positions[0][0] !== 17));
    await clean();
  }
  for (const width of [1080, 986, 770, 390, 320]) {
    await p.setViewportSize({ width, height: 850 });
    assert((await p.evaluate(() => document.body.scrollWidth)) <= width);
  }
  await p.click("#privacyBadge");
  await reload("#privacyToggle");
  await p.waitForSelector(".heard");
  assert.match(await p.innerText("#liveRows"), /PrivateLabel/);
  assert.equal(await p.evaluate(() => positions[0][0]), 17);
  await p.click("[data-page=map]");
  const plan = await p.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    c.getContext("2d").fillRect(0, 0, 32, 64);
    return c.toDataURL().split(",")[1];
  });
  await p.setInputFiles("#image", {
    name: "plan.png", mimeType: "image/png", buffer: Buffer.from(plan, "base64"),
  });
  await p.waitForFunction(() => profile.map.ratio === 1);
  const [wall, background] = await p.evaluate(async () => {
    const image = new Image();
    image.src = Profiles.load().map.image;
    await image.decode();
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.drawImage(image, 0, 0);
    return [16, 48].map((x) => ctx.getImageData(x, 32, 1, 1).data[0]);
  });
  assert(wall < 10 && background > 245);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: migration, export, validation, restore, privacy across all views and unmasking",
  );
} finally {
  await browser.close();
}
