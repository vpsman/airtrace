"use strict";

// Edges require radio or controller evidence and two recent senders.
function createTopology() {
  const protocols = {
    wifi: { name: "Wi-Fi", icon: "wifi", tone: "#53e4c3" },
    zigbee: { name: channelNames.zigbee, icon: "mesh", tone: "#ff6865" },
    ble: { name: "Bluetooth", icon: "bluetooth", tone: "#8abaff" },
    audio: { name: "Wireless audio", icon: "audio", tone: "#c4a5ff" },
  };
  const kinds = Object.keys(protocols);
  const networks = ["wifi", "zigbee"];
  // Thread and Matter filters reuse nodes and never add to overview counts.
  const subsets = {
    thread: { kind: "zigbee", name: "Thread", matches: (n) => n.thread },
    matterThread: { kind: "zigbee", name: matterLabels.matterThread, matches: (n) => n.matter === "matterThread" },
    matterWifi: { kind: "wifi", name: matterLabels.matterWifi, matches: (n) => n.matter === "matterWifi" },
  };
  const filters = { ...protocols };
  for (const [key, { kind, name }] of Object.entries(subsets))
    filters[key] = { ...protocols[kind], name };
  // Bound the SVG and its animated edges on very busy sites.
  const pageSize = 96;
  let limit = pageSize,
    wide = false;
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
    focused = false,
    offset = 0,
    portrait = false;
  let readings = null,
    observed = new Map(),
    view = "hybrid";
  const networkAliases = new Map();
  function networkTitle(r) {
    if (!streamer) return wifiCaption(r) || "Unknown network";
    if (!r.ssid) return "Unknown network";
    if (!networkAliases.has(r.ssid))
      networkAliases.set(r.ssid, "Network " + (networkAliases.size + 1));
    return networkAliases.get(r.ssid);
  }
  // Reapply identity evidence and profile edits without advancing paused
  // readings or pulling newer Wi-Fi associations into the snapshot.
  function reclassify() {
    if (!readings) return;
    const { wifi, audio } = readings;
    const pans = observedPans(),
      next = new Map();
    // A verified local PAN anchors its coordinator even if it has not
    // transmitted recently. A channel assignment alone proves no ownership.
    const owners = new Map();
    const senders = new Map(readings.senders.map((r) => [senderKey(r), r]));
    for (const [source, pan] of pans) {
      if (source === "Thread") continue;
      const channel = networkChannel(source);
      if (!pan || !channel) continue;
      const hub = { channel, id: pan + "/0000", mhz: center(channel), count: 0, last: null };
      const key = senderKey(hub);
      owners.set(key, owners.has(key) ? null : source);
      if (!senders.has(key)) senders.set(key, hub);
    }
    for (const r of senders.values()) {
      const kind = r.wifi ? "wifi" : r.channel ? "zigbee" : "ble";
      const match = lookup(r, pans);
      const thread = threadSender(r, pans);
      const matter = matterFilter(r, thread);
      const coordinator = kind === "zigbee" && !onThreadPan(r) && r.id.endsWith("/0000") && !r.id.startsWith("FFFF/");
      const label = coordinator && match?.tag === "Possible match" ? null : match;
      const network = owners.get(senderKey(r));
      const name = streamer
        ? network && !label
          ? network
          : streamerTitle(r, label)
        : label?.name ||
          network ||
          wifiCaption(r) ||
          (coordinator ? "PAN " + r.id.split("/")[0] : r.id);
      const role = r.wifi
        ? r.wifi === "ap"
          ? "Access point"
          : "Wi-Fi client"
        : coordinator
          ? network
            ? network + " coordinator"
            : "Likely Zigbee coordinator"
          : r.channel
            ? (thread ? "Thread · saved PAN" : "802.15.4 sender")
            : r.band === "classic" ? "Bluetooth Classic sender" : "BLE sender";
      next.set(senderKey(r), {
        r,
        kind,
        thread,
        matter,
        name,
        apName: r.wifi === "ap" ? label?.name?.trim() : undefined,
        link: r.wifi === "client" ? wifi?.[r.id] : undefined,
        network,
        role: matter ? role + " · " + matterLabels[matter] : role,
        root: r.wifi === "ap" || coordinator,
        known:
          !!network ||
          label?.tag === "Label" ||
          isMatched(label) ||
          (r.wifi === "ap" && membership.has(r.id)),
        icon: coordinator ? "antenna" : deviceIcon(r, name, kind),
      });
    }
    for (const r of audioRows(audio)) {
      if (!r.last || now - r.last >= 300000) continue;
      const tx = r.audio === "tx",
        name = tx ? "Transmitter" : "Receiver";
      r.history = audio.history?.map((h) => [h[0], h[tx ? 1 : 2]]);
      next.set(r.audio, {
        r,
        kind: "audio",
        name,
        role: "Wireless audio · ESB",
        icon: deviceIcon(r, name),
      });
    }
    observed = next;
    project();
    render();
  }

  // Build all views from the same frozen radio observations. Resolve each
  // client by BSSID before mapping its link to a combined access point.
  function project() {
    const next = new Map(),
      targets = new Map();
    for (const [key, n] of observed) {
      if (n.r.wifi !== "ap") {
        next.set(key, n);
        continue;
      }
      const group = view === "ap" && n.apName ? "physical-" + n.apName : key;
      targets.set(n.r.id, group);
      if (!next.has(group)) next.set(group, { ...n, radios: [] });
      next.get(group).radios.push(n.r);
    }
    for (const n of next.values()) {
      if (n.radios?.length > 1) {
        const radios = n.radios.sort((a, b) => a.id.localeCompare(b.id));
        n.r = {
          wifi: "ap",
          count: radios.reduce((sum, r) => sum + r.count, 0),
          data: radios.reduce((sum, r) => sum + activityCount(r), 0),
          last: Math.max(...radios.map((r) => r.last)),
          history: radios.flatMap((r) => r.history || []),
        };
      }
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
    for (const n of nodes.values()) {
      const { r, kind } = n;
      if (r.wifi === "client") {
        const link = n.link;
        if (link?.bssid && !link.disconnected)
          connect(
            n,
            nodes.get(targets.get(link.bssid)),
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
          for (const [dst, at] of r.peers || []) {
            const other = nodes.get(r.channel + "-" + pan + "/" + dst);
            if (other?.r.last && now - at < 86400000) connect(n, other, "Unicast frame", at);
          }
      } else if (r.audio === "rx") connect(n, nodes.get("tx"), "Audio ACK", r.last);
    }
    links = [...evidence.values()];
    let id = 0;
    for (const n of nodes.values()) n.index = id++;
    for (const edge of links) {
      edge.a.peers.push(edge);
      edge.b.peers.push(edge);
    }
    // Either end can report a Zigbee link. Keep positions and motion stable
    // when the latest observation changes direction or order.
    for (const n of nodes.values()) {
      const neighbour = ({ a, b }) => (n === a ? b : a);
      n.peers.sort((a, b) => neighbour(a).index - neighbour(b).index);
    }
  }

  // Follow actual neighbours from APs and coordinator addresses first.
  // Distance is for layout only. Cycles and cross-links remain visible.
  function cluster(group) {
    group.sort((a, b) => priority(b) - priority(a));
    const pending = new Set(group);
    const ordered = [];
    const roots = group
      .filter((n) => n.root)
      .sort(
        (a, b) =>
          Number(!!b.network) - Number(!!a.network) ||
          priority(b) - priority(a) ||
          Number(!!b.peers.length) - Number(!!a.peers.length),
      );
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

  // The score is used for ordering only. A name or group never creates a link.
  function priority(n) {
    return Number(n.known || n.peers.some(({ a, b }) => a.known || b.known));
  }

  function grid(list, box, cells) {
    if (!list.length) return;
    const { x, y, w, h } = box;
    // Zigbee names benefit from wider cells, especially on tall, narrow maps.
    const mesh = list[0].kind === "zigbee";
    const aspect = mesh ? 1.5 : 1;
    const cols = Math.min(
      list.length,
      Math.max(1, Math.round(Math.sqrt((list.length * w) / (h * aspect)))),
    );
    const rows = Math.ceil(list.length / cols);
    const dx = Math.min(w / cols, 175),
      dy = Math.min(h / rows, 140);
    for (let i = 0; i < list.length; i++) {
      const row = Math.floor(i / cols),
        rowSize = Math.min(cols, list.length - row * cols);
      const cell = Math.min(dx, dy);
      // Leave two lines below the icon even in a short grid row.
      const shift = mesh ? Math.min(15, dy * (list[i].root ? 0.22 : 0.28)) : cell * 0.1;
      cells.set(list[i], {
        pos: [
          x + w / 2 + ((i % cols) - (rowSize - 1) / 2) * dx,
          y + h / 2 + (row - (rows - 1) / 2) * dy - shift,
        ],
        space: dx,
        headroom: mesh ? dy / 2 + shift : undefined,
        // Include the coordinator's outer ring in its share of the row.
        cell: mesh && list[i].root ? cell / 1.26 : cell,
      });
    }
  }

  // Unlinked radios have no paths to route. Place the name next to the
  // icon so crowded strips can use their width for meaningful text.
  function unlinked(list, box, cells) {
    const { x, y, w, h } = box;
    if (list.length < 6 || list.length * 9800 < w * h) return grid(list, box, cells);
    const cols = Math.min(
      list.length,
      Math.max(
        1,
        Math.round(w / (list[0]?.kind === "zigbee" ? 166 : 132)),
        Math.ceil(list.length / Math.max(1, Math.floor(h / 21))),
      ),
    );
    const rows = Math.ceil(list.length / cols);
    const dx = w / cols,
      dy = h / rows;
    if (dx < 75) return grid(list, box, cells);
    const radius = Math.min(10, dy * 0.32);
    list.forEach((n, i) => {
      cells.set(n, {
        pos: [x + (i % cols) * dx + radius + 5, y + (Math.floor(i / cols) + 0.5) * dy],
        space: dx - 2 * radius - 12,
        cell: dy,
        compact: radius,
      });
    });
  }

  // Each AP owns a vertical lane. Try different widths and wrap whole
  // branches to a new row before allowing clients to cross another AP.
  function branches(groups, box, cells) {
    const { x, y, w, h } = box;
    let best;
    for (
      let cols = 1;
      cols <= groups.reduce((sum, g) => sum + Math.max(1, g.length - 1), 0);
      cols++
    ) {
      const rows = [];
      for (const group of groups) {
        const span = Math.min(Math.max(1, group.length - 1), cols);
        let row = rows.at(-1);
        if (!row || row.used + span > cols) {
          row = { used: 0, groups: [], height: 0 };
          rows.push(row);
        }
        row.groups.push({ group, span });
        row.used += span;
        row.height = Math.max(row.height, 1 + Math.ceil((group.length - 1) / span));
      }
      const units = rows.reduce((sum, r) => sum + r.height, 0);
      const size = Math.min(w / cols, h / units) / Math.sqrt(rows.length);
      if (!best || size > best.size) best = { rows, size, units };
    }
    let top = y,
      guides = "";
    for (const row of best.rows) {
      const rowH = (h * row.height) / best.units;
      let left = x;
      for (const { group, span } of row.groups) {
        const [ap, ...clients] = group;
        const width = (w * span) / row.used;
        const lines = Math.ceil(clients.length / span);
        const step = Math.min(205, rowH / (lines + 1));
        const start = top + (rowH - step * (lines + 1)) / 2;
        const cell = Math.min(width, step, 150);
        cells.set(ap, {
          pos: [left + width / 2, start + step * 0.6],
          space: width,
          cell,
          headroom: step * 0.6,
          above: true,
        });
        grid(clients, { x: left, y: start + step, w: width, h: step * lines }, cells);
        if (left > x)
          guides += `<path class="laneDivider" d="M${left} ${top + 14}v${Math.max(0, rowH - 28)}"/>`;
        left += width;
      }
      top += rowH;
    }
    return guides;
  }

  // Split the visible graph by actual connectivity. A coordinator may be
  // missing, in which case a well-connected sender anchors the drawing.
  function components(visible) {
    const pending = new Set(visible);
    const result = [];
    const seeds = [...visible].sort(
      (a, b) => Number(b.root) - Number(a.root) || b.peers.length - a.peers.length,
    );
    for (const seed of seeds) {
      if (!pending.delete(seed)) continue;
      const group = [seed];
      for (const node of group) {
        for (const { a, b } of node.peers) {
          const other = node === a ? b : a;
          if (pending.delete(other)) group.push(other);
        }
      }
      result.push(group);
    }
    return result.sort((a, b) => priority(b[0]) - priority(a[0]) || b.length - a.length);
  }

  // Rotate each outer ring towards the neighbours on the preceding ring.
  // The circular mean keeps siblings together across the angle wraparound.
  function ringStart(layer, angles) {
    if (!angles.size) {
      if (layer.length === 1) return Math.PI / 4;
      if (layer.length === 2) return Math.PI * 0.13;
      return -Math.PI / 2 + (layer.length % 2 ? 0 : Math.PI / layer.length);
    }
    let x = 0,
      y = 0;
    layer.forEach((n, i) => {
      for (const { a, b } of n.peers) {
        const parent = angles.get(a === n ? b : a);
        if (parent === undefined) continue;
        const rotation = parent - (2 * Math.PI * i) / layer.length;
        x += Math.cos(rotation);
        y += Math.sin(rotation);
      }
    });
    return Math.atan2(y, x);
  }

  // A breadth-first walk assigns a ring per hop. In focus mode the selected
  // sender is always at the centre and only its direct neighbours are shown.
  function orbit(group, box, cells, scale, focus = false) {
    const { x, y, w, h } = box;
    if (!focus && group.length === 2 && Math.min(w, h) < 150) {
      grid(group, box, cells);
      return "";
    }
    const [hub, ...rest] = group;
    const pending = new Set(rest);
    const levels = [[hub]];
    while (pending.size) {
      const next = [];
      for (const node of levels.at(-1)) {
        for (const { a, b } of node.peers) {
          const other = node === a ? b : a;
          if (pending.delete(other)) next.push(other);
        }
      }
      if (!next.length) break;
      levels.push(next);
    }
    const cx = x + w / 2,
      cy = y + h / 2 - Math.min(10, h * 0.04);
    const step = Math.min(w, h) / (2 * levels.length - 1);
    // A long chain or crowded single hop can leave too little room for
    // distinct targets. Preserve all the recorded edges in a compact grid.
    const mesh = hub.kind === "zigbee";
    const minimum = mesh && group.length > 24 ? 36 : 24;
    if (
      step < 26 ||
      levels.some((level, i) => i && level.length * minimum > 2 * Math.PI * step * i)
    ) {
      grid(group, box, cells);
      return "";
    }
    const centre = Math.min(146, step * 1.14);
    cells.set(hub, { pos: [cx, cy], space: Math.min(180, w * 0.62), cell: centre, centre: true });
    let guides = "";
    let angles = new Map();
    // Reserve more of the radius for a crowded first hop when only a
    // handful of senders sit at the outer edge of a mesh.
    const extra = levels.length > 2 && levels[1].length > 6 ? 0.75 : 0;
    for (let i = 1; i < levels.length; i++) {
      const layer = levels[i];
      const ratio = (i + extra) / (levels.length - 1 + extra);
      const rx = (w / 2 - Math.min(61, step * 0.45)) * ratio;
      const ry = (h / 2 - Math.min(64, step * 0.5)) * ratio;
      const spacing = Math.min(step, (2 * Math.PI * Math.min(rx, ry)) / layer.length);
      guides += `<ellipse class="hopRing" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"/>`;
      const start = ringStart(layer, angles);
      angles = new Map();
      layer.forEach((n, j) => {
        const angle = (2 * Math.PI * j) / layer.length + start;
        angles.set(n, angle);
        const pos = [cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)];
        cells.set(n, {
          pos,
          cell: Math.min(spacing, focus ? 135 : 112),
          space: Math.min(135, w * 0.4, spacing < 60 ? spacing : spacing * 1.45),
        });
      });
    }
    if (mesh) placeMeshLabels(group, box, cells, scale);
    return guides;
  }

  // Give the largest meshes more area without implying that disconnected
  // devices are members of the same network.
  function partition(groups, box, draw) {
    if (groups.length === 1) return draw(groups[0], box);
    const horizontal = box.w >= box.h;
    const total = groups.reduce((s, g) => s + g.length, 0);
    let count = groups[0].length,
      cut = 1;
    while (cut < groups.length - 1 && count + groups[cut].length / 2 < total / 2)
      count += groups[cut++].length;
    const size = horizontal ? "w" : "h",
      axis = horizontal ? "x" : "y";
    const split = (box[size] * count) / total;
    return (
      partition(groups.slice(0, cut), { ...box, [size]: split }, draw) +
      partition(
        groups.slice(cut),
        { ...box, [axis]: box[axis] + split, [size]: box[size] - split },
        draw,
      )
    );
  }

  // Keep the actual AP nodes and links inside each SSID boundary. Never
  // combine hidden or missing SSIDs merely because their captions match.
  function networkTiles(groups, box, cells) {
    return partition(groups, box, (members, tile) => {
      const { x, y, w, h } = tile;
      const title = networkTitle(members[0].r);
      const heading = Math.min(27, h * 0.23);
      const font = Math.min(12, heading * 0.56);
      const caption = labelLines(members[0], Math.max(1, w - 18), font, false, title)[0];
      const inner = {
        x: x + 4,
        y: y + heading,
        w: Math.max(1, w - 8),
        h: Math.max(1, h - heading - 4),
      };
      const guides = branches(components(members), inner, cells);
      for (const n of members) if (n.root) cells.get(n).tiled = true;
      return `<rect class="wifiBoundary" x="${x + 2}" y="${y + 2}" width="${w - 4}" height="${h - 4}" rx="9"/>
        <text class="wifiHeading" x="${x + w / 2}" y="${y + heading * 0.78}" style="font-size:${font}px">${esc(caption)}<title>${esc(title)}</title></text>${guides}`;
    });
  }

  const folded = new Set();
  function layout(visible, kind, width, height, focus, scale) {
    const cells = new Map();
    const box = { x: 12, y: 48, w: width - 24, h: height - 64 };
    if (focus) return { cells, guides: orbit(visible, box, cells, scale, true) };
    if (!networks.includes(kind)) {
      grid(visible, box, cells);
      return { cells, guides: "" };
    }
    let groups = components(visible);
    const tiled = kind === "wifi" && view === "network";
    if (tiled) {
      const bySSID = new Map();
      for (const group of groups) {
        const ap = group[0];
        const key = (ap.root && ap.r.ssid) || ap;
        if (!bySSID.has(key)) bySSID.set(key, []);
        bySSID.get(key).push(...group);
      }
      groups = [...bySSID.values()];
    }
    const connected = groups.filter((g) => g.length > 1);
    const singles = groups.filter((g) => g.length === 1).flat();
    const hubs = singles.filter((n) => kind === "zigbee" && n.root);
    const other = singles.filter((n) => kind !== "zigbee" || !n.root);
    if (!connected.length) {
      unlinked([...hubs, ...other], box, cells);
      return { cells, guides: "" };
    }
    let guides = "";
    if (other.length) {
      const collapsed = folded.has(kind);
      const strip = collapsed
        ? 0
        : Math.min(
            box.h * 0.44,
            Math.max(68, Math.ceil(other.length / Math.max(1, Math.floor(box.w / 66))) * 64),
          );
      box.h -= strip + 36;
      const line = box.y + box.h + 6;
      guides = `<g class="otherRadios" role="button" tabindex="0" data-fold="${kind}" aria-expanded="${!collapsed}" transform="translate(12 ${line})">
      <rect width="${box.w}" height="27" rx="5"/>
      <path d="${collapsed ? "M12 9l5 5-5 5" : "M10 12l5 5 5-5"}"/>
      <text x="30" y="18">No visible links · ${other.length}</text></g>`;
      if (!collapsed) unlinked(other, { ...box, y: line + 30, h: strip }, cells);
    }
    // An isolated coordinator stays above the fold even with no current hop.
    if (hubs.length) {
      const h = Math.min(
        box.h * 0.32,
        Math.ceil(hubs.length / Math.max(1, Math.floor(box.w / 120))) * 98,
      );
      box.h -= h;
      grid(hubs, { ...box, y: box.y + box.h, h }, cells);
    }
    guides += tiled
      ? networkTiles(connected, box, cells)
      : kind === "wifi"
        ? branches(connected, box, cells)
        : partition(connected, box, (g, b) => orbit(g, b, cells, scale));
    return { cells, guides };
  }

  // Measure the same typeface the SVG uses. Allow another line for names,
  // and keep the identifying end of an address in a narrow slot.
  const ruler = document.createElement("canvas").getContext("2d");
  ruler.font = "600 100px Arial, sans-serif";
  function labelLines(n, width, font, wrap, name = n.network || n.name) {
    const fits = (s) => (ruler.measureText(s).width * font) / 100 <= width;
    if (fits(name)) return [name];
    if (n.network === "Zigbee2MQTT") return ["Z2M"];
    if (name === n.r.id) {
      const tail = name.split("/").at(-1);
      if (fits(tail)) return [tail];
      for (const length of [14, 11, 8, 5, 4, 2]) {
        const suffix = "…" + tail.slice(-length);
        if (fits(suffix)) return [suffix];
      }
    }
    const chars = Array.from(name);
    function prefix(text, ending) {
      let left = 0,
        right = text.length;
      while (left < right) {
        const mid = Math.ceil((left + right) / 2);
        if (fits(text.slice(0, mid).join("") + ending)) left = mid;
        else right = mid - 1;
      }
      return left;
    }
    const clip = (text) => text.slice(0, prefix(text, "…")).join("").trimEnd() + "…";
    if (!wrap) {
      const suffix = name.match(/[- _]?\d+$/)?.[0];
      if (suffix && fits(chars[0] + "…" + suffix))
        return [
          chars
            .slice(0, prefix(chars, "…" + suffix))
            .join("")
            .trimEnd() +
            "…" +
            suffix,
        ];
      return [clip(chars)];
    }
    const end = prefix(chars, "");
    if (!end) return [];
    let split = end;
    for (let i = end; i >= end * 0.5; i--) {
      if (/[-_ /]/.test(chars[i - 1])) {
        split = i;
        break;
      }
    }
    const rest = chars.slice(split).join("").trimStart();
    return [chars.slice(0, split).join("").trimEnd(), ...labelLines(n, width, font, false, rest)];
  }
  function nodeRadius(n, cell, centre) {
    const radius =
      n.root || centre
        ? Math.min(30, cell * 0.235)
        : Math.min(23, cell * (n.kind === "zigbee" ? 0.18 : 0.195));
    return wide ? radius * 0.73 : radius;
  }

  // A ring's radial spacing says little about the free space beside a node.
  // Reserve all the icons first, then fit labels into the gaps between them.
  function placeMeshLabels(group, box, cells, scale) {
    const pad = 3 / scale;
    const occupied = group.map((n) => {
      const {
        pos: [x, y],
        cell,
        centre,
      } = cells.get(n);
      const r = nodeRadius(n, cell, centre) * (n.root ? 1.45 : 1.1) + pad;
      return { left: x - r, right: x + r, top: y - r, bottom: y + r };
    });
    // Leave neighbours a short label until their own position is chosen.
    const reserved = occupied.map((icon, i) => {
      const {
        pos: [x],
        space,
      } = cells.get(group[i]);
      const half = Math.min(22 / scale, space / 2);
      return {
        left: x - half,
        right: x + half,
        top: icon.bottom,
        bottom: icon.bottom + 14 / scale,
      };
    });
    occupied.push(...reserved);
    for (const [i, n] of group.entries()) {
      const slot = cells.get(n);
      const [x, y] = slot.pos;
      const icon = occupied[i];
      const font = (n.root ? 14 : 12) / scale;
      const line = font * 1.16;
      let best;
      // Prefer centred names below the icon when several positions fit.
      for (const rows of [1, 2]) {
        const height = rows * line;
        for (const [side, top] of [
          [0, icon.bottom],
          [0, icon.top - height],
          [1, y - height / 2],
          [-1, y - height / 2],
        ]) {
          const bottom = top + height;
          if (top < box.y || bottom > box.y + box.h) continue;
          const anchor = side > 0 ? icon.right : side < 0 ? icon.left : x;
          let left = side > 0 ? anchor : box.x;
          let right = side < 0 ? anchor : box.x + box.w;
          for (const other of occupied) {
            if (
              other === icon ||
              other === reserved[i] ||
              other.bottom <= top ||
              other.top >= bottom
            )
              continue;
            if (other.right <= anchor) left = Math.max(left, other.right);
            else if (other.left >= anchor) right = Math.min(right, other.left);
            else {
              right = left;
              break;
            }
          }
          const width = Math.min(180 / scale, right - left - 2 * pad);
          if (width < 2 * font) continue;
          const lines = labelLines(n, width, font, rows === 2);
          if (lines.length !== rows) continue;
          const half = (Math.max(...lines.map((s) => ruler.measureText(s).width)) * font) / 200;
          const mid = side
            ? anchor + side * (half + pad)
            : Math.max(left + half + pad, Math.min(x, right - half - pad));
          const score =
            lines.join("").length -
            (lines.at(-1).includes("…") ? 4 : 0) -
            (side ? 1 : Math.abs(mid - x) / font) -
            rows;
          if (!best || score > best.score) best = { score, lines, mid, half, top, bottom };
        }
      }
      if (!best) {
        slot.space = reserved[i].right - reserved[i].left;
        slot.headroom = 0;
        continue;
      }
      const { lines, mid, half, top, bottom } = best;
      occupied[group.length + i] = {
        left: mid - half - pad,
        right: mid + half + pad,
        top: top - pad,
        bottom: bottom + pad,
      };
      slot.label = { lines, x: mid - x, y: top - y + font * 0.84, font, line };
    }
  }

  function radioSummary(n) {
    if (!n.radios) return "";
    if (n.radios.length > 1) return n.radios.length + " broadcasts";
    if (view === "ap" || !n.apName) return "";
    const ssid = streamer ? networkTitle(n.r) : wifiCaption(n.r);
    return ssid === n.name ? "" : ssid;
  }
  function fullName(n) {
    const subtitle = radioSummary(n);
    return subtitle ? n.name + " · " + subtitle : n.name;
  }

  function vertex(
    { pos, space, cell, above, centre, compact, tiled, headroom, label },
    n,
    dim,
    scale,
  ) {
    const { name, kind, root, icon, r } = n;
    // Keep labels at reading size on screen. At high zoom, spend the extra
    // room on more characters instead of magnifying the ellipsis.
    const pixels =
      kind === "zigbee"
        ? root && !compact && cell >= 50
          ? 14
          : 12
        : (compact ? 12 : root ? 14 : 13) + Math.min(3, (zoom - 1) * 3);
    const font = label?.font ?? pixels / scale;
    const line = label?.line ?? font * 1.13;
    const width = Math.max(0, space - 6 / scale);
    const summary = radioSummary(n);
    const subtitle = summary && !tiled ? summary : "";
    // Narrow AP lanes can still have ample vertical space for both labels.
    const room = headroom ?? cell * 0.6;
    let radius = compact || nodeRadius(n, cell, centre);
    if (above && subtitle)
      radius = Math.min(radius, Math.max(13 / scale, (room - 2 * line - 3 / scale) / 1.45));
    const gap =
      kind === "zigbee" && !root ? radius + 2 / scale : radius * (root ? 1.45 : 1.16) + 3 / scale;
    const twoLines = compact ? kind === "zigbee" && cell >= 2.1 * line : room - gap >= line * 1.9;
    const primary =
      tiled && !n.apName && !streamer
        ? "AP · Ch " + r.channel
        : subtitle && !twoLines
          ? fullName(n)
          : n.network || name;
    const lines =
      label?.lines ??
      (width * scale >= 22 ? labelLines(n, width, font, twoLines && !subtitle, primary) : []);
    let caption = "";
    if (!label && !compact && lines.length === 1 && twoLines && space * scale >= 55) {
      if (subtitle) caption = labelLines(n, width, 12 / scale, false, subtitle)[0];
      else if (r.channel && !primary.startsWith("AP · Ch "))
        caption = (root && r.wifi && space * scale >= 90 ? "AP · " : "") + "Ch " + r.channel;
    }
    const count = lines.length + Number(!!caption);
    const labelY = label
      ? label.y
      : compact
        ? font * 0.35 - (line * (count - 1)) / 2
        : above
          ? -gap - line * (count - 1) - font * 0.25
          : gap + font * 0.86;
    const text = lines
      .map(
        (s, i) =>
          `<text x="${label?.x ?? (compact ? radius + 7 : 0)}" y="${labelY + i * line}" style="font-size:${font}px;text-anchor:${compact ? "start" : "middle"}">${esc(s)}</text>`,
      )
      .join("");

    const ring = radius * 1.26;
    return `<g class="topVertex ${centre ? "centre" : ""} ${root ? "root" : ""} ${dim ? "dim" : ""} ${selected === n.key ? "chosen" : ""}" tabindex="0" role="button" aria-label="${esc(name)}" aria-description="${esc(summary)}" data-node="${n.index}" transform="translate(${pos})" style="color:${protocols[kind].tone}">
      <title>${esc(name)}</title>
      ${compact ? "" : `<circle class="aura" r="${radius * 3.4}" fill="url(#wash-${kind})"/>`}
      ${
        root
          ? `<circle r="${ring}" stroke="currentColor" stroke-opacity=".38" fill="none"/>
        ${cell > 92 ? `<circle r="${radius * 1.5}" fill="none" stroke="currentColor" stroke-opacity=".55" stroke-width="2" stroke-dasharray="1 6"/>` : ""}`
          : ""
      }
      <circle class="outline" r="${radius + 3}"/>
      <circle class="surface" r="${radius}"/>
      ${glyph(icon, radius * 1.15)}
      ${text}
      ${caption ? `<text class="topSub" style="font-size:${12 / scale}px" y="${labelY + line}">${esc(caption)}</text>` : ""}
    </g>`;
  }

  // A moving dot represents the sender at its origin, not a packet trace.
  // Fade before reaching the far endpoint; the return direction has its own
  // measurement. Keep quieter secondary paths subdued until inspected.
  function curve(a, b, shown, current, secondary, historical) {
    const start = shown.get(a),
      end = shown.get(b);
    // Follow only the visible part of each link. Dots on short links
    // would otherwise spend most of their time hidden behind the nodes.
    const [ax, ay] = start.pos,
      [bx, by] = end.pos;
    const length = Math.hypot(bx - ax, by - ay) || 1;
    const point = (x, y, { cell, centre }, n, sign) => {
      const shift = (sign * Math.min(length * 0.4, nodeRadius(n, cell, centre) + 2)) / length;
      return [x + (bx - ax) * shift, y + (by - ay) * shift];
    };
    const [x, y] = point(ax, ay, start, a, 1),
      [u, v] = point(bx, by, end, b, -1);
    const mid = (y + v) / 2;
    const selectedEdge = current === a || current === b;
    const d =
      a.kind === "wifi" && !focused
        ? `M${x} ${y} C${x} ${mid} ${u} ${mid} ${u} ${v}`
        : `M${x} ${y} Q${(x + u) / 2 + (v - y) * 0.075} ${mid - (u - x) * 0.075} ${u} ${v}`;
    const dot = (node, reverse) =>
      `<path class="topFlow ${reverse ? "reverse" : ""}" data-origin="${node.index}" ${node.radios?.length > 1 ? `data-client="${a.index}"` : ""} pathLength="100" d="${d}"/>`;
    return `<g class="topEdge ${historical ? "historical" : ""} ${selectedEdge ? "direct" : current ? "dim" : secondary ? "secondary" : ""}" style="color:${protocols[a.kind].tone}">
       <path class="wire" d="${d}"/>${dot(a, false)}${dot(b, true)}
    </g>`;
  }

  const defs = `<defs>${kinds.map((k) => `<radialGradient id="wash-${k}"><stop stop-color="${protocols[k].tone}" stop-opacity=".2"/><stop offset="1" stop-color="${protocols[k].tone}" stop-opacity="0"/></radialGradient>`).join("")}</defs>`;

  // Protocol headings are labels outside the graph. Every vertex is a sender.
  // Use the full canvas when only one family is present.
  function drawForest(groups, pages, current) {
    // Match the available pane instead of letterboxing a fixed SVG. On
    // smaller screens the pane's height follows the computed aspect ratio.
    const fluid = matchMedia("(min-width:981px)").matches && graph.clientHeight;
    const width = portrait
      ? 420
      : fluid
        ? Math.max(610, Math.round((606 * graph.clientWidth) / graph.clientHeight))
        : 1000;
    const scale =
      (graph.clientWidth
        ? Math.min(graph.clientWidth / width, fluid ? graph.clientHeight / 606 : Infinity)
        : 1) * zoom;
    const families = focused
      ? [current.kind]
      : (filter ? [filter] : networks).filter((k) => groups[k].length);
    const related = new Set(current?.peers.flatMap((e) => [e.a, e.b]));
    const shown = new Map();
    let guides = "";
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
    const split = Math.round(
      width * Math.max(0.38, Math.min(0.62, Math.round((20 * ratio) / (ratio + 1)) / 20)),
    );
    for (const family of families) {
      const k = subsets[family]?.kind || family;
      const group = groups[family], p = filters[family];
      const visible = focused
        ? [current, ...current.peers.map(({ a, b }) => (a === current ? b : a))].slice(0, limit)
        : filter
          ? pages[offset]
          : (k === "zigbee" && group.length > limit
              ? [...group].sort((a, b) => Number(b.root) - Number(a.root))
              : group
            ).slice(0, limit);
      // Networks has no pages. Keep the selection and its visible links when possible.
      if (!filter && !focused && current?.kind === k && !visible.includes(current)) {
        const slot = visible.findLastIndex((n) => !related.has(n));
        visible[slot < 0 ? visible.length - 1 : slot] = current;
      }
      const w = dual ? (x ? width - x : split) : width;
      const h = portrait
        ? Math.min(
            780,
            Math.max(k === "zigbee" ? 420 : 330, Math.ceil(Math.sqrt(visible.length)) * 84),
          )
        : 606;
      const more = filter || focused ? 0 : group.length - visible.length;
      const label = focused
        ? visible.length - 1 + " of " + current.peers.length + " neighbours"
        : more
          ? "+" + more + " more"
          : group.length + " sender" + (group.length === 1 ? "" : "s");
      titles += `<g class="topSection" style="color:${p.tone}" transform="translate(${x + 26} ${y + 25})">
          ${glyph(p.icon, 18)}<text x="18" y="5">${p.name}</text>
          <path d="M${matterLabels[family] ? 186 : family === "audio" || family === "zigbee" ? 135 : k === "ble" ? 102 : 83} 0 H${w - (focused ? 205 : 146)}" stroke="currentColor" opacity=".21"/>
          <g ${more ? `role="button" tabindex="0" data-filter="${k}" aria-label="${label}"` : ""}>
            <text class="topCount" x="${w - 50}" y="4">${label}</text>
          </g>
        </g>`;
      const placement = layout(visible, k, w, h, focused, scale);
      guides += `<g transform="translate(${x} ${y})" style="color:${p.tone}">${placement.guides}</g>`;
      for (const [n, cell] of placement.cells) {
        cell.pos[0] += x;
        cell.pos[1] += y;
        shown.set(n, cell);
        vertices += vertex(cell, n, current && n !== current && !related.has(n), scale);
      }
      if (portrait) y += h;
      else x += w;
    }
    if (dual) guides += `<path class="laneDivider" d="M${split} 46V590"/>`;
    // Reports may arrive in a new order on every sweep. Draw links in a
    // stable order so a new report alone cannot restart every animation.
    for (const a of shown.keys()) {
      for (const edge of a.peers) {
        const b = edge.a === a ? edge.b : edge.a;
        if (!shown.has(b) || (a.kind === "wifi" ? a.root : a.index > b.index)) continue;
        if (focused && a !== current && b !== current) continue;
        const secondary = a.parent !== b && b.parent !== a;
        paths += curve(
          a,
          b,
          shown,
          current,
          secondary,
          a.kind === "zigbee" && now - edge.at >= 60000,
        );
      }
    }
    const height = y || 606;
    graph.setAttribute("viewBox", `0 0 ${width} ${height}`);
    $("topStage").style.aspectRatio = width + "/" + height;
    transform();
    paint(scene, defs + guides + paths + vertices + titles);
    // Keep counts out of the scene markup so live updates don't restart
    // the animation or replace a focused sender. Links have no packet totals.
    const byIndex = [...nodes.values()];
    for (const el of scene.querySelectorAll("[data-node]")) {
      const sender = byIndex[el.dataset.node];
      const { r } = sender;
      const count = activityCount(r);
      const summary =
        r.audio && !r.fresh
          ? "Stale audio telemetry"
          : count.toLocaleString("en-GB") + " " + activityUnit(r) + " in 60s";
      el.querySelector("title").textContent = fullName(sender) + " · " + summary;
    }
    for (const dot of scene.querySelectorAll("[data-origin]")) {
      const origin = byIndex[dot.dataset.origin];
      const count = activityCount(
        origin.radios?.length > 1
          ? observed.get("ap-" + byIndex[dot.dataset.client].link.bssid).r
          : origin.r,
      );
      const level = count ? Math.min(5, 1 + Math.floor(Math.log2(count) / 2)) : 0;
      dot.style.display = level ? "" : "none";
      dot.style.animationDuration = [0, 6, 4, 2.6, 1.6, 0.9][level] + "s";
      dot.style.strokeWidth = String(2.5 + level * 0.5);
      dot.style.animationDelay = -((dot.dataset.origin * 0.37) % 3) + "s";
    }
  }

  function activityCount(r) {
    if (r.audio && !r.fresh) return 0;
    return r.wifi ? (r.data ?? Math.max(0, r.count - (r.beacons || 0))) : r.count;
  }

  function activityUnit(r) {
    return r.wifi ? "data frames" : r.audio === "rx" ? "ACKs" : r.audio ? "packets" : "frames";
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
  function connectionFacts(n) {
    const link = n.link;
    if (!link?.bssid || link.disconnected) return [];
    const ap = (id) => {
      const radio = observed.get("ap-" + id);
      if (radio?.apName) return radio.name;
      const r = { wifi: "ap", id };
      const label = lookup(r, null);
      return streamer ? streamerTitle(r, label) : label?.name || id;
    };
    const current = ap(link.bssid);
    const facts = [["Last AP", current]];
    const ssid = wifiCaption(observed.get("ap-" + link.bssid)?.r || {}) || (!streamer && link.ssid);
    if (ssid) facts.push(["SSID", ssid]);
    if (link.previous && link.previous !== link.bssid) {
      const previous = ap(link.previous);
      if (previous !== current) facts.push(["Previous AP", previous]);
    }
    return facts;
  }
  function broadcasts(n) {
    if (!(n.radios?.length > 1)) return "";
    return (
      `<h3>Broadcasts · ${n.radios.length}</h3>` +
      n.radios
        .map(
          (r) =>
            `<div class="topBroadcast">${esc(networkTitle(r))} · Ch ${r.channel}
       <small>${streamer ? "" : esc(r.id) + " · "}${age(r.last)}</small></div>`,
        )
        .join("")
    );
  }
  function detail(n) {
    const { name, kind, role, r, icon, peers } = n;
    const color = protocols[kind].tone;
    const facts = [
      ["Last heard", r.last ? age(r.last) : "Not heard in 24h"],
      [
        r.audio ? (r.audio === "tx" ? "Packets" : "ACKs") : "Frames",
        r.count.toLocaleString("en-GB") + " / min",
      ],
      ...(r.wifi ? [["Data frames", activityCount(r).toLocaleString("en-GB") + " / min"]] : []),
      ...(r.channel ? [["Channel", r.channel]] : []),
      ...(r.mhz ? [["Frequency", r.mhz + " MHz"]] : []),
      ...(!streamer && r.id ? [[kind === "zigbee" ? "PAN / address" : "MAC", r.id]] : []),
      ...(wifiCaption(r) ? [["SSID", wifiCaption(r)]] : []),
      ...connectionFacts(n),
      ...(r.audio ? [["Telemetry", r.fresh ? "Fresh" : "Stale"]] : []),
    ];
    const messages = {
      wifi: "No recorded AP link between visible senders.",
      zigbee:
        "No unicast hop between visible senders. A shared channel or PAN does not prove a route.",
      ble: "Bluetooth frames can reveal individual senders. Pairings are not visible.",
      audio: "No recent receiver acknowledgement.",
    };
    return `<div class="topCap"><h2>Sender details</h2><button id="topClose" aria-label="Close sender details">×</button></div>
      <div class="topIdentity" style="color:${color}">${glyph(icon, 34)}<strong>${esc(name)}</strong><small>${role}</small></div>
      ${peers.length || focused ? `<button id="topFocus" aria-pressed="${focused}">${svg(focused ? "collapse" : "expand")}${focused ? "Back to map" : "Focus on neighbours"}</button>` : ""}
      <div class="topFacts">${chart([n], color)}<small>Activity · last 60 seconds</small>
        <dl>${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
      </div>
      ${broadcasts(n)}
      <h3>Recorded links · ${peers.length}</h3>
      ${peers.map((edge) => linkRow(edge, { from: n })).join("") || `<p>${messages[kind]}</p>`}`;
  }
  function linkRow({ a, b, source, at }, { from, visible }) {
    // Details lead to the neighbour. Overview links open the visible end
    // even when the untagged neighbour reported the latest hop.
    const peer = from ? (from === a ? b : a) : visible.has(a) ? a : b;
    const label = from
      ? esc(fullName(peer))
      : esc(a.name) + " " + svg("arrow") + " " + esc(fullName(b));
    if (b.radios?.length > 1 && !streamer) {
      const radio = observed.get("ap-" + a.link.bssid);
      const ssid = wifiCaption(radio.r);
      if (ssid) source = esc(ssid) + " · " + source;
    }
    return `<button class="topLink" data-node="${peer.index}" style="--tone:${protocols[a.kind].tone}">
        ${svg(protocols[a.kind].icon)}<span><b>${label}</b><small>${source} · ${age(at)}</small></span>${svg("forward")}</button>`;
  }
  function overview(items, groups) {
    const visible = new Set(items);
    const tagged = !!matterLabels[filter];
    const relevant = links.filter(({ a, b }) => tagged
      ? visible.has(a) || visible.has(b)
      : visible.has(a) && visible.has(b));
    const hubs = items.filter((n) => n.kind === "zigbee" && n.root);
    return `<div class="topCap"><h2>Network overview</h2>${svg("pulse")}</div>
      <div class="topCounts"><div><strong>${items.length}</strong>Senders</div><div><strong>${relevant.length}</strong>Recorded links</div></div>
      ${
        hubs.length
          ? `<h3>Zigbee coordinators <span>24h</span></h3>
        ${hubs
          .map(
            (
              n,
            ) => `<button class="topLink topHub" data-node="${n.index}" style="--tone:${protocols.zigbee.tone}">
          ${glyph("antenna", 20)}<span><b>${esc(n.network || n.name)} · Ch ${n.r.channel}</b><small>${n.r.last ? age(n.r.last) + " · " + n.peers.length + (n.peers.length === 1 ? " link" : " links") : "Not heard in 24h"}</small></span>${svg("forward")}</button>`,
          )
          .join("")}`
          : ""
      }
      <h3>Activity <span>Last 60s</span></h3>
      ${kinds
        .map((k) => {
          const p = protocols[k];
          return `<button class="topGroup" data-filter="${k}" style="--tone:${p.tone}">${svg(p.icon)}${p.name}${chart(groups[k], p.tone)}<b>${groups[k].length}</b></button>`;
        })
        .join("")}
      <h3>${relevant.length > 8 ? "Latest links" : "Recorded links"}</h3>
      ${tagged ? "<p>The map shows tagged senders. Links include their untagged neighbours. Focus a sender to see them.</p>" : ""}
      ${
        relevant
          .sort((a, b) => b.at - a.at)
          .slice(0, 8)
          .map((edge) => linkRow(edge, { visible }))
          .join("") ||
        `<p>${filter === "ble" ? "Observed Bluetooth addresses do not reveal pairings." : "No links recorded between recent senders."}</p>`
      }
      <p>Faster dots mean more activity from the sender they leave over the last minute. Wi-Fi beacons are excluded.</p>
      <p>Zigbee / Thread links stay visible for 24 hours. Only hops observed in the last minute show moving dots. Other radios stay visible for five minutes.</p>`;
  }

  // Avoid restarting live animations or replacing focused controls on each tick.
  const markup = new WeakMap();
  function paint(el, html) {
    if (markup.get(el) === html) return;
    const focused = el.contains(document.activeElement) ? document.activeElement : null;
    const index = Array.from(el.querySelectorAll("button,[tabindex]")).indexOf(focused);
    if (el === scene) $("topHint").hidden = true;
    el.innerHTML = html;
    markup.set(el, html);
    if (index >= 0) el.querySelectorAll("button,[tabindex]")[index]?.focus({ preventScroll: true });
  }
  const query = () => $("topQuery").value.trim().toLowerCase();
  function matchesQuery(n, q) {
    return !q || [
      n.name,
      n.role,
      n.network === "Zigbee2MQTT" ? "Z2M" : "",
      streamer ? "" : n.r.id,
      wifiCaption(n.r),
      ...(!streamer && n.radios ? n.radios.flatMap((r) => [r.id, wifiCaption(r)]) : []),
    ].some((v) => v?.toLowerCase().includes(q));
  }
  function render() {
    const q = query();
    const matches = [...nodes.values()].filter((n) => matchesQuery(n, q));
    const groups = Object.fromEntries(
      kinds.map((k) => [k, cluster(matches.filter((n) => n.kind === k))]),
    );
    for (const [key, subset] of Object.entries(subsets))
      groups[key] = groups[subset.kind].filter(subset.matches);
    // Rebuild parent pointers using only tagged nodes. Pagination must not
    // pull an untagged AP or relay into a filtered page.
    if (subsets[filter]) groups[filter] = cluster(groups[filter]);
    const main = networks.flatMap((k) => groups[k]);
    const items = filter ? groups[filter] : main;
    // A live update can remove a sender or change its name or tags.
    if ((selected != null || focused) && !items.includes(nodes.get(selected))) {
      selected = null;
      focused = false;
    }
    const current = nodes.get(selected);
    $("wifiView").hidden = (filter && filter !== "wifi") || (focused && current.kind !== "wifi");
    $("topology").classList.toggle("wide", wide && !current);
    const sheets = filter ? pagesOf(items) : [];
    const pages = sheets.length;
    if (current && pages && !sheets[offset]?.includes(current))
      offset = sheets.findIndex((sheet) => sheet.includes(current));
    offset = Math.max(0, Math.min(offset, pages - 1));
    $("topPages").hidden = focused || !filter || pages <= 1;
    $("topPage").textContent = offset + 1 + " / " + pages;
    $("topPrev").disabled = offset === 0;
    $("topNext").disabled = offset + 1 >= pages;
    paint(
      $("topFilters"),
      ["", "wifi", "zigbee", ...Object.keys(subsets), "ble", "audio"]
        .map(
          (k) =>
            `<button data-filter="${k}" aria-pressed="${k === filter}" style="--tone:${filters[k]?.tone || "#fff"}">${filters[k]?.name || "Networks"}<span>${k ? groups[k].length : main.length}</span></button>`,
        )
        .join(""),
    );
    drawForest(groups, sheets, current);
    $("topEmpty").hidden = focused || !!items.length;
    if (!$("topEmpty").hidden) $("topEmpty").textContent = q
      ? "No matching senders"
      : !now
        ? "Waiting for the first live snapshot…"
        : filter
          ? subsetNotice(filter, observedPans()) || "No recent " + filters[filter].name + " senders"
          : "Listening for Wi-Fi, Zigbee and Thread senders…";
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
    $("topZoomLevel").textContent = wide ? "Wide" : Math.round(zoom * 100) + "%";
    document.querySelector('[data-zoom="out"]').disabled = wide;
    document.querySelector('[data-zoom="in"]').disabled = zoom >= 5;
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
  function fit(keepWide = false) {
    wide = keepWide && wide;
    limit = wide ? pageSize * 2 : pageSize;
    zoom = 1;
    dx = dy = 0;
    transform();
  }
  function focusGroup(k) {
    panel.scrollTop = 0;
    filter = k;
    if ($("topQuery").value) folded.clear();
    offset = 0;
    selected = null;
    focused = false;
    fit();
    render();
  }
  $("wifiView").onclick = (e) => {
    const button = e.target.closest("[data-view]");
    if (!button || view === button.dataset.view) return;
    const current = nodes.get(selected);
    const radio = current?.radios?.[0];
    view = button.dataset.view;
    for (const b of $("wifiView").querySelectorAll("button"))
      b.setAttribute("aria-pressed", b === button);
    offset = 0;
    project();
    if (radio) selected = [...nodes.values()].find((n) => n.radios?.includes(radio))?.key;
    fit(true);
    render();
  };
  function changeZoom(direction, pointer) {
    if (direction === "fit" || wide || (direction === "out" && zoom === 1)) {
      const expand = direction === "out" && !wide && !focused;
      const anchor = offset * limit;
      fit();
      if (direction === "out" && focused) focused = false;
      if (expand) {
        wide = true;
        limit = pageSize * 2;
        selected = null;
      }
      offset = Math.floor(anchor / limit);
    } else {
      const previous = zoom;
      zoom = Math.min(5, Math.max(1, zoom + (direction === "in" ? 0.25 : -0.25)));
      // Keep the selected radio in view as the user zooms into its branch.
      const chosen = scene.querySelector(".chosen");
      if (pointer) {
        // The same scene point should stay under the cursor after scaling.
        const ratio = zoom / previous;
        const { width, height } = graph.viewBox.baseVal;
        dx = dx * ratio + (pointer.x - width / 2) * (1 - ratio);
        dy = dy * ratio + (pointer.y - height / 2) * (1 - ratio);
      } else if (chosen) {
        const { e, f } = chosen.transform.baseVal.getItem(0).matrix;
        dx = (graph.viewBox.baseVal.width / 2 - e) * zoom;
        dy = (graph.viewBox.baseVal.height / 2 - f) * zoom;
      } else {
        dx *= zoom / previous;
        dy *= zoom / previous;
      }
    }
    render();
  }

  // One step per mouse notch. Accumulate the smaller deltas from trackpads
  // so a single gesture doesn't race past the intended zoom level.
  let wheelDelta = 0,
    lastWheel = 0;
  graph.addEventListener(
    "wheel",
    (e) => {
      if (!e.deltaY || e.ctrlKey || e.metaKey || !scene.querySelector("[data-node]")) return;
      if ((wide && e.deltaY > 0) || (zoom >= 5 && e.deltaY < 0)) return;
      e.preventDefault();
      if (e.timeStamp - lastWheel > 200 || wheelDelta * e.deltaY < 0) wheelDelta = 0;
      lastWheel = e.timeStamp;
      wheelDelta += e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 100 : 1);
      if (Math.abs(wheelDelta) < 40) return;
      wheelDelta = 0;
      const pointer = new DOMPoint(e.clientX, e.clientY).matrixTransform(
        graph.getScreenCTM().inverse(),
      );
      changeZoom(e.deltaY < 0 ? "in" : "out", pointer);
    },
    { passive: false },
  );
  $("topology").onclick = (e) => {
    const b = e.target.closest(
      "[data-filter],[data-node],[data-zoom],[data-fold],#topClose,#topFocus",
    );
    if (!b) return;
    if (b.id === "topFocus") {
      focused = !focused;
      fit();
      render();
      if (matchMedia("(max-width:980px)").matches) graph.scrollIntoView({ block: "nearest" });
      return;
    }
    if (b.dataset.fold) {
      const k = b.dataset.fold;
      if (folded.has(k)) folded.delete(k);
      else folded.add(k);
      selected = null;
      render();
      return;
    }
    if (b.dataset.filter !== undefined) return focusGroup(b.dataset.filter);
    if (b.dataset.zoom) return changeZoom(b.dataset.zoom);
    const n = [...nodes.values()][Number(b.dataset.node)];
    selected = n?.key === selected ? null : n?.key;
    if (!selected && focused) {
      focused = false;
      fit();
    }
    // Focus shows neighbours even when the map search or subset hides them.
    // Keep each filter that still includes the selected neighbour.
    if (selected && (focused || panel.contains(b))) {
      folded.delete(n.kind);
      if (!matchesQuery(n, query())) $("topQuery").value = "";
      if (!subsets[filter]?.matches(n) && (filter || !focused)) filter = n.kind;
      if (!focused) fit();
    }
    panel.scrollTop = 0;
    render();
    if (matchMedia("(max-width: 980px)").matches)
      (selected ? panel : graph).scrollIntoView({ block: "nearest" });
  };
  document.addEventListener("keydown", (e) => {
    if (
      e.key === "Escape" &&
      page === "topology" &&
      selected &&
      !$("dialog").open &&
      e.target !== $("topQuery")
    ) {
      if (focused) {
        focused = false;
        fit();
      } else selected = null;
      render();
    }
  });
  graph.onkeydown = (e) => {
    if (
      (e.key === "Enter" || e.key === " ") &&
      e.target.closest("[data-node],[data-filter],[data-fold]")
    ) {
      e.preventDefault();
      e.target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }
  };
  // The hint uses the same privacy-safe name as the graph. Keep it in
  // screen coordinates so it remains readable at every zoom level.
  const hint = $("topHint");
  function showHint(e) {
    const node = e.target.closest("[data-node]");
    if (!node || e.pointerType === "touch") {
      hint.hidden = true;
      return;
    }
    if (node === e.relatedTarget?.closest?.("[data-node]") && !hint.hidden) return;
    const bounds = graph.getBoundingClientRect(),
      box = node.querySelector(".surface").getBoundingClientRect();
    hint.textContent = [node.getAttribute("aria-label"), node.getAttribute("aria-description")]
      .filter(Boolean)
      .join(" · ");
    hint.hidden = false;
    hint.style.left =
      Math.max(
        4,
        Math.min(
          bounds.width - hint.offsetWidth - 4,
          box.left - bounds.left + (box.width - hint.offsetWidth) / 2,
        ),
      ) + "px";
    const above = box.top - bounds.top - hint.offsetHeight - 8;
    hint.style.top = (above < 4 ? box.bottom - bounds.top + 8 : above) + "px";
  }
  graph.onpointerover = showHint;
  graph.addEventListener("focusin", showHint);
  graph.onpointerleave = () => {
    hint.hidden = true;
  };
  graph.addEventListener("focusout", graph.onpointerleave);
  graph.onpointerdown = (e) => {
    if (zoom <= 1 || e.target.closest("[data-node],[data-filter],[data-fold]")) return;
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
    focused = false;
    fit(true);
    render();
  };
  $("topNext").onclick = () => {
    offset++;
    selected = null;
    focused = false;
    fit(true);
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
    reclassify,
    get senders() {
      return readings?.senders;
    },
    get frozen() {
      return frozen;
    },
    leave() {
      frozen = connected = false;
      now = 0;
      readings = null;
      observed.clear();
      networkAliases.clear();
      nodes.clear();
      links = [];
      $("topQuery").value = "";
      focusGroup("");
    },
    update(data) {
      if (frozen) return;
      if (connected && Math.floor(now / 1000) === Math.floor(data.now / 1000)) return;
      connected = true;
      now = data.now;
      readings = { senders: data.senders, audio: data.audio, wifi: resolvedWifiLinks() };
      reclassify();
    },
    offline() {
      connected = false;
      render();
    },
  };
}
