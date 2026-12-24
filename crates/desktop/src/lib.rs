mod background;
mod catalog;
mod diagnostics;
mod import;
mod linked;
pub mod manifest;
pub mod native;
pub mod rpc;
pub mod store;
use manifest::*;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_autostart::ManagerExt;
use tokio::{
    sync::Mutex,
    time::{sleep, Duration},
};
pub type Lifecycle = fn(&str, &mut dyn FnMut() -> R<()>) -> R<()>;
pub struct Host {
    guard: Lifecycle,
    pub store: store::Store,
    clients: Mutex<HashMap<String, Arc<rpc::Client>>>,
    catalog: Mutex<Vec<Value>>,
    plugin_errors: std::sync::Mutex<HashMap<String, diagnostics::RecentError>>,
}
pub fn trusted(w: &WebviewWindow) -> R<()> {
    if w.label() != "main" {
        return Err("只允许主窗口操作".into());
    }
    Ok(())
}
fn desk(w: &WebviewWindow, s: &Host) -> R<()> {
    trusted(w)?;
    if s.store.product != DESK {
        return Err("仅适用于 Harness Desk".into());
    }
    Ok(())
}
impl Host {
    fn record_plugin_error(&self, id: &str, operation: &'static str) {
        if official(id) {
            self.plugin_errors.lock().unwrap().insert(id.to_owned(), diagnostics::RecentError::new(operation));
        }
    }
    async fn call(&self, app: &AppHandle, id: &str, method: &str, args: Vec<Value>) -> R<Value> {
        let mut clients = self.clients.lock().await;
        let (root, m) = self.store.lookup(id).inspect_err(|_| self.record_plugin_error(id, "load"))?;
        if method.starts_with('$') || !m.methods.iter().any(|x| x == method) {
            return Err(format!("没有开放方法 {method}"));
        }
        if method == "CopyText" && m.permissions.iter().any(|p| p == "copy") {
            return native::action(app, "copy", args.into_iter().next().unwrap_or_default());
        }
        let client = if let Some(c) = clients.get(id).filter(|c| c.alive()) {
            c.clone()
        } else {
            let c = rpc::Client::start(
                app.clone(),
                &root,
                &self.store.data,
                &self.store.payload.join("runtime"),
                &m,
            )
            .await.inspect_err(|_| self.record_plugin_error(id, "start"))?;
            clients.insert(id.to_string(), c.clone());
            c
        };
        drop(clients);
        client.call(method, args).await.inspect_err(|_| self.record_plugin_error(id, "request"))
    }
    async fn change(&self, id: &str, f: impl FnOnce() -> R<()>) -> R<()> {
        let mut clients = self.clients.lock().await;
        if clients
            .get(id)
            .is_some_and(|c| c.busy() || Arc::strong_count(c) > 1)
        {
            return Err("插件正在处理任务，请稍后重试".into());
        }

        let participant = matches!(id, "git-branch-manager" | "harness-sessions");
        if participant
            && clients
                .get(DESK)
                .is_some_and(|c| c.busy() || Arc::strong_count(c) > 1)
        {
            return Err("正在关联审查".into());
        }
        if let Some(c) = clients.get(id).filter(|c| participant && c.alive()) {
            if c.call("$status", vec![]).await?["busy"] != false {
                return Err("后台任务尚未结束".into());
            }
        }
        let mut once = Some(f);
        (self.guard)(id, &mut || once.take().ok_or("重复请求")?())?;
        if participant {
            clients.remove(DESK);
        }
        clients.remove(id);
        Ok(())
    }
}
#[tauri::command]
async fn hd_state(window: WebviewWindow, host: State<'_, Host>) -> R<Value> {
    desk(&window, &host)?;
    let plugins = host.store.inventory()?;
    for p in &plugins {
        if p["enabled"] == true {
            if let Some(dir) = p["gui"].as_str().and_then(|s| Path::new(s).parent()) {
                window
                    .asset_protocol_scope()
                    .allow_directory(dir, true)
                    .map_err(err)?;
            }
        }
    }
    Ok(json!({"plugins":plugins,"settings":host.store.settings()?,"home":dirs::home_dir()}))
}
#[tauri::command]
async fn hd_toggle(
    window: WebviewWindow,
    host: State<'_, Host>,
    id: String,
    enabled: bool,
) -> R<()> {
    desk(&window, &host)?;
    host.change(&id, || {
        host.store.edit(&id, |p| {
            if enabled {
                Manifest::read(&host.store.root(&id, p)?, &id)?;
            }
            p.disabled = !enabled;
            Ok(())
        })
    })
    .await
}
#[tauri::command]
fn hd_lock(window: WebviewWindow, host: State<'_, Host>, id: String, locked: bool) -> R<()> {
    desk(&window, &host)?;
    host.store.edit(&id, |p| {
        p.locked = locked;
        Ok(())
    })
}
#[tauri::command]
async fn hd_catalog(window: WebviewWindow, host: State<'_, Host>) -> R<Vec<Value>> {
    desk(&window, &host)?;
    let result = catalog::list(&host.store).await?;
    *host.catalog.lock().await = result.clone();
    Ok(result)
}
#[tauri::command]
async fn hd_install(
    window: WebviewWindow,
    host: State<'_, Host>,
    id: String,
    version: String,
) -> R<()> {
    desk(&window, &host)?;
    let entry = host
        .catalog
        .lock()
        .await
        .iter()
        .find(|v| v["id"] == id && v["version"] == version)
        .cloned()
        .ok_or("请重新获取目录")?;
    let store = host.store.clone();
    if store.index()?.slots.get(&id).is_some_and(|p| p.locked) {
        return Err("该插件已锁定".into());
    }
    let bytes = catalog::fetch(&store, &entry).await?;
    let hash = Some(
        tauri::async_runtime::spawn_blocking(move || catalog::stage(&store, &entry, bytes))
            .await
            .map_err(err)??,
    );
    host.change(&id, || catalog::change(&host.store, &id, "install", hash))
        .await?;
    sweep(&host.store, &id);
    Ok(())
}
/// Collects package versions that can no longer be activated or rolled back to (best effort).
fn sweep(store: &store::Store, id: &str) {
    let (store, id) = (store.clone(), id.to_owned());
    tauri::async_runtime::spawn_blocking(move || catalog::prune(&store, &id));
}
#[tauri::command]
async fn hd_rollback(window: WebviewWindow, host: State<'_, Host>, id: String) -> R<()> {
    desk(&window, &host)?;
    host.change(&id, || catalog::change(&host.store, &id, "rollback", None))
        .await?;
    sweep(&host.store, &id);
    Ok(())
}
#[tauri::command]
async fn hd_uninstall(window: WebviewWindow, host: State<'_, Host>, id: String) -> R<()> {
    desk(&window, &host)?;
    host.change(&id, || catalog::change(&host.store, &id, "remove", None))
        .await?;
    let root = host.store.cache.join("plugins").join(&id);
    if root.exists() && !root.is_symlink() {
        std::fs::remove_dir_all(root).map_err(|_| "插件已移除，文件仍被占用")?
    }
    Ok(())
}
#[tauri::command]
async fn hd_settings(window: WebviewWindow, host: State<'_, Host>, settings: Value) -> R<()> {
    desk(&window, &host)?;
    let app = window.app_handle();
    let enabled = settings["autostart"].as_bool().ok_or("启动选项无效")?;
    let old = host.store.settings()?;
    let pet = settings["pet"].as_bool().ok_or("宠物选项无效")?;
    if !matches!(
        settings["theme"].as_str(),
        Some("dark" | "light" | "system")
    ) {
        return Err("主题无效".into());
    }
    let auto = app.autolaunch();
    let before = auto.is_enabled().map_err(err)?;
    let toggle = |on| if on { auto.enable() } else { auto.disable() };
    if before != enabled {
        toggle(enabled).map_err(err)?
    }
    if let Err(e) =
        background::pet(app, pet).and_then(|_| store::save(&host.store.settings_path(), &settings))
    {
        let _ = toggle(before);
        let _ = background::pet(app, old["pet"] == true);
        return Err(e);
    }
    Ok(())
}
#[tauri::command]
async fn hd_select_folder(window: WebviewWindow) -> R<Value> {
    trusted(&window)?;
    let app = window.app_handle().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        native::action(&app, "directory", Value::Null)
    })
    .await
    .map_err(err)??;
    Ok(result["filePaths"][0].clone())
}
fn page_method(method: &str) -> R<()> {
    if method.starts_with('$')
        || method.starts_with("session.")
        || method == "git.import"
        || method.starts_with("git.cleanup.")
    {
        return Err("该后台操作仅供宿主使用".into());
    }
    Ok(())
}
#[tauri::command]
async fn tool_call(
    window: WebviewWindow,
    host: State<'_, Host>,
    method: String,
    args: Vec<Value>,
) -> R<Value> {
    trusted(&window)?;
    if host.store.product == DESK {
        return Err("缺少插件身份".into());
    }
    if method == "$update" {
        return hd_update(window).await.map(Value::String);
    }
    page_method(&method)?;
    host.call(window.app_handle(), &host.store.product, &method, args)
        .await
}
#[tauri::command]
async fn hd_call(
    window: WebviewWindow,
    host: State<'_, Host>,
    id: String,
    method: String,
    args: Vec<Value>,
) -> R<Value> {
    desk(&window, &host)?;
    page_method(&method)?;
    host.call(window.app_handle(), &id, &method, args).await
}
#[tauri::command]
async fn hd_check(window: WebviewWindow, host: State<'_, Host>, id: String) -> R<Value> {
    desk(&window, &host)?;
    background::check(&host, &id).await.inspect_err(|_| host.record_plugin_error(&id, "check"))
}
#[tauri::command]
async fn hd_plugin_diagnostics(window: WebviewWindow, host: State<'_, Host>, id: String, action: String) -> R<String> {
    desk(&window, &host)?;
    let last = host.plugin_errors.lock().unwrap().get(&id).cloned();
    let (mut report, supports_detail) = diagnostics::report(&host.store, &id, last)?;
    let app = window.app_handle();
    match action.as_str() {
        "open-logs" => {
            use tauri_plugin_opener::OpenerExt;
            let dir = host.store.data.join(&id);
            std::fs::create_dir_all(&dir).map_err(err)?;
            let canonical = dir.canonicalize().map_err(err)?;
            let data_root = host.store.data.canonicalize().map_err(err)?;
            if !canonical.starts_with(&data_root) || canonical == data_root {
                return Err("插件日志目录不在宿主管理范围内".into());
            }
            app.opener().open_path(dir.to_string_lossy(), None::<&str>).map_err(err)?;
            Ok("已打开插件日志目录".into())
        }
        "copy" => {
            if supports_detail {
                match host.call(app, &id, "diagnostics", vec![]).await {
                    Ok(detail) if detail.is_object() => report["details"] = detail,
                    _ => report["detailsStatus"] = json!("插件诊断暂不可用"),
                }
            }
            native::action(app, "copy", json!(report.to_string()))?;
            Ok("诊断信息已复制".into())
        }
        _ => Err("不支持的诊断操作".into()),
    }
}
#[tauri::command]
fn hd_focus(window: WebviewWindow, host: State<'_, Host>, id: String, data: Value) -> R<()> {
    if host.store.product != DESK || !matches!(window.label(), "pet" | "main") {
        return Err("无权访问".into());
    }
    let main = window.get_webview_window("main").ok_or("主窗口已关闭")?;
    main.show().map_err(err)?;
    let _ = main.unminimize();
    main.set_focus().map_err(err)?;
    main.emit_to("main", "hd-focus", json!({"id":id,"data":data}))
        .map_err(err)
}
#[tauri::command]
async fn hd_route(
    window: WebviewWindow,
    host: State<'_, Host>,
    id: String,
    kind: String,
    data: Value,
) -> R<Value> {
    desk(&window, &host)?;
    let (_, m) = host.store.lookup(&id)?;
    if let Some(action) = kind.strip_prefix("linked.") {
        let source = match id.as_str() {
            "git-branch-manager" => "git",
            "harness-sessions" => "session",
            _ => return Err("不支持关联审查".into()),
        };
        if action != "review" && !(action == "counts" && source == "git") {
            return Err("不允许直接执行".into());
        }
        return linked::request(&host, window.app_handle(), action, data, source).await;
    }
    if !m.contributes["links"]
        .as_array()
        .is_some_and(|v| v.contains(&json!(kind)))
    {
        return Err("未声明的跨工具操作".into());
    }
    let target = match kind.as_str() {
        "session" => "harness-sessions",
        "git" => "git-branch-manager",
        "resume" => {
            let sid = data["id"]
                .as_str()
                .filter(|s| {
                    !s.starts_with('-')
                        && !s.is_empty()
                        && s.len() <= 128
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
                })
                .ok_or("会话标识无效")?;
            let cwd = Path::new(data["project"].as_str().unwrap_or_default());
            if !cwd.is_absolute() || !cwd.is_dir() {
                return Err("项目目录不可用".into());
            }
            let (program, flag) = match data["agent"].as_str() {
                Some("claude") => ("claude", "--resume"),
                Some("codex") => ("codex", "resume"),
                Some("antigravity") => ("agy", "--resume"),
                _ => return Err("未知 Agent".into()),
            };
            return window
                .emit_to(
                    "main",
                    "hd-resume",
                    json!({"program":program,"args":[flag,sid],"cwd":cwd}),
                )
                .map(|_| Value::Null)
                .map_err(err);
        }
        _ => return Err("暂不支持该操作".into()),
    };
    host.store.lookup(target)?;
    hd_focus(window, host, target.into(), data).map(|_| Value::Null)
}
async fn check_update(window: &WebviewWindow) -> R<Option<tauri_plugin_updater::Update>> {
    trusted(window)?;
    use tauri_plugin_updater::UpdaterExt;
    // The public key and endpoint belong to the application that owns this
    // window. Keeping them in tauri.conf.json makes local, CI and installed
    // builds use the same signed update contract. The private signing key is
    // supplied only to the release environment by TAURI_SIGNING_PRIVATE_KEY.
    let updater = window
        .updater_builder()
        .build()
        .map_err(|error| format!("更新配置无效：{error}"))?;
    let _ = window.emit(
        "hd-update",
        json!({"state":"checking","message":"正在检查更新…"}),
    );
    let mut result = None;
    let mut last_error = None;
    for attempt in 0..3 {
        match updater.check().await {
            Ok(update) => {
                result = Some(update);
                break;
            }
            Err(error) => {
                last_error = Some(err(error));
                if attempt < 2 {
                    sleep(Duration::from_millis(400 * (attempt + 1))).await;
                }
            }
        }
    }
    let update = match result {
        Some(update) => update,
        None => {
            let detail = last_error.unwrap_or_else(|| "未知网络错误".into());
            let message = format!(
                "更新检查失败：{detail}。已自动重试 3 次，请检查 GitHub 访问、系统代理或网络 TLS。"
            );
            let _ = window.emit(
                "hd-update",
                json!({"state":"error","message":message,"retryable":true}),
            );
            return Err(message);
        }
    };
    let Some(update) = update else {
        let _ = window.emit(
            "hd-update",
            json!({"state":"latest","message":"已经是最新版本"}),
        );
        return Ok(None);
    };
    let _ = window.emit(
        "hd-update",
        json!({"state":"available","version":update.version,"body":update.body.clone(),"message":format!("发现新版本 {}", update.version)}),
    );
    Ok(Some(update))
}
#[tauri::command]
async fn hd_update_check(window: WebviewWindow) -> R<Value> {
    match check_update(&window).await? {
        Some(update) => Ok(json!({"available":true,"version":update.version,"body":update.body})),
        None => Ok(json!({"available":false})),
    }
}
#[tauri::command]
async fn hd_update(window: WebviewWindow) -> R<String> {
    let Some(update) = check_update(&window).await? else {
        return Ok("已经是最新版本".into());
    };
    let downloaded = Arc::new(AtomicU64::new(0));
    let progress_window = window.clone();
    let progress_bytes = downloaded.clone();
    update
        .download_and_install(
            move |chunk, total| {
                let value = progress_bytes.fetch_add(chunk as u64, Ordering::Relaxed) + chunk as u64;
                let percent = total.map(|total| if total == 0 { 0 } else { value.saturating_mul(100) / total });
                let _ = progress_window.emit(
                    "hd-update",
                    json!({"state":"downloading","downloaded":value,"total":total,"percent":percent,"message":percent.map(|n| format!("正在下载更新 {n}%")).unwrap_or_else(|| "正在下载更新…".into())}),
                );
            },
            {
                let finish_window = window.clone();
                move || {
                    let _ = finish_window.emit("hd-update", json!({"state":"installing","message":"正在安装更新…"}));
                }
            },
        )
        .await
        .map_err(|error| {
            let message = format!("更新下载或安装失败：{}", err(error));
            let _ = window.emit("hd-update", json!({"state":"error","message":message,"retryable":true}));
            message
        })?;
    let _ = window.emit(
        "hd-update",
        json!({"state":"ready","message":"更新已安装，请重新启动"}),
    );
    Ok("更新已安装，请重新启动".into())
}
#[tauri::command]
async fn hd_linked(
    window: WebviewWindow,
    host: State<'_, Host>,
    action: String,
    data: Value,
) -> R<Value> {
    desk(&window, &host)?;
    if !matches!(action.as_str(), "state" | "execute") {
        return Err("未知操作".into());
    }
    linked::request(&host, window.app_handle(), &action, data, "host").await
}
#[tauri::command]
async fn hd_import_preview(window: WebviewWindow, host: State<'_, Host>) -> R<Vec<Value>> {
    trusted(&window)?;
    let s = host.store.clone();
    tauri::async_runtime::spawn_blocking(move || import::preview(&s))
        .await
        .map_err(err)?
}
#[tauri::command]
async fn hd_import(window: WebviewWindow, host: State<'_, Host>, ids: Vec<String>) -> R<String> {
    trusted(&window)?;
    let mut rest = ids;
    let mut result = String::new();
    let git = "git-branch-manager";
    if rest.iter().any(|id| id == git) {
        if rest.iter().any(|id| !import::allowed(&host.store, id)) {
            return Err("不允许的导入项目".into());
        }
        rest.retain(|id| id != git);
        let s = host.store.clone();
        let rows = tauri::async_runtime::spawn_blocking(move || import::git_rows(&s))
            .await
            .map_err(err)??;
        let count = if rows.is_empty() {
            json!(0)
        } else {
            host.call(window.app_handle(), git, "git.import", vec![json!(rows)])
                .await?
        };
        result = format!("新增 {count} 个仓库，保留已有设置。新仓库的同步和清理已关闭。");
        if rest.is_empty() {
            return Ok(result);
        }
    }
    let s = host.store.clone();
    let files = tauri::async_runtime::spawn_blocking(move || import::apply(&s, rest))
        .await
        .map_err(err)?;
    match files {
        Ok(msg) => Ok(result + &msg),
        Err(e) => Err(result + &e),
    }
}
pub fn handlers() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        hd_linked,
        hd_import_preview,
        hd_import,
        hd_state,
        hd_settings,
        hd_toggle,
        hd_lock,
        hd_select_folder,
        hd_check,
        hd_plugin_diagnostics,
        hd_focus,
        hd_call,
        hd_route,
        tool_call,
        hd_update_check,
        hd_update,
        hd_catalog,
        hd_install,
        hd_rollback,
        hd_uninstall
    ]
}
pub fn builder(product: &'static str, guard: Lifecycle) -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            let store = store::Store::new(app.path().resource_dir()?.join("payload"), product)?;
            app.manage(Host {
                store,
                guard,
                clients: Default::default(),
                catalog: Default::default(),
                plugin_errors: Default::default(),
            });
            background::setup(app.handle(), product)?;
            if product == DESK {
                let store = app.state::<Host>().store.clone();
                tauri::async_runtime::spawn_blocking(move || catalog::prune_all(&store));
            }
            if matches!(product, DESK | "harness-sessions") {
                let store = app.state::<Host>().store.clone();
                let id = if product == DESK {
                    "harness-sessions"
                } else {
                    product
                };
                tauri::async_runtime::spawn_blocking(move || {
                    // v1 data is copied only when the v2 destination is missing.
                    // The importer validates paths, uses no-clobber publication and
                    // leaves the source tree intact, so retrying this on startup is safe.
                    let _ = import::apply(&store, vec![id.to_owned()]);
                });
            }
            if !cfg!(debug_assertions) {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = hd_update_check(window).await;
                    }
                });
            }
            Ok(())
        })
}
pub fn run(ctx: tauri::Context<tauri::Wry>, product: &'static str) {
    builder(product, |_, f| f())
        .invoke_handler(handlers())
        .run(ctx)
        .expect("无法启动桌面工具")
}
