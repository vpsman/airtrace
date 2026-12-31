"use strict";
const $ = (id) => document.getElementById(id);
const icons = {
  bars: "M3 20h18M5 16v-5m5 5V4m5 12V8m5 8v-3",
  topology: "M9 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M2 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0M16 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0M10 8l-4 7m8-7 4 7M8 18h8",
  search: "M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M16 16l5 5",
  expand: "M8 4H4v4m12-4h4v4M4 16v4h4m8 0h4v-4",
  collapse: "M4 8h4V4m8 0v4h4M4 16h4v4m8 0v-4h4",
  back: "m14.5 6-6 6 6 6",
  forward: "m9.5 6 6 6-6 6",
  wifi: "M2 8q10-9 20 0M5 12q7-7 14 0M8.5 16q3.5-3.5 7 0M12 20h.01",
  client: "M8 2h8q2 0 2 2v16q0 2-2 2H8q-2 0-2-2V4q0-2 2-2M11 18h2",
  bluetooth: "m5 6 13 11-6 5V2l6 5L5 18",
  mesh: "M4 7 12 2l8 5v10l-8 5-8-5zM4 7l8 5 8-5m-8 5v10",
  audio: "M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4",
  private:
    "M3 3l18 18M10 5a11 11 0 0 1 12 7 15 15 0 0 1-3 4M6 6a16 16 0 0 0-4 6q10 14 16 6M9 9a4 4 0 0 0 6 6",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
  layers: "M3 7l9-5 9 5-9 5zM3 12l9 5 9-5M3 17l9 5 9-5",
  bolt: "M13 2 4 14h7l-1 8 10-12h-8z",
  map: "M3 5l6-2 6 3 6-2v15l-6 2-6-3-6 2zM9 3v15M15 6v15",
  time: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2",
  settings:
    "M3 6h5m4 0h9M3 12h10m4 0h4M3 18h4m4 0h10M8 4h4v4H8zM13 10h4v4h-4zM7 16h4v4H7z",
  water: "M3 5h18M3 10h6m3 0h9M3 15h12m3 0h3M3 20h18",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  pause: "M8 5v14M16 5v14",
  live: "M6 4v16l14-8z",
  antenna:
    "M12 12v9M8 21h8M8.5 8a5 5 0 0 0 0 7M15.5 8a5 5 0 0 1 0 7M5 4a10 10 0 0 0 0 15M19 4a10 10 0 0 1 0 15M12 11v1",
};
const svg = (k) =>
  `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${k === "pause" ? 3 : 1.7}" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[k]}"/></svg>`;
document
  .querySelectorAll("[data-icon]")
  .forEach((i) => (i.innerHTML = svg(i.dataset.icon)));
const standalone = document.documentElement.hasAttribute("data-standalone"),
  demo = standalone || new URLSearchParams(location.search).has("demo"),
  simulation = demo ? createDemo() : null,
  colors = [
    "#53e4c3",
    "#ffb367",
    "#b395ff",
    "#6cbfff",
    "#fc80aa",
    "#f3e580",
    "#bbbbbb",
    "#80a7ff",
  ];
const { sources } = Profiles;
const privacyKey = demo ? "airtrace.demo.streamer" : Profiles.privacyKey;
const privacyStore = demo ? sessionStorage : localStorage;
const streamer = privacyStore.getItem(privacyKey) === "on";
window.addEventListener("pageshow", () => {
  if ((privacyStore.getItem(privacyKey) === "on") !== streamer) reloadClean();
});
let profile,
  profileError = false;
try {
  profile = demo ? simulation.profile : Profiles.load();
} catch {
  profileError = true;
  profile = Profiles.empty();
}
let saved = profile.networks,
  labels = profile.overrides;
function updateProfile(patch) {
  if (profileError)
    throw Error(
      "Existing settings could not be loaded. Restore a valid configuration first.",
    );
  const next = { ...profile, ...patch };
  const tagSourcesChanged = next.networks.Thread !== saved.Thread ||
    next.networks.UniFi?.devices !== saved.UniFi?.devices;
  if (!demo) Profiles.save(next);
  profile = next;
  saved = profile.networks;
  labels = profile.overrides;
  if ("matter" in patch || patch.overrides || tagSourcesChanged) drawMatterTags();
  if (patch.networks) refreshOpenAp();
}
function reloadClean() {
  document.documentElement.style.visibility = "hidden";
  location.reload();
}
$("privacyToggle").checked = streamer;
if (demo) $("privacyScope").textContent = "This setting only affects the demo in this tab.";
$("privacyToggle").onchange = () => {
  try {
    privacyStore.setItem(privacyKey, $("privacyToggle").checked ? "on" : "off");
    reloadClean();
  } catch {
    $("privacyToggle").checked = streamer;
    $("privacyNote").textContent =
      "Could not save streamer mode. Check browser storage.";
  }
};
$("privacyBadge").hidden = !streamer;
$("privacyBadge").onclick = () => $("settings").click();
$("backups").hidden = demo || streamer;
$("backupExport").disabled = profileError;
$("profileWarning").hidden = !profileError;
$("matchDevices").hidden = $("matchLive").hidden = demo || streamer;
if (streamer) {
  document.body.classList.add("streamer");
  $("deviceSearch").placeholder = "Find by name or network";
  $("deviceSearch").autocomplete = "off";
  $("mapHelp").textContent =
    "Streamer mode · Floor plan hidden. Receiver positions are illustrative.";
}
const aliases = new Map();
function senderAlias(r) {
  const key = senderKey(r);
  if (!aliases.has(key))
    aliases.set(key, "Sender " + String(aliases.size + 1).padStart(3, "0"));
  return aliases.get(key);
}
const rowKey = (r) => (streamer ? senderAlias(r) : senderKey(r));
// Only a scoped, opaque token enters the DOM while a radio address is masked.
// A changing sort order or a new address on the same row cannot inherit a reveal.
const tokens = new Map();
function opaqueToken(identity) {
  if (!tokens.has(identity)) tokens.set(identity, String(tokens.size + 1));
  return tokens.get(identity);
}
let revealed = null,
  hideTimer;
function streamName(value, fallback, address, nwk) {
  const name = String(value || "");
  const short = String(nwk || address || "").toUpperCase();
  // Remove PAN/address pairs together, including the device's own short
  // address attached to a name. Keep ambiguous words and numeric ranges.
  let clean = name.replace(
    /(?:(?<![\p{L}\p{N}])PAN[\s:=_-]+)?(?:0x)?[a-f\d]{4}\s*\/\s*(?:NWK[\s:=_-]+)?(?:0x)?([a-f\d]{16}|[a-f\d]{4})(?![a-f\d])/giu,
    (pair, id, offset) => {
      // A slash can also separate two full addresses. Do not consume the
      // last or first group of either as a short PAN or network ID.
      if (/^(?:[:_.\s-][a-f\d]{4}){2}/i.test(name.slice(offset + pair.length))) return pair;
      const removeId = id.length === 16 || id.toUpperCase() === short;
      if (/(?:[a-f\d]{4}[:_.\s-]?){2}$|[a-f\d]{6}-[a-f\d]{2}$/i.test(name.slice(0, offset)))
        return removeId ? pair.split("/")[0] : pair;
      if (removeId) return "";
      if (/[\p{L}\p{N}]/u.test(name[offset - 1] || "") ||
          /[\p{L}\p{N}]/u.test(name[offset + pair.length] || "") ||
          pair.split("/").every(part => /^(?:[A-F]?[a-f]+|\d+)$/.test(part.trim()))) return pair;
      return "";
    },
  );
  // A MAC written in octets has no four-digit group before the slash.
  // Strip only this device's short suffix, leaving bare label text alone.
  if (short.length === 4 && clean.includes("/")) {
    clean = clean.replace(
      /((?:[a-f\d]{2}[:_.\s-]){5,7}[a-f\d]{2})\s*\/\s*(?:NWK[\s:=_-]+)?(?:0x)?([a-f\d]{4})(?![a-f\d]|(?:[:_.\s-][a-f\d]{4}){2})/gi,
      (pair, mac, id) => id.toUpperCase() === short ? mac + " " : pair,
    );
  }
  // Prefer an exact match, even if the sender's address touches its name.
  const compact = address?.replace(/[:.-]/g, "");
  const known = /^[a-f\d]{12}(?:[a-f\d]{4})?$/i.test(compact);
  if (known && name.length >= compact.length && /[^\p{L}\p{N}]/u.test(clean)) {
    const separator = "[^\\p{L}\\p{N}]+";
    const pairs = compact.match(/../g).join(separator);
    const groups = compact.match(/..../g).join(separator);
    // Consume the full IEEE address when it starts with this MAC. Avoid
    // taking just the first two octets of another address that follows.
    const tail = compact.length === 12
      ? "(?:(?:(?:[:_.\\s-]+[a-f\\d]{2}){2}|(?<=[a-f\\d]{4})[:_.\\s-][a-f\\d]{4}|\\.[a-f\\d]{4})(?![a-z\\d]|[:_.\\s-]+[a-f\\d]{2}(?:[a-f\\d]{2})?(?![a-z\\d])))?"
      : "";
    const match = new RegExp("(?:0x)?(?:" + pairs + "|" + groups + ")" + tail + "([:_.-]?)", "giu");
    clean = clean.replace(match, (_, separator, at, text) =>
      at && !/\s/.test(text[at - 1]) ? separator : "");
  }
  // Match complete 6- or 8-octet tokens before the fallback for addresses
  // attached to text. Otherwise "Office-" contributes an extra "ce-" octet.
  clean = clean
    // Examine a complete run before splitting it. Otherwise a second MAC
    // or a two-digit suffix can make the match start halfway into the first.
    .replace(/(?<![a-z\d])(?:0x)?[a-f\d]{2}(?:[:_.\s-][a-f\d]{2}){5,}(?![a-z\d])/gi, token => {
      // Decimal runs with mixed separators can be dates and times.
      if (!/[a-f]/i.test(token))
        return token.replace(/(?:0x)?\d{2}([:_.\s-])(?:\d{2}\1){4}(?:(?:\d{2}\1){2})?\d{2}/gi, "");
      // Addresses have an even number of octets. Preserve a separate
      // two-character tag at one end when its position is unambiguous.
      if (token.split(/[:_.\s-]/).length % 2) {
        const first = token.match(/^([\da-f]{2})\s/i);
        const last = token.match(/\s([\da-f]{2})$/i);
        if (!first || !last) return first?.[1] || last?.[1] || "";
      }
      return "";
    })
    .replace(/(?<![a-z\d])(?:0x)?[a-f\d]{6}-[a-f\d]{6}(?![a-z\d])/gi,
      token => /[a-f]/i.test(token) || token.replace("-", "") === compact ? "" : token)
    // Switches also print addresses as groups of four. Keep decimal
    // serials and avoid taking a leading label like "Cafe" as a group.
    .replace(/(?<![a-z\d])(?:0x)?[a-f\d]{4}(?:[:_.\s-][a-f\d]{4}){2,}(?![a-z\d])/gi, token => {
      const address = token.replace(/^[A-F][a-f]{3}\s|\s[A-F][a-f]{3}$/g, "");
      if (address.length < 14 || !/[a-f.]/i.test(address)) return token;
      return token.replace(address, "");
    })
    .replace(/(?:0x)?(?:[a-f\d]{2}[:_-]){5,7}[a-f\d]{2}|(?:0x)?(?:[a-f\d]{4}\.){2,3}[a-f\d]{4}/gi, "")
    .replace(/(?<![\p{L}\p{N}])(?:(?:PAN|NWK)[\s:=_-]+(?:0x)?|0x)[a-f\d]{4}(?![\p{L}\p{N}])/giu, "")
    .replace(/(?<!\d)0x([a-f\d]{4})(?![a-f\d])/gi, (token, id) => id.toUpperCase() === short ? "" : token)
    .replace(/(?:0x)?[a-f\d]{12,}/gi, (token, offset, text) => {
      if (/^0x/i.test(token)) return "";
      if (known) {
        const tail = compact.length === 12 ? "(?:[a-f\\d]{4}$)?" : "";
        const rest = token.replace(new RegExp(compact + tail, "gi"), "");
        if (rest !== token) return rest.replace(/[a-f\d]{12,}/gi, "");
      }
      // A complete hex word may be another sender's MAC or IEEE address.
      // Preserve decimal serials and title-case names such as Cafe12345678.
      const standalone = !/[\p{L}\p{N}]/u.test(text[offset - 1] || "") &&
        !/[\p{L}\p{N}]/u.test(text[offset + token.length] || "");
      if (standalone && (token.length === 12 || token.length === 16) &&
          /[a-f]/i.test(token) && !/^[A-F][a-f]+\d+$/.test(token)) return "";
      return /^[a-f]*\d+$/i.test(token) || /\d{12}/.test(token) ? token : "";
    });
  if (clean === name) return name || fallback;
  if (/^[\s\p{P}|+]*$/u.test(clean)) return fallback;
  return clean.replace(/\([\s,]*\)|\[[\s,]*\]/g, "").replace(/\s+_+|\s{2,}/g, " ")
    .replace(/^[\s_./:·-]+|[\s_,./:·-]+$/g, "") || fallback;
}
function streamerTitle(r, label, index) {
  const alias = senderAlias(r);
  return label && label.tag !== "Advertised name"
    ? streamName(label.name, alias, label.device?.ieee || radioAddress(r, index),
        radioId(r.id.split("/")[1], 4) || label.device?.nwk)
    : alias;
}
function radioAddress(r, index = identities) {
  if (r.wifi || !r.channel) return r.id;
  const short = r.id.split("/")[1];
  return (
    radioId(short, 16) ||
    radioId(r.meta, 16) ||
    index.get(senderKey(r)) ||
    short
  );
}
function maskButton(scope, key, address) {
  if (!streamer || !address) return "";
  const token = opaqueToken(scope + "|" + key + "|" + address),
    open = token === revealed;
  const type = address.includes(":")
    ? "MAC"
    : address.length === 16
      ? "IEEE"
      : "NWK";
  const action = open
    ? "Hide " + type + " address"
    : "Reveal " + type + " address for up to 10 seconds";
  // The blur is generated from a constant CSS placeholder. Never paint the
  // address (even under a filter) or put it in an attribute while concealed.
  return `<button type="button" class="addressMask" data-reveal="${token}" aria-pressed="${open}" aria-label="${action}${open ? " " + esc(address) : ""}">${open ? esc(address) : ""}</button>`;
}
function maskedTitle(name, scope, key, address) {
  return `<span class="senderTitle"><b>${esc(name)}</b>${maskButton(scope, key, address)}</span>`;
}
function setReveal(token, button) {
  clearTimeout(hideTimer);
  revealed = token;
  if (token) hideTimer = setTimeout(() => setReveal(null), 10000);
  if (page === "airtime") airtime.reveal(token ? button : null);
  if (progress) paintSenders(progress);
  if (counts) drawTalkers();
  else if (page === "devices") showInventory();
}
// Some browsers don't focus a summary during a pointer press. Chromium can
// leave :active set on it after pressing Space on a nested button.
let pressedSummary;
document.addEventListener("pointerdown", e => { pressedSummary = e.target.closest?.("summary"); }, true);
for (const event of ["pointerup", "pointercancel", "blur"])
  window.addEventListener(event, () => { pressedSummary = null; });

// Keep keyboard focus and expanded sections on the same items across polls.
function refreshButtons(el, html, options = {}) {
  cancelAnimationFrame(el.pendingRender);
  if (el.rendered === html) return;
  // Replacing a pressed button cancels its native click on release.
  // Never delay concealing a revealed address.
  const visible = el.querySelector('[data-reveal][aria-pressed="true"]');
  if ((!visible || visible.dataset.reveal === revealed) &&
      (el.contains(pressedSummary || null) || el.querySelector("button:active, summary:active:focus"))) {
    el.pendingRender = requestAnimationFrame(() => refreshButtons(el, html, options));
    return;
  }
  const active = document.activeElement;
  // A signal's strongest sweep can change without changing its identity.
  const identity = (b) => b.dataset.signal ?? JSON.stringify(b.dataset);
  const key = el.contains(active) && active.matches("button, summary") && identity(active);
  const { restore, keepPosition } = options;
  let top = null;
  if (key && (keepPosition || active.matches(":focus-visible"))) {
    const list = keepPosition && active.closest("ol");
    const row = active.getBoundingClientRect(), panel = (list || el).getBoundingClientRect();
    if (row.bottom > Math.max(0, panel.top) && row.top < Math.min(innerHeight, panel.bottom))
      top = row.top;
  }
  // A visible control elsewhere on the page (such as a chart bar) takes
  // precedence over following a client list that changed rank.
  const outside = restore && active !== document.body && !el.contains(active)
    ? active.getBoundingClientRect() : null;
  const anchored = top !== null || (outside && outside.bottom > 0 && outside.top < innerHeight);
  const expanded = new Map(
    [...el.querySelectorAll("details[open] > summary[data-section]")].map(s =>
      [identity(s), restore?.(s.parentElement, anchored)]),
  );
  el.innerHTML = html;
  el.rendered = html;
  if (expanded.size)
    for (const summary of el.querySelectorAll("summary[data-section]")) {
      const id = identity(summary);
      if (!expanded.has(id)) continue;
      summary.parentElement.open = true;
      expanded.get(id)?.(summary.parentElement);
    }
  options.afterRestore?.();
  if (!key) return;
  const next = [...el.querySelectorAll("button, summary")].find((b) => identity(b) === key);
  next?.focus({ preventScroll: true });
  if (!next || top === null) return;
  if (keepPosition) window.scrollBy(0, next.getBoundingClientRect().top - top);
  else next.scrollIntoView({ block: "nearest", inline: "nearest" });
}
function refreshMarkup(el, html) {
  const button = document.activeElement;
  const focus = el.contains(button) && button.dataset.reveal;
  el.innerHTML = html;
  if (focus)
    el.querySelector(`[data-reveal="${focus}"]`)?.focus({
      preventScroll: true,
    });
}
if (streamer) {
  document.addEventListener(
    "click",
    (e) => {
      const button = e.target.closest("[data-reveal]");
      const token = button?.dataset.reveal;
      if (token || revealed)
        setReveal(token && token !== revealed ? token : null, button);
    },
    true,
  );
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && revealed) setReveal(null);
  });
  const conceal = () => {
    if (revealed) setReveal(null);
  };
  document.addEventListener("visibilitychange", conceal);
  window.addEventListener("blur", conceal);
  window.addEventListener("pagehide", conceal);
}

function receiverDescription(r) {
  const local = profile.receiverDescriptions;
  return local && Object.hasOwn(local, r.name)
    ? local[r.name]
    : r.description?.trim() || "";
}
function receiverName(i) {
  if (streamer) return "Receiver " + letter(i);
  const r = rx(i);
  if (!r) return "Removed receiver";
  const description = receiverDescription(r);
  return description ? r.name + " - " + description : r.name;
}
function listenerName(receiver) {
  if (streamer) return "Receiver";
  if (!info) return receiver;
  const i = info.receivers.findIndex((r) => r.name === receiver);
  return i < 0 ? receiver : receiverName(i);
}
function profileSummary(p) {
  const tags = Object.keys(p.matter || {}).length;
  const n = Object.values(p.networks).reduce(
    (total, net) => total + (net?.devices?.length || 0),
    0,
  );
  const overrides = Object.keys(p.overrides).length;
  return `${n} device${n === 1 ? "" : "s"} · ${overrides} manual label${overrides === 1 ? "" : "s"}${tags ? " · " + tags + (tags === 1 ? " Matter tag" : " Matter tags") : ""} · ${p.apGroups?.length || 0} AP groups · ${p.map.image ? "includes floor plan" : "no floor plan"}`;
}
let pendingBackup = null;
function cancelRestore() {
  pendingBackup = null;
  $("restorePanel").hidden = true;
  $("backupMessage").textContent = "";
}
$("dialog").addEventListener("close", cancelRestore);
$("cancelRestore").onclick = cancelRestore;
$("backupExport").onclick = () => {
  if (demo || streamer || profileError) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(profile)], { type: "application/json" }),
  );
  a.download =
    "airtrace-config-" + new Date().toISOString().slice(0, 10) + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$("backupImport").onclick = () => $("backupFile").click();
$("backupFile").onchange = async (e) => {
  if (streamer || demo) return;
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  cancelRestore();
  try {
    if (file.size > 16 * 1024 * 1024) throw Error("Too large");
    const candidate = Profiles.validate(JSON.parse(await file.text()));
    if (candidate.map.image) {
      const img = new Image();
      img.src = candidate.map.image;
      await img.decode();
      if (Math.max(img.naturalWidth, img.naturalHeight) > 1600)
        throw Error("Image too large");
    }
    if (!$("dialog").open) return;
    pendingBackup = candidate;
    $("restoreInfo").textContent = profileSummary(candidate);
    $("restorePanel").hidden = false;
  } catch {
    $("backupMessage").textContent =
      "Invalid or unsupported Airtrace backup. Nothing changed.";
  }
};
$("restoreBackup").onclick = () => {
  if (!pendingBackup || demo || streamer) return;
  try {
    Profiles.save(pendingBackup);
    reloadClean();
  } catch {
    $("backupMessage").textContent =
      "Could not restore. Check browser storage. Your existing settings are unchanged.";
  }
};
window.addEventListener("storage", (e) => {
  if (e.key === privacyKey && (e.newValue === "on") !== streamer)
    return reloadClean();
  if (demo || e.key !== Profiles.key) return;
  if (!e.newValue) return reloadClean();
  const next = Profiles.validate(JSON.parse(e.newValue));
  const changed =
    next.preferences.liveInterval !== profile.preferences.liveInterval;
  const groupsChanged = JSON.stringify(next.apGroups) !== JSON.stringify(profile.apGroups);
  const descriptionsChanged =
    JSON.stringify(next.receiverDescriptions) !== JSON.stringify(profile.receiverDescriptions);
  profile = next;
  saved = profile.networks;
  labels = profile.overrides;
  if ($("panSettings").open && !streamer) loadPanFields(true);
  drawMatterTags();
  if (groupsChanged) {
    syncApGroups();
    drawGroupEditor();
    senderPage = 0;
  }
  refreshOpenAp();
  if (
    $("liveSort").value !== profile.preferences.liveSort ||
    $("liveSize").value !== profile.preferences.liveSize
  )
    senderPage = 0;
  for (const k in profile.preferences) $(k).value = profile.preferences[k];
  if (page === "topology") topology.reclassify();
  if (changed) {
    stream?.close();
    stream = null;
    syncStream();
  }
  if (info) {
    initMap();
    if (descriptionsChanged && !streamer) {
      refreshReceiverLabels();
      if ($("dialog").open) {
        for (const [i, input] of $("receiverFields").querySelectorAll("input").entries()) {
          if (input.value === input.defaultValue)
            input.value = input.defaultValue = receiverDescription(rx(i));
        }
      }
    }
    if (page === "map") mapData();
    summary();
    if (page === "airtime") airtime.draw();
    if (page === "devices") {
      showDevices();
      drawTalkers();
    }
    if (page === "monitor" && progress) paintNow();
    $("backupSummary").textContent = streamer ? "" : profileSummary(profile);
  }
});

const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const spectrumBins = 1670; // 50 kHz bins from 2400 to 2483.5 MHz in both sweep modes.
const num = (x) =>
    Math.max(0, Math.min(spectrumBins - 1, Math.floor((x - 2400) * 20))),
  mhz = (i) => (2400 + (i + 0.5) / 20).toFixed(3);
const clock = (t) => new Date(t).toLocaleTimeString("en-GB"),
  dateTime = (t) =>
    new Date(t).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
    }) +
    " " +
    clock(t);
const iso = (t) =>
  new Date(t - new Date(t).getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, -1);
const titles = {
  monitor: "Spectrum monitor",
  airtime: "Airtime leaders",
  topology: "Network topology",
  devices: "Devices & signals",
  channels: "Channel health",
  events: "Event log",
  map: "Location estimate",
};
let page = "monitor",
  info,
  frames = [],
  idx = -1,
  paused = false,
  playing = false,
  serial = 0,
  busy = false,
  evt = [],
  oldest = 0,
  pin = null,
  hover = null,
  hide = new Set(),
  latestEvents = 0,
  loading = false;
// Preserve raw observations for statistics, alerts and waterfall history.
// An overlay may use only earlier readings within one minute of the cursor.
function cur() {
  const f = frames[idx];
  if (!f) return;
  const rows = [],
    times = [];
  for (let i = 0; i < info.receivers.length; i++) {
    rows[i] = null;
    for (let j = idx; j >= 0 && f.t - frames[j].t <= 60000; j--) {
      if (frames[j].rows[i]) {
        rows[i] = frames[j].rows[i];
        times[i] = frames[j].t;
        break;
      }
    }
  }
  return { ...f, rows, times };
}
const rx = (i) => info.receivers[i],
  name = (i) => esc(receiverName(i)),
  letter = (i) => String.fromCharCode(i + 65);
const box = (i, x) => `<span style="color:${colors[i]}">${x}</span>`;
// Radio channels overlap. Keep the protocol in the key even at a shared centre.
const channelPlans = {
  wifi: Array.from({ length: 13 }, (_, i) => [i + 1, 2412 + 5 * i]),
  zigbee: Array.from({ length: 16 }, (_, i) => [i + 11, 2405 + 5 * i]),
  ble: Array.from({ length: 40 }, (_, i) => [
    { 0: 37, 12: 38, 39: 39 }[i] ?? i - (i < 12 ? 1 : 2),
    2402 + 2 * i,
  ]),
  classic: Array.from({ length: 79 }, (_, ch) => [ch, 2402 + ch]),
};
const channelNames = { classic: "Bluetooth", wifi: "Wi-Fi", zigbee: "Zigbee / Thread", ble: "BLE" };
const bleAt = new Map(channelPlans.ble.map(([ch, fc]) => [fc, ch]));
const range = $("range");
// Older tabs reject unknown profile fields and can overwrite newer edits.
// Keep this display preference independent of profile saves and restores.
const wifiWidthKey = "airtrace.wifiWidth";
let wifiWidth, savedWidthAtFailure;
function storedWifiWidth() {
  try {
    const value = localStorage.getItem(wifiWidthKey);
    return value === "5" || value === "10" ? Number(value) : 20;
  } catch {
    return 20;
  }
}
function syncStoredWifiWidth() {
  // Keep a tab-only choice if storage hasn't changed since the failed write.
  const stored = storedWifiWidth();
  if (stored !== savedWidthAtFailure) refreshWifiWidth(stored);
}
if (!demo) {
  window.addEventListener("storage", (event) => {
    if (event.key !== wifiWidthKey && event.key !== null) return;
    // Read the latest value in case a queued event predates our own write.
    syncStoredWifiWidth();
  });
}
const wifiSelected = () => range.value.startsWith("wifi");
const compactTools = matchMedia("(max-width: 910px)");
function positionWifiWidth() {
  const control = $("wifiWidth");
  const previous = page === "channels" ? $("protocol") : compactTools.matches ? $("pause") : range;
  if (control.previousElementSibling === previous) return;
  const focused = document.activeElement;
  previous.after(control);
  if (control.contains(focused)) focused.focus({ preventScroll: true });
}
compactTools.addEventListener("change", positionWifiWidth);
function updateWifiWidthVisibility() {
  const visible = page === "monitor" ? wifiSelected() :
    page === "channels" && $("protocol").value === "Wi-Fi";
  $("wifiWidth").hidden = !visible;
  if (!visible) $("wifiWidthError").hidden = true;
}
// Back can restore the menu without firing change, after the demo has drawn.
window.addEventListener("pageshow", (event) => {
  updateWifiWidthVisibility();
  const previousWidth = wifiWidth;
  if (event.persisted && !demo) syncStoredWifiWidth();
  // A changed width already redrew the restored channel.
  if (info && page === "monitor" && previousWidth === wifiWidth) renderSpectrum();
});
function dismissWifiWidthError() {
  if (document.activeElement === $("dismissWifiWidthError"))
    $("wifiWidth").querySelector('[aria-pressed="true"]').focus();
  $("wifiWidthError").hidden = true;
}
$("dismissWifiWidthError").onclick = dismissWifiWidthError;
$("wifiWidth").onclick = (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const width = Number(button.value);
  // Apply locally even when the browser is out of storage. Clicking the
  // selected width again retries a failed save.
  refreshWifiWidth(width);
  if (demo) return;
  const stored = storedWifiWidth();
  if (width === stored) return;
  try {
    localStorage.setItem(wifiWidthKey, button.value);
  } catch {
    savedWidthAtFailure = stored;
    $("wifiWidthError").hidden = false;
    $("wifiWidthMessage").textContent =
      `Unable to save Wi-Fi width. ${width} MHz applies only in this tab. Check browser storage and select it again to retry.`;
    $("wifiWidthError").scrollIntoView({ block: "nearest" });
  }
};
function refreshWifiWidth(width) {
  savedWidthAtFailure = undefined;
  // A successful save in another tab can resolve our warning without a redraw.
  if (width === wifiWidth) return dismissWifiWidthError();
  wifiWidth = width;
  for (const button of $("wifiWidth").children)
    button.setAttribute("aria-pressed", Number(button.value) === wifiWidth);
  dismissWifiWidthError();
  if (wifiSelected()) {
    const [lo, hi] = span();
    if (pin !== null && (pin < lo || pin >= hi)) pin = null;
    clearPlotHover();
  }
  if (info) {
    if (page === "monitor" || page === "map" || page === "channels") render();
    else summary();
    refreshEventLabels();
  }
}
refreshWifiWidth(demo ? 20 : storedWifiWidth());
for (const [band, plan] of Object.entries(channelPlans)) {
  const group = document.createElement("optgroup");
  group.label = {
    wifi: "Wi-Fi",
    zigbee: channelNames.zigbee,
    ble: "Bluetooth LE",
    classic: "Bluetooth Classic",
  }[band];
  const ordered = [...plan].sort(([a], [b]) => a - b);
  for (const [ch, fc] of ordered) {
    const adv = band === "ble" && ch >= 37 ? " Adv" : "";
    const opt = new Option(
      `${channelNames[band]} ${ch}${adv} · ${fc} MHz`,
      band + ch,
    );
    opt.dataset.fc = fc;
    group.append(opt);
  }
  range.append(group);
}
function windowBins(fc, width) {
  return [
    Math.max(0, Math.round((fc - 2400 - width / 2) * 20)),
    Math.min(spectrumBins, Math.round((fc - 2400 + width / 2) * 20)),
  ];
}
function span() {
  const fc = +range.selectedOptions[0]?.dataset.fc;
  return fc ? windowBins(fc, wifiSelected() ? wifiWidth : 10) : [0, spectrumBins];
}
function channelGuide() {
  const guide = $("channelGuide");
  const [lo, hi] = span();
  const key = `${range.value}:${lo}:${hi}`;
  if (guide.dataset.span === key) return;
  guide.dataset.span = key;
  const full = range.value === "0";
  const tracks = Object.entries(channelPlans).map(([band, plan]) => {
    const track = document.createElement("div");
    track.className = "bandTrack " + band + (full ? " full" : "");
    const caption = document.createElement("span");
    caption.textContent = band === "zigbee" ? "Zigbee\nThread" : channelNames[band];
    track.append(caption);
    for (const [ch, fc] of plan) {
      const bin = (fc - 2400) * 20;
      if (bin < lo || bin > hi) continue;
      const minor = full && ((band === "ble" && ch < 37) ||
        (band === "classic" && ch % 10 !== 0 && ch !== 78));
      const tick = document.createElement(minor ? "i" : "button");
      tick.style.left = (100 * (bin - lo)) / (hi - lo) + "%";
      tick.title =
        `${channelNames[band]} ${ch} · ${fc} MHz` +
        (band === "ble" && ch >= 37 ? " · Advertising" : "");
      if (!minor) {
        tick.dataset.range = band + ch;
        tick.textContent = ch;
        tick.setAttribute("aria-label", tick.title);
        tick.setAttribute("aria-pressed", String(range.value === band + ch));
      }
      track.append(tick);
    }
    return track;
  });
  const focused = guide.contains(document.activeElement) && document.activeElement.dataset.range;
  guide.replaceChildren(...tracks);
  if (focused) {
    const tick = guide.querySelector(`[data-range="${focused}"]`) ||
      guide.querySelector('[aria-pressed="true"]');
    tick?.focus({ preventScroll: true });
  }
}
$("channelGuide").onclick = (e) => {
  const key = e.target.dataset.range;
  if (!key) return;
  range.value = range.value === key ? "0" : key;
  range.onchange();
  $("channelGuide")
    .querySelector(`[data-range="${key}"]`)
    ?.focus({ preventScroll: true });
};
async function api(path, o = {}, headers) {
  let data;
  if (demo) {
    data = simulation.read(path, o);
  } else {
    const r = await fetch(
      "/api/" + path + "?" + new URLSearchParams({ demo, ...o }),
      { cache: "no-store", headers, signal: AbortSignal.timeout(path === "airtime" ? 60000 : 8000) },
    );
    if (!r.ok) throw Error("HTTP " + r.status);
    data = await r.json();
  }
  if (streamer && path === "status") {
    data.receivers.forEach((r, i) => {
      r.name = "Receiver " + letter(i);
      r.address = "Address hidden";
      delete r.description;
    });
    data.health.forEach((h) => {
      if (h.error) h.error = "Receiver unavailable";
    });
    data.mqtt = "Hidden";
  }
  return data;
}
function problem(e) {
  $("notice").textContent = "Cannot refresh data. " + e.message;
  $("notice").hidden = false;
}
function changePage(p) {
  if (revealed) setReveal(null);
  // Monitor and Topology have different sender retention windows.
  if ((page === "topology") !== (p === "topology")) {
    stream?.close();
    stream = null;
    if (page === "topology") topology.leave();
  }
  if (p === "airtime") window.scrollTo(0, 0);
  page = p;
  if (p !== "airtime") airtime.refreshClients();
  $("topControls").hidden = p !== "topology";
  $("airControls").hidden = p !== "airtime";
  syncStream();
  const hash = ["devices", "topology", "airtime"].includes(p) ? "#" + p : "";
  if (location.hash !== hash)
    history.replaceState(null, "", location.href.split("#")[0] + hash);
  document
    .querySelectorAll("[data-page]")
    .forEach((b) => b.classList.toggle("active", p === b.dataset.page));
  for (const k in titles) $(k).hidden = k !== page;
  $("range").hidden = page !== "monitor";
  positionWifiWidth();
  updateWifiWidthVisibility();
  $("title").textContent = titles[p];
  document.title = "Airtrace · " + titles[p];
  if (info) {
    if (p === "monitor" && paused && progress) paintSenders(progress);
    if (p === "devices" && counts) drawTalkers();
    if (p === "airtime") airtime.draw();
    render();
    if (p === "events") loadEvents(0);
  }
}
document
  .querySelectorAll("[data-page],[data-go]")
  .forEach(
    (b) => (b.onclick = () => changePage(b.dataset.page || b.dataset.go)),
  );
if (standalone) {
  document.querySelector(".brand").href = location.href.split("#")[0];
  $("source").title = "Restart the simulation";
  $("source").onclick = reloadClean;
} else {
  $("source").onclick = () => location.assign(demo ? "/" : "/?demo");
}
$("demo").onclick = () => location.assign("/?demo");
$("range").onchange = () => {
  pin = null;
  clearPlotHover();
  updateWifiWidthVisibility();
  renderSpectrum();
};
$("layer").onchange = draw;
$("protocol").onchange = () => {
  updateWifiWidthVisibility();
  if (info) channels();
};
$("close").onclick = () => $("dialog").close();
function showReceiverFields() {
  $("receiverMessage").textContent = "";
  $("receiverForm").hidden = !info || streamer || profileError;
  if ($("receiverForm").hidden) return;
  $("receiverFields").innerHTML = info.receivers.map((r, i) =>
    `<label><span><b class="dot" style="color:${colors[i]}"></b>${esc(r.name)}</span>
      <input maxlength="64" autocomplete="off" aria-describedby="receiverHelp"
        value="${esc(receiverDescription(r))}" placeholder="${esc(r.description || "Location or description")}"></label>`,
  ).join("");
}
function refreshEventLabels() {
  if (page === "events" && evt.length)
    refreshButtons($("eventList"), evt.map(eventHTML).join(""));
}
function refreshReceiverLabels() {
  info.receivers.forEach((r, i) => {
    $("layer").options[i + 1].text = receiverName(i);
    $("pins").children[i].title = receiverName(i);
  });
  render();
  if (page === "monitor" && progress) paintNow();
  refreshEventLabels();
  if (page === "devices") {
    drawTalkers();
    showSignals();
  }
  if ($("dialog").open) showSystem();
}
$("receiverForm").oninput = () => ($("receiverMessage").textContent = "");
$("receiverForm").onsubmit = (e) => {
  e.preventDefault();
  if (streamer || !info || profileError) return;
  const fields = $("receiverFields").querySelectorAll("input");
  const descriptions = new Map();
  info.receivers.forEach((r, i) => {
    const input = fields[i];
    const value = input.value === input.defaultValue
      ? receiverDescription(r)
      : input.value.trim();
    if (value && value !== r.description?.trim()) descriptions.set(r.name, value);
  });
  try {
    updateProfile({ receiverDescriptions: Object.fromEntries(descriptions) });
  } catch {
    $("receiverMessage").textContent = "Could not save. Check the descriptions and browser storage.";
    return;
  }
  refreshReceiverLabels();
  showReceiverFields();
  $("receiverMessage").textContent = demo ? "Saved for this demo." : "Saved in this browser.";
};
$("editReceivers").onclick = () => {
  $("settings").click();
  $("receiverFields").querySelector("input")?.focus();
};
$("settings").onclick = () => {
  showReceiverFields();
  showSystem();
  $("dialog").showModal();
};
function showSystem() {
  $("backupSummary").textContent = streamer ? "" : profileSummary(profile);
  $("system").innerHTML = !info
    ? "Waiting for server status."
    : `<b>Data source</b><p>${demo ? "Simulated receivers and senders run in this tab. Reload to reset your changes." : info.receivers.some((r) => r.wideband_sweeps) ? "Wideband receivers use nine FFT tunings per quick sweep. Conventional I/Q sweeps sample 418 frequencies and measure burst duration. Short bursts can be missed." : "Live rtl_tcp · 250 kS/s per receiver. Each sweep samples 418 frequencies sequentially. Short bursts can be missed."}</p>
 <b>Receiver connections</b>${info.receivers.map((r, i) => `<p>${name(i)} · ${esc(r.address)}<br>${esc(info.health[i].error || (info.health[i].connected ? "Receiving" : "Waiting"))}</p>`).join("")}
 <b>Measurements</b><p>50 kHz bins · busy at +${info.busy} dB · alert at +${info.threshold} dB above the median of each sweep. Relative power only. Live receivers use automatic gain.</p>${demo ? "" : `<b>Home Assistant</b><p>MQTT · ${esc(info.mqtt)}. Change receiver addresses and MQTT settings in the server TOML configuration.</p>`}
 <b>History</b><p>${demo ? "One day of simulated sweeps and 30 days of sender history." : info.days + " days retained on the server."} Times use your browser’s local timezone.</p>`;
}
function stop() {
  playing = false;
  $("play").textContent = "Play";
}
const pausedTips = new Map();
function freeze() {
  // Preserve partially eased tips through filtering and paging while paused.
  if (!paused && progress) {
    for (const row of $("liveRows").children) {
      if (row.drawnAt != null) pausedTips.set(row.dataset.label, row.tip);
    }
  }
  paused = true;
  syncStream();
  if (progress) paintSenders(progress);
  stop();
  serial++;
  $("timeline").hidden = false;
  render();
}
async function resume() {
  stop();
  pausedTips.clear();
  progress = null;
  paused = false;
  syncStream();
  serial++;
  $("timeline").hidden = true;
  frames = [];
  idx = -1;
  clearSignals();
  oldest = 0;
  latestEvents = 0;
  await tick();
}
$("pause").onclick = () => (paused ? resume() : freeze());
$("history").onclick = () => {
  if (!paused) freeze();
  $("date").focus();
};
async function seek(t) {
  if (!info.last) return;
  freeze();
  const token = serial;
  try {
    const rows = await api("frames", {
      before: Math.min(info.last, Math.max(t, info.first)),
    });
    if (token !== serial) return;
    if (!rows.length) throw Error("No history at that time");
    frames = rows;
    idx = rows.length - 1;
    render();
    if (page === "events") loadEvents(0);
  } catch (e) {
    problem(e);
  }
}
$("jump").onclick = () => {
  const d = Date.parse($("date").value);
  if (isFinite(d)) seek(d);
};
$("scrub").oninput = () => {
  stop();
  idx = +$("scrub").value;
  render();
};
async function step(dir) {
  if (loading || !cur()) return;
  if (idx + dir >= 0 && idx + dir < frames.length) {
    idx += dir;
    render();
    return;
  }
  if (dir < 0) return seek(cur().t - 1);
  if (cur().t >= info.last) {
    stop();
    return;
  }
  const token = serial;
  loading = true;
  try {
    const more = await api("frames", { after: cur().t });
    if (token !== serial) return;
    if (!more.length) {
      stop();
      return;
    }
    frames = frames.slice(-60).concat(more);
    idx = frames.length - more.length;
    render();
  } catch (e) {
    stop();
    problem(e);
  } finally {
    loading = false;
  }
}
$("next").onclick = () => {
  stop();
  step(1);
};
$("prev").onclick = () => {
  stop();
  step(-1);
};
$("play").onclick = () => {
  if (playing) return stop();
  if (cur()?.t >= info.last) idx = 0;
  playing = true;
  $("play").textContent = "Stop";
  render();
};
setInterval(() => {
  if (playing) step(1);
}, 750);
function render() {
  const f = cur(),
    online = info.health.filter((h) => h.connected).length;
  $("empty").hidden = !!f;
  $("emptyText").textContent = online
    ? "Receiving samples. The first sweep is in progress."
    : "No completed sweeps yet. Airtrace will reconnect automatically. Explore simulated activity while the receivers are offline.";
  $("demo").hidden = demo;
  $("pause").disabled = $("history").disabled = !f;
  $("pause").innerHTML = paused
    ? svg("live") + "Resume"
    : svg("pause") + "Pause";
  $("mode").textContent =
    "2.4 GHz  /  " +
    (page === "airtime"
      ? (demo ? "SIMULATED HISTORY" : "SENDER HISTORY")
      : page === "topology"
      ? (demo ? "SIMULATED NETWORKS" : "RADIO NETWORKS")
      : paused
      ? "PLAYBACK"
      : demo
        ? "SIMULATED SWEEPS"
        : online
          ? "LIVE SWEEPS"
          : "OFFLINE");
  $("source").textContent = demo
    ? standalone
      ? "Demo · Restart"
      : "Demo · Exit"
    : online
      ? "Live · " + online + " online"
      : "Offline · Try demo";
  $("source").className = demo ? "sim" : online ? "on" : "";
  $("count").textContent = demo
    ? "SIMULATED"
    : online + " / " + info.receivers.length + " online";
  $("footMode").textContent = demo
    ? "Simulated data · MQTT off"
    : "50 kHz bins · " + info.days + " days retention";
  $("info").textContent =
    "MQTT " +
    info.mqtt.toLowerCase() +
    "  ·  " +
    (info.last
      ? "Last sweep " + dateTime(info.last)
      : "Waiting for first sweep");
  if (
    !paused &&
    page !== "airtime" &&
    !demo &&
    info.last &&
    (!online || info.now - info.last > 180000)
  ) {
    $("notice").textContent =
      "Showing the last recorded sweep from " +
      dateTime(info.last) +
      ". Waiting for fresh data.";
    $("notice").hidden = false;
  }
  $("radios").innerHTML = info.receivers
    .map((r, i) => {
      const h = info.health[i],
        s = f?.rows[i],
        ok = h.connected;
      const status = demo
        ? "Demo"
        : ok
          ? "Online"
          : h.error
            ? "Offline"
            : "Waiting";
      return `<div class="rx"><div class="row"><b class="dot" style="color:${colors[i]}"></b><strong>${name(i)}</strong><span class="small ${ok && !demo ? "on" : ""}">${status}</span></div>
 <div class="sub">${demo ? "Simulated input " + letter(i) : esc(r.address)}</div>
 ${s ? `<div class="values"><div>Peak · dBFS<b>${Math.max(...s.bins)}</b></div><div>Floor · dBFS<b>${s.floor}</b></div><div>Busy<b>${s.busy}%</b></div><div>Sweep<b>${(s.elapsed / 1000).toFixed(1)} s</b></div></div>` : `<div class="sub">${f ? "No data in this sweep" : esc(h.error || "Connecting…")}</div>`}
 ${ok && !paused ? `<div class="line" title="Sweep progress"><b style="--c:${colors[i]};width:${(100 * h.progress) / spectrumBins}%"></b></div>` : ""}</div>`;
    })
    .join("");
  const legend = info.receivers
    .map(
      (r, i) =>
        `<button data-show="${i}" aria-pressed="${!hide.has(i)}"><b style="--c:${colors[i]}"></b>${name(i)}</button>`,
    )
    .join("");
  refreshButtons($("legend"), legend);
  $("stamp").textContent = f ? dateTime(f.t) : "No sweep";
  if (f && paused) {
    $("when").textContent = dateTime(f.t);
    $("scrub").max = frames.length - 1;
    $("scrub").value = idx;
    if (document.activeElement !== $("date")) $("date").value = iso(f.t);
    $("date").min = iso(info.first);
    $("date").max = iso(info.last);
  }
  const recent =
    frames
      .slice(0, idx + 1)
      .reverse()
      .flatMap((f) => f.events)
      .slice(0, 4)
      .map(eventHTML)
      .join("") || '<p class="hint">No events in these sweeps.</p>';
  refreshButtons($("recent"), recent);
  summary();
  if (page === "monitor") renderSpectrum();
  if (page === "channels") channels();
  if (page === "airtime") airtime.refresh();
  if (page === "devices") refreshDevices();
  if (page === "map") mapData();
}
$("legend").onclick = (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const i = +b.dataset.show;
  if (hide.has(i)) hide.delete(i);
  else if (hide.size + 1 < info.receivers.length) hide.add(i);
  render();
};
async function tick() {
  refreshIdentities();
  if (busy) return;
  busy = true;
  try {
    const first = !info;
    const previous = info?.receivers;
    info = await api("status");
    if (first || JSON.stringify(previous) !== JSON.stringify(info.receivers)) {
      const layer = $("layer");
      const selected = previous?.[layer.value]?.name;
      layer.length = 1;
      info.receivers.forEach((r, i) => {
        layer.add(new Option(receiverName(i), i));
        if (r.name === selected) layer.value = i;
      });
      $("editReceivers").hidden = streamer || profileError;
      initMap();
      if ($("dialog").open) {
        showReceiverFields();
        showSystem();
      }
      if (!first) refreshReceiverLabels();
    }
    $("notice").hidden = true;
    if (!paused && info.last && info.last !== cur()?.t) {
      const token = serial;
      const add = await api(
        "frames",
        cur() && info.last - cur().t < 120000 ? { after: cur().t } : {},
      );
      if (!paused && token === serial) {
        frames = (
          cur() && info.last - cur().t < 120000 ? [...frames, ...add] : add
        ).slice(-120);
        idx = frames.length - 1;
      }
    }
    if (!paused || first) render();
    else if (page === "devices") refreshDevices();
    else if (page === "channels" && !$("bluetoothHint").hidden) refreshBluetooth();
    else if (page === "airtime") airtime.refresh();
    if (
      page === "events" &&
      !oldest &&
      ((!paused && info.last !== latestEvents) ||
        (paused && cur() && cur().t !== latestEvents))
    )
      await loadEvents(0);
  } catch (e) {
    problem(e);
  } finally {
    busy = false;
  }
}
const palette = [
  "101634",
  "30318d",
  "1e7fce",
  "35ddbe",
  "ffe575",
  "f46940",
].map((h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)));
function rgb(v) {
  const t = Math.max(0, Math.min(4.999, (v + 95) / 12)),
    i = Math.floor(t);
  return palette[i].map((x, j) => x + (palette[i + 1][j] - x) * (t - i));
}
const table = Array.from({ length: 111 }, (_, i) => rgb(-i));
const cache = new WeakMap();
function imageRow(frame, layer) {
  let layers = cache.get(frame);
  if (!layers) {
    layers = {};
    cache.set(frame, layers);
  }
  if (layers[layer]) return layers[layer];
  const rows = (layer === -1 ? frame.rows : [frame.rows[layer]]).filter(
    Boolean,
  );
  const c = rowCanvas();
  paintRow(c, rows);
  return (layers[layer] = c);
}
function rowCanvas() {
  const c = document.createElement("canvas");
  c.width = spectrumBins;
  c.height = 1;
  return c;
}
function paintRow(c, rows) {
  const ctx = c.getContext("2d"),
    im = ctx.createImageData(spectrumBins, 1);
  for (let j = 0; j < spectrumBins; j++) {
    let v = -Infinity;
    for (const row of rows) {
      if (j < (row.edge ?? row.bins.length)) v = Math.max(v, row.bins[j]);
    }
    im.data.set(v === -Infinity ? [39, 43, 49] : table[-v], 4 * j);
    im.data[4 * j + 3] = 255;
  }
  ctx.putImageData(im, 0, 0);
}
// Keep the in-progress strip out of the recorded row cache and playback timeline.
const liveRow = rowCanvas();
const motionOK = matchMedia("(prefers-reduced-motion: no-preference)");
const cadence = () => Number($("liveInterval").value);
let stream = null,
  progress = null,
  streamNetworks,
  streamError = false,
  receivedAt = 0;
let reveals = [],
  animation = 0,
  nextPaint = 0,
  statusTimer;
function scheduleStatus() {
  clearInterval(statusTimer);
  const delay =
    page === "monitor" && !paused ? Math.max(2000, cadence()) : 2000;
  statusTimer = setInterval(tick, delay);
}
let senderPage = 0;
function firstVisibleSender() {
  $("liveRows").scrollTop = 0;
  const panel = $("airNow");
  if (panel.getBoundingClientRect().top < 0)
    panel.scrollIntoView({ block: "start" });
}
function focusSenders(on) {
  if ($("monitor").classList.contains("senderFocus") === on) return;
  $("monitor").classList.toggle("senderFocus", on);
  if (on) $("wifiWidthError").hidden = true;
  const toggle = $("liveFocus");
  toggle.setAttribute("aria-pressed", String(on));
  toggle.title = on ? "Show spectrum and waterfall" : "Expand live senders";
  toggle.setAttribute("aria-label", toggle.title);
  toggle.innerHTML = svg(on ? "collapse" : "expand");
  if (!on) draw();
  if (page === "monitor" && matchMedia("(max-width:999px)").matches)
    $("airNow").scrollIntoView({ block: "start" });
  else firstVisibleSender();
  // The grid columns can change while the observed list stays the same size.
  drawSenderPlots();
}
$("liveFocus").onclick = () =>
  focusSenders(!$("monitor").classList.contains("senderFocus"));
document.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    !$("labelSender").open &&
    !$("dialog").open &&
    $("monitor").classList.contains("senderFocus")
  )
    focusSenders(false);
});
for (const [id, step] of [
  ["liveBack", -1],
  ["liveNext", 1],
]) {
  $(id).onclick = () => {
    senderPage += step;
    paintNow();
    firstVisibleSender();
  };
}
function pageOfSenders(list) {
  const size = Number($("liveSize").value),
    total = list.length;
  senderPage = Math.max(0, Math.min(senderPage, Math.ceil(total / size) - 1));
  const first = senderPage * size,
    last = Math.min(total, first + size);
  $("senderCount").textContent = total;
  $("liveRange").textContent = total
    ? first + 1 + "–" + last + " of " + total
    : "";
  $("liveBack").disabled = !first;
  $("liveNext").disabled = last === total;
  return list.slice(first, last);
}
for (const id of ["liveInterval", "liveSort", "liveSize"]) {
  const select = $(id);
  select.value = profile.preferences[id];
  select.onchange = () => {
    try {
      updateProfile({
        preferences: { ...profile.preferences, [id]: select.value },
      });
    } catch {
      select.value = profile.preferences[id];
      problem(Error("Unable to save preference."));
      return;
    }
    if (id === "liveInterval") {
      stream?.close();
      stream = null;
      syncStream();
    } else {
      senderPage = 0;
      paintNow();
      firstVisibleSender();
    }
  };
}
function revealBins(radio, bins, from, now) {
  return {
    sweep: radio.start,
    bins,
    complete: radio.wideband && bins.length === spectrumBins,
    from,
    edge: from,
    start: now,
    duration: Math.min(360, cadence() * 0.85),
  };
}
function updateReveals(next) {
  cancelAnimationFrame(animation);
  nextPaint = 0;
  const now = performance.now();
  reveals = next.radios.map((radio, i) => {
    const length = next.bins[i].length;
    if (!motionOK.matches || (!radio.connected && !radio.scanning))
      return null;
    // Finish the received sweep even if the next one starts before we paint.
    // Progress keeps the latest snapshot, so there's no queue of stale sweeps.
    const active = reveals[i];
    if (active?.complete && active.sweep !== radio.start) return active;
    if (!length) return null;
    const previous = progress?.radios[i];
    const same = previous && radio.start === previous.start;
    // A quick sweep can fit between updates. On open or reconnect, draw an
    // active sweep from bin zero so its first large batch is visible too.
    // Show an already idle receiver immediately without replaying its sweep.
    if (radio.wideband) {
      if (!previous && !radio.scanning) return null;
    } else if (!same || !radio.scanning) return null;

    // Start at the last painted bin, even when a new batch arrives early.
    const received = same ? progress.bins[i].length : 0;
    if (length < received) return null;
    if (length === received) return active;
    const from = same ? (active?.edge ?? received) : 0;
    return revealBins(radio, next.bins[i], from, now);
  });
}
function animateTrace() {
  const now = performance.now();
  // Bound redraw cost on high refresh rate screens.
  if (now >= nextPaint) {
    reveals.forEach((r, i) => {
      if (!r) return;
      const length = r.bins.length;
      const fraction = Math.min(1, (now - r.start) / r.duration);
      r.edge = r.from + Math.floor((length - r.from) * fraction);
      if (r.edge < length) return;
      // Start the hold on the frame that actually paints the right edge.
      if (r.complete) {
        r.holdUntil ??= now + 160;
        if (now < r.holdUntil) return;
      }
      const radio = progress.radios[i], bins = progress.bins[i];
      reveals[i] = r.sweep !== radio.start && radio.wideband && bins.length
        ? revealBins(radio, bins, 0, now)
        : null;
    });
    draw(true);
    nextPaint = now + 32;
  }
  if (reveals.some(Boolean)) animation = requestAnimationFrame(animateTrace);
}
function stopReveal() {
  cancelAnimationFrame(animation);
  reveals = [];
}
motionOK.addEventListener("change", () => {
  if (page === "monitor" && progress) paintSenders(progress);
  if (!motionOK.matches) {
    stopReveal();
    draw(true);
  }
});
function syncStream() {
  scheduleStatus();
  refreshIdentities();
  const live = page === "monitor" && !paused;
  $("cadence").hidden = $("tuneNow").hidden = !live;
  if (page !== "monitor") focusSenders(false);
  $("sweepNow").hidden = paused;
  $("airNow").hidden = paused && !progress;
  $("senderSnapshot").hidden = !paused || !progress;
  if (paused && progress)
    $("senderSnapshot").textContent = "Paused at " + dateTime(progress.now);
  const mapping = page === "topology" && !topology.frozen;
  if (mapping) {
    stopReveal();
    if (!paused) progress = null;
  }
  if ((!live && !mapping) || document.hidden) {
    stream?.close();
    stream = null;
    // Keep the last sender data available for paging and filtering during playback.
    if (!paused) progress = null;
    stopReveal();
    return;
  }
  if (stream) return;
  receivedAt = Date.now();
  const source = demo
    ? simulation.stream(cadence(), receive, mapping ? 1 : 5)
    : new EventSource("/api/live?interval_ms=" + cadence() + (mapping ? "&topology=true" : "&activity_s=300"));
  stream = source;
  function receive(next) {
    if (source !== stream) return;
    streamNetworks = next.networks;
    if (page === "topology") {
      receivedAt = Date.now();
      streamError = false;
      remember(next.senders);
      topology.update(next);
      return;
    }
    // Also accept the shared sweep clock from a 0.7 server.
    next.radios ??= next.bins.map((_, i) => ({
      start: next.start,
      scanning: next.scanning,
      connected: true,
      enabled: next.receiver === info?.receivers[i]?.name,
      receiver: info?.receivers[i]?.name,
      tuning: next.receiver === info?.receivers[i]?.name ? next.tuning : null,
      error: next.receiver === info?.receivers[i]?.name ? next.error : null,
    }));
    updateReveals(next);
    remember(next.senders);
    syncSenderClock(next);
    senderElapsed = 0;
    progress = next;
    streamError = false;
    receivedAt = Date.now();
    paintNow();
    animateTrace();
  }
  if (demo) return;
  source.onmessage = (e) => receive(JSON.parse(e.data));
  source.onerror = () => {
    if (source !== stream) return;
    stopReveal();
    streamError = true;
    if (page === "topology") return topology.offline();
    progress = null;
    paintNow();
    draw(true);
  };
  paintNow();
}
document.addEventListener("visibilitychange", syncStream);
setInterval(() => {
  if (
    stream &&
    !streamError &&
    Date.now() - receivedAt > Math.max(4000, cadence() * 3)
  ) {
    stream.close();
    stream = null;
    if (page === "topology") topology.offline();
    else progress = null;
    stopReveal();
    streamError = true;
    syncStream();
    draw(true);
  }
}, 1500);
// The trace can still be drawing received bins while the radio is listening.
function traceActive(radio, i) {
  return radio.scanning || !!reveals[i];
}
function liveTrace() {
  const f = cur();
  if (paused || !progress) return f;
  return {
    live: true,
    rows: progress.bins.map((received, i) => {
      const prev = f?.rows[i];
      const radio = progress.radios[i];
      if (!radio.connected && !radio.scanning) return null;
      const bins = reveals[i]?.bins ?? received;
      const edge = reveals[i]?.edge ?? bins.length;
      return edge
        ? {
            bins: bins.slice(0, edge).concat(prev?.bins.slice(edge) || []),
            edge,
            scanning: traceActive(radio, i),
          }
        : prev
          ? { ...prev, edge: 0 }
          : null;
    }),
  };
}
const nameOrder = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
// Network names describe broadcasts. Group membership is assigned per radio address.
// A UniFi connection record is a snapshot, independent of the SDR counts.
const wifiFilters = [
  "wifi",
  "wifiData",
  "wifiLinked",
  "matterWifi",
  "ap",
  "client",
];
if (streamer)
  for (const el of document.querySelectorAll('option[value="wifiLinked"]'))
    el.remove();
function wifiCaption(r) {
  if (streamer || r.wifi !== "ap" || r.ssid == null) return "";
  return r.ssid || "Hidden network";
}
function apTitle(id) {
  return id && (lookup({ wifi: "ap", id }, null)?.name || id);
}
function networkName(link) {
  if (!link || streamer) return "";
  if (link.ssid) return link.ssid;
  if (!link.bssid) return "";
  for (const data of [progress, counts]) {
    const row = data?.senders?.find(
      (r) => r.wifi === "ap" && r.id === link.bssid && r.ssid != null,
    );
    if (row) return row.ssid || "Hidden network";
  }
  return "";
}
function linkCaption(link) {
  if (!link || streamer) return "";
  const at = new Date(link.at).toLocaleString("en-GB", {
    dateStyle: "short",
    timeStyle: "short",
  });
  const ap = link.ap || apTitle(link.bssid);
  return [
    link.disconnected ? "Disconnected" : ap ? "Last AP" : "No AP link",
    ap,
    networkName(link),
    link.previous ? "Previously " + apTitle(link.previous) : "",
    link.discovered
      ? "Discovered client"
      : link.unverified
        ? "Unverified link"
        : "",
    (link.radio ? "Sampled " : link.timed ? "UniFi " : "Imported ") + at,
  ]
    .filter(Boolean)
    .join(" · ");
}
function clientNetwork(link) {
  if (streamer) return "";
  const ssid = networkName(link);
  if (!link)
    return '<small class="clientLink muted">No AP link recorded</small>';
  const ap = link.ap || apTitle(link.bssid);
  const state = link.disconnected
    ? "Disconnected"
    : link.radio
      ? "Last heard"
      : ap
        ? "Last AP"
        : "No AP link";
  const age = new Date(link.at).toLocaleString("en-GB", {
    dateStyle: "short",
    timeStyle: "short",
  });
  return `<small class="clientLink"><strong>SSID ${esc(ssid || "unknown")}</strong> · ${state}${ap ? " · " + esc(ap) : ""}${link.previous ? " · Previously " + esc(apTitle(link.previous)) : ""} · ${link.radio ? "ESP32" : link.timed ? "UniFi" : "Imported"} ${age}</small>`;
}

// Persist the management key before starting collection so a reload or
// dropped response cannot orphan it. An inactive poll is not a failed start.
const roamKey = "airtrace.roaming.owner";
const ownerValue = () => demo ? null : localStorage.getItem(roamKey);
const ownerSession = () => ownerValue()?.split(":").at(-1) || null;
function startPending() {
  const value = ownerValue();
  return value?.startsWith("pending:") && Date.now() < Number(value.split(":")[1]);
}
let roamSession = ownerSession(), inactiveOwner = null;
function claimRoamingKey() {
  if (startPending()) throw Error("Tracking startup is still pending.");
  // Retry an unconfirmed start with its original key. A new session needs
  // its own key so a delayed stop cannot erase it or stop it on the server.
  const previous = ownerValue();
  if (previous && previous !== inactiveOwner)
    throw Error("Tracking changed. Refresh to check its status.");
  const key = previous?.startsWith("pending:")
    ? previous.split(":").at(-1)
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
        n.toString(16).padStart(2, "0"),
      ).join("");
  inactiveOwner = null;
  // Keep the guard longer than the seven-second request timeout. Once it
  // expires a failed attempt can be retried without discarding the key.
  localStorage.setItem(roamKey, "pending:" + (Date.now() + 10000) + ":" + key);
  return key;
}
let roamError = null,
  syncing = false,
  remoteRoaming = null;
// Discovery never promotes a station into the managed inventory or backups.
// Merge the owner-only response for display, leaving imported records intact.
let linkView;
function wifiLinks() {
  return streamer ? saved.UniFi?.links : resolvedWifiLinks();
}
// Topology also needs the owner-only links in streamer mode. It joins by
// address in memory, then draws only the two privacy-safe sender labels.
function resolvedWifiLinks() {
  const original = saved.UniFi?.links,
    report = remoteRoaming;
  if (!report?.active) return original;
  if (linkView?.report === report && linkView.profile === profile)
    return linkView.links;
  const links = { ...original };
  // The authenticated report already uses the active server inventory. A
  // stale browser copy must not suppress a link or promote it into a backup.
  // Managed links use inventory slots. Discovery can see any BSSID.
  const radio = (ap) => typeof ap === "string" ? ap : report.aps[ap];
  function merge(mac, at, ap, previous, discovered) {
    const bssid = radio(ap);
    const old = links[mac];
    if (!mac || !bssid || (old?.at || 0) > at) return;
    const prior = radio(previous);
    if (old?.at === at) {
      // A saved client may have returned from an automatically learned AP.
      // Keep its previous radio in this view only.
      if (discovered && old.radio && old.bssid === bssid && prior && prior !== bssid)
        links[mac] = { ...old, previous: prior };
      return;
    }
    const slot = discovered ? report.aps.indexOf(bssid) : ap;
    links[mac] = {
      at,
      bssid,
      radio: true,
      discovered,
      ssid: report.names[slot]?.[1] ?? (old?.bssid === bssid ? old.ssid : ""),
      ...(prior && prior !== bssid ? { previous: prior } : {}),
    };
  }
  for (const [index, [at, slot]] of Object.entries(report.last))
    merge(report.clients[index], at, slot, report.previous?.[index], false);
  if (report.discover)
    for (const [mac, guest] of Object.entries(report.guests || {}))
      merge(mac, guest.at, guest.ap, guest.previous, true);
  linkView = { profile, report, links };
  return links;
}
let trackingScope, trackedGuests = {};
function paintDiscovery() {
  linkView = null;
  const r = remoteRoaming;
  // Invalidate open private rankings on loss of ownership or tracking changes.
  const scope = r && !r.stale && JSON.stringify([r.discover, r.clients, r.aps]);
  const guests = r?.guests || {};
  // New discoveries can wait for the next report. Revoke removed or
  // replaced guests immediately, without interrupting unrelated lists.
  if (scope !== trackingScope) airtime.refreshClients();
  else {
    const removed = Object.keys(trackedGuests).filter(id =>
      !guests[id] || guests[id].since !== trackedGuests[id].since);
    if (removed.length) airtime.refreshClients(removed);
  }
  trackingScope = scope;
  trackedGuests = guests;
  const panel = $("discoveryPanel");
  panel.hidden = streamer || !r?.can_discover;
  const entries =
    r?.discover && !streamer
      ? Object.entries(wifiLinks() || {})
          .filter(([, link]) => link.discovered)
          .sort((a, b) => b[1].at - a[1].at)
      : [];
  $("discoverToggle").textContent = r?.discover
    ? "Turn off discovery"
    : "Discover new clients";
  $("discoveryStatus").textContent = r?.stale
    ? "Status unavailable"
    : r?.discover
      ? "On · " + entries.length + " discovered in 24 h"
      : "Off";
  $("discoveryList").hidden = !entries.length;
  const html = linkRows(entries);
  if ($("discoveredRows").innerHTML !== html)
    $("discoveredRows").innerHTML = html;
  refreshOpenAp();
  if (page === "devices" && counts) drawTalkers();
  if (page === "monitor" && progress) paintNow();
}
// Group membership is per BSSID, never per SSID or client. A client
// automatically follows its current link without copying any memberships.
const apGroups = () => profile.apGroups || [];
const membership = new Map();
const groupFilter = (g) => "wifiGroup-" + g.id;
const isApFilter = (value) => value === "wifiUngrouped" || value.startsWith("wifiGroup-");
const isWifiFilter = (value) => wifiFilters.includes(value) || isApFilter(value);
function inApGroup(ap, filter) {
  if (!ap) return false;
  const groups = membership.get(ap);
  return filter === "wifiUngrouped"
    ? !groups
    : !!groups?.some((g) => groupFilter(g) === filter);
}
function groupTitleForAp(g) {
  return streamer ? streamName(g.name, "AP group") : g.name;
}
function groupCaption(ap) {
  return membership.get(ap)?.map(groupTitleForAp).join(" · ") || "Ungrouped";
}
function syncApGroups() {
  membership.clear();
  for (const group of apGroups()) {
    for (const ap of group.aps) {
      if (!membership.has(ap)) membership.set(ap, []);
      membership.get(ap).push(group);
    }
  }
  for (const menu of document.querySelectorAll("[data-ap-filters]")) {
    const filter = menu.parentElement;
    const selected = filter.value;
    menu.replaceChildren(
      ...apGroups().map((g) => new Option(groupTitleForAp(g), groupFilter(g))),
      new Option("Ungrouped", "wifiUngrouped"),
    );
    if (isApFilter(selected)) {
      filter.value = selected;
      if (!filter.value) filter.value = "wifi";
    }
  }
}
syncApGroups();
$("manageApGroups").hidden = streamer || demo;
function enrolled() {
  const net = saved.UniFi;
  const aps = new Set(),
    clients = new Set();
  for (const d of net?.devices || [])
    (d.role === "client" ? clients : aps).add(d.mac);
  for (const [mac, link] of Object.entries(net?.links || {})) {
    if (link.unverified) continue;
    clients.add(mac);
    const imported = link.radio ? link.importedBssid : link.bssid;
    if (imported) aps.add(imported);
  }
  for (const [mac, group] of Object.entries(profile.wifiGroups || {})) {
    if (group === "home") aps.add(mac);
    else aps.delete(mac);
  }
  return { clients: [...clients].sort(), aps: [...aps].sort() };
}
function roamStatus() {
  const { clients, aps } = enrolled();
  const count = (n, unit) => n + " " + unit + (n === 1 ? "" : "s");
  const automatic = remoteRoaming?.can_discover ?? info?.can_discover;
  const problem =
    clients.length > 512 || aps.length > 64
      ? "Limit 512 clients and 64 APs."
      : !automatic && !clients.length
        ? "Import your UniFi clients first."
        : !automatic && !aps.length
          ? "Import your managed AP addresses from UniFi to start tracking."
          : "";
  const remote = remoteRoaming;
  const elsewhere = !roamSession && info?.roaming;
  const changed =
    remote &&
    (remote.clients.join() !== clients.join() ||
      remote.aps.join() !== aps.join());
  $("roamPanel").hidden = demo || streamer;
  $("roamToggle").disabled =
    syncing || elsewhere || startPending() || (roamSession ? !remote : !!problem);
  $("roamToggle").textContent = roamSession
    ? "Stop tracking"
    : "Start 24/7 tracking";
  $("discoverToggle").disabled = syncing || !!remote?.stale;
  $("roamApply").hidden = !changed;
  $("roamApply").disabled = syncing || !!problem;
  const parts = [];
  if (remote) {
    parts.push(
      "24/7 on server",
      count(remote.clients.length, "saved client"),
      count(remote.aps.length, "AP"),
      count(remote.windows, "window"),
    );
    if (remote.sampled)
      parts.push(
        "Last sample " + new Date(remote.sampled).toLocaleString("en-GB"),
      );
    else parts.push("Waiting for a sweep");
    if (automatic && !remote.discover && (!remote.clients.length || !remote.aps.length))
      parts.push("Select Discover new clients to learn links automatically.");
    if (changed)
      parts.push(
        "Unsaved changes · " + count(clients.length, "client") + " · " + count(aps.length, "AP"),
      );
    if (changed && remote.can_discover === false)
      parts.push("No discovery receivers configured. Applying changes clears discovery settings, discovered clients and their discovery upload totals.");
  } else {
    parts.push(
      roamSession
        ? "Checking server"
        : elsewhere
          ? "24/7 on server · Managed by another browser"
          : "Off",
      count(clients.length, "client"),
      count(aps.length, "AP"),
    );
  }
  $("roamStatus").textContent = [...parts, problem, roamError?.message]
    .filter(Boolean)
    .join(" · ");
}
function readObservations(report) {
  const net = saved.UniFi;
  if (!net) return;
  const links = { ...net.links };
  const selected = enrolled();
  const allowedClients = new Set(selected.clients),
    allowedAps = new Set(selected.aps);
  let changed = false;
  for (const [index, [at, slot]] of Object.entries(report.last)) {
    const client = report.clients[index],
      bssid = report.aps[slot];
    if (!allowedClients.has(client) || !allowedAps.has(bssid)) continue;
    const old = links[client];
    if (old && (old.at > at || (old.at === at && !old.radio))) continue;
    const same = old?.bssid === bssid;
    const ssid = report.names[slot]?.[1] ?? (same ? old.ssid : "");
    if (old?.at === at && old.ssid === ssid) continue;
    // A client can move multiple times between dashboard visits.
    const earlier = report.aps[report.previous?.[index]];
    const previous = allowedAps.has(earlier)
      ? earlier
      : same
        ? old.previous
        : old?.bssid;
    const importedBssid = old?.unverified
      ? undefined
      : old?.radio
        ? old.importedBssid
        : old?.bssid;
    links[client] = {
      at,
      bssid,
      ssid,
      ap: same ? old.ap : "",
      radio: true,
      timed: true,
      disconnected: false,
      ...(previous ? { previous } : {}),
      ...(importedBssid ? { importedBssid } : {}),
    };
    changed = true;
  }
  if (changed) {
    updateProfile({ networks: { ...saved, UniFi: { ...net, links } } });
  }
}
async function manageRoaming(action) {
  if (demo || syncing || (streamer && action !== "status")) return false;
  syncing = true;
  try {
    if (action === "start") {
      roamSession = navigator.locks
        ? await navigator.locks.request(roamKey, claimRoamingKey)
        : claimRoamingKey();
    }
    const session = roamSession;
    if (!session || session !== ownerSession()) return false;
    if (["stop", "set", "discovery"].includes(action) && !remoteRoaming?.active) return false;
    const initialOwner = ownerValue();
    const current = () => session === roamSession && session === ownerSession();
    const forget = () => {
      if (ownerSession() === session) localStorage.removeItem(roamKey);
      roamSession = null;
      remoteRoaming = null;
    };
    roamStatus();
    // Never resubmit cached addresses with a discovery change, or a cached
    // discovery preference with an inventory edit.
    if (action === "discovery" && (!remoteRoaming?.can_discover || remoteRoaming.stale))
      return false;
    const selection = action === "discovery"
      ? { discover: !remoteRoaming.discover }
      : action === "start" || action === "set"
        ? enrolled()
        : {};
    const response = await fetch("/api/wifi/roaming", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Airtrace-Roaming": "2",
      },
      body: JSON.stringify({
        action,
        session,
        ...selection,
      }),
      signal: AbortSignal.timeout(7000),
    });
    if (!current()) return false;
    if (!response.ok) {
      if (
        response.status === 409 ||
        response.status === 400 ||
        response.status === 404 ||
        response.status === 422
      ) {
        if (response.status === 409 && action === "start") {
          // Another tab may already have started with our key. A status
          // request will distinguish it from a different owner.
          throw Error("Checking tracking ownership.");
        }
        if ((response.status === 409 && action === "status") ||
            (action === "start" && initialOwner === ownerValue())) {
          // A status conflict confirms another owner, even if the last
          // public status poll still showed tracking as inactive.
          if (action === "status" && info) info.roaming = true;
          forget();
          paintDiscovery();
        }
        if (response.status === 404)
          throw Error("Tracking unavailable. Enable roaming on the server, restart Airtrace and refresh this page.");
        throw Error(
          response.status === 409
            ? "Tracking changed or is managed by another browser. Refresh to check its status."
            : "Check the server settings and selected addresses.",
        );
      }
      throw Error("Unable to confirm server state.");
    }
    const report = await response.json();
    if (!current()) return false;
    roamError = null;
    if (info) info.roaming = report.active;
    if (!report.active) {
      if (action === "stop") {
        forget();
      } else {
        // Status can race the first commit, or arrive after confirmation.
        // Never delete a shared key on the strength of an inactive poll.
        if (initialOwner !== ownerValue()) return false;
        inactiveOwner = initialOwner;
        remoteRoaming = null;
        roamSession = null;
      }
    } else {
      inactiveOwner = null;
      if (ownerValue()?.startsWith("pending:")) localStorage.setItem(roamKey, session);
      remoteRoaming = report;
      readObservations(report);
    }
    paintDiscovery();
    return true;
  } catch (e) {
    roamError = { action, message: e.message };
    if (remoteRoaming) {
      // Discovery-only links are transient. Hide them until a fresh report
      // confirms the server still has them and discovery is still enabled.
      remoteRoaming = { ...remoteRoaming, guests: {}, stale: true };
      paintDiscovery();
    }
    return false;
  } finally {
    syncing = false;
    // A rejected client request already cleared the tracking scope. When
    // the check ends without a report, paintDiscovery sees no new scope.
    if (action === "status" && !remoteRoaming) airtime.refreshClients();
    roamStatus();
  }
}
function resetRoamingOwner() {
  roamSession = ownerSession();
  remoteRoaming = null;
  roamError = null;
  paintDiscovery();
  roamStatus();
}
function syncRoaming() {
  if (demo) return;
  // Clearing storage in this document doesn't fire a storage event here.
  if (roamSession && roamSession !== ownerSession()) resetRoamingOwner();
  if (syncing || document.hidden) return;
  if (!roamSession && (info?.roaming || ownerValue()?.startsWith("pending:")))
    roamSession = ownerSession();
  if (roamSession) return manageRoaming("status");
}
function confirmTrackingStop(action = "Stop Wi-Fi tracking") {
  return !roamSession || !remoteRoaming?.active ||
    confirm(action + "? This deletes all private client upload history.");
}
async function stopRoaming(action) {
  if (syncing || startPending())
    throw Error("Wait for tracking ownership to be confirmed before clearing connections.");
  if (!confirmTrackingStop(action)) return false;
  if (roamSession && !(await manageRoaming("stop")))
    throw Error(roamError?.message || "Could not confirm stop. Retry before clearing connections.");
  return true;
}
$("roamToggle").onclick = () => {
  if (!roamSession) return manageRoaming("start");
  if (confirmTrackingStop()) return manageRoaming("stop");
};
$("roamApply").onclick = () => {
  // Another tab may have added tracked devices since our last status poll.
  const discovery = remoteRoaming?.can_discover === false
    ? " This also clears discovered clients and their discovery upload totals." : "";
  if (confirm("Replace the server inventory with this selection? Any clients or APs left out will lose their saved upload totals." + discovery))
    return manageRoaming("set");
};
$("discoverToggle").onclick = () => {
  if (!remoteRoaming?.discover || confirm("Turn off discovery? This deletes discovered clients and their discovery upload totals."))
    return manageRoaming("discovery");
};
setInterval(syncRoaming, 10000);
document.addEventListener("visibilitychange", syncRoaming);
window.addEventListener("storage", (e) => {
  if (demo || (e.key !== null && e.key !== roamKey)) return;
  // A storage clear has no key. Read the latest owner in case another
  // tab has started a new session while this event was queued.
  resetRoamingOwner();
  if (roamSession && ownerValue() === roamSession) syncRoaming();
});
window.addEventListener("load", () => {
  roamStatus();
  syncRoaming();
});
function clientTitle(mac) {
  return lookup({ wifi: "client", id: mac }, null)?.name || mac;
}
function clientCount(records) {
  const n = records?.last.length || 0;
  return n
    ? n + " linked client" + (n === 1 ? "" : "s")
    : records?.former.length
      ? "Past clients only"
      : "No client links recorded";
}
function apSummary(id) {
  if (streamer) return "";
  const records = UniFi.clientsFor(wifiLinks(), id);
  const names =
    records?.last.slice(0, 3).map(([mac]) => clientTitle(mac)) || [];
  if (records?.last.length > 3) names.push("+" + (records.last.length - 3));
  return (
    '<small class="clientLink apSummary"><strong>' +
    clientCount(records) +
    "</strong>" +
    (names.length ? " · " + esc(names.join(", ")) : "") +
    "</small>"
  );
}
function wifiSummary(r) {
  return r.wifi === "client"
    ? clientNetwork(r.link)
    : r.wifi === "ap"
      ? apSummary(r.id)
      : "";
}
function showApClients(id) {
  const panel = $("apClients");
  panel.hidden = !id || streamer;
  showApGroups(id);
  if (panel.hidden) {
    panel.replaceChildren();
    return;
  }
  const { last = [], former = [] } = UniFi.clientsFor(wifiLinks(), id) || {};
  function lines(records, past) {
    return records
      .map(([mac, link]) => {
        const name = clientTitle(mac);
        const date = new Date(link.at).toLocaleString("en-GB", {
          dateStyle: "short",
          timeStyle: "short",
        });
        const source = link.radio ? "ESP32" : link.timed ? "UniFi" : "Imported";
        const state = link.disconnected
          ? "Disconnected"
          : past
            ? "Moved to " + apTitle(link.bssid)
            : link.discovered
              ? "Discovered"
              : link.unverified
                ? "Unverified link"
                : "";
        return `<div class="apPeer"><span><strong>${esc(name)}</strong>${name === mac ? "" : "<small>" + esc(mac) + "</small>"}</span><span>${esc(state || source)}<small>${state ? source + " · " : ""}${date}</small></span></div>`;
      })
      .join("");
  }
  const hint = last.length
    ? "Latest record per client, newest first. Quiet devices may have moved."
    : "No matching client records. This AP may still have clients.";
  const html = `<h3>Last linked here <span>${last.length}</span></h3>
    <p>${hint}</p>
    ${lines(last, false)}
    ${former.length ? `<h3>Moved or disconnected <span>${former.length}</span></h3>${lines(former, true)}` : ""}`;
  if (panel.innerHTML !== html) panel.innerHTML = html;
}
function refreshOpenAp() {
  if ($("labelSender").open && selectedSender?.startsWith("ap-"))
    showApClients(selectedSender.slice(3));
}
function linkRows(items) {
  return items
    .map(([id, link]) => {
      const r = { id, wifi: "client" };
      const label = lookup(r, null);
      const title = streamer ? streamerTitle(r, label) : label?.name || id;
      return `<div class="linkedClient"><b>${esc(title)}</b><span>${esc(streamer ? (link.disconnected ? "Disconnected" : "UniFi record") : linkCaption(link))}</span></div>`;
    })
    .join("");
}
function showClientPairs(items) {
  const pairs = items
    .filter(([, link]) => link.bssid && !link.disconnected)
    .sort((a, b) => b[1].at - a[1].at);
  $("clientPairs").hidden = !pairs.length;
  $("pairCount").textContent = "· " + pairs.length;
  const html = pairs
    .map(([mac, link]) => {
      const ap = link.ap || apTitle(link.bssid);
      const name = clientTitle(mac);
      const when = new Date(link.at).toLocaleString("en-GB", {
        dateStyle: "short",
        timeStyle: "short",
      });
      const source = link.unverified
        ? "Unverified import"
        : link.radio
          ? "ESP32"
          : "Import";
      const description = [networkName(link), ap !== link.bssid && link.bssid]
        .filter(Boolean)
        .join(" · ");
      return `<div class="pairRow">
      <span><b>${esc(name)}</b>${name !== mac ? "<small>" + esc(mac) + "</small>" : ""}</span>
      <span aria-hidden="true">→</span>
      <span><b>${esc(ap)}</b><small>${esc(description)}</small></span>
      <small>${source} <time>${esc(when)}</time></small>
    </div>`;
    })
    .join("");
  const panel = $("pairRows");
  if (panel.rendered !== html) {
    panel.innerHTML = html;
    panel.rendered = html;
  }
}
function renderNetworks(rows, choice) {
  const panel = $("wifiNetworks");
  roamStatus();
  // This panel reports the whole network, including untagged clients.
  if (choice === "matterWifi") {
    panel.hidden = true;
    return;
  }
  const aps = rows.filter(
    (r) =>
      r.wifi === "ap" && (!choice.startsWith("wifi") || inGroup(r, choice)),
  );
  const links = streamer ? [] : Object.entries(wifiLinks() || {});
  panel.hidden =
    (!roamSession &&
      !info?.can_discover &&
      !aps.length &&
      !links.length &&
      !saved.UniFi?.devices?.length &&
      !apGroups().length && !isApFilter(choice)) ||
    (!isWifiFilter(choice) && choice !== "all");
  if (panel.hidden) return;
  const groups = new Map(),
    byRadio = new Map(),
    byName = new Map();
  const push = (map, k, v) => {
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(v);
  };
  const bySsid = new Map();
  const displayed = new Set(aps.map((r) => r.id));
  for (const r of aps)
    push(groups, r.ssid ? "ssid-" + r.ssid : "ap-" + r.id, r);
  const shown = [];
  for (const record of links) {
    const link = record[1];
    if (choice === "wifiLinked" && (!link.bssid || link.disconnected)) continue;
    if (
      isApFilter(choice) &&
      (link.disconnected || !inApGroup(link.bssid, choice))
    )
      continue;
    shown.push(record);
    if (link.bssid && displayed.has(link.bssid))
      push(byRadio, link.bssid, record);
    else {
      if (link.ssid && !link.bssid && groups.has("ssid-" + link.ssid))
        push(bySsid, link.ssid, record);
      else
        push(
          byName,
          link.bssid
            ? [link.ap || apTitle(link.bssid), link.bssid]
                .filter((v, i, a) => a.indexOf(v) === i)
                .join(" · ")
            : link.ssid || link.ap || "No AP link",
          record,
        );
    }
  }
  showClientPairs(shown);
  $("networkCount").textContent =
    aps.length +
    " AP addresses" +
    (streamer ? "" : " · " + shown.length + " client records");
  const sum = (list, field) => list.reduce((s, r) => s + r[field], 0);
  const sorted = [...groups].sort(
    ([, a], [, b]) => sum(b, "count") - sum(a, "count"),
  );
  const section = (key) => `<details><summary data-section="${opaqueToken("network|" + key)}">`;
  const networks = sorted
    .map(([key, group], index) => {
      const r = group[0];
      const caption = streamer
        ? "Network " + (index + 1)
        : wifiCaption(r) || "Name not observed";
      const details = group
        .map((ap) => {
          const records = (byRadio.get(ap.id) || []).sort(
            (a, b) => b[1].at - a[1].at,
          );
          const title = streamer
            ? streamerTitle(ap, ap.label)
            : ap.label?.name || ap.id;
          const control =
            streamer || demo
              ? ""
              : `<button type="button" data-radio="${esc(ap.id)}" aria-label="Edit groups for ${esc(title)}">Edit groups</button>`;
          return (
            `<div class="apLine"><span><b>${esc(title)}</b>${!streamer && ap.label ? " · " + esc(ap.id) : ""}
        <small>Ch ${ap.channel} · ${ap.count} frames · ${esc(senderStatus(ap))}</small></span>${control}</div>` +
            (records.length
              ? `${section("clients-" + ap.id)}${records.length} client records</summary>${linkRows(records)}</details>`
              : streamer
                ? ""
                : '<small class="noClients">No client links recorded</small>')
          );
        })
        .join("");
      const networkOnly = bySsid.get(r.ssid) || [];
      const clients =
        networkOnly.length +
        group.reduce((n, ap) => n + (byRadio.get(ap.id)?.length || 0), 0);
      const extra = networkOnly.length
        ? `${section("only-" + r.ssid)}SSID match only · ${networkOnly.length} records</summary>${linkRows(networkOnly)}</details>`
        : "";
      return `${section(key)}<b>${esc(caption)}</b> · ${group.length} AP${group.length === 1 ? "" : "s"} · ${streamer ? "" : clients + " client records · "}${sum(group, "data")} data · ${sum(group, "beacons")} beacons</summary>${details}${extra}</details>`;
    })
    .join("");
  const standalone = [...byName]
    .map(
      ([name, items], i) =>
        `${section("saved-" + name)}${streamer ? "AP " + (i + 1) : esc(name)} · ${items.length} client records</summary>${linkRows(items)}</details>`,
    )
    .join("");
  const html =
    networks +
    (standalone ? "<h3>Other saved connections</h3>" + standalone : "");
  refreshButtons($("networkRows"), html);
}
// Keep the editor outside the frequently refreshed sender rows.
let editingAp = null, renamingGroup = null;
function showApGroups(ap) {
  const box = $("apGroup");
  box.hidden = !ap || streamer || demo;
  if (box.hidden) return;
  const chips = $("apGroupChips");
  const html = apGroups().map((g) =>
    `<button type="button" data-group-id="${g.id}" aria-pressed="${g.aps.includes(ap)}">${esc(g.name)}</button>`
  ).join("");
  if (chips.rendered !== html || chips.dataset.radio !== ap) {
    chips.dataset.radio = ap;
    chips.innerHTML = html;
    chips.rendered = html;
    $("apGroupHint").textContent = apGroups().length
      ? "Select any number of groups. Changes save immediately."
      : "Ungrouped · Create a group to organise this radio and its linked clients.";
    $("editApGroups").textContent = apGroups().length ? "Edit groups" : "Create group";
  }
}
function resetGroupForm(group) {
  renamingGroup = group?.id || null;
  $("groupName").value = group?.name || "";
  $("groupSave").textContent = group ? "Rename" : editingAp ? "Add & assign" : "Create";
  $("groupCancel").hidden = !group;
  $("groupError").textContent = "";
}
function drawGroupEditor() {
  if (!$("groupEditor").open) return;
  if (renamingGroup && !apGroups().some((g) => g.id === renamingGroup))
    resetGroupForm();
  $("groupList").innerHTML = apGroups().map((g) => {
    const name = esc(g.name);
    const title = `<span>${name}<small>${g.aps.length} AP${g.aps.length === 1 ? "" : "s"}</small></span>`;
    return `<div class="groupRow" data-id="${g.id}">
      ${editingAp ? `<label><input type="checkbox" ${g.aps.includes(editingAp) ? "checked" : ""}>${title}</label>` : title}
      <button data-action="rename" aria-label="Rename ${name}">Rename</button>
      <button data-action="delete" aria-label="Delete ${name}">Delete</button>
    </div>`;
  }).join("");
}
function openGroupEditor(ap) {
  if (demo || streamer) return;
  editingAp = ap;
  resetGroupForm();
  $("groupContext").textContent = ap
    ? "Select groups for " + apTitle(ap) + ". Leave all unchecked for Ungrouped."
    : "Create groups here, then select APs in Live senders or Wi-Fi networks to assign them.";
  $("groupEditor").showModal();
  drawGroupEditor();
  if (!apGroups().length || !ap) $("groupName").focus();
}
function saveGroups(groups) {
  try {
    updateProfile({ apGroups: groups });
  } catch {
    drawGroupEditor();
    const target = $("groupEditor").open ? "groupError" : "apGroupHint";
    $(target).textContent = "Could not save AP groups. Check browser storage.";
    return false;
  }
  syncApGroups();
  refreshOpenAp();
  drawGroupEditor();
  senderPage = 0;
  if (page === "monitor") paintNow();
  if (page === "devices") drawTalkers();
  return true;
}
function toggleGroup(id, ap) {
  if (!ap || demo || streamer) return;
  const group = apGroups().find((g) => g.id === id);
  if (!group) return;
  const aps = group.aps.includes(ap)
    ? group.aps.filter((mac) => mac !== ap)
    : [...group.aps, ap];
  if (saveGroups(apGroups().map((g) => g === group ? { ...g, aps } : g))) {
    const selector = $("groupEditor").open
      ? `#groupList [data-id="${id}"] input`
      : `#apGroupChips [data-group-id="${id}"]`;
    document.querySelector(selector)?.focus({ preventScroll: true });
  }
}
$("networkRows").onclick = (e) => {
  const radio = e.target.closest("[data-radio]")?.dataset.radio;
  if (radio) openGroupEditor(radio);
};
$("manageApGroups").onclick = () => openGroupEditor(null);
$("editApGroups").onclick = () => openGroupEditor($("apGroupChips").dataset.radio);
$("apGroupChips").onclick = (e) => toggleGroup(e.target.dataset.groupId, e.currentTarget.dataset.radio);
$("groupDone").onclick = () => $("groupEditor").close();
$("groupCancel").onclick = () => resetGroupForm();
$("groupForm").onsubmit = (e) => {
  e.preventDefault();
  const name = $("groupName").value.trim().normalize();
  const same = (g) => g.id !== renamingGroup && g.name.toLowerCase() === name.toLowerCase();
  if (!name || name.toLowerCase() === "ungrouped" || apGroups().some(same)) {
    $("groupError").textContent = "Choose a unique group name. Ungrouped is reserved.";
    return;
  }
  const groups = [...apGroups()];
  if (renamingGroup) {
    const index = groups.findIndex((g) => g.id === renamingGroup);
    if (index < 0) return resetGroupForm();
    groups[index] = { ...groups[index], name };
  } else {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(8)),
      (n) => n.toString(16).padStart(2, "0")).join("");
    groups.push({ id, name, aps: editingAp ? [editingAp] : [] });
  }
  if (saveGroups(groups)) {
    resetGroupForm();
    $("groupName").focus();
  }
};
$("groupList").onchange = (e) => toggleGroup(e.target.closest("[data-id]").dataset.id, editingAp);
$("groupList").onclick = (e) => {
  const action = e.target.dataset.action;
  if (!action) return;
  const id = e.target.closest("[data-id]").dataset.id;
  const group = apGroups().find((g) => g.id === id);
  if (action === "rename") {
    resetGroupForm(group);
    $("groupName").select();
  } else if (confirm(`Delete “${group.name}” for all APs? Other groups and tracking will stay unchanged.`)) {
    saveGroups(apGroups().filter((g) => g.id !== id));
  }
};
function chooseConnections(unverified) {
  $("linkFile").dataset.unverified = String(unverified);
  $("linkFile").click();
}
$("linkImport").onclick = () => chooseConnections(false);
$("linkUnverified").onclick = () => chooseConnections(true);
$("linkFile").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file || demo || streamer) return;
  try {
    if (file.size > 8 * 1024 * 1024) throw Error("Choose a file under 8 MB.");
    const unverified = e.target.dataset.unverified === "true";
    const incoming = UniFi.connections(await file.text());
    const net = saved.UniFi || { devices: [] };
    const links = { ...net.links };
    let added = 0;
    for (const [mac, link] of Object.entries(incoming)) {
      if (unverified && links[mac] && !links[mac].unverified) continue;
      if (links[mac]?.at > link.at) continue;
      links[mac] = unverified ? { ...link, unverified: true } : link;
      added++;
    }
    commitNetworks({ ...saved, UniFi: { ...net, links } });
    $("linkMessage").textContent =
      added +
      " updated · " +
      Object.keys(links).length +
      " client records saved." +
      (unverified ? " Unverified import. Existing managed records kept." : "");
  } catch (error) {
    $("linkMessage").textContent =
      error instanceof SyntaxError ? "Invalid connection JSON." : error.message;
  }
};
$("linkClear").onclick = async () => {
  if (demo || streamer || !saved.UniFi) return;
  try {
    if (!(await stopRoaming("Clear saved connections and stop Wi-Fi tracking"))) return;
    commitNetworks({ ...saved, UniFi: { devices: saved.UniFi.devices } });
    $("linkMessage").textContent =
      "Connection history cleared. Device names kept.";
  } catch (error) {
    $("linkMessage").textContent = error.message;
  }
};

// Matter is a device tag, never an additional radio observation.
const matterLabels = { matterThread: "Matter over Thread", matterWifi: "Matter over Wi-Fi" };
function addMatterFilters(menu) {
  const before = menu.querySelector('option[value="ble"]');
  for (const [value, label] of Object.entries(matterLabels)) menu.add(new Option(label, value), before);
}
addMatterFilters($("liveGroup"));
addMatterFilters($("senderGroup"));
function matterFilter(r, thread) {
  if (!profile.matter?.[senderKey(r)]) return "";
  return thread ? "matterThread" : r.wifi === "client" ? "matterWifi" : "";
}
function tagOnSavedThread(key) {
  const net = saved.Thread;
  return !!net && key.startsWith(net.channel + "-" + net.pan + "/");
}
function subsetNotice(filter, pans, history) {
  if (filter === "thread" || filter === "matterThread") {
    const notice = threadNotice(pans, history);
    if (notice) return notice;
  }
  if (!matterLabels[filter]) return "";
  const tags = Object.keys(profile.matter || {}).filter(
    (key) => key.startsWith("client-") === (filter === "matterWifi"),
  );
  if (filter === "matterThread" && tags.length && !tags.some(tagOnSavedThread))
    return "Your Thread tags belong to a different network. No devices are tagged on the saved network.";
  if (tags.length)
    return "No matching activity from tagged devices in this period.";
  return "No matching tagged devices." + (streamer ? "" :
    " Select a " + (filter === "matterWifi" ? "Wi-Fi client" : "Thread sender") +
    " in Monitor or Devices to tag it.");
}
function inGroup(r, filter) {
  if (matterLabels[filter]) return r.matter === filter;
  if (isApFilter(filter)) return inApGroup(r.linkedAp, filter);
  switch (filter) {
    case "all":
      return true;
    case "matched":
      return isMatched(r.label);
    case "named":
    case "known":
      return !!r.label;
    case "wifi":
      return !!r.wifi;
    case "wifiLinked":
      return (
        !streamer &&
        !!(r.wifi === "ap"
          ? r.clients?.last.length
          : r.wifi === "client" && r.link?.bssid && !r.link.disconnected)
      );
    case "wifiData":
      return !!r.wifi && r.data > 0;
    case "ap":
    case "client":
      return r.wifi === filter;
    case "classic":
      return r.band === "classic";
    case "ble":
      return !r.wifi && !r.channel && r.band !== "classic";
    case "thread":
      return r.thread;
    case "zigbee":
      return !r.wifi && !!r.channel;
    default:
      return !r.wifi && String(r.channel) === filter;
  }
}
function rankLive(senders, audio) {
  const pans = observedPans();
  const filter = $("liveGroup").value;
  const sort = $("liveSort").value;
  const rows = senders
    .map((sender) => {
      const r = describeSender(sender, pans);
      const label = r.label;
      return {
        ...r,
        title: streamer
          ? streamerTitle(r, label)
          : label?.name || wifiCaption(r) || displayId(r),
      };
    })
    .filter((r) => inGroup(r, filter));
  if (["all", "named", "audio"].includes(filter)) {
    for (const r of audioRows(audio)) {
      const tx = r.audio === "tx";
      rows.push({
        ...r,
        id: r.audio,
        title: r.name,
        group: "ESB telemetry",
        channel: Infinity,
        prior: audio.prior?.map(([sec, n, ack]) => [sec, tx ? n : ack]),
        history: audio.history
          .map(([sec, n, ack]) => [sec, tx ? n : ack])
          .filter(([, n]) => n > 0),
      });
    }
  }
  const list = filterStatus("liveStatus", rows).sort((a, b) => {
    const diff =
      sort === "recent"
        ? b.last - a.last
        : sort === "name"
          ? nameOrder.compare(a.title, b.title)
          : sort === "channel"
            ? a.channel - b.channel
            : sort === "fewest"
              ? a.count - b.count
              : b.count - a.count;
    return (
      diff ||
      b.count - a.count ||
      (a.count === 0 && b.last - a.last) ||
      senderKey(a).localeCompare(senderKey(b))
    );
  });
  let notice = "";
  if (!list.length && (filter === "thread" || matterLabels[filter]))
    notice = rows.length
      ? "No senders match this status. Select the status again to clear it."
      : subsetNotice(filter, pans);
  return { list, notice };
}
// Seed the trailing minute with older samples, then drop them before
// plotting the five minutes of capture dots. The server supplies the total.
function senderTrace({ history = [], prior = [], audio }, seconds = 300) {
  // A partial clock second at the left edge can contain both in-window
  // captures and older seed data. Only the former should produce a dot.
  const counts = Array(seconds + 1).fill(0);
  for (const [age, n] of history) counts[age] += n;
  // Earlier collectors only provide elapsed whole seconds. Draw those
  // snapshots as per-second counts without inventing a rolling history.
  const rolling = seconds === 300 ? Array(seconds + 1) : null;
  if (rolling) {
    const samples = counts.concat(Array(60).fill(0));
    for (const [age, n] of prior) samples[age] += n;
    let total = 0;
    for (let age = samples.length - 1; age >= 0; age--) {
      total += samples[age] - (samples[age + 60] || 0);
      if (age <= seconds) rolling[age] = total;
    }
  }
  const series = rolling ?? counts;
  // Compress flat runs, keeping the neighbours that bound each curve.
  const scale = audio ? 12000 : 35;
  const points = [], dots = [];
  for (let age = seconds; age >= 0; age--) {
    if (counts[age]) dots.push([age, counts[age] === 1 ? 1.5 : counts[age] < 6 ? 2 : 2.5]);
    const n = series[age];
    if (n === series[age - 1] && n === series[age + 1] &&
        n === series[age - 2] && n === series[age + 2]) continue;
    points.push([age, 20 - 18 * Math.sqrt(n / (n + scale))]);
  }
  return { seconds, counts, rolling, points, dots };
}
let senderClock, senderFrame, senderElapsed = 0;
function syncSenderClock(next) {
  // Only deliveries set the target. A cadence change can repaint old data.
  const at = document.timeline.currentTime;
  const stamp = next.monotonic_ms;
  if (stamp == null) return;
  const offset = stamp - at;
  if (progress?.monotonic_ms == null || senderClock.start === at || stamp < progress.monotonic_ms) {
    // Reconnect, server restart or a switch from a legacy snapshot.
    senderClock = { start: at, at, offset };
  }
  senderClock.target = offset;
  senderClock.second = stamp - stamp % 1000;
  // A snapshot proves its second has already begun. After a suspend or
  // buffered startup, catch up immediately instead of pinning new dots.
  if (at + senderClock.offset < senderClock.second) senderClock.offset = offset;
}
function senderScroll(now) {
  const clock = senderClock;
  const dt = now - clock.at;
  // Late snapshots only age the data. Allow a little clock drift (1 ms/s)
  // and catch up smoothly when a faster delivery improves our time estimate.
  clock.offset += Math.max(-dt / 1000, Math.min(dt / 10, clock.target - clock.offset));
  clock.at = now;
  return (now + clock.offset - clock.second) / 1000;
}
function senderPlot(button, now, viewport) {
  const canvas = button.trace;
  const { seconds, points, dots } = button.traceData;
  const box = canvas.getBoundingClientRect();
  if (!box.width || (viewport && (box.bottom < viewport.top || box.top > viewport.bottom))) {
    button.drawnAt = null;
    return;
  }
  const dpr = Math.max(2, devicePixelRatio);
  const w = box.width;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(34 * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(34 * dpr);
  }
  const g = canvas.getContext("2d");
  g.setTransform(canvas.width / w, 0, 0, canvas.height / 34, 0, 0);
  g.clearRect(0, 0, w, 34);
  const elapsed = senderElapsed;
  const x = age => w - 3 - Math.max(0, age + elapsed) * (w - 6) / seconds;
  // Ease just the drawing tip. Historical samples stay fixed to their time.
  const target = points.at(-1)[1];
  let tip = target;
  if (paused) tip = pausedTips.get(button.dataset.label) ?? target;
  else if (now !== null && button.drawnAt != null)
    tip += (button.tip - target) * Math.exp(-(now - button.drawnAt) / 220);
  button.tip = tip;
  button.drawnAt = now;
  if (!button.traceFill) {
    button.traceColor = getComputedStyle(canvas).color;
    button.traceFill = g.createLinearGradient(0, 2, 0, 22);
    button.traceFill.addColorStop(0, button.traceColor);
    button.traceFill.addColorStop(1, "transparent");
  }
  const tone = button.traceColor;
  g.strokeStyle = tone;
  g.lineWidth = 1.5;
  g.beginPath();
  let px = x(seconds), py = points[0][1];
  g.moveTo(0, py);
  for (const [age, height] of points) {
    const nx = x(age), ny = age ? height : tip;
    g.quadraticCurveTo(px, py, (px + nx) / 2, (py + ny) / 2);
    px = nx;
    py = ny;
  }
  g.lineTo(px, py);
  g.lineTo(w - 3, tip);
  g.stroke();
  g.lineTo(w - 3, 22);
  g.lineTo(0, 22);
  g.fillStyle = button.traceFill;
  g.globalAlpha = 0.26;
  g.fill();
  g.globalAlpha = 1;
  g.fillStyle = tone;
  g.beginPath();
  g.arc(w - 3, tip, 2.5, 0, Math.PI * 2);
  g.fill();
  for (const [age, radius] of dots) {
    if (seconds === 300)
      g.globalAlpha = 1 - 0.45 * Math.min(1, Math.max(0, (age + elapsed - 58) / 4));
    g.beginPath();
    g.arc(x(age), 29, radius, 0, Math.PI * 2);
    g.fill();
  }
  g.globalAlpha = 1;
}
function drawSenderPlots() {
  cancelAnimationFrame(senderFrame);
  const rows = $("liveRows");
  if (!progress || page !== "monitor" || document.hidden || !rows.firstElementChild?.trace) return;
  const moving = !paused && motionOK.matches && progress.monotonic_ms != null;
  const now = moving ? document.timeline.currentTime : null;
  let viewport;
  if (moving) {
    // Freeze the last presented position on pause, even at slow refresh rates.
    senderElapsed = senderScroll(now);
    const box = rows.getBoundingClientRect();
    viewport = { top: Math.max(box.top, 0), bottom: Math.min(box.bottom, innerHeight) };
  }
  for (const button of rows.children) senderPlot(button, now, viewport);
  if (moving) senderFrame = requestAnimationFrame(drawSenderPlots);
}
let senderPointerX, senderReadingTimer;
$("liveRows").addEventListener("pointermove", e => {
  senderPointerX = e.clientX;
  const slot = e.target.closest(".senderTrace");
  if (slot) senderReading(slot);
});
$("liveRows").addEventListener("pointerleave", () => {
  senderPointerX = undefined;
  clearTimeout(senderReadingTimer);
});
function senderReading(slot) {
  const button = slot.closest(".heard");
  const { seconds, counts, rolling } = button.traceData;
  // Read the fixed time axis, allowing for the 3px plot margins.
  const box = slot.getBoundingClientRect();
  const position = Math.max(0, seconds * (box.right - 3 - senderPointerX) / (box.width - 6));
  const oldest = rolling ? seconds : seconds - 1;
  const age = Math.min(oldest, Math.round(position));
  // The trace can move several seconds between snapshots. Keep a
  // stationary pointer over the bucket that's actually passing under it.
  // A dot can remain visible in the left margin as it scrolls past 300 s.
  const sample = position - senderElapsed;
  const bucket = Math.max(0, Math.min(oldest, Math.round(sample)));
  clearTimeout(senderReadingTimer);
  if (button.drawnAt != null && bucket > 0) {
    senderReadingTimer = setTimeout(() => {
      if (slot.matches(":hover")) senderReading(slot);
    }, 10 + (sample - bucket + 0.5) * 1000);
  }
  const unit = button.dataset.audio === "tx" ? "packet" : button.dataset.audio ? "ACK" : "frame";
  const when = bucket === 0 ? "Latest reading" : `${age} s ago`;
  slot.title = `${when} · ${counts[bucket]} ${unit}${counts[bucket] === 1 ? "" : "s"} captured` +
    (rolling ? ` · ${rolling[bucket]} in the trailing 60 s` : "");
}
function paintSenders(d) {
  drawLiveClassic(d.now);
  const legacy = d.monotonic_ms == null;
  const windowSeconds = legacy ? 60 : 300;
  const span = $("liveSpan");
  const heading = legacy ? "Last 60 s" : "Last 5 min";
  if (span.textContent !== heading) {
    span.textContent = heading;
    span.title = legacy ? "Captures per second" : "Rolling 60-second count above capture dots";
  }
  const { list, notice } = rankLive(d.senders, d.audio),
    rows = $("liveRows");
  rows.classList.toggle("legacy", legacy);
  const total = list.reduce((sum, r) => sum + (r.audio ? 0 : r.count), 0);
  const max = list.reduce((n, r) => Math.max(n, r.count), 1);
  const totals = [];
  if (list.some((r) => !r.audio))
    totals.push(total + " frame" + (total === 1 ? "" : "s"));
  for (const r of list.filter((r) => r.audio))
    totals.push(
      r.count.toLocaleString("en-GB") +
        " " +
        (r.audio === "tx" ? "TX packets" : "ACKs"),
    );
  $("liveTotal").textContent =
    `${list.length} sender${list.length === 1 ? "" : "s"} in 5 min` +
    (totals.length ? " · " + totals.join(" · ") + ` in ${windowSeconds} s` : "");
  const visible = pageOfSenders(list);
  if (!list.length) {
    rows.innerHTML = notice
      ? `<div class="hint">${notice}</div>`
      : $("liveGroup").value === "audio" && !d.audio
        ? '<div class="hint">No audio counters in the last 5 minutes. Waiting for the transmitter console.</div>'
        : $("liveGroup").value === "classic"
          ? '<div class="hint">No Bluetooth Classic sender addresses heard in the last 5 minutes. Devices appear when a synchronization packet reveals their address. Open Channels to see all detections.</div>'
          : '<div class="hint">No matching activity in the last 5 minutes.</div>';
    return;
  }
  // Keep the button associated with its sender across updates and reordering.
  const buttons = new Map([...rows.children].map((b) => [b.dataset.label, b]));
  const focused = rows.contains(document.activeElement)
    ? document.activeElement
    : null;
  visible.forEach((r, i) => {
    const key = r.audio ? "audio-" + r.audio : rowKey(r),
      age = r.last ? Math.max(0, d.now - r.last) : Infinity;
    const button =
      buttons.get(key) ||
      document.createElement(streamer && !r.audio ? "div" : "button");
    buttons.delete(key);
    button.dataset.label = key;
    button.className =
      "heard " +
      (r.audio
        ? "audioSender"
        : r.wifi
          ? "wifi"
          : r.channel
            ? "zigbee"
            : r.band === "classic" ? "classic" : "ble") +
      (age < 1000 ? " fresh" : "");
    const time = !r.last
      ? "None"
      : age < 1000
        ? "now"
        : Math.floor(age / 1000) + " s ago";
    const unit = r.audio ? r.unit : "frames";
    if (r.audio) {
      button.dataset.audio = r.audio;
      button.title = "Open wireless audio link details";
    } else if (streamer) button.setAttribute("role", "group");

    button.setAttribute(
      "aria-label",
      `${r.title}, ${senderStatus(r)}, ${r.group},${!streamer && r.wifi === "ap" ? " " + clientCount(r.clients) + "," : ""} ${r.count} ${unit} in ${windowSeconds} seconds, last heard ${time}`,
    );
    const title =
      streamer && !r.audio
        ? maskedTitle(r.title, "live", key, radioAddress(r))
        : `<b>${esc(r.title)}</b>`;
    const details = r.audio
      ? `<em data-status="known">ESB ${r.audio.toUpperCase()}${r.fresh ? "" : " · stale"}</em> · ${unit} · ${seconds(r.ms)} tracked`
      : senderDetails(r) + " · " + r.mhz + " MHz";
    const glyph = r.audio
      ? "audio"
      : r.wifi === "ap"
        ? "wifi"
        : r.wifi
          ? "client"
          : r.channel
            ? "mesh"
            : "bluetooth";
    const protocol = r.audio ? "ESB " + r.audio.toUpperCase() : r.group;
    const link = !streamer && r.link;
    const lastAP =
      link && !link.disconnected && link.bssid
        ? "→ " + (link.ap || apTitle(link.bssid))
        : "";
    const connection = link
      ? [!link.disconnected && !lastAP && link.ap, networkName(link)]
          .filter(Boolean)
          .join(" · ")
      : wifiCaption(r);
    const subtitle = [
      lastAP && r.matter && "Matter",
      lastAP || protocol,
      !streamer && r.wifi === "ap" ? clientCount(r.clients) : "",
      connection,
      lastAP && "Ch " + r.channel,
      r.audio ? unit + (r.fresh ? "" : " · stale") : senderStatus(r),
    ]
      .filter(Boolean)
      .join(" · ");
    if (!streamer && !r.audio)
      button.title = [
        r.title,
        displayId(r),
        subtitle,
        linkCaption(r.link),
        r.wifi === "ap" ? "Select to see clients" : "Select to label",
      ]
        .filter(Boolean)
        .join("\n");
    if (!button.trace) {
      button.innerHTML = `<span class="who"></span>
        <span class="senderTrace" aria-hidden="true"><canvas></canvas></span>
        <span class="frameCount"></span><span class="seen"></span>`;
      button.trace = button.querySelector(".senderTrace canvas");
    }
    const who = `<i class="protocol" aria-hidden="true">${svg(glyph)}</i><span class="identity">${title}<small class="summaryLine">${esc(subtitle)}</small><span class="fullDetail">${wifiSummary(r)}<small>${details}</small></span></span>`;
    if (button.identityMarkup !== who) {
      refreshMarkup(button.firstElementChild, who);
      button.identityMarkup = who;
    }
    const count = `${r.count}${r.count ? `<i style="width:${(r.count * 100) / max}%"></i>` : ""}`;
    if (button.countMarkup !== count) {
      button.querySelector(".frameCount").innerHTML = count;
      button.countMarkup = count;
    }
    button.lastElementChild.textContent = time;
    button.traceData = senderTrace(r, windowSeconds);
    if (rows.children[i] !== button)
      rows.insertBefore(button, rows.children[i] || null);
  });
  for (const b of buttons.values()) b.remove();
  drawSenderPlots();
  if (senderPointerX !== undefined) {
    const slot = rows.querySelector(".senderTrace:hover");
    if (slot) senderReading(slot);
  }
  if (focused?.isConnected && focused !== document.activeElement)
    focused.focus({ preventScroll: true });
}
function channelLabel(mhz, receiver, bluetoothOnly, detail = false) {
  if (bluetoothOnly)
    return (detail ? "Bluetooth Classic" : channelNames.classic) + " " +
      (mhz - 2402) + (bleAt.has(mhz) ? " / BLE " + bleAt.get(mhz) : "");
  if (mhz >= 2412 && mhz <= 2472 && (mhz - 2407) % 5 === 0)
    return "Wi-Fi " + (mhz - 2407) / 5;
  if (mhz === 2480 && (
    (info?.zigbee_fixed_channels ?? info?.zigbee_channels)?.includes(26) ||
    info?.zigbee_survey_receivers?.includes(receiver)
  ))
    return "Zigbee / Thread 26 / BLE 39";
  return (
    { 2402: "BLE 37", 2426: "BLE 38", 2480: "BLE 39" }[mhz] ||
    groupTitle((mhz - 2405) / 5 + 11)
  );
}
function tuningLabel(r, detail = false) {
  if (r.paired_mhz) return `Bluetooth ${r.tuning} + ${r.paired_mhz} MHz`;
  const channel = channelLabel(r.tuning, r.receiver, r.bluetooth_only, detail);
  return detail ? `${channel} · ${r.tuning} MHz` : channel;
}
function listenerStatus(r, i) {
  const label = streamer ? "Receiver " + letter(i) : listenerName(r.receiver);
  const state = r.tuning
    ? tuningLabel(r, true)
    : r.error
      ? streamer
        ? "Listener unavailable"
        : r.error
      : r.scanning
        ? "Sweeping"
        : r.connected
          ? "Between sweeps"
          : "Reconnecting";
  return label + " · " + state;
}
function paintNow() {
  const d = progress;
  if (!d) {
    $("sweepNow").textContent = streamError
      ? "Reconnecting to receiver stream…"
      : "Connecting to receiver stream…";
    $("tuneNow").textContent = "Waiting for live readings";
    $("liveStatus").replaceChildren();
    $("liveRows").replaceChildren();
    pageOfSenders([]);
    $("liveTotal").textContent = "";
    return;
  }
  const scanning = d.radios.some((r) => r.scanning);
  const listening = d.radios.some((r) => r.tuning);
  const phase = scanning
    ? "Sweeping"
    : listening
      ? "Listening"
      : "Between sweeps";
  const readouts = d.radios
    .map((r, i) => {
      const n = d.bins[i].length;
      const value = r.tuning
        ? tuningLabel(r)
        : r.scanning
          ? n
            ? Number(mhz(n - 1)).toFixed(1) + " MHz"
            : "Starting"
          : r.connected
            ? "Hold"
            : "Retrying";
      return `<span class="readout" style="--tone:${colors[i]}"><b>${letter(i)}</b>${esc(value)}<i><em style="width:${r.scanning ? (100 * n) / spectrumBins : 0}%"></em></i></span>`;
    })
    .join("");
  $("sweepNow").innerHTML =
    `<span class="phase"><b class="dot"></b>${phase}</span>` +
    readouts +
    (scanning && cur()
      ? '<span class="traceKey">Dim trace · previous sweep</span>'
      : "");
  const text =
    d.radios
      .filter((r) => r.enabled)
      .map(listenerStatus)
      .join("  ·  ") || "Frame counting is disabled.";
  $("tuneNow").innerHTML =
    `<b class="dot" style="color:${listening ? "var(--mint)" : "var(--muted)"}"></b>${esc(text)}`;
  paintSenders(d);
}
$("liveGroup").onchange = () => {
  senderPage = 0;
  paintNow();
  firstVisibleSender();
};
function displayId(r) {
  if (r.wifi) return r.id;
  return r.channel ? "PAN " + r.id.replace("/", " · 0x") : r.id;
}

function clearPlotHover() {
  hover = null;
  $("waterfall").title = "";
}
function renderSpectrum() {
  const wifi = wifiSelected();
  $("wifiWindow").hidden = !wifi || !info;
  if (wifi && info) {
    const fc = +range.selectedOptions[0].dataset.fc;
    const width = wifiWidth;
    const values = info.receivers.map((r, i) => {
      const v = occupancy(fc, width, i);
      return box(i, letter(i) + " " + (v == null ? "—" : v + "%"));
    });
    $("wifiWindow").innerHTML =
      `<span>${fc - width / 2}–${fc + width / 2} MHz</span> Occupancy ${values.join(" ")}`;
  }
  draw();
}
function draw(liveOnly = false) {
  if (!info || page !== "monitor") return;
  channelGuide();
  const [lo, hi] = span(),
    f = liveTrace(),
    marker = pin ?? hover;
  const showCursor = (s, i) =>
    s?.scanning && s.edge && s.edge >= lo &&
    (s.edge < hi || (s.edge === hi && reveals[i]?.holdUntil));
  for (const water of [false, true]) {
    const el = $(water ? "waterfall" : "spectrum"),
      W = el.clientWidth,
      H = el.clientHeight;
    if (!W || !H) continue;
    const ratio = window.devicePixelRatio || 1;
    const resized =
      el.width !== Math.floor(W * ratio) || el.height !== Math.floor(H * ratio);
    if (resized) {
      el.width = Math.floor(W * ratio);
      el.height = Math.floor(H * ratio);
    }
    const g = el.getContext("2d", { willReadFrequently: true });
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    const left = 62,
      right = W - 14,
      showLive = water && !paused,
      stripY = 23,
      stripHeight = 16,
      top = showLive ? stripY + stripHeight + 5 : stripY,
      base = H - 29,
      height = base - top,
      w = right - left;
    const x = (i) => left + ((i - lo) / (hi - lo)) * w;
    // A refresh can animate many times. Leave the 120 historical rows intact.
    const stripOnly = showLive && liveOnly === true && !resized;
    if (stripOnly) g.clearRect(0, stripY - 1, W, stripHeight + 2);
    else g.clearRect(0, 0, W, H);
    const text = (s, X, Y, align = "left", color = "#909eb0") => {
      g.font = "11px monospace";
      g.fillStyle = color;
      g.textAlign = align;
      g.fillText(s, X, Y);
    };
    const line = (a, b, c, d, color = "#27303d") => {
      g.beginPath();
      g.strokeStyle = color;
      g.lineWidth = 1;
      g.moveTo(a, b);
      g.lineTo(c, d);
      g.stroke();
    };
    const layer = +$("layer").value;
    if (showLive) {
      // Only edges supplied by liveTrace belong to this sweep. The dim
      // spectrum beyond each edge is older data, including on a slower radio.
      const current = f?.live;
      const scanning =
        current &&
        progress.radios.some(
          (r, i) => traceActive(r, i) && (layer === -1 || i === layer),
        );
      const active = current
        ? f.rows.filter(
            (s, i) =>
              s?.edge &&
              (!scanning || s.scanning) &&
              (layer === -1 || i === layer),
          )
        : [];
      paintRow(liveRow, active);
      g.imageSmoothingEnabled = false;
      g.drawImage(liveRow, lo, 0, hi - lo, 1, left, stripY, w, stripHeight);

      text(
        !current ? "WAIT" : scanning ? "LIVE" : "HOLD",
        left - 7,
        stripY + 12,
        "right",
        scanning ? colors[0] : "#909eb0",
      );
      if (scanning)
        f.rows.forEach((s, i) => {
          if (showCursor(s, i) && s.edge > lo && (layer === -1 || layer === i)) {
            g.fillStyle = colors[i];
            g.fillRect(x(s.edge) - 1, stripY, 2, stripHeight);
          }
        });
      if (marker != null && marker >= lo && marker < hi) {
        const X = x(marker + 0.5);
        line(X, stripY, X, stripY + stripHeight, "#f3f6fd");
      }
      if (stripOnly) continue;
    }
    const max =
      !water && f
        ? Math.max(
            -110,
            ...f.rows.filter(Boolean).map((s) => Math.max(...s.bins)),
          )
        : -35;
    const upper = Math.min(0, Math.max(-30, Math.ceil((max + 3) / 10) * 10)),
      lower = -110;
    const y = (v) => base - ((v - lower) / (upper - lower)) * height;
    const rows = water
      ? frames
          .slice(Math.max(0, idx - 119), idx + 1)
          .filter((row) => layer === -1 || row.rows[layer])
          .reverse()
      : [];
    const stepY = height / Math.max(12, rows.length);
    if (water) {
      g.imageSmoothingEnabled = false;
      for (let j = 0; j < rows.length; j++) {
        const y0 = top + j * stepY;
        g.drawImage(
          imageRow(rows[j], layer),
          lo,
          0,
          hi - lo,
          1,
          left,
          y0,
          w,
          stepY + 0.6,
        );
        if (j % Math.max(1, Math.ceil(37 / stepY)) === 0)
          text(clock(rows[j].t), left - 7, y0 + 9, "right");
      }
      text("LOCAL", left - 7, 13, "right");
      $("waterTime").textContent = rows.length
        ? rows.length + " sweeps · newest first"
        : "Waiting for first complete sweep";
    } else {
      const backdrop = g.createLinearGradient(0, top, 0, base);
      backdrop.addColorStop(0, "#0c121c");
      backdrop.addColorStop(1, "#101d28");
      g.fillStyle = backdrop;
      g.fillRect(left, top, w, height);
      text("dBFS", left - 9, 12, "right");
      for (let v = lower; v <= upper; v += 10) {
        line(left, y(v), right, y(v));
        text(v, left - 8, y(v) + 4, "right");
      }
    }
    const tick = (v) => {
      const X = x((v - 2400) * 20);
      line(X, top, X, base, water ? "#ffffff18" : "#27303d");
      text(v, X, base + 18, "center");
    };
    const low = 2400 + lo / 20, high = 2400 + hi / 20;
    if (wifiSelected()) {
      // Use an even number of equal intervals so both edges and the centre
      // always have labels. Leave room for fractional MHz at the edges.
      text("MHz", left - 9, base + 18, "right");
      text(low, left, base + 18);
      text(high, right, base + 18, "right");
      const intervals = [20, 10, 4].find((n) => w / n >= 72) || 2;
      for (let i = 1; i < intervals; i++)
        tick(low + i * (high - low) / intervals);
    } else {
      const step = hi - lo === spectrumBins ? (W > 720 ? 10 : 20) :
        W > 600 ? 1 : W > 360 ? 2 : 5;
      for (let v = Math.ceil(low / step) * step; v <= high; v += step) {
        if (x((v - 2400) * 20) <= right - 38) tick(v);
      }
      text("MHz", right, base + 18, "right");
    }
    if (!water) {
      g.save();
      g.beginPath();
      g.rect(left, top, w, height);
      g.clip();
      for (const [i, r] of (f?.live ? progress.radios : []).entries()) {
        if (!r.tuning || hide.has(i)) continue;
        for (const freq of [r.tuning, r.paired_mhz].filter(Boolean)) {
          const target = (freq - 2400) * 20;
          const X = x(target);
          const glow = g.createLinearGradient(
            x(target - 22),
            0,
            x(target + 22),
            0,
          );
          glow.addColorStop(0, "#8fbcff00");
          glow.addColorStop(0.5, "#8fbcff45");
          glow.addColorStop(1, "#8fbcff00");
          g.fillStyle = glow;
          g.fillRect(
            x(target - 22),
            top,
            x(target + 22) - x(target - 22),
            height,
          );
          line(X, top, X, base, colors[i]);
        }
      }
      f?.rows.forEach((s, i) => {
        if (!s || hide.has(i)) return;
        const grad = g.createLinearGradient(0, top, 0, base);
        grad.addColorStop(0, colors[i] + "72");
        grad.addColorStop(0.6, colors[i] + "28");
        grad.addColorStop(1, colors[i] + "03");
        const limit = Math.min(hi, s.bins.length);
        const edge = s.edge ?? limit;
        function portion(a, b, opacity) {
          if (b <= a) return;
          g.globalAlpha = opacity;
          g.beginPath();
          g.moveTo(x(a), y(s.bins[a]));
          for (let j = a; j < b; j++) {
            const v =
              s.bins[j] * 0.6 +
              (s.bins[j - 1] ?? s.bins[j]) * 0.2 +
              (s.bins[j + 1] ?? s.bins[j]) * 0.2;
            g.lineTo(x(j + 0.5), y(v));
          }
          g.strokeStyle = colors[i];
          g.lineJoin = "round";
          g.lineWidth = 1.55;
          g.stroke();
          g.lineTo(x(b), base);
          g.lineTo(x(a), base);
          g.fillStyle = grad;
          g.fill();
          g.globalAlpha = 1;
        }
        portion(lo, Math.min(limit, edge), s.scanning === false ? 0.45 : 1);
        portion(Math.max(edge, lo), limit, 0.32);
        if (showCursor(s, i)) {
          const tail = g.createLinearGradient(x(edge) - 36, 0, x(edge), 0);
          tail.addColorStop(0, colors[i] + "00");
          tail.addColorStop(1, colors[i] + "22");
          g.fillStyle = tail;
          g.fillRect(x(edge) - 36, top, 36, height);
          line(x(edge), top, x(edge), base, colors[i] + "bb");
        }
      });
      g.restore();
      // Centre the dots on the actual sweep edges, outside the plot clip.
      f?.rows.forEach((s, i) => {
        if (hide.has(i) || !showCursor(s, i)) return;
        const X = x(s.edge), Y = y(s.bins[s.edge - 1]);
        g.beginPath();
        g.arc(X, Y, 7, 0, 2 * Math.PI);
        g.fillStyle = colors[i] + "40";
        g.fill();
        g.beginPath();
        g.arc(X, Y, 3, 0, 2 * Math.PI);
        g.fillStyle = colors[i];
        g.fill();
      });
    }
    if (!f) text("No samples", W / 2, H / 2, "center");
    if (marker != null && marker >= lo && marker < hi) {
      const X = x(marker + 0.5);
      g.setLineDash([3, 3]);
      line(X, top, X, base, "#f3f6fd");
      g.setLineDash([]);
      text(
        mhz(marker) + " MHz",
        Math.min(right - 41, Math.max(left + 40, X)),
        14,
        "center",
        "#f1f4f9",
      );
    }
    const inStrip = (y) => showLive && y >= stripY && y < stripY + stripHeight;
    el.onpointermove = (e) => {
      const rect = el.getBoundingClientRect(),
        r = (e.clientX - rect.left - left) / w;
      hover = r < 0 || r >= 1 ? null : Math.floor(lo + r * (hi - lo));
      if (!water && pin == null) requestAnimationFrame(draw);
      if (water && pin == null) {
        const j = Math.floor((e.clientY - rect.top - top) / stepY);
        el.title =
          inStrip(e.clientY - rect.top) && hover !== null
            ? mhz(hover) + " MHz · click to pin"
            : rows[j] && hover !== null
              ? clock(rows[j].t) + " · " + mhz(hover) + " MHz · click to replay"
              : "";
        requestAnimationFrame(draw);
      }
    };
    el.onpointerleave = () => {
      clearPlotHover();
      draw();
    };
    el.onclick = (e) => {
      const rect = el.getBoundingClientRect(),
        r = (e.clientX - rect.left - left) / w;
      if ((!water && !f) || r < 0 || r >= 1) return;
      const target = Math.floor(lo + r * (hi - lo));
      const onStrip = inStrip(e.clientY - rect.top);
      if (water && !onStrip) {
        const j = Math.floor((e.clientY - rect.top - top) / stepY);
        if (!rows[j]) return;
        freeze();
        idx = frames.indexOf(rows[j]);
        pin = target;
        render();
      } else {
        pin = pin === null ? target : null;
        draw();
      }
      $("mapChannel").value = "";
      $("freq").value = mhz(target);
    };
  }
  $("cursor").innerHTML =
    marker == null || !f
      ? "Hover to inspect · Click to pin"
      : mhz(marker) +
        " MHz  " +
        f.rows
          .map((s, i) =>
            s?.bins[marker] != null
              ? box(i, letter(i) + " " + s.bins[marker] + " dBFS")
              : "",
          )
          .join("  ") +
        (pin !== null ? " · pinned" : "");
}
function occupancy(fc, width, i) {
  const [lo, hi] = windowBins(fc, width);
  let total = 0,
    hits = 0;
  for (let j = idx, n = 0; j >= 0 && n < 20; j--) {
    const row = frames[j].rows[i];
    if (!row) continue;
    n++;
    total += hi - lo;
    for (let j = lo; j < hi; j++)
      if (row.bins[j] >= row.floor + info.busy) hits++;
  }
  return total ? Math.round((100 * hits) / total) : null;
}
function summary() {
  const zigbee = new Set([
    ...(info.zigbee_channels || []),
    ...panSources.map((src) => networkChannel(src)).filter(Boolean),
  ]);
  const selected = {
    wifi: [1, 6, 11],
    zigbee: zigbee.size ? [...zigbee].sort((a, b) => a - b) : [15, 25],
    ble: [37, 38, 39],
  };
  const html =
    Object.entries(selected)
      .map(([band, channels]) => {
        const entries = channels.map((ch) => {
          const center = channelPlans[band].find(([n]) => n === ch)?.[1];
          if (!center) return "";
          const vals = info.receivers
            .map((_, i) => occupancy(center, band === "wifi" ? wifiWidth : 2, i))
            .filter((v) => v !== null);
          const v = vals.length ? Math.max(...vals) : null;
          return `<button class="quick ${band}" data-range="${band + ch}" data-fc="${center}" title="Inspect ${channelNames[band]} ${ch} · ${center} MHz"><span>${channelNames[band].replace(" / ", "/")} ${ch}</span><span class="line"><b style="width:${v || 0}%"></b></span><span>${v == null ? "—" : v + "%"}</span></button>`;
        });
        return `<div>${entries.join("")}</div>`;
      })
      .join("") +
    `<small>Highest occupancy across receivers · all signals · Wi-Fi ${wifiWidth} MHz</small>`;
  refreshButtons($("summary"), html);
}
// A matched lower address part describes a possible
// link, never the direction of transmission or an additional sender frame.
function classicDevices(report, liveAt) {
  const known = report?.classic_known || {};
  const ids = Object.keys(known);
  const byLap = new Map();
  const lap = (id) => parseInt(id.slice(-8).replaceAll(":", ""), 16);
  for (const id of ids) {
    const key = lap(id);
    byLap.set(key, byLap.has(key) ? null : id);
  }
  const rows = [];
  for (const id of ids) {
    const key = lap(id);
    const link = byLap.get(key) === id && report?.classic_links?.[key];
    const recent = (at) => at && (!liveAt || (at <= liveAt && liveAt - at < 300000));
    const details = [];
    if (!liveAt && known[id]) details.push("Verified sender · " + dateTime(known[id]));
    if (link && recent(link[1]))
      details.push("Possible link · " + link[0] + " shared code hits · " + dateTime(link[1]));
    if (!details.length) continue;
    const name = labels["classic-" + id];
    rows.push({
      at: Math.max(link?.[1] || 0, liveAt ? 0 : known[id] || 0),
      title: name ? name + " · " + id : id,
      detail: details.join(" / "),
    });
  }
  return rows.sort((a, b) => b.at - a.at);
}
function drawClassicRows(target, rows) {
  const html = rows.map((r) =>
    `<div><b>${esc(r.title)}</b><small>${esc(r.detail)}</small></div>`).join("");
  if (target.innerHTML !== html) target.innerHTML = html;
}
function drawClassicDiscovery(report) {
  if (streamer || demo) return;
  const rows = classicDevices(report);
  $("classicCount").textContent = "· " + rows.length + " known";
  $("classicMessage").textContent = (report?.radios || []).map((r) =>
    listenerName(r.receiver) + " · " + (r.passive_fhs || 0).toLocaleString("en-GB") +
    " on-board discovery checks since startup").join(" / ");
  drawClassicRows($("classicDevices"), rows);
}
$("classicDiscovery").hidden = streamer || demo;
$("openClassic").onclick = () => {
  changePage("devices");
  $("classicDiscovery").open = true;
  $("classicDiscovery").scrollIntoView({ block: "center" });
};
let classicReport;
function drawLiveClassic(at) {
  const show = !demo && !streamer && $("liveGroup").value === "classic";
  $("liveClassic").hidden = !show;
  if (!show) return;
  if (!paused) refreshBluetooth();
  const hits = Object.values(classicReport?.bluetooth || {}).reduce((n, r) => n + r.classic, 0);
  const shared = Object.keys(classicReport?.classic_links || {}).length;
  $("liveClassicStats").textContent = classicReport
    ? hits.toLocaleString("en-GB") + " access codes · " + shared + " distinct shared codes with headers. Multiple devices can share a code."
    : paused ? "Resume to refresh link activity." : classicReport === null ? "Link activity unavailable." : "Checking link activity…";
  drawClassicRows($("liveClassicRows"), classicDevices(classicReport, at));
}

let bluetoothReport, nextBluetooth = 0, loadingBluetooth = false;
function refreshBluetooth() {
  if (loadingBluetooth || Date.now() < nextBluetooth) return;
  loadingBluetooth = true;
  api("talkers", { minutes: 5 })
    .then((d) => { bluetoothReport = d.bluetooth || {}; if (!paused) classicReport = d; })
    .catch(() => { bluetoothReport = null; if (!paused) classicReport = null; })
    .finally(() => {
      nextBluetooth = Date.now() + 5000;
      loadingBluetooth = false;
      if (page === "channels") channels();
    });
}
function bluetoothSummary(band, report) {
  const plan = channelPlans[band];
  const rows = plan.map(([, fc]) => report[fc]).filter(Boolean);
  const total = (key) => rows.reduce((n, r) => n + r[key], 0).toLocaleString("en-GB");
  const counts = band === "classic"
    ? total("classic") + " access codes"
    : total("advertising") + " advertising & response frames · " +
      total("requests") + " requests · " + total("data") + " data frames";
  return rows.length + "/" + plan.length + " channels sampled · " + counts;
}
function channels() {
  const protocol = $("protocol").value,
    wifi = protocol === "Wi-Fi",
    ble = protocol === "Bluetooth LE",
    classic = protocol === "Bluetooth Classic";
  const width = wifi ? wifiWidth : classic ? 1 : 2;
  const band = wifi ? "wifi" : ble ? "ble" : classic ? "classic" : "zigbee";
  $("channelHint").textContent =
    `Within each ${width} MHz ${band === "zigbee" ? "802.15.4" : protocol} window, occupancy is the share of sampled 50 kHz bins at least ${info.busy} dB above the receiver’s floor over up to 20 sweeps. Signals from any source count.${wifi || band === "zigbee" ? " Matter devices share these channels." : ""} Select Inspect to view the spectrum.`;
  $("bluetoothHint").hidden = !(classic || ble);
  if (classic || ble) {
    refreshBluetooth();
    $("bluetoothHint").textContent = bluetoothReport === undefined ? "Checking receiver samples…"
      : bluetoothReport === null ? "Bluetooth counts unavailable"
      : !Object.keys(bluetoothReport).length ? "No Bluetooth samples in the last 5 minutes. Packet counting requires [talkers] and phase capture."
      : "Last 5 min · " + bluetoothSummary(band, bluetoothReport) +
        (classic ? ". BR/EDR access codes can be shared by multiple devices."
          : ". Data counts require observed connection setup and recent activity.");
  }
  const html = channelPlans[band]
    .map(([ch, fc]) => {
      const sample = (classic || ble) && bluetoothReport?.[fc];
      const detail = sample
        ? seconds(sample.ms) + " sampled · " + (classic ? sample.classic + " access codes"
          : sample.advertising + " advertising / response · " + sample.requests + " requests · " + sample.data + " data")
        : "Unsampled";
      return `<div class="chan"><div><b>Ch ${ch}${ble && ch >= 37 ? " · Adv" : ""}</b><div class="sub">${fc} MHz</div></div><div>${info.receivers
        .map((r, i) => {
          const v = occupancy(fc, width, i);
          return `<div class="between" title="${name(i)}">${box(i, letter(i))}<div class="line"><b style="width:${v || 0}%;--c:${colors[i]}"></b></div><span>${v == null ? "—" : v + "%"}</span></div>`;
        })
        .join(
          "",
        )}</div><button data-range="${band + ch}" data-fc="${fc}">Inspect</button>${(classic || ble) && bluetoothReport ? '<small class="btSample">' + esc(detail) + '</small>' : ""}</div>`;
    })
    .join("");
  refreshButtons($("channelsList"), html);
}
$("summary").onclick =
  $("channelsList").onclick =
  $("devices").onclick =
    (e) => {
      const target = e.target.closest("[data-fc]");
      if (!target) return;
      const v = +target.dataset.fc;
      range.value = target.dataset.range || "0";
      pin = num(v);
      $("mapChannel").value = "";
      $("freq").value = v;
      changePage("monitor");
      scrollTo(0, 0);
    };
function eventHTML(e) {
  const overlaps = (band, width) => channelPlans[band].filter(([, fc]) => {
    const [lo, hi] = windowBins(fc, width);
    return e.peak >= lo && e.peak < hi;
  }).map(([ch]) => ch);
  const mesh = overlaps("zigbee", 2);
  const wifi = overlaps("wifi", wifiWidth);
  const channels = [mesh.length && "Zigbee / Thread channel " + mesh[0],
    wifi.length && "Wi-Fi Ch " + wifi.join(", ")].filter(Boolean).join(" · ");
  return `<button class="event" data-time="${e.t}" data-rx="${e.rx}" data-peak="${e.peak}"><span class="stripe" style="--c:${colors[e.rx]}"></span><div><b>${mhz(e.peak)} MHz</b>${channels ? `<small>In ${channels}</small>` : ""}
 <small>${name(e.rx)} · ${dateTime(e.t)}</small></div>${page === "events" ? `<small>${((e.hi - e.lo + 1) / 20).toFixed(2)} MHz wide</small>` : ""}<em>+${e.db} dB</em><i>${svg("arrow")}</i></button>`;
}
let eventSeq = 0;
async function loadEvents(t) {
  const id = ++eventSeq;
  oldest = t;
  try {
    const before = t || (paused ? cur()?.t : info.last) || info.now;
    const list = await api("events", { before });
    if (id !== eventSeq) return;
    latestEvents = before;
    evt = list;
    $("eventHint").textContent =
      `New peaks at least ${info.threshold} dB above the sweep median. Select an event to replay it. Width is estimated from neighbouring active bins. Channel labels show where a peak falls. Energy alone cannot identify Matter traffic or a sender. New sweeps are timestamped on completion.`;
    const html =
      evt.map(eventHTML).join("") ||
      '<p class="hint">No events in this interval.</p>';
    refreshButtons($("eventList"), html);
    $("older").disabled =
      !evt.length || evt.at(-1).t <= info.first || (!demo && evt.length < 120);
    $("export").disabled = !evt.length;
  } catch (e) {
    problem(e);
  }
}
$("newer").onclick = () => {
  if (paused) resume();
  loadEvents(0);
};
$("older").onclick = () => loadEvents(evt.at(-1).t - 1);
$("export").onclick = () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob(
      [
        [
          "utc,receiver,peak_mhz,width_mhz,db_above_floor,simulated",
          ...evt.map((e) =>
            [
              new Date(e.t).toISOString(),
              letter(e.rx),
              mhz(e.peak),
              (e.hi - e.lo + 1) / 20,
              e.db,
              demo,
            ].join(","),
          ),
        ].join("\n"),
      ],
      { type: "text/csv" },
    ),
  );
  a.download = demo ? "airtrace-demo.csv" : "airtrace-events.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 500);
};
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-time]");
  if (!b) return;
  pin = +b.dataset.peak;
  $("mapChannel").value = "";
  $("freq").value = mhz(pin);
  $("range").value = 0;
  changePage("monitor");
  await seek(+b.dataset.time);
  scrollTo(0, 0);
});
let positions = [];
function savePositions() {
  try {
    updateProfile({ map: { ...profile.map, positions } });
  } catch {
    initMap();
    problem(Error("Unable to save positions."));
  }
}
function initMap() {
  const plan = $("plan");
  const stored = streamer ? [] : structuredClone(profile.map.positions);
  positions = info.receivers.map(
    (_, i) =>
      stored[i] || [
        (100 * (i + 1)) / (info.receivers.length + 1),
        i % 2 ? 62 : 38,
      ],
  );
  const url = !streamer && profile.map.image;
  if (url && url.startsWith("data:image/")) {
    plan.style.backgroundImage = 'url("' + url + '")';
    plan.style.backgroundSize = "100% 100%";
    plan.style.aspectRatio = profile.map.ratio;
  } else {
    plan.removeAttribute("style");
  }
  $("pins").replaceChildren();
  positions.forEach((p, i) => {
    const b = document.createElement("button");
    b.className = "pin";
    b.textContent = letter(i);
    b.title = receiverName(i);
    b.style.setProperty("--c", colors[i]);
    const place = () => {
      b.style.left = p[0] + "%";
      b.style.top = p[1] + "%";
    };
    place();
    $("pins").append(b);
    if (streamer) {
      b.disabled = true;
      return;
    }
    b.onpointerdown = (e) => {
      b.setPointerCapture(e.pointerId);
    };
    b.onpointermove = (e) => {
      if (!b.hasPointerCapture(e.pointerId)) return;
      const r = plan.getBoundingClientRect();
      p[0] = Math.min(94, Math.max(6, (100 * (e.clientX - r.left)) / r.width));
      p[1] = Math.min(92, Math.max(8, (100 * (e.clientY - r.top)) / r.height));
      place();
      mapData();
    };
    b.onpointerup = () => savePositions();
    b.onkeydown = (e) => {
      const v = {
        ArrowDown: [0, 2],
        ArrowUp: [0, -2],
        ArrowLeft: [-2, 0],
        ArrowRight: [2, 0],
      }[e.key];
      if (v) {
        e.preventDefault();
        v.forEach((d, k) => (p[k] = Math.min(94, Math.max(6, p[k] + d))));
        place();
        mapData();
        savePositions();
      }
    };
  });
}
$("image").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const img = await createImageBitmap(file),
      s = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = img.width * s;
    c.height = img.height * s;
    // JPEG discards alpha. Keep dark walls visible on transparent plans.
    const ctx = c.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    img.close();
    updateProfile({
      map: {
        ...profile.map,
        image: c.toDataURL("image/jpeg", 0.86),
        ratio: c.width / c.height,
      },
    });
    initMap();
    mapData();
  } catch (err) {
    alert("Unable to store this image. Try a smaller PNG or JPEG.");
  }
  e.target.value = "";
};
$("resetMap").onclick = () => {
  updateProfile({ map: Profiles.empty().map });
  initMap();
  mapData();
};

for (const band of ["wifi", "zigbee"]) {
  const group = document.createElement("optgroup");
  group.label = channelNames[band];
  for (const [ch, fc] of channelPlans[band]) {
    const option = new Option(`${group.label} ${ch} · ${fc} MHz`, fc);
    option.dataset.band = band;
    group.append(option);
    if (band === "zigbee") $("channelThread").add(new Option("Ch " + ch, ch));
  }
  $("mapChannel").append(group);
}
$("mapChannel").onchange = () => {
  if ($("mapChannel").value) $("freq").value = $("mapChannel").value;
  mapData();
};
function mapData() {
  const f = cur(),
    v = +$("freq").value,
    k = num(v);
  const band = $("mapChannel").selectedOptions[0]?.dataset.band;
  const width = band === "wifi" ? wifiWidth : 2;
  const [lo, hi] = band
    ? windowBins(v, width)
    : [Math.max(0, k - 2), k + 3];
  $("heat").style.background = "none";
  if (!f || !Number.isFinite(v) || v < 2400 || v >= 2483.5) {
    $("area").textContent = f
      ? "Enter a frequency in the 2.4 GHz band."
      : "No measurements yet.";
    return;
  }
  const values = positions
    .map((p, i) => {
      const r = f.rows[i];
      if (!r) return null;
      const db = Math.max(...r.bins.slice(lo, hi)) - r.floor;
      return { i, p, db };
    })
    .filter(Boolean)
    .sort((a, b) => b.db - a.db);
  const [first, second] = values;
  let message = "Two readings within one minute are needed.";
  if (second) {
    message =
      first.db < info.busy
        ? "No clear activity at this frequency."
        : first.db - second.db < 6
          ? "Similar readings. Try moving one receiver."
          : `Stronger near ${name(first.i)} · inspect this area first.`;
    if (first.db >= info.busy)
      $("heat").style.background = values
        .map(
          ({ p, db }) =>
            `radial-gradient(circle at ${p[0]}% ${p[1]}%,rgba(255,156,58,${Math.max(0, Math.min(0.8, db / 45))}),transparent 38%)`,
        )
        .join(",");
  }
  const windowLabel = band ? `Peak across ${width} MHz` : "Peak within ±125 kHz";
  $("area").innerHTML =
    `<b>${message}</b><div>Independent sweeps · ${windowLabel} · Compare persistent signals only</div>` +
    values
      .map(
        ({ i, db }) =>
          `<div>${box(i, letter(i) + " · " + name(i))} &nbsp; ${db >= 0 ? "+" : ""}${db} dB above floor · ${clock(f.times[i])}</div>`,
      )
      .join("");
}
$("freq").oninput = () => {
  $("mapChannel").value = "";
  mapData();
};
$("strongest").onclick = () => {
  let max = -Infinity,
    k;
  cur()?.rows.forEach((r) =>
    r?.bins.forEach((v, i) => {
      if (v - r.floor > max) {
        max = v - r.floor;
        k = i;
      }
    }),
  );
  if (k != null) {
    $("mapChannel").value = "";
    $("freq").value = mhz(k);
    mapData();
  }
};
// DEVICES
let feed = {},
  report = null,
  reportTime = null,
  pendingTime = null,
  fetching = false,
  offset = 0,
  importSource;
const center = (ch) => 2405 + 5 * (ch - 11);
const liveZigbee = () =>
  feed.devices?.filter((d) => d.source === "Zigbee2MQTT") || [];
const networkChannel = (src, history) =>
  saved[src]?.channel ||
  (src === "Zigbee2MQTT" && (info?.zigbee2mqtt_channel || liveZigbee()[0]?.channel)) ||
  (history ? history.networks?.[src] :
    streamNetworks?.[src] || counts?.networks?.[src] || progress?.networks?.[src]);
const link = () => (paused ? cur()?.audio : feed.audio);
const nearHop = (fc) => link()?.channels.some((v) => Math.abs(v - fc) <= 1);
const channelNumber = (x) =>
  Number.isInteger(+x) && +x >= 11 && +x <= 26 ? +x : null;
// Address assignments and imported identity data never leave this browser.
let selectedSender,
  counts = null,
  nextReport = 0,
  reportSeq = 0;
function hexId(x) {
  if (x == null || x === "") return;
  if (typeof x === "string") {
    x = x.trim();
    if (/^[a-f0-9]{1,4}$/i.test(x) && /[a-f]/i.test(x)) x = "0x" + x;
  }
  const n =
    typeof x === "number"
      ? x
      : /^0x[0-9a-f]{1,4}$/i.test(x)
        ? Number(x)
        : /^\d+$/.test(x)
          ? +x
          : NaN;
  if (Number.isInteger(n) && n >= 0 && n < 65536)
    return n.toString(16).padStart(4, "0").toUpperCase();
}
function radioId(x, n) {
  if (typeof x !== "string") return;
  const h = x.trim().replace(/^0x/i, "").replace(/[:.-]/g, "").toUpperCase();
  if (h.length === n && /^[A-F0-9]+$/.test(h))
    return n === 12 ? h.match(/../g).join(":") : h;
}
const senderKey = (r) => (r.band === "classic" ? "classic" : r.wifi || r.channel) + "-" + r.id;
const networksFor = (ch, history) =>
  ch ? zigbeeSources.filter((k) => networkChannel(k, history) === ch) : ["Bluetooth"];
const groupTitle = (ch) =>
  ch ? [channelNames.zigbee, ...networksFor(ch), "Ch " + ch].join(" · ") : "Bluetooth LE";
// A live minute may contain only short addresses. Keep a separate, bounded
// index of identity observations, never add its counts to the selected period.
const identityInterval = 5 * 60 * 1000;
let identities = new Map(),
  identityReport,
  nextIdentityRefresh = 0;
function remember(rows, index = identities) {
  for (const r of rows) {
    if (r.wifi) continue;
    const extended = r.channel ? radioId(r.id.split("/")[1], 16) : undefined;
    if (r.meta == null && !extended) continue;
    const key = senderKey(r),
      old = index.get(key);
    if (r.channel) {
      const id = r.meta === "" ? "" : extended || radioId(r.meta, 16);
      if (id !== undefined)
        index.set(key, old === undefined || old === id ? id : "");
    } else if (!old || r.meta.length > old.length) index.set(key, r.meta);
  }
}
async function refreshIdentities() {
  // Expire on page entry and on the timer, even if status is stalled.
  if (identityReport && Date.now() >= identityReport.expires) {
    identityReport = null;
    applyIdentityReport();
  }
  if (
    demo ||
    document.hidden ||
    Date.now() < nextIdentityRefresh ||
    !["monitor", "devices", "topology"].includes(page)
  )
    return;
  nextIdentityRefresh = Date.now() + identityInterval;
  try {
    const history = await api("talkers", { minutes: 1440 });
    const index = new Map();
    remember(history.senders, index);
    identityReport = { index, expires: Date.now() + 2 * identityInterval };
  } catch {
    // Allow one missed refresh without losing a known PAN conflict.
    nextIdentityRefresh = Date.now() + 30000;
  }
  applyIdentityReport();
}
function applyIdentityReport() {
  // Live observations must never mutate the last complete report.
  identities = new Map(identityReport?.index);
  if (!paused && progress) remember(progress.senders);
  if (page === "topology") topology.reclassify();
  if (page === "devices") {
    if (counts) drawTalkers();
    else showInventory();
  }
  if (page === "monitor" && progress) paintNow();
}
// A day report can predate the retained readings, or finish while another
// page is open. Include those readings at display time without extending
// their lifetime in the shared index each time history is refreshed.
function panIdentities() {
  const rows = page === "devices" ? counts?.senders
    : page === "topology" ? topology.senders
    : page === "monitor" && paused ? progress?.senders : null;
  if (!rows?.length) return identities;
  const index = new Map(identities);
  remember(rows, index);
  return index;
}
// A bridge/devices export has short addresses but usually no PAN. Use a
// unique network observed for its imported IEEE addresses on this channel.
// A short address from a neighbouring PAN must never inherit that name.
const zigbeeSources = ["ZHA", "Zigbee2MQTT"];
const panSources = [...zigbeeSources, "Thread"];
function observedPans(history) {
  const result = new Map();
  const index = history?.identities ?? panIdentities();
  const thread = saved.Thread;
  if (thread) result.set("Thread", thread.pan);
  for (const src of zigbeeSources) {
    const net = saved[src],
      channel = networkChannel(src, history);
    if (!channel || !net) continue;
    // Any positive Zigbee evidence on the saved pair rules out an
    // unambiguous Thread match, even when Zigbee has several candidate PANs.
    const overlaps = (pan) => thread?.channel === channel && thread.pan === pan;
    if (net.pan) {
      if (overlaps(net.pan)) {
        result.set("Thread", null);
        result.set(src, null);
      } else if (net.pan !== "FFFF") result.set(src, net.pan);
      continue;
    }
    const omitted = history?.others?.some((r) => r.band === "zigbee" && r.channel === channel);
    if (omitted) result.set(src, null);
    if (!net.devices) continue;
    const known = new Set(net.devices.map((d) => d.ieee).filter(Boolean));
    if (!known.size && !history) continue;
    const prefix = channel + "-";
    const pans = new Set(), conflicts = new Set();
    for (const [key, ieee] of index) {
      const pan = key.slice(prefix.length, prefix.length + 4);
      if (!key.startsWith(prefix) || pan === "FFFF") continue;
      if (known.has(ieee)) pans.add(pan);
      if (ieee === "") conflicts.add(pan);
    }
    // A reused short address collapses to "" even in server summaries.
    // It can hide a known IEEE, so don't let it re-enable a Thread tag.
    if ([...pans].some(overlaps) ||
        (known.size && thread?.channel === channel && conflicts.has(thread.pan))) {
      result.set("Thread", null);
      result.set(src, null);
    } else if (omitted || (history && [...conflicts].some((pan) => !pans.has(pan)))) result.set(src, null);
    else if (pans.size) result.set(src, pans.size === 1 ? [...pans][0] : null);
    // An import on this channel needs history to rule out a collision.
    // Keep an explicit conflict (null) distinct from unavailable evidence.
    const incomplete = history ? omitted : !demo && !identityReport;
    if (incomplete && known.size && thread?.channel === channel && result.get("Thread"))
      result.delete("Thread");
  }
  return result;
}
function onThreadPan(r) {
  return !!saved.Thread && !r.wifi && r.channel === saved.Thread.channel &&
    r.id.startsWith(saved.Thread.pan + "/");
}
function threadSender(r, pans) {
  return !!pans.get("Thread") && onThreadPan(r);
}
function threadNotice(pans, history) {
  if (!saved.Thread) return streamer
    ? "No Thread network saved."
    : "Set the Thread channel and PAN ID in Devices → Known devices → Zigbee and Thread network IDs.";
  if (!pans.has("Thread"))
    return history
      ? "Thread matching paused. Grouped senders could hide a Zigbee conflict. Try a shorter period or save the Zigbee PAN ID for this channel."
      : "Thread matching paused. Wait for recent identity history or save the Zigbee PAN ID for this channel.";
  if (!pans.get("Thread")) return "Thread and Zigbee may share a network ID on this channel. Check your network settings.";
  if (!info?.zigbee_channels?.includes(saved.Thread.channel))
    return "Thread channel " + saved.Thread.channel + " is outside the current packet scan.";
  return "";
}
// Classify the observed sender, independently of a channel's display name.
// A different PAN is only meaningful if we know every local PAN on that channel.
function describeSender(r, pans, history) {
  const label = lookup(r, pans, history);
  const known = isMatched(label) || label?.tag === "Label";
  if (r.wifi) {
    const matter = matterFilter(r, false);
    const role = r.wifi === "ap" ? "Wi-Fi AP" : "Wi-Fi client";
    const link = r.wifi === "client" && wifiLinks()?.[r.id];
    const linkedAp = r.wifi === "ap" ? r.id : !link?.disconnected && link?.bssid;
    const clients = r.wifi === "ap" && UniFi.clientsFor(wifiLinks(), r.id);
    return {
      ...r,
      label,
      link,
      clients,
      linkedAp,
      status: r.wifi === "ap" || known ? "known" : "unverified",
      matter,
      group: role + " · Ch " + r.channel + (matter ? " · Matter" : ""),
    };
  }
  const pan = r.id.split("/")[0];
  const sources = r.channel ? networksFor(r.channel, history) : [];
  const thread = threadSender(r, pans);
  const matter = matterFilter(r, thread);
  if (saved.Thread && r.channel === saved.Thread.channel) sources.push("Thread");
  const owners = sources.filter((src) => pans.get(src) === pan);
  const other =
    r.channel &&
    pan !== "FFFF" &&
    !owners.length &&
    sources.length &&
    sources.every((src) => pans.get(src));
  const status = other
    ? "other"
    : known
      ? "known"
      : owners.length
        ? "home"
        : "unverified";
  const network = owners.length === 1 ? owners[0] : null;
  const group = r.channel
    ? (network || channelNames.zigbee) + " · Ch " + r.channel + (matter ? " · Matter" : "")
    : r.band === "classic"
      ? "Bluetooth Classic" + (r.mhz ? " · Ch " + (r.mhz - 2402) : "")
      : bleAt.has(r.mhz)
        ? "Bluetooth LE · Ch " + bleAt.get(r.mhz)
        : "Bluetooth LE";
  const inferred = network && !saved[network]?.pan;
  return { ...r, label, status, group, inferred, thread, matter };
}

const identityLabels = { known: "Known", unverified: "Unknown" };
const zigbeeLabels = {
  known: "Known",
  home: "Unknown here",
  other: "Other PAN",
  unverified: "PAN unclear",
};
const wifiLabels = {
  ap: "APs",
  linked: "Linked clients",
  unlinked: "No AP link",
};
function senderStatus(r) {
  if (r.wifi === "ap" || (r.linkedAp && !streamer)) return groupCaption(r.linkedAp);
  if (r.wifi && !streamer) return r.link?.disconnected ? "Disconnected" : "No AP link";
  return (r.channel && !r.wifi ? zigbeeLabels : identityLabels)[r.status];
}
function senderDetails(r) {
  const status = esc(senderStatus(r));
  if (r.wifi)
    return `<em data-status="${r.status}">${esc(r.group)}</em> · ${status} · ${r.data} data${r.beacons ? " · " + r.beacons + " beacons" : ""} · ${r.retries} retries${r.label && wifiCaption(r) ? " · " + esc(wifiCaption(r)) : ""}`;
  return `<em data-status="${r.status}">${status}</em> · ${esc(r.group)}${r.inferred ? " · inferred" : ""}${r.label ? " · " + esc(r.label.tag) : ""}`;
}
function filterStatus(id, rows) {
  const bar = $(id);
  const choice = $(id === "liveStatus" ? "liveGroup" : "senderGroup").value;
  const wifi = !streamer && isWifiFilter(choice);
  const mesh = choice === "zigbee" || choice === "thread" || choice === "matterThread" || /^\d+$/.test(choice);
  const labels = mesh ? zigbeeLabels : wifi ? wifiLabels : identityLabels;
  // Never let a hidden subfilter keep suppressing rows in another view.
  if (bar.dataset.view !== choice) {
    bar.dataset.view = choice;
    bar.dataset.active = "";
    bar.replaceChildren();
  }
  const active = bar.dataset.active;
  function category(row) {
    if (wifi)
      return row.wifi === "ap" ? "ap" : row.linkedAp ? "linked" : "unlinked";
    if (mesh) return row.status;
    return row.status === "known" ? "known" : "unverified";
  }
  for (const [key, name] of Object.entries(labels)) {
    if (
      wifi &&
      (((choice === "client" || choice === "matterWifi") && key === "ap") ||
        (choice === "ap" && key !== "ap") ||
        (key === "unlinked" &&
          (choice === "wifiLinked" || isApFilter(choice))))
    )
      continue;
    let button = bar.querySelector(`[data-status="${key}"]`);
    if (!button) {
      button = document.createElement("button");
      button.dataset.status = key;
      button.append(document.createElement("span"), name);
      button.title = name;
      button.onclick = () => {
        bar.dataset.active = bar.dataset.active === key ? "" : key;
        if (id === "liveStatus") {
          senderPage = 0;
          paintNow();
          firstVisibleSender();
        } else drawTalkers();
      };
      bar.append(button);
    }
    const n = rows.filter((r) => category(r) === key).length;
    if (button.firstChild.textContent !== String(n))
      button.firstChild.textContent = n;
    button.setAttribute("aria-pressed", String(active === key));
  }
  return active ? rows.filter((r) => category(r) === active) : rows;
}
function associationReason(r, label, history) {
  if (r.wifi && label?.src === "UniFi")
    return r.wifi === "ap"
      ? "Exact UniFi match on the transmitting BSSID."
      : "Exact UniFi match on this client MAC. Private addresses may change.";
  if (r.wifi && !label)
    return "Import a UniFi list under Known devices or enter a name here. APs need a matching BSSID.";
  if (r.wifi)
    return "A label follows this Wi-Fi role and transmitter MAC across channels. A private address can change.";
  if (label?.tag === "Label")
    return "Manual label. Remove it to resume automatic matching.";
  if (r.thread) return "Matches the saved Thread channel and PAN ID.";
  if (onThreadPan(r) && !label?.device) return "Thread and Zigbee may share this network ID. Short address matching paused.";
  if (label?.device)
    return (
      label.src +
      " · " +
      label.tag +
      (label.tag === "Possible match" ? " · No confirmed network ID." : "")
    );
  const prior = history ? undefined : identities.get(senderKey(r));
  if (r.channel && (prior === "" || r.meta === ""))
    return "Conflicting IEEE addresses for this sender. Automatic matching paused.";
  const devices = networksFor(r.channel, history).flatMap(
    (src) => saved[src]?.devices || [],
  );
  if (!devices.some((d) => d.ieee || d.nwk || d.mac))
    return "No usable addresses saved for this network. Use Match devices to import them.";
  if (r.band === "classic")
    return "Address heard in a Bluetooth Classic synchronization packet. No unique saved device matches it.";
  if (!r.channel)
    return "No unique Bluetooth LE address match. Advertised names alone cannot identify a device. Private addresses can change.";
  if (!r.meta && !prior && r.id.split("/")[1]?.length === 4)
    return "Only a short address has been heard. Waiting for an IEEE address or a matching network entry.";
  return "No unique saved device matches this address and network. Check the channel and import.";
}
function lookup(r, pans = observedPans(), history) {
  const manual = labels[senderKey(r)];
  if (r.wifi) {
    const device = UniFi.find(saved.UniFi?.devices, senderKey(r));
    if (manual) return { name: manual, tag: "Label", device };
    return device
      ? { name: device.name, tag: "UniFi", src: "UniFi", device }
      : null;
  }
  // Even a conflicting Thread assignment must never borrow an imported
  // Zigbee device name based on a shared short address.
  if (onThreadPan(r)) {
    const match = threadSender(r, pans) ? null : automaticMatch(r, pans, history);
    const exact = match?.tag === "IEEE address" ? match : null;
    return manual ? { name: manual, tag: "Label", device: exact?.device } : exact;
  }
  if (!manual) return automaticMatch(r, pans, history);
  // A manual name is an override on the same inventory entry. Keep its
  // counts attached when a user gives a matched device a custom name.
  const candidates = networksFor(r.channel, history)
    .flatMap((src) => saved[src]?.devices || [])
    .filter((d) => d.name === manual);
  const device =
    candidates.length === 1 ? candidates[0] : automaticMatch(r, pans, history)?.device;
  return { name: manual, tag: "Label", device };
}
function automaticMatch(r, pans, history) {
  const [pan, short] = r.id.split("/");
  const prior = history ? undefined : identities.get(senderKey(r));
  if (r.channel && (r.meta === "" || prior === "")) return null;
  const direct = r.channel && (radioId(r.meta, 16) || radioId(short, 16));
  if (direct && prior && direct !== prior) return null;
  const ieee = r.channel && (direct || prior);
  const exact = [],
    possible = [];
  for (const src of networksFor(r.channel, history)) {
    const net = saved[src];
    if (!net || (r.channel && net.pan && net.pan !== pan)) continue;
    for (const device of net.devices || []) {
      if (!r.channel) {
        if (device.mac === r.id)
          exact.push({ name: device.name, device, src, tag: r.band === "classic" ? "Bluetooth Classic address" : "BLE address" });
      } else if (ieee && device.ieee) {
        if (device.ieee === ieee)
          exact.push({
            name: device.name,
            device,
            src,
            tag: direct ? "IEEE address" : "Recent IEEE",
          });
      } else if (short?.length === 4 && device.nwk === short) {
        if (pans.has(src) && pans.get(src) !== pan) continue;
        possible.push({
          name: device.name,
          device,
          src,
          tag: net.pan
            ? "PAN + NWK"
            : pans.get(src)
              ? "Inferred PAN + NWK"
              : "Possible match",
        });
      }
    }
  }
  if (exact.length === 1) return exact[0];
  if (!exact.length && possible.length === 1) return possible[0];
  if (!r.channel && (r.meta || prior))
    return { name: r.meta || prior, tag: "Advertised name" };
  return null;
}
const isMatched = (label) =>
  !!label?.device && !["Possible match", "Label"].includes(label.tag);
// The inventory stays in this browser. Distinguish a receiver that has
// only seen a short address from an IEEE missing a unique inventory match.
function missingNames(rows, channel, pan) {
  let short = 0,
    ieee = 0,
    conflict = 0;
  for (const r of rows) {
    if (
      r.status !== "home" ||
      r.channel !== channel ||
      !r.id.startsWith(pan + "/")
    )
      continue;
    const prior = identities.get(senderKey(r));
    if (prior === "" || r.meta === "") conflict++;
    else if (r.meta || prior || r.id.split("/")[1].length === 16) ieee++;
    else short++;
  }
  const details = [
    short && `${short} short address${short === 1 ? "" : "es"} only`,
    ieee && `${ieee} unmatched IEEE`,
    conflict && `${conflict} conflicting`,
  ].filter(Boolean);
  return details.length
    ? `<small>Unnamed · ${details.join(" · ")}</small>`
    : "";
}
function showMatching(rows, pans) {
  if (demo || streamer) return;
  const stats = sources
    .map((src) => {
      const list = saved[src]?.devices || [];
      const ready = list.filter((d) => d.mac || d.nwk || d.ieee).length;
      const linked = new Set(
        rows
          .filter((r) => r.label?.src === src && isMatched(r.label))
          .map((r) => r.label.device),
      ).size;
      const tentative = rows.filter(
        (r) => r.label?.src === src && !isMatched(r.label),
      ).length;
      const ch = networkChannel(src);
      const expected = counts.networks?.[src];
      const note =
        expected && ch !== expected
          ? `Check channel · receiver uses ${expected}`
          : !list.length
            ? "No import in this browser"
            : !ready
              ? "Missing addresses · import names below"
              : `${ready} of ${list.length} have addresses${tentative ? ` · ${tentative} possible` : ""}`;
      const pan = pans.get(src);
      const evidence = !zigbeeSources.includes(src)
        ? ""
        : `<small>${pan ? (saved[src]?.pan ? "Saved" : "Inferred") + " PAN " + esc(pan) : pan === null ? "Conflicting networks" : "Network unverified"}</small>`;
      const missing = pan ? missingNames(rows, ch, pan) : "";
      return `<div><strong>${src}${ch ? ` · Ch ${esc(ch)}` : ""}</strong><b>${linked} matched</b><small>${esc(note)}</small>${evidence}${missing}</div>`;
    })
    .join("");
  if ($("matchStats").innerHTML !== stats) $("matchStats").innerHTML = stats;
}
function openMatching() {
  changePage("devices");
  const group = $(this?.id === "matchLive" ? "liveGroup" : "senderGroup").value;
  const wifi = isWifiFilter(group);
  $("zhaExport").open = !wifi;
  $("wifiExport").open = wifi;
  $("matching").scrollIntoView({ block: "start" });
}
$("matchLive").onclick = openMatching;
$("matchDevices").onclick = openMatching;
const rate = (r) => (1000 * r.count) / r.ms;
const seconds = (ms) => (ms / 1000).toFixed(1).replace(/\.0$/, "") + " s";
// ESB endpoints share one pipe address. These are roles on the monitored
// link, separate from SDR identities, address matching and manual labels.
function audioRows(a) {
  if (!a) return [];
  return [
    {
      audio: "tx",
      name: "Wireless audio transmitter",
      count: a.tx,
      last: a.at,
      unit: "packets",
    },
    {
      audio: "rx",
      name: "Wireless audio receiver",
      count: a.ack,
      last: a.last_ack,
      unit: "ACKs received by TX",
    },
  ].map((r) => ({ ...r, ms: a.ms, status: "known", fresh: a.fresh }));
}
function audioRow(r, speed) {
  const detail = r.fresh ? "ESB telemetry" : "ESB telemetry · stale";
  return `<button type="button" class="rank sender audioSender" data-audio="${r.audio}">
    <span><b>${r.name}</b><small><em data-status="known">${detail}</em> · ${r.unit}</small></span>
    ${speed}
    <span><b>${r.count.toLocaleString("en-GB")}</b><small>${r.audio === "tx" ? "packets" : "ACKs"}</small></span>
    <span>${r.last ? clock(r.last) : "None"}<small>${seconds(r.ms)} tracked</small></span>
  </button>`;
}
function drawTalkers() {
  const d = counts;
  if (!d) return;
  drawClassicDiscovery(d);
  const cov = d.coverage;
  const groups = Object.keys(cov)
    .map(Number)
    .filter(
      (fc) =>
        fc % 5 === 0 &&
        fc >= 2405 &&
        (fc !== 2480 ||
          d.channels?.includes(26) ||
          d.senders.some((r) => !r.wifi && r.channel === 26)),
    )
    .map((fc) => 11 + (fc - 2405) / 5);
  const filter = $("senderGroup");
  const hasAudio = !!(d.audio_configured || d.audio);
  const groupOptions = JSON.stringify([
    hasAudio,
    groups.map((ch) => [ch, groupTitle(ch)]),
  ]);
  if (filter.dataset.groups !== groupOptions) {
    const old = filter.value;
    for (const option of filter.querySelectorAll("[data-dynamic]"))
      option.remove();
    const addOption = (name, value) => {
      const option = new Option(name, value);
      option.dataset.dynamic = "";
      filter.add(option);
    };
    if (hasAudio) addOption("Wireless audio", "audio");
    for (const ch of groups) addOption(groupTitle(ch), ch);
    filter.value = [...filter.options].some((o) => o.value === old)
      ? old
      : "all";
    filter.dataset.groups = groupOptions;
  }
  const chosen = filter.value;
  $("listener").textContent = d.radios
    ? d.radios
        .map(
          (r, i) =>
            listenerStatus(r, i) +
            " · " +
            seconds(d.sampled?.[i] || 0) +
            " sampled" +
            (r.phase_pairs ? ` · ${r.phase_pairs} paired visits` : "") +
            (r.pair_fallbacks ? ` · ${r.pair_fallbacks} pair fallbacks` : "") +
            (r.phase_retries ? ` · ${r.phase_retries} phase retries` : ""),
        )
        .join("   /   ")
    : !d.receiver
      ? hasAudio
        ? "Wireless audio · transmitter telemetry"
        : "Frame counting requires a phase-capable receiver."
      : listenerName(d.receiver) +
        " · " +
        (d.tuning
          ? "Listening at " + d.tuning + " MHz"
          : d.latest
            ? "Last sample " + dateTime(d.latest)
            : "Waiting for the first full sweep") +
        (d.error
          ? streamer
            ? " · Listener unavailable"
            : " · " + d.error
          : "");
  const cards = groups.map((ch) => [
    ch,
    ch === 26 ? (d.channel26_ms ?? cov[2480]) : cov[center(ch)],
  ]);
  const bt = d.bluetooth;
  $("bluetoothStats").hidden = !bt || !Object.keys(bt).length;
  if (!$("bluetoothStats").hidden) {
    for (const band of ["classic", "ble"])
      $(band + "Stats").textContent = bluetoothSummary(band, bt);
  }
  const bleTime = d.ble_ms ?? [2402, 2426, 2480].reduce((n, k) => n + (cov[k] || 0), 0);
  if (bleTime) cards.push([0, bleTime]);
  const classicTime = Object.values(bt || {}).reduce((n, w) => n + w.ms, 0);
  if (classicTime) cards.push(["classic", classicTime]);
  let cardMarkup =
    cards
      .map(([ch, ms]) => {
        const key = ch || "ble";
        const rows = d.senders.filter((r) => inGroup(r, String(key)));
        const title = ch === "classic" ? "Bluetooth Classic" : groupTitle(ch);
        return `<button data-group="${key}" aria-pressed="${String(key) === chosen}"><b>${esc(title)}</b><strong>${rows.length} <span>sender${rows.length === 1 ? "" : "s"}</span></strong><small>${rows.reduce((n, r) => n + r.count, 0)} frames · ${seconds(ms)} sampled</small></button>`;
      })
      .join("") +
    (hasAudio
      ? `<button data-group="audio" aria-pressed="${chosen === "audio"}"><b>Wireless audio</b><strong>${d.audio ? ((100 * d.audio.ack) / d.audio.tx).toFixed(1) + "% <span>ACKed</span>" : "—"}</strong><small>${d.audio ? (d.audio.fresh ? "TX + RX" : "Stale") + " · " + seconds(d.audio.ms) + " tracked" : "Waiting for TX counters"}</small></button>`
      : "");
  if (d.wifi) {
    const wifiRows = d.senders.filter((r) => r.wifi);
    const apCount = wifiRows.filter((r) => r.wifi === "ap").length;
    const coverage = Object.entries(d.wifi.coverage);
    cardMarkup += `<button data-group="wifi" aria-pressed="${chosen === "wifi"}"><b>Wi-Fi · 2.4 GHz</b><strong>${apCount} <span>APs</span> ${wifiRows.length - apCount} <span>clients</span></strong><small>${coverage.length ? seconds(coverage.reduce((n, [, ms]) => n + ms, 0)) + " sampled" : "Waiting for samples"}</small></button>`;
  }
  refreshButtons($("coverageStats"), cardMarkup);
  matchedRows = new Map();
  const pans = observedPans();
  const labelled = d.senders.map((r) => describeSender(r, pans));
  showMatching(labelled, pans);
  renderNetworks(labelled, chosen);
  for (const row of labelled) {
    const device =
      row.label?.device || (row.label?.tag === "Label" ? senderKey(row) : null);
    if (!device) continue;
    if (!matchedRows.has(device)) matchedRows.set(device, []);
    matchedRows.get(device).push(row);
  }
  const dataOnly = chosen === "wifiData";
  $("rankRate").textContent = dataOnly ? "Data / s" : "Rate / s";
  $("rankCount").textContent = dataOnly ? "Data" : "Count";
  const filtered = labelled
    .filter((r) => inGroup(r, chosen))
    .map((r) => (dataOnly ? { ...r, count: r.data } : r));
  if (["all", "known", "audio"].includes(chosen))
    filtered.push(...audioRows(d.audio));
  const list = filterStatus("rankStatus", filtered).sort(
    (a, b) => rate(b) - rate(a) || b.count - a.count || b.last - a.last,
  );
  const missing = sources.filter(
    (k) =>
      saved[k]?.devices?.length &&
      !saved[k].devices.some((x) => x.nwk || x.mac || x.ieee),
  );
  $("senderInfo").textContent = streamer
    ? "Streamer mode · Select a masked address to reveal it for up to 10 seconds."
    : "Sorted by rate per second. Select an SDR sender to label it." +
      (missing.length
        ? " Saved without addresses · " +
          missing.join(", ") +
          ". See matching help below."
        : "");
  if (chosen === "thread")
    $("senderInfo").textContent = threadNotice(pans) || "Senders matching the saved Thread channel and PAN ID.";
  if (matterLabels[chosen])
    $("senderInfo").textContent = filtered.length
      ? "All sampled traffic from tagged devices, including non-Matter traffic."
      : subsetNotice(chosen, pans);
  if (d.wifi && isWifiFilter(chosen)) {
    const coverage = Object.entries(d.wifi.coverage)
      .map(([ch, ms]) => "Ch " + ch + " · " + seconds(ms))
      .join(" / ");
    const timing = coverage
      ? "Wi-Fi listening time · " +
        coverage +
        (dataOnly
          ? ". Rates and counts exclude beacons. Last seen and windows include all frames."
          : ". Rates include beacons and retries.")
      : "Waiting for Wi-Fi samples.";
    if (chosen === "matterWifi") $("senderInfo").textContent += " " + timing;
    else $("senderInfo").textContent = timing;
    if (d.wifi.dropped)
      $("senderInfo").textContent += " Omitted frames · " + d.wifi.dropped;
  }
  if (list.some((r) => r.audio))
    $("senderInfo").textContent +=
      " Audio uses transmitter counters. Select either row for link details.";
  const max = (list.length && rate(list[0])) || 1;
  const html =
    list
      .map((r) => {
        const v = rate(r);
        const speed = `<span class="speed"><b>${v === 0 ? "0" : v < 0.01 ? v.toPrecision(2) : v.toFixed(2)}</b><span class="meter"><i style="width:${(v / max) * 100}%"></i></span></span>`;
        if (r.audio) return audioRow(r, speed);
        const id = streamer
          ? streamerTitle(r, r.label)
          : displayId(r) +
            (r.channel && r.meta
              ? " · " + r.meta
              : r.meta === ""
                ? " · Conflicting addresses"
                : "");
        const tag = streamer ? "div" : "button";
        const title = streamer
          ? maskedTitle(id, "rank", rowKey(r), radioAddress(r))
          : `<b>${esc(r.label?.name || wifiCaption(r) || id)}</b>`;
        return `<${tag} class="rank sender" data-label="${esc(rowKey(r))}">
 <span>${title}${wifiSummary(r)}<small>${senderDetails(r)}</small>${(r.label || wifiCaption(r)) && !streamer ? `<small>${esc(id)}</small>` : ""}</span>
 ${speed}
 <span><b>${r.count}</b><small>${r.windows} window${r.windows === 1 ? "" : "s"}</small></span>
 <span>${clock(r.last)}<small>${seconds(r.ms)} sampled</small></span></${tag}>`;
      })
      .join("") ||
    (chosen === "audio" && !d.audio
      ? '<div class="hint">No transmitter counter samples in this period. Check the DK console log.</div>'
      : '<div class="hint">No verified senders in this selection yet.</div>');
  refreshButtons($("ranking"), html);
  showInventory();
}
function refreshTalkers() {
  if (Date.now() < nextReport) return;
  nextReport = Date.now() + 5000;
  const seq = ++reportSeq;
  api("talkers", { minutes: $("period").value })
    .then((d) => {
      if (seq !== reportSeq) return;
      remember(d.senders);
      counts = d;
      drawTalkers();
      showDevices();
    })
    .catch((e) => {
      if (seq === reportSeq)
        $("listener").textContent = "Counts unavailable · " + e.message;
    });
}
$("bluetoothStats").onclick = (e) => {
  const button = e.target.closest("[data-protocol]");
  if (!button) return;
  $("protocol").value = button.dataset.protocol;
  changePage("channels");
};
$("period").onchange = () => {
  nextReport = 0;
  refreshTalkers();
};
$("senderGroup").onchange = drawTalkers;
$("coverageStats").onclick = (e) => {
  const key = e.target.closest("button")?.dataset.group;
  if (key) {
    $("senderGroup").value = $("senderGroup").value === key ? "all" : key;
    drawTalkers();
  }
};
$("liveRows").onclick = $("ranking").onclick = (e) => {
  if (e.target.closest("[data-audio]")) {
    if (page !== "devices") changePage("devices");
    $("audioPanel").focus({ preventScroll: true });
    $("audioPanel").scrollIntoView({ block: "center" });
    return;
  }
  if (streamer) return;
  const key = e.target.closest("[data-label]")?.dataset.label;
  const r = (
    e.currentTarget === $("liveRows") ? progress : counts
  )?.senders.find((x) => senderKey(x) === key);
  if (r) openSender(r);
};
function openSender(r, history) {
  const key = senderKey(r);
  selectedSender = key;
  $("senderHeading").textContent =
    r.wifi === "ap" ? "Wi-Fi access point" : "Name this sender";
  showApClients(r.wifi === "ap" ? r.id : null);
  const pans = observedPans(history);
  const sender = describeSender(r, pans, history);
  const threadPaused = onThreadPan(r) && !pans.has("Thread");
  $("senderId").textContent =
    (r.wifi === "ap" && sender.label?.name ? sender.label.name + " · " : "") +
    sender.group +
    " · " +
    displayId(r) +
    (wifiCaption(r) ? " · " + wifiCaption(r) : "") +
    (r.channel && r.meta
      ? " · IEEE " + r.meta
      : !history && r.channel && identities.get(key)
        ? " · Recent IEEE " + identities.get(key)
        : "");
  $("deviceOptions").replaceChildren();
  for (const k of r.wifi || onThreadPan(r) ? [] : networksFor(r.channel, history)) {
    for (const d of saved[k]?.devices || [])
      $("deviceOptions").append(new Option(d.model, d.name));
  }
  const { label, status, inferred } = sender;
  const reason =
    threadPaused ? threadNotice(pans, history)
    : status === "other" && !r.wifi
      ? "This network ID differs from your saved or inferred networks on this channel."
      : !r.wifi && r.channel && status === "unverified"
        ? "Network unverified. Check Zigbee and Thread network IDs under Known devices."
        : inferred
          ? "Network inferred from saved devices heard on this channel."
          : "";
  $("associationReason").textContent = [
    reason,
    linkCaption(sender.link),
    sender.wifi === "client" && !sender.link
      ? remoteRoaming?.discover
        ? "No AP link recorded. Waiting for a discovery receiver to hear a client uplink."
        : "No AP link recorded."
      : "",
    (threadPaused || status === "other") && !label ? "" : associationReason(sender, label, history),
  ]
    .filter(Boolean)
    .join(" ");
  const tagged = !!profile.matter?.[key];
  $("matterField").hidden = !tagged && !sender.thread && r.wifi !== "client";
  $("matterLabel").textContent = r.wifi === "client" ? matterLabels.matterWifi
    : sender.thread ? matterLabels.matterThread
    : threadPaused ? "Matter over Thread (matching paused)" : "Matter over Thread (inactive network match)";
  $("matterTag").checked = $("matterTag").defaultChecked = tagged;
  $("matterShort").hidden = !sender.thread || !/\/[0-9A-F]{4}$/.test(r.id);
  $("newName").value = $("newName").defaultValue = label?.name || "";
  $("forgetLabel").disabled = !labels[key];
  $("labelSender").showModal();
  if (r.wifi === "ap") {
    $("cancelLabel").focus();
    $("labelSender").scrollTop = 0;
  } else $("newName").select();
}
function storeLabel(name) {
  const patch = {};
  const tag = $("matterTag");
  if (!$("matterField").hidden && tag.checked !== tag.defaultChecked) {
    const matter = { ...profile.matter };
    if (tag.checked) matter[selectedSender] = true;
    else delete matter[selectedSender];
    patch.matter = Object.keys(matter).length ? matter : undefined;
  }
  // A tag-only edit must not pin an imported name as a manual override.
  if (!("matter" in patch) || name !== $("newName").defaultValue) {
    patch.overrides = { ...labels };
    if (name) patch.overrides[selectedSender] = name;
    else delete patch.overrides[selectedSender];
  }
  try {
    updateProfile(patch);
  } catch {
    $("senderId").textContent =
      "Could not save this label. Check browser storage.";
    return;
  }
  $("labelSender").close();
  if (page === "monitor") {
    document.activeElement.blur();
    paintNow();
  }
  if (page === "airtime") airtime.draw();
  drawTalkers();
}
$("labelForm").onsubmit = (e) => {
  e.preventDefault();
  storeLabel($("newName").value.trim());
};
$("cancelLabel").onclick = () => $("labelSender").close();
$("forgetLabel").onclick = () => storeLabel("");

function parseNetwork(src, data) {
  const zha = src === "ZHA",
    root = data?.data ?? data ?? {};
  if (src === "Bluetooth") {
    const histories = [
      root.manager?.all_history,
      root.manager?.connectable_history,
    ].filter(Array.isArray);
    const history = histories.length
      ? histories.flat()
      : Array.isArray(root.devices)
        ? root.devices
        : null;
    if (!Array.isArray(history))
      throw Error("Choose Home Assistant Bluetooth integration diagnostics.");
    const seen = new Set(),
      devices = [];
    for (const x of history) {
      if (typeof x?.name !== "string" || !x.name.trim() || x.name === x.address)
        continue;
      const mac = radioId(x.address ?? x.mac, 12);
      if (mac && (seen.has(mac) || radioId(x.name, 12) === mac)) continue;
      if (mac) seen.add(mac);
      devices.push({
        name: x.name.trim().slice(0, 120),
        model: "BLE snapshot",
        mac,
      });
    }
    if (!devices.length || devices.length > 2000)
      throw Error("Expected 1–2,000 named Bluetooth devices.");
    return { devices };
  }
  let entries = root.devices ?? (Array.isArray(root) ? root : null);
  if (entries && typeof entries === "object" && !Array.isArray(entries))
    entries = Object.values(entries);
  if (!Array.isArray(entries)) throw Error("Expected a device list.");
  const devices = [];
  const shortAddresses = new Map();
  for (const [addr, short] of Object.entries(
    root.application_state?.network_info?.nwk_addresses || {},
  )) {
    const ieee = radioId(addr, 16),
      nwk = hexId(short);
    if (ieee && nwk) shortAddresses.set(ieee, nwk);
  }
  for (const x of entries) {
    if (
      !x ||
      typeof x !== "object" ||
      /coordinator/i.test(x.type || x.logical_type || "")
    )
      continue;
    const model = zha
      ? [x.manufacturer, x.model].filter(Boolean).join(" ")
      : [x.definition?.vendor, x.definition?.model || x.model_id]
          .filter(Boolean)
          .join(" ");
    const name =
      x.friendly_name || x.name_by_user || x.name || (zha ? model : "");
    if (typeof name !== "string" || !name.trim()) continue;
    devices.push({
      name: name.slice(0, 120),
      nwk: hexId(x.network_address ?? x.networkAddress ?? x.nwk),
      ieee: radioId(x.ieee_address ?? x.ieeeAddr ?? x.ieee, 16),
      model: model === name ? "" : model.slice(0, 120),
    });
  }
  if (!devices.length || devices.length > 2000)
    throw Error("Expected 1–2,000 devices with names or models.");
  for (const d of devices) if (d.ieee) d.nwk ??= shortAddresses.get(d.ieee);
  return {
    devices,
    ...(shortAddresses.size
      ? { shortAddresses: Object.fromEntries(shortAddresses) }
      : {}),
    pan: hexId(
      root.application_state?.network_info?.pan_id ?? root.network?.pan_id,
    ),
    channel:
      channelNumber(
        root.application_state?.network_info?.channel ??
          root.network?.channel ??
          root.channel,
      ) ??
      saved[src]?.channel ??
      null,
  };
}
// Merge by stable radio address. Keep the network metadata and short
// addresses from the bridge export when adding Home Assistant names.
function registryImport(data) {
  if (!Array.isArray(data?.devices))
    throw Error("Expected the rendered device list.");
  const incoming = new Map();
  for (const row of data.devices) {
    const src = row?.source ?? "ZHA";
    if (
      !sources.includes(src) ||
      src === "UniFi" ||
      typeof row?.name !== "string" ||
      !row.name.trim()
    )
      continue;
    const field = src === "Bluetooth" ? "mac" : "ieee";
    const address = radioId(
      row.address ?? row[field],
      field === "mac" ? 12 : 16,
    );
    if (!address) continue;
    if (!incoming.has(src)) incoming.set(src, new Map());
    const group = incoming.get(src);
    const name = row.name.trim().slice(0, 120);
    if (group.has(address) && group.get(address).name !== name)
      throw Error(
        `Conflicting ${src} names for one address. Check the export.`,
      );
    group.set(address, {
      name,
      [field]: address,
      model: typeof row.model === "string" ? row.model.slice(0, 120) : "",
    });
  }
  if (!incoming.size)
    throw Error(
      "No usable addresses. Paste the rendered Home Assistant template result.",
    );
  const next = { ...saved },
    summary = [];
  for (const [src, group] of incoming) {
    next[src] = Profiles.merge(saved[src], {
      devices: [...group.values()].map((d) => ({ ...d, registry: true })),
    });
    summary.push(`${group.size} ${src}`);
  }
  commitNetworks(next);
  return summary.join(" · ") + " saved";
}
$("haTemplate").onclick = (e) => e.target.select();
$("haImport").onclick = () => {
  try {
    $("haMessage").textContent = registryImport(
      JSON.parse($("haResult").value),
    );
    $("haResult").value = "";
  } catch (err) {
    $("haMessage").textContent =
      err instanceof SyntaxError
        ? "Paste the rendered JSON result."
        : err.message;
  }
};
function commitNetworks(next) {
  try {
    updateProfile({ networks: next });
  } catch {
    throw Error("Unable to save in this browser.");
  }
  // The profile can be saved before the collector's first status response.
  if (!info) return showInventory();
  showDevices();
  drawTalkers();
  showSignals();
}
async function saveNetwork(src, data, suffix = "") {
  try {
    if (src === "UniFi" && !data &&
        !(await stopRoaming("Clear the UniFi import and stop Wi-Fi tracking"))) return;
    commitNetworks({ ...saved, [src]: data });
    if ($("panSettings").open) loadPanFields(true);
    $("importStatus").textContent = data?.devices?.length
      ? `${src} · ${data.devices.length} saved in this browser` + suffix
      : "";
  } catch (err) {
    $("importStatus").textContent = err.message;
  }
}
$("importPanel").hidden = demo || streamer;
for (const src of sources) {
  const el = document.createElement("div");
  el.className = "network";
  el.innerHTML = `<strong>${src}</strong><select id="channel${src}" aria-label="${src} channel"><option value="">No channel</option></select><button id="inspect${src}"></button><button class="upload">Import JSON</button><button class="clear">Clear</button>`;
  $("networks").append(el);
  const select = el.querySelector("select");
  select.hidden = !zigbeeSources.includes(src);
  if (src === "UniFi") {
    el.querySelector(".upload").textContent = "Import CSV / JSON";
    el.querySelector(".clear").setAttribute("aria-describedby", "unifiRetention");
  }
  for (let n = 11; n <= 26; n++) select.add(new Option("Ch " + n, n));
  select.onchange = () =>
    saveNetwork(src, { ...saved[src], channel: channelNumber(select.value) });
  el.querySelector(".clear").onclick = () => saveNetwork(src, null);
  el.querySelector(".upload").onclick = () => {
    importSource = src;
    $("deviceFile").accept =
      src === "UniFi"
        ? ".csv,.tsv,text/csv,.json,application/json"
        : ".json,application/json";
    $("deviceFile").click();
  };
}

const wifiPaste = $("wifiPaste");
const wifiReview = $("wifiReview");
function mergeUniFi(devices, incoming = {}) {
  const net = Profiles.merge(saved.UniFi, { devices });
  const links = { ...net.links };
  for (const d of devices) {
    const next = d.role === "client" && incoming[d.mac];
    if (next && (!links[d.mac] || next.at >= links[d.mac].at))
      links[d.mac] = next;
  }
  return Object.keys(links).length ? { ...net, links } : net;
}
// Device consoles are often used from a plain HTTP LAN dashboard, where
// the async clipboard API is unavailable. Keep manual selection available.
$("apCommand").onclick = (e) => e.target.select();
$("apCopy").onclick = async () => {
  const command = $("apCommand");
  let copied = false;
  try {
    await navigator.clipboard.writeText(command.value);
    copied = true;
  } catch {
    command.focus();
    command.select();
    copied = document.execCommand?.("copy");
  }
  $("apCopyStatus").textContent = copied
    ? "Command copied"
    : "Command selected. Use your device’s Copy action.";
};

function selectedRadios() {
  if (demo || streamer || !$("apName").value.trim()) return [];
  return [...$("apReview").querySelectorAll("input:checked:enabled")].map(
    (input) => ({ role: "ap", mac: input.value, name: $("apName").value.trim() }),
  );
}
function updateRadioSelection() {
  const count = selectedRadios().length;
  $("apSave").disabled = !count;
  $("apSave").textContent = count
    ? `Save ${count} BSSID${count === 1 ? "" : "s"}`
    : "Save access point";
}
function previewRadios() {
  const review = $("apReview");
  const message = $("apMessage");
  review.replaceChildren();
  message.textContent = "";
  updateRadioSelection();
  if (demo || streamer || !$("apPaste").value.trim()) return;
  try {
    const { rows, skipped } = UniFi.accessPoints($("apPaste").value);
    const fragment = document.createDocumentFragment();
    let hasSaved = false;
    for (const { ssid, mac, channel, issue } of rows) {
      const old = UniFi.find(saved.UniFi?.devices, "ap-" + mac);
      if (old) hasSaved = true;
      const line = document.createElement("label");
      const select = document.createElement("input");
      select.type = "checkbox";
      select.value = mac;
      select.disabled = !!issue;
      select.checked = !issue && !old;
      const title = document.createElement("strong");
      title.textContent = ssid || "Hidden network";
      const address = document.createElement("code");
      address.textContent = mac;
      const state = document.createElement("span");
      state.textContent = issue || (old ? "Saved as " + old.name : "Ch " + channel);
      line.append(select, title, address, state);
      fragment.append(line);
    }
    review.append(fragment);
    message.textContent = [
      skipped ? skipped + " incomplete or other-band entries skipped." : "",
      hasSaved
        ? "Select a saved address only if you want to update its name."
        : "",
    ].filter(Boolean).join(" ");
    updateRadioSelection();
  } catch (err) {
    message.textContent = err.message;
  }
}
$("apName").oninput = updateRadioSelection;
$("apPaste").oninput = previewRadios;
$("apReview").onchange = updateRadioSelection;
$("apReset").onclick = () => {
  $("apPaste").value = "";
  previewRadios();
};
$("apSave").onclick = () => {
  const devices = selectedRadios();
  if (!devices.length) return;
  try {
    commitNetworks({ ...saved, UniFi: mergeUniFi(devices) });
    $("apPaste").value = $("apName").value = "";
    previewRadios();
    $("apMessage").textContent =
      `${devices[0].name} saved · ${devices.length} BSSID${devices.length === 1 ? "" : "s"}`;
    $("apName").focus();
  } catch (err) {
    $("apMessage").textContent = err.message;
  }
};

let draftLinks = {},
  wifiDraft = [];
function selectedUniFi() {
  if (demo || streamer) return [];
  return wifiDraft
    .filter((row) => row.name.trim())
    .map(({ mac, role, name }) => ({ mac, role, name: name.trim() }));
}
function updateUniFiSummary(skipped, incomplete) {
  const devices = selectedUniFi();
  const missing = wifiDraft.length - devices.length;
  $("wifiSave").disabled = $("wifiDownload").disabled = !devices.length;
  $("wifiPreview").textContent = [
    devices.length +
      " named " +
      (wifiDraft[0].role === "ap" ? "APs" : "clients"),
    missing ? missing + " unnamed" : "",
    skipped ? skipped + " skipped" : "",
    incomplete ? incomplete + " missing MAC" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
function previewUniFi() {
  const preview = $("wifiPreview");
  $("wifiSave").disabled = $("wifiDownload").disabled = true;
  preview.textContent = "";
  wifiReview.replaceChildren();
  draftLinks = {};
  wifiDraft = [];
  if (demo || streamer || !wifiPaste.value.trim()) return;
  try {
    const { devices, skipped, incomplete, links } = UniFi.clipboard(
      wifiPaste.value,
    );
    wifiDraft = devices;
    draftLinks = links || {};
    const fragment = document.createDocumentFragment();
    for (const [i, row] of devices.entries()) {
      const line = document.createElement("div");
      const mac = document.createElement("label");
      const name = document.createElement("input");
      name.type = "text";
      name.id = mac.htmlFor = "wifiName" + i;
      mac.textContent = row.mac;
      name.value = row.name;
      name.maxLength = 120;
      name.spellcheck = false;
      name.autocomplete = "off";
      name.placeholder = row.conflict
        ? "Conflicting names"
        : "Enter a name or skip";
      line.append(mac, name);
      if (row.options?.length) {
        const list = document.createElement("datalist");
        list.id = "wifiOptions" + i;
        for (const option of row.options)
          list.append(new Option(option, option));
        name.setAttribute("list", list.id);
        line.append(list);
      }
      name.oninput = () => {
        row.name = name.value;
        updateUniFiSummary(skipped, incomplete);
      };
      fragment.append(line);
    }
    wifiReview.append(fragment);
    wifiReview.scrollTop = 0;
    updateUniFiSummary(skipped, incomplete);
  } catch (err) {
    preview.textContent =
      err instanceof SyntaxError ? "Check the pasted columns." : err.message;
  }
}
wifiPaste.oninput = previewUniFi;
$("wifiReset").onclick = () => {
  wifiPaste.value = "";
  previewUniFi();
};
$("wifiSave").onclick = () => {
  const devices = selectedUniFi();
  if (!devices.length) return;
  try {
    const net = mergeUniFi(devices, draftLinks);
    commitNetworks({ ...saved, UniFi: net });
    wifiPaste.value = "";
    previewUniFi();
    $("wifiPreview").textContent =
      devices.length + " imported · " + net.devices.length + " saved in UniFi";
    $("importStatus").textContent = "";
  } catch (err) {
    $("wifiPreview").textContent = err.message;
  }
};
$("wifiDownload").onclick = () => {
  const devices = selectedUniFi();
  if (!devices.length) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(
    new Blob([UniFi.download(devices)], {
      type: "text/csv;charset=utf-8",
    }),
  );
  a.download =
    "unifi-" + (devices[0].role === "ap" ? "aps" : "clients") + ".csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
function drawMatterTags() {
  if (streamer || demo) return;
  const keys = Object.keys(profile.matter || {});
  $("matterSettings").hidden = !keys.length;
  $("matterList").innerHTML = keys.map((key) => {
    const [prefix, address] = key.split("-");
    const wifi = prefix === "client";
    const name = labels[key] || (wifi && UniFi.find(saved.UniFi?.devices, key)?.name);
    const transport = wifi ? "Wi-Fi" : "Thread · Ch " + esc(prefix);
    const inactive = !wifi && !tagOnSavedThread(key) ? " · Inactive" : "";
    return `<div>${name ? `<b>${esc(name)}</b> · ` : ""}${transport} · ${esc(address)}${inactive}
      <button type="button" data-untag="${esc(key)}">Remove tag</button></div>`;
  }).join("");
}
$("matterList").onclick = (event) => {
  const key = event.target.dataset.untag;
  if (streamer || demo || !key || !profile.matter?.[key]) return;
  const matter = { ...profile.matter };
  delete matter[key];
  try {
    updateProfile({ matter: Object.keys(matter).length ? matter : undefined });
  } catch {
    $("importStatus").textContent = "Could not remove tag. Check browser storage.";
    return;
  }
  drawTalkers();
};
drawMatterTags();
function loadPanFields(preserveEdits = false) {
  const channel = $("channelThread");
  for (const src of panSources) {
    const field = $("pan" + src);
    // Keep an in-progress Thread channel and PAN together across tab updates.
    if (preserveEdits && (field.value !== field.defaultValue ||
        (src === "Thread" && channel.value !== channel.dataset.saved))) continue;
    if (src === "Thread") {
      channel.value = saved.Thread?.channel || "";
      channel.dataset.saved = channel.value;
    }
    field.value = field.defaultValue = saved[src]?.pan || "";
  }
}
if (!streamer && !demo) loadPanFields();
// The queued toggle event can arrive after the first edit and erase it.
new MutationObserver(() => {
  if ($("panSettings").open && !streamer && !demo) {
    loadPanFields();
    $("panMessage").textContent = "";
  }
}).observe($("panSettings"), { attributeFilter: ["open"] });
$("panForm").onsubmit = (e) => {
  e.preventDefault();
  if (streamer || demo) return;
  const next = { ...saved };
  for (const src of panSources) {
    const field = $("pan" + src);
    if (field.value === field.defaultValue && src !== "Thread") continue;
    const pan = field.value.trim().replace(/^0x/i, "").toUpperCase();
    if (field.value.trim() && (!/^[0-9A-F]{4}$/.test(pan) || pan === "FFFF")) {
      $("panMessage").textContent =
        src + " needs four hexadecimal digits from 0000 to FFFE.";
      field.focus();
      return;
    }
    if (src === "Thread") {
      const channel = channelNumber($("channelThread").value);
      if (!!channel !== !!pan) {
        $("panMessage").textContent = "Enter both Thread channel and PAN ID, or clear both.";
        (channel ? field : $("channelThread")).focus();
        return;
      }
      if (channel) next.Thread = { channel, pan };
      else delete next.Thread;
    } else if (pan || next[src]?.pan) next[src] = { ...next[src], pan: pan || undefined };
  }
  try {
    commitNetworks(next);
    loadPanFields();
    if (info) summary();
    const notice = info && saved.Thread && threadNotice(observedPans());
    $("panMessage").textContent = "Network IDs saved in this browser." + (notice ? " " + notice : "");
  } catch (err) {
    $("panMessage").textContent = err.message;
  }
};
$("deviceFile").onchange = async (e) => {
  const file = e.target.files[0],
    src = importSource;
  if (!file) return;
  e.target.value = "";
  try {
    if (file.size > 32 * 1024 * 1024) throw Error("Choose a file under 32 MB.");
    if (src === "UniFi") {
      if (file.size > 4 * 1024 * 1024) throw Error("Choose a file under 4 MB.");
      const { devices, skipped, links } = UniFi.parse(await file.text());
      saveNetwork(
        src,
        mergeUniFi(devices, links),
        " · " +
          devices.length +
          " imported" +
          (skipped ? " · " + skipped + " skipped" : ""),
      );
      return;
    }
    const data = JSON.parse(await file.text());
    const parsed = parseNetwork(src, data);
    saveNetwork(src, Profiles.merge(saved[src], parsed));
  } catch (err) {
    $("importStatus").textContent =
      src +
      " · " +
      (err instanceof SyntaxError ? "Invalid JSON." : err.message);
  }
};
let matchedRows = new Map();
function deviceActivity(d) {
  if (!(counts?.radios?.length || counts?.receiver) || !d.original) return "";
  const rows = matchedRows.get(d.original) || [];
  const [row, other] = rows;
  const activity = (r) => r.count + " frames · " + rate(r).toFixed(2) + "/s";
  if (d.source === "Bluetooth" && rows.length === 2 && row.id === other.id &&
      (row.band === "classic") !== (other.band === "classic"))
    return rows.map((r) =>
      `<small>${r.band === "classic" ? "Bluetooth Classic" : "BLE"} · ${activity(r)}</small>`).join("");
  const status =
    other
      ? "Multiple address matches"
      : row
        ? (row.label.tag === "Possible match" ? "Possible · " : "") + activity(row)
        : d.nwk || d.mac || d.ieee || d.source === "Manual"
          ? "No matching sender"
          : "No saved address";
  return `<small>${status}</small>`;
}
function showInventory() {
  const devices = (feed.devices || [])
    .map((d) => ({ ...d }))
    .filter(
      (d) => d.source !== "Zigbee2MQTT" || !saved.Zigbee2MQTT?.devices?.length,
    );
  const names = new Map(),
    pans = observedPans();
  // Active senders require a direct match. For a quiet inventory entry
  // only, a unique recent IEEE can keep a manual rename on its device.
  const shared = new Map();
  for (const row of counts?.senders || [])
    if (onThreadPan(row)) shared.set(senderKey(row), row);
  for (const [key, name] of Object.entries(labels)) {
    const [channel, id] = key.split("-");
    const r = ["ap", "client"].includes(channel)
      ? { wifi: channel, id, channel: 0 }
      : channel === "classic" ? { band: "classic", channel: 0, id } : { channel: Number(channel), id };
    if (!shared.has(key) && onThreadPan(r)) r.meta = identities.get(key);
    const device = lookup(shared.get(key) || r, pans)?.device;
    if (device) names.set(device, name);
    else
      devices.push({
        name,
        model: displayId(r),
        role: r.wifi,
        address: radioAddress(r),
        shortId: id.split("/")[1],
        source: r.wifi
          ? r.wifi === "ap"
            ? "Wi-Fi AP"
            : "Wi-Fi client"
          : "Manual",
        original: key,
      });
  }
  for (const src of sources)
    for (const d of saved[src]?.devices || []) {
      devices.push({
        ...d,
        name: names.get(d) || d.name,
        model:
          src === "UniFi"
            ? (d.role === "ap" ? "AP · " : "Client · ") + d.mac
            : d.model,
        source: src,
        original: d,
      });
    }
  $("deviceCount").textContent = demo
    ? "Demo · imports disabled"
    : devices.length + " known · current inventory";
  $("inventoryView").hidden = !devices.length;
  const q = $("deviceSearch").value.trim().toLowerCase();
  if (streamer)
    for (const d of devices) {
      d.name = streamName(d.name, "Unnamed device", d.mac || d.ieee || d.address, d.nwk || d.shortId);
    }
  if (!streamer)
    for (const d of devices) {
      if (d.role === "client") d.connection = wifiLinks()?.[d.mac || d.address];
    }
  const markup =
    devices
      .filter((d) =>
        (streamer
          ? [d.name, d.source]
          : [
              d.name,
              d.original?.name,
              d.model,
              d.source,
              d.nwk,
              d.mac,
              d.ieee,
              linkCaption(d.connection),
              d.role === "ap" &&
                UniFi.clientsFor(wifiLinks(), d.mac || d.address)
                  ?.last.map(([mac]) => [clientTitle(mac), mac].join(" "))
                  .join(" "),
            ]
        )
          .join(" ")
          .toLowerCase()
          .includes(q),
      )
      .map((d) => {
        const source = `<span>${esc(d.source)}${deviceActivity(d)}</span>`;
        if (streamer) {
          const address = d.mac || d.ieee || d.nwk || d.address;
          return `<div>${maskedTitle(d.name, "inventory", d.source, address)}${source}</div>`;
        }
        const extra = esc(d.model || "") +
          (d.at ? ` · ${d.rssi} dBm · ${clock(d.at)}` : "");
        return `<div><b>${esc(d.name)}${d.role === "client" ? clientNetwork(d.connection) : d.role === "ap" ? apSummary(d.mac || d.address) : ""}</b><span>${extra}</span>${source}</div>`;
      })
      .join("") || "<div>No matches</div>";
  if ($("inventory").innerHTML !== markup)
    refreshMarkup($("inventory"), markup);
}
$("deviceSearch").oninput = showInventory;
function showDevices() {
  const a = link(),
    hops = a?.channels || [];
  $("audioState").textContent = a
    ? (a.acked ? "Linked" : "No ACKs") + " · " + clock(a.at)
    : paused
      ? "No snapshot"
      : feed.enabled
        ? "No fresh data"
        : "Not connected";
  $("audioState").className = a?.acked ? "on" : "sub";
  $("linkStats").hidden = !a;
  $("linkStats").innerHTML = a
    ? [
        ["ACKs / s", a.acked],
        ["Retries", a.retry.toFixed(1) + "%"],
        ["Lost / min", a.lost ?? "—"],
        ["RSSI", a.rssi == null ? "—" : a.rssi + " dBm"],
      ]
        .map(([k, v]) => `<div>${k}<b>${v}</b></div>`)
        .join("")
    : "";
  if (!$("hops").childElementCount)
    for (let fc = 2402; fc <= 2480; fc += 2) {
      const b = document.createElement("button");
      b.dataset.fc = fc;
      b.textContent = fc;
      $("hops").append(b);
    }
  $("hops").hidden = !hops.length;
  for (const b of $("hops").children) {
    const active = hops.includes(+b.dataset.fc);
    b.classList.toggle("used", active);
    b.title =
      b.dataset.fc + " MHz · " + (active ? "In hop map" : "Outside hop map");
  }
  const adv = [2402, 2426, 2480].flatMap((v, i) =>
    hops.includes(v) ? [37 + i] : [],
  );
  $("hopHint").textContent = !a
    ? paused
      ? "No audio telemetry recorded with this sweep."
      : "Waiting for the optional wireless-audio monitor."
    : (paused ? "Sweep completion" : "Transmitter") +
      " · " +
      (hops.length
        ? `${hops.length} of 40 frequencies in the hop map. Select MHz to inspect.${adv.length ? " Shares BLE advertising channel " + adv.join(", ") + "." : ""}`
        : "Hop map unavailable.");
  for (const src of sources) {
    const ch = networkChannel(src),
      select = $("channel" + src),
      b = $("inspect" + src);
    if (document.activeElement !== select) select.value = ch || "";
    b.hidden = !ch;
    b.dataset.fc = center(ch);
    b.dataset.range = "zigbee" + ch;
    b.textContent =
      center(ch) + " MHz" + (nearHop(center(ch)) ? " · audio overlap" : "");
    select.parentNode.querySelector(".clear").disabled = !saved[src];
  }
  $("feedHint").textContent = streamer
    ? "Names are visible. Select a masked address to reveal it for up to 10 seconds."
    : demo
      ? "Simulated audio and signals. Local imports and live feeds are hidden."
      : `MQTT · ${info.mqtt}. Saved devices and manual names share one profile. Back it up in Settings. Sender counts come directly from the radio.`;
  showInventory();
}
const kinds = {
  zigbee: channelNames.zigbee,
  ble: "Bluetooth LE",
  unknown: "Unknown",
};
const signalKey = (s) => [s.rx, s.kind, s.channel ?? Math.floor(s.peak / 4)].join(":");
function showSignals(followFocus = false) {
  const kind = $("kind").value;
  const list = report?.signals || [],
    times = report?.times || [];
  const filtered = list.filter(
    (s) => kind === "all" || (kind === "overlap" ? s.audio : s.kind === kind),
  );
  const types = Object.entries(kinds)
    .map(
      ([k, v]) =>
        `<button data-kind="${k}" aria-pressed="${kind === k}">${v}<b>${list.filter((s) => s.kind === k).length}</b></button>`,
    )
    .join("");
  refreshButtons($("types"), types);
  $("coverage").textContent = times.length
    ? `${times.length} sweeps · ${clock(times[0])} – ${clock(times.at(-1))} · Timed sweeps by receiver · ${report.coverage.map((r, i) => letter(i) + " " + r.timed + "/" + r.rows).join(" · ")}`
    : "Waiting for observations…";
  const focused = followFocus && document.activeElement.dataset.signal;
  if (focused) {
    const rank = filtered.findIndex((s) => signalKey(s) === focused);
    if (rank >= 0) offset = Math.floor(rank / 12) * 12;
  }
  if (report && offset >= filtered.length) offset = 0;
  const html =
    filtered
      .slice(offset, offset + 12)
      .map((s) => {
        const networks =
          s.kind === "zigbee"
            ? zigbeeSources.filter((src) => networkChannel(src) === s.channel)
            : [];
        return `<button class="signal" data-signal="${esc(signalKey(s))}" data-time="${s.t}" data-peak="${s.peak}">
 <span><b>${kinds[s.kind]}${s.channel ? " · Ch " + s.channel : ""}</b> ${networks.length ? " · " + networks.join(" + ") : ""}<small>${box(s.rx, name(s.rx))} · ${mhz(s.peak)} MHz · ${s.db > 0 ? "+" : ""}${s.db} dB</small></span>
 <span>${esc(s.why)}<small>${s.us ? `${s.bursts} bursts · strongest ${s.us} µs (+${s.rise} dB)` : "Peak only"}${s.audio ? " · " + s.audio + " overlaps" : ""}</small></span>
 <span><b>${s.hits} sweep${s.hits === 1 ? "" : "s"}</b><small>${clock(s.last)}</small></span></button>`;
      })
      .join("") ||
    '<div class="hint">No matching observations in this window.</div>';
  refreshButtons($("signals"), html);
  $("pagination").hidden = filtered.length <= 12;
  $("signalPage").textContent =
    `${offset + 1}–${Math.min(offset + 12, filtered.length)} of ${filtered.length}`;
  $("backSignals").disabled = !offset;
  $("moreSignals").disabled = offset + 12 >= filtered.length;
}
$("kind").onchange = () => {
  offset = 0;
  showSignals();
};
$("types").onclick = (e) => {
  const k = e.target.closest("button")?.dataset.kind;
  if (k) {
    $("kind").value = $("kind").value === k ? "all" : k;
    $("kind").onchange();
  }
};
$("backSignals").onclick = () => {
  offset = Math.max(0, offset - 12);
  showSignals();
};
$("moreSignals").onclick = () => {
  offset += 12;
  showSignals();
};
function clearSignals() {
  reportTime = null;
  report = null;
  showSignals();
}
function refreshDevices() {
  refreshTalkers();
  if (!fetching) {
    fetching = true;
    api("devices")
      .then((d) => {
        const changed =
          JSON.stringify(feed.devices) !== JSON.stringify(d.devices);
        feed = d;
        showDevices();
        if (changed) showSignals();
      })
      .catch((e) => {
        feed = {};
        showDevices();
        problem(e);
      })
      .finally(() => (fetching = false));
  }
  showDevices();
  const t = cur()?.t;
  if (t === reportTime) return;
  // Keep live results visible during a poll, but never show another
  // sweep's candidates when the user moves the playback cursor.
  if (paused || !t) clearSignals();
  if (!t || t === pendingTime) return;
  pendingTime = t;
  api("activity", { before: t })
    .then((d) => {
      if (t === cur()?.t) {
        reportTime = t;
        report = d;
        showSignals(!paused);
      }
    })
    .catch(problem)
    .finally(() => {
      if (pendingTime === t) pendingTime = null;
    });
}
// Sender count, wrapped labels and panel layout can change without a window resize.
new ResizeObserver(drawSenderPlots).observe($("liveRows"));
const plotObserver = new ResizeObserver(() => draw());
plotObserver.observe($("spectrum"));
plotObserver.observe($("waterfall"));
const topology = createTopology();
const airtime = createAirtime();
function openPage() {
  const target = location.hash.slice(1);
  changePage(["devices", "topology", "airtime"].includes(target) ? target : "monitor");
}
window.addEventListener("hashchange", openPage);
openPage();
tick();
