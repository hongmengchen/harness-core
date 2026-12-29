use crate::manifest::*;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct Slot {
    pub disabled: bool,
    pub locked: bool,
    pub removed: bool,
    pub active: Option<String>,
    pub previous: Option<String>,
}
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct Index {
    pub slots: BTreeMap<String, Slot>,
}
#[derive(Clone)]
pub struct Store {
    pub data: PathBuf,
    pub payload: PathBuf,
    pub cache: PathBuf,
    pub product: String,
    pub version: semver::Version,
}
pub fn save(path: &Path, value: &impl Serialize) -> R<()> {
    let parent = path.parent().ok_or("目录不可用")?;
    fs::create_dir_all(parent).map_err(err)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(err)?;
    temp.write_all(&serde_json::to_vec_pretty(value).map_err(err)?)
        .map_err(err)?;
    temp.as_file().sync_all().map_err(err)?;
    temp.persist(path).map_err(err)?;
    Ok(())
}
fn read<T: serde::de::DeserializeOwned + Default>(path: &Path) -> R<T> {
    match fs::read(path) {
        Ok(b) => serde_json::from_slice(&b).map_err(err),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(err(e)),
    }
}
impl Store {
    pub fn new(payload: PathBuf, product: &str, version: semver::Version) -> R<Self> {
        let data = dirs::home_dir()
            .ok_or("无法定位用户目录")?
            .join(".config/hmck/v2");
        let cache = dirs::data_local_dir()
            .ok_or("无法定位应用目录")?
            .join("hmck/v2");
        Ok(Self {
            data,
            cache,
            payload,
            product: product.to_owned(),
            version,
        })
    }
    pub fn settings_path(&self) -> PathBuf {
        self.data.join(&self.product).join("desktop-v2.json")
    }
    pub fn settings(&self) -> R<Value> {
        let v: Value = read(&self.settings_path())?;
        Ok(if v.is_object() {
            v
        } else {
            json!({"theme":"system","autostart":false,"pet":false})
        })
    }
    pub fn index_path(&self) -> PathBuf {
        self.data.join(DESK).join("plugins.json")
    }
    pub fn index(&self) -> R<Index> {
        read(&self.index_path())
    }
    pub fn edit(&self, id: &str, update: impl FnOnce(&mut Slot) -> R<()>) -> R<()> {
        if self.product != DESK || !official(id) {
            return Err("不支持的插件".into());
        }
        let file = self.index_path();
        fs::create_dir_all(file.parent().unwrap()).map_err(err)?;
        let guard = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(file.with_extension("lock"))
            .map_err(err)?;
        guard
            .try_lock_exclusive()
            .map_err(|_| "目录正在更新，请重试")?;
        let mut index = self.index()?;
        update(index.slots.entry(id.to_owned()).or_default())?;
        save(&file, &index)
    }
    pub fn root(&self, id: &str, slot: &Slot) -> R<PathBuf> {
        if !official(id) || slot.removed {
            return Err("插件未安装".into());
        }
        if let Some(hash) = &slot.active {
            if hash.len() != 64 || !hash.bytes().all(|x| x.is_ascii_hexdigit()) {
                return Err("插件摘要无效".into());
            }
            return Ok(self.cache.join("plugins").join(id).join(hash));
        }
        Ok(self.payload.join("plugins").join(id))
    }
    pub fn manifest(&self, root: &Path, id: &str) -> R<Manifest> {
        let m = Manifest::read(root, id)?;
        if self.product == DESK {
            if let Some(min) = &m.min_desk_version {
                let required = semver::Version::parse(min).map_err(err)?;
                if self.version.cmp_precedence(&required).is_lt() {
                    return Err(format!("需要 Harness Desk {min} 或更高版本"));
                }
            }
        }
        Ok(m)
    }
    pub fn lookup(&self, id: &str) -> R<(PathBuf, Manifest)> {
        let slot = if self.product == DESK {
            self.index()?.slots.remove(id).unwrap_or_default()
        } else {
            if self.product != id {
                return Err("独立版不能访问其他插件".into());
            }
            Slot::default()
        };
        if slot.disabled {
            return Err("插件已停用".into());
        }
        let root = self.root(id, &slot)?;
        Ok((root.clone(), self.manifest(&root, id)?))
    }
    pub fn inventory(&self) -> R<Vec<Value>> {
        let mut index = self.index()?;
        let mut items = vec![];
        for id in BUILTINS
            .into_iter()
            .chain(TOKENS)
            .chain(GUI_ONLY)
            .chain(NATIVE_PLUGINS)
        {
            let slot = index.slots.remove(id).unwrap_or_default();
            if slot.removed || slot.active.is_none() {
                continue;
            }
            let root = self.root(id, &slot)?;
            match self.manifest(&root,id){
 Ok(m)=>items.push(json!({"id":id,"name":m.name,"version":m.version,"enabled":!slot.disabled,"locked":slot.locked,"builtin":false,"permissions":m.permissions,"contributes":m.contributes,"gui":m.entries.gui.map(|f|root.join(f))})),
 Err(e)=>items.push(json!({"id":id,"name":id,"version":"—","enabled":false,"locked":slot.locked,"builtin":false,"error":e,"permissions":[]}))
 }
        }
        Ok(items)
    }
}
#[cfg(test)]
pub fn fixture() -> (tempfile::TempDir, Store) {
    let d = tempfile::tempdir().unwrap();
    let s = Store {
        product: DESK.into(),
        version: semver::Version::new(2, 3, 0),
        payload: d.path().join("payload"),
        cache: d.path().join("cache"),
        data: d.path().join("config/v2"),
    };
    (d, s)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn atomic_index() {
        let (_d, s) = fixture();
        let id = BUILTINS[0];
        s.edit(id, |p| {
            p.locked = true;
            Ok(())
        })
        .unwrap();
        assert!(s
            .edit(id, |p| {
                p.locked = false;
                Err("abort".into())
            })
            .is_err());
        assert!(s.index().unwrap().slots[id].locked);
        assert!(s.edit("../bad", |_| Ok(())).is_err());
        assert!(s
            .root(
                id,
                &Slot {
                    active: Some("../bad".into()),
                    ..Slot::default()
                }
            )
            .is_err());
        fs::write(s.index_path(), "broken").unwrap();
        assert!(s.edit(id, |_| Ok(())).is_err())
    }
}
