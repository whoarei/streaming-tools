use crate::{
    encoding::Engine,
    media::{Media, Plan},
    monitor::{FrameReader, Logs, Monitor, PreviewMode, Progress, Shared, read_log, read_progress},
    process::{Job, Managed, Tools, open},
    settings::{Protocol, Settings},
};
use anyhow::{Context, Result, bail, ensure};
use std::{
    fs::File,
    io::{self, Read, Seek, Write},
    process::Stdio,
    thread,
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

// The OS pipe provides backpressure. No video is cached on disk or kept
// in full in memory. Stopping the publisher closes its end of the pipe.
fn repeat_transport_stream(mut file: File, mut writer: impl Write) -> io::Result<()> {
    let mut buf = vec![0; 256 * 1024];
    loop {
        let mut written = false;
        loop {
            let count = file.read(&mut buf)?;
            if count == 0 {
                break;
            }
            writer.write_all(&buf[..count])?;
            written = true;
        }
        if !written {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
        }
        file.rewind()?;
    }
}

pub struct Session {
    pub config: Settings,
    pub plan: Plan,
    pub id: String,
    pub started: Instant,
    signals: Shared,
    preview_url: String,
    monitor: Option<Monitor>,
    preview_modes: Vec<PreviewMode>,
    preview_hdr: bool,
    player: Option<Managed>,
    publisher: Managed,
    server: Managed,
    #[cfg(windows)]
    _delete_on_close: Option<std::fs::File>,
    _file: NamedTempFile,
    job: Job,
}

impl Session {
    pub fn launch(tools: &Tools, media: &Media, config: Settings, logs: &Logs) -> Result<Self> {
        let plan = Plan::new(media, &config);
        let engines = Engine::candidates(media, &plan, config.acceleration);
        for engine in engines {
            let mut attempt = plan.clone();
            attempt.engine = engine;
            let mut encoder_started = false;
            match Self::launch_with(
                tools,
                media,
                config.clone(),
                logs,
                attempt,
                &mut encoder_started,
            ) {
                Ok(session) => return Ok(session),
                Err(e) if encoder_started && !matches!(engine, Engine::Cpu | Engine::Copy) => {
                    logs.append(
                        "StreamDesk",
                        "warn",
                        &format!("{} 启动失败，正在切换下一种编码方式。{e:#}", engine.name()),
                    );
                }
                Err(e) => return Err(e),
            }
        }
        bail!("没有可用的编码方式。")
    }

    fn launch_with(
        tools: &Tools,
        media: &Media,
        config: Settings,
        logs: &Logs,
        plan: Plan,
        encoder_started: &mut bool,
    ) -> Result<Self> {
        let job = Job::new().context("无法创建媒体进程组。")?;
        let ingest = config.ingest()?;
        let password = Uuid::new_v4().simple().to_string();
        let mut file = tempfile::Builder::new()
            .prefix("streamdesk-")
            .suffix(".yml")
            .tempfile()?;
        // JSON is a YAML subset. Serializing a fixed schema also quotes path
        // names like 'yes' or '123', and never builds YAML by concatenation.
        serde_json::to_writer(&mut file, &config.server_config(ingest, &password))?;
        file.flush()?;
        let mut mtx = tools.tool("mediamtx")?;
        mtx.arg(file.path());
        mtx.env_remove("STREAMDESK_FRAME_CLOCK");
        if let Some(clock) = plan.frame_clock(media, &config) {
            mtx.env("STREAMDESK_FRAME_CLOCK", clock);
        }
        let mut server = Managed::spawn(&mut mtx, &job)?;
        let signals = Shared::default();
        read_log(
            server.0.stdout.take().context("无法读取服务输出")?,
            logs.clone(),
            signals.clone(),
            "MediaMTX",
            &password,
        );
        read_log(
            server.0.stderr.take().context("无法读取服务错误")?,
            logs.clone(),
            signals.clone(),
            "MediaMTX",
            &password,
        );
        let n = config.enabled.len() + usize::from(!config.has(Protocol::Rtsp));
        let boot = Instant::now();
        loop {
            let exited = server.poll()?.is_some();
            {
                let status = signals.lock().unwrap_or_else(|e| e.into_inner());
                ensure!(
                    !exited,
                    "媒体服务启动失败，请检查端口和网卡。{}",
                    status.error
                );
                if status.listeners >= n {
                    break;
                }
                ensure!(
                    boot.elapsed() < Duration::from_secs(6),
                    "等待协议端口超时。{}",
                    status.error
                );
            }
            thread::sleep(Duration::from_millis(25));
        }
        // Go opens the file without FILE_SHARE_DELETE at startup. Once it
        // has loaded the full config, let the OS remove the temporary file
        // even when a process kill bypasses Rust's normal destructors.
        #[cfg(windows)]
        let delete_on_close = {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE;
            std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
                .open(file.path())
                .ok()
        };
        let suffix = format!("{}:{}/{}", ingest.0, ingest.1, config.stream);
        let url = format!("rtsp://publisher:{password}@{suffix}");
        let mut cmd = plan.publisher(tools, media, &config, &url)?;
        let mut publisher = Managed::spawn(&mut cmd, &job)?;
        if media.repeat_ts(&config) {
            let source = File::open(&media.path).context("无法打开循环视频")?;
            let writer = publisher.0.stdin.take().context("视频管道未启动")?;
            let stream_logs = logs.clone();
            thread::Builder::new()
                .name("ts-reader".into())
                .spawn(move || {
                    if let Err(err) = repeat_transport_stream(source, writer)
                        && !matches!(
                            err.kind(),
                            io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionReset
                        )
                    {
                        stream_logs.error(&format!("循环读取视频中断。{err}"));
                    }
                })?;
        }
        *encoder_started = true;
        read_progress(
            publisher.0.stdout.take().context("无法读取编码进度")?,
            signals.clone(),
        );
        read_log(
            publisher.0.stderr.take().context("无法读取编码错误")?,
            logs.clone(),
            signals.clone(),
            "FFmpeg",
            &password,
        );
        let started = Instant::now();
        loop {
            let exited = server.poll()?.is_some() || publisher.poll()?.is_some();
            {
                let state = signals.lock().unwrap_or_else(|e| e.into_inner());
                ensure!(
                    !exited,
                    "推流启动失败，请检查文件并查看运行日志。{}",
                    state.error
                );
                if state.published && state.progress.frames > 0 {
                    break;
                }
                ensure!(
                    started.elapsed() < Duration::from_secs(12),
                    "等待视频首帧超时，请降低画质后重试。{}",
                    state.error
                );
            }
            thread::sleep(Duration::from_millis(30));
        }
        logs.info(&format!(
            "推流已开始 · {} × {} · {} · {} 个协议 · {}",
            plan.width,
            plan.height,
            plan.codec,
            config.enabled.len(),
            plan.engine.name()
        ));
        Ok(Self {
            preview_modes: PreviewMode::order(&plan, config.acceleration),
            preview_hdr: media.hdr && plan.copy,
            config,
            plan,
            started,
            id: Uuid::new_v4().to_string(),
            signals,
            preview_url: format!("rtsp://{suffix}"),
            monitor: None,
            player: None,
            publisher,
            server,
            #[cfg(windows)]
            _delete_on_close: delete_on_close,
            _file: file,
            job,
        })
    }

    pub fn progress(&self) -> Progress {
        self.signals
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .progress
            .clone()
    }

    /// Returns true on natural EOF, an error on unexpected termination.
    pub fn tick(&mut self, logs: &Logs) -> Result<bool> {
        ensure!(
            self.server.poll()?.is_none(),
            "媒体服务意外退出，请查看运行日志后重试。"
        );
        if let Some(code) = self.publisher.poll()? {
            if !self.config.looped && code.success() {
                return Ok(true);
            }
            let detail = self
                .signals
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .error
                .clone();
            bail!("推流进程已退出，请检查视频或切换画质。{detail}");
        }
        if let Some(m) = &mut self.monitor {
            if m.idle() {
                self.monitor = None;
            } else if m.child.poll()?.is_some()
                || (self.preview_modes.len() > 1 && m.stalled_at_startup())
            {
                self.monitor = None;
                self.preview_modes.remove(0);
                logs.append(
                    "StreamDesk",
                    "warn",
                    "监看回读未能正常运行，已释放预览进程。主流不受影响。",
                );
            }
        }
        if let Some(player) = &mut self.player
            && let Some(code) = player.poll()?
        {
            if !code.success() {
                logs.error("独立播放器未能正常播放，请复制地址到其他播放器测试。");
            }
            self.player = None;
        }
        let state = self.signals.lock().unwrap_or_else(|e| e.into_inner());
        if state
            .last_frame
            .is_some_and(|instant| instant.elapsed() > Duration::from_secs(30))
        {
            bail!("超过 30 秒没有新的输出帧，请检查文件或降低画质。");
        }
        Ok(false)
    }

    pub fn preview(&mut self, tools: &Tools, logs: &Logs) -> Result<FrameReader> {
        if self.monitor.is_none() {
            let mode = self
                .preview_modes
                .first()
                .copied()
                .context("当前设备无法预览，请使用协议播放按钮。")?;
            self.monitor = Some(Monitor::new(
                tools,
                &self.job,
                &self.preview_url,
                logs,
                mode,
                &self.plan,
                self.preview_hdr,
            )?);
        }
        Ok(self.monitor.as_mut().expect("monitor initialized").reader())
    }

    pub fn player(&mut self, tools: &Tools, protocol: Protocol) -> Result<()> {
        ensure!(self.config.has(protocol), "该协议未开启。");
        let endpoint = self.config.endpoint(protocol);
        if let Some(page) = endpoint.page {
            return open(page.as_ref());
        }
        let mut cmd = tools.tool("ffplay")?;
        let title = format!("StreamDesk · {} · {}", protocol.label(), self.config.stream);
        cmd.stdout(Stdio::null()).stderr(Stdio::null()).args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-autoexit",
            "-window_title",
            &title,
            "-x",
            "960",
            "-y",
            "540",
        ]);
        if protocol == Protocol::Rtsp {
            cmd.args(["-rtsp_transport", "tcp"]);
        }
        cmd.arg(&endpoint.url);
        self.player = Some(Managed::spawn(&mut cmd, &self.job)?);
        Ok(())
    }
}
