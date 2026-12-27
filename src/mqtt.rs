use super::*;
use rumqttc::{AsyncClient, Event as Msg, Incoming, LastWill, MqttOptions, QoS::AtLeastOnce};
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    host: String,
    port: u16,
    id: String,
    username: Option<String>,
    password_file: Option<String>,
    zigbee2mqtt: Option<String>,
    espresense: Option<String>,
}
impl Settings {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.id.is_empty()
                && self
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'),
            "Invalid MQTT ID"
        );
        ensure!(
            self.username.is_some() == self.password_file.is_some(),
            "Set both MQTT username and password_file, or neither"
        );
        for prefix in [&self.zigbee2mqtt, &self.espresense].into_iter().flatten() {
            ensure!(
                !prefix.is_empty() && !prefix.ends_with('/') && !prefix.contains(['#', '+', '\0']),
                "Invalid inventory base topic"
            );
        }
        Ok(())
    }
}
pub fn start(a: Shared) -> Result<()> {
    let Some(m) = &a.cfg.mqtt else { return Ok(()) };
    let mut opts = MqttOptions::new(&m.id, &m.host, m.port);
    opts.set_keep_alive(Duration::from_secs(20));
    opts.set_last_will(LastWill::new(
        format!("{}/status", m.id),
        "offline",
        AtLeastOnce,
        true,
    ));
    if let (Some(user), Some(path)) = (&m.username, &m.password_file) {
        opts.set_credentials(user, std::fs::read_to_string(path)?.trim_end());
    }
    opts.set_max_packet_size(4 * 1024 * 1024, 64 * 1024);
    let (client, mut conn) = AsyncClient::new(opts, 128);
    let app = a.clone();
    let (tx, mut rx) = tokio::sync::watch::channel(0u64);
    tokio::spawn(async move {
        loop {
            match conn.poll().await {
                Ok(Msg::Incoming(Incoming::ConnAck(_))) => {
                    app.broker.store(true, Ordering::Relaxed);
                    tx.send_modify(|v| *v += 1);
                }
                Ok(Msg::Incoming(Incoming::Publish(p))) => {
                    let cfg = app.cfg.mqtt.as_ref().unwrap();
                    app.devices.lock().unwrap().update(
                        &p.topic,
                        &p.payload,
                        p.retain,
                        cfg.zigbee2mqtt.as_deref(),
                        cfg.espresense.as_deref(),
                    );
                }
                Err(err) => {
                    app.broker.store(false, Ordering::Relaxed);
                    eprintln!("MQTT: {err}");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                _ => {}
            }
        }
    });
    tokio::spawn(async move {
        let id = &a.cfg.mqtt.as_ref().unwrap().id;
        let mut sent = 0;
        let mut last_health = Vec::new();
        loop {
            if !a.broker.load(Ordering::Relaxed) {
                if rx.changed().await.is_err() {
                    return;
                }
                last_health.clear();
            }
            if rx.has_changed().unwrap_or(false) {
                rx.borrow_and_update();
                last_health.clear();
            }
            let h = a.health();
            let health: Vec<bool> = h
                .iter()
                .map(|s| s.connected && s.last.is_some_and(|t| now().saturating_sub(t) < 180000))
                .collect();
            let latest =
                a.db.lock()
                    .unwrap()
                    .bounds()
                    .ok()
                    .and_then(|(_, t)| t)
                    .unwrap_or(0);
            let fresh = latest > sent && now().saturating_sub(latest) < 180000;
            let first = last_health.is_empty();
            if first {
                let config = a.cfg.mqtt.as_ref().unwrap();
                if let Some(z) = &config.zigbee2mqtt {
                    for suffix in ["devices", "info"] {
                        let _ = client
                            .subscribe(format!("{z}/bridge/{suffix}"), AtLeastOnce)
                            .await;
                    }
                }
                if let Some(b) = &config.espresense {
                    let _ = client
                        .subscribe(format!("{b}/devices/+/+"), AtLeastOnce)
                        .await;
                }
                let _ = discover(&client, id, &a.cfg.receiver).await;
            }
            if fresh || last_health != health {
                let frames = a.db.lock().unwrap().window(latest, 0).unwrap_or_default();
                for (i, ok) in health.iter().enumerate() {
                    let base = format!("{id}/{i}");
                    let f = frames
                        .iter()
                        .rev()
                        .find(|f| f.rows.get(i).is_some_and(Option::is_some));
                    let row = f.and_then(|f| f.rows.get(i)).and_then(Option::as_ref);
                    let available = *ok && row.is_some();
                    let _ = client
                        .publish(
                            format!("{base}/availability"),
                            AtLeastOnce,
                            true,
                            if available { "online" } else { "offline" },
                        )
                        .await;
                    if let (true, Some(row), Some(f)) = (available, row, &f) {
                        let (k, peak) = row.bins.iter().enumerate().max_by_key(|x| x.1).unwrap();
                        let state = json!({"time":f.t,"peak":peak,"frequency":2400.+(k as f64+0.5)*0.05,"busy":row.busy,"alert":if f.events.iter().any(|e|e.rx==i){"ON"}else{"OFF"}});
                        let _ = client
                            .publish(
                                format!("{base}/state"),
                                AtLeastOnce,
                                true,
                                state.to_string(),
                            )
                            .await;
                    }
                }
                if fresh {
                    for f in frames
                        .iter()
                        .filter(|f| f.t > sent && (!first || f.t == latest))
                    {
                        for e in &f.events {
                            let payload = json!({"receiver":a.cfg.receiver.get(e.rx).map(|r|&r.name),"time":e.t,"mhz":2400.+(e.peak as f64+0.5)*0.05,"above_floor_db":e.db});
                            let _ = client
                                .publish(
                                    format!("{id}/event"),
                                    AtLeastOnce,
                                    false,
                                    payload.to_string(),
                                )
                                .await;
                        }
                    }
                    sent = latest;
                }
                last_health = health;
                let _ = client
                    .publish(format!("{id}/status"), AtLeastOnce, true, "online")
                    .await;
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
    Ok(())
}
async fn discover(c: &AsyncClient, id: &str, rs: &[Receiver]) -> Result<()> {
    for (i, r) in rs.iter().enumerate() {
        for (key, label, unit) in [
            ("peak", "Peak", "dBFS"),
            ("frequency", "Peak frequency", "MHz"),
            ("busy", "Busy spectrum", "%"),
            ("alert", "Interference", ""),
        ] {
            let kind = if key == "alert" {
                "binary_sensor"
            } else {
                "sensor"
            };
            let uid = format!("{id}_{i}_{key}");
            let mut cfg = json!({"name":label,"unique_id":uid,"state_topic":format!("{id}/{i}/state"),
    "value_template":format!("{{{{ value_json.{key} }}}}"),
    "availability_mode":"all","availability":[{"topic":format!("{id}/status")},{"topic":format!("{id}/{i}/availability")}],
    "device":{"identifiers":[format!("{id}_{i}")],"name":format!("Airtrace {}",r.name)}});
            if !unit.is_empty() {
                cfg["unit_of_measurement"] = json!(unit);
            }
            c.publish(
                format!("homeassistant/{kind}/{uid}/config"),
                AtLeastOnce,
                true,
                cfg.to_string(),
            )
            .await?;
        }
    }
    Ok(())
}
