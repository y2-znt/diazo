use std::{env, fs, path::PathBuf};

use sha2::{Digest, Sha256};

fn main() {
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let folder = manifest.join("../../server/db/migrations");
    let journal_path = folder.join("meta/_journal.json");
    println!("cargo:rerun-if-changed={}", journal_path.display());

    let journal: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&journal_path).expect("read the Drizzle journal"))
            .expect("parse the Drizzle journal");
    let entries = journal["entries"]
        .as_array()
        .expect("the Drizzle journal has entries");

    let mut generated = String::from("pub static MIGRATIONS: &[MigrationFile] = &[\n");
    for entry in entries {
        let tag = entry["tag"].as_str().expect("a migration tag");
        let when = entry["when"].as_i64().expect("a migration time");
        let path = folder.join(format!("{tag}.sql"));
        println!("cargo:rerun-if-changed={}", path.display());
        let sql = fs::read_to_string(&path).unwrap_or_else(|error| {
            panic!("read {}: {error}", path.display());
        });
        let hash: String = Sha256::digest(sql.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let path = path.to_string_lossy().into_owned();
        generated.push_str(&format!(
            "    MigrationFile {{ tag: {tag:?}, when: {when}, hash: {hash:?}, sql: include_str!({path:?}) }},\n"
        ));
    }
    generated.push_str("];\n");
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR")).join("migrations.rs");
    fs::write(out, generated).expect("write the generated migrations");
}
