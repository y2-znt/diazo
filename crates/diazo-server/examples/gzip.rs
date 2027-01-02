//! Times gzip on one file, for `benchmarks/gzip.ts`: `gzip <file> <level> <seconds>`.

use std::{
    env,
    error::Error,
    fs,
    io::{Read, Write},
    time::{Duration, Instant},
};

use flate2::{Compression, read::GzDecoder, write::GzEncoder};

fn gzip(input: &[u8], level: Compression) -> std::io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), level);
    encoder.write_all(input)?;
    encoder.finish()
}

fn main() -> Result<(), Box<dyn Error>> {
    let [file, level, seconds] = env::args()
        .skip(1)
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| "usage: gzip <file> <level> <seconds>")?;
    let input = fs::read(file)?;
    let level = Compression::new(level.parse()?);
    let limit = Duration::try_from_secs_f64(seconds.parse()?)?;

    let output = gzip(&input, level)?;
    let mut unpacked = Vec::new();
    GzDecoder::new(output.as_slice()).read_to_end(&mut unpacked)?;
    if unpacked != input {
        return Err("gzip did not round-trip".into());
    }
    let bytes = output.len();
    let mut rounds = 0_u32;
    let started = Instant::now();
    while started.elapsed() < limit {
        std::hint::black_box(gzip(std::hint::black_box(&input), level)?);
        rounds += 1;
    }
    let ms = started.elapsed().as_secs_f64() * 1000.0 / f64::from(rounds);
    println!(r#"{{"ms":{ms},"bytes":{bytes}}}"#);
    Ok(())
}
