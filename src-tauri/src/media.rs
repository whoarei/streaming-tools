use crate::{
    process::{Tools, capture, local_file},
    settings::{Protocol::*, Quality, Settings},
};
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Command,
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
    pub audio: Option<String>,
    pub thumbnail: Option<String>,
    #[serde(skip)]
    pub profile: String,
    #[serde(skip)]
    pub b_frames: bool,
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

pub fn jpeg(bytes: &[u8]) -> String {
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
        probe.args(["-v","error","-protocol_whitelist","file","-show_entries",
            "stream=codec_type,codec_name,profile,width,height,pix_fmt,has_b_frames,avg_frame_rate,r_frame_rate,sample_aspect_ratio:stream_disposition=attached_pic:stream_side_data=rotation:format=duration",
            "-of","json","-i"]).arg(path);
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
        let fps = ratio(&video["avg_frame_rate"])
            .or_else(|| ratio(&video["r_frame_rate"]))
            .filter(|v| *v <= 1000.)
            .unwrap_or(0.);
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
            pixels: video["pix_fmt"].as_str().unwrap_or("").into(),
            profile: video["profile"].as_str().unwrap_or("").into(),
            b_frames: video["has_b_frames"].as_u64().unwrap_or(1) > 0,
            sar,
            rotated: rotation != 0,
            thumbnail: thumbnail(tools, path, duration).ok(),
            modified: md.modified().ok(),
            bytes: md.len(),
        })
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
            codec: if copy && hevc { "H.265" } else { "H.264" },
            width,
            height,
            fps: fps_cap.map_or(m.fps, f64::from),
            fps_cap,
            bitrate: limits.map(|v| v.1),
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
        if s.looped {
            cmd.args(["-stream_loop", "-1"]);
        }
        cmd.args(["-protocol_whitelist", "file", "-threads", "4", "-i"])
            .arg(&media.path)
            .args(["-map", "0:V:0", "-sn", "-dn"]);
        if self.copy {
            cmd.args(["-c:v", "copy"]);
        } else {
            let mut filter = format!(
                "scale={}:{}:flags=bicubic,setsar=1",
                self.width, self.height
            );
            if let Some(fps) = self.fps_cap {
                filter.push_str(&format!(",fps={fps}"));
            }
            cmd.args([
                "-vf",
                &filter,
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-tune",
                "zerolatency",
                "-threads:v",
                "6",
                "-pix_fmt",
                "yuv420p",
                "-bf",
                "0",
                "-sc_threshold",
                "0",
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
                    "-maxrate",
                    &format!("{}k", k * 12 / 10),
                    "-bufsize",
                    &format!("{}k", k * 2),
                ]);
            } else {
                cmd.args(["-crf", "21"]);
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
