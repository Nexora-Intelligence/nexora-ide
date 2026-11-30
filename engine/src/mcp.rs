//! A Model Context Protocol server over stdio (newline-delimited JSON-RPC 2.0).
//!
//! It exposes the workspace search as two read-only tools. Everything a tool
//! touches is confined to the workspace root the server was started with.

use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::search::{
    canonical_root, find_files, resolve_scope, search_text, SearchOptions, DEFAULT_MAX_RESULTS,
    HARD_MAX_RESULTS,
};

const SUPPORTED_PROTOCOLS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;

pub struct Server {
    root: PathBuf,
}

impl Server {
    pub fn new(root: &Path) -> Result<Self, String> {
        Ok(Server {
            root: canonical_root(root)?,
        })
    }

    /// Handles one line from the client. `None` means nothing is sent back
    /// (notifications, and responses to requests this server never makes).
    pub fn handle_line(&self, line: &str) -> Option<String> {
        let line = line.trim();
        if line.is_empty() {
            return None;
        }
        let reply = match serde_json::from_str::<Value>(line) {
            Ok(message) => self.handle(&message),
            Err(_) => Some(error(Value::Null, PARSE_ERROR, "Parse error")),
        };
        reply.map(|value| value.to_string())
    }

    fn handle(&self, message: &Value) -> Option<Value> {
        let Some(object) = message.as_object() else {
            return Some(error(
                Value::Null,
                INVALID_REQUEST,
                "Expected a JSON-RPC request object",
            ));
        };
        let id = object.get("id").cloned();
        let Some(method) = object.get("method").and_then(Value::as_str) else {
            // A response, or junk. Only answer if it claims to be a request.
            return match id {
                Some(id) if !object.contains_key("result") && !object.contains_key("error") => {
                    Some(error(id, INVALID_REQUEST, "Missing method"))
                }
                _ => None,
            };
        };
        // Notifications never get a reply, whatever they ask for.
        let id = id?;
        let params = object.get("params").cloned().unwrap_or(Value::Null);

        Some(match method {
            "initialize" => ok(id, self.initialize(&params)),
            "ping" => ok(id, json!({})),
            "tools/list" => ok(id, json!({ "tools": tool_definitions() })),
            "tools/call" => match self.call_tool(&params) {
                Ok(result) => ok(id, result),
                Err(message) => error(id, INVALID_PARAMS, &message),
            },
            other => error(id, METHOD_NOT_FOUND, &format!("Method not found: {other}")),
        })
    }

    fn initialize(&self, params: &Value) -> Value {
        let requested = params
            .get("protocolVersion")
            .and_then(Value::as_str)
            .unwrap_or("");
        let version = SUPPORTED_PROTOCOLS
            .iter()
            .find(|v| **v == requested)
            .copied()
            .unwrap_or(SUPPORTED_PROTOCOLS[0]);
        json!({
            "protocolVersion": version,
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": {
                "name": "nexora-engine",
                "title": "Nexora Engine",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "instructions": "Fast, read-only search over the open workspace. Use search_text to find code by content and find_files to locate files by name. Both honour .gitignore and skip hidden and binary files; paths are relative to the workspace root.",
        })
    }

    /// `Err` is a protocol-level problem (unknown tool, malformed arguments).
    /// A tool that ran and failed returns `Ok` with `isError: true`.
    fn call_tool(&self, params: &Value) -> Result<Value, String> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing tool name".to_string())?;
        let empty = json!({});
        let args = match params.get("arguments") {
            None | Some(Value::Null) => &empty,
            Some(value) if value.is_object() => value,
            Some(_) => return Err("Tool arguments must be an object".to_string()),
        };
        let outcome = match name {
            "search_text" => self.tool_search_text(args),
            "find_files" => self.tool_find_files(args),
            other => return Err(format!("Unknown tool: {other}")),
        };
        Ok(match outcome {
            Ok(text) => json!({ "content": [{ "type": "text", "text": text }], "isError": false }),
            Err(text) => json!({ "content": [{ "type": "text", "text": text }], "isError": true }),
        })
    }

    fn tool_search_text(&self, args: &Value) -> Result<String, String> {
        let pattern = required_string(args, "pattern")?;
        let scope = resolve_scope(&self.root, optional_string(args, "path")?)?;
        let opts = SearchOptions {
            pattern: pattern.to_string(),
            regex: optional_bool(args, "regex")?,
            ignore_case: optional_bool(args, "ignore_case")?,
            max_results: max_results(args)?,
        };
        let out = search_text(&self.root, &scope, &opts)?;
        if out.matches.is_empty() {
            return Ok(format!(
                "No matches for {pattern:?} ({} files scanned).",
                out.files_scanned
            ));
        }
        let mut files: Vec<&str> = out.matches.iter().map(|m| m.path.as_str()).collect();
        files.dedup();
        let mut text = format!(
            "{} match{} in {} file{} ({} files scanned)\n",
            out.matches.len(),
            if out.matches.len() == 1 { "" } else { "es" },
            files.len(),
            if files.len() == 1 { "" } else { "s" },
            out.files_scanned
        );
        for m in &out.matches {
            text.push_str(&format!("\n{}:{}:{}: {}", m.path, m.line, m.column, m.text));
        }
        if out.truncated {
            text.push_str(&format!(
                "\n\nStopped at {} matches; there are more. Narrow the pattern or the path.",
                out.matches.len()
            ));
        }
        Ok(text)
    }

    fn tool_find_files(&self, args: &Value) -> Result<String, String> {
        let query = optional_string(args, "query")?.unwrap_or("");
        let scope = resolve_scope(&self.root, optional_string(args, "path")?)?;
        let out = find_files(&self.root, &scope, query, max_results(args)?);
        if out.files.is_empty() {
            return Ok(format!("No files match {query:?}."));
        }
        let mut text = format!("{} of {} matching files\n", out.files.len(), out.total);
        for file in &out.files {
            text.push('\n');
            text.push_str(&file.path);
        }
        if out.truncated {
            text.push_str("\n\nThere are more; narrow the query or the path.");
        }
        Ok(text)
    }
}

fn ok(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn required_string<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    match args.get(key) {
        Some(Value::String(s)) if !s.is_empty() => Ok(s),
        Some(Value::String(_)) | None | Some(Value::Null) => Err(format!("{key} is required")),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn optional_string<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn optional_bool(args: &Value, key: &str) -> Result<bool, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(format!("{key} must be true or false")),
    }
}

fn max_results(args: &Value) -> Result<usize, String> {
    match args.get("max_results") {
        None | Some(Value::Null) => Ok(DEFAULT_MAX_RESULTS),
        Some(value) => match value.as_u64() {
            Some(n) if n >= 1 => Ok((n as usize).min(HARD_MAX_RESULTS)),
            _ => Err("max_results must be a positive integer".to_string()),
        },
    }
}

fn tool_definitions() -> Value {
    let path = json!({
        "type": "string",
        "description": "Optional file or directory to search within, relative to the workspace root. Defaults to the whole workspace."
    });
    let max = json!({
        "type": "integer",
        "minimum": 1,
        "maximum": HARD_MAX_RESULTS,
        "description": format!("Maximum results to return (default {DEFAULT_MAX_RESULTS}).")
    });
    json!([
        {
            "name": "search_text",
            "title": "Search text in workspace",
            "description": "Search file contents across the workspace. Returns matching lines as path:line:column: text. Honours .gitignore; skips hidden files, binary files and files over 2 MB.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Text to find. Literal unless regex is true." },
                    "regex": { "type": "boolean", "description": "Treat pattern as a regular expression (Rust regex syntax, matched per line). Default false." },
                    "ignore_case": { "type": "boolean", "description": "Case-insensitive match. Default false." },
                    "path": path,
                    "max_results": max
                },
                "required": ["pattern"]
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": "find_files",
            "title": "Find files by name",
            "description": "Find files by fuzzy name or path match, best match first. An empty query lists files alphabetically. Honours .gitignore and skips hidden files.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Fuzzy file name or path fragment, e.g. \"chatview\" or \"src/config\"." },
                    "path": path,
                    "max_results": max
                }
            },
            "annotations": { "readOnlyHint": true, "openWorldHint": false }
        }
    ])
}

/// Serves requests from stdin until it closes.
pub fn serve(root: &Path) -> Result<(), String> {
    let server = Server::new(root)?;
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line.map_err(|e| format!("cannot read stdin: {e}"))?;
        if let Some(reply) = server.handle_line(&line) {
            // A closed stdout means the client went away: stop quietly.
            if writeln!(stdout, "{reply}")
                .and_then(|_| stdout.flush())
                .is_err()
            {
                break;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::testutil::project;

    fn reply(server: &Server, request: Value) -> Value {
        let line = server.handle_line(&request.to_string()).expect("a reply");
        serde_json::from_str(&line).unwrap()
    }

    fn tool_text(result: &Value) -> &str {
        result["result"]["content"][0]["text"].as_str().unwrap()
    }

    #[test]
    fn initialize_negotiates_the_protocol_version() {
        let dir = project("mcp-init");
        let server = Server::new(dir.path()).unwrap();

        let known = reply(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}),
        );
        assert_eq!(known["result"]["protocolVersion"], "2024-11-05");
        assert_eq!(known["result"]["serverInfo"]["name"], "nexora-engine");
        assert!(known["result"]["capabilities"]["tools"].is_object());

        let unknown = reply(
            &server,
            json!({"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}),
        );
        assert_eq!(unknown["result"]["protocolVersion"], SUPPORTED_PROTOCOLS[0]);
    }

    #[test]
    fn notifications_and_responses_get_no_reply() {
        let dir = project("mcp-notify");
        let server = Server::new(dir.path()).unwrap();
        assert!(server
            .handle_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
            .is_none());
        assert!(server
            .handle_line(r#"{"jsonrpc":"2.0","method":"no/such/notification"}"#)
            .is_none());
        assert!(server
            .handle_line(r#"{"jsonrpc":"2.0","id":9,"result":{}}"#)
            .is_none());
        assert!(server.handle_line("   ").is_none());
    }

    #[test]
    fn malformed_and_unknown_requests_get_errors() {
        let dir = project("mcp-errors");
        let server = Server::new(dir.path()).unwrap();

        let parse: Value = serde_json::from_str(&server.handle_line("{not json").unwrap()).unwrap();
        assert_eq!(parse["error"]["code"], PARSE_ERROR);
        assert!(parse["id"].is_null());

        let batch: Value = serde_json::from_str(&server.handle_line("[]").unwrap()).unwrap();
        assert_eq!(batch["error"]["code"], INVALID_REQUEST);

        let method = reply(
            &server,
            json!({"jsonrpc":"2.0","id":"a","method":"resources/list"}),
        );
        assert_eq!(method["error"]["code"], METHOD_NOT_FOUND);
        assert_eq!(method["id"], "a");

        let tool = reply(
            &server,
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"delete_everything"}}),
        );
        assert_eq!(tool["error"]["code"], INVALID_PARAMS);

        let ping = reply(&server, json!({"jsonrpc":"2.0","id":4,"method":"ping"}));
        assert_eq!(ping["result"], json!({}));
    }

    #[test]
    fn tools_list_describes_both_tools_as_read_only() {
        let dir = project("mcp-list");
        let server = Server::new(dir.path()).unwrap();
        let list = reply(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}),
        );
        let tools = list["result"]["tools"].as_array().unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, vec!["search_text", "find_files"]);
        for tool in tools {
            assert_eq!(tool["inputSchema"]["type"], "object");
            assert_eq!(tool["annotations"]["readOnlyHint"], true);
        }
    }

    #[test]
    fn search_text_tool_returns_matches() {
        let dir = project("mcp-search");
        let server = Server::new(dir.path()).unwrap();
        let result = reply(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_text","arguments":{"pattern":"needle","ignore_case":true}}}),
        );
        assert_eq!(result["result"]["isError"], false);
        let text = tool_text(&result);
        assert!(text.starts_with("3 matches in 2 files"), "{text}");
        assert!(text.contains("docs/guide.md:2:5: The needle is here."));
        assert!(!text.contains("target/"));
        assert!(!text.contains(".secret"));
    }

    #[test]
    fn tool_failures_are_reported_in_the_result_not_as_protocol_errors() {
        let dir = project("mcp-fail");
        let server = Server::new(dir.path()).unwrap();

        let hidden = reply(
            &server,
            json!({"jsonrpc":"2.0","id":0,"method":"tools/call","params":{"name":"search_text","arguments":{"pattern":"needle","path":".secret"}}}),
        );
        assert_eq!(hidden["result"]["isError"], true);
        assert!(tool_text(&hidden).contains("hidden"));

        let ignored = reply(
            &server,
            json!({"jsonrpc":"2.0","id":0,"method":"tools/call","params":{"name":"search_text","arguments":{"pattern":"needle","path":"target"}}}),
        );
        assert_eq!(ignored["result"]["isError"], false);
        assert!(tool_text(&ignored).starts_with("No matches"));

        let escape = reply(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_text","arguments":{"pattern":"x","path":"../.."}}}),
        );
        assert_eq!(escape["result"]["isError"], true);
        assert!(tool_text(&escape).contains("outside the workspace root"));

        let missing = reply(
            &server,
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_text","arguments":{}}}),
        );
        assert_eq!(missing["result"]["isError"], true);
        assert_eq!(tool_text(&missing), "pattern is required");

        let bad_type = reply(
            &server,
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"find_files","arguments":{"max_results":0}}}),
        );
        assert_eq!(bad_type["result"]["isError"], true);

        let bad_args = reply(
            &server,
            json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"find_files","arguments":"nope"}}),
        );
        assert_eq!(bad_args["error"]["code"], INVALID_PARAMS);
    }

    #[test]
    fn find_files_tool_ranks_by_name() {
        let dir = project("mcp-files");
        let server = Server::new(dir.path()).unwrap();
        let result = reply(
            &server,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"find_files","arguments":{"query":"guide"}}}),
        );
        let text = tool_text(&result);
        assert!(text.starts_with("1 of 1 matching files"), "{text}");
        assert!(text.ends_with("docs/guide.md"));

        let none = reply(
            &server,
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"find_files","arguments":{"query":"qqqqzzzz"}}}),
        );
        assert_eq!(tool_text(&none), "No files match \"qqqqzzzz\".");
    }
}
