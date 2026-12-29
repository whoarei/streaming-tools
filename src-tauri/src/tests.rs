use super::*;
use crate::encoding::Engine;
use crate::media::Plan;
use crate::monitor::PreviewMode;
use crate::settings::{Acceleration, Protocol::*, Quality};
use std::net::{Ipv4Addr, TcpListener, UdpSocket};

fn controller() -> Controller {
    Controller::new(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources"))
}

#[test]
fn acceleration_keeps_the_original_stream_if_compatible() {
    let mut c = controller();
    let mut m = c.select(None).unwrap();
    let mut s = Settings::default();
    let copy = Plan::new(&m, &s);
    assert_eq!(
        Engine::candidates(&m, &copy, Acceleration::Nvidia),
        vec![Engine::Copy]
    );
    m.width = 3840;
    m.height = 2160;
    m.fps = 60000. / 1001.;
    m.video = "hevc".into();
    m.pixels = "yuv420p10le".into();
    m.hdr = true;
    m.audio = Some("AAC".into());
    let plan = Plan::new(&m, &s);
    assert!(!plan.copy && plan.aac && plan.opus);
    assert_eq!(plan.bitrate, Some(40000));
    assert_eq!((plan.width, plan.height, plan.fps), (3840, 2160, m.fps));
    let engines = Engine::candidates(&m, &plan, Acceleration::Auto);
    assert_eq!(
        engines,
        vec![
            Engine::VulkanNvenc,
            Engine::Qsv,
            Engine::StagedNvenc,
            Engine::Nvenc,
            Engine::Cpu
        ]
    );
    assert_eq!(
        Engine::candidates(&m, &plan, Acceleration::Cpu),
        vec![Engine::Cpu]
    );
    assert_eq!(
        PreviewMode::order(&plan, Acceleration::Cpu),
        vec![PreviewMode::Keyframes]
    );
    s.enabled = vec![Rtsp, Srt];
    let direct = Plan::new(&m, &s);
    assert!(direct.copy && direct.bitrate.is_none());
    assert_eq!(
        Engine::candidates(&m, &direct, Acceleration::Auto),
        vec![Engine::Copy]
    );
    s.quality = Quality::P720;
    let lower = Plan::new(&m, &s);
    assert!(!lower.copy);
    assert_eq!(
        (lower.width, lower.height, lower.fps, lower.bitrate),
        (1280, 720, 30., Some(2500))
    );
    m.rotated = true;
    assert_eq!(
        Engine::candidates(&m, &lower, Acceleration::Auto),
        vec![Engine::Cpu]
    );
}

#[test]
fn dispatch_clock_respects_decode_order_and_eof() {
    let mut c = controller();
    let mut m = c.select(None).unwrap();
    let mut s = Settings {
        enabled: vec![Rtsp],
        ..Settings::default()
    };
    m.fps = 60000. / 1001.;
    m.b_frames = true;
    m.matched_rates = true;
    let direct = Plan::new(&m, &s);
    assert_eq!(direct.frame_clock(&m, &s).as_deref(), Some("16683333ns"));
    m.matched_rates = false;
    assert!(direct.frame_clock(&m, &s).is_none());
    s.enabled.push(Webrtc);
    let transcode = Plan::new(&m, &s);
    assert_eq!(transcode.frame_clock(&m, &s).as_deref(), Some("pts"));
    s.looped = false;
    assert!(transcode.frame_clock(&m, &s).is_none());
    s.looped = true;
    m.fps = 2.;
    assert!(Plan::new(&m, &s).frame_clock(&m, &s).is_none());
}

#[test]
fn ffmpeg_quality_options_do_not_leak_into_opus() {
    let mut c = controller();
    let mut m = c.select(None).unwrap();
    m.audio = Some("AAC".into());
    m.b_frames = true;
    let s = Settings::default();
    let mut p = Plan::new(&m, &s);
    let args = |p: &Plan| {
        p.publisher(&c.tools, &m, &s, "rtsp://127.0.0.1:8554/test")
            .unwrap()
            .get_args()
            .map(|v| v.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
    };
    p.engine = Engine::Qsv;
    let a = args(&p);
    assert!(a.iter().any(|v| v == "-noautoscale"));
    assert!(a.iter().any(|v| v == "-global_quality:v"));
    assert!(!a.iter().any(|v| v == "-global_quality"));
    assert!(a.windows(2).any(|pair| pair == ["-c:a:1", "libopus"]));
    p.engine = Engine::Nvenc;
    assert!(args(&p).iter().any(|v| v.contains("scale_cuda")));
    p.engine = Engine::VulkanNvenc;
    let fast = args(&p);
    assert!(fast.iter().any(|v| v.contains("disable_multiplane=1")));
    assert!(
        fast.iter()
            .any(|v| v.contains("hwupload=derive_device=cuda"))
    );
    assert!(fast.iter().all(|v| !v.contains("hwdownload")));
    p.engine = Engine::StagedNvenc;
    assert!(
        args(&p)
            .iter()
            .any(|v| v.contains("hwdownload,format=nv12"))
    );
    p.engine = Engine::Cpu;
    p.width = 640;
    p.height = 360;
    p.fps_cap = Some(15);
    assert!(args(&p).iter().any(|v| v.starts_with("fps=15,scale=")));
}

#[test]
fn external_access_advertises_a_real_host_and_protects_the_publisher() {
    let s = Settings {
        all_interfaces: true,
        bind: Ipv4Addr::new(100, 65, 0, 8),
        ..Settings::default()
    };
    let address = s.ingest().unwrap();
    assert_eq!(address, (Ipv4Addr::LOCALHOST, 554));
    let v = s.server_config(address, "test-only");
    assert_eq!(v["rtspAddress"], "0.0.0.0:554");
    assert_eq!(v["webrtcLocalUDPAddress"], "0.0.0.0:8189");
    assert_eq!(v["authInternalUsers"][0]["ips"][0], "127.0.0.1");
    assert_eq!(
        v["authInternalUsers"][1]["permissions"][0]["action"],
        "read"
    );
    assert!(s.endpoints().iter().all(|e| e.url.contains("100.65.0.8")));
    let hls = Settings {
        enabled: vec![Hls],
        ..s
    };
    let v = hls.server_config(hls.ingest().unwrap(), "test-only");
    assert!(v["rtspAddress"].as_str().unwrap().starts_with("127.0.0.1:"));
    assert_eq!(v["hlsAddress"], "0.0.0.0:8888");
}

fn tcp() -> TcpListener {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap()
}
fn udp() -> UdpSocket {
    UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap()
}

#[test]
fn default_endpoints_and_nested_paths() {
    let mut cfg = Settings::default();
    cfg.validate().unwrap();
    assert_eq!(cfg.endpoint(Rtsp).url, "rtsp://127.0.0.1:554/live");
    assert_eq!(cfg.endpoint(Rtmp).url, "rtmp://127.0.0.1:1935/live");
    assert_eq!(
        cfg.endpoint(Hls).url,
        "http://127.0.0.1:8888/live/index.m3u8"
    );
    assert_eq!(cfg.endpoint(Webrtc).url, "http://127.0.0.1:8889/live/");
    assert_eq!(
        cfg.endpoint(Webrtc).whep.as_deref(),
        Some("http://127.0.0.1:8889/live/whep")
    );
    assert_eq!(
        cfg.endpoint(Srt).url,
        "srt://127.0.0.1:8890?streamid=read:live"
    );
    cfg.stream = "site-A/Camera_01".into();
    cfg.ports.rtsp = 8554;
    cfg.validate().unwrap();
    assert_eq!(
        cfg.endpoint(Rtsp).url,
        "rtsp://127.0.0.1:8554/site-A/Camera_01"
    );
    let v = cfg.server_config(cfg.ingest().unwrap(), "ephemeral");
    assert_eq!(v["paths"]["site-A/Camera_01"]["overridePublisher"], false);
    assert_eq!(
        v["authInternalUsers"][1]["permissions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        v["authInternalUsers"][1]["permissions"][0]["action"],
        "read"
    );
    assert_eq!(v["authInternalUsers"][0]["ips"][0], "127.0.0.1");
    for feature in ["api", "ui", "metrics", "pprof", "moq", "playback"] {
        assert_eq!(v[feature], false);
    }
}

#[test]
fn reject_injection_invalid_input_and_public_listeners() {
    for path in [
        "",
        "../test",
        "all",
        "all_others",
        "a\nrunOnInit: oops",
        "一二",
        "/a",
        "a/",
        "a//b",
        "x?y",
        "one#two",
        "x y",
        "~.*",
        &"a".repeat(65),
    ] {
        assert!(
            Settings {
                stream: path.into(),
                ..Settings::default()
            }
            .validate()
            .is_err(),
            "{path}"
        );
    }
    for ip in ["0.0.0.0", "8.8.8.8", "127.0.0.2", "255.255.255.255"] {
        assert!(
            Settings {
                bind: ip.parse().unwrap(),
                ..Settings::default()
            }
            .validate()
            .is_err()
        );
    }
    for enabled in [vec![], vec![Hls, Hls]] {
        assert!(
            Settings {
                enabled,
                ..Settings::default()
            }
            .validate()
            .is_err()
        );
    }
    let mut c = Settings {
        quality: Quality::Custom,
        ..Settings::default()
    };
    c.custom.height = 143;
    assert!(c.validate().is_err());
    c.custom.height = 721;
    assert!(c.validate().is_err());
    c.custom.height = 720;
    c.custom.fps = 0;
    assert!(c.validate().is_err());
    c.custom.fps = 60;
    c.custom.bitrate = u32::MAX;
    assert!(c.validate().is_err());
}

#[test]
fn port_checks_separate_transport_and_skip_disabled_services() {
    let listener = tcp();
    let socket = udp();
    let mut s = Settings::default();
    s.ports.rtsp = listener.local_addr().unwrap().port();
    s.ports.srt = socket.local_addr().unwrap().port();
    s.ports.ice = s.ports.srt;
    s.ports.hls = s.ports.rtsp;
    s.enabled = vec![Rtsp, Hls, Webrtc, Srt];
    let problems = s.conflicts(None);
    for key in ["rtsp", "hls", "ice", "srt"] {
        assert!(
            problems
                .iter()
                .any(|v| v.field == key && v.suggestion.is_some()),
            "{problems:?}"
        );
    }
    s.enabled = vec![Rtsp];
    assert_eq!(s.conflicts(None).len(), 1);
    assert!(s.conflicts(Some(&s)).is_empty());
    s.ports.rtsp = 0;
    assert!(!s.conflicts(None).is_empty());
    s.rtsp_udp = true;
    s.ports.rtp = 8001;
    assert!(s.validate().is_err());
}

#[test]
fn disabling_rtsp_keeps_ingest_on_loopback() {
    let cfg = Settings {
        bind: Ipv4Addr::new(192, 168, 1, 20),
        enabled: vec![Hls],
        ..Settings::default()
    };
    let address = cfg.ingest().unwrap();
    assert!(address.0.is_loopback());
    assert_ne!(address.1, cfg.ports.rtsp);
    let v = cfg.server_config(address, "secret");
    assert_eq!(v["hlsAddress"], "192.168.1.20:8888");
    assert_eq!(v["rtmp"], false);
    assert_eq!(v["webrtc"], false);
    assert_eq!(v["srt"], false);
    assert_eq!(v["authInternalUsers"][0]["ips"][0], "127.0.0.1");
}

#[test]
fn quality_preserves_aspect_caps_and_audio() {
    let mut c = controller();
    let mut m = c.select(None).unwrap();
    assert_eq!((m.width, m.height), (1280, 720));
    assert!(
        m.thumbnail
            .as_ref()
            .unwrap()
            .starts_with("data:image/jpeg;base64,")
    );
    let mut s = Settings::default();
    assert!(Plan::new(&m, &s).copy);
    m.audio = Some("AAC".into());
    m.b_frames = true;
    let browser = Plan::new(&m, &s);
    assert!(!browser.copy && browser.aac && browser.opus);
    s.enabled = vec![Rtsp];
    assert!(Plan::new(&m, &s).copy);
    m.video = "hevc".into();
    assert_eq!(Plan::new(&m, &s).codec, "H.265");
    s.enabled.push(Rtmp);
    assert!(!Plan::new(&m, &s).copy);
    s.quality = Quality::P1080;
    assert_eq!(Plan::new(&m, &s).height, 720);
    s.quality = Quality::P480;
    m.fps = 60.;
    let p = Plan::new(&m, &s);
    assert_eq!(
        (p.width, p.height, p.fps, p.bitrate),
        (854, 480, 25., Some(1000))
    );
    std::mem::swap(&mut m.width, &mut m.height);
    s.audio = false;
    let p = Plan::new(&m, &s);
    assert_eq!((p.width, p.height), (480, 854));
    assert!(!p.aac && !p.opus);
}

#[test]
fn invalid_files_do_not_replace_source() {
    let mut c = controller();
    let previous = c.select(None).unwrap();
    assert!(
        c.select(Some(std::path::Path::new("https://localhost/video.mp4")))
            .is_err()
    );
    let dir = tempfile::tempdir().unwrap();
    let fake = dir.path().join("伪装成视频.mp4");
    std::fs::write(&fake, b"This is not video").unwrap();
    assert!(c.select(Some(&fake)).is_err());
    assert_eq!(c.media.unwrap().name, previous.name);
}

#[test]
fn real_stream_preview_conflict_restart_and_cleanup() {
    let mut c = controller();
    c.select(None).unwrap();
    let mut s = Settings {
        enabled: vec![Rtsp],
        ..Settings::default()
    };
    s.ports.rtsp = tcp().local_addr().unwrap().port();
    if let Err(e) = c.start(s.clone()) {
        for l in c.logs.read() {
            eprintln!("{}", l.message);
        }
        panic!("{e:#}");
    }
    let original = c.status().id.unwrap();
    let locked = tcp();
    let mut bad = s.clone();
    bad.ports.rtsp = locked.local_addr().unwrap().port();
    assert!(c.start(bad).is_err());
    assert_eq!(c.status().id, Some(original.clone()));
    let mut frame = None;
    for _ in 0..48 {
        c.tick();
        frame = c.preview(&original).unwrap().and_then(|r| r.next(0));
        if frame.is_some() {
            break;
        }
        thread::sleep(Duration::from_millis(125));
    }
    if frame.is_none() {
        for l in c.logs.read() {
            eprintln!("{}", l.message);
        }
    }
    let frame = frame.unwrap();
    assert_eq!(frame.packet[..8], frame.seq.to_le_bytes());
    assert!(frame.packet[8..].starts_with(&[0xff, 0xd8]));
    assert!(frame.packet.ends_with(&[0xff, 0xd9]));
    s.quality = Quality::P480;
    c.start(s.clone()).unwrap();
    assert!(c.preview(&original).unwrap().is_none());
    assert_ne!(c.status().id, Some(original));
    assert_eq!(c.status().plan.unwrap().height, 480);
    assert!(
        c.logs
            .read()
            .iter()
            .all(|v| !v.message.contains("rtsp://publisher:") || v.message.contains("***"))
    );
    c.stop();
    assert!(s.conflicts(None).is_empty());
    assert!(c.status().active.is_none());
}
