//! The board-server runner of the plan in force. It restarts when the plan changes the
//! connections it declares or the board-server envelope; after a refusal it waits for a new
//! envelope.

use super::applied::Applied;
use super::status::Board;
use super::{say, Agent};
use crate::runner::{stopped, query_log_path, Exit, Runner, Tables};
use crate::seal::BoardServer;
use std::sync::Arc;
use tokio::sync::watch;
use trama_board::live::runner::Served;

/// The server and the connections to declare, when the plan has a usable board server.
fn wanted(applied: &Applied) -> Result<Option<(BoardServer, Vec<Served>)>, String> {
    match &applied.board {
        None => Ok(None),
        Some(Err(why)) => Err(format!("El servidor de pizarras del plan no se puede usar: {why}")),
        Some(Ok(server)) => {
            let served = applied.served();
            if served.is_empty() {
                return Err("No hay conexiones que servir a las pizarras".into());
            }
            Ok(Some((server.clone(), served)))
        }
    }
}

pub(crate) async fn run(agent: Arc<Agent>, mut stop: watch::Receiver<bool>) {
    let mut plans = agent.applied.subscribe();
    let mut refused: Option<BoardServer> = None;
    loop {
        let applied = plans.borrow_and_update().clone();
        let target = match wanted(&applied) {
            Ok(None) => {
                agent.set_board(Board::None);
                None
            }
            Err(why) => {
                agent.set_board(Board::Disconnected(why));
                None
            }
            Ok(Some((server, _))) if refused.as_ref() == Some(&server) => None,
            Ok(Some(target)) => Some(target),
        };
        let Some((server, served)) = target else {
            tokio::select! {
                _ = stopped(&mut stop) => return,
                changed = plans.changed() => if changed.is_err() { return },
            }
            continue;
        };
        refused = None;
        let tables = Tables { prep: agent.prep.clone(), project: agent.data.clone() };
        let notify = agent.clone();
        let runner = Runner::new(agent.client.clone(), &server.url, server.token.clone(), served.clone(), agent.source.catalog(), Some(tables), query_log_path(&agent.data)).map(|r| {
            r.with_backoff(agent.timing.first_wait).on_open(Arc::new(move |open| {
                notify.set_board(if open { Board::Connected } else { Board::Disconnected("Se cortó el flujo con el servidor de pizarras".into()) })
            }))
        });
        let runner = match runner {
            Ok(r) => r,
            Err(why) => {
                agent.set_board(Board::Disconnected(why));
                tokio::select! {
                    _ = stopped(&mut stop) => return,
                    changed = plans.changed() => if changed.is_err() { return },
                }
                continue;
            }
        };
        agent.set_board(Board::Disconnected("Conectando con el servidor de pizarras".into()));
        let (end, ending) = watch::channel(false);
        let serving = runner.serve(ending);
        tokio::pin!(serving);
        loop {
            tokio::select! {
                exit = &mut serving => {
                    if let Exit::Refused(why) = exit {
                        say(&why);
                        agent.set_board(Board::Disconnected(why));
                        refused = Some(server.clone());
                    }
                    break;
                }
                _ = stopped(&mut stop) => {
                    end.send_replace(true);
                    (&mut serving).await;
                    return;
                }
                changed = plans.changed() => {
                    let same = changed.is_ok() && matches!(wanted(&plans.borrow()), Ok(Some((s, d))) if s == server && d == served);
                    if !same {
                        end.send_replace(true);
                        (&mut serving).await;
                        break;
                    }
                }
            }
        }
    }
}
