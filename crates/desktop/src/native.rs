use super::manifest::*;
use base64::Engine;
use serde_json::{json, Value};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_opener::OpenerExt;
pub fn action(app: &tauri::AppHandle, name: &str, v: Value) -> R<Value> {
    let s = v.as_str().unwrap_or_default();
    match name {
        "directory" => {
            let dialog = app
                .dialog()
                .file()
                .set_title(v["title"].as_str().unwrap_or("选择目录"));
            let result = if v["properties"]
                .as_array()
                .is_some_and(|a| a.contains(&json!("openFile")))
            {
                dialog.blocking_pick_file()
            } else {
                dialog.blocking_pick_folder()
            };
            let paths: Vec<String> = result
                .into_iter()
                .filter_map(|p| p.into_path().ok())
                .map(|p| p.to_string_lossy().to_string())
                .collect();
            Ok(json!({"canceled":paths.is_empty(),"filePaths":paths}))
        }
        "confirm" => {
            let detail = format!(
                "{}\n\n{}",
                v["message"].as_str().unwrap_or_default(),
                v["detail"].as_str().unwrap_or_default()
            );
            let yes = app
                .dialog()
                .message(detail)
                .title(v["title"].as_str().unwrap_or("确认操作"))
                .buttons(MessageDialogButtons::OkCancelCustom(
                    v["buttons"][1].as_str().unwrap_or("确认").into(),
                    "取消".into(),
                ))
                .blocking_show();
            Ok(json!({"response":if yes{1}else{0}}))
        }
        "copy" if s.len() <= 1024 * 1024 => app
            .clipboard()
            .write_text(s)
            .map(|_| Value::Bool(true))
            .map_err(err),
        "copy-image" if s.len() < 16 * 1024 * 1024 => {
            let data = base64::engine::general_purpose::STANDARD
                .decode(s)
                .map_err(err)?;
            if !data.starts_with(b"\x89PNG\r\n\x1a\n")
                || data.len() < 24
                || &data[12..16] != b"IHDR"
            {
                return Err("无效图片".into());
            }
            let px = |i| u32::from_be_bytes(data[i..i + 4].try_into().unwrap()) as u64;
            if px(16) * px(20) > 16_777_216 {
                return Err("图片过大".into());
            }
            let image = tauri::image::Image::from_bytes(&data).map_err(err)?;
            app.clipboard()
                .write_image(&image)
                .map(|_| Value::Bool(true))
                .map_err(err)
        }
        "external" if s.starts_with("https://") || s.starts_with("http://") => app
            .opener()
            .open_url(s, None::<&str>)
            .map(|_| Value::Bool(true))
            .map_err(err),
        "trash" if std::path::Path::new(s).is_absolute() => {
            trash::delete(s).map(|_| Value::Bool(true)).map_err(err)
        }
        _ => Err("未允许的本地操作".into()),
    }
}
