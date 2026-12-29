use crate::*;
use rusqlite::{params, Connection, OptionalExtension};
pub struct Store(pub(crate) Connection);
impl Store {
    pub fn open(path: &str) -> Result<Self> {
        let c = Connection::open(path)?;
        c.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS roaming(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS frames(t INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS wifi(t INTEGER NOT NULL,rx INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS wifi_time ON wifi(t);
      CREATE TABLE IF NOT EXISTS listens(t INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audio_counts(t INTEGER PRIMARY KEY, ms INTEGER NOT NULL, tx INTEGER NOT NULL, ack INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events(t INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS by_time ON events(t);",
        )?;
        c.execute_batch(airtime::SCHEMA)?;
        c.execute_batch(wifi::roaming::SCHEMA)?;
        Ok(Self(c))
    }
    pub fn roaming(&self) -> Result<Option<String>> {
        Ok(self
            .0
            .query_row("SELECT data FROM roaming WHERE id=1", [], |row| row.get(0))
            .optional()?)
    }
    pub fn save_roaming(&self, data: Option<&str>) -> Result<()> {
        if let Some(data) = data {
            self.0.execute(
                "INSERT INTO roaming VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                [data],
            )?;
        } else {
            self.0.execute("DELETE FROM roaming WHERE id=1", [])?;
        }
        Ok(())
    }
    pub fn bounds(&self) -> Result<(Option<u64>, Option<u64>)> {
        Ok(self.0.query_row(
            "SELECT (SELECT min(t) FROM frames), (SELECT max(t) FROM frames)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }
    pub fn prune(&self, cutoff: u64) -> Result<()> {
        self.0.execute(
            "DELETE FROM listens WHERE t<?",
            [cutoff.max(now().saturating_sub(86400000))],
        )?;
        self.0.execute(
            "DELETE FROM audio_counts WHERE t<?",
            [cutoff.max(now().saturating_sub(86400000))],
        )?;
        self.0.execute(
            "DELETE FROM wifi WHERE t<?",
            [cutoff.max(now().saturating_sub(wifi::RETENTION_MS))],
        )?;
        self.0.execute("DELETE FROM airtime WHERE t<?", [cutoff])?;
        self.0.execute("DELETE FROM uplinks WHERE t<?", [cutoff])?;
        self.0.execute("DELETE FROM events WHERE t<?", [cutoff])?;
        self.0.execute("DELETE FROM frames WHERE t<?", [cutoff])?;
        Ok(())
    }
    #[cfg(test)]
    pub fn save_wifi(&self, w: &wifi::Window) -> Result<()> {
        self.save_tracked_wifi(w, None)
    }
    pub fn save_tracked_wifi(
        &self,
        w: &wifi::Window,
        links: Option<&wifi::roaming::Uplinks>,
    ) -> Result<()> {
        let tx = self.0.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO wifi VALUES(?,?,?)",
            params![w.at, w.rx, serde_json::to_string(w)?],
        )?;
        w.record_history(&tx)?;
        if let Some(links) = links {
            links.save(&tx, w)?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn wifi(&self, after: u64) -> Result<Vec<String>> {
        let mut stmt = self.0.prepare("SELECT data FROM wifi WHERE t>=?")?;
        let rows = stmt.query_map([after], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
    pub fn save_audio(&self, w: &audio::Interval) -> Result<()> {
        let tx = self.0.unchecked_transaction()?;
        if tx.execute(
            "INSERT INTO audio_counts(t,ms,tx,ack) VALUES(?,?,?,?) ON CONFLICT(t) DO NOTHING",
            params![w.at, w.ms, w.tx, w.ack],
        )? == 1
        {
            airtime::record_audio(&tx, w)?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn audio_counts(&self, after: u64, before: u64) -> Result<Value> {
        // Include only whole intervals. Silence from the monitor is missing
        // coverage. An interval with TX and zero ACKs is real measured loss.
        Ok(self.0.query_row(
            "SELECT sum(ms),sum(tx),sum(ack),max(t),max(CASE WHEN ack>0 THEN t END)
             FROM audio_counts WHERE t>? AND t<=? AND t-ms>=?",
            params![after,before,after],|r|{
                let Some(ms)=r.get::<_, Option<u64>>(0)? else {return Ok(Value::Null)};
                let tx:u64=r.get(1)?;
                let ack:u64=r.get(2)?;
                let at:u64=r.get(3)?;
                let last_ack:Option<u64>=r.get(4)?;
                Ok(json!({"ms":ms,"tx":tx,"ack":ack,"at":at,"last_ack":last_ack,"fresh":before.saturating_sub(at)<10000}))
            })?)
    }
    #[cfg(test)]
    pub fn save_listen(&mut self, w: &talkers::Window) -> Result<()> {
        self.save_listens(std::slice::from_ref(w))
    }
    pub fn save_listens(&mut self, windows: &[talkers::Window]) -> Result<()> {
        // Simultaneously sampled frequencies must survive or fail together.
        let tx = self.0.transaction()?;
        for w in windows {
            // Independent receivers can start in the same millisecond. Keep
            // the true sample time in the payload and disambiguate only the key.
            let data = serde_json::to_string(w)?;
            let mut key = w.at;
            while tx.execute(
                "INSERT INTO listens VALUES(?,?) ON CONFLICT(t) DO NOTHING",
                params![key, data],
            )? == 0
            {
                key += 1;
            }
            airtime::record_listen(&tx, w)?;
        }
        tx.commit()?;
        Ok(())
    }
    // Reuse retained, verified FHS identities. Empty IDs are coverage rows.
    pub fn classic_known(&self, cutoff: u64) -> Result<std::collections::BTreeMap<String, u64>> {
        let mut stmt = self.0.prepare(
            "SELECT id, max(last) FROM airtime WHERE band='classic' AND id<>'' AND last>=? GROUP BY id"
        )?;
        let rows = stmt.query_map([cutoff], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    #[cfg(test)]
    pub fn listens(&self, after: u64) -> Result<Vec<talkers::Window>> {
        let mut items = vec![];
        self.visit_listens(after, |w| items.push(w))?;
        Ok(items)
    }
    // Stream mesh and sender history without holding a day of windows in memory.
    pub fn visit_listens(&self, after: u64, mut visit: impl FnMut(talkers::Window)) -> Result<()> {
        let mut stmt = self
            .0
            .prepare("SELECT data FROM listens WHERE t>=? ORDER BY t")?;
        let mut rows = stmt.query([after])?;
        while let Some(row) = rows.next()? {
            visit(serde_json::from_str(&row.get::<_, String>(0)?)?);
        }
        Ok(())
    }
    pub fn put(&mut self, f: &Frame) -> Result<()> {
        let tx = self.0.transaction()?;
        tx.execute(
            "INSERT INTO frames VALUES(?,?)",
            params![f.t, serde_json::to_string(f)?],
        )?;
        for e in &f.events {
            tx.execute(
                "INSERT INTO events VALUES(?,?)",
                params![f.t, serde_json::to_string(e)?],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn window(&self, before: u64, after: u64) -> Result<Vec<Frame>> {
        let mut stmt = self.0.prepare(if after == 0 {
            "SELECT data FROM frames WHERE t<=? AND t>? ORDER BY t DESC LIMIT 120"
        } else {
            "SELECT data FROM frames WHERE t<=? AND t>? ORDER BY t ASC LIMIT 120"
        })?;
        let mut rows = stmt.query(params![before, after])?;
        let mut data = vec![];
        while let Some(row) = rows.next()? {
            data.push(serde_json::from_str(&row.get::<_, String>(0)?)?)
        }
        if after == 0 {
            data.reverse();
        }
        Ok(data)
    }
    pub fn events(&self, before: u64) -> Result<Vec<Event>> {
        let mut stmt = self
            .0
            .prepare("SELECT data FROM events WHERE t IN (SELECT DISTINCT t FROM events WHERE t<=? ORDER BY t DESC LIMIT 120) ORDER BY t DESC")?;
        let mut rows = stmt.query([before])?;
        let mut data = vec![];
        while let Some(row) = rows.next()? {
            data.push(serde_json::from_str(&row.get::<_, String>(0)?)?)
        }
        Ok(data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn simultaneous_windows_keep_their_source_and_time() {
        let mut db = Store::open(":memory:").unwrap();
        for i in 0..8 {
            db.save_listen(&talkers::Window {
                at: 1000,
                rx: Some(i),
                ..Default::default()
            })
            .unwrap();
        }
        let rows = db.listens(0).unwrap();
        assert_eq!(rows.len(), 8);
        for (i, w) in rows.iter().enumerate() {
            assert_eq!((w.rx, w.at), (Some(i), 1000));
        }
    }

    #[test]
    fn idle_recorder_expires_old_data_without_a_radio_message() {
        let db = Store::open(":memory:").unwrap();
        db.0.execute_batch(
            "INSERT INTO frames VALUES(1,'{}');
             INSERT INTO events VALUES(1,'{}');
             INSERT INTO wifi VALUES(1,0,'{}');
             INSERT INTO listens VALUES(1,'{}');
             INSERT INTO audio_counts VALUES(1,1,1,1);",
        )
        .unwrap();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let interval = Duration::from_millis(5);
        let mut deadline = Instant::now() + interval;
        let mut sender = Some(tx);
        // Closing the channel after cleanup ends the wait without queuing a frame.
        let item = receive_until_cleanup(&rx, &mut deadline, interval, || {
            db.prune(2).unwrap();
            drop(sender.take());
        });
        assert!(item.is_none());
        for table in ["frames", "events", "wifi", "listens", "audio_counts"] {
            let rows: i64 =
                db.0.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                    .unwrap();
            assert_eq!(rows, 0, "{table}");
        }
    }

    #[test]
    fn replay_and_expiry() {
        let mut db = Store::open(":memory:").unwrap();
        let c = example();
        for t in [2000, 4000, 6000] {
            let mut f = radio::demo_frame(t, &c);
            radio::detect(&mut f, None, &c);
            db.put(&f).unwrap();
        }
        assert_eq!(db.bounds().unwrap(), (Some(2000), Some(6000)));
        assert_eq!(db.window(4000, 2000).unwrap()[0].t, 4000);
        assert!(!db.events(4000).unwrap().is_empty());
        db.prune(5000).unwrap();
        assert!(db.events(4000).unwrap().is_empty());
        assert_eq!(db.window(6000, 0).unwrap().len(), 1);
    }
}
