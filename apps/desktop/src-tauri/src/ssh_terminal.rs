use std::sync::{Arc, Mutex};

use serde::Deserialize;
use tauri::{State, WebviewWindow};
use verre_ssh_terminal::{Frame, Session, Size};

#[derive(Default)]
pub(crate) struct Terminal(Mutex<Slot>);

#[derive(Default)]
struct Slot {
    shutting_down: bool,
    active: Option<Active>,
}

struct Active {
    id: u32,
    startup: Arc<()>,
    session: Option<Arc<Session>>,
}

impl Terminal {
    pub(crate) fn reset(&self, shutting_down: bool) {
        let mut slot = self.0.lock().unwrap();
        slot.shutting_down |= shutting_down;
        let active = slot.active.take();
        drop(slot);
        disconnect(active);
    }

    fn close(&self, id: u32) {
        let mut slot = self.0.lock().unwrap();
        if slot.active.as_ref().is_some_and(|active| active.id == id) {
            let active = slot.active.take();
            drop(slot);
            disconnect(active);
        }
    }

    fn session(&self, id: u32) -> Result<Arc<Session>, String> {
        self.0
            .lock()
            .unwrap()
            .active
            .as_ref()
            .filter(|active| active.id == id)
            .and_then(|active| active.session.clone())
            .ok_or_else(|| "SSH session is closed".to_owned())
    }
}

fn disconnect(active: Option<Active>) {
    if let Some(session) = active.and_then(|active| active.session) {
        session.disconnect();
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(crate) enum Request {
    Connect {
        target: String,
        cols: u16,
        rows: u16,
        background: u32,
    },
    Frame {
        since: Option<u32>,
        cols: u16,
        rows: u16,
        scroll: i32,
        background: u32,
    },
    Input {
        text: String,
        paste: bool,
    },
    Close,
}

#[tauri::command]
pub(crate) async fn ssh_terminal(
    window: WebviewWindow,
    terminal: State<'_, Terminal>,
    id: u32,
    request: Request,
) -> Result<Option<Frame>, String> {
    crate::require_local_window(&window)?;
    match request {
        Request::Connect {
            target,
            cols,
            rows,
            background,
        } => {
            let startup = Arc::new(());
            {
                let mut slot = terminal.0.lock().unwrap();
                if slot.shutting_down || slot.active.is_some() {
                    return Err("Close the current SSH session before connecting".into());
                }
                slot.active = Some(Active {
                    id,
                    startup: Arc::clone(&startup),
                    session: None,
                });
            }
            let started = tauri::async_runtime::spawn_blocking(move || {
                Session::connect(&target, Size::new(cols, rows), background)
            })
            .await
            .map_err(|error| error.to_string())
            .and_then(|session| session.map_err(|error| error.to_string()));
            let mut slot = terminal.0.lock().unwrap();
            let Some(active) = slot
                .active
                .as_mut()
                .filter(|active| Arc::ptr_eq(&startup, &active.startup))
            else {
                return Err("SSH session is closed".into());
            };
            match started {
                Ok(session) => active.session = Some(Arc::new(session)),
                Err(error) => {
                    slot.active = None;
                    return Err(error);
                }
            }
        }
        Request::Frame {
            since,
            cols,
            rows,
            scroll,
            background,
        } => {
            let session = terminal.session(id)?;
            return tauri::async_runtime::spawn_blocking(move || {
                session.frame(since, Size::new(cols, rows), scroll, background)
            })
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string());
        }
        Request::Input { text, paste } => terminal
            .session(id)?
            .input(text, paste)
            .map_err(|error| error.to_string())?,
        Request::Close => terminal.close(id),
    }
    Ok(None)
}
