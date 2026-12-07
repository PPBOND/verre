#![cfg(windows)]

mod conpty;
mod hosts;
mod screen;

use std::{
    io::{self, Read, Write},
    path::Path,
    sync::{
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    thread,
    time::Instant,
};

use conpty::{Console, Job};
pub use hosts::{config_hosts, Host};
pub use screen::{Frame, Size};
use screen::{Parser, Screen};

const CHUNK: usize = 32 * 1024;
const MAX_INPUT: usize = 64 * 1024;

pub struct Session {
    console: Arc<Mutex<Option<Console>>>,
    job: Arc<Job>,
    screen: Arc<Mutex<Screen>>,
    input: SyncSender<Option<Vec<u8>>>,
}

impl Session {
    pub fn connect(target: &str, size: Size, background: u32) -> io::Result<Self> {
        let args = ssh_args(target)?;
        let ssh = conpty::system_directory()?.join("OpenSSH/ssh.exe");
        if !ssh.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "Windows OpenSSH Client (ssh.exe) is unavailable",
            ));
        }
        Self::spawn(&ssh, &args, size, background)
    }

    fn spawn(program: &Path, args: &[&str], size: Size, background: u32) -> io::Result<Self> {
        let job = Arc::new(Job::new()?);
        let (pty, mut reader, mut writer) = Console::new(size)?;
        let (output, chunks) = mpsc::sync_channel(32);
        let (input, writes) = mpsc::sync_channel::<Option<Vec<u8>>>(16);
        let screen = Arc::new(Mutex::new(Screen::new(size, background, input.clone())));
        let grid = Arc::clone(&screen);
        thread::Builder::new()
            .name("verre-ssh-parser".into())
            .spawn(move || parse_output(&grid, chunks))?;
        thread::Builder::new()
            .name("verre-ssh-output".into())
            .spawn(move || {
                let mut chunk = [0; CHUNK];
                loop {
                    match reader.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(bytes) => {
                            if output.send(chunk[..bytes].to_vec()).is_err() {
                                break;
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
            })?;
        thread::Builder::new()
            .name("verre-ssh-input".into())
            .spawn(move || {
                while let Ok(Some(bytes)) = writes.recv() {
                    if writer.write_all(&bytes).is_err() {
                        break;
                    }
                }
            })?;

        let process = pty.spawn(program, args, &job)?;
        let session = Self {
            console: Arc::new(Mutex::new(Some(pty))),
            job,
            screen,
            input,
        };
        let console = Arc::clone(&session.console);
        let job = Arc::clone(&session.job);
        let grid = Arc::clone(&session.screen);
        let input = session.input.clone();
        thread::Builder::new()
            .name("verre-ssh-exit".into())
            .spawn(move || {
                let code = conpty::wait(process).unwrap_or(1);
                job.terminate();
                let _ = input.try_send(None);
                let pty = console.lock().unwrap().take();
                drop(pty);
                grid.lock().unwrap().set_exit(code);
            })?;
        Ok(session)
    }

    pub fn input(&self, text: String, paste: bool) -> io::Result<()> {
        if text.len() > MAX_INPUT {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Terminal input exceeds 64 KiB",
            ));
        }
        let (bytes, scroll) = self.screen.lock().unwrap().input(text, paste);
        self.input
            .try_send(Some(bytes))
            .map_err(|error| match error {
                mpsc::TrySendError::Full(_) => {
                    io::Error::new(io::ErrorKind::WouldBlock, "Terminal input queue is full")
                }
                mpsc::TrySendError::Disconnected(_) => {
                    io::Error::new(io::ErrorKind::BrokenPipe, "Terminal has exited")
                }
            })?;
        if scroll {
            self.screen.lock().unwrap().bottom();
        }
        Ok(())
    }

    pub fn frame(
        &self,
        since: Option<u32>,
        size: Size,
        scroll: i32,
        background: u32,
    ) -> io::Result<Option<Frame>> {
        if self.screen.lock().unwrap().size() != size {
            let console = self.console.lock().unwrap();
            self.screen.lock().unwrap().resize(size);
            if let Some(pty) = console.as_ref() {
                pty.resize(size)?;
            }
        }
        let mut screen = self.screen.lock().unwrap();
        let since = if screen.set_background(background) {
            None
        } else {
            since
        };
        Ok(screen.frame(since, scroll))
    }

    pub fn disconnect(&self) {
        self.job.terminate();
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.disconnect();
    }
}

fn parse_output(screen: &Mutex<Screen>, chunks: Receiver<Vec<u8>>) {
    let mut parser = Parser::new();
    loop {
        let next = match parser.sync_timeout().0 {
            Some(deadline) => {
                chunks.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            }
            None => chunks
                .recv()
                .map_err(|_| mpsc::RecvTimeoutError::Disconnected),
        };
        let mut screen = screen.lock().unwrap();
        match next {
            Ok(bytes) => {
                if parser
                    .sync_timeout()
                    .0
                    .is_some_and(|deadline| deadline <= Instant::now())
                {
                    screen.flush_sync(&mut parser);
                }
                screen.advance(&mut parser, &bytes);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => screen.flush_sync(&mut parser),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                screen.flush_sync(&mut parser);
                screen.finish_output();
                break;
            }
        }
    }
}

// Restrict the destination to one argument, including when OpenSSH expands it in config.
fn valid_target(target: &str) -> bool {
    !target.is_empty()
        && target.len() <= 255
        && !target.starts_with('-')
        && target
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-@:[]".contains(&b))
}

fn ssh_args(target: &str) -> io::Result<[&str; 7]> {
    if !valid_target(target) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Enter an SSH host alias or user@host",
        ));
    }
    Ok([
        "-t",
        "-o",
        "ServerAliveInterval=60",
        "-o",
        "ConnectTimeout=15",
        "--",
        target,
    ])
}

#[cfg(test)]
mod tests;
