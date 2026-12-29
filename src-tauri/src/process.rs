use anyhow::{Context, Result, bail, ensure};
use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(windows)]
mod native {
    use super::*;
    use std::os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
        process::CommandExt,
    };
    use windows_sys::Win32::{
        System::{JobObjects::*, Threading::CREATE_NO_WINDOW},
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    };

    // Windows closes the last job handle even if the host is terminated
    // abruptly. No name-based lookup or system-wide process termination.
    pub struct Job(OwnedHandle);

    impl Job {
        pub fn new() -> Result<Self> {
            // SAFETY: null optional parameters create a new unnamed job owned
            // by this process. Ownership transfers to exactly one OwnedHandle.
            let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if raw.is_null() {
                return Err(std::io::Error::last_os_error().into());
            }
            let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: info is a correctly aligned structure of the declared size.
            let ok = unsafe {
                SetInformationJobObject(
                    raw,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of_val(&info) as u32,
                )
            };
            if ok == 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            Ok(Self(handle))
        }

        pub fn attach(&self, child: &Child) -> Result<()> {
            // SAFETY: both handles stay alive for the duration of the call.
            if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) }
                == 0
            {
                return Err(std::io::Error::last_os_error().into());
            }
            Ok(())
        }
    }

    pub fn hide(cmd: &mut Command) {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    // Only called with a path to the packaged manual or a freshly generated
    // localhost/private-IP http URL. User-provided shell commands are never run.
    pub fn open(target: &std::ffi::OsStr) -> Result<()> {
        let file: Vec<u16> = target.encode_wide().chain([0]).collect();
        // SAFETY: file is NUL-terminated; other string parameters are optional.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                std::ptr::null(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        ensure!(
            result as isize > 32,
            "无法打开默认浏览器，请检查 Windows 的默认应用设置。"
        );
        Ok(())
    }
}

#[cfg(not(windows))]
mod native {
    use super::*;
    pub struct Job;
    impl Job {
        pub fn new() -> Result<Self> {
            Ok(Self)
        }
        pub fn attach(&self, _: &Child) -> Result<()> {
            Ok(())
        }
    }
    pub fn hide(_: &mut Command) {}
    pub fn open(_: &std::ffi::OsStr) -> Result<()> {
        bail!("当前发行版只支持 Windows。")
    }
}

pub use native::{Job, open};

#[derive(Clone)]
pub struct Tools {
    pub root: PathBuf,
}

impl Tools {
    pub fn tool(&self, name: &str) -> Result<Command> {
        let bin = self.root.join("bin");
        let file = bin.join(format!("{name}.exe"));
        ensure!(
            file.is_file(),
            "缺少 {name}.exe，请完整解压或重新安装软件。"
        );
        let mut cmd = Command::new(file);
        cmd.current_dir(bin)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        native::hide(&mut cmd);
        // Prevent inherited MediaMTX settings from opening other listeners
        // or enabling hooks, and prevent FFmpeg from creating report files.
        for (key, _) in env::vars_os() {
            let name = key.to_string_lossy().to_ascii_uppercase();
            if name.starts_with("MTX_")
                || name.starts_with("RTSP_")
                || matches!(
                    name.as_str(),
                    "FFREPORT" | "FFMPEG_DATADIR" | "AV_LOG_FORCE_COLOR"
                )
            {
                cmd.env_remove(key);
            }
        }
        Ok(cmd)
    }

    pub fn sample(&self) -> PathBuf {
        self.root.join("sample.mp4")
    }

    pub fn manual(&self) -> Result<()> {
        let path = self.root.join("manual.html");
        ensure!(path.is_file(), "未找到使用手册，请检查 resources 文件夹。");
        open(path.as_os_str())
    }
}

pub struct Managed(pub Child);

impl Managed {
    pub fn spawn(cmd: &mut Command, job: &Job) -> Result<Self> {
        let name = Path::new(cmd.get_program()).file_name().unwrap_or_default();
        let desc = format!("无法启动 {}，请确认安装包完整。", name.to_string_lossy());
        let mut child = Self(cmd.spawn().context(desc)?);
        if let Err(err) = job.attach(&child.0)
            && child.poll()?.is_none()
        {
            return Err(err.context("无法托管媒体子进程。"));
        }
        Ok(child)
    }
    pub fn poll(&mut self) -> Result<Option<ExitStatus>> {
        Ok(self.0.try_wait()?)
    }
}

impl Drop for Managed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn read_capped(stream: impl Read) -> std::io::Result<Vec<u8>> {
    let mut data = Vec::new();
    stream.take(4 * 1024 * 1024).read_to_end(&mut data)?;
    Ok(data)
}

/// Drain both pipes concurrently. A damaged or unreadable file cannot leave
/// the file picker or startup blocked indefinitely.
pub fn capture(mut cmd: Command, timeout: Duration) -> Result<Vec<u8>> {
    let job = Job::new()?;
    let mut child = Managed::spawn(&mut cmd, &job)?;
    let out = child.0.stdout.take().context("未创建输出管道")?;
    let err = child.0.stderr.take().context("未创建错误管道")?;
    let stdout = thread::spawn(move || read_capped(out));
    let stderr = thread::spawn(move || read_capped(err));
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.poll()? {
            break status;
        }
        if start.elapsed() > timeout {
            bail!("读取视频超时，请检查文件是否损坏或被占用。");
        }
        thread::sleep(Duration::from_millis(15));
    };
    let output = stdout.join().ok().context("读取媒体信息失败")??;
    let error = stderr.join().ok().context("读取诊断信息失败")??;
    if !status.success() {
        let detail: String = String::from_utf8_lossy(&error).chars().take(360).collect();
        bail!(
            "无法读取视频或解码器不可用。{} (退出码 {status})",
            detail.trim()
        );
    }
    Ok(output)
}

pub fn local_file(path: &Path) -> Result<fs::Metadata> {
    ensure!(path.is_absolute(), "请选择本机视频文件。");
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        ensure!(
            matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))),
            "仅支持本地磁盘上的视频，请先将共享文件复制到本机。"
        );
    }
    let md = path.metadata().context("视频文件不存在或无法读取。")?;
    ensure!(md.is_file() && md.len() != 0, "请选择非空的视频文件。");
    Ok(md)
}
