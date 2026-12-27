//! The service owns the inventory and the last two observed APs per client.
//! No links in shared SSE events, general sender reports or application logs.
use super::*;
use axum::http::HeaderMap;

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Enrollment {
    session: String,
    clients: Vec<String>,
    aps: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    discover: Option<bool>,
}

fn addresses(ids: &[String], bytes: &mut Vec<u8>) -> Result<()> {
    ensure!(
        ids.windows(2).all(|p| p[0] < p[1]),
        "Expected a unique sorted inventory"
    );
    for id in ids {
        ensure!(id.len() == 17 && id.is_ascii(), "Invalid radio address");
        let start = bytes.len();
        for octet in id.split(':') {
            ensure!(
                octet.len() == 2
                    && octet
                        .bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_lowercase()),
                "Invalid octet"
            );
            bytes.push(u8::from_str_radix(octet, 16)?);
        }
        ensure!(
            bytes.len() == start + 6
                && bytes[start] & 1 == 0
                && bytes[start..].iter().any(|v| *v != 0),
            "Invalid address"
        );
    }
    Ok(())
}

pub struct Scope {
    ids: Enrollment,
    bytes: Vec<u8>,
}
impl Scope {
    fn new(ids: Enrollment) -> Result<Self> {
        ensure!(
            ids.clients.len() <= 512 && ids.aps.len() <= 64,
            "Invalid inventory size"
        );
        let mut bytes = Vec::new();
        addresses(&ids.clients, &mut bytes)?;
        addresses(&ids.aps, &mut bytes)?;
        Ok(Self { ids, bytes })
    }
    pub(super) fn discovery_enabled(&self) -> bool {
        // The server's explicit receiver opt-in is required independently.
        self.ids.discover.unwrap_or(false)
    }
    pub(super) fn has_pairs(&self) -> bool {
        !self.ids.clients.is_empty() && !self.ids.aps.is_empty()
    }
    pub(super) fn send(&self, s: &mut impl Write, ch: u8, discover: bool) -> Result<()> {
        if discover {
            ensure!(self.discovery_enabled(), "Discovery is disabled");
            s.write_all(&[0xe6, 0, 0, 0, ch])?;
        } else {
            ensure!(self.has_pairs(), "Empty managed inventory");
            let [hi, lo] = (self.ids.clients.len() as u16).to_be_bytes();
            s.write_all(&[0xe4, hi, lo, self.ids.aps.len() as u8, ch])?;
            s.write_all(&self.bytes)?;
        }
        Ok(())
    }
    pub(super) fn managed_ap(&self, id: &String, slot: u8) -> Option<&String> {
        self.ids.clients.binary_search(id).ok()?;
        self.ids.aps.get(usize::from(slot.checked_sub(1)?))
    }
}

const DISCOVERY_TTL: u64 = 86_400_000;
const DISCOVERY_LIMIT: usize = 512;
#[derive(Serialize, Deserialize, Clone)]
struct Guest {
    at: u64,
    ap: String,
    previous: Option<String>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
struct Observations {
    last: BTreeMap<usize, (u64, usize)>,
    previous: BTreeMap<usize, usize>,
    names: BTreeMap<usize, (u64, String)>,
    windows: u64,
    sampled: u64,
    #[serde(default)]
    guests: BTreeMap<String, Guest>,
}
pub struct Watch {
    scope: Arc<Scope>,
    data: Observations,
}
impl Watch {
    fn new(scope: Arc<Scope>) -> Self {
        Self {
            scope,
            data: Observations::default(),
        }
    }
    fn encode(&self) -> Result<String> {
        Ok(serde_json::to_string(&(&self.scope.ids, &self.data))?)
    }
    // A sorted inventory changes indices even on a simple insertion.
    fn retain(&mut self, old: &Self) {
        // This runs again after the database commit. Rebuild from the latest
        // snapshot so that entries evicted during the commit stay evicted.
        self.data = Observations::default();
        let before = &old.scope.ids;
        let after = &self.scope.ids;
        if before.aps == after.aps && before.clients == after.clients {
            self.data.windows = old.data.windows;
            self.data.sampled = old.data.sampled;
        }
        let remap = |slot: usize| after.aps.binary_search(before.aps.get(slot)?).ok();
        if self.scope.discovery_enabled() {
            let cutoff = now().saturating_sub(DISCOVERY_TTL);
            // Discovery follows the observed MACs across inventory edits.
            self.data.guests = old.data.guests.clone();
            self.data.guests.retain(|_, guest| guest.at >= cutoff);
        }
        for (&slot, name) in &old.data.names {
            if let Some(new) = remap(slot) {
                self.data.names.insert(new, name.clone());
            }
        }
        for (&client, &(at, slot)) in &old.data.last {
            let Some(id) = before.clients.get(client) else {
                continue;
            };
            if let (Ok(index), Some(new)) = (after.clients.binary_search(id), remap(slot)) {
                self.data.last.insert(index, (at, new));
                if let Some(prev) = old.data.previous.get(&client).and_then(|&i| remap(i)) {
                    self.data.previous.insert(index, prev);
                }
            }
        }
    }
    fn observe(&mut self, w: &Window) {
        self.data.windows += 1;
        self.data.sampled = self.data.sampled.max(w.at + u64::from(w.ms));
        self.data
            .guests
            .retain(|_, g| g.at >= self.data.sampled.saturating_sub(DISCOVERY_TTL));
        for row in &w.rows {
            let at = w.at + u64::from(row.offset);
            if let Some(ssid) = &row.ssid {
                if let Ok(i) = self.scope.ids.aps.binary_search(&row.id) {
                    if self.data.names.get(&i).is_none_or(|old| old.0 < at) {
                        self.data.names.insert(i, (at, ssid.clone()));
                    }
                }
            }
            let Some(ap) = &row.bssid else { continue };
            let client = self.scope.ids.clients.binary_search(&row.id).ok();
            let managed = client.zip(self.scope.ids.aps.binary_search(ap).ok());
            let last = client.and_then(|i| self.data.last.get(&i).copied());
            if last.is_some_and(|(t, _)| t >= at) {
                continue;
            }
            if let Some((i, slot)) = managed {
                if let Some((_, old)) = self.data.last.insert(i, (at, slot)) {
                    if old != slot {
                        self.data.previous.insert(i, old);
                    }
                }
            }
            // Keep automatically learned addresses out of the permanent
            // inventory and backups, even for a saved client roaming away.
            if !self.scope.discovery_enabled() {
                continue;
            }
            let guests = &mut self.data.guests;
            if let Some(g) = guests.get_mut(&row.id) {
                if at > g.at {
                    if g.ap != *ap {
                        g.previous = Some(std::mem::replace(&mut g.ap, ap.clone()));
                    }
                    g.at = at;
                }
            } else if managed.is_none() {
                if guests.len() >= DISCOVERY_LIMIT {
                    let oldest = guests.iter().min_by_key(|(_, g)| g.at).unwrap().0.clone();
                    guests.remove(&oldest);
                }
                guests.insert(
                    row.id.clone(),
                    Guest {
                        at,
                        ap: ap.clone(),
                        previous: last.and_then(|(_, slot)| self.scope.ids.aps.get(slot).cloned()),
                    },
                );
            }
        }
    }
}
pub fn restore(db: &Store) -> Result<Option<Watch>> {
    let Some(raw) = db.roaming()? else {
        return Ok(None);
    };
    // Older checkpoints stored discovery APs as inventory indices.
    let (ids, mut data): (Enrollment, Value) = serde_json::from_str(&raw)?;
    if let Some(guests) = data.get_mut("guests").and_then(Value::as_object_mut) {
        for guest in guests.values_mut() {
            for key in ["ap", "previous"] {
                if let Some(index) = guest[key].as_u64() {
                    guest[key] = json!(ids
                        .aps
                        .get(usize::try_from(index)?)
                        .context("Invalid saved AP")?);
                }
            }
        }
    }
    let data = serde_json::from_value(data)?;
    Ok(Some(Watch {
        scope: Arc::new(Scope::new(ids)?),
        data,
    }))
}
// Caller holds the database lock first, as for checkpoint. Also expire
// persisted discoveries when the owner has suspended tracking in TOML.
pub fn expire_guests(db: &Store, state: &Mutex<Option<Watch>>, t: u64) -> Result<()> {
    let cutoff = t.saturating_sub(DISCOVERY_TTL);
    let mut active = state.lock().unwrap();
    let mut suspended;
    let watch = if let Some(w) = active.as_mut() {
        w
    } else {
        drop(active);
        suspended = match restore(db) {
            Ok(Some(w)) => w,
            Ok(None) => return Ok(()),
            Err(_) => {
                // A disabled feature must not prevent unrelated collection.
                // Leave the original record intact for manual recovery.
                eprintln!("Discovery cleanup skipped: cannot read suspended tracking record");
                return Ok(());
            }
        };
        &mut suspended
    };
    if watch.data.guests.values().any(|g| g.at < cutoff) {
        // Persist the filtered snapshot before dropping in-memory entries so
        // that a failed write can be retried on the next cleanup.
        let mut data = watch.data.clone();
        data.guests.retain(|_, g| g.at >= cutoff);
        db.save_roaming(Some(&serde_json::to_string(&(&watch.scope.ids, &data))?))?;
        watch.data = data;
    }
    Ok(())
}
pub(super) fn current(a: &App) -> Option<Arc<Scope>> {
    a.roaming
        .lock()
        .unwrap()
        .as_ref()
        .map(|w| Arc::clone(&w.scope))
}
pub(super) fn record(a: &App, scope: &Arc<Scope>, w: &Window) {
    if let Some(watch) = a.roaming.lock().unwrap().as_mut() {
        if Arc::ptr_eq(scope, &watch.scope) {
            watch.observe(w);
        }
    }
}
// All persistence takes the database lock first. A queued report can never
// resurrect an inventory that has subsequently been stopped or replaced.
pub fn checkpoint(a: &App, db: &Store) -> Result<()> {
    let raw = a
        .roaming
        .lock()
        .unwrap()
        .as_ref()
        .map(Watch::encode)
        .transpose()?;
    if let Some(raw) = raw {
        db.save_roaming(Some(&raw))?;
    }
    Ok(())
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub enum Request {
    Start {
        session: String,
        clients: Vec<String>,
        aps: Vec<String>,
    },
    Set {
        session: String,
        clients: Vec<String>,
        aps: Vec<String>,
    },
    Discovery {
        session: String,
        discover: bool,
    },
    Status {
        session: String,
    },
    Stop {
        session: String,
    },
}
fn report(state: Option<&Watch>, available: bool) -> Json<Value> {
    if let Some(w) = state {
        let discover = available && w.scope.discovery_enabled();
        let cutoff = now().saturating_sub(DISCOVERY_TTL);
        let guests: BTreeMap<_, _> = w
            .data
            .guests
            .iter()
            .filter(|(_, g)| discover && g.at >= cutoff)
            .collect();
        Json(
            json!({"active":true,"can_discover":available,"discover":discover,"guests":guests,"clients":w.scope.ids.clients,"aps":w.scope.ids.aps,
          "windows":w.data.windows,"sampled":w.data.sampled,"last":w.data.last,
          "previous":w.data.previous,"names":w.data.names}),
        )
    } else {
        Json(json!({"active":false}))
    }
}
pub async fn manage(
    State(a): State<Shared>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> Web {
    if !a.cfg.wifi.as_ref().is_some_and(|w| w.roaming) {
        return Err(StatusCode::NOT_FOUND);
    }
    let available = a
        .cfg
        .wifi
        .as_ref()
        .is_some_and(|w| !w.discover_receivers.is_empty());
    let session = match &request {
        Request::Start { session, .. }
        | Request::Set { session, .. }
        | Request::Discovery { session, .. }
        | Request::Status { session }
        | Request::Stop { session } => session,
    };
    // Require explicit v2 actions. A stale tab renewing a temporary v1 lease
    // must never enroll its inventory for permanent collection.
    if headers
        .get("x-airtrace-roaming")
        .and_then(|v| v.to_str().ok())
        != Some("2")
        || session.len() != 32
        || !session.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let authorized = |state: &Option<Watch>| {
        if state
            .as_ref()
            .is_some_and(|w| &w.scope.ids.session != session)
        {
            Err(StatusCode::CONFLICT)
        } else {
            Ok(())
        }
    };
    if matches!(request, Request::Status { .. }) {
        let state = a.roaming.lock().unwrap();
        authorized(&state)?;
        return Ok(report(state.as_ref(), available));
    }
    let db = a.db.lock().unwrap();
    let mut next = {
        let state = a.roaming.lock().unwrap();
        authorized(&state)?;
        // Resolve each change against the current server state while holding
        // the database lock. Only an explicit start can create an inventory.
        let changing_inventory = matches!(request, Request::Start { .. } | Request::Set { .. });
        let ids = match request {
            Request::Start {
                session,
                clients,
                aps,
            } if state.is_none() => Some(Enrollment {
                session,
                clients,
                aps,
                discover: Some(false),
            }),
            Request::Set {
                session,
                clients,
                aps,
            } => {
                let current = state.as_ref().ok_or(StatusCode::CONFLICT)?;
                Some(Enrollment {
                    session,
                    clients,
                    aps,
                    discover: Some(available && current.scope.discovery_enabled()),
                })
            }
            Request::Discovery { discover, .. } => {
                let current = state.as_ref().ok_or(StatusCode::CONFLICT)?;
                if discover && !available {
                    return Err(StatusCode::BAD_REQUEST);
                }
                let mut ids = current.scope.ids.clone();
                ids.discover = Some(discover);
                Some(ids)
            }
            Request::Stop { .. } => None,
            Request::Start { .. } => return Err(StatusCode::CONFLICT),
            Request::Status { .. } => unreachable!(),
        };
        if let Some(ids) = ids {
            if state.as_ref().is_some_and(|w| w.scope.ids == ids) {
                return Ok(report(state.as_ref(), available));
            }
            let scope = Scope::new(ids).map_err(|_| StatusCode::BAD_REQUEST)?;
            if !available && !scope.has_pairs() && changing_inventory {
                return Err(StatusCode::BAD_REQUEST);
            }
            let mut watch = Watch::new(Arc::new(scope));
            if let Some(old) = state.as_ref() {
                watch.retain(old);
            }
            Some(watch)
        } else {
            None
        }
    };
    let raw = next.as_ref().map(Watch::encode).transpose().map_err(fail)?;
    db.save_roaming(raw.as_deref()).map_err(fail)?;
    let mut state = a.roaming.lock().unwrap();
    if let (Some(old), Some(new)) = (state.as_ref(), next.as_mut()) {
        // Include observations that arrived while SQLite committed the change.
        new.retain(old);
    }
    *state = next;
    Ok(report(state.as_ref(), available))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn enrollment_and_roams_are_scoped_and_ordered() {
        let scope = Scope::new(Enrollment {
            session: String::new(),
            discover: None,
            clients: vec!["02:00:00:00:00:01".into()],
            aps: vec!["02:00:00:00:00:02".into(), "02:00:00:00:00:03".into()],
        })
        .unwrap();
        assert!(!scope.discovery_enabled());
        let mut data = vec![];
        scope.send(&mut data, 6, false).unwrap();
        assert_eq!(&data[..5], &[0xe4, 0, 1, 2, 6]);
        let mut watch = Watch::new(Arc::new(scope));
        let read = |client, ap| {
            let mut bytes = b"RTL0........AT-WIFI3".to_vec();
            bytes.extend([
                0, 6, 1, 144, 0, 1, 0, 0, 2, 0, 0, 0, 0, client, 2, ap, 0, 1, 0, 0, 0, 0, 0, 24,
            ]);
            decode_report(
                &mut bytes.as_slice(),
                0,
                6,
                Some(&watch.scope),
                false,
                false,
            )
        };
        assert!(read(4, 1).is_err());
        assert!(read(1, 3).is_err());
        let mut first = read(1, 1).unwrap();
        let mut second = read(1, 2).unwrap();
        let none = read(1, 0).unwrap();
        first.at = 100;
        second.at = 300;
        watch.observe(&first);
        watch.observe(&second);
        watch.observe(&first);
        watch.observe(&none);
        assert_eq!(watch.data.last[&0], (324, 1));
        assert_eq!(watch.data.previous[&0], 0);
        let db = Store::open(":memory:").unwrap();
        db.save_roaming(Some(&watch.encode().unwrap())).unwrap();
        let restored = restore(&db).unwrap().unwrap();
        assert_eq!(restored.data.previous[&0], 0);
        assert_eq!(restored.data.last[&0], (324, 1));
        assert_eq!(restored.data.windows, 4);
        let mut next = Watch::new(Arc::new(
            Scope::new(Enrollment {
                session: String::new(),
                discover: None,
                clients: vec!["02:00:00:00:00:01".into()],
                aps: vec!["02:00:00:00:00:03".into()],
            })
            .unwrap(),
        ));
        next.retain(&restored);
        assert_eq!(next.data.last[&0], (324, 0));
        assert!(next.data.previous.is_empty());
        db.save_roaming(None).unwrap();
        assert!(restore(&db).unwrap().is_none());
        assert!(!serde_json::to_string(&second).unwrap().contains("bssid"));
    }
    #[test]
    fn suspended_cleanup_preserves_unreadable_state() {
        let db = Store::open(":memory:").unwrap();
        db.save_roaming(Some("malformed")).unwrap();
        expire_guests(&db, &Mutex::new(None), now()).unwrap();
        assert_eq!(db.roaming().unwrap().as_deref(), Some("malformed"));
        assert!(restore(&db).is_err());
    }

    #[test]
    fn restore_resolves_old_discovery_slots_before_inventory_changes() {
        let db = Store::open(":memory:").unwrap();
        let id = "02:00:00:00:00:04";
        let a = "02:00:00:00:00:02";
        let b = "02:00:00:00:00:03";
        let saved = json!([
            {"session":"", "clients":["02:00:00:00:00:01"], "aps":[a,b], "discover":true},
            {"last":{}, "previous":{}, "names":{}, "windows":1, "sampled":now(),
             "guests":{id:{"at":now(), "ap":1, "previous":0}}}
        ]);
        db.save_roaming(Some(&saved.to_string())).unwrap();
        let restored = restore(&db).unwrap().unwrap();
        let mut ids = restored.scope.ids.clone();
        ids.clients.clear();
        ids.aps.clear();
        let mut empty = Watch::new(Arc::new(Scope::new(ids).unwrap()));
        empty.retain(&restored);
        let guest = &empty.data.guests[id];
        assert_eq!(guest.ap, b);
        assert_eq!(guest.previous.as_deref(), Some(a));
        let mut request = Vec::new();
        empty.scope.send(&mut request, 11, true).unwrap();
        assert_eq!(request, [0xe6, 0, 0, 0, 11]);
    }

    #[test]
    fn idle_expiration_preserves_inventory_and_recent_clients() {
        let db = Store::open(":memory:").unwrap();
        let scope = Scope::new(Enrollment {
            session: String::new(),
            discover: Some(true),
            clients: vec!["02:00:00:00:00:01".into()],
            aps: vec!["02:00:00:00:00:02".into()],
        })
        .unwrap();
        let mut watch = Watch::new(Arc::new(scope));
        watch.data.last.insert(0, (1, 0));
        for (id, at) in [("02:00:00:00:00:03", 1), ("02:00:00:00:00:04", 3)] {
            watch.data.guests.insert(
                id.into(),
                Guest {
                    at,
                    ap: "02:00:00:00:00:02".into(),
                    previous: None,
                },
            );
        }
        db.save_roaming(Some(&watch.encode().unwrap())).unwrap();
        let active = Mutex::new(Some(watch));
        expire_guests(&db, &active, DISCOVERY_TTL + 2).unwrap();
        assert_eq!(
            active.lock().unwrap().as_ref().unwrap().data.guests.len(),
            1
        );
        assert_eq!(restore(&db).unwrap().unwrap().data.guests.len(), 1);
        expire_guests(&db, &Mutex::new(None), DISCOVERY_TTL + 4).unwrap();
        let saved = restore(&db).unwrap().unwrap();
        assert!(saved.data.guests.is_empty());
        assert_eq!(saved.data.last[&0], (1, 0));
    }

    #[test]
    fn repeated_retention_does_not_restore_an_evicted_guest() {
        let scope = Arc::new(
            Scope::new(Enrollment {
                session: String::new(),
                discover: Some(true),
                clients: vec!["02:00:00:00:00:01".into()],
                aps: vec!["02:00:00:00:00:02".into()],
            })
            .unwrap(),
        );
        let mut live = Watch::new(scope.clone());
        let mut pending = Watch::new(scope);
        let at = now();
        let id = |i: usize| format!("02:00:00:01:{:02X}:{:02X}", i >> 8, i & 255);
        for i in 0..DISCOVERY_LIMIT {
            live.data.guests.insert(
                id(i),
                Guest {
                    at: at + i as u64,
                    ap: "02:00:00:00:00:02".into(),
                    previous: None,
                },
            );
        }
        pending.retain(&live);
        assert_eq!(pending.data.guests.len(), DISCOVERY_LIMIT);
        live.data.guests.remove(&id(0));
        live.data.guests.insert(
            id(DISCOVERY_LIMIT),
            Guest {
                at: at + 1000,
                ap: "02:00:00:00:00:02".into(),
                previous: None,
            },
        );
        pending.retain(&live);
        assert_eq!(pending.data.guests.len(), DISCOVERY_LIMIT);
        assert!(!pending.data.guests.contains_key(&id(0)));
        assert!(pending.data.guests.contains_key(&id(DISCOVERY_LIMIT)));
    }

    #[test]
    fn bounded_discovery_is_separate_and_expires() {
        let make = |discover| {
            Watch::new(Arc::new(
                Scope::new(Enrollment {
                    session: String::new(),
                    discover: Some(discover),
                    clients: vec!["02:00:00:00:00:01".into()],
                    aps: vec!["02:00:00:00:00:02".into(), "02:00:00:00:00:03".into()],
                })
                .unwrap(),
            ))
        };
        let mut w = make(true);
        let read = |scope: &Scope, ap, discover| {
            let mut data = b"RTL0........AT-WIFI5".to_vec();
            data.extend([
                0, 6, 1, 144, 0, 1, 0, 0, 2, 0, 0, 0, 0, 4, 2, 6, 0, 1, 0, 0, 0, 0, 0, 24, 2, 0, 0,
                0, 0, ap,
            ]);
            decode_report(&mut data.as_slice(), 0, 6, Some(scope), discover, false)
        };
        assert!(read(&w.scope, 1, false).is_err());
        assert!(read(&make(false).scope, 1, true).is_err());
        assert!(read(&w.scope, 4, true).is_err());
        let a = read(&w.scope, 8, true).unwrap();
        assert!(!serde_json::to_string(&a)
            .unwrap()
            .contains("02:00:00:00:00:08"));
        let mut b = read(&w.scope, 9, true).unwrap();
        b.at = a.at + 100;
        w.observe(&a);
        w.observe(&b);
        w.observe(&a);
        let g = &w.data.guests["02:00:00:00:00:04"];
        assert_eq!(g.ap, "02:00:00:00:00:09");
        assert_eq!(g.previous.as_deref(), Some("02:00:00:00:00:08"));
        assert!(w.data.last.is_empty());
        assert_eq!(report(Some(&w), false).0["guests"], json!({}));
        assert_eq!(
            report(Some(&w), true).0["guests"]["02:00:00:00:00:04"]["ap"],
            "02:00:00:00:00:09"
        );
        // Roaming off a saved radio and back must keep the automatic BSSID
        // out of the managed history, including on delayed reports.
        let id = "02:00:00:00:00:01";
        let mut saved = read(&w.scope, 2, true).unwrap();
        saved.rows[0].id = id.into();
        let mut away = saved.clone();
        away.rows[0].bssid = Some("02:00:00:00:00:08".into());
        away.at += 1;
        w.observe(&saved);
        w.observe(&away);
        assert_eq!(
            w.data.guests[id].previous.as_deref(),
            Some("02:00:00:00:00:02")
        );
        saved.at += 2;
        w.observe(&saved);
        w.observe(&away);
        assert_eq!(
            w.data.guests[id].previous.as_deref(),
            Some("02:00:00:00:00:08")
        );
        assert_eq!(w.data.last[&0].1, 0);
        assert!(w.data.previous.is_empty());
        let mut off = make(false);
        off.retain(&w);
        assert!(off.data.guests.is_empty());
        b.at += DISCOVERY_TTL + 1;
        b.rows.clear();
        w.observe(&b);
        assert!(w.data.guests.is_empty());
    }
}
