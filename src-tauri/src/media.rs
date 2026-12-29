use crate::{
    encoding::Engine,
    process::{Tools, capture, local_file},
    settings::{Protocol::*, Quality, Settings},
};
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, SystemTime},
};

pub const EXTENSIONS: &[&str] = &[
    "mp4", "m4v", "mov", "mkv", "avi", "flv", "webm", "ts", "mts", "m2ts", "mpg", "mpeg", "wmv",
    "vob", "3gp", "mxf", "ogv", "f4v", "rmvb", "asf", "h264", "h265", "hevc",
];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    pub path: PathBuf,
    pub name: String,
    pub sample: bool,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub duration: f64,
    pub video: String,
    pub hdr: bool,
    pub audio: Option<String>,
    pub thumbnail: Option<String>,
    #[serde(skip)]
    pub profile: String,
    #[serde(skip)]
    pub b_frames: bool,
    #[serde(skip)]
    pub matched_rates: bool,
    #[serde(skip)]
    pub transport_stream: bool,
    #[serde(skip)]
    pub pixels: String,
    #[serde(skip)]
    pub sar: f64,
    #[serde(skip)]
    pub rotated: bool,
    #[serde(skip)]
    pub modified: Option<SystemTime>,
    #[serde(skip)]
    pub bytes: u64,
}

fn ratio(value: &Value) -> Option<f64> {
    let (a, b) = value.as_str()?.split_once(['/', ':'])?;
    let r = a.parse::<f64>().ok()? / b.parse::<f64>().ok()?;
    (r.is_finite() && r > 0.).then_some(r)
}

fn jpeg(bytes: &[u8]) -> String {
    format!("data:image/jpeg;base64,{}", STANDARD.encode(bytes))
}

impl Media {
    pub fn load(tools: &Tools, path: &Path) -> Result<Self> {
        let md = local_file(path)?;
        ensure!(
            path.extension()
                .and_then(|v| v.to_str())
                .is_some_and(|s| EXTENSIONS.iter().any(|ext| ext.eq_ignore_ascii_case(s))),
            "请选择 MP4、MOV、MKV、AVI、TS 等视频文件。"
        );
        let mut probe = tools.tool("ffprobe")?;
        probe.args(["-v", "error", "-protocol_whitelist", "file"]);
        Self::input_options(&mut probe, path);
        probe
            .args([
                "-show_entries",
                concat!(
                    "stream=codec_type,codec_name,profile,width,height,pix_fmt,has_b_frames,",
                    "avg_frame_rate,r_frame_rate,sample_aspect_ratio,color_transfer:",
                    "stream_disposition=attached_pic:stream_side_data=rotation:format=duration,format_name"
                ),
                "-of",
                "json",
                "-i",
            ])
            .arg(path);
        let info: Value = serde_json::from_slice(&capture(probe, Duration::from_secs(10))?)
            .context("无法识别视频信息。")?;
        let streams = info["streams"]
            .as_array()
            .context("文件中没有可用的媒体轨道。")?;
        let video = streams
            .iter()
            .find(|v| v["codec_type"] == "video" && v["disposition"]["attached_pic"] != 1)
            .context("没有找到可播放的视频轨道，请换一个视频文件。")?;
        let audio = streams
            .iter()
            .find(|v| v["codec_type"] == "audio")
            .and_then(|v| v["codec_name"].as_str())
            .map(str::to_uppercase);
        let mut width = video["width"].as_u64().unwrap_or(0) as u32;
        let mut height = video["height"].as_u64().unwrap_or(0) as u32;
        ensure!(width > 0 && height > 0, "无法解析视频分辨率。");
        let mut sar = ratio(&video["sample_aspect_ratio"]).unwrap_or(1.);
        let rotation = video["side_data_list"]
            .as_array()
            .and_then(|data| data.iter().find_map(|d| d["rotation"].as_i64()))
            .unwrap_or(0)
            .rem_euclid(360);
        if matches!(rotation, 90 | 270) {
            std::mem::swap(&mut width, &mut height);
            sar = 1. / sar;
        }
        let avg = ratio(&video["avg_frame_rate"]);
        let nominal = ratio(&video["r_frame_rate"]);
        let matched_rates = avg.zip(nominal).is_some_and(|(a, b)| (a - b).abs() < 0.001);
        let fps = avg.or(nominal).filter(|v| *v <= 1000.).unwrap_or(0.);
        let duration = info["format"]["duration"]
            .as_str()
            .and_then(|x| x.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v > 0.)
            .unwrap_or(0.);
        let sample = path == tools.sample();
        let name = if sample {
            "暮色湖畔 · 示例视频.mp4".into()
        } else {
            path.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned()
        };
        Ok(Self {
            path: path.to_owned(),
            name,
            sample,
            width,
            height,
            fps,
            duration,
            audio,
            video: video["codec_name"].as_str().unwrap_or("unknown").into(),
            hdr: matches!(
                video["color_transfer"].as_str(),
                Some("smpte2084" | "arib-std-b67")
            ),
            pixels: video["pix_fmt"].as_str().unwrap_or("").into(),
            profile: video["profile"].as_str().unwrap_or("").into(),
            b_frames: video["has_b_frames"].as_u64().unwrap_or(1) > 0,
            matched_rates,
            transport_stream: info["format"]["format_name"] == "mpegts",
            sar,
            rotated: rotation != 0,
            thumbnail: thumbnail(tools, path, duration).ok(),
            modified: md.modified().ok(),
            bytes: md.len(),
        })
    }

    // FFmpeg loops by seeking to the first *presentation* time. With
    // reordered TS video this can skip the first keyframe (earlier DTS).
    // Rewind bytes instead, only for actual transport streams. Use the
    // normal seek path for short clips without a reliable time discontinuity.
    pub fn repeat_ts(&self, s: &Settings) -> bool {
        s.looped && self.transport_stream && self.b_frames && self.duration >= 4.
    }

    // At high TS bitrates the first AAC packets can be past FFmpeg's 5 MB
    // default probe window. Keep probe and publishing stream maps consistent.
    fn input_options(cmd: &mut Command, path: &Path) {
        if path.extension().and_then(|e| e.to_str()).is_some_and(|e| {
            ["ts", "mts", "m2ts"]
                .iter()
                .any(|v| v.eq_ignore_ascii_case(e))
        }) {
            cmd.args(["-probesize", "32M", "-analyzeduration", "3M"]);
        }
    }

    pub fn check(&self) -> Result<()> {
        let md = local_file(&self.path)?;
        ensure!(
            self.modified == md.modified().ok() && self.bytes == md.len(),
            "源视频已发生变化，请重新选择文件后再推流。"
        );
        Ok(())
    }
}

fn thumbnail(tools: &Tools, path: &Path, duration: f64) -> Result<String> {
    let mut cmd = tools.tool("ffmpeg")?;
    cmd.args([
        "-v",
        "error",
        "-nostdin",
        "-protocol_whitelist",
        "file",
        "-threads",
        "3",
    ]);
    if duration > 2. {
        cmd.args(["-ss", "0.8"]);
    }
    cmd.arg("-i").arg(path).args([
        "-map",
        "0:V:0",
        "-an",
        "-frames:v",
        "1",
        "-filter_threads",
        "2",
        "-vf",
        "scale=960:540:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1",
        "-c:v",
        "mjpeg",
        "-q:v",
        "3",
        "-threads",
        "2",
        "-f",
        "image2pipe",
        "pipe:1",
    ]);
    let bytes = capture(cmd, Duration::from_secs(6))?;
    ensure!(bytes.starts_with(&[0xff, 0xd8]), "没有取得缩略图。");
    Ok(jpeg(&bytes))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub copy: bool,
    pub engine: Engine,
    pub codec: &'static str,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub fps_cap: Option<u16>,
    pub bitrate: Option<u32>,
    pub aac: bool,
    pub opus: bool,
    pub reason: &'static str,
}

impl Plan {
    /// Preserve single-pass EOF. Decode in the original order when the source
    /// has B frames, only using a fixed step when both rate estimates agree.
    pub fn frame_clock(&self, media: &Media, settings: &Settings) -> Option<String> {
        if !settings.looped || !(12.0..=1000.0).contains(&self.fps) {
            return None;
        }
        if self.copy && media.b_frames {
            return media
                .matched_rates
                .then(|| format!("{}ns", (1e9 / self.fps).round() as u64));
        }
        Some("pts".to_owned())
    }

    pub fn new(m: &Media, s: &Settings) -> Self {
        let rtc = s.has(Webrtc);
        let hevc = m.video == "hevc" && !rtc && !s.has(Rtmp) && !s.has(Hls);
        let compatible = m.video == "h264"
            && matches!(m.pixels.as_str(), "yuv420p" | "yuvj420p")
            && (!rtc || (!m.b_frames && m.profile.to_lowercase().contains("baseline")));
        let copy = s.quality == Quality::Source && !m.rotated && (hevc || compatible);
        let limits = match s.quality {
            Quality::Source => None,
            Quality::P1080 => Some((1080, 5000, 30)),
            Quality::P720 => Some((720, 2500, 30)),
            Quality::P480 => Some((480, 1000, 25)),
            Quality::Custom => Some((s.custom.height, s.custom.bitrate, s.custom.fps)),
        };
        let (width, height) = if copy {
            (m.width, m.height)
        } else {
            let w = f64::from(m.width) * m.sar;
            let h = f64::from(m.height);
            let scale = (f64::from(limits.map_or(u16::MAX, |v| v.0)) / w.min(h)).min(1.);
            let even = |n: f64| ((n * scale / 2.).round() as u32).clamp(1, 8192) * 2;
            (even(w), even(h))
        };
        let fps_cap = limits
            .map(|l| l.2)
            .filter(|f| m.fps == 0. || m.fps > f64::from(*f));
        // Unbounded constant-quality UHD can exceed the muxer's segment
        // limit on detailed scenes. Preserve dimensions and frame rate,
        // while using a predictable VBR budget for transcoded UHD video.
        let bitrate = limits.map(|v| v.1).or_else(|| {
            let pixels = u64::from(width) * u64::from(height);
            if copy || pixels < 2560 * 1440 {
                return None;
            }
            let rate = if m.fps > 0.0 { m.fps } else { 30.0 };
            Some(((pixels as f64 * rate / 12_500_000.).round() as u32).clamp(10, 60) * 1000)
        });
        let audio = s.audio && m.audio.is_some();
        let reason = if copy {
            "视频直接转发"
        } else if limits.is_some() {
            "按设定码率转码"
        } else if m.rotated {
            "校正旋转方向"
        } else if rtc {
            "兼容 WebRTC"
        } else {
            "兼容所选协议"
        };
        Self {
            copy,
            engine: if copy { Engine::Copy } else { Engine::Auto },
            codec: if copy && hevc { "H.265" } else { "H.264" },
            width,
            height,
            fps: fps_cap.map_or(m.fps, f64::from),
            fps_cap,
            bitrate,
            aac: audio && s.enabled.iter().any(|p| *p != Webrtc),
            opus: audio && rtc,
            reason,
        }
    }

    pub fn publisher(
        &self,
        tools: &Tools,
        media: &Media,
        s: &Settings,
        url: &str,
    ) -> Result<Command> {
        let mut cmd = tools.tool("ffmpeg")?;
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "warning",
            "-nostats",
            "-nostdin",
            "-stats_period",
            "0.5",
            "-progress",
            "pipe:1",
            "-filter_threads",
            "3",
            "-re",
        ]);
        if self.frame_clock(media, s).is_some() {
            // Decode ahead of the service clock, including after a loop seek.
            // The service only releases a frame when its timestamp is due.
            cmd.args([
                "-readrate_initial_burst",
                "0.65",
                "-readrate_catchup",
                "1.12",
            ]);
        } else {
            cmd.args(["-readrate_catchup", "1"]);
        }
        let pipe = media.repeat_ts(s);
        if pipe {
            let reset = (media.duration / 2.).min(10.);
            cmd.stdin(Stdio::piped()).args([
                "-protocol_whitelist",
                "pipe",
                "-f",
                "mpegts",
                "-dts_delta_threshold",
                &reset.to_string(),
            ]);
        } else {
            if s.looped {
                cmd.args(["-stream_loop", "-1"]);
            }
            cmd.args(["-protocol_whitelist", "file"]);
        }
        Media::input_options(&mut cmd, &media.path);
        self.engine.input(&mut cmd, media);
        cmd.arg("-i");
        if pipe {
            cmd.arg("pipe:0");
        } else {
            cmd.arg(&media.path);
        }
        cmd.args(["-map", "0:V:0", "-sn", "-dn"]);
        if self.copy {
            cmd.args(["-c:v", "copy"]);
        } else {
            self.engine.output(&mut cmd, self, media);
            let gop = if self.fps > 0. {
                self.fps.ceil().clamp(1., 240.) as u32
            } else {
                30
            };
            cmd.args([
                "-bf",
                "0",
                "-g",
                &gop.to_string(),
                "-force_key_frames",
                "expr:gte(t,n_forced*1)",
            ]);
            if s.has(Webrtc) {
                cmd.args(["-profile:v", "baseline"]);
            }
            if let Some(k) = self.bitrate {
                cmd.args([
                    "-b:v",
                    &format!("{k}k"),
                    "-maxrate:v",
                    &format!("{}k", k * 12 / 10),
                    "-bufsize:v",
                    &format!("{}k", k * 2),
                ]);
            }
        }
        if self.aac {
            cmd.args(["-map", "0:a:0", "-c:a:0", "aac", "-b:a:0", "128k"]);
        }
        if self.opus {
            let i = usize::from(self.aac);
            cmd.args([
                "-map",
                "0:a:0",
                &format!("-c:a:{i}"),
                "libopus",
                &format!("-b:a:{i}"),
                "96k",
            ]);
        }
        if self.aac || self.opus {
            cmd.args(["-ac", "2", "-ar", "48000"]);
        } else {
            cmd.arg("-an");
        }
        cmd.args([
            "-f",
            "rtsp",
            "-rtsp_transport",
            "tcp",
            "-pkt_size",
            "1400",
            url,
        ]);
        Ok(cmd)
    }
}
