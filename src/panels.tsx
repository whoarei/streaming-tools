import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import {
  AudioLines,
  Cable,
  Camera,
  Check,
  ChevronDown,
  CirclePause,
  CirclePlay,
  Clapperboard,
  ExternalLink,
  FileVideo2,
  FolderOpen,
  Gauge,
  Globe2,
  ImageOff,
  LoaderCircle,
  Maximize,
  MonitorPlay,
  Play,
  Radio,
  Repeat2,
  Rss,
  Settings2,
  SlidersHorizontal,
  VolumeX,
  Waypoints,
} from 'lucide-react'
import { CopyButton, Modal, Toggle, type Notify } from './controls'
import {
  accelerators,
  allUrls,
  clock,
  codec,
  localIp,
  names,
  planInfo,
  protocols,
  qualityOptions,
  rate,
  type Acceleration,
  type Endpoint,
  type Media,
  type Plan,
  type Protocol,
  type Quality,
  type Settings,
  type Status,
} from './model'

type Edit = { config: Settings; change: (delta: Partial<Settings>) => void; locked: boolean }

function Preview({
  media,
  status,
  busy,
  choose,
}: {
  media: Media | null
  status: Status
  busy: string
  choose: () => void
}) {
  const [url, setUrl] = useState('')
  const [paused, pause] = useState(false)
  const [error, setError] = useState('')
  const [large, expand] = useState(false)
  // Drop the previous WebView resource as soon as its replacement commits.
  // Data URLs would otherwise keep many distinct decoded frames in the cache.
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url)
    },
    [url],
  )
  useEffect(() => {
    setUrl('')
    setError('')
    pause(false)
  }, [status.id, media])
  useEffect(() => {
    if (!status.id || paused) return
    let seq = 0,
      active = true
    const began = Date.now()
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try {
        if (document.visibilityState === 'visible') {
          const frame = await invoke<ArrayBuffer>('preview', { seq })
          if (!active) return
          if (frame.byteLength > 8) {
            seq = Number(new DataView(frame).getBigUint64(0, true))
            const blob = new Blob([new Uint8Array(frame, 8)], { type: 'image/jpeg' })
            setUrl(URL.createObjectURL(blob))
            setError('')
          } else if (!seq && Date.now() - began > 10000) setError('等待关键帧，可用右侧地址单独播放')
        }
        if (active) timer = setTimeout(read, 155)
      } catch {
        if (active) setError('预览暂时不可用，可用右侧地址播放')
      }
    }
    void read()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [status.id, paused])
  const live = !!status.active
  const source = url || media?.thumbnail
  const time = media?.duration ? clock(media.duration) : ''
  const current = clock(
    media?.duration && status.active?.looped
      ? status.progress.position % media.duration
      : status.progress.position,
  )
  const visual = source ? (
    <img alt={live && url ? '推流回读画面' : '视频缩略图'} src={source} draggable={false} />
  ) : (
    <div className="no-frame">
      {media ? <ImageOff /> : <FileVideo2 />}
      {media ? '暂无缩略图' : '拖入或选择视频文件'}
    </div>
  )
  return (
    <div className={`preview ${live ? 'live' : ''}`}>
      {visual}
      {!live && !busy && (
        <button className="pick-on-frame" onClick={choose} aria-label="从预览区选择视频">
          <span>
            <FolderOpen />
            拖入视频或点击选择
          </span>
        </button>
      )}
      {live && (
        <div className="live-chip">
          <i />
          {paused ? '预览已暂停' : url ? '实时预览' : '等待画面'}
        </div>
      )}
      <div className="frame-tools">
        {live && (
          <button
            className="over-frame"
            title={paused ? '恢复预览' : '暂停预览，不影响推流'}
            aria-label={paused ? '恢复预览' : '暂停预览'}
            onClick={() => pause(!paused)}
          >
            {paused ? <CirclePlay /> : <CirclePause />}
          </button>
        )}
        {time && (
          <span className="duration">
            {live ? current + ' / ' : ''}
            {time}
          </span>
        )}
        <span className="flex-fill" />
        {source && (
          <button
            className="over-frame"
            aria-label="放大预览"
            title="放大预览"
            onClick={() => expand(true)}
          >
            <Maximize />
          </button>
        )}
      </div>
      {error && !paused && <div className="preview-error">{error}</div>}
      {busy === 'load' && (
        <div className="frame-load">
          <LoaderCircle className="spin" />
          正在读取视频
        </div>
      )}
      {large && (
        <Modal
          title={live ? '实时预览' : '视频画面'}
          icon={<MonitorPlay />}
          close={() => expand(false)}
          className="large-dialog"
        >
          {visual}
          <p className="helper">
            {media?.name}　{live ? '静音抽帧预览，完整音视频请使用各协议的播放按钮。' : ''}
          </p>
        </Modal>
      )}
    </div>
  )
}

export function SourcePanel({
  media,
  status,
  busy,
  choose,
  sample,
}: {
  media: Media | null
  status: Status
  busy: string
  choose: () => void
  sample: () => void
}) {
  const disabled = !!busy || !!status.active
  const meta = media
    ? [
        `${media.width} × ${media.height}`,
        rate(media.fps),
        codec(media.video) + (media.hdr ? ' HDR' : ''),
        media.audio || '无音轨',
      ].filter(Boolean)
    : []
  return (
    <section className="panel source-panel" aria-label="视频源">
      <div className="panel-head">
        <h2>
          <Clapperboard />
          视频源
        </h2>
        <span className="flex-fill" />
        {!media?.sample && (
          <button className="text-btn" disabled={disabled} onClick={sample}>
            使用示例
          </button>
        )}
        <button
          className="secondary"
          disabled={disabled}
          onClick={choose}
          title={status.active ? '停止推流后可以更换视频' : '也可将一个视频文件拖入窗口'}
        >
          <FolderOpen />
          选择视频
        </button>
      </div>
      <Preview media={media} status={status} busy={busy} choose={choose} />
      <div className="file-info">
        <FileVideo2 />
        <div className="clip">
          <strong title={media?.path}>{media?.name || '尚未选择视频'}</strong>
          <div>{media ? meta.join('  ·  ') : '支持 MP4、MKV、MOV、AVI、TS 等格式'}</div>
        </div>
      </div>
    </section>
  )
}

export function SettingsPanel({
  config,
  change,
  locked,
  media,
  plan,
  customize,
}: Edit & {
  media: Media | null
  plan: Plan | null
  customize: () => void
}) {
  const audio = !!media?.audio
  const mapped = media?.hdr && (plan?.engine === 'qsv' || plan?.engine === 'vulkanNvenc')
  return (
    <section className="panel config-panel" aria-label="推流设置">
      <div className="panel-head">
        <h2>
          <SlidersHorizontal />
          推流设置
        </h2>
        <span className="flex-fill" />
        <div
          className="engine-picker"
          title="直推优先保留源编码。转码时可选择硬件，驱动不兼容会自动回退。"
        >
          <select
            aria-label="编码加速"
            value={config.acceleration}
            disabled={locked}
            onChange={(e) => change({ acceleration: e.target.value as Acceleration })}
          >
            {(Object.keys(accelerators) as Acceleration[]).map((key) => (
              <option key={key} value={key}>
                {accelerators[key]}
              </option>
            ))}
          </select>
          <ChevronDown />
        </div>
      </div>
      <div className="config-body">
        <div className="config-row">
          <label htmlFor="stream-name">流名称</label>
          <div className="name-field">
            <span>/</span>
            <input
              id="stream-name"
              value={config.stream}
              placeholder="live"
              autoComplete="off"
              maxLength={64}
              spellCheck={false}
              disabled={locked}
              title="支持英文字母、数字、短横线、下划线，使用 / 分组"
              onChange={(e) => change({ stream: e.target.value })}
            />
          </div>
        </div>
        <div>
          <div className="config-row">
            <span>输出画质</span>
            <div className="segmented qualities" role="group" aria-label="输出画质">
              {(Object.keys(qualityOptions) as Quality[]).map((q) => (
                <button
                  key={q}
                  aria-pressed={config.quality === q}
                  disabled={locked}
                  onClick={() => (q === 'custom' ? customize() : change({ quality: q }))}
                  title={
                    q === 'custom'
                      ? '设置短边、码率和帧率上限'
                      : q === 'source'
                        ? '保留分辨率，优先直接转发视频'
                        : qualityOptions[q] + ' 为短边上限，不放大原视频'
                  }
                >
                  {qualityOptions[q]}
                </button>
              ))}
            </div>
          </div>
          <div
            className="plan"
            title={
              plan
                ? plan.reason + ' · ' + planInfo(plan) + (mapped ? ' · 已开启 HDR 到 SDR 映射' : '')
                : ''
            }
          >
            <Gauge />
            <span>
              {plan ? planInfo(plan) : '等待有效的输出设置'}
              {mapped ? ' · HDR → SDR' : ''}
            </span>
          </div>
        </div>
        <div className="switches">
          <div>
            <Repeat2 />
            <span>循环播放</span>
            <Toggle
              label="循环播放"
              checked={config.looped}
              disabled={locked}
              onChange={(looped) => change({ looped })}
            />
          </div>
          <div
            className={audio ? '' : 'muted'}
            title={audio ? '音频随视频一起推送' : '当前视频没有音轨'}
          >
            {audio ? <AudioLines /> : <VolumeX />}
            <span>推送音频</span>
            <Toggle
              label="推送音频"
              checked={config.audio && audio}
              disabled={!audio || locked}
              onChange={(v) => change({ audio: v })}
            />
          </div>
        </div>
      </div>
    </section>
  )
}

const icons = { rtsp: Camera, rtmp: Radio, hls: Globe2, webrtc: Waypoints, srt: Cable }
const detail = { rtsp: 'TCP', rtmp: 'TCP', hls: 'HTTP', webrtc: 'HTTP + UDP', srt: 'UDP' }
const uses = {
  rtsp: '播放器和摄像头接入测试',
  rtmp: '直播拉流测试',
  hls: 'HTTP 播放列表',
  webrtc: '浏览器低延迟预览',
  srt: '带 Stream ID 的 SRT 读取地址',
}

function ProtocolRow({
  p,
  endpoint,
  selected,
  active,
  draft,
  rtspUdp,
  locked,
  toggle,
  notify,
  player,
}: {
  p: Protocol
  endpoint?: Endpoint
  selected: boolean
  active: boolean
  draft: boolean
  rtspUdp: boolean
  locked: boolean
  toggle: () => void
  notify: Notify
  player: () => void
}) {
  const Icon = icons[p]
  const [whep, setWhep] = useState(false)
  const url = (whep ? endpoint?.whep : endpoint?.url) || ''
  const available = draft ? selected : active
  const name = names[p]
  const pending = !draft && active !== selected
  const browser = !!endpoint?.page
  const buttonName = browser ? '在浏览器播放 ' + name : '播放 ' + name
  return (
    <div className={`protocol ${p} ${available ? '' : 'off'}`} data-protocol={p}>
      <div className="protocol-top">
        <div className="protocol-name" title={uses[p]}>
          <Icon />
          {name}
        </div>
        <span className="transport">{p === 'rtsp' && rtspUdp ? 'TCP + UDP' : detail[p]}</span>
        {p === 'webrtc' && (
          <div className="segmented rtc-type">
            <button aria-pressed={!whep} onClick={() => setWhep(false)}>
              网页
            </button>
            <button aria-pressed={whep} onClick={() => setWhep(true)}>
              WHEP
            </button>
          </div>
        )}
        <span className="flex-fill" />
        {pending ? (
          <small className="pending">{selected ? '待开启' : '待关闭'}</small>
        ) : active ? (
          <small className="active-tag">
            <i />
            推流中
          </small>
        ) : !selected ? (
          <small>已关闭</small>
        ) : null}
        <Toggle checked={selected} label={name} disabled={locked} onChange={toggle} />
      </div>
      <div className="address-line">
        <div className="url-box">
          <input
            readOnly
            spellCheck={false}
            aria-label={name + ' 地址'}
            value={url}
            title={url || '等待有效设置'}
            placeholder="等待有效设置"
            onFocus={(e) => e.target.select()}
          />
          <CopyButton
            disabled={!available}
            notify={notify}
            value={url}
            label={'复制' + (whep ? 'WHEP' : name) + '地址'}
          />
        </div>
        <button
          className="play-btn"
          disabled={!active || locked}
          aria-label={buttonName}
          title={!active ? '开始推流后可播放' : browser ? '用默认浏览器打开播放页' : '用内置播放器播放'}
          onClick={player}
        >
          {browser ? <ExternalLink /> : <Play />}
          <span>播放</span>
        </button>
      </div>
    </div>
  )
}

export function OutputPanel({
  switchExternal,
  config,
  change,
  locked,
  status,
  endpoints,
  network,
  notify,
  player,
}: Edit & {
  switchExternal: (value: boolean) => void
  status: Status
  endpoints: Endpoint[]
  network: () => void
  notify: Notify
  player: (p: Protocol) => void
}) {
  const active = status.active
  const current = active || config
  const all = config.enabled.length === protocols.length
  const only = config.enabled.length === 1 && config.enabled[0] === 'rtsp'
  return (
    <section className="panel output-panel" aria-label="输出协议">
      <div className="panel-head">
        <h2>
          <Rss />
          输出协议 <span className="number-tag">{config.enabled.length} / 5</span>
        </h2>
        <span className="flex-fill" />
        <div className="external-access" title="开启后所有网卡均可读取，无需密码。请只分享非敏感视频。">
          <span>允许外部访问</span>
          <Toggle
            label="允许外部访问"
            checked={config.bind !== localIp}
            disabled={locked}
            onChange={switchExternal}
          />
        </div>
        <span className="vline" />
        <button className="text-btn" disabled={locked} onClick={network}>
          <Settings2 />
          端口设置 <ChevronDown />
        </button>
      </div>
      <div className="protocols">
        {protocols.map((p) => {
          const selected = config.enabled.includes(p)
          return (
            <ProtocolRow
              key={p}
              p={p}
              endpoint={endpoints.find((e) => e.protocol === p)}
              active={!!active?.enabled.includes(p)}
              draft={!active}
              selected={selected}
              toggle={() =>
                change({
                  enabled: protocols.filter((v) => (v === p ? !selected : config.enabled.includes(v))),
                })
              }
              locked={locked}
              rtspUdp={current.rtspUdp}
              notify={notify}
              player={() => player(p)}
            />
          )
        })}
      </div>
      <div className="output-foot">
        <div className="segmented quick" role="group" aria-label="快捷协议组合">
          <button
            aria-pressed={all}
            disabled={locked}
            onClick={() => change({ enabled: [...protocols] })}
          >
            {all && <Check />}全部开启
          </button>
          <button aria-pressed={only} disabled={locked} onClick={() => change({ enabled: ['rtsp'] })}>
            {only && <Check />}仅 RTSP
          </button>
        </div>
        <span className="flex-fill" />
        <CopyButton
          label="复制全部地址"
          className="secondary"
          notify={notify}
          value={allUrls(endpoints, current.enabled)}
        >
          复制全部地址
        </CopyButton>
      </div>
    </section>
  )
}
