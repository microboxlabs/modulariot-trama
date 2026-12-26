use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use tokio::sync::watch;
use trama_island::install::Install;
use trama_island::{agent, log_path, verify, Config, Island, Report};

const USAGE: &str = "Uso:
  trama-island agent --data <carpeta> [--previous-data <carpeta>] [--config <island.toml>]
  trama-island run --config <island.toml>
  trama-island verify --config <island.toml>";

#[derive(Debug, PartialEq)]
enum Command {
    Agent { data: PathBuf, previous: Option<PathBuf>, config: Option<PathBuf> },
    Run { config: PathBuf },
    Verify { config: PathBuf },
}

fn parse(args: &[String]) -> Result<Command, String> {
    let (verb, rest) = args.split_first().ok_or("Falta el comando")?;
    let mut config = None;
    let mut data = None;
    let mut previous = None;
    let mut it = rest.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--config" => config = Some(PathBuf::from(it.next().ok_or("--config espera la ruta del archivo")?)),
            "--data" => data = Some(PathBuf::from(it.next().ok_or("--data espera una carpeta")?)),
            "--previous-data" => previous = Some(PathBuf::from(it.next().ok_or("--previous-data espera una carpeta")?)),
            other => return Err(format!("Opción desconocida: {other}")),
        }
    }
    match verb.as_str() {
        "agent" => Ok(Command::Agent { data: data.ok_or("Falta --data")?, previous, config }),
        "run" | "verify" if data.is_some() || previous.is_some() => Err(format!("{verb} no lleva --data")),
        "run" => Ok(Command::Run { config: config.ok_or("Falta --config")? }),
        "verify" => Ok(Command::Verify { config: config.ok_or("Falta --config")? }),
        other => Err(format!("Comando desconocido: {other}")),
    }
}

fn count(n: impl Into<u64>, one: &str, many: &str) -> String {
    let n = n.into();
    format!("{n} {}", if n == 1 { one } else { many })
}

fn summary(r: &Report) -> String {
    let tables = r.recipes.iter().map(|x| x.tables.len() as u64).sum::<u64>();
    let mut line = [
        format!("{} {} · {:.1} s", r.started_at, r.status, r.seconds),
        count(r.rows_read, "fila leída", "filas leídas"),
        count(tables, "tabla", "tablas"),
        count(r.controls as u64, "control", "controles"),
        count(r.findings_open as u64, "hallazgo abierto", "hallazgos abiertos"),
        count(r.events.sent as u64, "evento enviado", "eventos enviados"),
    ]
    .join(" · ");
    if r.events.pending > 0 {
        line.push_str(&format!(" · {} por enviar", r.events.pending));
    }
    for e in r.recipes.iter().flat_map(|x| x.errors.iter().map(move |e| format!("{}: {e}", x.recipe))).chain(r.errors.iter().cloned()) {
        line.push_str(&format!("\n  error: {e}"));
    }
    line
}

fn island(path: &Path) -> Result<Island, String> {
    let config = Config::load(path)?;
    Island::new(config, &|name| std::env::var(name).ok())
}

/// True after the first Ctrl-C or SIGTERM, which prints `notice`; a second Ctrl-C exits.
fn stop_signal(notice: &'static str) -> watch::Receiver<bool> {
    let (stop, stopped) = watch::channel(false);
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = term.recv() => {}
            }
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
        stop.send_replace(true);
        eprintln!("{notice}");
        let _ = tokio::signal::ctrl_c().await;
        std::process::exit(130);
    });
    stopped
}

async fn run(config: PathBuf) -> ExitCode {
    let island = match island(&config) {
        Ok(i) => i,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    eprintln!("Registro de ejecuciones: {}", log_path(&island.config.project).display());
    let r = island.run().await;
    println!("{}", summary(&r));
    if r.status == "ok" {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

async fn verify(config: PathBuf) -> ExitCode {
    let island = match island(&config) {
        Ok(i) => i,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let r = island.run().await;
    println!("{}\n", summary(&r));
    let checks = island.checks().await;
    println!("{}", verify::table(&checks));
    let failed = checks.iter().filter(|c| !c.ok).count();
    println!("\n{} de {} comprobaciones bien.", checks.len() - failed, checks.len());
    if failed == 0 && r.status == "ok" {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

/// `previous` when it holds an enrolled island, else `data`.
fn data_folder(data: PathBuf, previous: Option<PathBuf>) -> PathBuf {
    previous.filter(|p| trama_island::identity::identity_path(p).is_file()).unwrap_or(data)
}

async fn agent(data: PathBuf, config: Option<PathBuf>) -> ExitCode {
    let install = match config.as_deref().map(Install::load).transpose() {
        Ok(i) => i.unwrap_or_default(),
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let env = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
    let options = agent::Options {
        data,
        install,
        platform: env("TRAMA_PLATFORM_URL"),
        enrollment: env("TRAMA_ISLAND_ENROLLMENT"),
        env: Arc::new(env),
        timing: agent::Timing::default(),
    };
    let stop = stop_signal("Ctrl-C otra vez para salir ya.");
    match agent::run(options, stop).await {
        Ok(_) => ExitCode::SUCCESS,
        Err(fatal) => {
            eprintln!("{}", fatal.message);
            ExitCode::from(fatal.code)
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse(&args) {
        Ok(Command::Agent { data, previous, config }) => agent(data_folder(data, previous), config).await,
        Ok(Command::Run { config }) => run(config).await,
        Ok(Command::Verify { config }) => verify(config).await,
        Err(e) => {
            eprintln!("{e}\n\n{USAGE}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(text: &str) -> Vec<String> {
        text.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn commands() {
        assert_eq!(parse(&args("agent --data /data")), Ok(Command::Agent { data: "/data".into(), previous: None, config: None }));
        assert_eq!(
            parse(&args("agent --config island.toml --data /data --previous-data /datos")),
            Ok(Command::Agent { data: "/data".into(), previous: Some("/datos".into()), config: Some("island.toml".into()) })
        );
        assert_eq!(parse(&args("run --config island.toml")), Ok(Command::Run { config: "island.toml".into() }));
        assert_eq!(parse(&args("verify --config a.toml")), Ok(Command::Verify { config: "a.toml".into() }));
        assert!(parse(&args("agent --config island.toml")).unwrap_err().contains("--data"));
        assert!(parse(&args("run --config a.toml --data /data")).is_err());
        assert!(parse(&args("run --config a.toml --previous-data /datos")).is_err());
        assert!(parse(&args("run --config a.toml --every 1h")).is_err());
        assert!(parse(&args("serve --config island.toml")).is_err());
        assert!(parse(&args("run")).is_err());
        assert!(parse(&[]).is_err());
    }

    #[test]
    fn an_enrolled_previous_folder_is_used_instead_of_data() {
        let dir = tempfile::tempdir().unwrap();
        let (data, previous) = (dir.path().join("data"), dir.path().join("datos"));
        assert_eq!(data_folder(data.clone(), Some(previous.clone())), data, "a missing previous folder");
        std::fs::create_dir_all(&previous).unwrap();
        assert_eq!(data_folder(data.clone(), Some(previous.clone())), data, "a previous folder without an island");
        let identity = trama_island::identity::identity_path(&previous);
        std::fs::create_dir_all(identity.parent().unwrap()).unwrap();
        std::fs::write(&identity, "{}").unwrap();
        assert_eq!(data_folder(data.clone(), Some(previous.clone())), previous);
        assert_eq!(data_folder(data.clone(), None), data);
    }
}
