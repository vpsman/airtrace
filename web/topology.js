"use strict";

// Edges require radio or controller evidence and two recent senders.
function createTopology() {
  const protocols = {
    wifi: { name: "Wi-Fi", icon: "wifi", tone: "#53e4c3" },
    zigbee: { name: "Zigbee", icon: "mesh", tone: "#ff6865" },
    ble: { name: "Bluetooth", icon: "bluetooth", tone: "#8abaff" },
    audio: { name: "Wireless audio", icon: "audio", tone: "#c4a5ff" },
  };
  const kinds = Object.keys(protocols);
  const networks = ["wifi", "zigbee"];
  // Bound the SVG and its animated edges on very busy sites.
  const limit = 96;
  const drawings = {
    router: "M3 13h18v7H3zM6 13V5m12 8V5M6 16.5h.1m3 0h.1M10 8q2-2 4 0M8 5q4-4 8 0",
    laptop: "M4 16V5h16v11M2 16h20l-2 3H4z",
    bulb: "M9 16c0-3-4-4-4-8a7 7 0 0 1 14 0c0 4-4 5-4 8zM9 19h6m-5 3h4",
    motion:
      "M5 5a10 10 0 0 0 0 14M8 8a6 6 0 0 0 0 8m8-8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14M10 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
    temperature: "M9 13V5a3 3 0 0 1 6 0v8a5 5 0 1 1-6 0M12 9v9m6-12h2m-2 4h2",
    headphones:
      "M3 15V11a9 9 0 0 1 18 0v4M3 14q0-2 2-2h3v9H5q-2 0-2-2zM21 14q0-2-2-2h-3v9h3q2 0 2-2z",
    speaker:
      "M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2M12 6v.5m-4 8a4 4 0 1 0 8 0 4 4 0 1 0-8 0",
    tracker: "M20 10q0 5-8 12-8-7-8-12a8 8 0 1 1 16 0M9 10a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
    receiver:
      "M4 14h16q2 0 2 2v3q0 2-2 2H4q-2 0-2-2v-3q0-2 2-2M6 17.5h.1m3 0h.1M5 6q7-6 14 0M8 9q4-4 8 0m-4 2h.01",
  };
  function glyph(icon, size) {
    return `<svg x="${-size / 2}" y="${-size / 2}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${drawings[icon] || icons[icon]}"/></svg>`;
  }
  function deviceIcon(row, name, kind) {
    if (row.wifi === "ap") return "router";
    if (row.audio) return row.audio === "tx" ? "antenna" : "receiver";
    for (const [pattern, icon] of [
      [/headphone|headset|earbud/i, "headphones"],
      [/laptop|desktop|macbook/i, "laptop"],
      [/sensor|thermo/i, "temperature"],
      [/lamp|light|bulb/i, "bulb"],
      [/motion/i, "motion"],
      [/speaker/i, "speaker"],
      [/tracker|tag\b/i, "tracker"],
    ])
      if (pattern.test(name)) return icon;
    return row.wifi ? "client" : protocols[kind].icon;
  }

  const graph = $("topGraph"),
    scene = $("topScene"),
    panel = $("topInfo");
  let nodes = new Map(),
    links = [],
    now = 0,
    frozen = false,
    connected = false;
  let filter = "",
    selected = null,
    offset = 0,
    portrait = false;
  function snapshot(data) {
    now = data.now;
    const pans = observedPans(),
      next = new Map();
    for (const r of data.senders) {
      const kind = r.wifi ? "wifi" : r.channel ? "zigbee" : "ble";
      const label = lookup(r, pans);
      const coordinator = kind === "zigbee" && r.id.endsWith("/0000") && !r.id.startsWith("FFFF/");
      const name = streamer
        ? streamerTitle(r, label)
        : label?.name || wifiCaption(r) || (coordinator ? "PAN " + r.id.split("/")[0] : r.id);
      const role = r.wifi
        ? r.wifi === "ap"
          ? "Access point"
          : "Wi-Fi client"
        : coordinator
          ? "Likely Zigbee coordinator"
          : r.channel
            ? "Zigbee / 802.15.4"
            : "BLE advertiser";
      next.set(senderKey(r), {
        r,
        kind,
        name,
        role,
        root: r.wifi === "ap" || coordinator,
        icon: coordinator ? "antenna" : deviceIcon(r, name, kind),
      });
    }
    for (const r of audioRows(data.audio)) {
      if (!r.last || now - r.last >= 300000) continue;
      const tx = r.audio === "tx",
        name = tx ? "Transmitter" : "Receiver";
      r.history = data.audio.history?.map((h) => [h[0], h[tx ? 1 : 2]]);
      next.set(r.audio, {
        r,
        kind: "audio",
        name,
        role: "Wireless audio · ESB",
        icon: deviceIcon(r, name),
      });
    }
    // Preserve map positions when the stream reorders rows by last activity.
    for (const key of nodes.keys()) if (!next.has(key)) nodes.delete(key);
    for (const [key, n] of next) nodes.set(key, { ...n, key, peers: [] });
    const evidence = new Map();
    function connect(a, b, source, at) {
      if (!b || b === a) return;
      const key = JSON.stringify([a.key, b.key].sort());
      if (!evidence.has(key) || evidence.get(key).at < at) evidence.set(key, { a, b, source, at });
    }
    const wifi = !streamer && wifiLinks();
    for (const n of nodes.values()) {
      const { r, kind } = n;
      if (r.wifi === "client") {
        const link = wifi?.[r.id];
        if (link?.bssid && !link.disconnected)
          connect(
            n,
            nodes.get("ap-" + link.bssid),
            link.radio
              ? "Last AP · radio"
              : link.unverified
                ? "Unverified import"
                : link.timed
                  ? "Last AP · UniFi"
                  : "Imported AP",
            link.at,
          );
      } else if (kind === "zigbee") {
        const pan = r.id.split("/")[0];
        if (pan !== "FFFF")
          for (const [dst, at] of r.peers || [])
            connect(n, nodes.get(r.channel + "-" + pan + "/" + dst), "Unicast frame", at);
      } else if (r.audio === "rx") connect(n, nodes.get("tx"), "Audio ACK", r.last);
    }
    links = [...evidence.values()];
    let id = 0;
    for (const n of nodes.values()) n.index = id++;
    for (const edge of links) {
      edge.a.peers.push(edge);
      edge.b.peers.push(edge);
    }
    if (!nodes.has(selected)) selected = null;
  }

  // Follow actual neighbours from APs and coordinator addresses first.
  // Distance is for layout only. Cycles and cross-links remain visible.
  function cluster(group) {
    const pending = new Set(group);
    const ordered = [];
    const roots = group
      .filter((n) => n.root)
      .sort((a, b) => Number(!!b.peers.length) - Number(!!a.peers.length));
    for (const seed of [...roots, ...group.filter((n) => n.peers.length), ...group]) {
      if (!pending.delete(seed)) continue;
      const queue = [seed];
      seed.depth = 0;
      seed.parent = null;
      for (const n of queue) {
        ordered.push(n);
        for (const { a, b } of n.peers) {
          const peer = n === a ? b : a;
          if (!peer.root && pending.delete(peer)) {
            peer.depth = n.depth + 1;
            peer.parent = n;
            queue.push(peer);
          }
        }
      }
    }
    return ordered;
  }

  function pagesOf(group) {
    const pages = [];
    for (const node of group) {
      let sheet = pages.at(-1);
      if (!sheet || sheet.length === limit) {
        sheet = [];
        pages.push(sheet);
        // Repeat the branch point if a busy AP or relay spans two pages.
        if (node.parent) sheet.push(node.parent);
      }
      sheet.push(node);
    }
    return pages;
  }

  // Keep branches at the top, followed by unlinked radios. Choose the grid
  // that fits the largest readable cells, allowing wide tiers to wrap.
  function layout(visible, width, height) {
    const present = new Set(visible);
    const linked = visible.filter((n) => n.peers.some((e) => present.has(e.a) && present.has(e.b)));
    const single = visible.filter((n) => !linked.includes(n));
    const tiers = [];
    for (const n of linked) (tiers[n.kind === "audio" ? 0 : n.depth] ??= []).push(n);
    if (single.length) tiers.push(single);
    // Fold unusually deep chains into reading order instead of shrinking
    // each hop to a separate row a few pixels high.
    if (tiers.filter(Boolean).length > Math.floor((height - 52) / 46))
      tiers.splice(0, tiers.length, visible);
    let best;
    for (let cols = 1; cols <= visible.length; cols++) {
      const rows = tiers.reduce((sum, tier) => sum + Math.ceil(tier.length / cols), 0);
      const size = Math.min((width - 22) / cols, (height - 52) / rows);
      if (!best || size > best.size) best = { size, cols };
    }
    const lanes = [];
    for (const tier of tiers.filter(Boolean)) {
      const rows = Math.ceil(tier.length / best.cols);
      const columns = Math.ceil(tier.length / rows);
      // Fill down under the same AP before moving to the next branch.
      for (let i = 0; i < rows; i++) {
        lanes.push(
          tier[0].r.wifi === "client" && tier[0].parent
            ? tier.filter((_, j) => j % rows === i)
            : tier.slice(i * columns, (i + 1) * columns),
        );
      }
    }
    const positions = columnsFor(lanes, width);
    const pitch = Math.min((height - 52) / lanes.length, filter ? 174 : 146);
    const start = 44 + (height - 52 - pitch * lanes.length) / 2;
    const size = Math.min(best.size, pitch);
    lanes.forEach((lane, j) => {
      for (const n of lane) {
        const [x, space] = positions.get(n);
        // A common baseline keeps every label clear of the next row.
        const cell = Math.min(size, space);
        positions.set(n, { pos: [x, start + (j + 0.5) * pitch - cell * 0.11], space, cell });
      }
    });
    return positions;
  }

  function columnsFor(lanes, w) {
    const location = new Map();
    for (const lane of lanes) {
      const space = Math.min((w - 22) / lane.length, filter ? 220 : 170);
      lane.forEach((n, i) => location.set(n, [w / 2 + space * (i - (lane.length - 1) / 2), space]));
    }
    // Centre each AP above its own clients, including an empty slot for
    // radios with no observed clients. Unlinked clients keep separate slots.
    const [radios, clients] = lanes;
    if (
      lanes.length === 2 &&
      radios.every((n) => n.r.wifi === "ap") &&
      clients.every((n) => n.r.wifi === "client")
    ) {
      const unlinked = clients.filter((n) => !radios.includes(n.parent));
      const branches = radios.map((ap) => clients.filter((n) => n.parent === ap));
      const count = branches.reduce((sum, b) => sum + Math.max(1, b.length), unlinked.length);
      const space = Math.min((w - 22) / count, filter ? 260 : 215);
      if (space >= 98) {
        let left = (w - space * count) / 2;
        branches.forEach((branch, i) => {
          const span = space * Math.max(1, branch.length);
          location.set(radios[i], [left + span / 2, span]);
          branch.forEach((n, j) => location.set(n, [left + (j + 0.5) * space, space]));
          left += span;
        });
        unlinked.forEach((n, j) => location.set(n, [left + (j + 0.5) * space, space]));
      }
    }
    return location;
  }

  const short = (s, n) => ([...s].length <= n ? s : [...s].slice(0, n - 1).join("") + "…");
  function vertex({ pos, space, cell }, n, dim) {
    const { name, kind, root, icon, r } = n;
    const radius = Math.min(root ? 30 : 23, cell * (root ? 0.235 : 0.195));
    const font = Math.min(root ? 15 : 13, Math.max(8, cell * 0.15), space / 5);
    const maxChars = Math.max(5, Math.min(22, Math.floor((space - 6) / (font * 0.61))));
    const label =
      name === r.id && name.includes(":")
        ? "…" + name.slice(maxChars >= 12 ? -11 : maxChars >= 9 ? -8 : -5)
        : short(name, maxChars);
    const fitText =
      label.length * font * 0.67 > space - 6
        ? `textLength="${space - 6}" lengthAdjust="spacingAndGlyphs"`
        : "";
    const caption =
      cell >= 112 && r.channel
        ? (root ? (r.wifi ? "AP" : "Coordinator") + " · " : "") + "Ch " + r.channel
        : "";
    const labelY = radius * 1.4 + font + 1;
    const ring = radius * 1.26;
    return `<g class="topVertex ${root ? "root" : ""} ${dim ? "dim" : ""} ${selected === n.key ? "chosen" : ""}" tabindex="0" role="button" aria-label="${esc(name)}" data-node="${n.index}" transform="translate(${pos})" style="color:${protocols[kind].tone}">
      <title>${esc(name)}</title>
      <circle class="aura" r="${radius * 3.4}" fill="url(#wash-${kind})"/>
      ${
        root
          ? `<circle r="${ring}" stroke="currentColor" stroke-opacity=".38" fill="none"/>
        ${cell > 92 ? `<circle r="${radius * 1.5}" fill="none" stroke="currentColor" stroke-opacity=".55" stroke-width="2" stroke-dasharray="1 6"/>` : ""}`
          : ""
      }
      <circle class="outline" r="${radius + 3}"/>
      <circle class="surface" r="${radius}"/>
      ${glyph(icon, radius * 1.15)}
      <text y="${labelY}" ${fitText} style="font-size:${font}px">${esc(label)}</text>
      ${caption ? `<text class="topSub" y="${labelY + 15}">${esc(caption)}</text>` : ""}
    </g>`;
  }

  function curve(a, b, kind, dim) {
    const [x, y] = a,
      [u, v] = b;
    const mid = (y + v) / 2;
    const d =
      y === v
        ? `M${x} ${y} Q${(x + u) / 2} ${y - 42} ${u} ${v}`
        : `M${x} ${y} C${x} ${mid} ${u} ${mid} ${u} ${v}`;
    return `<g class="topEdge ${dim ? "dim" : ""}" style="color:${protocols[kind].tone}"><path d="${d}"/><path class="topFlow" pathLength="100" d="${d}"/></g>`;
  }
  const defs = `<defs>${kinds.map((k) => `<radialGradient id="wash-${k}"><stop stop-color="${protocols[k].tone}" stop-opacity=".2"/><stop offset="1" stop-color="${protocols[k].tone}" stop-opacity="0"/></radialGradient>`).join("")}</defs>`;

  // Protocol headings are labels outside the graph. Every vertex is a sender.
  // Use the full canvas when only one family is present.
  function drawForest(groups, pages, current) {
    const width = portrait ? 420 : 1000;
    const families = (filter ? [filter] : networks).filter((k) => groups[k].length);
    const related = new Set(current?.peers.flatMap((e) => [e.a, e.b]));
    const shown = new Map();
    let titles = "",
      vertices = "",
      paths = "",
      x = 0,
      y = 0;
    const dual = !portrait && families.length === 2;
    // Give the busier network more space, without resizing for every packet.
    const ratio = Math.sqrt(
      Math.min(groups.wifi.length, limit) / Math.max(1, Math.min(groups.zigbee.length, limit)),
    );
    const split = Math.min(650, Math.max(350, Math.round((20 * ratio) / (ratio + 1)) * 50));
    for (const k of families) {
      const group = groups[k],
        p = protocols[k];
      const visible = filter ? pages[offset] : group.slice(0, limit);
      const w = dual ? (x ? width - x : split) : width;
      const h = portrait
        ? Math.min(780, Math.max(310, Math.ceil(Math.sqrt(visible.length)) * 84))
        : 606;
      const more = filter ? 0 : group.length - visible.length;
      const label = more
        ? "+" + more + " more"
        : group.length + " sender" + (group.length === 1 ? "" : "s");
      titles += `<g class="topSection" style="color:${p.tone}" transform="translate(${x + 26} ${y + 25})">
          ${glyph(p.icon, 18)}<text x="18" y="5">${p.name}</text>
          <path d="M${k === "audio" ? 135 : k === "ble" ? 102 : 83} 0 H${w - 146}" stroke="currentColor" opacity=".21"/>
          <g ${more ? `role="button" tabindex="0" data-filter="${k}" aria-label="${label}"` : ""}>
            <text class="topCount" x="${w - 50}" y="4">${label}</text>
          </g>
        </g>`;
      for (const [n, cell] of layout(visible, w, h)) {
        cell.pos[0] += x;
        cell.pos[1] += y;
        shown.set(n, cell.pos);
        vertices += vertex(cell, n, current && n !== current && !related.has(n));
      }
      if (portrait) y += h;
      else x += w;
    }
    for (const { a, b } of links)
      if (shown.has(a) && shown.has(b))
        paths += curve(
          shown.get(a),
          shown.get(b),
          a.kind,
          current && current !== a && current !== b,
        );
    const height = y || 606;
    graph.setAttribute("viewBox", `0 0 ${width} ${height}`);
    $("topStage").style.aspectRatio = width + "/" + height;
    transform();
    paint(scene, defs + paths + vertices + titles);
  }

  function chart(items, color) {
    const buckets = Array(30).fill(0);
    for (const { r } of items)
      for (const [age, n] of r.history || [])
        if (age >= 0 && age < 60) buckets[29 - Math.floor(age / 2)] += n;
    const max = Math.max(...buckets, 1);
    return `<svg class="topSpark" viewBox="0 0 120 34" preserveAspectRatio="none" aria-hidden="true" style="color:${color}">
      ${buckets
        .map((n, i) => {
          const h = 1 + (32 * n) / max;
          return `<rect x="${i * 4}" y="${34 - h}" width="2.7" height="${h}" rx="1" fill="currentColor" opacity="${n ? 0.85 : 0.25}"/>`;
        })
        .join("")}</svg>`;
  }
  function age(at) {
    if (!at) return "Unknown";
    const s = Math.max(0, Math.floor((now - at) / 1000));
    return s < 2
      ? "Just now"
      : s < 60
        ? s + "s ago"
        : s < 3600
          ? Math.floor(s / 60) + "m ago"
          : dateTime(at);
  }
  function detail(n) {
    const { name, kind, role, r, icon, peers } = n;
    const color = protocols[kind].tone;
    const facts = [
      ["Last heard", age(r.last)],
      [
        r.audio ? (r.audio === "tx" ? "Packets" : "ACKs") : "Frames",
        r.count.toLocaleString("en-GB") + " / min",
      ],
      ...(r.channel ? [["Channel", r.channel]] : []),
      ...(r.mhz ? [["Frequency", r.mhz + " MHz"]] : []),
      ...(!streamer && r.id ? [[kind === "zigbee" ? "PAN / address" : "MAC", r.id]] : []),
      ...(wifiCaption(r) ? [["SSID", wifiCaption(r)]] : []),
      ...(r.audio ? [["Telemetry", r.fresh ? "Fresh" : "Stale"]] : []),
    ];
    const messages = {
      wifi: streamer
        ? "AP links are hidden in streamer mode."
        : "No recorded AP link between visible senders.",
      zigbee:
        "No unicast hop between visible senders. A shared channel or PAN does not prove a route.",
      ble: "Bluetooth LE advertisements reveal individual senders. Pairings are not visible.",
      audio: "No recent receiver acknowledgement.",
    };
    return `<div class="topCap"><h2>Sender details</h2><button id="topClose" aria-label="Close sender details">×</button></div>
      <div class="topIdentity" style="color:${color}">${glyph(icon, 34)}<strong>${esc(name)}</strong><small>${role}</small></div>
      <div class="topFacts">${chart([n], color)}<small>Activity · last 60 seconds</small>
        <dl>${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
      </div>
      <h3>Recorded links · ${peers.length}</h3>
      ${peers.map((edge) => linkRow(edge, n)).join("") || `<p>${messages[kind]}</p>`}`;
  }
  function linkRow({ a, b, source, at }, from) {
    const peer = from === a ? b : a;
    const label = from ? esc(peer.name) : esc(a.name) + " " + svg("arrow") + " " + esc(b.name);
    return `<button class="topLink" data-node="${peer.index}" style="--tone:${protocols[a.kind].tone}">
        ${svg(protocols[a.kind].icon)}<span><b>${label}</b><small>${source} · ${age(at)}</small></span>${svg("forward")}</button>`;
  }
  function overview(items, groups) {
    const visible = new Set(items);
    const relevant = links.filter(({ a, b }) => visible.has(a) && visible.has(b));
    return `<div class="topCap"><h2>Network overview</h2>${svg("pulse")}</div>
      <div class="topCounts"><div><strong>${items.length}</strong>Senders</div><div><strong>${relevant.length}</strong>Recorded links</div></div>
      <h3>Activity <span>Last 60s</span></h3>
      ${kinds
        .map((k) => {
          const p = protocols[k];
          return `<button class="topGroup" data-filter="${k}" style="--tone:${p.tone}">${svg(p.icon)}${p.name}${chart(groups[k], p.tone)}<b>${groups[k].length}</b></button>`;
        })
        .join("")}
      <h3>${relevant.length > 8 ? "Latest links" : "Recorded links"}</h3>
      ${
        relevant
          .sort((a, b) => b.at - a.at)
          .slice(0, 8)
          .map((edge) => linkRow(edge))
          .join("") ||
        `<p>${filter === "ble" ? "Bluetooth advertisements do not reveal pairings." : "No links recorded between recent senders."}</p>`
      }
      <p>Senders stay visible for up to five minutes. Links show the last recorded AP, unicast hop or audio acknowledgement.</p>`;
  }

  // Avoid restarting live animations or replacing focused controls on each tick.
  const markup = new WeakMap();
  function paint(el, html) {
    if (markup.get(el) === html) return;
    const focused = el.contains(document.activeElement) ? document.activeElement : null;
    const index = Array.from(el.querySelectorAll("button,[tabindex]")).indexOf(focused);
    el.innerHTML = html;
    markup.set(el, html);
    if (index >= 0) el.querySelectorAll("button,[tabindex]")[index]?.focus({ preventScroll: true });
  }
  function render() {
    const q = $("topQuery").value.trim().toLowerCase();
    const all = [...nodes.values()];
    const matches = all.filter(
      (n) =>
        !q ||
        [n.name, n.role, streamer ? "" : n.r.id, wifiCaption(n.r)].some((v) =>
          v?.toLowerCase().includes(q),
        ),
    );
    const groups = Object.fromEntries(
      kinds.map((k) => [k, cluster(matches.filter((n) => n.kind === k))]),
    );
    const main = networks.flatMap((k) => groups[k]);
    const items = filter ? groups[filter] : main;
    const current = nodes.get(selected);
    const sheets = filter ? pagesOf(items) : [];
    const pages = sheets.length;
    offset = Math.max(0, Math.min(offset, pages - 1));
    $("topPages").hidden = !filter || pages <= 1;
    $("topPage").textContent = offset + 1 + " / " + pages;
    $("topPrev").disabled = offset === 0;
    $("topNext").disabled = offset + 1 >= pages;
    paint(
      $("topFilters"),
      ["", ...kinds]
        .map(
          (k) =>
            `<button data-filter="${k}" aria-pressed="${k === filter}" style="--tone:${protocols[k]?.tone || "#fff"}">${protocols[k]?.name || "Networks"}<span>${k ? groups[k].length : main.length}</span></button>`,
        )
        .join(""),
    );
    drawForest(groups, sheets, current);
    $("topEmpty").hidden = !!items.length;
    $("topEmpty").textContent = q
      ? "No matching senders"
      : !now
        ? "Waiting for the first live snapshot…"
        : filter
          ? "No recent " + protocols[filter].name + " senders"
          : "Listening for Wi-Fi and Zigbee senders…";
    paint(panel, current ? detail(current) : overview(items, groups));
    $("topStatus").textContent = frozen
      ? "Paused · " + clock(now)
      : connected
        ? "Live"
        : now
          ? "Reconnecting · " + clock(now)
          : "Connecting";
    $("topControls").classList.toggle("receiving", connected && !frozen);
    $("topology").classList.toggle("still", !connected || frozen);
    $("topPause").disabled = !now;
    paint($("topPause"), frozen ? svg("live") + "Resume" : svg("pause") + "Pause");
  }

  let zoom = 1,
    dx = 0,
    dy = 0,
    drag = null;
  function transform() {
    const cx = graph.viewBox.baseVal.width / 2,
      cy = graph.viewBox.baseVal.height / 2;
    const overflow = Math.max(0, zoom - 1);
    dx = Math.min(cx * overflow, Math.max(-cx * overflow, dx));
    dy = Math.min(cy * overflow, Math.max(-cy * overflow, dy));
    scene.setAttribute(
      "transform",
      `translate(${dx + cx * (1 - zoom)} ${dy + cy * (1 - zoom)}) scale(${zoom})`,
    );
    graph.classList.toggle("zoomed", zoom > 1);
  }
  function fit() {
    zoom = 1;
    dx = dy = 0;
    transform();
  }
  function focusGroup(k) {
    panel.scrollTop = 0;
    filter = k;
    offset = 0;
    selected = null;
    fit();
    render();
  }
  $("topology").onclick = (e) => {
    const b = e.target.closest("[data-filter],[data-node],[data-zoom],#topClose");
    if (!b) return;
    if (b.dataset.filter !== undefined) return focusGroup(b.dataset.filter);
    if (b.dataset.zoom) {
      if (b.dataset.zoom === "fit") return fit();
      zoom = Math.min(5, Math.max(0.5, zoom + (b.dataset.zoom === "in" ? 0.5 : -0.5)));
      transform();
      return;
    }
    const n = [...nodes.values()][Number(b.dataset.node)];
    selected = n?.key === selected ? null : n?.key;
    if (selected && panel.contains(b)) {
      $("topQuery").value = "";
      filter = n.kind;
      offset = pagesOf(cluster([...nodes.values()].filter((v) => v.kind === filter))).findIndex(
        (sheet) => sheet.includes(n),
      );
      fit();
    }
    panel.scrollTop = 0;
    render();
    if (matchMedia("(max-width: 980px)").matches)
      (selected ? panel : graph).scrollIntoView({ block: "nearest" });
  };
  graph.onkeydown = (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.closest("[data-node],[data-filter]")) {
      e.preventDefault();
      e.target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }
  };
  graph.onpointerdown = (e) => {
    if (zoom <= 1 || e.target.closest("[data-node],[data-filter]")) return;
    graph.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, dx, dy };
  };
  graph.onpointermove = (e) => {
    if (!drag) return;
    const scale = graph.getScreenCTM().a;
    dx = drag.dx + (e.clientX - drag.x) / scale;
    dy = drag.dy + (e.clientY - drag.y) / scale;
    transform();
  };
  graph.onlostpointercapture = () => {
    drag = null;
  };
  $("topPrev").onclick = () => {
    offset--;
    selected = null;
    fit();
    render();
  };
  $("topNext").onclick = () => {
    offset++;
    selected = null;
    fit();
    render();
  };
  $("topQuery").oninput = () => focusGroup(filter);
  $("topPause").onclick = () => {
    frozen = !frozen;
    if (!frozen) connected = false;
    syncStream();
    render();
  };
  new ResizeObserver(() => {
    if (!graph.clientWidth) return;
    const narrow = matchMedia("(max-width:670px)").matches;
    if (portrait !== narrow) fit();
    portrait = narrow;
    render();
  }).observe(graph);
  return {
    get frozen() {
      return frozen;
    },
    leave() {
      frozen = connected = false;
      now = 0;
      nodes.clear();
      links = [];
      $("topQuery").value = "";
      focusGroup("");
    },
    update(data) {
      if (frozen) return;
      if (connected && Math.floor(now / 1000) === Math.floor(data.now / 1000)) return;
      connected = true;
      snapshot(data);
      render();
    },
    offline() {
      connected = false;
      render();
    },
  };
}
