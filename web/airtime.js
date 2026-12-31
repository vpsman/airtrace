"use strict";

function createAirtime() {
  const tones = [
    "#53e4c3", "#8aaaff", "#ffb36a", "#c59aff",
    "#ff91b2", "#82dcff", "#ffe48a", "#b1e684",
  ];
  const otherTone = "#61728b";
  const rankStyle = i => `--tone:${tones[i] || otherTone};--rank-text:${tones[i] || "#b3c0d3"}`;
  const band = $("airBand"), search = $("airSearch"), message = $("airMessage");
  const wifiRoles = new Map([["ap", "Wi-Fi APs"], ["client", "Wi-Fi clients"]]);
  const periodKey = "airtrace.airtimeDays";
  const batch = 25;
  let data, days, metric = "us", seq = 0, next = 0, limit = batch;
  const sum = (list) => list.reduce((a, b) => a + b, 0);
  const number = (n) => n.toLocaleString("en-GB");
  const compact = new Intl.NumberFormat("en-GB", { notation: "compact", maximumFractionDigits: 1 });
  const duration = (us) => {
    if (us < 1000) return Math.round(us) + " µs";
    if (us < 1e6) return +(us / 1000).toFixed(2) + " ms";
    if (us < 60e6) return +(us / 1e6).toFixed(2) + " s";
    if (us < 3600e6) return Math.floor(us / 60e6) + "m " + Math.floor((us % 60e6) / 1e6) + "s";
    return Math.floor(us / 3600e6) + "h " + Math.floor((us % 3600e6) / 60e6) + "m";
  };
  const value = (n) => metric === "us" ? duration(n) : number(n);
  const share = (v) => v < 0.0005 ? "&lt;0.1%" :
    v >= 0.9995 && v < 1 ? "&gt;99.9%" : +(v * 100).toFixed(1) + "%";
  const shortDate = (t) => dateTime(t).slice(0, -3);
  const eligible = (r) => metric === "count" || r.band !== "audio";
  const wifiTiming = (r) => metric === "us" && r.band === "wifi";
  const displayChannel = (r) => wifiTiming(r) ? r.timed_channel : r.channel;
  const sampled = (r) => wifiTiming(r) ? r.timed_ms : r.ms;

  function controls() {
    const air = metric === "us";
    titles.airtime = air ? "Airtime leaders" : "Frame leaders";
    if (page === "airtime") {
      $("title").textContent = titles.airtime;
      document.title = "Airtrace · " + titles.airtime;
    }
    $("airScope").textContent = air
      ? "Zigbee / Thread, Bluetooth and estimated Wi-Fi airtime. Each receiver counts independently."
      : "Sampled frame counts across all radios. Each receiver counts independently.";
    for (const b of $("airMetric").children)
      b.setAttribute("aria-pressed", b.dataset.metric === metric);
    const selected = band.value;
    band.replaceChildren(new Option("All radios", ""), new Option("Wi-Fi", "wifi"));
    for (const [role, label] of wifiRoles) band.add(new Option(label, role));
    band.add(new Option(channelNames.zigbee, "zigbee"));
    band.add(new Option("Thread · saved PAN", "thread"));
    for (const ch of info?.zigbee_channels || [])
      band.add(new Option(channelNames.zigbee + " · Ch " + ch, ch));
    addMatterFilters(band);
    band.append(new Option("Bluetooth LE", "ble"), new Option("Bluetooth Classic", "classic"));
    if (!air) band.append(new Option("Wireless audio", "audio"));
    band.value = selected;
    if (band.selectedIndex < 0) band.selectedIndex = 0;
    $("airBoard").classList.toggle("framesOnly", !air);
    $("airShare").textContent = air ? "Airtime share" : "Frame share";
    $("airValue").textContent = air ? "Airtime" : "Frames";
    $("airRate").textContent = air ? "ms / sampled s" : "Frames / s";
  }
  function defaultPeriod(periods) {
    if (demo) return 1;
    try {
      const saved = localStorage.getItem(periodKey);
      return periods.find(n => String(n) === saved) ?? 1;
    } catch {
      return 1;
    }
  }
  async function refresh() {
    if (!days) {
      const max = demo ? 30 : info.days;
      const periods = [1, 7, 14, 30, 90].filter(n => n < max).concat(max);
      days = defaultPeriod(periods);
      for (const n of periods) {
        const button = document.createElement("button");
        button.dataset.days = n;
        button.textContent = n === 1 ? "24h" : n + "d";
        button.setAttribute("aria-pressed", n === days);
        $("airPeriod").append(button);
      }
      controls();
    }
    if (Date.now() < next || document.hidden) return;
    next = Infinity;
    const request = ++seq;
    try {
      const result = await api("airtime", { days, mask_ssids: streamer });
      if (request !== seq) return;
      data = result;
      next = Date.now() + 60000;
      data.identities = new Map();
      remember(data.senders.filter((r) => r.band === "zigbee"), data.identities);
      message.hidden = true;
      draw();
    } catch (e) {
      if (request !== seq) return;
      message.textContent = "Could not refresh sender history · " + e.message;
      message.hidden = false;
      next = Date.now() + (e.name === "TimeoutError" ? 60000 : 10000);
    }
  }
  $("airPeriod").onclick = (e) => {
    const n = +e.target.dataset.days;
    if (!n) return;
    // Re-selecting the current period retries a failed save without reloading.
    if (!demo) {
      try {
        localStorage.setItem(periodKey, String(n));
        $("airPeriodError").hidden = true;
      } catch {
        $("airPeriodError").hidden = false;
      }
    }
    if (n === days) return;
    days = n;
    for (const b of $("airPeriod").children)
      b.setAttribute("aria-pressed", +b.dataset.days === days);
    data = null;
    refreshClients();
    $("airReport").hidden = true;
    $("airDates").textContent = "";
    $("airWifi").hidden = true;
    $("airSubset").hidden = true;
    message.textContent = "Loading sender history…";
    message.hidden = false;
    next = 0;
    resetList();
    refresh();
  };
  $("airMetric").onclick = (e) => {
    const m = e.target.dataset.metric;
    if (!m || m === metric) return;
    metric = m;
    controls();
    resetList();
    draw();
  };
  function resetList() {
    limit = batch;
    search.value = "";
  }
  band.onchange = () => {
    resetList();
    draw();
  };

  function identify(r, pans) {
    if (r.audio) {
      r.name = r.audio === "tx" ? "Audio transmitter" : "Audio receiver";
      r.subtitle = r.audio === "tx" ? "Primary packets" : "Acknowledgements";
      r.icon = "audio";
      r.key = "audio-" + r.audio;
      return;
    }
    // Only saved labels can name APs in streamer mode. Never fall back to an SSID or MAC.
    const label = lookup(r, pans, data);
    const ssid = !streamer && r.wifi === "ap" && r.ssid;
    r.name = streamer ? streamerTitle(r, label, data.identities)
      : label?.name || ssid || displayId(r);
    r.key = rowKey(r);
    const thread = threadSender(r, pans);
    r.subtitle = r.wifi ? (r.wifi === "ap" ? "Wi-Fi AP" : "Wi-Fi client") :
      r.channel ? (thread ? "Thread" : channelNames.zigbee) : r.band === "classic" ? "Bluetooth Classic" : "Bluetooth LE";
    const channel = displayChannel(r);
    if (channel) r.subtitle += " · Ch " + channel;
    if (matterFilter(r, thread)) r.subtitle += " · Matter";
    if (wifiTiming(r)) r.subtitle += " · Est.";
    if (label?.tag === "Possible match") r.subtitle += " · Possible match";
    r.icon = r.wifi ? (r.wifi === "ap" ? "wifi" : "client") : r.channel ? "mesh" : "bluetooth";
  }

  function network(r, scope) {
    if (r.wifi !== "ap" || !(r.ssid || (streamer && r.ssid_masked))) return "";
    if (streamer) {
      const token = opaqueToken("ssid|" + scope + "|" + r.key);
      return `<button type="button" class="airMasked" data-reveal="${token}" data-ap="${esc(r.key)}"
        aria-pressed="false" aria-label="Reveal SSID for up to 10 seconds" dir="auto"></button>`;
    }
    const text = r.name === r.ssid ? displayId(r) : r.ssid;
    return `<bdi class="airNetwork">${esc(text)}</bdi>`;
  }

  // Keep the value only on the clicked button, never in chart data or search.
  // A fresh object per click invalidates late responses even on the same AP.
  let active;
  async function reveal(button) {
    if (active) {
      active.button.textContent = "";
      active.button.setAttribute("aria-pressed", "false");
      active.button.setAttribute("aria-label", active.label);
      active = null;
    }
    if (!button || !$("airtime").contains(button)) return;
    const key = button.dataset.ap || button.closest("details").querySelector("summary").dataset.section;
    const r = ranked.find(row => row.key === key);
    if (!r) return;
    if (!demo && clientAddresses.has(button) && (!roamSession || roamSession !== ownerSession())) {
      resetRoamingOwner();
      setReveal(null);
      return;
    }
    const request = { button, label: button.getAttribute("aria-label") };
    active = request;
    button.setAttribute("aria-pressed", "true");
    if (!button.dataset.ap) {
      button.textContent = button.closest(".airClients")
        ? clientAddresses.get(button) || ""
        : radioAddress(r, data.identities);
      button.setAttribute("aria-label", "Hide address " + button.textContent);
      return;
    }
    button.setAttribute("aria-label", "Cancel SSID reveal");
    button.textContent = "Loading…";
    let name;
    try {
      name = r.ssid || await api("airtime", { days, mask_ssids: true }, { "X-Airtrace-Reveal-AP": r.id });
    } catch {
      // A failed request must never fall back to a different name.
    }
    if (request !== active) return;
    button.textContent = typeof name === "string" && name ? name : "SSID unavailable";
    button.setAttribute("aria-label", "Hide SSID " + button.textContent);
  }

  let ranked = [], total, senderCount;
  function draw() {
    if (active && !clientAddresses.has(active.button)) setReveal(null);
    if (!data) return;
    const pans = observedPans(data);
    // APs and clients share channel coverage, including quiet intervals.
    const filter = band.value;
    const matter = matterLabels[filter];
    const role = filter === "matterWifi" ? "client" : wifiRoles.has(filter) ? filter : "";
    const radio = role ? "wifi" : filter;
    const thread = radio === "thread" || radio === "matterThread";
    const matchesRadio = (r) => eligible(r) && (!radio || radio === r.band ||
      (thread && r.band === "zigbee" && r.channel === saved.Thread?.channel) ||
      (r.band === "zigbee" && radio === String(r.channel)));
    const matchesRole = (r) => !role || r.wifi === role;
    // Channel coverage includes quiet windows. Only individual senders
    // carry the PAN needed to attribute frames to the saved Thread network.
    const matches = (r) => matchesRadio(r) && matchesRole(r) && r[metric] > 0;
    const subset = thread || !!matter;
    const grouped = (data.others || []).filter(matches);
    const partial = subset && grouped.length > 0;
    $("airSubset").hidden = !matter && !partial;
    $("airSubset").textContent = [
      matter && "All sampled traffic from tagged devices, including non-Matter traffic.",
      partial && "Partial totals. Grouped senders have no individual addresses and are excluded from this selection.",
    ].filter(Boolean).join(" ");
    const matchesSender = (r) => matter
      ? matterFilter(r, threadSender(r, pans)) === filter
      : !thread || threadSender(r, pans);
    const candidates = data.senders.filter((r) => matches(r) && matchesSender(r))
      .sort((a, b) => b[metric] - a[metric] || b.last - a.last);
    const others = subset ? [] : grouped;
    const wifi = data.senders.concat(subset ? [] : data.others || []).filter((r) =>
      r.band === "wifi" && matchesRole(r) && matchesSender(r));
    const frames = sum(wifi.map((r) => r.count)), timed = sum(wifi.map((r) => r.timed || 0));
    const timingEnabled = data.coverage.some((c) => c.band === "wifi" && c.timed_ms?.some(Boolean));
    const note = $("airWifi");
    note.hidden = (radio && radio !== "wifi") ||
      (!frames && !data.wifi_dropped && !data.wifi_timing_errors);
    const wifiLabel = matter || wifiRoles.get(role) || "Wi-Fi";
    const notes = [];
    if (frames) {
      notes.push(wifiLabel + " · " + number(timed) + " of " + number(frames) + " frames timed.");
      if (!timingEnabled) notes.push("Estimates need receiver firmware v6 and wifi_airtime enabled.");
      else if (timed < frames) notes.push("Untimed frames contribute counts only.");
    }
    const issues = [];
    if (data.wifi_dropped)
      issues.push("receiver limits dropped " + number(data.wifi_dropped) +
        (data.wifi_dropped === 1 ? " frame" : " frames"));
    if (data.wifi_timing_errors)
      issues.push("Airtrace ignored " + number(data.wifi_timing_errors) +
        (data.wifi_timing_errors === 1 ? " invalid timing record" : " invalid timing records"));
    if (issues.length) {
      const warning = issues.join(" and ") + ".";
      const showScope = role || (!radio && !frames);
      notes.push(showScope ? "Across all Wi-Fi, " + warning : warning[0].toUpperCase() + warning.slice(1));
    }
    notes.push("Wi-Fi 6 (802.11ax) and multi-stream frames are outside receiver coverage. 40 MHz frames may be missed.");
    note.textContent = notes.join(" ");
    senderCount = candidates.length + sum(others.map((r) => r.senders));
    ranked = candidates.slice(0, data.limit);
    ranked.forEach((r, i) => {
      identify(r, pans);
      r.rank = i + 1;
    });
    $("airDates").textContent = shortDate(data.start) + " – " + shortDate(data.now);
    $("airReport").hidden = !ranked.length;
    message.hidden = !!ranked.length;
    if (!ranked.length) {
      if (thread || (matter && !frames)) {
        message.textContent = subsetNotice(filter, pans, data) || "No individual senders matched the saved Thread channel and PAN ID in this period.";
      } else if (metric === "us" && frames && !timed && !note.hidden) {
        const subject = role ? "frames from " + wifiLabel : "Wi-Fi frames";
        message.textContent = "Choose Frames for Wi-Fi counts. No " + subject + " have timing data in this period.";
      } else if (metric === "us" && !info.zigbee_channels && !data.coverage.some((c) => c.band === "wifi")) {
        message.textContent = "No airtime sampled yet. Enable [talkers] for Bluetooth and Zigbee / Thread or " +
          "[wifi] with wifi_airtime on a v6 receiver. History starts with new listening windows.";
      } else if (role && !frames) {
        message.textContent = "No frames recorded from " + wifiLabel + " in this period.";
      } else {
        message.textContent = "No senders recorded for this selection yet. History starts with new listening windows after upgrading.";
      }
      return;
    }
    const times = candidates.map(sampled).concat(others.flatMap((r) =>
      wifiTiming(r) ? [r.min_timed_ms, r.max_timed_ms] : [r.min_ms, r.max_ms]));
    $("airSampling").hidden = Math.max(...times) <= 2 * Math.min(...times);
    $("airSampling").textContent = "Listening time varies. Totals favour longer scans. " +
      "Compare " + (metric === "us" ? "airtime" : "frames") + " per sampled second in the sender list.";
    const all = candidates.concat(others);
    total = sum(all.map((r) => r[metric]));
    const groups = ranked.slice(0, tones.length).map((r, i) => ({
      name: ranked.some((s) => s !== r && s.name === r.name) ? "#" + r.rank + " " + r.name : r.name,
      color: tones[i],
      amount: r[metric],
    }));
    if (all.length > groups.length)
      groups.push({ name: "Others", color: otherTone, amount: total - sum(groups.map((g) => g.amount)) });
    for (const g of groups) g.values = Array(data.size).fill(0);
    all.forEach((r, i) => {
      const g = groups[Math.min(i, groups.length - 1)];
      for (const [slot, pair] of Object.entries(r.series))
        g.values[slot] += pair[metric === "us" ? 1 : 0];
    });
    leader(groups);
    chart(groups, data.coverage.filter(matchesRadio));
    rows();
  }

  function leader(groups) {
    const first = ranked[0], second = ranked[1];
    let offset = 0;
    const arcs = groups.map(g => {
      const size = 100 * g.amount / total;
      const arc = `<circle cx="90" cy="90" r="74" pathLength="100" stroke="${g.color}"
        stroke-dasharray="${groups.length === 1 ? 100 : Math.max(size - 0.65, size * 0.6)} 100"
        stroke-dashoffset="-${offset}"/>`;
      offset += size;
      return arc;
    }).join("");
    const ratio = second && first[metric] / second[metric];
    const single = metric === "us" && (first.wifi || (!band.value && data.senders.length > 1))
      ? "Only timed sender" : "Only sender heard";
    const comparison = !second ? single : ratio === 1 ? "Tied for first" :
      ratio < 1.05 ? "Just ahead of #2" : +ratio.toFixed(1) + "× the runner-up";
    refreshButtons($("airLeader"), `
      <div class="airRing">
        <svg viewBox="0 0 180 180" fill="none" stroke-width="14" aria-hidden="true">
          <circle cx="90" cy="90" r="87" pathLength="100" stroke="#435863" stroke-width="3" stroke-dasharray=".21 1.79"/>
          ${arcs}
        </svg>
        <strong>${share(first[metric] / total)}</strong>
        <small>of ${metric === "us" ? "airtime" : "frames"}</small>
      </div>
      <div class="airWinner">
        <div class="kicker">#1 SENDER</div>
        <h2>${esc(first.name)}</h2>
        ${network(first, "leader")}
        <span>${svg(first.icon)}${esc(first.subtitle)}</span>
        <b>${value(first[metric])}${metric === "count" ? " frames" : ""}</b>
        <small>${comparison}</small>
      </div>`, { keepPosition: true });
  }

  const plot = $("airChart"), tip = $("airTip");
  let inspect;
  plot.addEventListener("focusin", (e) => {
    const previous = plot.querySelector('button[tabindex="0"]');
    if (previous) previous.tabIndex = -1;
    e.target.tabIndex = 0;
    inspect(e.target);
  });
  plot.addEventListener("focusout", () => (tip.hidden = true));
  plot.addEventListener("click", (e) => inspect(e.target.closest("button")));
  document.addEventListener("pointerdown", e => {
    if (!tip.hidden && !plot.contains(e.target)) tip.hidden = true;
  }, true);
  window.addEventListener("resize", () => (tip.hidden = true));
  function barInView(rect) {
    const middle = (rect.top + rect.bottom) / 2;
    return middle > 0 && middle < innerHeight;
  }
  window.addEventListener("scroll", () => {
    if (!tip.hidden && !barInView(plot.querySelector(".airBars").getBoundingClientRect())) tip.hidden = true;
  }, {passive:true});
  function chart(groups, coverage) {
    const { start, origin = start, step, size, now } = data;
    const amounts = Array.from({ length: size }, (_, i) => sum(groups.map((g) => g.values[i])));
    const max = Math.max(...amounts);
    const unit = metric === "us" ? "airtime" : "frames";
    $("airTrendTitle").textContent = "Captured " + unit + " · " + value(total);
    $("airResolution").textContent = step / 3600000 + "h intervals";
    const inspecting = !tip.hidden;
    const columns = amounts.map((amount, i) => {
      const from = intervalStart(i), to = Math.min(now, origin + (i + 1) * step);
      const gap = !coverage.some((c) => sampled(c)?.[i] > 0);
      const missing = gap && coverage.some((c) => c.ms[i] > 0) ? "No timed samples" : "No samples";
      const label = shortDate(from) + " – " + shortDate(to);
      const details = groups.map(g =>
        `<span style="--tone:${g.color}"><i></i><bdi>${esc(g.name)}</bdi> <b>${value(g.values[i])}</b></span>`).join("");
      const html = `<b>${label}</b>` + (gap ? `<span>${missing}</span>` :
        details + `<span class="airTipTotal">Total <b>${value(amount)}</b></span>`);
      const segments = groups.map(g => g.values[i] ?
        `<i style="height:${g.values[i] / max * 100}%;background:${g.color}"></i>` : "").join("");
      return { html, bar: `<button data-bucket="${origin + i * step}" tabindex="${i ? -1 : 0}" class="${gap ? "gap" : ""}"
        aria-label="${label} · ${gap ? missing : value(amount) + " " + unit}">${segments}</button>` };
    });
    const labels = Array.from({ length: 5 }, (_, i) => {
      const slot = Math.round(i * (size - 1) / 4);
      const t = intervalStart(slot);
      return `<span style="grid-column:${slot + 1}">${days === 1 ? clock(t).slice(0, 5) : dateTime(t).split(" ").slice(0, 2).join(" ")}</span>`;
    });
    const scale = [max, max / 2, 0].map((n) =>
      `<span>${n ? metric === "us" ? duration(n) : compact.format(n) : "0"}</span>`);
    $("airLegend").innerHTML = groups.map(g =>
      `<span style="--tone:${g.color}"><i></i>${esc(g.name)}</span>`).join("");
    inspect = (b) => {
      const column = b && columns[(Number(b.dataset.bucket) - origin) / step];
      // A touched bar can keep focus long after the user scrolls past it.
      const bar = b?.getBoundingClientRect();
      if (!column || !barInView(bar)) {
        tip.hidden = true;
        return;
      }
      tip.innerHTML = column.html;
      tip.hidden = false;
      const panel = $("airTrend").getBoundingClientRect();
      const right = bar.right - panel.left + 8, left = bar.left - panel.left - tip.offsetWidth - 8;
      const room = panel.width - tip.offsetWidth;
      const x = right <= room - 6 ? right : left;
      // A tall legend can leave no room outside the panel. Use the space
      // beside the selected bar, or above/below the bars on narrow screens.
      const height = tip.getBoundingClientRect().height;
      const y = x >= 6 ? bar.top : bar.top > innerHeight - bar.bottom
        ? bar.top - height - 6 : bar.bottom + 6;
      const top = Math.max(4, Math.min(y, innerHeight - height - 4));
      tip.style.top = (top - panel.top - $("airTrend").clientTop) + "px";
      tip.style.left = (x < 6 ? room / 2 : x) + "px";
    };
    plot.onpointerover = (e) => inspect(e.target.closest("button") || plot.querySelector("button:focus-visible"));
    plot.onpointerleave = () => inspect(plot.querySelector("button:focus-visible"));
    const focused = plot.querySelector("button:focus");
    refreshButtons(plot, `<div class="airAxis">${scale.join("")}</div>
      <div class="airBars">${columns.map((c) => c.bar).join("")}</div>
      <div class="airTicks" style="grid-template-columns:repeat(${size},minmax(0,1fr))">${labels.join("")}</div>`);
    // refreshButtons follows absolute UTC buckets. If the selected interval
    // expired, keep keyboard focus at the nearest edge of the window.
    if (focused && !focused.isConnected && document.activeElement === document.body) {
      const edge = Number(focused.dataset.bucket) < origin ? "first" : "last";
      plot.querySelector(".airBars button:" + edge + "-child").focus({ preventScroll: true });
    }
    if (inspecting) inspect(plot.querySelector("button:hover") || plot.querySelector("button:focus"));
    else tip.hidden = true;
    plot.onkeydown = (e) => {
      if (e.key === "Escape") tip.hidden = true;
      const target = e.key === "ArrowRight" ? e.target.nextElementSibling :
        e.key === "ArrowLeft" ? e.target.previousElementSibling : null;
      if (target) {
        e.preventDefault();
        target.focus();
      }
    };
  }

  function intervalStart(i) {
    return Math.max(data.start, (data.origin ?? data.start) + i * data.step);
  }

  // Both rankings use sparse [frames, microseconds] pairs and scale each
  // row to its own peak. An empty slot still occupies its place in time.
  function activity(r, times) {
    const air = metric === "us";
    const series = Array.from({ length: data.size }, (_, i) => r.series[i]?.[air ? 1 : 0] || 0);
    const peak = Math.max(...series);
    const amount = v => value(v) + (air ? "" : " frames");
    const slot = series.indexOf(peak);
    const peakTime = times ? times[slot] : shortDate(intervalStart(slot));
    const peakLabel = peak ? "Peak interval " + peakTime + " · " + amount(peak) : "No timed uploads";
    const bars = series.map((v, i) => {
      if (times && air && !v && r.series[i]?.[0])
        return `<i class="untimed" title="${times[i]} · Untimed"></i>`;
      const title = times ? ` title="${times[i]} · ${v ? amount(v) : "No recorded uploads"}"` : "";
      // Even a single upload after a busy interval must remain visible.
      const style = v ? `height:${100 * v / peak}%;min-height:1px` : "height:0%";
      return `<i style="${style}"${title}></i>`;
    }).join("");
    return { bars, peakLabel };
  }

  // These links belong to the managing browser. Never infer a past link
  // from an import, the client's current AP, a channel or a shared SSID.
  const clientAddresses = new WeakMap();
  function showClients(panel, ap, report) {
    // Generate the masks only after release. Queuing rendered HTML would
    // let an old reveal reappear after the click or the ten-second timeout.
    cancelAnimationFrame(panel.pendingRender);
    panel.pendingRender = null;
    const pressed = panel.querySelector(".addressMask:active");
    if (pressed && Object.hasOwn(report.clients, clientAddresses.get(pressed))) {
      panel.pendingRender = requestAnimationFrame(() => {
        if (panel.isConnected && panel.closest("details").open) showClients(panel, ap, report);
      });
      return;
    }
    const clients = Object.entries(report.clients).map(([id, stats]) => ({
      ...stats, id, wifi: "client",
    })).sort((a, b) => b[metric] - a[metric] || b.count - a.count || b.last - a.last);
    const amount = sum(clients.map(c => c[metric]));
    const frames = sum(clients.map(c => c.count));
    const timed = sum(clients.map(c => c.timed));
    const air = metric === "us";
    const title = air ? "Client airtime" : "Client frames";
    const unit = air ? "" : " frames";
    const heading = `<div class="airClientHead"><b>${title} · ${clients.length}</b>
      <span>${amount ? value(amount) + unit + " · " : ""}${number(timed)} of ${number(frames)} frames timed</span></div>`;
    const expiry = report.discover && !demo
      ? " Discovery history expires after 24 hours of inactivity across all APs or eviction at the 512-client limit." : "";
    if (!clients.length) {
      if (active && panel.contains(active.button)) setReveal(null);
      clientMessage(panel, "No client uploads recorded for this AP in this period. " +
        "Beacons and downloads count toward the AP’s own total. Clients may still be connected. " +
        "This list only shows clients heard sending to this radio." +
        (report.discover ? expiry : " Only saved pairs are tracked. Check discovery in Devices → Wi-Fi networks."));
      return;
    }
    const times = Array.from({ length: data.size }, (_, i) => shortDate(intervalStart(i)));
    const rows = clients.map((c, i) => {
      const label = lookup(c, null);
      const name = streamer ? streamerTitle(c, label) : label?.name || c.id;
      const address = streamer ? maskButton("uplink", ap.key + "|" + rowKey(c), c.id) :
        name === c.id ? "" : `<small>${esc(c.id)}</small>`;
      const v = c[metric];
      const trend = c.series && activity(c, times);
      const coverage = c.timed && c.timed < c.count ? number(c.timed) + " timed · " : "";
      return `<li style="${rankStyle(i)}">
        <span class="airRank">${v ? i + 1 : "–"}</span>
        <span class="airClientName"><bdi>${esc(name)}</bdi>${address}</span>
        <span class="airMeter"><span><i style="width:${v ? 100 * v / clients[0][metric] : 0}%"></i></span>
          <b>${v ? share(v / amount) : "–"}</b></span>
        <span class="airClientValue"><b>${v ? value(v) + unit : "Untimed"}</b>
          <small>${coverage}${air ? number(c.count) + " frames" : c.us ? duration(c.us) : "Untimed"}</small></span>
        ${trend ? `<span class="airPattern" role="img" aria-label="${trend.peakLabel}">${trend.bars}</span>` : ""}
      </li>`;
    }).join("");
    // Keep list focus for PageDown. Follow a visible, focused client through
    // a rank change whether it was selected by pointer or keyboard.
    let list = panel.querySelector("ol");
    if (!list) {
      panel.innerHTML = '<div></div><div role="status"></div><ol aria-label="Ranked clients" tabindex="0"></ol>';
      list = panel.querySelector("ol");
    }
    const scroll = list.previousScroll ?? list.scrollTop;
    const focused = list.querySelector("button:focus");
    const follow = focused && visibleInList(focused, list);
    const showing = active && panel.contains(active.button);
    panel.firstElementChild.innerHTML = heading + `<p>Uploads to this AP only · Shares exclude AP transmissions${report.discover ? "" : " · Saved pairs only"}.${expiry}</p>
      <p>Activity · ${data.step / 3600000}h bars scaled to each client’s peak. The last interval is still in progress.</p>`;
    refreshMarkup(list, rows);
    list.style.height = "";
    delete list.previousScroll;
    list.scrollTop = scroll;
    if (focused && document.activeElement === document.body) list.focus({ preventScroll: true });
    if (follow && list.contains(document.activeElement) && !visibleInList(document.activeElement, list))
      document.activeElement.scrollIntoView({ block: "nearest", inline: "nearest" });
    panel.querySelectorAll(".addressMask").forEach((button, i) => clientAddresses.set(button, clients[i].id));
    if (showing) {
      const button = panel.querySelector('.addressMask[aria-pressed="true"]');
      if (button) active.button = button;
      else setReveal(null);
    }
  }

  function visibleInList(target, list = target) {
    const row = target.getBoundingClientRect(), box = list.getBoundingClientRect();
    return row.bottom > Math.max(0, box.top) && row.top < Math.min(innerHeight, box.bottom);
  }

  const panels = new WeakMap();
  function clientMessage(panel, text) {
    if (panel.contains(document.activeElement))
      panel.parentElement.querySelector("summary").focus({ preventScroll: true });
    panel.textContent = text;
  }
  function clearClients(panel, text = "", rollover = false) {
    cancelAnimationFrame(panel.pendingRender);
    panel.pendingRender = null;
    if (active && panel.contains(active.button)) setReveal(null);
    panels.delete(panel);
    const list = rollover && panel.querySelector("ol");
    if (!list) return clientMessage(panel, text);
    // Across an hour boundary retain only the scroll container. Remove
    // previous totals immediately, even if the new request is slow.
    list.previousScroll ??= list.scrollTop;
    list.style.height = list.offsetHeight + "px";
    if (list.contains(document.activeElement)) list.focus({ preventScroll: true });
    list.replaceChildren();
    panel.firstElementChild.replaceChildren();
    panel.querySelector('[role="status"]').textContent = text;
  }

  // Move open panels with their AP during a redraw. Keep their existing
  // buttons and scroll position while the next report is in flight.
  function preserveClients(previous, reading, followingControl) {
    const panel = previous.querySelector(".airClients");
    if (!panel) return;
    const list = panel.querySelector("ol");
    const scroll = list?.scrollTop;
    const focused = list === document.activeElement;
    // A visible focused button or summary already anchors the page.
    // Among lists with at least half their usable height in view, follow
    // the focused one first, then the one nearest the viewport centre.
    const box = list?.getBoundingClientRect();
    if (box?.height && !followingControl) {
      const visible = Math.min(box.bottom, innerHeight) - Math.max(box.top, 0);
      const distance = focused ? -1 : Math.abs((box.top + box.bottom - innerHeight) / 2);
      if (visible >= Math.min(box.height, innerHeight) / 2 && distance < reading.distance) {
        reading.distance = distance;
        reading.list = list;
        reading.top = box.top;
      }
    }
    return details => {
      details.querySelector(".airClients").replaceWith(panel);
      if (list) list.scrollTop = scroll;
      if (focused) list.focus({ preventScroll: true });
    };
  }

  let correctingStart, nextAccessCheck = 0;
  async function loadClients(details) {
    const panel = details.querySelector(".airClients");
    if (!panel) return;
    if (!details.open || !data || page !== "airtime") return clearClients(panel);
    const ap = ranked.find(r => r.key === details.querySelector("summary").dataset.section);
    if (!ap) return clearClients(panel);
    if (demo) {
      showClients(panel, ap, { discover: true, clients: ap.clients });
      return;
    }
    const session = ownerSession();
    if (!session || !remoteRoaming?.active || remoteRoaming.stale || session !== roamSession) {
      const checking = session && session === roamSession;
      const unavailable = remoteRoaming?.stale || (checking && roamError?.action === "status");
      return clearClients(panel, unavailable ? "Tracking status unavailable." :
        checking ? "Checking Wi-Fi tracking access…" :
        info?.roaming ? "Open Airtime in the browser that manages Wi-Fi tracking to see client activity." :
        "To rank clients, start 24/7 tracking in Devices → Wi-Fi networks.");
    }
    let state = panels.get(panel);
    if (!state || state.session !== session || state.start !== data.start || state.days !== days) {
      // Either the parent or the clients response can cross the hour first.
      const rollover = state ? state.session === session && state.days === days :
        panel.querySelector("ol")?.previousScroll != null;
      clearClients(panel, "Loading client uploads…", rollover);
      state = { session, start: data.start, days };
      panels.set(panel, state);
    }
    function renderReport() {
      showClients(panel, ap, state.report);
      state.metric = metric;
      state.profile = profile;
    }
    if (state.report && (state.metric !== metric || state.profile !== profile)) renderReport();
    if (state.now === data.now) return;
    state.now = data.now;
    const request = state.request = {};
    const current = () => panel.isConnected && state.request === request && panels.get(panel) === state &&
      panel.closest("details").open && page === "airtime" && data?.start === state.start &&
      days === state.days && session === ownerSession();
    try {
      const response = await fetch("/api/wifi/roaming", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Airtrace-Roaming": "2" },
        body: JSON.stringify({ action: "clients", session, ap: ap.id, days }),
        signal: AbortSignal.timeout(8000),
      });
      if (!current()) return;
      if ([401, 403, 404, 409].includes(response.status)) {
        // A rejected session invalidates every open AP, including other
        // panels with successful or pending requests.
        resetRoamingOwner();
        // A concurrent inventory edit can reject an otherwise valid
        // session. Check once now, then rely on the normal ten-second poll.
        if (performance.now() >= nextAccessCheck) {
          nextAccessCheck = performance.now() + 10000;
          syncRoaming();
        }
        return;
      }
      if (!response.ok && response.status < 500 && response.status !== 429)
        return clearClients(panel, "Client activity unavailable. Retrying on the next refresh.");
      if (!response.ok) throw Error();
      const report = await response.json();
      if (!current()) return;
      if (report.start !== data.start) {
        // The hour rolled over between the two reads. Refresh the parent
        // once, even if several expanded rows notice the same boundary.
        clearClients(panel, "Client period changed. Refreshing history…", true);
        if (correctingStart !== data.start && next !== Infinity) {
          correctingStart = data.start;
          next = 0;
          refresh();
        }
        return;
      }
      correctingStart = undefined;
      state.request = null;
      state.report = report;
      const note = panel.querySelector('[role="status"]');
      if (note) note.textContent = "";
      renderReport();
    } catch {
      if (!current()) return;
      state.request = null;
      if (!state.report || !panel.querySelector("ol"))
        return clearClients(panel, "Client activity unavailable. Retrying on the next refresh.");
      // A transient fetch failure need not discard an authorized list.
      // Tracking changes and failed ownership checks still clear it at once.
      panel.querySelector('[role="status"]').textContent =
        "Showing the last client report. Retrying on the next refresh.";
    }
  }
  $("airRows").addEventListener("toggle", e => loadClients(e.target), true);
  function refreshClients(removed) {
    for (const panel of $("airRows").querySelectorAll(".airClients")) {
      const state = panels.get(panel);
      // Either the displayed list or a pending update could contain
      // the revoked client. Skip only panels known to be unaffected.
      if (removed && state?.report && !state.request && !panel.pendingRender &&
          !removed.some(id => Object.hasOwn(state.report.clients, id))) continue;
      clearClients(panel);
      if (panel.parentElement.open) loadClients(panel.parentElement);
    }
  }

  function row(r) {
    const amount = r[metric], air = metric === "us";
    const perSecond = (air ? amount : amount * 1000) / sampled(r);
    const { bars, peakLabel } = activity(r);
    const detail = [
      !streamer && !r.audio && displayId(r),
      !streamer && r.wifi === "ap" && r.ssid && "SSID " + r.ssid,
      "Last heard " + shortDate(r.last),
      peakLabel,
      duration(sampled(r) * 1000) + " sampled",
      r.wifi && number(r.timed || 0) + " of " + number(r.count) + " Wi-Fi frames timed",
      air && duration(r.us / (r.wifi ? r.timed : r.count)) + (r.wifi ? " per timed frame" : " per frame"),
    ].filter(Boolean);
    return `<details style="${rankStyle(r.rank - 1)}">
      <summary class="airGrid" data-section="${esc(r.key)}">
        <span class="airRank">${String(r.rank).padStart(2, "0")}</span>
        <span class="airIdentity">${svg(r.icon)}<span><b>${esc(r.name)}</b>${network(r, "row")}<small>${esc(r.subtitle)}</small></span></span>
        <span class="airMeter"><span><i style="width:${100 * amount / ranked[0][metric]}%"></i></span>
          <b>${share(amount / total)}</b></span>
        <b class="airAmount">${value(amount)}</b>
        <span class="airSpeed">${perSecond < 0.01 ? perSecond.toPrecision(2) : perSecond.toFixed(2)}</span>
        <span class="airFrames">${number(r.count)}</span>
        <span class="airPattern" aria-hidden="true">${bars}</span>
        <i class="airChevron">${svg("forward")}</i>
      </summary>
      <div class="airDetail">${streamer && !r.audio ? maskButton("air", r.key, radioAddress(r, data.identities)) : ""}
        ${detail.map((d) => `<span>${esc(d)}</span>`).join("")}
        <span class="airExtra">${number(r.count)} frames · ${+perSecond.toPrecision(3)} ${air ? "ms" : "frames"} / sampled s</span>
        ${streamer || r.audio ? "" : `<button class="link" data-sender="${esc(r.key)}">Name sender ${svg("arrow")}</button>`}
      </div>
      ${r.wifi === "ap" ? '<section class="airClients" aria-label="Client uploads"></section>' : ""}</details>`;
  }

  // Normalize spellings for search without changing displayed labels.
  const comparableName = text => text.normalize("NFKD").toLowerCase().toUpperCase();
  function rows() {
    if (active && !clientAddresses.has(active.button)) setReveal(null);
    const query = comparableName(search.value.trim());
    const found = !query ? ranked : ranked.filter((r) =>
      comparableName([r.name, r.subtitle, streamer ? "" : r.id, !streamer && r.wifi === "ap" ? r.ssid : ""]
        .join(" ")).includes(query));
    $("airCount").textContent = query ? found.length + " of " + ranked.length :
      senderCount > ranked.length ? ranked.length + " of " + number(senderCount) : number(senderCount);
    search.placeholder = senderCount > ranked.length ? "Search top " + ranked.length : "Find sender";
    // Reading an open panel doesn't require keeping a control focused.
    // Extend the rendered rows, without moving focus or changing the filter.
    const retained = new Set(Array.from(
      $("airRows").querySelectorAll("details:is([open], :focus-within) > summary"),
      summary => summary.dataset.section,
    ));
    const index = found.findLastIndex(r => retained.has(r.key));
    if (index >= limit) limit = (Math.floor(index / batch) + 1) * batch;
    const previous = $("airRows").firstElementChild;
    const reading = { distance: Infinity };
    refreshButtons($("airRows"), found.slice(0, limit).map(row).join("") ||
      '<p class="hint">No matching senders.</p>',
      {
        keepPosition: true,
        restore: (details, anchored) => preserveClients(details, reading, anchored),
        afterRestore() {
          // Until every open AP is back, the shorter document can clamp scrollY.
          if (reading.list?.isConnected)
            window.scrollBy(0, reading.list.getBoundingClientRect().top - reading.top);
        },
      });
    if (active && !active.button.isConnected) setReveal(null);
    // Replaced rows receive native toggle events when reopened.
    if (previous === $("airRows").firstElementChild)
      for (const details of $("airRows").querySelectorAll("details[open]")) loadClients(details);
    $("airMore").hidden = found.length <= limit;
  }
  search.oninput = () => {
    limit = batch;
    rows();
  };
  $("airMore").onclick = () => {
    limit += batch;
    rows();
  };
  $("airRows").onclick = (e) => {
    // Safari can dispatch a click without giving the button focus.
    e.target.closest(".airClients .addressMask")?.focus({ preventScroll: true });
    const key = e.target.closest("button")?.dataset.sender;
    if (key && !streamer) {
      const sender = ranked.find((r) => r.key === key);
      if (sender) openSender({ ...sender, channel: displayChannel(sender) }, data);
    }
  };
  return { refresh, draw, reveal, refreshClients };
}
