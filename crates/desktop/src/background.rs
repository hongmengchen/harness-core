use super::*;
use std::{
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::menu::{Menu, MenuItem};
pub fn pet(app: &AppHandle, enabled: bool) -> R<()> {
    if let Some(w) = app.get_webview_window("pet") {
        if !enabled {
            w.destroy().map_err(err)?
        }
        return Ok(());
    }
    if enabled {
        let w = tauri::WebviewWindowBuilder::new(
            app,
            "pet",
            tauri::WebviewUrl::App("index.html?pet=1".into()),
        )
        .title("砚青")
        .inner_size(280., 165.)
        .transparent(true)
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .build()
        .map_err(err)?;
        if let Ok(Some(m)) = w.primary_monitor() {
            let area = m.work_area();
            let size = w.outer_size().map_err(err)?;
            let _ = w.set_position(tauri::PhysicalPosition::new(
                area.position.x + (area.size.width.saturating_sub(size.width + 24)) as i32,
                area.position.y + (area.size.height.saturating_sub(size.height + 12)) as i32,
            ));
        }
    }
    Ok(())
}
pub async fn check(host: &Host, id: &str) -> R<Value> {
    let (root, m) = host.store.lookup(id)?;
    if !TOKENS.contains(&id) {
        return Ok(json!({"status":"ok","message":"入口和清单检查通过"}));
    }
    let entry = m.entries.cli.ok_or("缺少检查入口")?;
    if entry.runtime != "native" || m.contributes["background"] != true {
        return Err("未声明后台检查".into());
    }
    let mut cmd = tokio::process::Command::new(file(&root, &entry.file)?);
    rpc::restrict(&mut cmd);
    let output = tokio::time::timeout(
        Duration::from_secs(55),
        cmd.current_dir(root)
            .arg("--hd-check-v2")
            .env("HMCK_V2_ROOT", &host.store.data)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output(),
    )
    .await
    .map_err(|_| "检查超时")?
    .map_err(err)?;
    if !output.status.success() || output.stdout.len() > 4096 {
        return Err("检查未完成".into());
    }
    let value: Value = serde_json::from_slice(&output.stdout).map_err(|_| "检查结果无效")?;
    if value["protocol"] != 2
        || !matches!(
            value["status"].as_str(),
            Some("ok" | "expiring" | "invalid" | "unknown")
        )
    {
        return Err("检查协议不匹配".into());
    }
    Ok(json!({"status":value["status"],"message":value["message"]}))
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn announce(app: &AppHandle, v: Value) {
    for target in ["main", "pet"] {
        let _ = app.emit_to(target, "hd-alert", &v);
    }
}
async fn monitor(app: AppHandle, id: &'static str) {
    let mut previous = String::new();
    let mut since = now();
    let mut last = 0;
    tokio::time::sleep(Duration::from_secs(3)).await;
    loop {
        let host = app.state::<Host>();
        let start = now();
        if host.store.lookup(id).is_ok() {
            match id {
                "harness-sessions" => {
                    if let Ok(v) = host
                        .call(&app, id, "session.alerts", vec![json!(since)])
                        .await
                    {
                        since = start;
                        for n in v.as_array().into_iter().flatten().take(12) {
                            announce(
                                &app,
                                json!({"id":id,"title":n["title"],"message":n["message"],"data":n["data"]}),
                            )
                        }
                    }
                }
                "git-branch-manager" => {
                    if !host.clients.lock().await.get(id).is_some_and(|c| c.alive()) {
                        let _ = host.call(&app, id, "initial", vec![]).await;
                    }
                }
                _ if start.saturating_sub(last) > 30 * 60 * 1000 => {
                    last = start;
                    if let Ok(v) = check(&host, id).await {
                        let status = v["status"].as_str().unwrap_or("unknown");
                        if status != previous
                            && matches!(status, "expiring" | "invalid")
                            && host.store.lookup(id).is_ok()
                        {
                            announce(&app, json!({"id":id,"title":id,"message":v["message"]}));
                        }
                        if status != "unknown" {
                            previous = status.into()
                        }
                    }
                }
                _ => {}
            }
        } else {
            last = 0;
            previous.clear();
            since = start
        }
        tokio::time::sleep(Duration::from_secs(if id == "harness-sessions" {
            5
        } else {
            15
        }))
        .await;
    }
}
pub fn setup(app: &AppHandle, product: &'static str) -> tauri::Result<()> {
    if product != DESK {
        let import = MenuItem::with_id(app, "import", "从旧版导入…", true, None::<&str>)?;
        let update = MenuItem::with_id(app, "update", "检查更新…", true, None::<&str>)?;
        app.set_menu(Menu::with_items(app, &[&import, &update])?)?;
        app.on_menu_event(move|app,e|{
 let Some(w)=app.get_webview_window("main")else{return};
 let id=e.id.as_ref().to_owned();
 let app=app.clone();
 tauri::async_runtime::spawn(async move{
 use tauri_plugin_dialog::DialogExt;
 let result=if id=="update"{hd_update(w).await}else if product=="git-branch-manager" {
     let a=app.clone();
     let s=app.state::<Host>().store.clone();
     let confirmed=tauri::async_runtime::spawn_blocking(move||->R<bool>{
         let count=import::git_rows(&s)?.len();
         if count==0{return Err("没有需要补充的仓库。".into())}
         let yes=native::action(&a,"confirm",json!({"title":"导入关注仓库","message":format!("补充 {count} 个仓库？保留已有设置，新增项关闭同步和清理。"),"buttons":["取消","导入"]}))?;
         Ok(yes["response"]==1)
     }).await.map_err(err).and_then(|v|v);
     match confirmed {
         Ok(true)=>hd_import(w,app.state::<Host>(),vec![product.to_string()]).await,
         Ok(false)=>Ok("已取消".into()),Err(e)=>Err(e)
     }
 }else{
 let s=app.state::<Host>().store.clone();
 let a=app.clone();
 tauri::async_runtime::spawn_blocking(move||->R<String>{
 let items=import::preview(&s)?;
 if items.is_empty(){return Ok("没有可导入的旧版数据。".into())}
 let message=format!("从旧版导入 {} 项？已存在的文件不会覆盖。导入后请重启应用。",items[0]["count"]);
 let yes=native::action(&a,"confirm",json!({"title":"从旧版导入","message":message,"buttons":["取消","导入"]}))?;
 if yes["response"]!=1{return Ok("已取消".into())}
 import::apply(&s,vec![product.to_string()])
 }).await.map_err(err).and_then(|v|v)
 };
 app.dialog().message(result.unwrap_or_else(|e|e)).show(|_|{});
 });
 });
        return Ok(());
    }
    let show = MenuItem::with_id(app, "show", "打开 Harness Desk", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &exit])?;
    let mut tray = tauri::tray::TrayIconBuilder::new()
        .tooltip("Harness Desk 2")
        .menu(&menu);
    if let Some(image) = app.default_window_icon() {
        tray = tray.icon(image.clone())
    }
    tray.on_menu_event(|app, e| {
        if e.id.as_ref() == "exit" {
            app.exit(0)
        } else if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    })
    .build(app)?;
    if let Some(w) = app.get_webview_window("main") {
        let main = w.clone();
        w.on_window_event(move |e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                if main.hide().is_ok() {
                    api.prevent_close()
                }
            }
        });
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if handle
            .state::<Host>()
            .store
            .settings()
            .is_ok_and(|v| v["pet"] == true)
        {
            let _ = pet(&handle, true);
        }
    });
    for id in TOKENS
        .into_iter()
        .chain(["harness-sessions", "git-branch-manager"])
    {
        tauri::async_runtime::spawn(monitor(app.clone(), id));
    }
    Ok(())
}
