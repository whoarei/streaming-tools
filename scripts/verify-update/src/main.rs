//! Verify staged artifacts using the same Minisign verifier as the desktop app.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use serde_json::Value;
use std::{env, fs, path::PathBuf};

fn text(encoded: &str) -> String {
    String::from_utf8(STANDARD.decode(encoded.trim()).expect("base64")).expect("UTF-8")
}

fn main() {
    let stage = PathBuf::from(env::args_os().nth(1).expect("release directory"));
    let config: Value =
        serde_json::from_slice(&fs::read("src-tauri/tauri.conf.json").unwrap()).unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(stage.join("latest.json")).unwrap()).unwrap();
    let v = config["version"].as_str().unwrap();
    assert_eq!(manifest["version"], v);
    let key = PublicKey::decode(&text(
        config["plugins"]["updater"]["pubkey"].as_str().unwrap(),
    ))
    .unwrap();
    for (platform, suffix) in [
        ("windows-x86_64", "-setup.exe"),
        ("windows-x86_64-portable", ".zip"),
    ] {
        let name = format!("StreamDesk-{v}-win-x64{suffix}");
        let entry = &manifest["platforms"][platform];
        assert_eq!(
            entry["url"],
            format!("https://github.com/whoarei/streaming-tools/releases/download/v{v}/{name}")
        );
        let sig = fs::read_to_string(stage.join(format!("{name}.sig"))).unwrap();
        assert_eq!(entry["signature"], sig.trim());
        let signature = Signature::decode(&text(&sig)).expect("valid signature encoding");
        let bytes = fs::read(stage.join(&name)).unwrap();
        key.verify(&bytes, &signature, true)
            .expect("signature verification failed");
        let version = format!("version:{v}");
        assert!(
            signature
                .trusted_comment()
                .split('\t')
                .any(|part| part == version),
            "invalid signed version"
        );
        println!("Verified signature and version for {name}");
    }
}
