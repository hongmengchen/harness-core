use crate::{manifest::*, store::*};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{Cursor, Read},
    time::Duration,
};
const LIMIT: u64 = 256 * 1024 * 1024;
fn valid(x: &Value) -> bool {
    let id = x["id"].as_str().unwrap_or_default();
    official(id)
        && x["protocol"] == 2
        && x["platform"] == "win32-x64"
        && x["permissions"].is_array()
        && x["version"]
            .as_str()
            .is_some_and(|s| semver::Version::parse(s).is_ok())
        && x["sha256"]
            .as_str()
            .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
}
async fn get(url: &str, limit: u64) -> R<Vec<u8>> {
    let mut resp = reqwest::Client::builder()
        .timeout(Duration::from_secs(if limit < LIMIT { 5 } else { 100 }))
        .build()
        .map_err(err)?
        .get(url)
        .send()
        .await
        .map_err(err)?
        .error_for_status()
        .map_err(err)?;
    let mut data = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(err)? {
        if (data.len() + chunk.len()) as u64 > limit {
            return Err("超过下载限制".into());
        }
        data.extend_from_slice(&chunk)
    }
    Ok(data)
}
pub async fn list(s: &Store) -> R<Vec<Value>> {
    let mut items: Vec<Value> =
        serde_json::from_slice(&fs::read(s.payload.join("catalog.json")).map_err(err)?)
            .map_err(err)?;
    items.retain(valid);
    for x in &mut items {
        x["local"] = true.into();
    }
    let channel = if VERSION.contains('-') {
        "beta"
    } else {
        "stable"
    };
    let url=format!("https://raw.githubusercontent.com/hongmengchen/harness-desk/main/plugins/v2/{channel}.json");
    if let Ok(bytes) = get(&url, 1024 * 1024).await {
        if let Ok(catalog) = serde_json::from_slice::<Vec<Value>>(&bytes) {
            for mut x in catalog.into_iter().filter(valid) {
                let parse =
                    |v: &Value| semver::Version::parse(v["version"].as_str().unwrap()).unwrap();
                if parse(&x).pre.is_empty() != (channel == "stable") {
                    continue;
                }
                x["local"] = false.into();
                if let Some(existing) = items.iter_mut().find(|i| i["id"] == x["id"]) {
                    if parse(&x) > parse(existing) {
                        *existing = x
                    }
                } else {
                    items.push(x)
                }
            }
        }
    }
    Ok(items)
}
pub async fn fetch(s: &Store, x: &Value) -> R<Vec<u8>> {
    if !valid(x) {
        return Err("目录条目无效".into());
    }
    let id = x["id"].as_str().unwrap();
    let version = x["version"].as_str().unwrap();
    if x["local"] == true {
        return fs::read(s.payload.join("packages").join(format!("{id}-plugin.zip"))).map_err(err);
    }
    get(
        &format!(
            "https://github.com/hongmengchen/{id}/releases/download/desktop-v{version}/{id}-plugin.zip"
        ),
        LIMIT,
    )
    .await
}
pub fn stage(s: &Store, x: &Value, bytes: Vec<u8>) -> R<String> {
    if !valid(x) || bytes.len() as u64 > LIMIT {
        return Err("插件无效".into());
    }
    let id = x["id"].as_str().unwrap();
    let hash = hex::encode(Sha256::digest(&bytes));
    if x["sha256"] != hash {
        return Err("插件校验失败，原版本已保留".into());
    }
    let root = s.cache.join("plugins").join(id);
    fs::create_dir_all(&root).map_err(err)?;
    let tmp = tempfile::tempdir_in(&root).map_err(err)?;
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(err)?;
    let mut names = HashSet::new();
    let mut remaining = LIMIT;
    if zip.len() > 5000 {
        return Err("插件文件过多".into());
    }
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(err)?;
        let raw_name = entry.name().map_err(err)?;
        let name = raw_name.trim_end_matches('/');
        if !safe(name) || !names.insert(name.to_lowercase()) || entry.is_symlink() {
            return Err("包内路径无效".into());
        }
        if entry.is_dir() {
            continue;
        }
        let path = tmp.path().join(name);
        fs::create_dir_all(path.parent().unwrap()).map_err(err)?;
        let mut f = fs::File::create_new(path).map_err(err)?;
        let n = std::io::copy(&mut entry.take(remaining + 1), &mut f).map_err(err)?;
        remaining = remaining.checked_sub(n).ok_or("解压内容超过限制")?;
    }
    let verify = |root: &std::path::Path| -> R<()> {
        let m = Manifest::read(root, id)?;
        if x["version"] != m.version || x["permissions"] != serde_json::json!(m.permissions) {
            return Err("清单与目录不一致".into());
        }
        Ok(())
    };
    verify(tmp.path())?;
    let dest = root.join(&hash);
    if dest.exists() {
        // The previous transaction may have failed after staging but before activation.
        // Only reuse byte-identical regular files, including an identical directory tree.
        fn same(a: &std::path::Path, b: &std::path::Path) -> R<()> {
            if b.is_symlink() || a.is_dir() != b.is_dir() {
                return Err("本地文件冲突".into());
            }
            if a.is_dir() {
                if fs::read_dir(a).map_err(err)?.count() != fs::read_dir(b).map_err(err)?.count() {
                    return Err("本地目录不一致".into());
                }
                for entry in fs::read_dir(a).map_err(err)? {
                    let f = entry.map_err(err)?;
                    same(&f.path(), &b.join(f.file_name()))?;
                }
            } else if fs::read(a).map_err(err)? != fs::read(b).map_err(err)? {
                return Err("本地副本被修改".into());
            }
            Ok(())
        }
        same(tmp.path(), &dest)?;
        return Ok(hash);
    }
    fs::rename(tmp.path(), dest).map_err(err)?;
    Ok(hash)
}
/// Removes cached package versions that are neither active nor the rollback target.
/// A freshly staged package is not referenced by the index until `change` succeeds, so only
/// directories untouched for `grace` are eligible. Deletion is best effort: a version that is
/// still in use (Windows file lock) is simply retried on the next sweep.
pub fn prune_older_than(s: &Store, id: &str, grace: std::time::Duration) -> usize {
    let Ok(index) = s.index() else { return 0 };
    let Some(slot) = index.slots.get(id) else { return 0 };
    let (Some(active), keep) = (&slot.active, &slot.previous) else { return 0 };
    let Ok(entries) = fs::read_dir(s.cache.join("plugins").join(id)) else { return 0 };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_version = name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit());
        let in_use = &name == active || keep.as_ref().is_some_and(|k| &name == k);
        let path = entry.path();
        if !is_version || in_use || path.is_symlink() || !path.is_dir() {
            continue;
        }
        let idle = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= grace);
        if idle && fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}
pub fn prune(s: &Store, id: &str) -> usize {
    prune_older_than(s, id, std::time::Duration::from_secs(600))
}
pub fn prune_all(s: &Store) -> usize {
    s.index()
        .map(|i| i.slots.keys().map(|id| prune(s, id)).sum())
        .unwrap_or(0)
}
pub fn change(s: &Store, id: &str, action: &str, hash: Option<String>) -> R<()> {
    s.edit(id, |p| {
        if p.locked {
            return Err("请先解锁版本".into());
        }
        match action {
            "remove" => {
                *p = Slot {
                    removed: true,
                    ..Default::default()
                };
                return Ok(());
            }
            "install" => {
                if !p.removed && hash.is_some() && p.active == hash {
                    return Err("已安装相同版本".into());
                }
                if hash.is_none() {
                    return Err("缺少安装包摘要，请刷新插件目录后重试".into());
                }
                p.previous = p.active.take();
                p.active = hash;
                p.removed = false;
                p.disabled = false;
            }
            "rollback" => {
                if p.previous.is_none() {
                    return Err("没有可回退版本".into());
                }
                std::mem::swap(&mut p.active, &mut p.previous)
            }
            _ => return Err("未知操作".into()),
        }
        Manifest::read(&s.root(id, p)?, id)?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;
    fn package(version: &str, path: &str) -> (Value, Vec<u8>) {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let m = json!({"id":"argo-token","name":"Argo","protocol":2,"version":version,"platforms":["win32-x64"],"engines":{"harnessDesk":"^2.0.0"},"entries":{"cli":{"runtime":"native","file":"argo-token.exe"},"tui":{"runtime":"native","file":"argo-token.exe"}}});
        for (name, data) in [("plugin.json", m.to_string()), (path, "dummy".into())] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(data.as_bytes()).unwrap();
        }
        let data = zip.finish().unwrap().into_inner();
        (
            json!({"id":"argo-token","platform":"win32-x64","version":version,"protocol":2,"sha256":hex::encode(Sha256::digest(&data)),"permissions":[]}),
            data,
        )
    }
    #[test]
    fn connect_and_sessions_install_from_candidate() {
        let Some(dir) = std::env::var_os("HMCK_CANDIDATE") else { return };
        let dir = std::path::PathBuf::from(dir);
        if !dir.join("harness-connect.json").is_file() { return }
        let (_temp, s) = fixture();
        for id in ["harness-connect", "harness-sessions"] {
            let row: Value = serde_json::from_slice(&fs::read(dir.join(format!("{id}.json"))).unwrap()).unwrap();
            assert!(valid(&row));
            let bytes = fs::read(dir.join(format!("{id}-plugin.zip"))).unwrap();
            let hash = stage(&s, &row, bytes).unwrap();
            change(&s, id, "install", Some(hash)).unwrap();
            let (_, manifest) = s.lookup(id).unwrap();
            assert_eq!(manifest.entries.gui.as_deref(), Some("ui/index.html"));
            assert!(manifest.permissions.iter().any(|p| p == "lan"));
        }
        assert_eq!(s.inventory().unwrap().len(), 2);
        change(&s, "harness-connect", "remove", None).unwrap();
        assert_eq!(s.inventory().unwrap()[0]["id"], "harness-sessions");
    }

    #[test]
    fn install_and_discover_gui_only_quotes() {
        let (_dir, s) = fixture();
        let id = "dev-quotes";
        let manifest = json!({"id":id,"name":"开发金句 Dev Quotes","protocol":2,"version":"1.0.0","platforms":["win32-x64"],"engines":{"harnessDesk":"^2.0.0"},"entries":{"gui":"ui/index.html"},"permissions":[]});
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, contents) in [
            ("plugin.json", manifest.to_string()),
            ("ui/index.html", "<!doctype html>".into()),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        let data = zip.finish().unwrap().into_inner();
        let row = json!({"id":id,"version":"1.0.0","platform":"win32-x64","protocol":2,"permissions":[],"sha256":hex::encode(Sha256::digest(&data))});
        assert!(s.inventory().unwrap().is_empty());
        let hash = stage(&s, &row, data).unwrap();
        change(&s, id, "install", Some(hash)).unwrap();
        assert_eq!(s.inventory().unwrap()[0]["id"], id);
        assert_eq!(
            s.lookup(id).unwrap().1.entries.gui.as_deref(),
            Some("ui/index.html")
        );
        change(&s, id, "remove", None).unwrap();
        assert!(s.inventory().unwrap().is_empty());
    }

    #[test]
    fn prune_keeps_active_and_previous_only() {
        let (_d, s) = fixture();
        let id = "argo-token";
        let mut hashes = vec![];
        for version in ["2.0.1", "2.0.2", "2.0.3"] {
            let (entry, data) = package(version, "argo-token.exe");
            let hash = stage(&s, &entry, data).unwrap();
            change(&s, id, "install", Some(hash.clone())).unwrap();
            hashes.push(hash);
        }
        let dir = |h: &str| s.cache.join("plugins").join(id).join(h);
        // A just-staged package that is not activated yet must survive the default grace period.
        assert_eq!(prune(&s, id), 0);
        assert!(dir(&hashes[0]).exists());
        let removed = prune_older_than(&s, id, std::time::Duration::ZERO);
        assert_eq!(removed, 1);
        assert!(!dir(&hashes[0]).exists(), "oldest version is collected");
        assert!(dir(&hashes[1]).exists(), "rollback target is kept");
        assert!(dir(&hashes[2]).exists(), "active version is kept");
        change(&s, id, "rollback", None).unwrap();
        assert_eq!(s.lookup(id).unwrap().1.version, "2.0.2");
    }
    #[test]
    fn activate_rollback_reject_and_reinstall() {
        let (_d, s) = fixture();
        let id = "argo-token";
        for version in ["2.0.1", "2.0.2"] {
            let (entry, data) = package(version, "argo-token.exe");
            let hash = stage(&s, &entry, data.clone()).unwrap();
            assert_eq!(hash, stage(&s, &entry, data).unwrap());
            change(&s, id, "install", Some(hash)).unwrap();
            assert_eq!(s.lookup(id).unwrap().1.version, version);
        }
        let (mut x, b) = package("2.0.3", "argo-token.exe");
        x["permissions"] = json!(["unreviewed"]);
        assert!(stage(&s, &x, b).is_err());
        let (x, b) = package("2.0.4", "../argo-token.exe");
        assert!(stage(&s, &x, b).is_err());
        assert!(stage(&s, &x, vec![]).is_err());
        assert_eq!(s.lookup(id).unwrap().1.version, "2.0.2");
        s.edit(id, |p| {
            p.locked = true;
            Ok(())
        })
        .unwrap();
        assert!(change(&s, id, "rollback", None).is_err());
        s.edit(id, |p| {
            p.locked = false;
            Ok(())
        })
        .unwrap();
        change(&s, id, "rollback", None).unwrap();
        assert_eq!(s.lookup(id).unwrap().1.version, "2.0.1");
        s.edit(id, |p| {
            p.disabled = true;
            Ok(())
        })
        .unwrap();
        assert!(s.lookup(id).is_err());
        change(&s, id, "remove", None).unwrap();
        assert!(s.lookup(id).is_err());
    }
}
