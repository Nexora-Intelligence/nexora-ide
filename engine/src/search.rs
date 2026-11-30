//! Workspace search: text matches and fuzzy file lookup.
//!
//! Both walks honour `.gitignore` (inside or outside a git repository), skip
//! hidden files, never follow symlinks, and stay inside the workspace root.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;

use ignore::{WalkBuilder, WalkParallel, WalkState};
use regex::bytes::RegexBuilder;

pub const DEFAULT_MAX_RESULTS: usize = 50;
pub const HARD_MAX_RESULTS: usize = 500;
/// Files larger than this are not searched for text.
pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// A file lookup stops collecting candidates past this many files.
pub const MAX_INDEXED_FILES: usize = 500_000;

const MAX_LINE_CHARS: usize = 300;
const BINARY_SNIFF_BYTES: usize = 8192;

#[derive(Debug, Clone)]
pub struct SearchOptions {
    pub pattern: String,
    /// Treat `pattern` as a regular expression instead of literal text.
    pub regex: bool,
    pub ignore_case: bool,
    pub max_results: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Match {
    /// Relative to the workspace root, `/`-separated.
    pub path: String,
    /// 1-based.
    pub line: u64,
    /// 1-based byte column of the first match on the line.
    pub column: u64,
    pub text: String,
}

#[derive(Debug)]
pub struct SearchOutcome {
    pub matches: Vec<Match>,
    /// More matches existed than `max_results` allowed.
    pub truncated: bool,
    pub files_scanned: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileHit {
    pub path: String,
    pub score: i64,
}

#[derive(Debug)]
pub struct FilesOutcome {
    pub files: Vec<FileHit>,
    pub truncated: bool,
    /// How many files matched the query before `max_results` was applied.
    pub total: u64,
}

/// Canonicalises `root`. Every other function expects a root that went through here.
pub fn canonical_root(root: &Path) -> Result<PathBuf, String> {
    let canon = root
        .canonicalize()
        .map_err(|e| format!("cannot open workspace root {}: {e}", root.display()))?;
    if !canon.is_dir() {
        return Err(format!(
            "workspace root {} is not a directory",
            canon.display()
        ));
    }
    Ok(canon)
}

/// Resolves an optional sub-path to search within, refusing anything that
/// leaves the workspace root (including via `..` or a symlink).
pub fn resolve_scope(root: &Path, sub: Option<&str>) -> Result<PathBuf, String> {
    let sub = match sub.map(str::trim) {
        None | Some("") | Some(".") => return Ok(root.to_path_buf()),
        Some(s) => s,
    };
    let requested = Path::new(sub);
    let joined = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        root.join(requested)
    };
    let canon = joined
        .canonicalize()
        .map_err(|_| format!("path not found in the workspace: {sub}"))?;
    let Ok(inside) = canon.strip_prefix(root) else {
        return Err(format!("path is outside the workspace root: {sub}"));
    };
    // Hidden files are never searched; say so instead of returning nothing.
    // (Ignored paths are filtered by the walk itself: see `walker`.)
    if inside
        .components()
        .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
    {
        return Err(format!("path is hidden and is not searched: {sub}"));
    }
    Ok(canon)
}

/// Walks `scope` — but always starting from `root`. The hidden-file and
/// ignore rules are not applied to the directory a walk starts in, so starting
/// at `scope` would let a caller read `.env` or `target/` just by naming it.
/// Starting at the root puts every entry on the way down through the filters;
/// `filter_entry` then prunes everything that is not the scope, inside it, or
/// on the path to it.
fn walker(root: &Path, scope: &Path) -> WalkParallel {
    let mut builder = WalkBuilder::new(root);
    builder.require_git(false);
    if scope != root {
        let scope = scope.to_path_buf();
        builder.filter_entry(move |entry| {
            let path = entry.path();
            path.starts_with(&scope) || scope.starts_with(path)
        });
    }
    builder.build_parallel()
}

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn line_text(line: &[u8]) -> String {
    let text = String::from_utf8_lossy(line);
    let text = text.trim();
    if text.chars().count() > MAX_LINE_CHARS {
        let mut cut: String = text.chars().take(MAX_LINE_CHARS).collect();
        cut.push('…');
        cut
    } else {
        text.to_string()
    }
}

/// Finds lines matching `opts.pattern` under `scope`. `root` and `scope` must
/// come from [`canonical_root`] and [`resolve_scope`].
pub fn search_text(
    root: &Path,
    scope: &Path,
    opts: &SearchOptions,
) -> Result<SearchOutcome, String> {
    if opts.pattern.is_empty() {
        return Err("pattern must not be empty".to_string());
    }
    let source = if opts.regex {
        opts.pattern.clone()
    } else {
        regex::escape(&opts.pattern)
    };
    let re = RegexBuilder::new(&source)
        .case_insensitive(opts.ignore_case)
        .build()
        .map_err(|e| format!("invalid pattern: {e}"))?;
    let limit = opts.max_results.clamp(1, HARD_MAX_RESULTS);

    let found: Mutex<Vec<Match>> = Mutex::new(Vec::new());
    let count = AtomicUsize::new(0);
    let truncated = AtomicBool::new(false);
    let scanned = AtomicU64::new(0);

    walker(root, scope).run(|| {
        Box::new(|entry| {
            if truncated.load(Ordering::Relaxed) {
                return WalkState::Quit;
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => return WalkState::Continue,
            };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                return WalkState::Continue;
            }
            if entry.metadata().map_or(true, |m| m.len() > MAX_FILE_BYTES) {
                return WalkState::Continue;
            }
            let bytes = match std::fs::read(entry.path()) {
                Ok(bytes) => bytes,
                Err(_) => return WalkState::Continue,
            };
            let sniff = &bytes[..bytes.len().min(BINARY_SNIFF_BYTES)];
            if sniff.contains(&0) {
                return WalkState::Continue;
            }
            scanned.fetch_add(1, Ordering::Relaxed);

            let mut local: Vec<Match> = Vec::new();
            let mut state = WalkState::Continue;
            for (index, line) in bytes.split(|b| *b == b'\n').enumerate() {
                let Some(hit) = re.find(line) else { continue };
                if count.fetch_add(1, Ordering::SeqCst) >= limit {
                    truncated.store(true, Ordering::Relaxed);
                    state = WalkState::Quit;
                    break;
                }
                local.push(Match {
                    path: relative(root, entry.path()),
                    line: index as u64 + 1,
                    column: hit.start() as u64 + 1,
                    text: line_text(line),
                });
            }
            if !local.is_empty() {
                found
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .extend(local);
            }
            state
        })
    });

    let mut matches = found.into_inner().unwrap_or_else(|p| p.into_inner());
    matches.sort();
    Ok(SearchOutcome {
        matches,
        truncated: truncated.load(Ordering::Relaxed),
        files_scanned: scanned.load(Ordering::Relaxed),
    })
}

fn is_boundary(c: char) -> bool {
    matches!(c, '/' | '_' | '-' | '.' | ' ')
}

fn subsequence_score(query: &[char], text: &[char], start: usize) -> Option<i64> {
    let mut qi = 0;
    let mut score = 0i64;
    let mut prev: Option<usize> = None;
    for i in start..text.len() {
        if qi == query.len() {
            break;
        }
        if text[i] != query[qi] {
            continue;
        }
        score += 1;
        if i > 0 && prev == Some(i - 1) {
            score += 5;
        }
        if i == start || is_boundary(text[i - 1]) {
            score += 3;
        }
        prev = Some(i);
        qi += 1;
    }
    (qi == query.len()).then_some(score)
}

/// Scores `path` against a fuzzy `query` (case-insensitive subsequence match).
/// Higher is better; `None` means no match. A match inside the file name beats
/// one spread across directories, and shorter paths win ties.
pub fn fuzzy_score(query: &str, path: &str) -> Option<i64> {
    let q: Vec<char> = query
        .chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect();
    if q.is_empty() {
        return Some(0);
    }
    let p: Vec<char> = path.chars().flat_map(char::to_lowercase).collect();
    let base = p.iter().rposition(|c| *c == '/').map_or(0, |i| i + 1);
    let length_penalty = p.len() as i64 / 8;
    if let Some(score) = subsequence_score(&q, &p, base) {
        return Some(score * 8 + 100 - length_penalty);
    }
    subsequence_score(&q, &p, 0).map(|score| score * 8 - length_penalty)
}

/// Lists files under `scope` ranked against a fuzzy `query`. An empty query
/// lists files alphabetically.
pub fn find_files(root: &Path, scope: &Path, query: &str, max_results: usize) -> FilesOutcome {
    let limit = max_results.clamp(1, HARD_MAX_RESULTS);
    let paths: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let seen = AtomicUsize::new(0);
    let overflow = AtomicBool::new(false);

    walker(root, scope).run(|| {
        Box::new(|entry| {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => return WalkState::Continue,
            };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                return WalkState::Continue;
            }
            if seen.fetch_add(1, Ordering::SeqCst) >= MAX_INDEXED_FILES {
                overflow.store(true, Ordering::Relaxed);
                return WalkState::Quit;
            }
            paths
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(relative(root, entry.path()));
            WalkState::Continue
        })
    });

    let mut hits: Vec<FileHit> = paths
        .into_inner()
        .unwrap_or_else(|p| p.into_inner())
        .into_iter()
        .filter_map(|path| fuzzy_score(query, &path).map(|score| FileHit { path, score }))
        .collect();
    hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.path.cmp(&b.path)));
    let total = hits.len() as u64;
    let truncated = hits.len() > limit || overflow.load(Ordering::Relaxed);
    hits.truncate(limit);
    FilesOutcome {
        files: hits,
        truncated,
        total,
    }
}

#[cfg(test)]
pub(crate) mod testutil {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};

    static NEXT: AtomicU32 = AtomicU32::new(0);

    /// A scratch directory removed on drop.
    pub struct Scratch(pub PathBuf);

    impl Scratch {
        pub fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nexora-engine-{label}-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir_all(&dir).unwrap();
            Scratch(dir.canonicalize().unwrap())
        }

        pub fn write(&self, rel: &str, contents: &[u8]) {
            let path = self.0.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, contents).unwrap();
        }

        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// A small project: two source files, an ignored build dir, a binary, a hidden file.
    pub fn project(label: &str) -> Scratch {
        let dir = Scratch::new(label);
        dir.write(".gitignore", b"target/\n*.log\n");
        dir.write(
            "src/main.rs",
            b"fn main() {\n    println!(\"hello nexora\");\n}\n",
        );
        dir.write(
            "src/search/mod.rs",
            b"pub fn find_needle() {}\n// Needle in a haystack\n",
        );
        dir.write("docs/guide.md", b"# Guide\nThe needle is here.\n");
        dir.write("target/debug/out.rs", b"needle in ignored build output\n");
        dir.write("debug.log", b"needle in ignored log\n");
        dir.write("assets/blob.bin", b"needle\0\x01\x02binary");
        dir.write(".secret/env", b"needle in hidden dir\n");
        dir
    }
}

#[cfg(test)]
mod tests {
    use super::testutil::{project, Scratch};
    use super::*;

    fn opts(pattern: &str) -> SearchOptions {
        SearchOptions {
            pattern: pattern.to_string(),
            regex: false,
            ignore_case: false,
            max_results: DEFAULT_MAX_RESULTS,
        }
    }

    fn paths(outcome: &SearchOutcome) -> Vec<&str> {
        outcome.matches.iter().map(|m| m.path.as_str()).collect()
    }

    #[test]
    fn literal_search_skips_ignored_hidden_and_binary_files() {
        let dir = project("literal");
        let out = search_text(dir.path(), dir.path(), &opts("needle")).unwrap();
        assert_eq!(paths(&out), vec!["docs/guide.md", "src/search/mod.rs"]);
        assert!(!out.truncated);
        let first = &out.matches[0];
        assert_eq!((first.line, first.column), (2, 5));
        assert_eq!(first.text, "The needle is here.");
    }

    #[test]
    fn ignore_case_finds_both_spellings() {
        let dir = project("case");
        let mut o = opts("needle");
        o.ignore_case = true;
        let out = search_text(dir.path(), dir.path(), &o).unwrap();
        let in_mod: Vec<u64> = out
            .matches
            .iter()
            .filter(|m| m.path == "src/search/mod.rs")
            .map(|m| m.line)
            .collect();
        assert_eq!(in_mod, vec![1, 2]);
    }

    #[test]
    fn literal_pattern_is_not_interpreted_as_regex() {
        let dir = project("escape");
        let out = search_text(dir.path(), dir.path(), &opts("main()")).unwrap();
        assert_eq!(paths(&out), vec!["src/main.rs"]);
        let out = search_text(dir.path(), dir.path(), &opts("ma.n")).unwrap();
        assert!(out.matches.is_empty());
    }

    #[test]
    fn regex_search_supports_line_anchors() {
        let dir = project("regex");
        let mut o = opts(r"^pub fn \w+");
        o.regex = true;
        let out = search_text(dir.path(), dir.path(), &o).unwrap();
        assert_eq!(paths(&out), vec!["src/search/mod.rs"]);
        o.pattern = "(".to_string();
        assert!(search_text(dir.path(), dir.path(), &o)
            .unwrap_err()
            .starts_with("invalid pattern"));
    }

    #[test]
    fn results_stop_at_the_limit_and_report_truncation() {
        let dir = Scratch::new("limit");
        dir.write("many.txt", "hit\n".repeat(40).as_bytes());
        let mut o = opts("hit");
        o.max_results = 7;
        let out = search_text(dir.path(), dir.path(), &o).unwrap();
        assert_eq!(out.matches.len(), 7);
        assert!(out.truncated);

        o.max_results = 40;
        let out = search_text(dir.path(), dir.path(), &o).unwrap();
        assert_eq!(out.matches.len(), 40);
        assert!(!out.truncated);
    }

    #[test]
    fn long_lines_are_cut() {
        let dir = Scratch::new("long");
        dir.write(
            "wide.txt",
            format!("needle {}\n", "x".repeat(2000)).as_bytes(),
        );
        let out = search_text(dir.path(), dir.path(), &opts("needle")).unwrap();
        assert_eq!(out.matches[0].text.chars().count(), MAX_LINE_CHARS + 1);
        assert!(out.matches[0].text.ends_with('…'));
    }

    #[test]
    fn scope_narrows_the_search_but_paths_stay_root_relative() {
        let dir = project("scope");
        let scope = resolve_scope(dir.path(), Some("src")).unwrap();
        let out = search_text(dir.path(), &scope, &opts("needle")).unwrap();
        assert_eq!(paths(&out), vec!["src/search/mod.rs"]);
    }

    #[test]
    fn naming_a_hidden_or_ignored_path_as_the_scope_does_not_bypass_the_filters() {
        let dir = project("scope-bypass");
        dir.write(".env", b"needle=secret\n");
        let root = dir.path();

        // The front door refuses hidden paths outright.
        for hidden in [".env", ".secret", ".secret/env"] {
            assert!(
                resolve_scope(root, Some(hidden))
                    .unwrap_err()
                    .contains("hidden"),
                "{hidden}"
            );
        }

        // Even handed such a scope directly, the walk does not read it.
        for scope in [
            ".env",
            ".secret",
            ".secret/env",
            "target",
            "target/debug/out.rs",
            "debug.log",
        ] {
            let scope_path = root.join(scope);
            assert!(scope_path.exists(), "{scope}");
            let out = search_text(root, &scope_path, &opts("needle")).unwrap();
            assert!(out.matches.is_empty(), "{scope}: {:?}", out.matches);
            let files = find_files(root, &scope_path, "", 100);
            assert!(files.files.is_empty(), "{scope}: {:?}", files.files);
        }

        // An ignored path that is not hidden resolves, and yields nothing.
        let ignored = resolve_scope(root, Some("target")).unwrap();
        assert!(search_text(root, &ignored, &opts("needle"))
            .unwrap()
            .matches
            .is_empty());
    }

    #[test]
    fn a_single_file_can_be_the_scope() {
        let dir = project("scope-file");
        let scope = resolve_scope(dir.path(), Some("docs/guide.md")).unwrap();
        let out = search_text(dir.path(), &scope, &opts("needle")).unwrap();
        assert_eq!(paths(&out), vec!["docs/guide.md"]);
        assert_eq!(out.files_scanned, 1);
    }

    #[test]
    fn scope_cannot_leave_the_root() {
        let outer = Scratch::new("outer");
        outer.write("root/inside.txt", b"x");
        outer.write("elsewhere/secret.txt", b"x");
        let root = canonical_root(&outer.path().join("root")).unwrap();

        assert!(resolve_scope(&root, None).unwrap() == root);
        assert!(resolve_scope(&root, Some("../elsewhere"))
            .unwrap_err()
            .contains("outside"));
        let absolute = outer.path().join("elsewhere");
        assert!(resolve_scope(&root, Some(absolute.to_str().unwrap()))
            .unwrap_err()
            .contains("outside"));
        assert!(resolve_scope(&root, Some("missing"))
            .unwrap_err()
            .contains("not found"));
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_out_of_the_root_are_neither_followed_nor_accepted_as_scope() {
        let outer = Scratch::new("symlink");
        outer.write("root/inside.txt", b"nothing\n");
        outer.write("elsewhere/secret.txt", b"needle\n");
        std::os::unix::fs::symlink(
            outer.path().join("elsewhere"),
            outer.path().join("root/link"),
        )
        .unwrap();
        let root = canonical_root(&outer.path().join("root")).unwrap();

        let out = search_text(&root, &root, &opts("needle")).unwrap();
        assert!(out.matches.is_empty());
        assert!(resolve_scope(&root, Some("link"))
            .unwrap_err()
            .contains("outside"));
    }

    #[test]
    fn fuzzy_prefers_file_name_matches() {
        let in_name = fuzzy_score("main", "src/main.rs").unwrap();
        let spread = fuzzy_score("main", "media/assets/index.js").unwrap();
        assert!(in_name > spread);
        assert!(fuzzy_score("zzz", "src/main.rs").is_none());
        assert_eq!(fuzzy_score("", "src/main.rs"), Some(0));
        assert!(fuzzy_score("SRC/MAIN", "src/main.rs").is_some());
    }

    #[test]
    fn find_files_ranks_and_honours_gitignore() {
        let dir = project("files");
        let out = find_files(dir.path(), dir.path(), "mod", 10);
        assert_eq!(out.files[0].path, "src/search/mod.rs");

        let all = find_files(dir.path(), dir.path(), "", 100);
        let listed: Vec<&str> = all.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            listed,
            vec![
                "assets/blob.bin",
                "docs/guide.md",
                "src/main.rs",
                "src/search/mod.rs"
            ]
        );
        assert!(!all.truncated);

        let capped = find_files(dir.path(), dir.path(), "", 2);
        assert_eq!(capped.files.len(), 2);
        assert!(capped.truncated);
        assert_eq!(capped.total, 4);
    }
}
