//! Video processing strategies. Test the actual input and driver at launch:
//! an encoder being compiled into FFmpeg doesn't mean this PC supports it.
use crate::{
    media::{Media, Plan},
    settings::Acceleration,
};
use serde::Serialize;
use std::{process::Command, thread};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Engine {
    Auto,
    Copy,
    Qsv,
    Nvenc,
    VulkanNvenc,
    StagedNvenc,
    Cpu,
}

fn cpu_threads(limit: usize) -> String {
    let threads = thread::available_parallelism().map_or(4, usize::from);
    (threads / 2).clamp(2, limit).to_string()
}

impl Engine {
    pub fn name(self) -> &'static str {
        match self {
            Self::Auto => "自动",
            Self::Copy => "原码直推",
            Self::Qsv => "Intel QSV",
            Self::Nvenc => "NVIDIA NVENC",
            Self::VulkanNvenc => "Vulkan → CUDA → NVIDIA NVENC",
            Self::StagedNvenc => "Vulkan + NVIDIA NVENC（兼容）",
            Self::Cpu => "CPU · x264",
        }
    }
    pub fn candidates(media: &Media, plan: &Plan, mode: Acceleration) -> Vec<Self> {
        use Engine::*;
        if plan.copy {
            return vec![Copy];
        }
        let supported = matches!(
            media.video.as_str(),
            "h264" | "hevc" | "av1" | "vp9" | "mpeg2video"
        ) && matches!(
            media.pixels.as_str(),
            "yuv420p" | "yuv420p10le" | "yuvj420p" | "nv12" | "p010le"
        ) && !media.rotated;
        let pixels = u64::from(media.width) * u64::from(media.height);
        let large = pixels >= 1920 * 1080 || (pixels >= 1280 * 720 && media.fps >= 45.);
        if !supported || mode == Acceleration::Cpu || (mode == Acceleration::Auto && !large) {
            return vec![Cpu];
        }
        match (mode, media.hdr) {
            (Acceleration::Intel, _) => vec![Qsv, Cpu],
            (Acceleration::Nvidia, false) => vec![Nvenc, Cpu],
            (Acceleration::Nvidia, true) => vec![VulkanNvenc, StagedNvenc, Nvenc, Cpu],
            (Acceleration::Auto, true) if pixels >= 3840 * 2160 && media.fps >= 45. => {
                vec![VulkanNvenc, Qsv, StagedNvenc, Nvenc, Cpu]
            }
            (Acceleration::Auto, true) => vec![Qsv, VulkanNvenc, StagedNvenc, Nvenc, Cpu],
            (Acceleration::Auto, false) => vec![Nvenc, Qsv, Cpu],
            _ => vec![Cpu],
        }
    }

    pub fn input(self, cmd: &mut Command, media: &Media) {
        match self {
            Self::Qsv => {
                cmd.args([
                    "-init_hw_device",
                    "qsv=qs:hw,child_device_type=d3d11va",
                    "-filter_hw_device",
                    "qs",
                    "-hwaccel",
                    "qsv",
                    "-hwaccel_output_format",
                    "qsv",
                    // Bound the number of 4K Main10 surfaces queued between
                    // decode, VPP and encode. Larger pools cost tens of MB/frame.
                    "-async_depth",
                    "2",
                    "-threads",
                    "2",
                ]);
            }
            Self::Nvenc => {
                cmd.args([
                    "-hwaccel",
                    "cuda",
                    "-hwaccel_output_format",
                    "cuda",
                    "-threads",
                    "2",
                ]);
            }
            Self::VulkanNvenc | Self::StagedNvenc => {
                cmd.args([
                    "-init_hw_device",
                    // CUDA interop requires one Vulkan image per plane.
                    if self == Self::VulkanNvenc {
                        "vulkan=vk:NVIDIA,disable_multiplane=1"
                    } else {
                        "vulkan=vk:NVIDIA"
                    },
                    "-filter_hw_device",
                    "vk",
                    "-hwaccel",
                    "vulkan",
                    "-hwaccel_device",
                    "vk",
                    "-hwaccel_output_format",
                    "vulkan",
                ]);
            }
            _ => {
                cmd.args([
                    "-threads",
                    &cpu_threads(if media.width.max(media.height) > 2048 {
                        10
                    } else {
                        4
                    }),
                ]);
            }
        }
    }

    pub fn output(self, cmd: &mut Command, p: &Plan, m: &Media) {
        let (w, h) = (p.width, p.height);
        if matches!(
            self,
            Self::Qsv | Self::Nvenc | Self::VulkanNvenc | Self::StagedNvenc
        ) {
            // A seek at the loop boundary can give the decoder a new hardware
            // frame pool. FFmpeg's implicit output scaler expects CPU planes
            // when it rebuilds the graph. Our explicit scaler fixes size and
            // format already, so no second scaler should be inserted.
            cmd.arg("-noautoscale");
        }
        // For software and CUDA pipelines discard frames before scaling. QSV's
        // VPP combines frame rate conversion, scaling and tone mapping.
        let fps = p.fps_cap.map(|v| format!("fps={v},")).unwrap_or_default();
        match self {
            Self::Qsv => {
                let mut filter = format!("vpp_qsv=w={w}:h={h}:format=nv12:async_depth=2");
                if m.hdr {
                    filter.push_str(":tonemap=1");
                }
                if let Some(rate) = p.fps_cap {
                    filter.push_str(&format!(":framerate={rate}"));
                }
                filter.push_str(",setsar=1");
                cmd.args([
                    "-vf",
                    &filter,
                    "-c:v",
                    "h264_qsv",
                    "-preset",
                    "veryfast",
                    "-async_depth",
                    "2",
                    "-look_ahead",
                    "0",
                    "-forced_idr",
                    "1",
                    "-adaptive_i",
                    "0",
                ]);
                if p.bitrate.is_none() {
                    // Unscoped -global_quality would put the Opus audio
                    // encoder into an unsupported constant quality mode.
                    cmd.args(["-global_quality:v", "22"]);
                }
            }
            Self::Nvenc | Self::VulkanNvenc | Self::StagedNvenc => {
                let filter = if self != Self::Nvenc {
                    let transfer = if self == Self::VulkanNvenc {
                        "hwupload=derive_device=cuda,format=cuda"
                    } else {
                        "hwdownload,format=nv12"
                    };
                    format!(
                        "{fps}libplacebo=w={w}:h={h}:colorspace=bt709:color_primaries=bt709:color_trc=bt709:format=nv12:peak_detect=0:tonemapping=bt.2446a,{transfer},setsar=1"
                    )
                } else {
                    format!("{fps}scale_cuda=w={w}:h={h}:format=nv12:passthrough=0,setsar=1")
                };
                cmd.args([
                    "-vf",
                    &filter,
                    "-c:v",
                    "h264_nvenc",
                    "-preset",
                    "p4",
                    "-tune",
                    "ll",
                    "-rc",
                    "vbr",
                    "-zerolatency",
                    "1",
                    "-rc-lookahead",
                    "0",
                    "-delay",
                    "0",
                    "-forced-idr",
                    "1",
                ]);
                if p.bitrate.is_none() {
                    cmd.args(["-cq", "21", "-b:v", "0"]);
                }
            }
            Self::Cpu => {
                let uhd = w as u64 * h as u64 >= 3840 * 2160;
                let resize = if (w, h) == (m.width, m.height) && !m.rotated && m.sar == 1. {
                    String::new()
                } else {
                    format!("scale={w}:{h}:flags=bicubic,")
                };
                let filter = format!("{fps}{resize}format=yuv420p,setsar=1");
                cmd.args([
                    "-vf",
                    &filter,
                    "-c:v",
                    "libx264",
                    "-preset",
                    if uhd { "ultrafast" } else { "veryfast" },
                    "-tune",
                    "zerolatency",
                    "-threads:v",
                    &cpu_threads(if uhd { 12 } else { 6 }),
                    "-pix_fmt",
                    "yuv420p",
                    "-sc_threshold",
                    "0",
                ]);
                if p.bitrate.is_none() {
                    cmd.args(["-crf", "21"]);
                }
            }
            _ => unreachable!("choose an encoder before building a transcode command"),
        }
    }
}
