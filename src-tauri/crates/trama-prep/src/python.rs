//! Python steps: a program whose PEP 723 header pins every dependency, an environment
//! built by `uv` with network access and wheels only, then the program run with no
//! network, an empty environment and its scratch folder as current directory. On macOS
//! the run is wrapped in `sandbox-exec`; other systems run it without isolation.

use crate::engine::Cancel;
use crate::error::{Error, Result};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::time::Instant;

pub const MAX_ROWS: u64 = 5_000_000;
pub const TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// File names in the scratch folder the program sees.
pub const PROGRAM: &str = "paso.py";
pub const INPUTS: &str = "entrada";
pub const OUTPUT: &str = "salida.parquet";
const STDERR_TAIL: usize = 64 * 1024;
const TRACEBACK_LINES: usize = 6;

/// No network; no programs started but the interpreter in `uv`'s folder; no Apple events or
/// opening apps; writes only in the scratch folder; no reads in the home folder but the scratch
/// folder and `uv`'s folder.
#[cfg(target_os = "macos")]
const PROFILE: &str = r#"(version 1)
(allow default)
(deny network*)
(deny process-exec*)
(allow process-exec* (subpath (param "UV")))
(deny appleevent-send)
(deny lsopen)
(deny file-write*)
(allow file-write* (subpath (param "WORK")) (literal "/dev/null"))
(deny file-read* (subpath (param "HOME")))
(allow file-read* (subpath (param "WORK")) (subpath (param "UV")))
"#;

#[derive(serde::Deserialize)]
struct Metadata {
    #[serde(default)]
    dependencies: Vec<String>,
}

/// The `script` block of the program's header, without its comment marks. The header comes
/// before any code, and every dependency is pinned with `==` to one version.
pub fn header(code: &str, step: &str) -> Result<String> {
    let lines: Vec<&str> = code.lines().map(str::trim_end).collect();
    let missing = || Error::new("no_header", format!("Step \"{step}\" must start with a \"# /// script\" header that lists its dependencies, each pinned with =="));
    let start = lines.iter().position(|l| *l == "# /// script").ok_or_else(missing)?;
    if lines[..start].iter().any(|l| !l.is_empty() && !l.starts_with('#')) {
        return Err(missing());
    }
    let end = lines[start + 1..].iter().position(|l| *l == "# ///").map(|i| start + 1 + i).ok_or_else(missing)?;
    let mut body = String::new();
    for l in &lines[start + 1..end] {
        let text = l.strip_prefix("# ").or_else(|| (*l == "#").then_some("")).ok_or_else(missing)?;
        body.push_str(text);
        body.push('\n');
    }
    let meta: Metadata = toml::from_str(&body).map_err(|e| Error::new("no_header", format!("The header of step \"{step}\" is not valid TOML: {}", e.message())))?;
    if let Some(d) = meta.dependencies.iter().find(|d| !pinned(d)) {
        return Err(Error::new("unpinned_dependency", format!("Dependency \"{d}\" of step \"{step}\" is not pinned to one version; write it as name==version")));
    }
    Ok(body)
}

/// `name[extras]==version` with an optional `; marker`.
fn pinned(dependency: &str) -> bool {
    let spec = dependency.split(';').next().unwrap_or_default().trim();
    let Some((name, version)) = spec.split_once("==") else { return false };
    let version = version.strip_prefix('=').unwrap_or(version).trim();
    let name_ok = !name.trim().is_empty() && name.trim().chars().all(|c| c.is_ascii_alphanumeric() || "._-[], ".contains(c));
    let version_ok = !version.is_empty() && version.chars().all(|c| c.is_ascii_alphanumeric() || ".+!_-".contains(c));
    name_ok && version_ok
}

/// `uv` and the folders it keeps its cache, interpreters and home in, all inside the capability's own folder.
pub struct Uv {
    bin: PathBuf,
    home: PathBuf,
}

/// A child's stderr, keeping its last `STDERR_TAIL` bytes.
async fn tail(mut stderr: tokio::process::ChildStderr) -> String {
    let (mut kept, mut buf) = (Vec::new(), [0u8; 8192]);
    while let Ok(n) = stderr.read(&mut buf).await {
        if n == 0 {
            break;
        }
        kept.extend_from_slice(&buf[..n]);
        if kept.len() > STDERR_TAIL {
            kept.drain(..kept.len() - STDERR_TAIL);
        }
    }
    String::from_utf8_lossy(&kept).into_owned()
}

/// Runs `cmd` to its end, its deadline or a cancel, which kill it; the exit status, stdout and stderr tail.
async fn finish(mut cmd: Command, cancel: &Cancel, deadline: Instant, what: &str) -> Result<(std::process::ExitStatus, String, String)> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| Error::new("python_env", format!("{what} cannot start: {e}")))?;
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let work = async {
        let out = async {
            let mut text = Vec::new();
            if let Some(mut s) = stdout {
                let _ = (&mut s).take(STDERR_TAIL as u64).read_to_end(&mut text).await;
                let _ = tokio::io::copy(&mut s, &mut tokio::io::sink()).await;
            }
            String::from_utf8_lossy(&text).into_owned()
        };
        let err = async {
            match stderr {
                Some(s) => tail(s).await,
                None => String::new(),
            }
        };
        let (out, err, status) = tokio::join!(out, err, child.wait());
        (status, out, err)
    };
    tokio::select! {
        (status, out, err) = work => Ok((status.map_err(|e| Error::new("python_error", format!("{what} failed: {e}")))?, out, err)),
        _ = tokio::time::sleep_until(deadline) => Err(Error::new("timeout", format!("{what} did not finish within {} minutes", TIMEOUT.as_secs() / 60))),
        _ = cancel.cancelled() => Err(Error::cancelled()),
    }
}

fn clear_env(cmd: &mut Command) {
    cmd.env_clear();
    #[cfg(windows)]
    {
        for key in ["SystemRoot", "WINDIR"] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        cmd.creation_flags(0x0800_0000);
    }
}

fn short_hash(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// The error lines of `uv`'s answer.
fn uv_message(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.lines().map(str::trim).filter(|l| l.starts_with("error:") || l.starts_with("cause:") || l.starts_with("Caused by:") || l.starts_with("hint:")).collect();
    if lines.is_empty() {
        stderr.trim().to_string()
    } else {
        lines.join("\n")
    }
}

impl Uv {
    pub fn new(bin: impl Into<PathBuf>) -> Self {
        let bin = bin.into();
        let home = bin.parent().map(Path::to_path_buf).unwrap_or_default();
        Self { bin, home }
    }

    /// The capability's folder: `uv`, its cache (with the script environments) and the interpreters.
    pub fn home(&self) -> &Path {
        &self.home
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.bin);
        clear_env(&mut cmd);
        cmd.env("HOME", self.home.join("home"))
            .env("UV_CACHE_DIR", self.home.join("cache"))
            .env("UV_PYTHON_INSTALL_DIR", self.home.join("python"))
            .env("UV_PYTHON_BIN_DIR", self.home.join("bin"))
            .current_dir(&self.home);
        cmd
    }

    /// Builds or reuses the environment of `header` and returns its interpreter. Environments
    /// are keyed by the script path, so the header is written at a path named by its hash.
    pub async fn environment(&self, header: &str, step: &str, cancel: &Cancel, deadline: Instant) -> Result<PathBuf> {
        let dir = self.home.join("scripts").join(short_hash(header));
        tokio::fs::create_dir_all(&dir).await.map_err(|e| Error::io("The Python environments folder cannot be created", e))?;
        let script = dir.join(PROGRAM);
        let text: String = header.lines().map(|l| if l.is_empty() { "#\n".to_string() } else { format!("# {l}\n") }).collect();
        crate::layout::write_atomic(&script, format!("# /// script\n{text}# ///\n").as_bytes())?;
        let mut sync = self.command();
        sync.args(["sync", "--no-config", "--managed-python", "--no-build", "--no-progress", "--color", "never", "--script"]).arg(&script);
        let (status, _, err) = finish(sync, cancel, deadline, "uv").await?;
        if !status.success() {
            if let Some(package) = err.lines().find_map(|l| l.split_once(" has no usable wheels").and_then(|(before, _)| before.rsplit(' ').next())) {
                return Err(Error::new("no_wheel", format!("Package {package} of step \"{step}\" has no wheel for this computer, and packages are not built from source; pin a version that publishes wheels")));
            }
            return Err(Error::new("python_env", format!("The environment of step \"{step}\" cannot be built: {}", uv_message(&err))));
        }
        let mut find = self.command();
        find.args(["python", "find", "--no-config", "--managed-python", "--offline", "--color", "never", "--script"]).arg(&script);
        let (status, out, err) = finish(find, cancel, deadline, "uv").await?;
        let python = PathBuf::from(out.trim());
        if !status.success() || !python.is_file() {
            return Err(Error::new("python_env", format!("The interpreter of step \"{step}\" cannot be found: {}", uv_message(&err))));
        }
        Ok(python)
    }
}

/// Runs `paso.py` in `work` with `python`, offline, with an empty environment. `inputs` are
/// the input names, to name an input the program asked for that the step does not have.
pub async fn run(uv: &Uv, python: &Path, work: &Path, step: &str, inputs: &[String], cancel: &Cancel, deadline: Instant) -> Result<PathBuf> {
    let mut cmd = sandboxed(uv, python, work)?;
    cmd.arg("-I").arg(PROGRAM).current_dir(work);
    let (status, _, err) = finish(cmd, cancel, deadline, &format!("Step \"{step}\"")).await?;
    if !status.success() {
        return Err(program_error(&err, step, inputs));
    }
    let output = work.join(OUTPUT);
    if !output.is_file() {
        return Err(Error::new("no_output", format!("Step \"{step}\" ended without writing {OUTPUT} in its working folder")));
    }
    Ok(output)
}

#[cfg(target_os = "macos")]
fn sandboxed(uv: &Uv, python: &Path, work: &Path) -> Result<Command> {
    let real = |p: &Path| std::fs::canonicalize(p).map_err(|e| Error::io(&format!("Folder {} cannot be opened", p.display()), e));
    let home = std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| Error::new("io", "The home folder is not known, so the program cannot be isolated"))?;
    let mut cmd = Command::new("/usr/bin/sandbox-exec");
    clear_env(&mut cmd);
    for (name, path) in [("WORK", real(work)?), ("UV", real(uv.home())?), ("HOME", real(&home)?)] {
        cmd.arg("-D").arg(format!("{name}={}", path.display()));
    }
    cmd.arg("-p").arg(PROFILE).arg(python);
    Ok(cmd)
}

#[cfg(not(target_os = "macos"))]
fn sandboxed(_: &Uv, python: &Path, _: &Path) -> Result<Command> {
    let mut cmd = Command::new(python);
    clear_env(&mut cmd);
    Ok(cmd)
}

/// A failed program: a missing input file it asked for, or the last lines of its traceback.
fn program_error(stderr: &str, step: &str, inputs: &[String]) -> Error {
    let marker = format!("{INPUTS}/");
    let asked = stderr.match_indices(&marker).filter_map(|(i, _)| {
        let rest = &stderr[i + marker.len()..];
        let name: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
        rest[name.len()..].starts_with(".parquet").then_some(name)
    });
    let not_found = stderr.contains("FileNotFoundError") || stderr.contains("No such file");
    if let Some(name) = asked.filter(|n| !inputs.contains(n)).find(|_| not_found) {
        return Error::new("unknown_input", format!("Step \"{step}\" reads {INPUTS}/{name}.parquet, but \"{name}\" is not one of its inputs ({})", inputs.join(", ")));
    }
    let lines: Vec<&str> = stderr.lines().map(str::trim_end).filter(|l| !l.trim().is_empty()).collect();
    let last = lines[lines.len().saturating_sub(TRACEBACK_LINES)..].join("\n");
    Error::new("python_error", if last.is_empty() { format!("Step \"{step}\" stopped with an error and no message") } else { last })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn program(header: &str) -> String {
        format!("{header}\nimport sys\n")
    }

    #[test]
    fn the_header_pins_every_dependency() {
        let ok = program("#!/usr/bin/env python3\n# /// script\n# requires-python = \">=3.12\"\n# dependencies = [\n#   \"pyarrow==26.0.1\",\n#   \"numpy[extra] == 2.3.0 ; python_version >= '3.12'\",\n# ]\n# ///");
        assert!(header(&ok, "s").unwrap().contains("pyarrow==26.0.1"));
        assert!(header(&program("# /// script\n# dependencies = []\n# ///"), "s").is_ok());
        for bad in ["pyarrow", "pyarrow>=26", "pyarrow==26.*", "pyarrow==26,<27", "pyarrow~=26.0", "pyarrow @ https://example.com/p.whl"] {
            let e = header(&program(&format!("# /// script\n# dependencies = [\"{bad}\"]\n# ///")), "s").unwrap_err();
            assert_eq!((e.code.as_str(), e.message.contains(bad)), ("unpinned_dependency", true), "{bad}");
        }
        assert_eq!(header("import sys\n", "s").unwrap_err().code, "no_header");
        assert_eq!(header("import sys\n# /// script\n# dependencies = []\n# ///\n", "s").unwrap_err().code, "no_header");
        assert_eq!(header("# /// script\n# dependencies = [\n", "s").unwrap_err().code, "no_header");
    }

    #[test]
    fn a_failed_program_names_a_missing_input_or_shows_its_traceback() {
        let inputs = vec!["viajes".to_string()];
        let missing = "Traceback (most recent call last):\n  File \"paso.py\", line 3\nFileNotFoundError: [Errno 2] Failed to open local file 'entrada/tarifas.parquet'. Detail: No such file or directory";
        let e = program_error(missing, "s", &inputs);
        assert_eq!(e.code, "unknown_input");
        assert!(e.message.contains("tarifas") && e.message.contains("viajes"), "{}", e.message);
        let raised = "Traceback (most recent call last):\n  File \"paso.py\", line 9, in <module>\n    raise ValueError(\"monto negativo\")\nValueError: monto negativo\n";
        let e = program_error(raised, "s", &inputs);
        assert_eq!(e.code, "python_error");
        assert!(e.message.ends_with("ValueError: monto negativo"), "{}", e.message);
    }
}
