"use strict";

// Browser-only data source for both ?demo and the standalone dashboard.
// A sweep's completion time seeds its samples, so live traces, replay and
// events agree even after the user jumps back and forth through history.
function createDemo() {
  const step = 8000,
    scan = 12500,
    bins = 1670;
  const receivers = [
    { name: "Demo A", description: "Studio", address: "192.0.2.10:1234" },
    { name: "Demo B", description: "Kitchen", address: "192.0.2.11:1234" },
  ];
  const profile = Profiles.empty();
  const ap = "02:00:00:00:00:01",
    laptop = "02:00:00:00:00:02";
  profile.apGroups = [{ id: "home", name: "Home", aps: [ap] }];
  // A Wi-Fi controller and one of the two Thread senders are tagged.
  profile.matter = { "client-02:00:00:00:00:04": true, "25-B420/1401": true };
  profile.networks = {
    UniFi: {
      devices: [
        { name: "Studio AP", role: "ap", mac: ap },
        { name: "Loft AP", role: "ap", mac: "02:00:00:00:00:03" },
        { name: "Loft AP", role: "ap", mac: "02:00:00:00:00:05" },
        { name: "Phone", role: "client", mac: "02:00:00:00:00:06" },
        { name: "Guest laptop", role: "client", mac: "02:00:00:00:00:07" },
        { name: "Tablet", role: "client", mac: "02:00:00:00:00:04" },
        { name: "Work laptop", role: "client", mac: laptop },
      ],
      links: {
        [laptop]: connection("Studio AP", ap, "Garden Wi-Fi", 45),
        "02:00:00:00:00:04": connection("Loft AP", "02:00:00:00:00:03", "Garden Wi-Fi", 22),
        "02:00:00:00:00:06": {
          ...connection("Studio AP", ap, "Garden Wi-Fi", 12),
          previous: "02:00:00:00:00:03",
        },
        "02:00:00:00:00:07": connection("Loft AP", "02:00:00:00:00:05", "Guest", 35),
      },
    },
    Thread: { channel: 25, pan: "B420" },
    Zigbee2MQTT: {
      channel: 15,
      pan: "A132",
      devices: [
        { name: "Home hub", nwk: "0000", model: "Coordinator" },
        { name: "Desk lamp", nwk: "8273", model: "Dimmable light" },
        { name: "Hall motion", nwk: "313C", model: "Motion sensor" },
        { name: "Kitchen sensor", nwk: "12AB", model: "Temperature" },
      ],
    },
    Bluetooth: {
      devices: [
        { name: "Headphones", mac: "DE:00:00:00:00:01", model: "Audio" },
        { name: "Bike tracker", mac: "DE:00:00:00:00:02", model: "Tracker" },
      ],
    },
  };

  function connection(ap, bssid, ssid, secondsAgo) {
    return { ap, bssid, ssid, at: Date.now() - secondsAgo * 1000, timed: true, disconnected: false };
  }

  const stations = [
    { activity: 50, id: ap, wifi: "ap", ssid: "Garden Wi-Fi", channel: 6, mhz: 2437 },
    { activity: 34, id: laptop, wifi: "client", channel: 6, mhz: 2437 },
    { activity: 25, id: "02:00:00:00:00:03", wifi: "ap", ssid: "Garden Wi-Fi", channel: 1, mhz: 2412 },
    { activity: 6, id: "02:00:00:00:00:04", wifi: "client", channel: 1, mhz: 2412 },
    { activity: 12, id: "02:00:00:00:00:05", wifi: "ap", ssid: "Guest", channel: 1, mhz: 2412 },
    { activity: 28, id: "A132/8273", frameUs: 3040, channel: 15, mhz: 2425 },
    { activity: 5, id: "A132/313C", frameUs: 1280, channel: 15, mhz: 2425 },
    { activity: 9, id: "A132/12AB", frameUs: 2048, channel: 15, mhz: 2425 },
    { activity: 11, id: "A132/0000", frameUs: 3328, channel: 15, mhz: 2425 },
    { activity: 39, id: "DE:00:00:00:00:01", frameUs: 312, channel: 0, mhz: 2402 },
    { activity: 18, id: "DE:00:00:00:00:02", frameUs: 216, channel: 0, mhz: 2426 },
    { activity: 15, id: "DE:00:00:00:00:03", frameUs: 296, channel: 0, mhz: 2480, meta: "Kitchen speaker" },
    { activity: 8, id: "DE:00:00:00:00:04", frameUs: 192, channel: 0, mhz: 2402 },
    { activity: 14, id: "02:00:00:00:00:06", wifi: "client", channel: 6, mhz: 2437 },
    { activity: 4, id: "02:00:00:00:00:07", wifi: "client", channel: 1, mhz: 2412 },
    { activity: 3, id: "DE:00:00:00:00:05", frameUs: 366, band: "classic", channel: 0, mhz: 2419 },
    { activity: 13, id: "B420/1400", frameUs: 2336, channel: 25, mhz: 2475 },
    { activity: 6, id: "B420/1401", frameUs: 1600, channel: 25, mhz: 2475 },
  ];
  // Seed each second independently so activity traces scroll with the clock.
  function traffic(now, minutes = 1, historyMinutes = 1, wallOffset = 0) {
    const second = Math.floor(now / 1000);
    // Each station repeats a different pattern over 97 seconds. Count full
    // repeats in one pass, including for the 24-hour rankings.
    const senders = stations.map(({ activity, frameUs, ...station }, i) => {
      const history = [], prior = [];
      let count = 0,
        windows = 0,
        last;
      for (let age = 0; age < 97; age++) {
        const v = ((second - age) * (17 + i) + i * 31) % 97;
        if (v >= activity) continue;
        const frames = 1 + (v % (station.wifi ? 13 : 7));
        for (let sec = age; sec < historyMinutes * 60; sec += 97) history.push([sec, frames]);
        if (historyMinutes === 5) {
          const sec = age + Math.ceil((300 - age) / 97) * 97;
          if (sec < 360) prior.push([sec, frames]);
        }
        last ??= (second - age) * 1000 + wallOffset;
        const repeats = Math.ceil((minutes * 60 - age) / 97);
        count += frames * repeats;
        windows += repeats;
      }
      const beacons = station.wifi === "ap" ? Math.round(count * 0.55) : 0;
      return {
        ...station,
        ...(["A132/8273", "A132/313C", "A132/12AB"].includes(station.id)
          ? { peers: [[station.id === "A132/12AB" ? "8273" : "0000", last]] }
          : {}),
        ...(station.id === "B420/1401" ? { peers: [["1400", last]] } : {}),
        history, prior,
        last,
        count,
        windows,
        ms: (station.wifi ? 10000 : station.channel ? 30000 : station.band === "classic" ? 22600 : 15000) * minutes,
        data: count - beacons,
        beacons,
        retries: Math.floor(count / 23),
      };
    });
    const at = Math.floor(now / 2000) * 2000;
    const interval = i => {
      const n = at / 2000 - i;
      return [i * 2 + Math.floor((now - at) / 1000), 730 + [0, 2, 8][n % 3], 590 + (n % 15) * 2];
    };
    const history = Array.from({ length: 30 * historyMinutes }, (_, i) => interval(i));
    // Monitor plots every completion but only counts whole intervals.
    const complete = historyMinutes === 5 && at < now ? history.slice(0, -1) : history;
    const total = (k) => complete.reduce((sum, h) => sum + h[k], 0) * (minutes / historyMinutes);
    const audio = {
      at: at + wallOffset,
      last_ack: at + wallOffset,
      history,
      prior: historyMinutes === 5 ? Array.from({ length: 30 }, (_, i) => interval(i + 150)) : [],
      fresh: true,
      ms: 2000 * complete.length * (minutes / historyMinutes),
      tx: total(1),
      ack: total(2),
    };
    return { senders, audio };
  }

  const audioAt = (at) => ({
    at,
    acked: 302,
    retry: 17.6,
    lost: 0,
    rssi: -67,
    channels: [
      2404, 2406, 2410, 2412, 2414, 2420, 2422, 2428, 2430, 2436, 2442, 2448, 2452, 2468, 2470,
      2472,
    ],
  });
  const bursts = [
    { mhz: 2402, kind: "ble", channel: 37, why: "Short advertising burst" },
    { mhz: 2425, kind: "zigbee", channel: 15, why: "Narrow burst on a Zigbee / Thread channel" },
    { mhz: 2426, kind: "ble", channel: 38, why: "Short advertising burst" },
    { mhz: 2442, kind: "unknown", why: "Near an active wireless-audio hop" },
    { mhz: 2444.5, kind: "unknown", why: "Narrow peak between channels" },
    { mhz: 2475, kind: "zigbee", channel: 25, why: "Narrow burst on a Zigbee / Thread channel" },
    { mhz: 2480, kind: "unknown", why: "Shared spectrum · Zigbee / Thread 26 and BLE advertising 39" },
  ];
  const cache = new Map();
  function frame(t) {
    if (cache.has(t)) return cache.get(t);
    const n = t / step,
      rx = n % 2;
    let seed = n;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const samples = [];
    const power = rx ? [14, 22, 31] : [22, 33, 15];
    // The radio measures adjacent groups of four bins together. Some hops
    // land in a Wi-Fi transmission, others only see background noise.
    for (let i = 0; i < bins; i += 4) {
      const x = i / 20;
      const channel = Math.min(2, Math.round((x - 12) / 25));
      const distance = Math.abs(x - (12 + channel * 25));
      const wifi =
        distance < 10 && random() < 0.28 + 0.12 * Math.sin(n + channel)
          ? power[channel] * (0.5 + random() * 0.5)
          : 0;
      const base = -87 + rx * 3 + random() * 5 + wifi;
      for (let j = 0; j < 4 && samples.length < bins; j++)
        samples.push(Math.round(base + random() * 6 - 3));
    }
    const burst = bursts[n % bursts.length];
    const peak = Math.round((burst.mhz - 2400) * 20);
    const db = 34 + Math.floor(random() * 12);
    const floor = [...samples].sort((a, b) => a - b)[bins / 2];
    for (let j = -5; j <= 5; j++) samples[peak + j] = floor + db - 4 * Math.abs(j);
    const busy = Math.round((100 * samples.filter((x) => x >= floor + 9).length) / bins);
    const rows = [null, null];
    rows[rx] = { bins: samples, floor, busy, elapsed: scan };
    const event = { t, rx, peak, lo: peak - 4, hi: peak + 4, db };
    const result = { t, rows, events: [event], audio: audioAt(t) };
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(t, result);
    return result;
  }

  function radios(now) {
    return receivers.map((r, i) => {
      const end = Math.floor((now - i * step) / (2 * step)) * 2 * step + i * step;
      const start = end + 2 * step - scan;
      const scanning = now >= start;
      const tuning = scanning ? null : stations[(end / step) % stations.length].mhz;
      const progress = scanning ? Math.floor(((now - start) / scan) * bins) : bins;
      return {
        receiver: r.name,
        connected: true,
        enabled: true,
        last: end,
        start: scanning ? start : end - scan,
        scanning,
        tuning,
        progress,
      };
    });
  }
  function snapshot(minutes) {
    const now = Date.now(),
      steady = Math.floor(performance.timeOrigin + performance.now()),
      state = radios(now);
    return {
      now,
      monotonic_ms: steady,
      radios: state,
      ...traffic(steady, minutes, minutes, now - steady),
      bins: state.map((r, i) => frame(r.start + scan).rows[i].bins.slice(0, r.progress)),
    };
  }
  // Build each hour from its absolute index so the same hours agree across periods.
  function airtime(now, days) {
    const hour = 3600000, hours = days * 24;
    const start = Math.floor(now / hour) * hour - (hours - 1) * hour;
    const step = [1, 2, 3, 4, 6, 8, 12, 24].find((h) => hours <= 48 * h) * hour;
    const origin = Math.floor(start / step) * step;
    const size = Math.floor((now - origin) / step) + 1;
    const coverage = [], senders = [];
    const devices = [
      ...stations,
      { id: "tx", channel: 0, audio: "tx", activity: 800 },
      { id: "rx", channel: 0, audio: "rx", activity: 690 },
    ];
    devices.forEach(({ activity, id, channel, wifi, ssid, audio, meta, band: radio, frameUs = wifi === "ap" ? 1280 : wifi ? 416 : 0 }, i) => {
      const band = radio || (audio ? "audio" : wifi ? "wifi" : channel ? "zigbee" : "ble");
      const r = { id, band, channel, wifi, ssid, audio, meta, series: {}, count: 0, us: 0, ms: 0 };
      const sample = { band, channel, ms: Array(size).fill(0) };
      if (!coverage.some((c) => c.band === band && c.channel === channel)) coverage.push(sample);
      for (let h = 0; h < hours; h++) {
        const at = start + h * hour, slot = Math.floor((at - origin) / step);
        const t = at / hour;
        const ms = Math.floor(Math.min(hour, now - at) * (audio ? 1 : wifi ? 0.04 : channel ? 0.12 : 0.18));
        const cycle = (1 + Math.sin(t * Math.PI / 12 + (audio ? 0 : i * 2))) / 2;
        const burst = !audio && ((t * (i + 11) + 13 * i) % 43) < 4 ? 2.4 : 0;
        const frames = Math.floor(ms / 1000 * (activity / (audio ? 1 : 8)) * (0.28 + cycle + burst));
        const pair = (r.series[slot] ??= [0, 0]);
        pair[0] += frames;
        pair[1] += frameUs * frames;
        r.count += frames;
        r.us += frameUs * frames;
        sample.ms[slot] += ms;
        r.ms += ms;
        if (frames) r.last = Math.min(now, at + hour) - (i + 1) * 1300;
      }
      if (wifi) {
        r.timed = r.count;
        r.timed_ms = r.ms;
        r.timed_channel = channel;
        sample.timed_ms = sample.ms;
      }
      if (!frameUs) r.us = null;
      senders.push(r);
    });
    // The simulated clients stay on their assigned radio for this history.
    for (const radio of senders.filter(r => r.wifi === "ap")) {
      radio.clients = Object.fromEntries(senders
        .filter(c => c.wifi === "client" && profile.networks.UniFi.links[c.id].bssid === radio.id)
        .map(c => [c.id, c]));
    }
    return { start, origin, now, step, size, coverage, senders };
  }
  function read(path, { days, before = Date.now(), after = 0, minutes = 60 }) {
    const now = Date.now(),
      last = Math.floor(now / step) * step;
    const first = last - 86400000;
    const end = Math.min(last, Math.floor(before / step) * step);
    switch (path) {
      case "status":
        return {
          now,
          first,
          last,
          receivers: structuredClone(receivers),
          health: radios(now),
          zigbee_channels: [15, 25],
          busy: 9,
          threshold: 17,
          days: 1,
          mqtt: "Disabled",
          roaming: false,
        };
      case "frames":
      case "events": {
        const out = [];
        const start = after ? (Math.floor(after / step) + 1) * step : end - 119 * step;
        for (let t = Math.max(first, start); t <= end && out.length < 120; t += step)
          out.push(frame(t));
        return path === "frames" ? out : out.reverse().flatMap((f) => f.events);
      }
      case "devices":
        return { enabled: true, devices: [], audio: audioAt(now) };
      case "airtime":
        return airtime(now, days);
      case "talkers":
        return {
          ...traffic(now, +minutes),
          latest: now,
          radios: radios(now),
          sampled: [52500 * minutes, 52500 * minutes],
          bluetooth: Object.fromEntries(Array.from({ length: 79 }, (_, i) => {
            const primary = [0, 24, 78].includes(i);
            return [2402 + i, {
              ms: (primary ? 5000 : 100) * minutes,
              classic: (i * 7 % 5) * minutes,
              advertising: primary ? 7 * minutes : 0,
              requests: primary ? minutes : 0,
              data: i % 8 === 2 && !primary ? minutes : 0,
            }];
          })),
          coverage: {
            2425: 30000 * minutes,
            2475: 30000 * minutes,
            2402: 5000 * minutes,
            2426: 5000 * minutes,
            2480: 5000 * minutes,
          },
          wifi: { coverage: { 1: 10000 * minutes, 6: 10000 * minutes, 11: 10000 * minutes } },
        };
      case "activity": {
        const times = [], tracks = new Map();
        const coverage = receivers.map(() => ({ timed: 0, rows: 0 }));
        for (let t = Math.max(first, end - 59 * step); t <= end; t += step) {
          times.push(t);
          const sweep = frame(t);
          const event = sweep.events[0];
          const { rx, peak } = event;
          coverage[rx].rows++;
          coverage[rx].timed++;
          const key = rx + ":" + peak;
          if (!tracks.has(key))
            tracks.set(key, { ...bursts[(t / step) % bursts.length], hits: 0, audio: 0 });
          const track = tracks.get(key);
          if (sweep.audio.channels.some((fc) => Math.abs(fc - track.mhz) <= 1))
            track.audio++;
          if (!track.hits || event.db >= track.db) Object.assign(track, event);
          track.hits++;
          track.last = t;
        }
        const signals = [...tracks.values()].sort((a, b) => b.hits - a.hits || b.last - a.last);
        for (const s of signals) {
          // As in live activity, require repeated evidence on both BLE channels.
          const paired = s.kind !== "ble" || signals.some((other) =>
            other.rx === s.rx && other.kind === "ble" && other.channel !== s.channel &&
            other.hits >= 3 && !other.audio);
          if (s.audio || (s.kind !== "unknown" && (s.hits < 3 || !paired))) {
            s.kind = "unknown";
            delete s.channel;
            s.why = s.audio ? "Near an active wireless-audio hop" : "Insufficient burst evidence";
          }
        }
        return { times, signals, coverage };
      }
      default:
        throw Error("Unknown simulated data source");
    }
  }
  function stream(interval, receive, minutes = 1) {
    const update = () => receive(snapshot(minutes));
    const timer = setInterval(update, interval);
    const first = setTimeout(update, 0);
    return {
      close() {
        clearTimeout(first);
        clearInterval(timer);
      },
    };
  }
  return { profile, read, stream };
}
