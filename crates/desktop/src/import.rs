//! Explicit v1 -> v2 import. Both roots come from Store, never from the UI.
//! One selectable row per product. Count files, not bytes or user records.
//! Git preview compares paths. Other previews only walk metadata. Apply re-plans the selection, stages validated
//! files, then publishes without replacement. No plugin or sync code runs here.

use crate::manifest::{err, DESK, R};
use crate::store::Store;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::{self, Metadata, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
};
use tempfile::NamedTempFile;

const GIT: &str = "git-branch-manager";
const SESSIONS: &str = "harness-sessions";
const STATS: &str = "skill-stats";
const PRODUCTS: [(&str, &str); 4] = [
    (DESK, "Harness Desk 外观"),
    (GIT, "Git Branch Manager 仓库设置（同步关闭）"),
    (SESSIONS, "Harness Sessions 设置、笔记和附件"),
    (STATS, "Skill Stats 设置"),
];
const MIB: u64 = 1024 * 1024;

pub fn allowed(store: &Store, id: &str) -> bool {
    (store.product == DESK || store.product == id) && PRODUCTS.iter().any(|(k, _)| *k == id)
}

fn legacy_root(store: &Store) -> R<&Path> {
    let root = &store.data;
    if !root.is_absolute() || root.file_name().and_then(|s| s.to_str()) != Some("v2") {
        return Err("无效的 v2 配置根目录".into());
    }
    inspect(root, true)?;
    root.parent().ok_or_else(|| "找不到旧版配置目录".into())
}

fn link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // FILE_ATTRIBUTE_REPARSE_POINT includes directory junctions.
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

// Check each component without following even in-root links. canonicalize()
// alone would silently accept an alias, or a dangling link at the destination.
fn inspect(path: &Path, directory: bool) -> R<Option<Metadata>> {
    // Reject traversal before returning early for a missing ancestor.
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, Component::CurDir | Component::ParentDir))
    {
        return Err("导入路径越界".into());
    }
    let mut cursor = PathBuf::new();
    for part in path.components() {
        cursor.push(part);
        if !matches!(part, Component::Normal(_)) {
            continue;
        }
        let meta = match fs::symlink_metadata(&cursor) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(err(e)),
        };
        let want_dir = cursor != path || directory;
        if link(&meta) || (want_dir && !meta.is_dir()) || (!want_dir && !meta.is_file()) {
            return Err("导入路径中存在链接或异常文件，请检查配置目录".into());
        }
        if cursor == path {
            return Ok(Some(meta));
        }
    }
    Err("无效的导入路径".into())
}

fn read_checked(path: &Path, limit: u64) -> R<Vec<u8>> {
    let meta = inspect(path, false)?.ok_or("导入文件已移除，请重新预览")?;
    if meta.len() > limit {
        return Err("导入文件超过大小限制".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000).share_mode(1); // OPEN_REPARSE_POINT, FILE_SHARE_READ
    }
    let file = options.open(path).map_err(err)?;
    let opened = file.metadata().map_err(err)?;
    if link(&opened) || !opened.is_file() || opened.len() != meta.len() {
        return Err("导入文件已变化".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened.nlink() != 1 || opened.dev() != meta.dev() || opened.ino() != meta.ino() {
            return Err("不允许导入硬链接或已替换的文件".into());
        }
    }
    let mut bytes = Vec::new();
    (&file)
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(err)?;
    let after = inspect(path, false)?.ok_or("导入文件已移除")?;
    if bytes.len() as u64 != meta.len() || meta.modified().ok() != after.modified().ok() {
        return Err("读取期间文件已变化，请关闭旧版后重试".into());
    }
    Ok(bytes)
}

fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn hash_name(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Clone, Copy)]
enum Kind {
    Desktop,
    Settings(&'static str),
    Owned,
    Links,
    Session,
    Markdown,
    Image,
}

impl Kind {
    fn limit(self) -> u64 {
        match self {
            Self::Image => 8 * MIB,
            Self::Markdown => MIB,
            Self::Session => 65536,
            Self::Owned => 4096,
            _ => 4 * MIB,
        }
    }
}

struct Item {
    src: PathBuf,
    relative: PathBuf,
    kind: Kind,
}

fn names(dir: &Path) -> R<Vec<String>> {
    if inspect(dir, true)?.is_none() {
        return Ok(Vec::new());
    }
    let mut result = Vec::new();
    for entry in fs::read_dir(dir).map_err(err)? {
        let name = entry
            .map_err(err)?
            .file_name()
            .into_string()
            .map_err(|_| "笔记文件名无效")?;
        if !crate::manifest::safe(&name) || name.contains('/') {
            return Err("笔记路径越界".into());
        }
        if matches!(name.as_str(), ".editing" | ".links-editing") {
            return Err("旧版笔记正在编辑，请关闭后重试".into());
        }
        result.push(name);
    }
    result.sort();
    Ok(result)
}

fn image_name(name: &str) -> R<(&str, &str)> {
    let (hash, ext) = name.split_once('.').ok_or("笔记附件缺少扩展名")?;
    if !hash_name(hash) || !matches!(ext, "png" | "jpeg" | "webp") {
        return Err("笔记附件名称无效".into());
    }
    Ok((hash, ext))
}

fn plan(store: &Store, id: &'static str) -> R<Vec<Item>> {
    let old = legacy_root(store)?.join(id);
    let mut files = Vec::new();
    let mut add = |src: PathBuf, relative: PathBuf, kind: Kind| -> R<()> {
        let Some(meta) = inspect(&src, false)? else {
            return Ok(());
        };
        if meta.len() > kind.limit() {
            return Err("旧版文件过大，请先检查备份".into());
        }
        let relative = Path::new(id).join(relative);
        if inspect(&store.data.join(&relative), false)?.is_none() {
            files.push(Item {
                src,
                relative,
                kind,
            });
        }
        Ok(())
    };
    let desktop = if id == DESK {
        "settings.json"
    } else {
        "desktop.json"
    };
    add(old.join(desktop), "desktop-v2.json".into(), Kind::Desktop)?;
    if id != DESK {
        add(
            old.join("settings.json"),
            "settings.json".into(),
            Kind::Settings(id),
        )?;
    }
    if id == STATS {
        add(
            old.join("owned-repository.json"),
            "owned-repository.json".into(),
            Kind::Owned,
        )?;
    }
    if id == SESSIONS {
        let notes = old.join("notes");
        let mut links = false;
        for owner in names(&notes)? {
            if owner == "links.json" {
                links = true;
                continue;
            }
            if !hash_name(&owner) {
                return Err("无法识别的笔记目录".into());
            }
            let sub = Path::new("notes").join(owner);
            for name in names(&old.join(&sub))? {
                let rel = sub.join(&name);
                match name.as_str() {
                    "note.md" => add(old.join(&rel), rel, Kind::Markdown)?,
                    "session.json" => add(old.join(&rel), rel, Kind::Session)?,
                    "assets" => {
                        for image in names(&old.join(&rel))? {
                            image_name(&image)?;
                            let asset = rel.join(image);
                            add(old.join(&asset), asset, Kind::Image)?;
                        }
                    }
                    _ => return Err("笔记目录含未知文件，请先检查备份".into()),
                }
            }
        }
        // Only publish the link index after the underlying notes.
        if links {
            add(
                notes.join("links.json"),
                "notes/links.json".into(),
                Kind::Links,
            )?;
        }
    }
    Ok(files)
}

// The v2 worker writes an empty settings file on first launch. Plan Git by
// repository identity, independently of the no-clobber file importer.
pub fn git_rows(store: &Store) -> R<Vec<Value>> {
    if !allowed(store, GIT) {
        return Err("不能从此工具导入 Git 仓库".into());
    }
    let file = Path::new(GIT).join("settings.json");
    let source = legacy_root(store)?.join(&file);
    if inspect(&source, false)?.is_none() {
        return Ok(vec![]);
    }
    let read_json = |path: &Path| -> R<Value> {
        serde_json::from_slice(&read_checked(path, 4 * MIB)?)
            .map_err(|_| "分支设置 JSON 无效，请核对备份".into())
    };
    let key = |s: &str| s.replace('\\', "/").trim_end_matches('/').to_lowercase();
    let mut known = BTreeSet::new();
    let current = store.data.join(&file);
    if inspect(&current, false)?.is_some() {
        let value = read_json(&current)?;
        let rows = value["repos"].as_array().ok_or("新版仓库列表格式无效")?;
        for row in rows {
            known.insert(key(row["path"].as_str().ok_or("新版仓库路径无效")?));
        }
    }
    let old = settings(Kind::Settings(GIT), &read_json(&source)?)?;
    Ok(old["repos"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| known.insert(key(row["path"].as_str().unwrap())))
        .cloned()
        .collect())
}

pub fn preview(store: &Store) -> R<Vec<Value>> {
    let mut rows = Vec::new();
    for (id, name) in PRODUCTS {
        if allowed(store, id) {
            if id == GIT {
                let repos = match git_rows(store) {
                    Ok(rows) => rows,
                    Err(reason) => {
                        rows.push(json!({"id":id,"name":reason,"count":0}));
                        continue;
                    }
                };
                if !repos.is_empty() {
                    rows.push(json!({"id":id,"name":name,"count":repos.len(),"unit":"个仓库","paths":repos.iter().map(|r|&r["path"]).collect::<Vec<_>>()}));
                }
                continue;
            }
            let count = plan(store, id)?.len();
            if count > 0 {
                rows.push(json!({"id":id, "name":name, "count":count}));
            }
        }
    }
    Ok(rows)
}

// Paths in preferences are inert strings. Do not open, expand or resolve them.
// Reject UNC/device paths, drive-relative paths, streams and traversal.
fn local_path(value: &Value) -> Option<&str> {
    let s = value.as_str()?;
    if s.len() > 32767 || s.chars().any(char::is_control) {
        return None;
    }
    let bytes = s.as_bytes();
    let rest = if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
    {
        &s[3..]
    } else {
        s.strip_prefix('/')?
    };
    if rest.is_empty()
        || rest.starts_with(['/', '\\'])
        || rest.contains(':')
        || rest.split(['/', '\\']).any(|c| c.ends_with(['.', ' ']))
    {
        return None;
    }
    Some(s)
}

fn theme(v: &Value) -> &str {
    match v.as_str() {
        Some("light") => "light",
        Some("dark") => "dark",
        _ => "system",
    }
}

// All settings use positive lists. Neither an unknown future opt-in nor a
// nested credential/command can be copied by adding fields to v1 JSON.
fn settings(kind: Kind, v: &Value) -> R<Value> {
    if !v.is_object() {
        return Err("旧版设置格式错误".into());
    }
    match kind {
        Kind::Desktop => Ok(json!({"theme":theme(&v["theme"]), "autostart":false, "pet":false})),
        Kind::Settings(GIT) => {
            let rows: &[Value] = match v.get("repos") {
                Some(Value::Array(rows)) => rows.as_slice(),
                Some(_) => return Err("仓库列表格式错误".into()),
                None if v.get("path").is_some() => std::slice::from_ref(v),
                None => &[],
            };
            let mut repos = Vec::new();
            for row in rows {
                let path = local_path(&row["path"]).ok_or("仓库路径无效，未导入")?;
                let branch = row["branch"].as_str().unwrap_or_default();
                if branch.len() > 1024
                    || branch.starts_with('-')
                    || branch.contains("..")
                    || branch
                        .chars()
                        .any(|c| c.is_control() || " ~^:?*[\\".contains(c))
                {
                    return Err("仓库分支名无效".into());
                }
                let minutes = row["minutes"]
                    .as_u64()
                    .filter(|n| (1..=1440).contains(n))
                    .unwrap_or(15);
                let mut item = json!({"path":path,"branch":branch,"minutes":minutes,"enabled":false,"cleanupEnabled":false});
                if let Some(logo) = local_path(&row["logoPath"]) {
                    item["logoPath"] = json!(logo);
                }
                repos.push(item);
            }
            Ok(json!({"repos":repos, "updates":{"autoDownload":false, "autoInstall":false}}))
        }
        Kind::Settings(SESSIONS) => {
            let mut out = json!({});
            for key in ["finalOnly", "noteAutoSort", "showSessionContent"] {
                if let Some(b) = v[key].as_bool() {
                    out[key] = json!(b);
                }
            }
            if matches!(v["listView"].as_str(), Some("projects" | "recent")) {
                out["listView"] = v["listView"].clone();
            }
            if v["notePin"].is_object() {
                for key in ["enabled", "pendingOnly", "onePerNote"] {
                    out["notePin"][key] = json!(v["notePin"][key].as_bool().unwrap_or(false));
                }
            }
            Ok(out)
        }
        Kind::Owned => {
            let repo = v["Repository"].as_str().ok_or("技能仓库绑定无效")?;
            let (owner, name) = repo.split_once('/').ok_or("技能仓库格式无效")?;
            if !(1..=39).contains(&owner.len())
                || !(1..=100).contains(&name.len())
                || owner.starts_with('-')
                || owner.ends_with('-')
                || !owner
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
                || name.ends_with('.')
                || name.contains("..")
            {
                return Err("请重新绑定技能仓库".into());
            }
            Ok(json!({"Repository":repo}))
        }
        Kind::Settings(STATS) => {
            let mut out = json!({"Theme":theme(v.get("Theme").unwrap_or(&v["theme"]))});
            for key in [
                "Codex",
                "Claude",
                "Antigravity",
                "Projects",
                "Repositories",
                "Magpie",
            ] {
                if let Some(path) = local_path(&v[key]) {
                    out[key] = json!(path);
                }
            }
            Ok(out)
        }
        _ => Err("不支持的设置类型".into()),
    }
}

fn validate_links(v: &Value) -> R<()> {
    let mut seen = BTreeSet::new();
    for row in v.as_array().ok_or("笔记关联格式错误")? {
        let owner = row["owner"].as_str().ok_or("缺少笔记归属")?;
        let provider = row["provider"].as_str().ok_or("缺少会话来源")?;
        let id = row["id"].as_str().ok_or("缺少会话标识")?;
        if !hash_name(owner)
            || !matches!(provider, "codex" | "claude" | "antigravity")
            || id.is_empty()
            || id.encode_utf16().count() > 512
            || id.chars().any(char::is_control)
            || !seen.insert((provider, id))
            || digest(&serde_json::to_vec(&(provider, id)).map_err(err)?) == owner
        {
            return Err("笔记关联无效或重复".into());
        }
    }
    Ok(())
}

impl Item {
    fn contents(&self) -> R<Vec<u8>> {
        let data = read_checked(&self.src, self.kind.limit())?;
        match self.kind {
            Kind::Image => {
                let (hash, ext) = image_name(
                    self.src
                        .file_name()
                        .and_then(|s| s.to_str())
                        .ok_or("附件名无效")?,
                )?;
                let valid = match ext {
                    "png" => data.starts_with(b"\x89PNG\r\n\x1a\n"),
                    "jpeg" => data.starts_with(&[0xff, 0xd8, 0xff]),
                    "webp" => {
                        data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP".as_slice())
                    }
                    _ => false,
                };
                if !valid || digest(&data) != hash {
                    return Err("笔记附件格式或 SHA-256 校验失败".into());
                }
            }
            Kind::Markdown => {
                std::str::from_utf8(&data).map_err(|_| "笔记不是 UTF-8 文本")?;
            }
            kind => {
                let value: Value =
                    serde_json::from_slice(&data).map_err(|_| "旧版 JSON 损坏，请先检查备份")?;
                match kind {
                    Kind::Session if value.is_object() => (),
                    Kind::Session => return Err("笔记元数据无效".into()),
                    Kind::Links => validate_links(&value)?,
                    _ => return serde_json::to_vec_pretty(&settings(kind, &value)?).map_err(err),
                }
            }
        }
        Ok(data)
    }
}

struct Staged {
    path: PathBuf,
    temp: Option<tempfile::TempPath>,
    sha: String,
}

fn stage(root: &Path, item: Item) -> R<Staged> {
    let data = item.contents()?;
    inspect(root, true)?.ok_or("导入目录已移除")?;
    let mut temp = NamedTempFile::new_in(root).map_err(err)?;
    temp.write_all(&data).map_err(err)?;
    temp.as_file().sync_all().map_err(err)?;
    Ok(Staged {
        path: item.relative,
        temp: Some(temp.into_temp_path()),
        sha: digest(&data),
    })
}

// Only remove files this invocation actually published, and never undo a
// concurrent edit. Entries in an old or user-supplied receipt are not trusted.
fn rollback(root: &Path, published: &[Staged]) -> bool {
    let mut complete = true;
    for item in published.iter().rev() {
        let path = root.join(&item.path);
        match inspect(&path, false) {
            Ok(None) => continue,
            Ok(Some(_))
                if read_checked(&path, 8 * MIB).is_ok_and(|bytes| digest(&bytes) == item.sha) =>
            {
                if fs::remove_file(path).is_err() {
                    complete = false;
                }
            }
            _ => complete = false,
        }
    }
    complete
}

fn publish(root: &Path, batch: &mut [Staged]) -> R<String> {
    inspect(root, true)?.ok_or("导入目录已移除")?;
    // Keep a relative path + digest receipt for a later manual rollback.
    // No old program data, note bodies or absolute user paths in the receipt.
    let entries: Vec<Value> = batch
        .iter()
        .map(|item| {
            json!({
                "path":item.path.to_string_lossy().replace('\\',"/"), "sha256":item.sha
            })
        })
        .collect();
    let mut receipt = tempfile::Builder::new()
        .prefix("import-")
        .suffix(".json")
        .tempfile_in(root)
        .map_err(err)?;
    let name = receipt
        .path()
        .file_name()
        .ok_or("导入记录名无效")?
        .to_string_lossy()
        .into_owned();
    receipt
        .write_all(&serde_json::to_vec_pretty(&entries).map_err(err)?)
        .map_err(err)?;
    receipt.as_file().sync_all().map_err(err)?;
    let receipt = receipt.into_temp_path().keep().map_err(err)?;

    for i in 0..batch.len() {
        let item = &mut batch[i];
        let mut commit = || -> R<()> {
            let path = root.join(&item.path);
            let parent = path.parent().ok_or("目标目录无效")?;
            if inspect(parent, true)?.is_none() {
                fs::create_dir_all(parent).map_err(err)?;
            }
            if inspect(&path, false)?.is_some() {
                return Err("目标文件已存在，请重新预览".into());
            }
            let temp = item.temp.take().ok_or("缺少暂存文件")?;
            if digest(&read_checked(&temp, 8 * MIB)?) != item.sha {
                return Err("暂存文件已变化".into());
            }
            temp.persist_noclobber(&path).map_err(err)
        };
        if let Err(reason) = commit() {
            if rollback(root, &batch[..i]) {
                let _ = fs::remove_file(receipt);
                return Err(format!("导入失败，已回退本次新增文件。{reason}"));
            }
            return Err(format!(
                "导入中止，部分文件已变化，请按 {name} 人工复核。{reason}"
            ));
        }
    }
    Ok(format!("已导入 {} 个文件，旧版数据未改动。请重启工具。回退时请先退出工具，按 v2/{name} 核对摘要，仅移除本次新增且未修改的文件。",batch.len()))
}

pub fn apply(store: &Store, ids: Vec<String>) -> R<String> {
    if ids.is_empty() || ids.iter().any(|id| !allowed(store, id)) {
        return Err("请选择允许导入的工具".into());
    }
    let mut items = Vec::new();
    for (id, _) in PRODUCTS {
        if ids.iter().any(|selected| selected == id) {
            items.extend(plan(store, id)?);
        }
    }
    if items.is_empty() {
        return Ok("没有可新增的文件，未覆盖已有数据".into());
    }
    fs::create_dir_all(&store.data).map_err(err)?;
    inspect(&store.data, true)?;
    let mut batch = items
        .into_iter()
        .map(|item| stage(&store.data, item))
        .collect::<R<Vec<_>>>()?;
    publish(&store.data, &mut batch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::fixture;

    fn put(path: &Path, bytes: impl AsRef<[u8]>) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn old(s: &Store, path: &str) -> PathBuf {
        s.data.parent().unwrap().join(path)
    }

    fn value(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn broken_git_data_does_not_block_other_imports() {
        let (_tmp, s) = fixture();
        assert!(preview(&s).unwrap().is_empty());
        let src = old(&s, "harness-desk/settings.json");
        let original =
            br#"{"theme":"dark","autostart":true,"pet":true,"sync":true,"hooks":["unsafe"]}"#;
        put(&src, original);
        put(&old(&s, "git-branch-manager/settings.json"), b"malformed");
        let rows = preview(&s).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["count"], 1);
        assert_eq!(rows[0].as_object().unwrap().len(), 3);
        assert!(!s.data.exists());
        assert!(apply(&s, vec![]).is_err());
        assert!(apply(&s, vec![DESK.into(), "../other".into()]).is_err());
        assert!(!s.data.exists());
        apply(&s, vec![DESK.into(), DESK.into()]).unwrap();
        assert_eq!(
            s.settings().unwrap(),
            json!({"theme":"dark","autostart":false,"pet":false})
        );
        assert_eq!(fs::read(src).unwrap(), original);
        assert!(!s.data.join(GIT).exists());
        put(&s.settings_path(), b"mine");
        apply(&s, vec![DESK.into()]).unwrap();
        assert_eq!(fs::read(s.settings_path()).unwrap(), b"mine");
    }

    #[test]
    fn owned_repo_is_allowlisted_and_never_replaced() {
        let (_tmp, s) = fixture();
        let file = "skill-stats/owned-repository.json";
        put(&old(&s, file), r#"{"Repository":"../bad"}"#);
        assert!(apply(&s, vec![STATS.into()]).is_err());
        put(
            &old(&s, file),
            r#"{"Repository":"owner/repo","private":"ignored"}"#,
        );
        apply(&s, vec![STATS.into()]).unwrap();
        assert_eq!(
            value(&s.data.join(file)),
            json!({"Repository":"owner/repo"})
        );
        assert!(preview(&s).unwrap().is_empty());
    }

    #[test]
    fn git_rows_include_missing_even_after_worker_initialization() {
        let (_tmp, s) = fixture();
        let f = "git-branch-manager/settings.json";
        put(
            &old(&s, f),
            r#"{"repos":[{"path":"C:/a","enabled":true},{"path":"C:/b","branch":"dev","minutes":5,"logoPath":"C:/logos/b.png","cleanupEnabled":true},{"path":"c:/B/"}]}"#,
        );
        put(&s.data.join(f), r#"{"repos":[]}"#);
        assert_eq!(preview(&s).unwrap()[0]["count"], 2);
        put(
            &s.data.join(f),
            r#"{"repos":[{"path":"c:/A","branch":"other"}]}"#,
        );
        let rows = git_rows(&s).unwrap();
        assert_eq!(
            rows,
            vec![
                json!({"path":"C:/b","branch":"dev","minutes":5,"logoPath":"C:/logos/b.png","enabled":false,"cleanupEnabled":false})
            ]
        );
        put(
            &s.data.join(f),
            r#"{"repos":[{"path":"C:/a"},{"path":"C:/b"}]}"#,
        );
        assert!(preview(&s).unwrap().is_empty());
    }

    #[test]
    fn standalone_cannot_import_other_products_and_sync_is_disabled() {
        let (_tmp, mut s) = fixture();
        s.product = GIT.into();
        put(&old(&s, "harness-sessions/settings.json"), b"{}");
        let file = "git-branch-manager/settings.json";
        put(&old(&s,file),br#"{"repos":[{"path":"C:/fake/test","branch":"main","enabled":true,
            "minutes":30,"cleanupEnabled":true,"secret":"ignored"}],"sync":true,"updates":{"autoInstall":true}}"#);
        assert_eq!(preview(&s).unwrap().len(), 1);
        assert!(apply(&s, vec![SESSIONS.into()]).is_err());
        apply(&s, vec![GIT.into()]).unwrap();
        let v = value(&s.data.join(file));
        assert_eq!(
            v["repos"][0],
            json!({"path":"C:/fake/test","branch":"main","minutes":30,"enabled":false,"cleanupEnabled":false})
        );
        assert_eq!(v["updates"]["autoInstall"], false);
        assert!(v.get("sync").is_none());
        for path in ["../other", "C:/a/../b", r"\\server\share", r"C:\a:stream"] {
            assert!(local_path(&json!(path)).is_none());
        }
    }

    #[test]
    fn notes_and_validated_images_round_trip_without_overwriting() {
        let (_tmp, s) = fixture();
        let id = "a".repeat(64);
        let note = format!("{SESSIONS}/notes/{id}");
        let png = b"\x89PNG\r\n\x1a\nfixture";
        let image = format!("{note}/assets/{}.png", digest(png));
        let body = format!("{note}/note.md");
        put(&old(&s, &image), png);
        put(&old(&s, &body), "中文笔记");
        put(
            &old(&s, &format!("{note}/session.json")),
            br#"{"id":"sample","provider":"codex"}"#,
        );
        put(
            &old(&s, "harness-sessions/notes/links.json"),
            json!([{"owner":id,"provider":"claude","id":"example"}]).to_string(),
        );
        let settings = "harness-sessions/settings.json";
        put(
            &old(&s, settings),
            br#"{"finalOnly":false,"listView":"recent","hooks":true,"sync":true}"#,
        );
        assert_eq!(preview(&s).unwrap()[0]["count"], 5);
        apply(&s, vec![SESSIONS.into()]).unwrap();
        assert_eq!(fs::read(s.data.join(&image)).unwrap(), png);
        assert_eq!(fs::read_to_string(s.data.join(&body)).unwrap(), "中文笔记");
        assert_eq!(
            value(&s.data.join(settings)),
            json!({"finalOnly":false,"listView":"recent"})
        );
        put(&s.data.join(&body), "v2");
        assert!(preview(&s).unwrap().is_empty());
        apply(&s, vec![SESSIONS.into()]).unwrap();
        assert_eq!(fs::read_to_string(s.data.join(body)).unwrap(), "v2");
    }

    #[test]
    fn invalid_attachment_aborts_the_whole_selection() {
        let (_tmp, s) = fixture();
        put(&old(&s, "harness-desk/settings.json"), b"{}");
        let bad = format!(
            "{SESSIONS}/notes/{}/assets/{}.png",
            "a".repeat(64),
            "b".repeat(64)
        );
        put(&old(&s, &bad), b"\x89PNG\r\n\x1a\ninvalid");
        assert!(apply(&s, vec![DESK.into(), SESSIONS.into()]).is_err());
        assert!(!s.settings_path().exists());
        assert!(!s.data.join(&bad).exists());
        assert!(image_name("../image.png").is_err());
        assert!(
            validate_links(&json!([{"owner":"../other","id":"a","provider":"codex"}])).is_err()
        );
    }

    #[test]
    fn reject_traversal_even_before_the_missing_directory_exists() {
        let (tmp, mut s) = fixture();
        s.data = tmp.path().join("missing/../config/v2");
        assert!(preview(&s).is_err());
        assert!(apply(&s, vec![DESK.into()]).is_err());
        assert!(!tmp.path().join("missing").exists());
    }

    #[test]
    fn editing_lock_and_invalid_json_stop_import() {
        let (_tmp, s) = fixture();
        let lock = old(&s, "harness-sessions/notes/.links-editing");
        put(&lock, b"busy");
        assert!(apply(&s, vec![SESSIONS.into()]).is_err());
        let file = "skill-stats/settings.json";
        put(&old(&s, file), b"{");
        assert!(apply(&s, vec![STATS.into()]).is_err());
        assert!(!s.data.join(file).exists());
        put(
            &old(&s, file),
            br#"{"Theme":"dark","Codex":"C:/fake","Claude":"../other","autostart":true}"#,
        );
        apply(&s, vec![STATS.into()]).unwrap();
        assert_eq!(
            value(&s.data.join(file)),
            json!({"Theme":"dark","Codex":"C:/fake"})
        );
    }

    #[test]
    fn late_collision_rolls_back_only_new_files() {
        let (_tmp, s) = fixture();
        put(&old(&s, "harness-desk/settings.json"), b"{}");
        let stats = "skill-stats/settings.json";
        put(
            &old(&s, stats),
            br#"{"Theme":"light","Codex":"C:/fake","autoStart":true}"#,
        );
        let mut items = plan(&s, DESK).unwrap();
        items.extend(plan(&s, STATS).unwrap());
        fs::create_dir_all(&s.data).unwrap();
        let mut batch: Vec<_> = items
            .into_iter()
            .map(|item| stage(&s.data, item).unwrap())
            .collect();
        put(&s.data.join(stats), "concurrent");
        assert!(publish(&s.data, &mut batch).is_err());
        assert_eq!(
            fs::read_to_string(s.data.join(stats)).unwrap(),
            "concurrent"
        );
        assert!(!s.settings_path().exists());
        put(&s.settings_path(), "changed");
        assert!(!rollback(&s.data, &batch[..1]));
        assert_eq!(fs::read_to_string(s.settings_path()).unwrap(), "changed");
    }

    #[cfg(any(windows, unix))]
    #[test]
    fn rejects_source_and_destination_directory_links() {
        let (tmp, s) = fixture();
        let target = tmp.path().join("other");
        put(&target.join("settings.json"), b"{}");
        let source = old(&s, SESSIONS);
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        #[cfg(unix)]
        use std::os::unix::fs::symlink as symlink_dir;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_dir;
        if let Err(e) = symlink_dir(&target, &source) {
            if cfg!(windows) && e.raw_os_error() == Some(1314) {
                return; // Windows without Developer Mode or symlink privilege.
            }
            panic!("{e}");
        }
        assert!(preview(&s).is_err());
        assert!(apply(&s, vec![SESSIONS.into()]).is_err());
        put(&old(&s, "skill-stats/settings.json"), b"{}");
        fs::create_dir_all(&s.data).unwrap();
        symlink_dir(&target, s.data.join(STATS)).unwrap();
        assert!(apply(&s, vec![STATS.into()]).is_err());
        assert_eq!(fs::read(target.join("settings.json")).unwrap(), b"{}");
    }
}
