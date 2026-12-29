use crate::{Reply, Shared, process};
use anyhow::{Context, Result, bail, ensure};
use semver::Version;
use serde::Serialize;
use std::{
    env, fs,
    io::{self, Cursor, Read},
    path::{Component, Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Emitter, State,
    utils::{config::BundleType, platform::bundle_type},
};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

const RELEASES: &str = "https://github.com/whoarei/streaming-tools/releases";
const PORTABLE: &str = "windows-x86_64-portable";
const INSTALLER: &str = "windows-x86_64";

pub fn portable() -> bool {
    !matches!(bundle_type(), Some(BundleType::Nsis | BundleType::Msi))
}

struct Pending {
    update: Update,
    bytes: Option<Vec<u8>>,
}
#[derive(Default)]
pub struct Updates(Mutex<Option<Pending>>);

#[derive(Serialize)]
pub struct Available {
    version: String,
    notes: String,
}
#[derive(Clone, Serialize)]
struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

fn validate_asset(version: &str, url: &str, is_portable: bool) -> Result<()> {
    let v = Version::parse(version)?;
    ensure!(v.pre.is_empty() && v.build.is_empty(), "不支持预发布更新。");
    let suffix = if is_portable { ".zip" } else { "-setup.exe" };
    let expected = format!("{RELEASES}/download/v{v}/StreamDesk-{v}-win-x64{suffix}");
    ensure!(url == expected, "更新包来源或版本与预期不符。");
    Ok(())
}

#[tauri::command]
pub async fn check_update(app: AppHandle, state: State<'_, Updates>) -> Reply<Option<Available>> {
    let mut pending = state.0.try_lock().map_err(|_| "已有更新操作在执行。")?;
    let zip = portable();
    let updater = app
        .updater_builder()
        .target(if zip { PORTABLE } else { INSTALLER })
        .timeout(Duration::from_secs(20))
        .version_comparator(|current, remote| {
            remote.version > current
                && remote.version.pre.is_empty()
                && remote.version.build.is_empty()
        })
        .build()
        .map_err(|e| format!("无法加载更新配置。{e}"))?;
    let mut update = match updater.check().await {
        Ok(Some(next)) => next,
        Ok(None) => {
            *pending = None;
            return Ok(None);
        }
        Err(e) => return Err(format!("无法检查更新，请确认能访问 GitHub 后重试。{e}")),
    };
    validate_asset(&update.version, update.download_url.as_str(), zip)
        .map_err(|e| e.to_string())?;
    update.timeout = Some(Duration::from_secs(900));
    let result = Available {
        version: update.version.clone(),
        notes: update
            .body
            .as_deref()
            .unwrap_or("")
            .chars()
            .take(4000)
            .collect(),
    };
    *pending = Some(Pending {
        update,
        bytes: None,
    });
    Ok(Some(result))
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: State<'_, Updates>,
    version: String,
) -> Reply<()> {
    let mut pending = state.0.try_lock().map_err(|_| "更新正在进行。")?;
    let item = pending
        .as_mut()
        .filter(|p| p.update.version == version)
        .ok_or("请重新检查更新。")?;
    let mut received = 0;
    let mut last = None::<Instant>;
    // The plugin verifies both the package signature and the trusted version
    // comment before handing the bytes to us. No path or URL comes from JS.
    let data = item
        .update
        .download(
            |chunk, total| {
                received += chunk as u64;
                if last.is_none_or(|time| time.elapsed() >= Duration::from_millis(150))
                    || Some(received) == total
                {
                    let _ = app.emit_to(
                        "main",
                        "update-progress",
                        Progress {
                            downloaded: received,
                            total,
                        },
                    );
                    last = Some(Instant::now());
                }
            },
            || {},
        )
        .await
        .map_err(|e| format!("下载或签名验证失败。{e}"))?;
    item.bytes = Some(data);
    Ok(())
}

#[tauri::command]
pub async fn discard_update(state: State<'_, Updates>) -> Reply<()> {
    *state.0.try_lock().map_err(|_| "更新正在进行。")? = None;
    Ok(())
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, Updates>,
    controller: State<'_, Shared>,
    version: String,
) -> Reply<()> {
    let mut pending = state.0.try_lock().map_err(|_| "更新正在进行。")?;
    pending
        .as_ref()
        .filter(|p| p.update.version == version && p.bytes.is_some())
        .ok_or("请先下载并验证更新。")?;
    let ctrl = controller.inner().clone();
    let item = pending.take().ok_or("请先下载并验证更新。")?;
    let bytes = item
        .bytes
        .context("请重新下载更新。")
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        // Serialize the final hand-off with start/stop. Never interrupt a live publisher.
        let lock = ctrl
            .lock()
            .map_err(|_| anyhow::anyhow!("无法确认推流状态。"))?;
        ensure!(lock.session.is_none(), "请先停止推流，再安装更新。");
        if portable() {
            item.update.verify(&bytes)?;
            let executable = env::current_exe()?;
            let current = executable.parent().context("无法确定软件目录。")?;
            let parent = current
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(current);
            let next = extract_portable(&bytes, parent, &version)?;
            Command::new(&next)
                .current_dir(next.parent().context("无法确定新版本目录")?)
                .spawn()
                .context("无法启动新版本，当前版本已保留。")?;
            app.exit(0);
        } else {
            // NSIS is started by the official updater after a second signature check.
            item.update.install(bytes)?;
        }
        drop(lock);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("安装未完成。{e:#}"))
}

#[tauri::command]
pub fn open_releases() -> Reply<()> {
    process::open(format!("{RELEASES}/latest").as_ref()).map_err(|e| e.to_string())
}

fn extract_portable(bytes: &[u8], parent: &Path, version: &str) -> Result<PathBuf> {
    let folder = format!("StreamDesk-{}-win-x64", Version::parse(version)?);
    let stage = tempfile::Builder::new()
        .prefix(".streamdesk-")
        .tempdir_in(parent)
        .context("更新目录不可写，请从发布页下载免安装版并完整解压。")?;
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))?;
    ensure!(archive.len() <= 512, "更新包文件数量异常。");
    let mut remaining = 1024_u64 * 1024 * 1024;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let name = entry.enclosed_name().context("更新包目录不合法。")?;
        let path = name.strip_prefix(&folder).context("更新包版本目录不符。")?;
        ensure!(
            !entry.is_symlink()
                && path.components().all(
                    |part| matches!(part,Component::Normal(n) if !n.to_string_lossy().contains(':'))
                ),
            "更新包包含不支持的路径。"
        );
        if entry.is_dir() {
            continue;
        }
        ensure!(
            entry.is_file() && entry.size() <= remaining && !path.as_os_str().is_empty(),
            "更新包大小或文件类型异常。"
        );
        let dest = stage.path().join(path);
        fs::create_dir_all(dest.parent().context("无效更新目录。")?)?;
        let mut output = fs::File::create_new(&dest)?;
        let expected = entry.size();
        let written = io::copy(&mut entry.by_ref().take(expected + 1), &mut output)?;
        ensure!(written == expected, "解压后的大小不符。");
        remaining -= written;
    }
    for file in [
        "StreamDesk.exe",
        "resources/bin/mediamtx.exe",
        "resources/bin/ffmpeg.exe",
        "resources/bin/ffprobe.exe",
        "resources/bin/ffplay.exe",
        "resources/sample.mp4",
        "resources/manual.html",
    ] {
        ensure!(stage.path().join(file).is_file(), "更新包缺少 {file}。");
    }
    // The running directory and any pre-existing destination stay untouched.
    for i in 1..100 {
        let dir = if i == 1 {
            parent.join(&folder)
        } else {
            parent.join(format!("{folder}-{i}"))
        };
        if dir.try_exists()? {
            continue;
        }
        fs::rename(stage.path(), &dir).context("无法保存新版，请检查目标目录权限。")?;
        return Ok(dir.join("StreamDesk.exe"));
    }
    bail!("存在过多同名版本目录，请整理后重试。")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accept_our_exact_stable_release_assets() {
        let zip = format!("{RELEASES}/download/v0.1.0/StreamDesk-0.1.0-win-x64.zip");
        assert!(validate_asset("0.1.0", &zip, true).is_ok());
        assert!(validate_asset("0.1.0", &zip, false).is_err());
        assert!(validate_asset("0.2.0", &zip, true).is_err());
        assert!(validate_asset("0.1.0", &zip.replace("https://", "http://"), true).is_err());
        assert!(validate_asset("0.1.0", &zip.replace("whoarei", "other"), true).is_err());
        assert!(validate_asset("0.1.0-beta.1", &zip, true).is_err());
    }

    #[test]
    fn invalid_portable_package_does_not_replace_an_existing_folder() {
        let area = tempfile::tempdir().unwrap();
        let path = area.path().join("StreamDesk-0.1.0-win-x64");
        fs::create_dir(&path).unwrap();
        fs::write(path.join("preserve.txt"), "safe").unwrap();
        assert!(extract_portable(b"not a package", area.path(), "0.1.0").is_err());
        assert_eq!(
            fs::read_to_string(path.join("preserve.txt")).unwrap(),
            "safe"
        );
    }

    #[test]
    #[ignore = "requires a packaged ZIP"]
    fn unpack_real_portable() {
        let path = env::var("STREAMDESK_TEST_ZIP").unwrap();
        let buffer = fs::read(path).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let exe = extract_portable(&buffer, temp.path(), env!("CARGO_PKG_VERSION")).unwrap();
        assert!(exe.is_file());
        assert!(
            fs::metadata(exe.parent().unwrap().join("resources/bin/ffmpeg.exe"))
                .unwrap()
                .len()
                > 1000
        );
    }
}
