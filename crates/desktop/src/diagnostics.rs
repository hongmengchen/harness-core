use crate::{manifest::*, store::Store};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Serialize)]
pub struct RecentError {
    operation: &'static str,
    message: &'static str,
    timestamp: u64,
}

impl RecentError {
    pub fn new(operation: &'static str) -> Self {
        let message = match operation {
            "start" => "插件服务启动或握手失败",
            "request" => "插件服务执行请求失败或超时",
            "check" => "插件状态检查失败",
            _ => "无法读取插件清单或插件未启用",
        };
        Self {
            operation,
            message,
            timestamp: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
        }
    }
}

pub fn report(store: &Store, id: &str, recent: Option<RecentError>) -> R<(Value, bool)> {
    if !official(id) {
        return Err("不支持的插件".into());
    }
    let index = store.index()?;
    let slot = index.slots.get(id).filter(|slot| !slot.removed && slot.active.is_some())
        .ok_or("插件未安装")?;
    let root = store.root(id, slot)?;
    let manifest = Manifest::read(&root, id).ok();
    let recent = recent.or_else(|| manifest.is_none().then(|| RecentError::new("load")));
    let enabled = !slot.disabled && manifest.is_some();
    let supports_detail = enabled && id == "harness-sessions" && manifest.as_ref()
        .is_some_and(|m| m.methods.iter().any(|method| method == "diagnostics"));
    let report = json!({
        "id": id,
        "version": manifest.as_ref().map(|m| &m.version),
        "sha256": slot.active,
        "permissions": manifest.as_ref().map(|m| m.permissions.as_slice()).unwrap_or_default(),
        "enabled": enabled,
        "system": { "os": std::env::consts::OS, "arch": std::env::consts::ARCH },
        "recentError": recent,
    });
    Ok((report, supports_detail))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_preserves_recorded_hash_for_an_unreadable_installed_package() {
        let (_dir, store) = crate::store::fixture();
        let id = "harness-sessions";
        let hash = "a".repeat(64);
        store.edit(id, |slot| { slot.active = Some(hash.clone()); Ok(()) }).unwrap();
        let (report, detail) = super::report(&store, id, None).unwrap();
        assert_eq!(report["sha256"], hash);
        assert_eq!(report["recentError"]["operation"], "load");
        assert!(!detail);
        assert!(super::report(&store, "../other", None).is_err());
    }
}
