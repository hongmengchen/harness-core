//! Small, synchronous runtime used by native Harness Desk plugins.
//!
//! The runtime owns the wire protocol and error handling. Product crates only
//! provide a method handler, which keeps the host interface stable while the
//! implementation moves out of Node.js.

use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

pub type Result<T> = std::result::Result<T, String>;

pub trait Handler {
    fn call(&mut self, method: &str, args: &[Value]) -> Result<Value>;
}

pub fn run<H: Handler>(id: &str, mut handler: H) -> Result<()> {
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        let line = line.map_err(|e| e.to_string())?;
        if line.len() > 64 * 1024 * 1024 {
            return Err("请求过大".into());
        }
        let request: Value =
            serde_json::from_str(&line).map_err(|_| "无效的 JSON 请求".to_string())?;
        let Some(request_id) = request.get("id").and_then(Value::as_str) else {
            continue;
        };
        let protocol = request.get("protocol").and_then(Value::as_u64).unwrap_or(2);
        if protocol != 2 {
            write_reply(&mut stdout, request_id, Err("协议版本不匹配".into()))?;
            continue;
        }
        let method = request.get("method").and_then(Value::as_str).unwrap_or("");
        let args = request
            .get("args")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let result = match method {
            "$hello" => Ok(json!({ "protocol": 2, "id": id })),
            "$status" => Ok(json!({ "protocol": 2, "clients": 1, "busy": false })),
            _ => handler.call(method, args),
        };
        write_reply(&mut stdout, request_id, result)?;
    }
    Ok(())
}

fn write_reply(out: &mut impl Write, id: &str, result: Result<Value>) -> Result<()> {
    let response = match result {
        Ok(value) => json!({ "protocol": 2, "id": id, "value": value }),
        Err(error) => json!({ "protocol": 2, "id": id, "error": error }),
    };
    serde_json::to_writer(&mut *out, &response).map_err(|e| e.to_string())?;
    out.write_all(b"\n").map_err(|e| e.to_string())?;
    out.flush().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Test;
    impl Handler for Test {
        fn call(&mut self, method: &str, _: &[Value]) -> Result<Value> {
            if method == "ping" {
                Ok(json!("pong"))
            } else {
                Err("未授权的方法".into())
            }
        }
    }
    #[test]
    fn handler_contract_is_deep_and_stable() {
        let mut t = Test;
        assert_eq!(t.call("ping", &[]).unwrap(), json!("pong"));
        assert!(t.call("other", &[]).is_err());
    }
}
