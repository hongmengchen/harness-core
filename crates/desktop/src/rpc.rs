//! Newline-delimited protocol. One reader per child allows cancel while a scan is running.
use crate::{manifest::*, native};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::Emitter;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::{oneshot, Mutex as AsyncMutex},
};
type Reply = oneshot::Sender<R<Value>>;
type Pending = Arc<Mutex<HashMap<String, Reply>>>;
type Writer = Arc<AsyncMutex<Box<dyn AsyncWrite + Send + Unpin>>>;
static NEXT: AtomicU64 = AtomicU64::new(1);
async fn write(out: &Writer, message: &Value) -> R<()> {
    let mut data = serde_json::to_vec(message).map_err(err)?;
    data.push(b'\n');
    out.lock().await.write_all(&data).await.map_err(err)
}
pub struct Client {
    stdin: Writer,
    pending: Pending,
    alive: Arc<AtomicBool>,
    _stop: oneshot::Sender<()>,
}
pub fn executable(
    root: &Path,
    runtime: &Path,
    entry: &Entry,
) -> R<(std::path::PathBuf, Vec<String>)> {
    let exe = file(root, &entry.file)?;
    let mut args = entry.args.clone();
    if entry.runtime == "node" {
        args.insert(0, exe.to_str().ok_or("路径编码无效")?.to_owned());
        return Ok((file(runtime, "node.exe")?, args));
    }
    Ok((exe, args))
}
pub fn restrict(cmd: &mut Command) {
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name.contains("TOKEN")
            || name.ends_with("_KEY")
            || name.contains("PASSWORD")
            || name.contains("SECRET")
            || name.starts_with("NODE_")
            || name == "ELECTRON_RUN_AS_NODE"
            || name.starts_with("GIT_CONFIG_")
        {
            cmd.env_remove(key);
        }
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
}
// Connect directly to the user worker used by CLI clients. Never kill a shared
// worker when a single desktop disconnects. Its last-client grace period applies.
#[cfg(windows)]
fn endpoint(dir: &Path) -> R<String> {
    use std::{fs, io::Write};
    fs::create_dir_all(dir).map_err(err)?;
    let key = dir.join("endpoint");
    if !key.exists() {
        let mut f = tempfile::NamedTempFile::new_in(dir).map_err(err)?;
        write!(f, "{}", uuid::Uuid::new_v4()).map_err(err)?;
        if let Err(e) = f.persist_noclobber(&key) {
            if e.error.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(err(e.error));
            }
        }
    }
    let token = fs::read_to_string(key).map_err(err)?;
    if token.len() != 36 || !token.bytes().all(|x| x.is_ascii_hexdigit() || x == b'-') {
        return Err("后台服务标识无效".into());
    }
    Ok(format!(r"\\.\pipe\hmck-{token}"))
}

#[cfg(windows)]
async fn shared(
    root: &Path,
    config: &Path,
    runtime: &Path,
    id: &str,
) -> R<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    let dir = config.join(id);
    let cache = dir.join("runtime");
    let pipe = endpoint(&cache)?;
    for attempt in 0..60 {
        match ClientOptions::new().open(&pipe) {
            Ok(client) => return Ok(client),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if attempt == 0 {
                    let mut cmd = Command::new(file(runtime, "node.exe")?);
                    restrict(&mut cmd);
                    let mut child = cmd
                        .current_dir(root)
                        .arg(file(root, "runtime/worker.cjs")?)
                        .arg(&pipe)
                        .arg(root)
                        .arg(&dir)
                        .arg(&cache)
                        .arg(dir.join("no-legacy/settings.json"))
                        .env("HMCK_V2_ROOT", config)
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                        .map_err(err)?;
                    tauri::async_runtime::spawn(async move {
                        let _ = child.wait().await;
                    });
                }
            }
            Err(e) if e.raw_os_error() == Some(231) => (), // ERROR_PIPE_BUSY
            Err(e) => return Err(err(e)),
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("无法连接后台服务，请重试".into())
}

#[cfg(all(windows, test))]
#[test]
fn shared_endpoint_is_stable_and_rejects_paths() {
    let home = tempfile::tempdir().unwrap();
    let name = endpoint(home.path()).unwrap();
    assert_eq!(name, endpoint(home.path()).unwrap());
    std::fs::write(home.path().join("endpoint"), "../bad").unwrap();
    assert!(endpoint(home.path()).is_err());
}

impl Client {
    pub fn alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }
    pub fn busy(&self) -> bool {
        !self.pending.lock().unwrap().is_empty()
    }
    pub async fn start(
        app: tauri::AppHandle,
        root: &Path,
        config: &Path,
        runtime: &Path,
        m: &Manifest,
    ) -> R<Arc<Self>> {
        let entry = m.entries.service.as_ref().ok_or("插件没有后台入口")?;
        #[cfg(windows)]
        if matches!(m.id.as_str(), "git-branch-manager" | "harness-sessions")
            && entry.runtime == "node"
            && entry.file == "v2/service.cjs"
        {
            for retry in 0..=2 {
                let stream = shared(root, config, runtime, &m.id).await?;
                let (reader, writer) = tokio::io::split(stream);
                let client = Self::attach(app.clone(), m, reader, Box::new(writer), None);
                match client.call("$hello", vec![]).await {
                    Ok(version) if version == m.version => return Ok(client),
                    Ok(_) => return Err("另一窗口正在使用不同版本，请退出该工具后重试".into()),
                    Err(_) if retry < 2 && !client.alive() => {
                        tokio::time::sleep(Duration::from_millis(100)).await
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        let (exe, args) = executable(root, runtime, entry)?;
        let mut cmd = Command::new(exe);
        restrict(&mut cmd);
        let mut child = cmd
            .args(args)
            .current_dir(root)
            .env("HMCK_V2_ROOT", config)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(err)?;
        let out = child.stdout.take().unwrap();
        let input = child.stdin.take().unwrap();
        let client = Self::attach(app, m, out, Box::new(input), Some(child));
        let hello = client.call("$hello", vec![]).await?;
        if hello["protocol"] != 2 || hello["id"] != m.id {
            return Err("后台服务身份或协议错误".into());
        }
        Ok(client)
    }
    fn attach(
        app: tauri::AppHandle,
        m: &Manifest,
        stdout: impl AsyncRead + Send + Unpin + 'static,
        input: Box<dyn AsyncWrite + Send + Unpin>,
        child: Option<Child>,
    ) -> Arc<Self> {
        let stdin = Arc::new(AsyncMutex::new(input));
        let mut reader = BufReader::new(stdout).lines();
        let pending: Pending = Default::default();
        let alive = Arc::new(AtomicBool::new(true));
        let (stop, mut stopped) = oneshot::channel();
        let client = Arc::new(Self {
            stdin: stdin.clone(),
            pending: pending.clone(),
            alive: alive.clone(),
            _stop: stop,
        });
        let tool = m.id.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                let line = tokio::select! { _=&mut stopped=>break,r=reader.next_line()=>match r{Ok(Some(s)) if s.len()<=64*1024*1024=>s,_=>break} };
                let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                    break;
                };
                if let Some(event) = msg["event"].as_str() {
                    let _ = app.emit_to(
                        "main",
                        "hd-plugin",
                        json!({"id":tool,"event":event,"value":msg["value"]}),
                    );
                    continue;
                }
                let Some(id) = msg["id"].as_str() else { break };
                if let Some(action) = msg["action"].as_str() {
                    let (app, id, action, input, out) = (
                        app.clone(),
                        id.to_owned(),
                        action.to_owned(),
                        msg["value"].clone(),
                        stdin.clone(),
                    );
                    tauri::async_runtime::spawn(async move {
                        let result = tauri::async_runtime::spawn_blocking(move || {
                            native::action(&app, &action, input)
                        })
                        .await
                        .map_err(err)
                        .and_then(|r| r);
                        let answer = match result {
                            Ok(value) => json!({"protocol":2,"id":id,"value":value}),
                            Err(error) => json!({"protocol":2,"id":id,"error":error}),
                        };
                        let _ = write(&out, &answer).await;
                    });
                } else if let Some(job) = pending.lock().unwrap().remove(id) {
                    let _ = job.send(match msg["error"].as_str().filter(|s| !s.is_empty()) {
                        Some(e) => Err(e.into()),
                        None => Ok(msg["value"].clone()),
                    });
                }
            }
            alive.store(false, Ordering::Release);
            for (_, job) in pending.lock().unwrap().drain() {
                let _ = job.send(Err("服务已退出，请复核操作状态".into()));
            }
            if let Some(mut child) = child {
                let _ = child.kill().await;
            }
        });
        client
    }
    pub async fn call(&self, method: &str, args: Vec<Value>) -> R<Value> {
        if !self.alive() {
            return Err("服务已停止".into());
        }
        let id = NEXT.fetch_add(1, Ordering::Relaxed).to_string();
        let (tx, rx) = oneshot::channel();
        {
            let mut map = self.pending.lock().unwrap();
            if map.len() >= 128 {
                return Err("请求过多".into());
            }
            map.insert(id.clone(), tx);
        }
        let result = tokio::time::timeout(
            Duration::from_secs(if method == "$hello" { 20 } else { 175 }),
            async {
                write(
                    &self.stdin,
                    &json!({"protocol":2,"id":id,"method":method,"args":args}),
                )
                .await?;
                rx.await.map_err(err)?
            },
        )
        .await
        .unwrap_or_else(|_| Err("操作超时，请先检查任务状态，未自动重试".into()));
        self.pending.lock().unwrap().remove(&id);
        result
    }
}
