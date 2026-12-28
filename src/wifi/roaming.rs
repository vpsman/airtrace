//! Private tracking inventory, recent APs and hourly client upload totals.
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
    #[serde(default)]
    since: u64,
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
#[derive(Clone)]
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
            if let Some((i, slot)) = managed {
                if last.is_some_and(|(t, _)| t >= at) {
                    continue;
                }
                if let Some((_, old)) = self.data.last.insert(i, (at, slot)) {
                    if old != slot {
                        self.data.previous.insert(i, old);
                    }
                }
            }
            // Keep automatically learned addresses out of the permanent
            // inventory and backups, even for a saved client roaming away.
            if !self.scope.discovery_enabled()
                || at < self.data.sampled.saturating_sub(DISCOVERY_TTL)
            {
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
                // Two receivers can finish out of order. Start the guest
                // history even when we already saw a newer enrolled link.
                // Keep that link current and attribute this dwell to its own AP.
                let mut guest = Guest {
                    since: at,
                    at,
                    ap: ap.clone(),
                    previous: last.and_then(|(_, slot)| self.scope.ids.aps.get(slot).cloned()),
                };
                if let Some((latest, _)) = last.filter(|(t, _)| *t >= at) {
                    if let Some(current) = guest.previous.replace(ap.clone()) {
                        guest.ap = current;
                        guest.at = latest;
                    }
                }
                guests.insert(row.id.clone(), guest);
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
    // Sweep private totals even if the radio has already evicted the guest.
    // Only drop in-memory entries once the transaction succeeds.
    let mut data = watch.data.clone();
    data.guests.retain(|_, g| g.at >= cutoff);
    replace_snapshot(
        db,
        Some(&serde_json::to_string(&(&watch.scope.ids, &data))?),
    )?;
    watch.data = data;
    Ok(())
}
pub(super) fn current(a: &App) -> Option<Arc<Scope>> {
    a.roaming
        .lock()
        .unwrap()
        .as_ref()
        .map(|w| Arc::clone(&w.scope))
}
// Keep AP associations out of public reports. The two counts for a client
// that roams in different dwells belong to different radios, even on one SSID.
// guest=0 denotes an enrolled pair. A discovery's first observation separates
// visits across expiry or eviction, even if the address reappears in one hour.
pub const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS uplinks(
        ap TEXT, t INTEGER, client TEXT, ch INTEGER, guest INTEGER,
        frames INTEGER, timed INTEGER, us INTEGER, last INTEGER,
        PRIMARY KEY(ap,t,client,ch,guest)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS stop_uplinks AFTER DELETE ON roaming
    BEGIN DELETE FROM uplinks; END;";

pub struct Uplinks {
    scope: Arc<Scope>,
    pairs: Vec<(usize, String, u64)>,
}
impl Uplinks {
    // The recorder holds the DB lock through this check and the transaction.
    pub fn current(&self, a: &App) -> bool {
        current(a).is_some_and(|s| Arc::ptr_eq(&self.scope, &s))
    }
    pub fn save(&self, db: &rusqlite::Connection, w: &Window) -> Result<()> {
        let hour = w.at / airtime::HOUR * airtime::HOUR;
        let mut stmt = db.prepare_cached(
            "INSERT INTO uplinks VALUES(?,?,?,?,?,?,?,?,?)
             ON CONFLICT DO UPDATE SET frames=frames+excluded.frames,timed=timed+excluded.timed,
             us=us+excluded.us,last=max(last,excluded.last)",
        )?;
        for (i, ap, guest) in &self.pairs {
            let r = &w.rows[*i];
            stmt.execute(rusqlite::params![
                ap,
                hour,
                r.id,
                w.ch,
                guest,
                r.data,
                r.timed,
                r.us,
                w.at + u64::from(r.offset)
            ])?;
        }
        Ok(())
    }
}

impl Watch {
    fn take_links(&self, w: &mut Window) -> Option<Uplinks> {
        let ids = &self.scope.ids;
        let mut pairs = Vec::new();
        for (i, row) in w.rows.iter_mut().enumerate() {
            let Some(ap) = row.bssid.take() else { continue };
            let guest = if ids.clients.binary_search(&row.id).is_ok()
                && ids.aps.binary_search(&ap).is_ok()
            {
                0
            } else if let Some(g) = self.data.guests.get(&row.id) {
                g.since.max(1)
            } else {
                continue;
            };
            pairs.push((i, ap, guest));
        }
        (!pairs.is_empty()).then(|| Uplinks {
            scope: self.scope.clone(),
            pairs,
        })
    }
}

pub(super) fn record(a: &App, scope: Arc<Scope>, w: &mut Window) -> Option<Uplinks> {
    if let Some(watch) = a.roaming.lock().unwrap().as_mut() {
        if Arc::ptr_eq(&scope, &watch.scope) {
            watch.observe(w);
            return watch.take_links(w);
        }
    }
    for row in &mut w.rows {
        row.bssid = None;
    }
    None
}

// On inventory edits and hourly cleanup, discard removed pairs and expired
// discoveries in the same transaction as the private tracking snapshot.
fn replace_snapshot(db: &Store, raw: Option<&str>) -> Result<()> {
    let tx = db.0.unchecked_transaction()?;
    db.save_roaming(raw)?;
    if let Some(raw) = raw {
        tx.execute(
            "DELETE FROM uplinks WHERE guest=0 AND (
                client NOT IN (SELECT value FROM json_each(?1,'$[0].clients')) OR
                ap NOT IN (SELECT value FROM json_each(?1,'$[0].aps')))",
            [raw],
        )?;
        tx.execute(
            "DELETE FROM uplinks WHERE guest<>0 AND (client,guest) NOT IN
                (SELECT key,max(1,coalesce(json_extract(value,'$.since'),0))
                 FROM json_each(?1,'$[1].guests'))",
            [raw],
        )?;
    }
    tx.commit()?;
    Ok(())
}

#[derive(Default, Serialize)]
struct Client {
    count: u64,
    timed: u64,
    us: u64,
    last: u64,
    series: BTreeMap<usize, [u64; 2]>,
}

fn clients(
    db: &rusqlite::Connection,
    watch: &Watch,
    cfg: &Settings,
    ap: &str,
    days: u64,
    at: u64,
) -> Result<Json<Value>> {
    let (start, origin, step) = airtime::intervals(at, days);
    let discover = !cfg.discover_receivers.is_empty() && watch.scope.discovery_enabled();
    let mut totals = BTreeMap::<String, Client>::new();
    let mut stmt = db.prepare(
        "SELECT client,ch,guest,frames,timed,us,last,t
         FROM uplinks WHERE ap=? AND t BETWEEN ? AND ?",
    )?;
    let mut rows = stmt.query(rusqlite::params![ap, start, at])?;
    while let Some(r) = rows.next()? {
        if !cfg.channels.contains(&r.get(1)?) {
            continue;
        }
        let id: String = r.get(0)?;
        let guest: u64 = r.get(2)?;
        if guest != 0 {
            if !discover
                || !watch.data.guests.get(&id).is_some_and(|g| {
                    g.since.max(1) == guest && g.at >= at.saturating_sub(DISCOVERY_TTL)
                })
            {
                continue;
            }
        } else if watch.scope.ids.clients.binary_search(&id).is_err()
            || watch
                .scope
                .ids
                .aps
                .binary_search_by(|a| a.as_str().cmp(ap))
                .is_err()
        {
            continue;
        }
        let client = totals.entry(id).or_default();
        let count: u64 = r.get(3)?;
        let us: u64 = r.get(5)?;
        client.count += count;
        client.timed += r.get::<_, u64>(4)?;
        client.us += us;
        client.last = client.last.max(r.get(6)?);
        let slot = ((r.get::<_, u64>(7)? - origin) / step) as usize;
        let pair = client.series.entry(slot).or_default();
        pair[0] += count;
        pair[1] += us;
    }
    Ok(Json(
        json!({"clients":totals,"start":start,"discover":discover}),
    ))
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
    Clients {
        session: String,
        ap: String,
        days: u64,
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
        | Request::Clients { session, .. }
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
    if let Request::Clients { ap, days, .. } = &request {
        if !(1..=a.cfg.retention_days).contains(days) {
            return Err(StatusCode::BAD_REQUEST);
        }
        // A long history must not hold the receiver lock or block the recorder.
        let watch = {
            let state = a.roaming.lock().unwrap();
            authorized(&state)?;
            state.clone().ok_or(StatusCode::CONFLICT)?
        };
        let (ap, days) = (ap.clone(), *days);
        return tokio::task::spawn_blocking(move || {
            let cfg = a.cfg.wifi.as_ref().unwrap();
            let path = &a.cfg.database;
            let read = |db: &rusqlite::Connection| clients(db, &watch, cfg, &ap, days, now());
            let result = if path == ":memory:" {
                read(&a.db.lock().unwrap().0)
            } else {
                rusqlite::Connection::open_with_flags(
                    path,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                )
                .map_err(anyhow::Error::from)
                .and_then(|db| read(&db))
            };
            if !current(&a).is_some_and(|scope| Arc::ptr_eq(&watch.scope, &scope)) {
                return Err(StatusCode::CONFLICT);
            }
            result.map_err(fail)
        })
        .await
        .map_err(|err| fail(err.into()))?;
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
            Request::Status { .. } | Request::Clients { .. } => unreachable!(),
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
    replace_snapshot(&db, raw.as_deref()).map_err(fail)?;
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
    fn tracked_uploads_follow_the_radio_and_respect_the_period_and_plan() -> Result<()> {
        let db = Store::open(":memory:")?;
        let client = "02:00:00:00:00:01";
        let ap = "02:00:00:00:00:02";
        let other = "02:00:00:00:00:03";
        let mut watch = Watch::new(Arc::new(Scope::new(Enrollment {
            session: String::new(),
            discover: Some(true),
            clients: vec![client.into()],
            aps: vec![ap.into()],
        })?));
        let cfg: Settings = toml::from_str("channels=[1,6]\ndiscover_receivers=['rx']")?;
        let at = 202 * airtime::HOUR + 1000;
        let mut record = |t: u64, ch: u8, id: &str, count: u16| -> Result<()> {
            let mut w: Window = serde_json::from_value(json!({
            "at":t,"rx":0,"ch":ch,"ms":400,"dropped":0,"rows":[
              {"id":client,"ap":false,"data":count,"beacons":0,"offset":10,"retries":0}
            ]}))?;
            w.rows[0].bssid = Some(id.into());
            w.timing = true;
            w.rows[0].timed = count - 1;
            w.rows[0].us = u32::from(count - 1) * 400;
            watch.observe(&w);
            let links = watch.take_links(&mut w);
            assert!(w.rows[0].bssid.is_none());
            db.save_tracked_wifi(&w, links.as_ref())
        };
        // The first partial interval has counts only. Two older hours
        // share a four-hour interval in the weekly chart.
        record(at - 167 * airtime::HOUR, 1, ap, 1)?;
        record(at - 25 * airtime::HOUR, 1, ap, 5)?;
        record(at - 24 * airtime::HOUR, 1, ap, 6)?;
        record(at - 800, 1, ap, 3)?;
        record(at - 700, 1, ap, 4)?;
        record(at - 600, 6, ap, 5)?;
        record(at - 500, 11, ap, 100)?;
        // Receiver B returns the older, first discovery after A has
        // already reported the client's return to the enrolled AP.
        record(at - 650, 6, other, 7)?;
        assert_eq!(watch.data.last[&0], (at - 490, 0));
        assert_eq!(watch.data.guests[client].ap, ap);
        assert_eq!(watch.data.guests[client].previous.as_deref(), Some(other));
        let read = |watch: &Watch, id, days, t| -> Result<Value> {
            Ok(clients(&db.0, watch, &cfg, id, days, t)?.0["clients"][client].clone())
        };
        let recent = read(&watch, ap, 1, at)?;
        assert_eq!(
            recent,
            json!({"count":12,"timed":9,"us":3600,"last":at-590,"series":{"23":[12,3600]}})
        );
        let week = read(&watch, ap, 7, at)?;
        assert_eq!(week["count"], 24);
        assert_eq!(
            week["series"],
            json!({"0":[1,0],"36":[11,3600],"42":[12,3600]})
        );
        assert_eq!(
            read(&watch, other, 7, at)?["series"],
            json!({"42":[7,2400]})
        );
        assert!(read(&watch, other, 7, at + DISCOVERY_TTL)?.is_null());
        replace_snapshot(&db, Some(&watch.encode()?))?;
        let mut restored = restore(&db)?.unwrap();
        assert_eq!(read(&restored, other, 7, at)?["count"], 7);
        // Rediscovery after eviction must not show a guest's earlier visit.
        restored.data.guests.get_mut(client).unwrap().since = at;
        assert!(read(&restored, other, 7, at)?.is_null());
        replace_snapshot(&db, Some(&restored.encode()?))?;
        assert!(read(&watch, other, 7, at)?.is_null());
        assert_eq!(read(&watch, ap, 7, at)?["count"], 24);
        replace_snapshot(&db, None)?;
        assert!(read(&watch, ap, 7, at)?.is_null());
        Ok(())
    }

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
                    since: at,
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
                    since: at,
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
                since: at,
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
