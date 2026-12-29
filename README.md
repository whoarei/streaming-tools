# 流光推流台 · StreamDesk

在 Windows 上选择一个本地视频，同时向 RTSP、RTMP、HLS、WebRTC 和 SRT 客户端供流。适合模拟摄像头、验证播放器接入、比较协议或复现断线重连。日常使用全程通过中文界面。

**[离线使用手册](docs/使用手册.html)** · [快速开始](docs/快速开始.txt) · [开发与构建](docs/开发与构建.md) · [验收记录](docs/验收记录.md)

![StreamDesk 同时运行五种输出协议](docs/推流预览.png)

[![CI](https://github.com/whoarei/streaming-tools/actions/workflows/ci.yml/badge.svg)](https://github.com/whoarei/streaming-tools/actions/workflows/ci.yml)　[下载最新版本](https://github.com/whoarei/streaming-tools/releases/latest)　[版本记录](CHANGELOG.md)

0.1.3 改善实时预览、4K 高帧率转码和循环播放的连贯性。已有正式版的用户可在窗口顶部点击「检查更新」，安装前先停止推流。详见[流畅度验证](docs/流畅度验证.md)和 [SRT 与在线升级记录](docs/SRT与升级验证.md)。

## 直接使用

1. 从 `release/StreamDesk-0.1.3-win-x64` 打开 `StreamDesk.exe`。移动到别的电脑时，可复制整个目录或完整解压同名 ZIP。也可运行 `StreamDesk-0.1.3-win-x64-setup.exe` 安装到当前用户。
2. 第一次用内置的 12 秒无声示例，点右上角「开始推流」。点 WebRTC 行的「播放」验证画面。
3. 停止后选自己的视频或拖进窗口。保持五个协议同时开启，只需在接收端更换粘贴的地址。可以逐条复制、复制全部或选「仅 RTSP」。
4. 要调整参数，先选好协议、流名称和画质，运行中点「应用并重启」。视频从头播放，接收端可能需要重连。关闭主窗口会停止服务。

运行环境为 Windows x64 和 WebView2 Runtime。软件自带 MediaMTX、FFmpeg、FFprobe、FFplay、动态示例和手册。不要单独移动 EXE。在线更新包带 Tauri 签名。安装包和 EXE 未做 Windows Authenticode 代码签名。发行目录的 `SHA256SUMS.txt` 可用于核对文件。

## 默认地址

| 客户端 | 播放地址 | 使用场景 |
| --- | --- | --- |
| RTSP | `rtsp://127.0.0.1:554/live` | TCP，按需在端口设置中允许 UDP |
| RTMP | `rtmp://127.0.0.1:1935/live` | 支持 RTMP 的播放器或采集软件 |
| HLS | `http://127.0.0.1:8888/live/index.m3u8` | 播放列表，点击「播放」会另开网页 |
| WebRTC | `http://127.0.0.1:8889/live/` | 浏览器，媒体另用 UDP 8189 |
| WHEP | `http://127.0.0.1:8889/live/whep` | WebRTC 接收接口 |
| SRT | `srt://127.0.0.1:8890?streamid=read:live` | Caller 模式，UDP 8890 |

地址随所选网卡、端口和流名称变化。默认仅本机，开机不会自动启动服务。开启「允许外部访问」后监听所有网卡，接收端使用界面显示的真实地址。可以在「端口设置」中选择局域网或组网地址，也可只开放指定网卡。可达设备均能免密观看，仅在可信网络使用。软件不改防火墙。重开应用恢复仅本机。

## 在线更新

点顶部「检查更新」，确认下载后会自动验证签名和版本。安装时请先停止推流。安装版使用 NSIS 更新，免安装版在旁边创建新目录并保留旧版。启动检查可关闭。旧的本地试用版需手动换用 [GitHub 正式版](https://github.com/whoarei/streaming-tools/releases/latest)。

## 流畅播放 4K 视频

「推流设置」右侧可选自动加速、Intel QSV 优先、NVIDIA 优先或仅 CPU。原画先判断能否直接转发，只有需要转码时才启用编码器。兼容的超高清视频会尽量在显卡上完成解码、缩放与 H.264 编码。直播状态显示实际编码器，初始化失败会依次回退。

- 需要多协议兼容时用「原画 + 自动加速」。4K 约 60 fps 转码默认目标约 40 Mbps，低带宽可选 1080p 或 720p。
- 只测 HEVC HDR 原码时用「仅 RTSP + 原画」。硬件色调映射转码后可能输出 BT.709 SDR。
- [4K 实测和测试方法](docs/性能验证.md)

## 画质和范围

- 原画保留分辨率，能直接转发时复制视频流。兼容 WebRTC、旋转视频等场景会自动转码，界面显示实际策略。音频按需输出 AAC 和 Opus。
- 1080p、720p、480p 分别以 5000、2500、1000 kbps 为目标。自定义支持短边 144–2160 的偶数、128–40000 kbps 和 1–60 fps 上限。不会主动放大较小视频。
- 每个窗口一个源、同一画质、多个读取协议。暂不包含外部直播平台推送、多码率自适应、录制和摄像头采集。要测两组独立参数，可以另开一个实例并避开重叠端口。
- 左侧为静音回读监看，按窗口刷新节奏更新，最高 60 fps。暂停预览不影响推流。用每行的播放按钮检查实际协议。地址和日志中的主机名、文件名在对外分享前请自行核对。

## 源码与构建

本目录是独立的 npm 项目与 Rust 工作区。开发者在本目录使用 Node.js 24、Rust 1.95 MSVC、Visual Studio C++ 构建工具和 Go。媒体服务按 Go 1.27.5 编译，版本由构建脚本指定。首次构建会获取锁定版本的依赖与媒体组件。

```powershell
npm ci
npm run resources
npm run build
npm run check
npm test
npm run package
```

`release`、`src-tauri/resources`、`artifacts` 和 `src-tauri/target` 是本机构建产物，不进入 Git。发布流程与回归测试见[开发与构建](docs/开发与构建.md)。第三方出处见 [NOTICE](licenses/NOTICE.txt)。

