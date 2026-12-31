"use strict";
// One versioned document for all persistently configured dashboard data.
// Streamer mode and Wi-Fi analysis width stay local to the viewing browser.
const Profiles = (() => {
  const key = "airtrace.profile.v1",
    privacyKey = "airtrace.streamer";
  const sources = ["ZHA", "Zigbee2MQTT", "Bluetooth", "UniFi"];
  const oldKeys = [
    "networks.v1",
    "senderNames.v1",
    "positions.live",
    "plan",
    "ratio",
    "liveInterval",
    "liveSort",
  ];
  const empty = () => ({
    format: "airtrace",
    version: 1,
    networks: {},
    overrides: {},
    map: { positions: [], image: null, ratio: 1.7 },
    preferences: { liveInterval: "250", liveSort: "frames", liveSize: "12" },
  });
  const record = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const text = (v) => typeof v === "string" && v.length <= 120;
  const short = (v) => typeof v === "string" && /^[A-F0-9]{4}$/.test(v);
  const ieee = (v) => typeof v === "string" && /^[A-F0-9]{16}$/.test(v);
  const mac = (v) =>
    typeof v === "string" && /^(?:[A-F0-9]{2}:){5}[A-F0-9]{2}$/.test(v);
  function check(ok) {
    if (!ok)
      throw Error("Invalid Airtrace configuration. No settings changed.");
  }
  function fields(obj, keys) {
    check(record(obj) && Object.keys(obj).every((k) => keys.includes(k)));
  }
  function validate(p) {
    fields(p, [
      "format",
      "version",
      "networks",
      "overrides",
      "matter",
      "receiverDescriptions",
      "wifiGroups",
      "myAps",
      "apGroups",
      "map",
      "preferences",
    ]);
    check(p.format === "airtrace" && p.version === 1);
    if (p.receiverDescriptions !== undefined) {
      const descriptions = p.receiverDescriptions;
      check(record(descriptions) && Object.keys(descriptions).length <= 8);
      for (const [receiver, value] of Object.entries(descriptions))
        check(
          receiver.trim() && typeof value === "string" &&
          value.length > 0 && value.length <= 64 && value === value.trim() &&
          !/[\u0000-\u001f\u007f]/.test(value),
        );
    }
    if (p.wifiGroups !== undefined) {
      check(record(p.wifiGroups));
      for (const [id, group] of Object.entries(p.wifiGroups))
        check(mac(id) && ["home", "other"].includes(group));
    }
    if (p.myAps !== undefined)
      check(
        Array.isArray(p.myAps) &&
          p.myAps.every(mac) &&
          new Set(p.myAps).size === p.myAps.length,
      );
    // Keep wifiGroups intact: pre-0.20 profiles use it for collection.
    // An explicitly empty list must never bring a deleted group back.
    if (p.apGroups === undefined) {
      const aps = p.myAps ?? Object.keys(p.wifiGroups || {}).filter(
        (id) => p.wifiGroups[id] === "home",
      );
      p.apGroups = aps.length ? [{ id: "home", name: "My Wi-Fi", aps }] : [];
    }
    delete p.myAps;
    check(Array.isArray(p.apGroups));
    const ids = new Set(), names = new Set(["ungrouped"]);
    for (const group of p.apGroups) {
      fields(group, ["id", "name", "aps"]);
      const { id, name, aps } = group;
      check(typeof id === "string" && /^(home|[a-f0-9]{16})$/.test(id) && !ids.has(id));
      check(typeof name === "string" && name.length > 0 && name.length <= 40 &&
        name === name.trim() && !/[\u0000-\u001f\u007f]/.test(name) &&
        !names.has(name.toLowerCase()));
      check(Array.isArray(aps) && aps.every(mac) && new Set(aps).size === aps.length);
      ids.add(id);
      names.add(name.toLowerCase());
    }
    fields(p.networks, [...sources, "Thread"]);
    for (const [src, net] of Object.entries(p.networks)) {
      if (net === null) continue;
      if (src === "Thread") {
        fields(net, ["channel", "pan"]);
        check(Number.isInteger(net.channel) && net.channel >= 11 && net.channel <= 26);
        check(short(net.pan) && net.pan !== "FFFF");
        continue;
      }
      if (src === "UniFi") {
        fields(net, ["devices", "links"]);
        if (net.links !== undefined) {
          check(record(net.links) && Object.keys(net.links).length <= 4000);
          for (const [id, link] of Object.entries(net.links)) {
            fields(link, [
              "ap",
              "ssid",
              "bssid",
              "at",
              "timed",
              "disconnected",
              "radio",
              "previous",
              "importedBssid",
              "unverified",
            ]);
            check(
              mac(id) &&
                text(link.ap) &&
                text(link.ssid) &&
                (link.bssid === "" || mac(link.bssid)) &&
                Number.isSafeInteger(link.at) &&
                link.at > 0 &&
                link.at < 8640000000000000 &&
                typeof link.timed === "boolean" &&
                typeof link.disconnected === "boolean" &&
                (link.unverified === undefined ||
                  (link.unverified === true && !link.radio)) &&
                (link.radio === undefined || link.radio === true) &&
                (link.previous === undefined || mac(link.previous)) &&
                (link.importedBssid === undefined || mac(link.importedBssid)),
            );
          }
        }
        check(Array.isArray(net.devices) && net.devices.length <= 4000);
        const seen = new Set();
        for (const d of net.devices) {
          fields(d, ["name", "mac", "role"]);
          const id = d.role + "-" + d.mac;
          check(
            text(d.name) &&
              d.name.trim() &&
              mac(d.mac) &&
              ["client", "ap"].includes(d.role) &&
              !seen.has(id),
          );
          seen.add(id);
        }
        continue;
      }
      fields(net, ["channel", "pan", "shortAddresses", "devices"]);
      check(
        net.channel == null ||
          (Number.isInteger(net.channel) &&
            net.channel >= 11 &&
            net.channel <= 26),
      );
      check(net.pan === undefined || short(net.pan));
      if (net.shortAddresses !== undefined) {
        check(record(net.shortAddresses));
        for (const [addr, nwk] of Object.entries(net.shortAddresses))
          check(ieee(addr) && short(nwk));
      }
      if (net.devices === undefined) continue;
      check(Array.isArray(net.devices) && net.devices.length <= 4000);
      for (const d of net.devices) {
        fields(d, ["name", "model", "mac", "ieee", "nwk", "registry"]);
        check(
          text(d.name) &&
            d.name.trim() &&
            (d.model === undefined || text(d.model)),
        );
        check(d.registry === undefined || typeof d.registry === "boolean");
        check(d.mac === undefined || (src === "Bluetooth" && mac(d.mac)));
        check(d.ieee === undefined || (src !== "Bluetooth" && ieee(d.ieee)));
        check(d.nwk === undefined || (src !== "Bluetooth" && short(d.nwk)));
      }
    }
    const meshKey = (id) => /^(?:1[1-9]|2[0-6])-[A-F0-9]{4}\/(?:[A-F0-9]{4}|[A-F0-9]{16})$/.test(id);
    check(record(p.overrides));
    for (const [id, name] of Object.entries(p.overrides)) {
      check(text(name) && name.trim() && (meshKey(id) ||
        (/^(0|classic|ap|client)-/.test(id) && mac(id.split("-")[1]) && id.split("-").length === 2)));
    }
    if (p.matter !== undefined) {
      check(record(p.matter));
      for (const [id, tagged] of Object.entries(p.matter))
        check(tagged === true && ((id.startsWith("client-") && mac(id.slice(7))) ||
          (meshKey(id) && !id.includes("-FFFF/"))));
    }
    const { map, preferences } = p;
    fields(map, ["positions", "image", "ratio"]);
    check(
      Array.isArray(map.positions) &&
        map.positions.length <= 64 &&
        map.positions.every(
          (pos) =>
            Array.isArray(pos) &&
            pos.length === 2 &&
            pos.every((n) => Number.isFinite(n) && n >= 0 && n <= 100),
        ),
    );
    check(Number.isFinite(map.ratio) && map.ratio > 0 && map.ratio <= 1600);
    check(
      map.image === null ||
        (typeof map.image === "string" &&
          /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(
            map.image,
          )),
    );
    fields(preferences, ["liveInterval", "liveSort", "liveSize"]);
    if (preferences.liveSize === undefined) preferences.liveSize = "12";
    check(["8", "12", "16", "24", "40", "100"].includes(preferences.liveSize));
    check(
      ["250", "500", "1000", "2000", "5000", "10000"].includes(
        preferences.liveInterval,
      ),
    );
    check(
      ["frames", "fewest", "recent", "name", "channel"].includes(
        preferences.liveSort,
      ),
    );
    return p;
  }
  // Both device file imports and HA template results flow through this path.
  // A model or name isn't a physical identity. Never combine devices by name.
  function merge(previous, incoming) {
    const old = previous || {},
      net = { ...old, ...incoming };
    if (old.pan && incoming.pan && old.pan !== incoming.pan)
      throw Error(
        "Different PAN. Back up your settings and clear this network before replacing it.",
      );
    if (old.pan || incoming.pan) net.pan = incoming.pan ?? old.pan;
    if (old.channel || incoming.channel)
      net.channel = incoming.channel ?? old.channel;
    const devices = [],
      byId = new Map();
    const incomingAnonymous = incoming.devices.some(
      (d) => !d.mac && !d.ieee && !d.nwk,
    );
    for (const d of [
      ...(old.devices || []).filter(
        (d) => !incomingAnonymous || d.mac || d.ieee || d.nwk,
      ),
      ...incoming.devices,
    ]) {
      const id = d.role ? d.role + "-" + d.mac : d.mac || d.ieee;
      const key = id || (d.nwk && "nwk-" + d.nwk);
      const existing = key && byId.get(key);
      if (existing) {
        if (!existing.registry || d.registry) existing.name = d.name;
        if (d.registry) existing.registry = true;
        if (d.model) existing.model = d.model;
        if (d.nwk) existing.nwk = d.nwk;
      } else {
        const entry = { ...d };
        devices.push(entry);
        if (key) byId.set(key, entry);
      }
    }
    for (const d of devices)
      if (d.ieee && net.shortAddresses?.[d.ieee])
        d.nwk = net.shortAddresses[d.ieee];
    if (devices.length > 4000)
      throw Error("Too many devices for this network.");
    return { ...net, devices };
  }
  function save(p) {
    validate(p);
    localStorage.setItem(key, JSON.stringify(p));
    for (const k of oldKeys) localStorage.removeItem("airtrace." + k);
    return p;
  }
  function load() {
    const raw = localStorage.getItem(key);
    if (raw !== null) return validate(JSON.parse(raw));
    const p = empty(),
      get = (k) => localStorage.getItem("airtrace." + k);
    if (!oldKeys.some((k) => get(k) !== null)) return p;
    p.networks = JSON.parse(get("networks.v1") || "{}");
    p.overrides = JSON.parse(get("senderNames.v1") || "{}");
    p.map.positions = JSON.parse(get("positions.live") || "[]");
    p.map.image = get("plan");
    p.map.ratio = Number(get("ratio") || 1.7);
    for (const k in p.preferences)
      p.preferences[k] = get(k) || p.preferences[k];
    validate(p);
    for (const src of sources) {
      const net = p.networks[src];
      if (net?.devices) p.networks[src] = merge(null, net);
    }
    // Old keys survive a quota failure, and the in-memory profile can be exported.
    try {
      save(p);
    } catch {}
    return p;
  }
  return { key, privacyKey, sources, empty, validate, merge, load, save };
})();

// Read a UniFi DHCP export or a client list locally. Discard IPs, lease
// details and association metadata before anything enters the profile.
const UniFi = (() => {
  function csv(input) {
    // Terminate the final record even when the last field is empty.
    input += "\n";
    const firstLine = input.split(/\r?\n/, 1)[0];
    const delimiter = firstLine.includes("\t")
      ? "\t"
      : firstLine.match(/[,;]/)?.[0];
    if (!delimiter)
      throw Error("Expected a CSV header with MAC Address or BSSID.");
    const cell = new RegExp(
      '(?:"((?:[^"]|"")*)"|([^"' +
        delimiter +
        "\\r\\n]*))(" +
        delimiter +
        "|\\r\\n?|\\n|$)",
      "y",
    );
    const rows = [];
    let header,
      row = [];
    while (cell.lastIndex < input.length) {
      const match = cell.exec(input);
      if (!match) throw Error("Invalid CSV quoting. Check the export.");
      row.push(match[1]?.replaceAll('""', '"') ?? match[2]);
      if (match[3] === delimiter) continue;
      if (row.some((v) => v.trim())) {
        if (!header) header = row;
        else {
          if (row.length !== header.length)
            throw Error("Inconsistent CSV columns. Check the export.");
          rows.push(Object.fromEntries(header.map((key, i) => [key, row[i]])));
        }
      }
      row = [];
    }
    return rows;
  }
  function parse(input) {
    input = input.trim();
    let rows;
    if (/^[\[{]/.test(input)) {
      const list = JSON.parse(input);
      rows = Array.isArray(list) ? list : list?.data;
    } else rows = csv(input);
    if (!Array.isArray(rows)) throw Error("Expected a client list or CSV.");
    const devices = new Map();
    let skipped = 0;
    for (const raw of rows) {
      const r = Object.fromEntries(
        Object.entries(raw || {}).map(([k, v]) => [
          k.toLowerCase().replace(/[^a-z0-9]/g, ""),
          typeof v === "string" ? v.trim() : v,
        ]),
      );
      // In client exports, BSSID is the associated AP, never the client.
      const client = r.clientmac || r.macaddress || r.mac;
      const role =
        "clientmac" in r || "macaddress" in r || "mac" in r ? "client" : "ap";
      const addr = role === "client" ? client : r.bssid;
      const hex =
        typeof addr === "string" && addr.replace(/[:.-]/g, "").toUpperCase();
      const name = [
        r.alias,
        r.name,
        r.clientname,
        r.client,
        r.device,
        r.devicename,
        role === "ap" && r.apname,
        r.hostname,
      ].find(
        (v) =>
          typeof v === "string" &&
          v &&
          !/^(?:unknown|n\/a|null|-+|(?:\d+\.){3}\d+)$/i.test(v) &&
          !/^[a-f\d]{12}$/i.test(v.replace(/[:.-]/g, "")),
      );
      if (
        !name ||
        !hex ||
        !/^[A-F0-9]{12}$/.test(hex) ||
        /^0+$/.test(hex) ||
        parseInt(hex.slice(0, 2), 16) & 1 ||
        r.iswired === true ||
        /^(wired|vpn|ethernet|access point|ap)$/i.test(r.type) ||
        (r.role && r.role !== role)
      ) {
        skipped++;
        continue;
      }
      const mac = hex.match(/../g).join(":");
      const key = role + "-" + mac;
      if (devices.has(key) && devices.get(key).name !== name)
        throw Error("Conflicting names for one address. Check the export.");
      if (name.length > 120)
        throw Error("Shorten device names to 120 characters or less.");
      devices.set(key, { name, mac, role });
      if (devices.size > 4000)
        throw Error("Import up to 4,000 Wi-Fi addresses.");
    }
    if (!devices.size)
      throw Error(
        "No named addresses. Use MAC Address,Name for clients or BSSID,Name for APs.",
      );
    return {
      devices: [...devices.values()],
      skipped,
      links: connections("", rows),
    };
  }
  // Pair only adjacent iwconfig lines. A broken entry or a grep separator
  // must never carry a network name across to a different radio.
  function accessPoints(input) {
    if (input.length > 256000)
      throw Error("Paste the output for one AP at a time.");
    const rows = new Map();
    let header,
      skipped = 0;
    for (const line of input.split(/\r\n?|\n/)) {
      if (!line.trim()) continue;
      const previous = header;
      header = line.match(/^\s*\S+\s+IEEE\s+802\.11\S*\s+ESSID:\s*"(.*)"\s*$/i);
      if (!/^\s*Mode:Master\s+Frequency:/i.test(line)) continue;
      const radio = line.match(
        /^\s*Mode:Master\s+Frequency:\s*(\d+(?:\.\d+)?)\s*GHz\s+Access Point:\s*((?:[\da-f]{2}:){5}[\da-f]{2})\s*$/i,
      );
      if (!previous || !radio) {
        skipped++;
        continue;
      }
      const mhz = Math.round(Number(radio[1]) * 1000);
      if (mhz < 2400 || mhz >= 2500) {
        skipped++;
        continue;
      }
      const channel = (mhz - 2407) / 5;
      const mac = radio[2].toUpperCase();
      const ssid = previous[1];
      const old = rows.get(mac);
      if (old && (old.ssid !== ssid || old.channel !== channel))
        throw Error(
          "One BSSID has conflicting networks or channels. Paste fresh output from one AP.",
        );
      const issue =
        !Number.isInteger(channel) || channel < 1 || channel > 13
          ? "Unsupported frequency"
          : mac === "00:00:00:00:00:00" || parseInt(mac.slice(0, 2), 16) & 1
            ? "Invalid BSSID · check the AP address"
            : "";
      rows.set(mac, { mac, ssid, channel, issue });
    }
    if (!rows.size)
      throw Error(
        "No 2.4 GHz access points found. Include both the ESSID and Mode:Master lines.",
      );
    return { rows: [...rows.values()], skipped };
  }
  const indexes = new WeakMap();
  function find(devices, key) {
    if (!devices) return;
    if (!indexes.has(devices))
      indexes.set(
        devices,
        new Map(devices.map((d) => [d.role + "-" + d.mac, d])),
      );
    return indexes.get(devices).get(key);
  }
  // Prefer explicit columns. In unstructured selections, a MAC is an
  // anchor, never a reason to shift the remaining rows by one cell.
  function clipboard(input) {
    if (input.length > 4000000) throw Error("Paste a smaller selection.");
    input = input.replace(/[\u200B-\u200F\u2060\uFEFF]/g, "");
    const lines = input.split(/\r\n?|\n/).filter((l) => l.trim());
    if (!lines.length) throw Error("Paste a client list first.");
    const header = /^(?:mac(?: address)?|client mac|bssid)$/i;
    const table = lines.map((line) => line.split("\t").map((v) => v.trim()));
    const first = table[0];
    if (
      /^(?:\{\s*"|\[\s*\{)/.test(input.trimStart()) ||
      (first.length === 1 &&
        first[0]
          .split(/[,;]/)
          .some((v) => header.test(v.replaceAll('"', "").trim())))
    )
      return parse(input);
    if (
      first.length > 1 &&
      first.some((v) => header.test(v)) &&
      table.every((r) => r.length === first.length)
    )
      return parse(table.map((row) => row.map(quote).join(",")).join("\r\n"));
    const cells = table.flat().filter(Boolean);
    if (
      cells.length % 2 === 0 &&
      cells.slice(0, 2).some((v) => header.test(v)) &&
      cells
        .slice(0, 2)
        .some((v) => /^(?:client |device )?name|hostname/i.test(v))
    ) {
      const rows = [];
      for (let i = 0; i < cells.length; i += 2)
        rows.push(
          cells
            .slice(i, i + 2)
            .map(quote)
            .join(","),
        );
      return parse(rows.join("\r\n"));
    }
    return clientRows(cells);
  }
  function clientRows(cells) {
    const macPattern =
      /(?<![\da-f:.\-])(?:(?:[a-f\d]{2}[:-]){5}[a-f\d]{2}|[a-f\d]{12}|(?:[a-f\d]{4}\.){2}[a-f\d]{4})(?![\da-f:.\-])/gi;
    const suffixPattern = /(?:^|\s|\()([a-f\d]{2})[:-]([a-f\d]{2})\)?$/i;
    const metadata =
      /^(?:[\s\d.,%+–—−-]+|(?:\d+\.){3}\d+|(?:mac(?: address)?|client mac|client devices?|name|hostname|ip address|type|connection|network|signal|experience|device|offline|online|connected|disconnected|wireless|wired|wi-?fi(?: [\d.]+)?|ethernet|excellent|good|poor|unknown|n\/a|default|actions?|more|details|show all)|[-−+]?\d+(?:\.\d+)?\s*(?:dBm|GHz|MHz|[kmg]?b(?:ps|\/s)?|ms|s|min|h|days?))$/i;
    const tokens = [],
      addresses = [];
    function addText(text) {
      text = text
        .trim()
        .replace(/^(?:client )?mac(?: address)?\s*:?$/i, "")
        .trim();
      if (!text || text.length > 130 || metadata.test(text)) return;
      const match = text.match(suffixPattern);
      if (match) {
        const suffix = (match[1] + match[2]).toUpperCase();
        const name = text.slice(0, match.index).trim();
        if (!name && tokens.at(-1)?.name && !tokens.at(-1).suffix) {
          tokens.at(-1).suffix = suffix;
          return;
        }
        if (name) tokens.push({ name, suffix, original: text });
      } else tokens.push({ name: text, original: text });
    }
    for (const cell of cells) {
      let start = 0;
      for (const match of cell.matchAll(macPattern)) {
        addText(cell.slice(start, match.index));
        const hex = match[0].replace(/[:.-]/g, "").toUpperCase();
        const mac = hex.match(/../g).join(":");
        addresses.push(tokens.length);
        if (addresses.length > 12000) throw Error("Paste a smaller selection.");
        tokens.push({ mac, suffix: hex.slice(-4) });
        start = match.index + match[0].length;
      }
      addText(cell.slice(start));
    }
    if (!addresses.length)
      throw Error(
        "No full MAC addresses found. Include the MAC Address column.",
      );
    // UniFi repeats a user-defined alias on consecutive lines before
    // its MAC, without the suffix used on automatically generated names.
    function aliasBefore(index) {
      const last = tokens[index - 1],
        prev = tokens[index - 2];
      return last?.original && last.original === prev?.original
        ? last.original
        : "";
    }
    const matches = new Map();
    let skipped = 0;
    // A clean, alternating list can start with either field. In a noisy
    // selection look between neighbouring MACs for a matching name suffix.
    const paired =
      tokens.length === addresses.length * 2 &&
      addresses.every((pos, i) => pos === 2 * i + addresses[0]) &&
      addresses[0] < 2;
    for (const [i, pos] of addresses.entries()) {
      const { mac, suffix } = tokens[pos];
      if (mac === "00:00:00:00:00:00" || parseInt(mac.slice(0, 2), 16) & 1) {
        skipped++;
        continue;
      }
      const before = tokens.slice((addresses[i - 1] ?? -1) + 1, pos);
      const after = tokens.slice(pos + 1, addresses[i + 1]);
      // A matching suffix or repeated alias before an address establishes
      // the order for mixed lists. Do not borrow the next device's alias.
      const candidates = [...before, ...after];
      const names = new Set(
        candidates.filter((t) => t.suffix === suffix).map((t) => t.name),
      );
      let name = aliasBefore(pos);
      if (!name && names.size === 1) name = [...names][0];
      else if (!name && !names.size && paired) {
        const partner = tokens[pos ^ 1];
        if (!partner.suffix || addresses.length === 1) name = partner.original;
      }
      if (name.length > 120) name = "";
      const previous = matches.get(mac);
      const row = previous || { mac, role: "client", name: "", options: [] };
      if (name && row.name && row.name !== name) row.conflict = true;
      if (name) row.name = name;
      if (row.conflict) row.name = "";
      const nearby = candidates
        .filter((t) => !t.suffix || t.suffix === suffix)
        .map((t) => t.name);
      row.options = [...new Set([...row.options, ...nearby])].slice(0, 12);
      matches.set(mac, row);
      if (matches.size > 4000)
        throw Error("Import up to 4,000 Wi-Fi addresses.");
    }
    if (!matches.size) throw Error("No valid client MAC addresses found.");
    const tail = tokens.slice(addresses.at(-1) + 1);
    const incomplete = tail.filter(
      (t) => t.suffix && t.suffix !== tokens[addresses.at(-1)].suffix,
    ).length;
    return { devices: [...matches.values()], skipped, incomplete };
  }
  const quote = (value) => '"' + value.replaceAll('"', '""') + '"';
  function download(devices) {
    const role = devices[0].role;
    const rows = [role === "ap" ? "BSSID,Name" : "MAC Address,Name"];
    for (const { mac, name } of devices) {
      // Prefix spreadsheet formulas with an apostrophe when exporting.
      const safe = /^[=+@\-\t\r\n]/.test(name) ? "'" + name : name;
      rows.push(mac + "," + quote(safe));
    }
    return "\uFEFF" + rows.join("\r\n") + "\r\n";
  }
  // Derived from the same immutable records used by client rows. Rebuild
  // only on a new links object, never once per AP per live refresh.
  const radioCache = new WeakMap();
  function clientsFor(links, id) {
    if (!links) return;
    if (!radioCache.has(links)) {
      const radios = new Map();
      const bucket = (bssid) => {
        if (!radios.has(bssid)) radios.set(bssid, { last: [], former: [] });
        return radios.get(bssid);
      };
      const newest = Object.entries(links).sort((a, b) => b[1].at - a[1].at);
      for (const pair of newest) {
        const link = pair[1];
        if (link.bssid) {
          const ap = bucket(link.bssid);
          ap[link.disconnected ? "former" : "last"].push(pair);
        }
        if (link.previous && link.previous !== link.bssid)
          bucket(link.previous).former.push(pair);
      }
      radioCache.set(links, radios);
    }
    return radioCache.get(links).get(id);
  }
  function connections(input, clientRows) {
    if (input.length > 8 * 1024 * 1024)
      throw Error("Choose a connection export under 8 MB.");
    const links = {};
    const clean = (value) =>
      String(value ?? "")
        .trim()
        .slice(0, 120);
    const mac = (value) => {
      const h = clean(value).replace(/[:.-]/g, "").toUpperCase();
      return /^[\dA-F]{12}$/.test(h) &&
        !/^0+$/.test(h) &&
        !(parseInt(h.slice(0, 2), 16) & 1)
        ? h.match(/../g).join(":")
        : "";
    };
    const imported = Date.now();
    function add(id, ap, ssid, bssid, date, disconnected) {
      const address = mac(id),
        radio = mac(bssid);
      if (!address || (!clean(ap) && !clean(ssid) && !radio && !disconnected))
        return;
      const time = /^\d{10,13}$/.test(date)
        ? +date * (String(date).length === 10 ? 1000 : 1)
        : Date.parse(date);
      const timed =
        Number.isFinite(time) && time > 0 && time <= imported + 300000;
      const at = timed ? time : imported;
      if (links[address]?.at > at) return;
      links[address] = {
        ap: clean(ap),
        ssid: clean(ssid),
        bssid: radio,
        at,
        timed,
        disconnected,
      };
    }
    if (input.includes("CEF:")) {
      for (const line of input.split(/\r?\n/)) {
        const event = line.match(
          /\|WiFi Client (Connected|Disconnected|Roamed|Roaming)\|/i,
        );
        if (!event) continue;
        const values = Object.create(null);
        const extension = line
          .slice(event.index + event[0].length)
          .replace(/^[^|]*\|/, "");
        for (const m of extension.matchAll(
          /(?:^|\s)(\w+)=((?:[^\s]|\s(?!\w+=))*)/g,
        ))
          values[m[1].toLowerCase()] = m[2].replace(/\\([=\\|])/g, "$1");
        const off = event[1].toLowerCase() === "disconnected";
        const date =
          values.unifiutctime ||
          line
            .slice(0, line.indexOf("CEF:"))
            .match(/\d{4}-\d\d-\d\dT[^ ]+/)?.[0];
        add(
          values.unificlientmac,
          off
            ? values.unifilastconnectedtodevicename
            : values.unificonnectedtodevicename,
          values.unifiwifiname,
          values.unifibssid,
          date,
          off,
        );
      }
    } else {
      const data =
        clientRows ??
        (/^[\[{]/.test(input.trim()) ? JSON.parse(input) : csv(input.trim()));
      const rows = Array.isArray(data) ? data : data?.data;
      if (!Array.isArray(rows))
        throw Error("Choose a UniFi connection export.");
      for (const raw of rows) {
        const row = Object.fromEntries(
          Object.entries(raw || {}).map(([k, v]) => [
            k.toLowerCase().replace(/[^a-z0-9]/g, ""),
            v,
          ]),
        );
        if (
          row.iswired === true ||
          /^(wired|ethernet|vpn|ap|access point)$/i.test(row.type) ||
          row.role === "ap"
        )
          continue;
        add(
          row.clientmac || row.macaddress || row.mac,
          row.apname || row.accesspoint || row.connectedto || row.ap,
          row.ssid || row.essid || row.wifiname || row.wifissid,
          row.bssid,
          row.lastseen || row.timestamp || row.at,
          /^(offline|disconnected)$/i.test(row.status),
        );
      }
    }
    if (!clientRows && !Object.keys(links).length)
      throw Error(
        "No Wi-Fi connections found. Include client MAC and SSID, AP name or BSSID.",
      );
    if (Object.keys(links).length > 4000)
      throw Error("Choose up to 4,000 clients.");
    return links;
  }
  return {
    parse,
    find,
    clipboard,
    accessPoints,
    download,
    connections,
    clientsFor,
  };
})();
