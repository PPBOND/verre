use std::{
    io::{BufRead, Write},
    os::windows::io::{FromRawHandle, OwnedHandle},
    process::Command,
    time::Duration,
};

use serde_json::Value;
use windows_sys::Win32::{
    Foundation::WAIT_OBJECT_0,
    System::{
        Console::{
            GetConsoleMode, GetStdHandle, SetConsoleMode, ENABLE_VIRTUAL_TERMINAL_PROCESSING,
            STD_OUTPUT_HANDLE,
        },
        Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
    },
};

use super::*;

const TEST_BG: u32 = 0x111318;

#[test]
fn ssh_destination_is_one_argument() {
    assert_eq!(&ssh_args("me@dev-box").unwrap()[5..], &["--", "me@dev-box"]);
    assert!(ssh_args("me@[::1]").is_ok());
    for target in [
        "",
        "-oProxyCommand=x",
        "host command",
        "host\n",
        "a\"",
        "a%PATH%",
        "a\\b",
    ] {
        assert!(ssh_args(target).is_err(), "{target:?}");
    }
}

#[test]
fn config_hosts_lists_concrete_aliases() {
    let config = "\
User global
Host dev box-2 *.corp !bad
    HostName 10.0.0.5
    User me
    Port 2200
    User other
Host=\"quoted\"
  hostname=q.example
  port 22
Match host dev
    User ignored
Host * ?
    User any
Host -oProxyCommand=x
Host plain dev
";
    let hosts: Vec<_> = hosts::parse(config)
        .into_iter()
        .map(|host| (host.alias, host.detail))
        .collect();
    assert_eq!(
        hosts,
        [
            ("dev".into(), "me@10.0.0.5:2200".into()),
            ("box-2".into(), "me@10.0.0.5:2200".into()),
            ("quoted".into(), "q.example".into()),
            ("plain".into(), String::new()),
        ]
    );
}

#[test]
fn screen_tracks_sync_updates_wide_text_and_history() {
    let size = Size::new(32, 4);
    let (input, replies) = mpsc::sync_channel(16);
    let mut screen = Screen::new(size, TEST_BG, input);
    let mut parser = Parser::new();
    let initial = json(screen.frame(None, 0).unwrap());
    let revision = initial["revision"].as_u64().unwrap() as u32;
    let wide = "界🙂".as_bytes();
    screen.advance(&mut parser, b"\x1b[?2026h");
    screen.advance(&mut parser, &wide[..2]);
    screen.advance(&mut parser, &wide[2..]);
    assert!(screen.frame(Some(revision), 0).is_none());
    screen.advance(&mut parser, b"\x1b[?2026l\x1b[6n");
    let frame = json(screen.frame(Some(revision), 0).unwrap());
    assert!(!frame["full"].as_bool().unwrap());
    assert_eq!(frame["lines"][0][1][0][1], 2);
    assert!(frame.to_string().contains("界"));
    assert!(frame.to_string().contains("🙂"));
    assert_eq!(replies.try_recv().unwrap().unwrap(), b"\x1b[1;5R");

    screen.advance(&mut parser, b"\x1b[?1049h\x1b[?2004hFULLSCREEN");
    assert!(json(screen.frame(None, 0).unwrap())["altScreen"]
        .as_bool()
        .unwrap());
    assert_eq!(
        screen.input("A\nB".into(), true).0,
        b"\x1b[200~A\rB\x1b[201~"
    );
    screen.advance(&mut parser, b"\x1b[?1049l");
    assert!(json(screen.frame(None, 0).unwrap())
        .to_string()
        .contains("界"));

    for _ in 0..100 {
        screen.advance(
            &mut parser,
            "彩色\x1b[32m output\x1b[0m\r\n".repeat(500).as_bytes(),
        );
    }
    let scrolled = json(screen.frame(None, 5_000).unwrap());
    assert_eq!(scrolled["history"], 5_000);
    assert_eq!(scrolled["offset"], 5_000);
    assert_eq!(scrolled["lines"].as_array().unwrap().len(), 4);
    assert_eq!(json(screen.frame(None, -5_000).unwrap())["offset"], 0);
    assert!(screen.set_background(0xf5edd8));
    let light = json(screen.frame(None, 0).unwrap());
    assert_eq!(light["background"], 0xf5edd8);
    assert_ne!(light["lines"][0][1][0][2], scrolled["lines"][0][1][0][2]);
}

#[test]
fn conpty_round_trip_resize_and_disconnect() {
    let size = Size::new(80, 12);
    let resized = Size::new(96, 18);
    for _ in 0..3 {
        let session = Session::spawn(
            &std::env::current_exe().unwrap(),
            &[
                "--ignored",
                "--exact",
                "tests::fixture_child",
                "--nocapture",
            ],
            size,
            TEST_BG,
        )
        .unwrap();
        let ready = until(&session, size, |frame| frame.to_string().contains("child="));
        let text = ready.to_string();
        let pid = text
            .split("child=")
            .nth(1)
            .unwrap()
            .chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
            .parse::<u32>()
            .unwrap();
        let child = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        assert!(!child.is_null());
        let child = unsafe { OwnedHandle::from_raw_handle(child) };

        session.input("local check\r".to_owned(), false).unwrap();
        let echo = until(&session, resized, |frame| {
            frame.to_string().contains("ECHO=local check")
        });
        assert_eq!(echo["cols"], 96);
        assert_eq!(echo["rows"], 18);
        session.disconnect();
        let exited = until(&session, resized, |frame| !frame["exitCode"].is_null());
        assert_ne!(exited["exitCode"], 0);
        use std::os::windows::io::AsRawHandle;
        assert_eq!(
            unsafe { WaitForSingleObject(child.as_raw_handle(), 1_000) },
            WAIT_OBJECT_0
        );
    }
}

#[test]
fn conpty_drains_output_before_reporting_exit() {
    let size = Size::new(80, 12);
    let session = Session::spawn(
        &std::env::current_exe().unwrap(),
        &[
            "--ignored",
            "--exact",
            "tests::fixture_short",
            "--nocapture",
        ],
        size,
        TEST_BG,
    )
    .unwrap();
    let frame = until(&session, size, |frame| frame["exitCode"] == 0);
    assert!(
        frame["lines"].as_array().unwrap().iter().any(|row| {
            let text: String = row[1]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|span| span[5].as_str())
                .collect();
            text.contains("LAST=窗口🙂")
        }),
        "{frame}"
    );
}

#[test]
fn conpty_concurrent_sessions_are_independent() {
    use std::os::windows::io::AsRawHandle;
    let size = Size::new(80, 12);
    let exe = std::env::current_exe().unwrap();
    let args = [
        "--ignored",
        "--exact",
        "tests::fixture_child",
        "--nocapture",
    ];
    let first = Session::spawn(&exe, &args, size, TEST_BG).unwrap();
    let second = Session::spawn(&exe, &args, size, TEST_BG).unwrap();

    let spawn_child = |session: &Session| {
        let ready = until(session, size, |frame| frame.to_string().contains("child="));
        let pid = ready
            .to_string()
            .split("child=")
            .nth(1)
            .unwrap()
            .chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
            .parse::<u32>()
            .unwrap();
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        assert!(!handle.is_null());
        unsafe { OwnedHandle::from_raw_handle(handle) }
    };
    let child_a = spawn_child(&first);
    let child_b = spawn_child(&second);

    first.disconnect();
    let exited_a = until(&first, size, |frame| !frame["exitCode"].is_null());
    assert_ne!(exited_a["exitCode"], 0);
    assert_eq!(
        unsafe { WaitForSingleObject(child_a.as_raw_handle(), 1_000) },
        WAIT_OBJECT_0
    );

    second.input("still-alive\r".to_owned(), false).unwrap();
    let echo_b = until(&second, size, |frame| {
        frame.to_string().contains("ECHO=still-alive")
    });
    assert!(echo_b["exitCode"].is_null());

    second.disconnect();
    let exited_b = until(&second, size, |frame| !frame["exitCode"].is_null());
    assert_ne!(exited_b["exitCode"], 0);
    assert_eq!(
        unsafe { WaitForSingleObject(child_b.as_raw_handle(), 1_000) },
        WAIT_OBJECT_0
    );
}

fn until(session: &Session, size: Size, matches: impl Fn(&Value) -> bool) -> Value {
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let frame = json(session.frame(None, size, 0, TEST_BG).unwrap().unwrap());
        if matches(&frame) {
            return frame;
        }
        assert!(
            Instant::now() < deadline,
            "ConPTY fixture timed out: {frame}"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

fn json(frame: Frame) -> Value {
    serde_json::to_value(frame).unwrap()
}

#[test]
#[ignore = "launched by the ConPTY test"]
fn fixture_child() {
    let stdout = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    let mut mode = 0;
    assert_ne!(unsafe { GetConsoleMode(stdout, &mut mode) }, 0);
    assert_ne!(
        unsafe { SetConsoleMode(stdout, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING) },
        0
    );
    let mut descendant = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "tests::fixture_descendant"])
        .spawn()
        .unwrap();
    println!("child={}", descendant.id());
    io::stdout().flush().unwrap();
    let mut line = String::new();
    io::stdin().lock().read_line(&mut line).unwrap();
    println!("ECHO={}", line.trim_end());
    io::stdout().flush().unwrap();
    thread::sleep(Duration::from_secs(30));
    descendant.wait().unwrap();
}

#[test]
#[ignore = "launched by the ConPTY test"]
fn fixture_descendant() {
    thread::sleep(Duration::from_secs(30));
}

#[test]
#[ignore = "launched by the ConPTY test"]
fn fixture_short() {
    println!("LAST=窗口🙂");
    io::stdout().flush().unwrap();
}
