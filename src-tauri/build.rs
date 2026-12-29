fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "bootstrap",
        "browse_video",
        "inspect_source",
        "preflight",
        "start",
        "stop",
        "status",
        "preview",
        "open_manual",
        "read_logs",
        "open_player",
        "check_update",
        "download_update",
        "install_update",
        "discard_update",
        "open_releases",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("build StreamDesk desktop shell");
}
