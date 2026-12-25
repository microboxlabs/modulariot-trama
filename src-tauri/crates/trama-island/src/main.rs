use std::path::{Path, PathBuf};
use std::process::ExitCode;
use trama_island::{log_path, verify, Config, Island, Report};

const USAGE: &str = "Uso:
  trama-island run --config <isla.toml>
  trama-island verify --config <isla.toml>";

#[derive(Debug, PartialEq)]
enum Command {
    Run { config: PathBuf },
    Verify { config: PathBuf },
}

fn parse(args: &[String]) -> Result<Command, String> {
    let (verb, rest) = args.split_first().ok_or("Falta el comando")?;
    let mut config = None;
    let mut it = rest.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--config" => config = Some(PathBuf::from(it.next().ok_or("--config espera la ruta del archivo")?)),
            other => return Err(format!("Opción desconocida: {other}")),
        }
    }
    match verb.as_str() {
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

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse(&args) {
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
        assert_eq!(parse(&args("run --config isla.toml")), Ok(Command::Run { config: "isla.toml".into() }));
        assert_eq!(parse(&args("verify --config a.toml")), Ok(Command::Verify { config: "a.toml".into() }));
        assert!(parse(&args("run --config a.toml --every 1h")).is_err());
        assert!(parse(&args("serve --config nodo.toml")).is_err());
        assert!(parse(&args("run")).is_err());
        assert!(parse(&[]).is_err());
    }
}
