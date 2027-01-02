use base64::{Engine, engine::general_purpose};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};

const PREFIX: &str = "enc:v1:";

pub(crate) struct SecretBox(Vec<(String, LessSafeKey)>);

impl SecretBox {
    pub(crate) fn configured(&self) -> bool {
        !self.0.is_empty()
    }

    pub(crate) fn new(config: &str) -> Result<Self, &'static str> {
        let mut keys = Vec::new();
        for entry in config.split(',').filter(|entry| !entry.is_empty()) {
            let (id, value) = entry.split_once(':').ok_or("invalid encryption key")?;
            if id.is_empty()
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                || keys.iter().any(|(known, _)| known == id)
            {
                return Err("invalid encryption key id");
            }
            let raw = general_purpose::STANDARD
                .decode(value)
                .map_err(|_| "invalid encryption key")?;
            let key =
                UnboundKey::new(&AES_256_GCM, &raw).map_err(|_| "invalid encryption key length")?;
            keys.push((id.to_owned(), LessSafeKey::new(key)));
        }
        Ok(Self(keys))
    }

    pub(crate) fn seal(&self, value: &str) -> Result<String, &'static str> {
        let Some((id, key)) = self.0.first() else {
            return Ok(value.to_owned());
        };
        if value.starts_with(PREFIX) {
            return Ok(value.to_owned());
        }
        let mut iv = [0; 12];
        getrandom::fill(&mut iv).map_err(|_| "could not generate an encryption nonce")?;
        let mut stored = value.as_bytes().to_vec();
        key.seal_in_place_append_tag(Nonce::assume_unique_for_key(iv), Aad::empty(), &mut stored)
            .map_err(|_| "could not seal the credential")?;
        let bytes = [iv.as_slice(), stored.as_slice()].concat();
        Ok(format!(
            "{PREFIX}{id}:{}",
            general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        ))
    }

    pub(crate) fn open(&self, value: &str) -> Result<String, &'static str> {
        let Some(payload) = value.strip_prefix(PREFIX) else {
            return Ok(value.to_owned());
        };
        let (id, encoded) = payload.split_once(':').ok_or("invalid sealed credential")?;
        let (_, key) = self
            .0
            .iter()
            .find(|(known, _)| known == id)
            .ok_or("unknown encryption key")?;
        let mut body = general_purpose::URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| "invalid sealed credential")?;
        let (iv, encrypted) = body
            .split_at_mut_checked(12)
            .ok_or("invalid sealed credential")?;
        let iv = iv.try_into().map_err(|_| "invalid sealed credential")?;
        let plaintext = key
            .open_in_place(Nonce::assume_unique_for_key(iv), Aad::empty(), encrypted)
            .map_err(|_| "could not open the credential")?;
        Ok(String::from_utf8_lossy(plaintext).into_owned())
    }

    pub(crate) fn needs_reseal(&self, stored: &str) -> bool {
        self.0.first().is_some_and(|(active, _)| {
            stored
                .strip_prefix(PREFIX)
                .and_then(|value| value.split_once(':'))
                .map(|(id, _)| id)
                != Some(active.as_str())
        })
    }
}
