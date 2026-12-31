use std::io::{self, Read, Write};

use hmac::digest::CtOutput;
use scrypt::{Params, scrypt};
use serde::Deserialize;
use sha2::Sha512;

use crate::Failure;

const SALT_LEN: usize = 32;
const KEY_LEN: usize = 64;
const HEX: &[u8; 16] = b"0123456789abcdef";

#[derive(Deserialize)]
struct Request {
    password: String,
    hash: Option<String>,
}

fn hex(bytes: &[u8]) -> String {
    bytes
        .iter()
        .flat_map(|byte| [HEX[usize::from(byte >> 4)], HEX[usize::from(byte & 15)]])
        .map(char::from)
        .collect()
}

fn key(password: &str, salt: &str) -> Result<[u8; KEY_LEN], Failure> {
    let params = Params::new(14, 16, 1, KEY_LEN).map_err(|_| "invalid scrypt parameters")?;
    let mut derived = [0; KEY_LEN];
    // Better Auth uses the printable salt bytes, not the decoded salt.
    scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut derived)
        .map_err(|_| "password derivation failed")?;
    Ok(derived)
}

fn verify(password: &str, hash: &str) -> Result<bool, Failure> {
    let Some((salt, encoded)) = hash.split_once(':') else {
        return Ok(false);
    };
    if salt.len() != SALT_LEN
        || encoded.len() != KEY_LEN * 2
        || !salt
            .bytes()
            .chain(encoded.bytes())
            .all(|byte| HEX.contains(&byte))
    {
        return Ok(false);
    }
    let mut expected = [0; KEY_LEN];
    for (byte, offset) in expected.iter_mut().zip((0..).step_by(2)) {
        *byte = u8::from_str_radix(&encoded[offset..offset + 2], 16)?;
    }
    Ok(CtOutput::<Sha512>::new(expected.into())
        == CtOutput::<Sha512>::new(key(password, salt)?.into()))
}

pub(super) fn run() -> Result<(), Failure> {
    // Limit input before parsing. Never return parser errors that can quote input.
    let mut input = Vec::new();
    io::stdin().lock().take(16385).read_to_end(&mut input)?;
    if input.len() > 16384 {
        return Err("password worker input too large".into());
    }
    let request: Request =
        serde_json::from_slice(&input).map_err(|_| "invalid password worker input")?;
    let result = if let Some(hash) = request.hash {
        serde_json::to_string(&verify(&request.password, &hash)?)?
    } else {
        let mut salt = [0; SALT_LEN / 2];
        getrandom::fill(&mut salt).map_err(|_| "could not generate password salt")?;
        let salt = hex(&salt);
        serde_json::to_string(&format!("{salt}:{}", hex(&key(&request.password, &salt)?)))?
    };
    io::stdout().lock().write_all(result.as_bytes())?;
    Ok(())
}
