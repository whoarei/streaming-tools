use crate::process::{Job, Managed, Tools};
use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Read},
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Serialize)]
pub struct Entry {
    pub time: u64,
    pub source: &'static str,
    pub level: &'static str,
    pub message: String,
}

#[derive(Default, Clone)]
pub struct Logs(Arc<Mutex<VecDeque<Entry>>>);

impl Logs {
    pub fn append(&self, source: &'static str, level: &'static str, message: &str) {
        let mut logs = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if logs.len() >= 300 {
            logs.pop_front();
        }
        logs.push_back(Entry {
            time: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            source,
            level,
            message: message.chars().take(800).collect(),
        });
    }
    pub fn info(&self, msg: &str) {
        self.append("StreamDesk", "info", msg);
    }
    pub fn error(&self, msg: &str) {
        self.append("StreamDesk", "error", msg);
    }
    pub fn read(&self) -> Vec<Entry> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .cloned()
            .collect()
    }
}

#[derive(Default, Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub frames: u64,
    pub position: f64,
    pub fps: f64,
    pub speed: f64,
}

#[derive(Default, Debug)]
pub struct Signals {
    pub listeners: usize,
    pub published: bool,
    pub error: String,
    pub progress: Progress,
    pub last_frame: Option<Instant>,
}

pub type Shared = Arc<Mutex<Signals>>;

pub fn read_progress(pipe: impl Read + Send + 'static, state: Shared) {
    thread::spawn(move || {
        for line in BufReader::new(pipe).lines().map_while(Result::ok) {
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            let mut data = state.lock().unwrap_or_else(|e| e.into_inner());
            let number = || {
                value
                    .trim()
                    .trim_end_matches('x')
                    .parse::<f64>()
                    .ok()
                    .filter(|v| v.is_finite())
                    .unwrap_or(0.)
                    .max(0.)
            };
            match key {
                "frame" => {
                    let frame = number() as u64;
                    if frame > data.progress.frames {
                        data.last_frame = Some(Instant::now());
                    }
                    data.progress.frames = frame;
                }
                "fps" => data.progress.fps = number(),
                "out_time_us" => data.progress.position = number() / 1_000_000.,
                "speed" => data.progress.speed = number(),
                _ => {}
            }
        }
    });
}

pub fn read_log(
    pipe: impl Read + Send + 'static,
    logs: Logs,
    state: Shared,
    source: &'static str,
    password: &str,
) {
    let password = password.to_owned();
    thread::spawn(move || {
        for raw in BufReader::new(pipe).lines().map_while(Result::ok) {
            if raw.trim().is_empty() {
                continue;
            }
            let line = if password.is_empty() {
                raw
            } else {
                raw.replace(&password, "***")
            };
            let event = if source == "MediaMTX" {
                serde_json::from_str::<Value>(&line).ok()
            } else {
                None
            };
            let msg = event
                .as_ref()
                .and_then(|v| v["message"].as_str())
                .unwrap_or(&line);
            let level = match event.as_ref().and_then(|v| v["level"].as_str()) {
                Some("WAR") if msg.contains("skipping track") => "info",
                Some("WAR") => "warn",
                Some("INF") => "info",
                Some("DEB") => continue,
                _ if source == "FFmpeg" && !msg.to_lowercase().contains("error") => "warn",
                _ => "error",
            };
            {
                let mut signals = state.lock().unwrap_or_else(|e| e.into_inner());
                if source == "MediaMTX" && event.is_some() {
                    if msg.contains("] started with listener") {
                        signals.listeners += 1;
                    }
                    if msg.contains("] is publishing to path '") {
                        signals.published = true;
                    }
                }
                if level == "error" || (source == "FFmpeg" && signals.error.is_empty()) {
                    signals.error = msg.chars().take(300).collect();
                }
            }
            logs.append(source, level, msg);
        }
    });
}

#[derive(Clone, Default)]
pub struct Frame {
    pub seq: u64,
    pub packet: Vec<u8>,
}

/// A single consumer waits for new content without holding the controller
/// lock. A backgrounded WebView can never build up a backlog of JPEGs.
#[derive(Clone, Default)]
pub struct FrameReader(Arc<FrameSlot>);

#[derive(Default)]
struct FrameSlot {
    state: Mutex<Frame>,
    changed: Condvar,
}

impl FrameReader {
    pub fn next(&self, seq: u64) -> Option<Frame> {
        let FrameSlot { state, changed } = &*self.0;
        let frame = state.lock().unwrap_or_else(|e| e.into_inner());
        let (frame, _) = changed
            .wait_timeout_while(frame, Duration::from_millis(120), |f| {
                f.seq == 0 || f.seq == seq
            })
            .unwrap_or_else(|e| e.into_inner());
        (frame.seq != 0 && frame.seq != seq).then(|| frame.clone())
    }

    fn has_frame(&self) -> bool {
        self.0.state.lock().unwrap_or_else(|e| e.into_inner()).seq != 0
    }

    fn publish(&self, bytes: &[u8]) {
        let FrameSlot { state, changed } = &*self.0;
        let mut frame = state.lock().unwrap_or_else(|e| e.into_inner());
        frame.seq += 1;
        let seq = frame.seq;
        frame.packet.clear();
        frame.packet.extend_from_slice(&seq.to_le_bytes());
        frame.packet.extend_from_slice(bytes);
        changed.notify_one();
    }
}

pub struct Monitor {
    pub child: Managed,
    latest: FrameReader,
    seen: Instant,
    started: Instant,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PreviewMode {
    Intel,
    Nvidia,
    Software,
    Keyframes,
}

impl PreviewMode {
    pub fn order(plan: &crate::media::Plan, selection: crate::settings::Acceleration) -> Vec<Self> {
        use crate::{encoding::Engine, settings::Acceleration};
        if u64::from(plan.width) * u64::from(plan.height) < 2560 * 1440 {
            return vec![Self::Software];
        }
        match (plan.engine, selection) {
            (_, Acceleration::Cpu) | (Engine::Cpu, _) => vec![Self::Keyframes],
            (Engine::Nvenc | Engine::VulkanNvenc | Engine::StagedNvenc, _)
            | (_, Acceleration::Nvidia) => {
                vec![Self::Nvidia, Self::Intel, Self::Keyframes]
            }
            _ => vec![Self::Intel, Self::Nvidia, Self::Keyframes],
        }
    }

    fn filter(self, w: u32, h: u32, hdr: bool, fps: f64) -> String {
        let ratio = (768.0 / f64::from(w)).min(432.0 / f64::from(h)).min(1.);
        let even = |v: u32| ((f64::from(v) * ratio * 0.5).round() as u32).max(1) * 2;
        let (w, h) = (even(w), even(h));
        // Avoid duplicate frames on low-rate input. Run at the original
        // cadence up to 60 Hz. Keyframes have irregular timestamps.
        let cap = if fps > 60. && self != Self::Keyframes {
            "fps=60,"
        } else {
            ""
        };
        let scale = match self {
            Self::Intel => format!(
                "vpp_qsv=w={w}:h={h}:format=nv12:async_depth=1:tonemap={},hwdownload,format=nv12",
                u8::from(hdr)
            ),
            Self::Nvidia => {
                format!("scale_cuda={w}:{h}:format=nv12:passthrough=0,hwdownload,format=nv12")
            }
            Self::Keyframes => format!("scale={w}:{h}:flags=fast_bilinear"),
            Self::Software => format!(
                "scale={w}:{h}:flags=fast_bilinear:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1"
            ),
        };
        format!("{cap}{scale}")
    }
}

impl Monitor {
    // A separate reader samples the *published* stream. Stopping this reader
    // never changes encoder settings or interrupts third-party players.
    pub fn new(
        tools: &Tools,
        job: &Job,
        url: &str,
        logs: &Logs,
        mode: PreviewMode,
        plan: &crate::media::Plan,
        hdr: bool,
    ) -> Result<Self> {
        let mut cmd = tools.tool("ffmpeg")?;
        cmd.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-nostats"]);
        let label = match mode {
            PreviewMode::Intel => {
                cmd.args([
                    "-init_hw_device",
                    "qsv=qs:hw,child_device_type=d3d11va",
                    "-filter_hw_device",
                    "qs",
                    "-hwaccel",
                    "qsv",
                    "-hwaccel_output_format",
                    "qsv",
                    "-async_depth",
                    "1",
                ]);
                "Intel QSV"
            }
            PreviewMode::Nvidia => {
                cmd.args(["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]);
                "NVIDIA NVDEC"
            }
            PreviewMode::Keyframes => {
                cmd.args(["-skip_frame", "nokey"]);
                "CPU 关键帧"
            }
            PreviewMode::Software => "CPU",
        };
        logs.info(&format!("监看回读 · {label}"));
        cmd.args([
            "-rtsp_transport",
            "tcp",
            "-allowed_media_types",
            "video",
            "-timeout",
            "6000000",
            "-analyzeduration",
            "300000",
            "-probesize",
            "3000000",
            "-threads",
            "2",
            "-i",
            url,
            "-map",
            "0:V:0",
            "-an",
            "-filter_threads",
            "2",
            "-vf",
            &mode.filter(plan.width, plan.height, hdr, plan.fps),
            "-fps_mode",
            "passthrough",
            "-threads",
            "2",
            "-c:v",
            "mjpeg",
            "-q:v",
            "5",
            "-f",
            "image2pipe",
            "pipe:1",
        ]);
        let mut child = Managed::spawn(&mut cmd, job)?;
        let pipe = child.0.stdout.take().context("无法读取预览画面")?;
        let err = child.0.stderr.take().context("无法读取预览日志")?;
        read_log(err, logs.clone(), Shared::default(), "预览", "");
        let latest = FrameReader::default();
        let buffer = latest.clone();
        thread::spawn(move || {
            let mut reader = BufReader::new(pipe);
            let mut bytes = Vec::with_capacity(96 * 1024);
            while let Ok(n) = reader.read_until(0xd9, &mut bytes) {
                if n == 0 || bytes.len() > 4 * 1024 * 1024 {
                    break;
                }
                if bytes.ends_with(&[0xff, 0xd9]) {
                    if bytes.starts_with(&[0xff, 0xd8]) {
                        buffer.publish(&bytes);
                    }
                    bytes.clear();
                }
            }
        });
        Ok(Self {
            child,
            latest,
            seen: Instant::now(),
            started: Instant::now(),
        })
    }
    pub fn reader(&mut self) -> FrameReader {
        self.seen = Instant::now();
        self.latest.clone()
    }
    pub fn idle(&self) -> bool {
        self.seen.elapsed() > Duration::from_secs(3)
    }
    pub fn stalled_at_startup(&self) -> bool {
        self.started.elapsed() > Duration::from_secs(8) && !self.latest.has_frame()
    }
}
