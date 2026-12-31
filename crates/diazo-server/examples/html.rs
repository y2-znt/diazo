//! Times html5ever for `benchmarks/html.ts`: `html <parse|rewrite> <seconds> <file>...`,
//! or prints one page back: `html print <file>`.

use std::{
    env,
    error::Error,
    fs, io,
    time::{Duration, Instant},
};

use html5ever::{ParseOpts, parse_document, serialize, tendril::TendrilSink};
use markup5ever_rcdom::{RcDom, SerializableHandle};

fn parse(html: &str) -> RcDom {
    parse_document(RcDom::default(), ParseOpts::default()).one(html)
}

fn rewrite(html: &str) -> io::Result<Vec<u8>> {
    let mut output = Vec::with_capacity(html.len());
    let document = SerializableHandle::from(parse(html).document);
    serialize(&mut output, &document, Default::default())?;
    Ok(output)
}

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let (rewrites, seconds, files) = match args.as_slice() {
        ["print", file] => {
            io::Write::write_all(&mut io::stdout(), &rewrite(&fs::read_to_string(file)?)?)?;
            return Ok(());
        }
        ["parse", seconds, files @ ..] => (false, seconds, files),
        ["rewrite", seconds, files @ ..] => (true, seconds, files),
        _ => return Err("usage: html <parse|rewrite> <seconds> <file>...".into()),
    };
    let limit = Duration::try_from_secs_f64(seconds.parse()?)?;
    let pages = files
        .iter()
        .map(fs::read_to_string)
        .collect::<io::Result<Vec<_>>>()?;

    let mut rounds = 0_u32;
    let started = Instant::now();
    while started.elapsed() < limit {
        for page in &pages {
            let page = std::hint::black_box(page);
            if rewrites {
                std::hint::black_box(rewrite(page)?);
            } else {
                std::hint::black_box(parse(page));
            }
        }
        rounds += 1;
    }
    println!(
        "{}",
        started.elapsed().as_secs_f64() * 1000.0 / f64::from(rounds)
    );
    Ok(())
}
