use clap::Parser;
use trama_server::config::Config;

#[tokio::main]
async fn main() {
    let config = Config::parse();
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,tower_http=info".into());
    if config.log_format == "json" {
        tracing_subscriber::fmt().json().with_env_filter(filter).init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }
    if config.dev_auth {
        eprintln!("AVISO: --dev-auth entrega tokens a quien los pida en este computador. Úsalo solo para desarrollo local.");
    }
    let running = match trama_server::start(config, None).await {
        Ok(r) => r,
        Err(e) => {
            eprintln!("trama-server: {e}");
            std::process::exit(1);
        }
    };
    tracing::info!(addr = %running.addr, "listening");
    running.wait().await;
}
