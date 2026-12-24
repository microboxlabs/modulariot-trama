use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant};
use tokio::sync::watch;
use trama_island::{log_path, query_log_path, verify, Config, Exit, Island, Report, Runner};

const USAGE: &str = "Uso:
  trama-island run --config <isla.toml> [--once | --every 15m]
  trama-island verify --config <isla.toml>
  trama-island serve --config <nodo.toml>";

const MIN_EVERY: Duration = Duration::from_secs(10);

#[derive(Debug, PartialEq)]
enum Command {
    Run { config: PathBuf, every: Option<Duration> },
    Verify { config: PathBuf },
    Serve { config: PathBuf },
}

/// `90s`, `15m`, `1h`.
fn duration(text: &str) -> Result<Duration, String> {
    let bad = || format!("--every espera un intervalo como 30s, 15m o 1h, no {text}");
    let t = text.trim();
    let (n, unit) = t.split_at(t.char_indices().last().map_or(0, |(i, _)| i));
    let n: u64 = n.parse().map_err(|_| bad())?;
    let secs = match unit {
        "s" => n,
        "m" => n * 60,
        "h" => n * 3600,
        _ => return Err(bad()),
    };
    let d = Duration::from_secs(secs);
    if d < MIN_EVERY {
        return Err(format!("--every es al menos {}s", MIN_EVERY.as_secs()));
    }
    Ok(d)
}

fn parse(args: &[String]) -> Result<Command, String> {
    let (verb, rest) = args.split_first().ok_or("Falta el comando")?;
    let mut config = None;
    let mut every = None;
    let mut once = false;
    let mut it = rest.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--config" => config = Some(PathBuf::from(it.next().ok_or("--config espera la ruta del archivo")?)),
            "--once" => once = true,
            "--every" => every = Some(duration(it.next().ok_or("--every espera un intervalo")?)?),
            other => return Err(format!("Opción desconocida: {other}")),
        }
    }
    let config = config.ok_or("Falta --config")?;
    match verb.as_str() {
        "run" if once && every.is_some() => Err("Usa --once o --every, no ambos".into()),
        "run" => Ok(Command::Run { config, every }),
        "verify" if once || every.is_some() => Err("verify ejecuta una vez; no lleva --once ni --every".into()),
        "verify" => Ok(Command::Verify { config }),
        "serve" if once || every.is_some() => Err("serve no lleva --once ni --every".into()),
        "serve" => Ok(Command::Serve { config }),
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

async fn run(config: PathBuf, every: Option<Duration>) -> ExitCode {
    let island = match island(&config) {
        Ok(i) => i,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    eprintln!("Registro de ejecuciones: {}", log_path(&island.config.project).display());
    let Some(every) = every else {
        let r = island.run().await;
        println!("{}", summary(&r));
        return if r.status == "ok" { ExitCode::SUCCESS } else { ExitCode::from(1) };
    };
    let mut stop = stop_signal("La isla se detiene al terminar la ejecución en curso. Ctrl-C otra vez para salir ya.");
    loop {
        let started = Instant::now();
        println!("{}", summary(&island.run().await));
        let wait = every.saturating_sub(started.elapsed());
        tokio::select! {
            biased;
            _ = stop.wait_for(|s| *s) => return ExitCode::SUCCESS,
            _ = tokio::time::sleep(wait) => {}
        }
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

async fn serve(path: PathBuf) -> ExitCode {
    let started = Config::load(&path).and_then(|config| {
        let log = query_log_path(&config.project);
        Runner::new(config, &|name| std::env::var(name).ok()).map(|runner| (runner, log))
    });
    let (runner, log) = match started {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    eprintln!("Registro de consultas: {}", log.display());
    let stop = stop_signal("El nodo deja de recibir consultas y espera las que están en curso, hasta 30 s. Ctrl-C otra vez para salir ya.");
    match runner.serve(stop).await {
        Exit::Stopped => ExitCode::SUCCESS,
        Exit::Refused(e) => {
            eprintln!("{e}");
            ExitCode::from(1)
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse(&args) {
        Ok(Command::Run { config, every }) => run(config, every).await,
        Ok(Command::Verify { config }) => verify(config).await,
        Ok(Command::Serve { config }) => serve(config).await,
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
    fn commands_and_intervals() {
        assert_eq!(parse(&args("run --config isla.toml")), Ok(Command::Run { config: "isla.toml".into(), every: None }));
        assert_eq!(parse(&args("run --config isla.toml --once")), Ok(Command::Run { config: "isla.toml".into(), every: None }));
        assert_eq!(parse(&args("run --every 15m --config a.toml")), Ok(Command::Run { config: "a.toml".into(), every: Some(Duration::from_secs(900)) }));
        assert_eq!(parse(&args("verify --config a.toml")), Ok(Command::Verify { config: "a.toml".into() }));
        assert_eq!(parse(&args("serve --config nodo.toml")), Ok(Command::Serve { config: "nodo.toml".into() }));
        assert!(parse(&args("serve --config nodo.toml --every 1h")).is_err());
        assert_eq!(duration("1h"), Ok(Duration::from_secs(3600)));
        assert_eq!(duration("45s"), Ok(Duration::from_secs(45)));
        assert!(duration("5s").is_err());
        assert!(duration("15").is_err());
        assert!(duration("m").is_err());
        assert!(duration("15ñ").is_err());
        assert!(parse(&args("run --config a.toml --once --every 1h")).is_err());
        assert!(parse(&args("verify --config a.toml --once")).is_err());
        assert!(parse(&args("run")).is_err());
        assert!(parse(&args("borrar --config a.toml")).is_err());
        assert!(parse(&[]).is_err());
    }
}
