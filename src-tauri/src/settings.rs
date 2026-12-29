use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::net::{IpAddr, Ipv4Addr, TcpListener, UdpSocket};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    Rtsp,
    Rtmp,
    Hls,
    Webrtc,
    Srt,
}

use Protocol::*;

pub const PROTOCOLS: [Protocol; 5] = [Rtsp, Rtmp, Hls, Webrtc, Srt];

impl Protocol {
    pub fn label(self) -> &'static str {
        match self {
            Rtsp => "RTSP",
            Rtmp => "RTMP",
            Hls => "HLS",
            Webrtc => "WebRTC",
            Srt => "SRT",
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    Source,
    P1080,
    P720,
    P480,
    Custom,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Acceleration {
    #[default]
    Auto,
    Intel,
    Nvidia,
    Cpu,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Eq, PartialEq)]
pub struct Custom {
    pub height: u16,
    pub bitrate: u32,
    pub fps: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
pub struct Ports {
    pub rtsp: u16,
    pub rtmp: u16,
    pub hls: u16,
    pub webrtc: u16,
    pub ice: u16,
    pub srt: u16,
    pub rtp: u16,
    pub rtcp: u16,
}

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub bind: Ipv4Addr,
    #[serde(default)]
    pub all_interfaces: bool,
    pub stream: String,
    pub enabled: Vec<Protocol>,
    pub ports: Ports,
    pub rtsp_udp: bool,
    pub quality: Quality,
    #[serde(default)]
    pub acceleration: Acceleration,
    pub custom: Custom,
    pub looped: bool,
    pub audio: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            bind: Ipv4Addr::LOCALHOST,
            all_interfaces: false,
            stream: "live".into(),
            enabled: PROTOCOLS.to_vec(),
            ports: Ports {
                rtsp: 554,
                rtmp: 1935,
                hls: 8888,
                webrtc: 8889,
                ice: 8189,
                srt: 8890,
                rtp: 8000,
                rtcp: 8001,
            },
            rtsp_udp: false,
            quality: Quality::Source,
            acceleration: Acceleration::Auto,
            custom: Custom {
                height: 720,
                bitrate: 2500,
                fps: 25,
            },
            looped: true,
            audio: true,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Network {
    pub name: String,
    pub ip: Ipv4Addr,
}

pub fn networks() -> Vec<Network> {
    let mut result = vec![Network {
        name: "仅本机".into(),
        ip: Ipv4Addr::LOCALHOST,
    }];
    if let Ok(interfaces) = if_addrs::get_if_addrs() {
        for iface in interfaces {
            if let IpAddr::V4(ip) = iface.ip()
                && !ip.is_loopback()
                && !ip.is_unspecified()
                && !ip.is_multicast()
                && !ip.is_link_local()
                && !ip.is_broadcast()
                && !result.iter().any(|i| i.ip == ip)
            {
                result.push(Network {
                    name: iface.name,
                    ip,
                });
            }
        }
    }
    // Prefer physical Wi-Fi / Ethernet over tunnel and VM interfaces.
    result[1..].sort_by_key(|net| {
        let name = net.name.to_ascii_lowercase();
        let physical = ["wlan", "wi-fi", "ethernet", "以太网", "无线局域网"]
            .iter()
            .any(|prefix| name.starts_with(prefix));
        (!physical, !net.ip.is_private())
    });
    result
}

#[derive(Debug, Serialize, Clone)]
pub struct Endpoint {
    pub protocol: Protocol,
    pub url: String,
    pub whep: Option<String>,
    pub page: Option<String>,
}

#[derive(Clone, Copy, Debug)]
pub struct Socket {
    pub field: &'static str,
    pub label: &'static str,
    pub port: u16,
    pub udp: bool,
}

impl Socket {
    fn available(&self, ip: Ipv4Addr, port: u16) -> bool {
        if self.udp {
            UdpSocket::bind((ip, port)).is_ok()
        } else {
            TcpListener::bind((ip, port)).is_ok()
        }
    }

    pub fn matches(&self, other: &Socket) -> bool {
        self.udp == other.udp && self.port == other.port
    }
}

#[derive(Debug, Serialize)]
pub struct Conflict {
    pub field: &'static str,
    pub reason: String,
    pub suggestion: Option<u16>,
}

impl Settings {
    fn listen_ip(&self) -> Ipv4Addr {
        if self.all_interfaces {
            Ipv4Addr::UNSPECIFIED
        } else {
            self.bind
        }
    }
    pub fn has(&self, protocol: Protocol) -> bool {
        self.enabled.contains(&protocol)
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.all_interfaces || !self.bind.is_loopback(),
            "请先连接网络并选择用于显示播放地址的网卡。"
        );
        ensure!(!self.enabled.is_empty(), "请至少开启一种输出协议。");
        ensure!(
            self.enabled.len() == PROTOCOLS.iter().filter(|p| self.has(**p)).count(),
            "输出协议重复，请重新选择。"
        );
        ensure!(
            self.bind == Ipv4Addr::LOCALHOST || networks().iter().any(|i| i.ip == self.bind),
            "找不到指定的网卡，请重新选择访问范围。"
        );
        ensure!(
            self.stream.len() <= 64
                && self.stream.split('/').all(|s| !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
                && !matches!(self.stream.as_str(), "all" | "all_others"),
            "流名称支持 1–64 个英文字母、数字、短横线和下划线，可用 / 分组。请避开保留名 all 和 all_others。"
        );
        if self.quality == Quality::Custom {
            ensure!(
                (144..=2160).contains(&self.custom.height) && self.custom.height.is_multiple_of(2),
                "自定义短边应为 144–2160 之间的偶数。"
            );
            ensure!(
                (128..=40000).contains(&self.custom.bitrate),
                "目标码率应为 128–40000 kbps。"
            );
            ensure!(
                (1..=60).contains(&self.custom.fps),
                "帧率上限应为 1–60 fps。"
            );
        }
        if self.has(Rtsp) && self.rtsp_udp {
            ensure!(
                self.ports.rtp.is_multiple_of(2)
                    && self.ports.rtp.checked_add(1) == Some(self.ports.rtcp),
                "RTP 端口应为偶数，RTCP 端口应为其下一位。"
            );
        }
        Ok(())
    }

    pub fn sockets(&self) -> Vec<Socket> {
        let p = &self.ports;
        [
            (Rtsp, "rtsp", "RTSP", p.rtsp, false),
            (Rtmp, "rtmp", "RTMP", p.rtmp, false),
            (Hls, "hls", "HLS", p.hls, false),
            (Webrtc, "webrtc", "WebRTC", p.webrtc, false),
            (Webrtc, "ice", "WebRTC 媒体", p.ice, true),
            (Srt, "srt", "SRT", p.srt, true),
            (Rtsp, "rtp", "RTP", p.rtp, true),
            (Rtsp, "rtcp", "RTCP", p.rtcp, true),
        ]
        .into_iter()
        .filter(|(protocol, field, ..)| {
            self.has(*protocol) && (self.rtsp_udp || !matches!(*field, "rtp" | "rtcp"))
        })
        .map(|(_, field, label, port, udp)| Socket {
            field,
            label,
            port,
            udp,
        })
        .collect()
    }

    // Do not probe our own listening sockets when preparing an in-place change.
    pub fn conflicts(&self, current: Option<&Settings>) -> Vec<Conflict> {
        let owned = current
            .filter(|s| s.bind == self.bind || s.all_interfaces || self.all_interfaces)
            .map(Settings::sockets)
            .unwrap_or_default();
        let sockets = self.sockets();
        let mut reserved = sockets.clone();
        let mut issues = Vec::new();
        for (index, s) in sockets.iter().enumerate() {
            let duplicate = sockets[..index].iter().find(|o| o.matches(s));
            let transport = if s.udp { "UDP" } else { "TCP" };
            let name = format!("{} {} {}", s.label, transport, s.port);
            let reason = if s.port == 0 {
                format!("{} 端口应为 1–65535。", s.label)
            } else if let Some(other) = duplicate {
                format!("{name} 与 {} 端口重复。", other.label)
            } else if !owned.iter().any(|o| o.matches(s)) && !s.available(self.listen_ip(), s.port)
            {
                format!("{name} 已被占用或系统禁止绑定。")
            } else {
                continue;
            };
            let base = match s.field {
                "rtsp" => 8554,
                "rtmp" => 1935,
                "hls" => 8888,
                "webrtc" => 8889,
                "srt" => 8890,
                "ice" => 8189,
                _ => 8000,
            };
            let suggestion = if matches!(s.field, "rtp" | "rtcp") {
                None
            } else {
                (base..base + 128).find(|&port| {
                    !reserved.iter().any(|r| r.port == port && r.udp == s.udp)
                        && s.available(self.listen_ip(), port)
                })
            };
            if let Some(port) = suggestion {
                reserved.push(Socket { port, ..*s });
            }
            issues.push(Conflict {
                field: s.field,
                reason,
                suggestion,
            });
        }
        issues
    }

    pub fn endpoint(&self, protocol: Protocol) -> Endpoint {
        let p = &self.ports;
        let ip = self.bind;
        let path = &self.stream;
        let rtc = format!("http://{ip}:{}/{path}", p.webrtc);
        let hls = format!("http://{ip}:{}/{path}", p.hls);
        let url = match protocol {
            Rtsp => format!("rtsp://{ip}:{}/{path}", p.rtsp),
            Rtmp => format!("rtmp://{ip}:{}/{path}", p.rtmp),
            Hls => format!("{hls}/index.m3u8"),
            Webrtc => format!("{rtc}/"),
            Srt => format!("srt://{ip}:{}?streamid=read:{path}", p.srt),
        };
        Endpoint {
            protocol,
            url,
            whep: (protocol == Webrtc).then(|| format!("{rtc}/whep")),
            page: match protocol {
                Webrtc => Some(format!("{rtc}/")),
                Hls => Some(format!("{hls}/")),
                _ => None,
            },
        }
    }

    pub fn endpoints(&self) -> Vec<Endpoint> {
        PROTOCOLS.map(|p| self.endpoint(p)).into()
    }

    pub fn ingest(&self) -> Result<(Ipv4Addr, u16)> {
        if self.has(Rtsp) {
            let host = if self.all_interfaces {
                Ipv4Addr::LOCALHOST
            } else {
                self.bind
            };
            return Ok((host, self.ports.rtsp));
        }
        // RTSP is used for the private FFmpeg -> MediaMTX transport even when
        // its public output is disabled. Never bind that socket to a LAN IP.
        let used = self.sockets();
        for _ in 0..16 {
            let addr = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?.local_addr()?;
            if !used.iter().any(|s| !s.udp && addr.port() == s.port)
                && self.ports.rtsp != addr.port()
            {
                return Ok((Ipv4Addr::LOCALHOST, addr.port()));
            }
        }
        anyhow::bail!("无法申请内部传输端口，请稍后重试。")
    }

    pub fn server_config(&self, ingest: (Ipv4Addr, u16), password: &str) -> Value {
        let a = |port: u16| format!("{}:{port}", self.listen_ip());
        let rtsp_address = if self.has(Rtsp) {
            a(self.ports.rtsp)
        } else {
            format!("{}:{}", ingest.0, ingest.1)
        };
        let udp = self.has(Rtsp) && self.rtsp_udp;
        let readers = if self.bind.is_loopback() {
            vec!["127.0.0.1"]
        } else {
            vec!["0.0.0.0/0"]
        };
        json!({
            "logLevel":"info", "logDestinations":["stdout"],"logStructured":true,
            "writeQueueSize":4096,
            "ui":false,"api":false,"metrics":false,"pprof":false,"playback":false,"moq":false,
            "rtsp":true,"rtspAddress":rtsp_address,
            "rtspTransports":if udp { vec!["tcp","udp"] } else { vec!["tcp"] },
            "rtpAddress":a(self.ports.rtp),"rtcpAddress":a(self.ports.rtcp),
            "rtmp":self.has(Rtmp),"rtmpAddress":a(self.ports.rtmp),
            "hls":self.has(Hls),"hlsAddress":a(self.ports.hls),"hlsAlwaysRemux":true,
            // Allow the shorter GOP that occurs at 29.97 and 59.94 fps.
            "hlsVariant":"fmp4","hlsSegmentDuration":"900ms",
            "webrtc":self.has(Webrtc),"webrtcAddress":a(self.ports.webrtc),
            "webrtcLocalUDPAddress":a(self.ports.ice),"webrtcIPsFromInterfaces":false,
            "webrtcAdditionalHosts":[self.bind.to_string()],
            "srt":self.has(Srt),"srtAddress":a(self.ports.srt),
            "authMethod":"internal",
            "authInternalUsers":[
                {"user":"publisher","pass":password,"ips":[ingest.0.to_string()],
                    "permissions":[{"action":"publish","path":self.stream}]},
                {"user":"any","ips":readers,"permissions":[{"action":"read","path":self.stream}]}
            ],
            "paths":{ (self.stream.as_str()):{"source":"publisher","overridePublisher":false} }
        })
    }
}
