//! Runs the real binary: signals and draining do not show on the router.
#![cfg(unix)]

use std::{
    error::Error,
    io::{BufRead, BufReader, Write},
    net::TcpStream,
    process::{Child, Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

struct Server {
    child: Child,
    address: String,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Returns as soon as the server says where it listens.
fn start() -> Result<Server, Box<dyn Error>> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_diazo-server"))
        .env("PORT", "0")
        .stdout(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let mut server = Server {
        child,
        address: String::new(),
    };
    let mut line = String::new();
    BufReader::new(stdout).read_line(&mut line)?;
    server.address = line
        .trim()
        .strip_prefix("diazo-server http://")
        .ok_or("unexpected first line")?
        .to_owned();
    Ok(server)
}

fn stop(server: &mut Server, signal: &str) -> Result<ExitStatus, Box<dyn Error>> {
    let pid = server.child.id().to_string();
    assert!(
        Command::new("kill")
            .args([signal, &pid])
            .status()?
            .success()
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Some(status) = server.child.try_wait()? {
            return Ok(status);
        }
        thread::sleep(Duration::from_millis(20));
    }
    Err("still running 10 s after the signal".into())
}

#[test]
fn a_signal_sent_at_once_stops_it_cleanly() -> Result<(), Box<dyn Error>> {
    for signal in ["-TERM", "-INT"] {
        for _ in 0..10 {
            let status = stop(&mut start()?, signal)?;
            assert!(status.success(), "{signal}: {status}");
        }
    }
    Ok(())
}

#[test]
fn a_half_sent_request_does_not_hold_it() -> Result<(), Box<dyn Error>> {
    let mut server = start()?;
    let mut client = TcpStream::connect(&server.address)?;
    client.write_all(b"GET /healthz HTTP/1.1\r\nHo")?;
    thread::sleep(Duration::from_millis(200));
    let asked = Instant::now();
    assert!(stop(&mut server, "-TERM")?.success());
    assert!(asked.elapsed() >= Duration::from_secs(4), "did not drain");
    Ok(())
}

#[test]
fn an_unused_connection_does_not_hold_it() -> Result<(), Box<dyn Error>> {
    let mut server = start()?;
    let mut client = TcpStream::connect(&server.address)?;
    client.write_all(b"GET /healthz HTTP/1.1\r\nHost: a\r\n\r\n")?;
    BufReader::new(client.try_clone()?).read_line(&mut String::new())?;
    let asked = Instant::now();
    assert!(stop(&mut server, "-TERM")?.success());
    assert!(asked.elapsed() < Duration::from_secs(2), "waited for it");
    Ok(())
}
