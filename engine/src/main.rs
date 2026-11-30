//! nexora-engine: Nexora IDE's native engine.
//!
//! One binary, three ways in: `search` and `files` for people and editor
//! commands, `mcp` for agents.

mod mcp;
mod search;

use std::path::PathBuf;
use std::process::ExitCode;

use serde_json::json;

use search::{
    canonical_root, find_files, resolve_scope, search_text, SearchOptions, DEFAULT_MAX_RESULTS,
};

const USAGE: &str = "\
nexora-engine — fast, gitignore-aware workspace search

USAGE:
  nexora-engine search <pattern> [--root DIR] [--path SUBPATH] [--regex] [-i] [--max N] [--json]
  nexora-engine files  [query]   [--root DIR] [--path SUBPATH] [--max N] [--json]
  nexora-engine mcp               --root DIR
  nexora-engine --version | --help

OPTIONS:
  --root DIR       Workspace root (default: current directory). Nothing outside it is read.
  --path SUBPATH   Search only this file or directory inside the root.
  --regex          Treat <pattern> as a regular expression (matched per line).
  -i, --ignore-case
  --max N          Maximum results (default 50, at most 500).
  --json           Machine-readable output.

`mcp` runs a Model Context Protocol server on stdin/stdout exposing the
search_text and find_files tools. It requires --root.";

#[derive(Debug, Default, PartialEq)]
struct Args {
    command: String,
    positional: Vec<String>,
    root: Option<String>,
    path: Option<String>,
    regex: bool,
    ignore_case: bool,
    max: Option<usize>,
    json: bool,
}

fn parse_args(raw: &[String]) -> Result<Args, String> {
    let mut args = Args::default();
    let mut iter = raw.iter();
    let mut literal = false;
    while let Some(arg) = iter.next() {
        if literal || !arg.starts_with('-') || arg == "-" {
            if args.command.is_empty() {
                args.command = arg.clone();
            } else {
                args.positional.push(arg.clone());
            }
            continue;
        }
        let mut value = |flag: &str| {
            iter.next()
                .cloned()
                .ok_or_else(|| format!("{flag} needs a value"))
        };
        match arg.as_str() {
            "--" => literal = true,
            "--root" => args.root = Some(value("--root")?),
            "--path" => args.path = Some(value("--path")?),
            "--max" => {
                let text = value("--max")?;
                let n: usize = text
                    .parse()
                    .ok()
                    .filter(|n| *n >= 1)
                    .ok_or_else(|| format!("--max must be a positive integer, got {text}"))?;
                args.max = Some(n);
            }
            "--regex" => args.regex = true,
            "-i" | "--ignore-case" => args.ignore_case = true,
            "--json" => args.json = true,
            "-h" | "--help" => args.command = "help".to_string(),
            "-V" | "--version" => args.command = "version".to_string(),
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok(args)
}

fn run(args: &Args) -> Result<(), String> {
    let root_arg = PathBuf::from(args.root.as_deref().unwrap_or("."));
    let max = args.max.unwrap_or(DEFAULT_MAX_RESULTS);

    match args.command.as_str() {
        "search" => {
            let [pattern] = args.positional.as_slice() else {
                return Err(
                    "search takes exactly one pattern (quote it, or put it after --)".to_string(),
                );
            };
            let root = canonical_root(&root_arg)?;
            let scope = resolve_scope(&root, args.path.as_deref())?;
            let out = search_text(
                &root,
                &scope,
                &SearchOptions {
                    pattern: pattern.clone(),
                    regex: args.regex,
                    ignore_case: args.ignore_case,
                    max_results: max,
                },
            )?;
            if args.json {
                let matches: Vec<_> = out
                    .matches
                    .iter()
                    .map(|m| json!({ "path": m.path, "line": m.line, "column": m.column, "text": m.text }))
                    .collect();
                println!(
                    "{}",
                    json!({ "matches": matches, "truncated": out.truncated, "filesScanned": out.files_scanned })
                );
            } else {
                for m in &out.matches {
                    println!("{}:{}:{}: {}", m.path, m.line, m.column, m.text);
                }
                if out.truncated {
                    eprintln!("stopped at {} matches; there are more", out.matches.len());
                }
            }
            Ok(())
        }
        "files" => {
            if args.positional.len() > 1 {
                return Err("files takes at most one query".to_string());
            }
            let query = args.positional.first().map(String::as_str).unwrap_or("");
            let root = canonical_root(&root_arg)?;
            let scope = resolve_scope(&root, args.path.as_deref())?;
            let out = find_files(&root, &scope, query, max);
            if args.json {
                let files: Vec<_> = out
                    .files
                    .iter()
                    .map(|f| json!({ "path": f.path, "score": f.score }))
                    .collect();
                println!(
                    "{}",
                    json!({ "files": files, "truncated": out.truncated, "total": out.total })
                );
            } else {
                for f in &out.files {
                    println!("{}", f.path);
                }
            }
            Ok(())
        }
        "mcp" => match args.root {
            // An agent's server must be told what it may read: never default to wherever it was started.
            Some(_) => mcp::serve(&root_arg),
            None => Err("mcp needs --root DIR: the one workspace this server may read".to_string()),
        },
        other => Err(format!("unknown command {other}")),
    }
}

fn main() -> ExitCode {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let args = match parse_args(&raw) {
        Ok(args) => args,
        Err(message) => {
            eprintln!("nexora-engine: {message}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match args.command.as_str() {
        "" | "help" => {
            println!("{USAGE}");
            return if raw.is_empty() {
                ExitCode::from(2)
            } else {
                ExitCode::SUCCESS
            };
        }
        "version" => {
            println!("nexora-engine {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        _ => {}
    }
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("nexora-engine: {message}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(words: &[&str]) -> Result<Args, String> {
        parse_args(&words.iter().map(|w| w.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn parses_a_search_with_options() {
        let args = parse(&[
            "search", "TODO", "--root", "/ws", "--path", "src", "-i", "--max", "20", "--json",
        ])
        .unwrap();
        assert_eq!(
            args,
            Args {
                command: "search".into(),
                positional: vec!["TODO".into()],
                root: Some("/ws".into()),
                path: Some("src".into()),
                regex: false,
                ignore_case: true,
                max: Some(20),
                json: true,
            }
        );
    }

    #[test]
    fn double_dash_lets_a_pattern_start_with_a_dash() {
        let args = parse(&["search", "--regex", "--", "--force"]).unwrap();
        assert_eq!(args.positional, vec!["--force".to_string()]);
        assert!(args.regex);
    }

    #[test]
    fn rejects_bad_options() {
        assert!(parse(&["search", "x", "--max", "0"])
            .unwrap_err()
            .contains("positive integer"));
        assert!(parse(&["search", "x", "--max"])
            .unwrap_err()
            .contains("needs a value"));
        assert!(parse(&["search", "x", "--nope"])
            .unwrap_err()
            .contains("unknown option"));
    }

    #[test]
    fn help_and_version_flags_become_commands() {
        assert_eq!(parse(&["--version"]).unwrap().command, "version");
        assert_eq!(parse(&["search", "--help"]).unwrap().command, "help");
    }
}
