use super::*;
pub async fn request(
    host: &Host,
    app: &AppHandle,
    action: &str,
    data: Value,
    source: &str,
) -> R<Value> {
    let mut clients = host.clients.lock().await;
    if action == "state" && !clients.contains_key(DESK) {
        return Ok(Value::Null);
    }
    let (git, mut m) = host.store.lookup("git-branch-manager")?;
    let (session, _) = host.store.lookup("harness-sessions")?;
    let client = if let Some(c) = clients.get(DESK).filter(|c| c.alive()) {
        c.clone()
    } else {
        m.id = DESK.into();
        m.entries.service = Some(Entry {
            runtime: "node".into(),
            file: "linked-service.cjs".into(),
            args: vec![],
        });
        let p = &host.store.payload;
        let c =
            rpc::Client::start(app.clone(), p, &host.store.data, &p.join("runtime"), &m).await?;
        c.call("init", vec![json!({"git":git,"session":session})])
            .await?;
        clients.insert(DESK.into(), c.clone());
        c
    };
    drop(clients);
    client.call(action, vec![data, json!(source)]).await
}
