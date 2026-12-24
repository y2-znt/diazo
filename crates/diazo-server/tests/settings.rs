//! Runs the real binary with settings only a shell can write.
#![cfg(unix)]

use std::{
    error::Error,
    ffi::OsStr,
    io::{BufRead, BufReader},
    os::unix::ffi::OsStrExt,
    process::{Command, Stdio},
};

#[test]
fn a_secret_it_cannot_read_is_not_in_its_log() -> Result<(), Box<dyn Error>> {
    let mut server = Command::new(env!("CARGO_BIN_EXE_diazo-server"))
        .env("PORT", "0")
        .env("NODE_SERVER_URL", "http://127.0.0.1:9")
        .env("CANVAS_VERSIONS_FILE", "/dev/null")
        .env("DATABASE_URL", "postgres://127.0.0.1:9/none")
        .env("BETTER_AUTH_SECRET", OsStr::from_bytes(b"fake-secret-\xE9"))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    // It says where it listens once its settings are read.
    let stdout = server.stdout.take().ok_or("no stdout")?;
    let started = BufReader::new(stdout).read_line(&mut String::new());
    server.kill()?;
    let log = String::from_utf8(server.wait_with_output()?.stderr)?;
    started?;
    let expected = "every canvas is left to node: BETTER_AUTH_SECRET is not valid UTF-8";
    assert!(log.lines().any(|line| line == expected), "{log}");
    assert!(!log.contains("fake-secret"), "{log}");
    Ok(())
}
