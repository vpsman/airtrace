//! Optional, explicitly configured broker feeds. Only keep display fields in RAM.
use super::*;
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Devices {
    zigbee: Vec<Value>,
    pub(super) channel: Option<u64>,
    bluetooth: BTreeMap<String, Value>,
}

fn label(s: &str) -> String {
    s.chars().filter(|x| !x.is_control()).take(100).collect()
}

impl Devices {
    pub fn update(
        &mut self,
        topic: &str,
        data: &[u8],
        retained: bool,
        z2m: Option<&str>,
        ble: Option<&str>,
    ) {
        let Ok(d) = serde_json::from_slice::<Value>(data) else {
            return;
        };
        if let Some(prefix) = z2m {
            if topic == format!("{prefix}/bridge/info") {
                self.channel = d["network"]["channel"]
                    .as_u64()
                    .filter(|n| (11..=26).contains(n));
                return;
            }
            if topic == format!("{prefix}/bridge/devices") {
                if let Some(entries) = d.as_array() {
                    self.zigbee=entries.iter().filter(|x|x["type"]!="Coordinator").take(2000).filter_map(|x|{
                        let name=x["friendly_name"].as_str()?;
                        Some(json!({"source":"Zigbee2MQTT","name":label(name),"model":label(x["definition"]["model"].as_str().unwrap_or(""))}))
                    }).collect();
                }
                return;
            }
        }
        if retained {
            return;
        }
        let Some(prefix) = ble else { return };
        let Some(rest) = topic.strip_prefix(&format!("{prefix}/devices/")) else {
            return;
        };
        let Some((id, room)) = rest.split_once('/') else {
            return;
        };
        if id.is_empty() || room.is_empty() || room.contains('/') {
            return;
        }
        let Some(rssi) = d["rssi"].as_f64().filter(|r| (-140.0..=0.0).contains(r)) else {
            return;
        };
        self.expire();
        if self.bluetooth.len() < 512 || self.bluetooth.contains_key(id) {
            self.bluetooth.insert(id.to_owned(),json!({"source":"ESPresense","name":label(d["name"].as_str().filter(|x|!x.is_empty()).unwrap_or(id)),"model":label(room),"rssi":rssi,"at":now()}));
        }
    }
    fn expire(&mut self) {
        self.bluetooth
            .retain(|_, v| now().saturating_sub(v["at"].as_u64().unwrap_or_default()) < 300000);
    }
    pub fn list(&mut self) -> Vec<Value> {
        self.expire();
        self.zigbee
            .iter()
            .cloned()
            .map(|mut v| {
                v["channel"] = json!(self.channel);
                v
            })
            .chain(self.bluetooth.values().cloned())
            .collect()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn feeds() {
        let mut d = Devices::default();
        d.update("z/bridge/devices",br#"[{"type":"Coordinator","friendly_name":"hub"},{"friendly_name":"lamp","secret":"ignore"}]"#,true,Some("z"),None);
        d.update(
            "z/bridge/info",
            br#"{"network":{"channel":15}}"#,
            true,
            Some("z"),
            None,
        );
        let l = d.list();
        assert_eq!(l.len(), 1);
        assert_eq!(l[0]["channel"], 15);
        assert!(l[0].get("secret").is_none());
        let data = br#"{"rssi":-41,"name":"Test"}"#;
        d.update("e/devices/abc/room", data, true, None, Some("e"));
        assert_eq!(d.list().len(), 1);
        d.update("e/devices/abc/room", data, false, None, Some("e"));
        assert_eq!(d.list().len(), 2);
        d.bluetooth.get_mut("abc").unwrap()["at"] = json!(0);
        assert_eq!(d.list().len(), 1);
    }
}
