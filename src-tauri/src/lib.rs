#![recursion_limit = "256"]
mod controller;
mod encoding;
mod media;
mod monitor;
mod process;
mod session;
mod settings;
mod updates;

use anyhow::Result;
use controller::{Check, Controller, Status};
use media::{EXTENSIONS, Media};
use monitor::Entry;
use serde::Serialize;
use settings::{Network, Protocol, Settings, networks};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{Manager, State};

type Shared = Arc<Mutex<Controller>>;
type Reply<T> = std::result::Result<T, String>;

// Process launch, file probing and port checks are blocking operations. Neither
// the WebView event loop nor Tauri's IPC thread has to wait on a process pipe.
async fn worker<T: Send + 'static>(
    state: State<'_, Shared>,
    f: impl FnOnce(&mut Controller) -> Result<T> + Send + 'static,
) -> Reply<T> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut ctrl = state
            .lock()
            .map_err(|_| "媒体控制器不可用，请重启软件。".to_owned())?;
        f(&mut ctrl).map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
struct Bootstrap {
    portable: bool,
    defaults: Settings,
    networks: Vec<Network>,
    status: Status,
    media: Option<Media>,
    version: &'static str,
}

#[tauri::command]
async fn bootstrap(state: State<'_, Shared>) -> Reply<Bootstrap> {
    worker(state, |c| {
        Ok(Bootstrap {
            portable: updates::portable(),
            defaults: Settings::default(),
            networks: networks(),
            status: c.status(),
            media: c.media.clone(),
            version: env!("CARGO_PKG_VERSION"),
        })
    })
    .await
}

#[tauri::command]
async fn browse_video(window: tauri::Window) -> Reply<Option<PathBuf>> {
    let chosen = rfd::AsyncFileDialog::new()
        .set_title("选择推流视频")
        .set_parent(&window)
        .add_filter("视频文件", EXTENSIONS)
        .pick_file()
        .await;
    Ok(chosen.map(|f| f.path().to_owned()))
}

#[tauri::command]
async fn inspect_source(state: State<'_, Shared>, path: Option<PathBuf>) -> Reply<Media> {
    worker(state, move |c| c.select(path.as_deref())).await
}

#[tauri::command]
async fn preflight(state: State<'_, Shared>, config: Settings) -> Reply<Check> {
    worker(state, move |c| c.check(&config)).await
}

#[tauri::command]
async fn start(state: State<'_, Shared>, config: Settings) -> Reply<Status> {
    worker(state, move |c| {
        c.start(config)?;
        Ok(c.status())
    })
    .await
}

#[tauri::command]
async fn stop(state: State<'_, Shared>) -> Reply<Status> {
    worker(state, |c| {
        c.stop();
        Ok(c.status())
    })
    .await
}

#[tauri::command]
async fn status(state: State<'_, Shared>) -> Reply<Status> {
    worker(state, |c| Ok(c.status())).await
}

#[tauri::command]
async fn preview(state: State<'_, Shared>, id: String, seq: u64) -> Reply<tauri::ipc::Response> {
    // Empty when no new frame. Otherwise a u64 LE sequence followed by JPEG.
    let ctrl = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let reader = ctrl
            .lock()
            .map_err(|_| "媒体控制器不可用")?
            .preview(&id)
            .map_err(|e| e.to_string())?;
        let packet = reader
            .and_then(|r| r.next(seq))
            .map(|f| f.packet)
            .unwrap_or_default();
        Ok(tauri::ipc::Response::new(packet))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn open_manual(state: State<'_, Shared>) -> Reply<()> {
    worker(state, |c| c.tools.manual()).await
}

#[tauri::command]
async fn read_logs(state: State<'_, Shared>) -> Reply<Vec<Entry>> {
    worker(state, |c| Ok(c.logs.read())).await
}

#[tauri::command]
async fn open_player(state: State<'_, Shared>, protocol: Protocol) -> Reply<()> {
    worker(state, move |c| c.player(protocol)).await
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Updates::default())
        .setup(|app| {
            let root = app.path().resource_dir()?.join("resources");
            let shared = Arc::new(Mutex::new(Controller::new(root)));
            let monitor = Arc::downgrade(&shared);
            app.manage(shared);
            thread::spawn(move || {
                while let Some(state) = monitor.upgrade() {
                    if let Ok(mut c) = state.try_lock() {
                        c.tick();
                    }
                    drop(state);
                    thread::sleep(Duration::from_millis(200));
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed)
                && let Some(shared) = window.try_state::<Shared>()
                && let Ok(mut controller) = shared.try_lock()
            {
                controller.stop();
            }
        })
        .invoke_handler(tauri::generate_handler![
            bootstrap,
            browse_video,
            inspect_source,
            preflight,
            start,
            stop,
            status,
            preview,
            open_manual,
            read_logs,
            open_player,
            updates::check_update,
            updates::download_update,
            updates::install_update,
            updates::discard_update,
            updates::open_releases
        ])
        .run(tauri::generate_context!())
        .expect("start StreamDesk");
}

#[cfg(test)]
mod tests;
