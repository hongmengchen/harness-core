use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DESK: &str = "harness-desk";
pub const BUILTINS: [&str; 3] = ["git-branch-manager", "harness-sessions", "skill-stats"];
pub const TOKENS: [&str; 3] = ["argo-token", "kube-token", "npm-token"];
pub const GUI_ONLY: [&str; 1] = ["dev-quotes"];
pub const NATIVE_PLUGINS: [&str; 3] = ["harness-local", "harness-connect", "harness-gc"];
pub type R<T> = Result<T, String>;
pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Entry {
    pub runtime: String,
    pub file: String,
    #[serde(default)]
    pub args: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Entries {
    pub gui: Option<String>,
    pub service: Option<Entry>,
    pub cli: Option<Entry>,
    pub tui: Option<Entry>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default, rename = "minDeskVersion", skip_serializing_if = "Option::is_none")]
    pub min_desk_version: Option<String>,
    pub protocol: u8,
    pub platforms: Vec<String>,
    pub engines: BTreeMap<String, String>,
    pub entries: Entries,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub methods: Vec<String>,
    #[serde(default)]
    pub contributes: Value,
}
pub fn safe(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\\', ':', '\0'])
        && path.split('/').all(|p| {
            !p.is_empty()
                && p != "."
                && p != ".."
                && !p.ends_with([' ', '.'])
                && !matches!(
                    p.split('.').next().unwrap().to_ascii_uppercase().as_bytes(),
                    [b'C', b'O', b'M', b'0'..=b'9'] | [b'L', b'P', b'T', b'0'..=b'9']
                )
                && !matches!(
                    p.split('.').next().unwrap().to_ascii_uppercase().as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "COM1" | "LPT1"
                )
        })
        && Path::new(path)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}
pub fn file(root: &Path, name: &str) -> R<PathBuf> {
    if !safe(name) {
        return Err("无效的包内路径".into());
    }
    let path = root.join(name);
    if !path.is_file()
        || !path
            .canonicalize()
            .map_err(err)?
            .starts_with(root.canonicalize().map_err(err)?)
    {
        return Err(format!("入口缺失或越界 {name}"));
    }
    Ok(path)
}
pub fn official(id: &str) -> bool {
    BUILTINS.contains(&id)
        || TOKENS.contains(&id)
        || GUI_ONLY.contains(&id)
        || NATIVE_PLUGINS.contains(&id)
}
impl Manifest {
    pub fn read(root: &Path, id: &str) -> R<Self> {
        let m: Self =
            serde_json::from_slice(&std::fs::read(file(root, "plugin.json")?).map_err(err)?)
                .map_err(err)?;
        m.validate(root, id)?;
        Ok(m)
    }
    pub fn validate(&self, root: &Path, id: &str) -> R<()> {
        if self.id != id
            || !official(id)
            || self.protocol != 2
            || !self.platforms.iter().any(|s| s == "win32-x64")
        {
            return Err("插件身份、平台或协议不匹配".into());
        }
        if self
            .methods
            .iter()
            .any(|v| v.is_empty() || v.starts_with('$'))
            || self
                .methods
                .iter()
                .collect::<std::collections::HashSet<_>>()
                .len()
                != self.methods.len()
        {
            return Err("方法名称无效".into());
        }
        if GUI_ONLY.contains(&id)
            && (self.entries.gui.is_none()
                || self.entries.service.is_some()
                || self.entries.cli.is_some()
                || self.entries.tui.is_some()
                || !self.permissions.is_empty()
                || !self.methods.is_empty())
        {
            return Err("此插件只允许无额外权限的图形界面".into());
        }
        if TOKENS.contains(&id) {
            let valid_cli_tui = [&self.entries.cli, &self.entries.tui].iter().all(|entry| {
                entry.as_ref().is_some_and(|e| {
                    e.runtime == "native" && e.file == format!("{id}.exe") && e.args.is_empty()
                })
            });
            let valid_service = self.entries.service.as_ref().is_none_or(|e| {
                e.runtime == "native"
                    && e.file == format!("{id}.exe")
                    && (e.args.is_empty() || e.args == ["hd-service"])
            });
            if !valid_cli_tui || !valid_service {
                return Err("凭据工具入口与官方契约不符".into());
            }
            if self.entries.gui.is_some() && self.entries.service.is_none() {
                return Err("凭据工具界面缺少后台服务入口".into());
            }
        }
        semver::Version::parse(&self.version).map_err(err)?;
        let engine =
            semver::VersionReq::parse(self.engines.get("harnessDesk").ok_or("缺少宿主版本")?)
                .map_err(err)?;
        let mut base = semver::Version::parse(VERSION).map_err(err)?;
        base.pre = semver::Prerelease::EMPTY;
        if !engine.matches(&base) {
            return Err("插件不支持当前宿主".into());
        }
        if let Some(gui) = &self.entries.gui {
            if !gui.starts_with("ui/") || !gui.ends_with(".html") {
                return Err("页面必须位于 ui 目录".into());
            }
            file(root, gui)?;
        }
        if self.entries.gui.is_none()
            && self.entries.tui.is_none()
            && self.entries.cli.is_none()
            && self.entries.service.is_none()
        {
            return Err("缺少入口".into());
        }
        for entry in [&self.entries.service, &self.entries.cli, &self.entries.tui]
            .into_iter()
            .flatten()
        {
            if !matches!(entry.runtime.as_str(), "node" | "native")
                || (entry.runtime == "node" && !entry.file.ends_with(".cjs"))
                || (entry.runtime == "native" && !entry.file.ends_with(".exe"))
            {
                return Err("无效的运行时".into());
            }
            file(root, &entry.file)?;
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths() {
        for name in [
            "../a",
            "a/../b",
            "a//b",
            "NUL.txt",
            "C:/a",
            r"a\b",
            "a.exe:more",
            "/a",
            "x./b",
        ] {
            assert!(!safe(name), "{name}")
        }
        assert!(safe("ui/index.html"))
    }
}
