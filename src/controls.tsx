import { useEffect, useRef, useState, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ClipboardCopy,
  Copy,
  Globe2,
  House,
  Network as NetworkIcon,
  RotateCcw,
  ScrollText,
  Settings2,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import {
  copyText,
  enabledPort,
  localIp,
  message,
  names,
  transport,
  validateLocal,
  type Check as Preflight,
  type Conflict,
  type LogEntry,
  type Network,
  type PortKey,
  type Settings,
} from './model'

export type Notify = (msg: string, error?: boolean) => void

export function Toggle({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <i />
    </button>
  )
}

export function CopyButton({
  value,
  label,
  notify,
  children,
  disabled = false,
  className = '',
}: {
  value: string
  label: string
  notify: Notify
  children?: ReactNode
  disabled?: boolean
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const id = setTimeout(() => setCopied(false), 1600)
    return () => clearTimeout(id)
  }, [copied])
  return (
    <button
      className={`copy-btn ${className} ${copied ? 'copied' : ''}`}
      aria-label={label}
      title={label}
      disabled={disabled || !value}
      onClick={async () => {
        try {
          await copyText(value)
          setCopied(true)
          notify(label.replace(/^复制/, '') + '已复制')
        } catch (e) {
          notify(message(e), true)
        }
      }}
    >
      {copied ? <Check size={16} /> : children ? <ClipboardCopy size={16} /> : <Copy size={16} />}
      {children && <span>{copied ? '已复制' : children}</span>}
    </button>
  )
}

export function Modal({
  title,
  icon,
  close,
  children,
  footer,
  className = '',
}: {
  title: string
  icon?: ReactNode
  close: () => void
  children: ReactNode
  footer?: ReactNode
  className?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={className}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === ref.current) {
          const rect = ref.current.getBoundingClientRect()
          if (
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom
          )
            close()
        }
      }}
    >
      <header className="modal-header">
        <h2>
          {icon}
          {title}
        </h2>
        <button className="icon-btn" aria-label="关闭" title="关闭" onClick={close}>
          <X size={19} />
        </button>
      </header>
      <div className="modal-body">{children}</div>
      {footer && <footer className="modal-footer">{footer}</footer>}
    </dialog>
  )
}

function NumberField({
  name,
  value,
  onChange,
  max = 65535,
  min = 1,
  step = 1,
  disabled = false,
}: {
  name: string
  value: number
  onChange: (n: number) => void
  max?: number
  min?: number
  step?: number
  disabled?: boolean
}) {
  return (
    <input
      className="number"
      type="number"
      aria-label={name}
      inputMode="numeric"
      value={value || ''}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onChange={(e) => onChange(Math.max(0, Math.min(999999, Number(e.target.value) || 0)))}
      onFocus={(e) => e.currentTarget.select()}
    />
  )
}

type DialogProps = { config: Settings; save: (s: Settings) => void; close: () => void }

export function NetworkDialog({
  config,
  save,
  close,
  networks,
  defaults,
  refresh,
}: DialogProps & {
  networks: Network[]
  defaults: Settings
  refresh: () => void
}) {
  const [s, set] = useState(config)
  const [check, setCheck] = useState<Conflict[]>([])
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const groups: PortKey[] = ['rtsp', 'rtmp', 'hls', 'srt', 'webrtc', 'ice']
  if (s.rtspUdp) groups.push('rtp', 'rtcp')
  useEffect(() => {
    let current = true
    // A temporarily incomplete stream name must not block network settings.
    const probe = {
      ...s,
      stream: 'live',
      quality: 'source' as const,
      enabled: s.enabled.length ? s.enabled : ['rtsp' as const],
    }
    const invalid = validateLocal(probe)
    setCheck([])
    setError(invalid)
    setChecking(!invalid)
    if (invalid) return
    const timer = setTimeout(() => {
      invoke<Preflight>('preflight', { config: probe })
        .then((c) => {
          if (current) setCheck(c.conflicts)
        })
        .catch((e) => {
          if (current) setError(message(e))
        })
        .finally(() => {
          if (current) setChecking(false)
        })
    }, 150)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [s])
  const changePort = (k: PortKey, v: number) => {
    const ports = { ...s.ports, [k]: v }
    if (k === 'rtp') ports.rtcp = Math.min(v + 1, 65535)
    set({ ...s, ports })
  }
  const reset = () => set({ ...s, ports: { ...defaults.ports }, rtspUdp: defaults.rtspUdp })
  return (
    <Modal
      title="网络与端口"
      icon={<Settings2 />}
      close={close}
      className="net-dialog"
      footer={
        <>
          <button className="text-btn" onClick={reset}>
            <RotateCcw />
            恢复默认端口
          </button>
          <span className="flex-fill" />
          <button className="secondary" onClick={close}>
            取消
          </button>
          <button
            className="primary"
            disabled={checking || !!error || !!check.length}
            onClick={() => save(s)}
          >
            保存设置
          </button>
        </>
      }
    >
      <section>
        <div className="form-heading">
          <h3>访问范围</h3>
          <button className="text-btn" onClick={refresh}>
            <RotateCcw />
            刷新网卡
          </button>
        </div>
        <div className="select-wrap">
          {s.bind === localIp ? <House /> : <NetworkIcon />}
          <select
            aria-label="访问范围"
            value={s.allInterfaces ? 'all' : s.bind}
            onChange={(e) =>
              set({
                ...s,
                allInterfaces: e.target.value === 'all',
                bind: e.target.value === 'all' ? networks[1]?.ip || localIp : e.target.value,
              })
            }
          >
            <option value="all" disabled={networks.length < 2}>
              所有网卡 · 允许外部访问
            </option>
            {networks.map((n) => (
              <option key={n.ip} value={n.ip}>
                {n.ip === localIp ? '仅本机' : '指定网卡 · ' + n.name}　{n.ip}
              </option>
            ))}
            {!networks.some((n) => n.ip === s.bind) && (
              <option value={s.bind} disabled>
                {s.bind} · 网卡不可用
              </option>
            )}
          </select>
          <ChevronDown />
        </div>
        {s.allInterfaces && (
          <div style={{ marginTop: 10 }}>
            <p className="helper">用于生成播放地址的网卡</p>
            <div className="select-wrap">
              <NetworkIcon />
              <select
                aria-label="播放地址网卡"
                value={s.bind}
                onChange={(e) => set({ ...s, bind: e.target.value })}
              >
                {networks
                  .filter((n) => n.ip !== localIp)
                  .map((n) => (
                    <option value={n.ip} key={n.ip}>
                      {n.name}　{n.ip}
                    </option>
                  ))}
              </select>
              <ChevronDown />
            </div>
          </div>
        )}
        {s.bind !== localIp ? (
          <p className="callout warn">
            <AlertTriangle />
            {s.allInterfaces ? '监听所有网卡 (0.0.0.0)。' : '仅监听上方所选网卡。'}
            能连到端口的设备均可免密观看。仅在可信网络使用，重开软件恢复仅本机。
          </p>
        ) : (
          <p className="helper">
            {networks.length > 1
              ? '仅本机上的播放器和程序能使用这些地址。'
              : '当前没有可选的 IPv4 网卡。'}
          </p>
        )}
      </section>
      <section>
        <div className="form-heading">
          <h3>协议端口</h3>
          <span>仅检查已开启的协议</span>
        </div>
        <div className="port-grid">
          {groups.map((k) => (
            <div
              key={k}
              className={`port-field ${!enabledPort(k, s) ? 'muted' : ''} ${check.some((i) => i.field === k) ? 'invalid' : ''}`}
            >
              <span>
                {names[k]}
                <small>{transport[k]}</small>
              </span>
              <NumberField
                name={names[k] + ' 端口'}
                value={s.ports[k]}
                disabled={k === 'rtcp'}
                step={k === 'rtp' ? 2 : 1}
                onChange={(v) => changePort(k, v)}
              />
            </div>
          ))}
        </div>
        <div className="option-row">
          <div>
            <strong>允许 RTSP 使用 UDP</strong>
            <div className="helper">保留 TCP，额外启用一对 RTP / RTCP 端口。</div>
          </div>
          <Toggle
            checked={s.rtspUdp}
            label="允许 RTSP 使用 UDP"
            onChange={(v) => set({ ...s, rtspUdp: v })}
          />
        </div>
        {!!error && (
          <p className="callout warn">
            <AlertTriangle />
            {error}
          </p>
        )}
        {check.map((issue) => (
          <div className="callout warn" key={issue.field}>
            <AlertTriangle />
            <span className="flex-fill">{issue.reason}</span>
            {issue.suggestion && (
              <button onClick={() => changePort(issue.field, issue.suggestion!)}>
                改用 {issue.suggestion}
              </button>
            )}
          </div>
        ))}
        {!error && !checking && !check.length && (
          <p className="check-ok">
            <Check size={15} />
            已启用的端口检查通过
          </p>
        )}
        {checking && <p className="helper">正在检查端口…</p>}
      </section>
    </Modal>
  )
}

export function QualityDialog({ config, save, close }: DialogProps) {
  const [custom, set] = useState(config.custom)
  const next = { ...config, quality: 'custom' as const, custom }
  const error = validateLocal({ ...next, stream: 'live', enabled: ['rtsp'] })
  return (
    <Modal
      title="自定义画质"
      icon={<SlidersHorizontal />}
      close={close}
      className="quality-dialog"
      footer={
        <>
          <button className="secondary" onClick={close}>
            取消
          </button>
          <button className="primary" disabled={!!error} onClick={() => save(next)}>
            使用此画质
          </button>
        </>
      }
    >
      {(
        [
          ['height', '画面短边', 'px', 144, 2160, 2],
          ['bitrate', '目标码率', 'kbps', 128, 40000, 1],
          ['fps', '帧率上限', 'fps', 1, 60, 1],
        ] as const
      ).map(([key, label, unit, min, max, step]) => (
        <div key={key} className="quality-field">
          <div>
            <strong>{label}</strong>
            <span className="helper">
              {min}–{max} {unit}
              {key === 'height' ? '，偶数' : ''}
            </span>
          </div>
          <NumberField
            name={label}
            value={custom[key]}
            min={min}
            max={max}
            step={step}
            onChange={(n) => set({ ...custom, [key]: n })}
          />
        </div>
      ))}
      {error ? (
        <p className="callout warn">
          <AlertTriangle />
          {error}
        </p>
      ) : (
        <p className="callout">
          <Globe2 />
          按原比例缩放，不放大小视频或增加帧率。所有协议共用这组画质。
        </p>
      )}
    </Modal>
  )
}

export function LogDialog({
  close,
  notify,
  version,
}: {
  close: () => void
  notify: Notify
  version: string
}) {
  const [lines, set] = useState<LogEntry[]>([])
  const [frozen, freeze] = useState(false)
  const end = useRef<HTMLDivElement>(null)
  const [err, setError] = useState('')
  useEffect(() => {
    if (frozen) return
    let active = true
    const load = () =>
      invoke<LogEntry[]>('read_logs')
        .then((v) => {
          if (active) set(v)
        })
        .catch((e) => setError(message(e)))
    void load()
    const id = setInterval(load, 1000)
    return () => {
      active = false
      clearInterval(id)
    }
  }, [frozen])
  useEffect(() => {
    if (!frozen) end.current?.scrollIntoView({ block: 'nearest' })
  }, [lines.at(-1)?.time, frozen])
  const time = (line: LogEntry) => new Date(line.time).toLocaleTimeString('zh-CN', { hour12: false })
  const text = lines
    .map((l) => `${time(l)} [${l.source}] ${l.level.toUpperCase()} ${l.message}`)
    .join('\r\n')
  return (
    <Modal
      title="运行日志"
      icon={<ScrollText />}
      close={close}
      className="logs-dialog"
      footer={
        <>
          <span className="helper flex-fill">
            StreamDesk {version} · 最近 {lines.length} 条
          </span>
          <button className="secondary" onClick={() => freeze(!frozen)}>
            {frozen ? '继续刷新' : '暂停刷新'}
          </button>
          <CopyButton className="secondary" label="复制日志" notify={notify} value={text}>
            复制日志
          </CopyButton>
        </>
      }
    >
      <div className="logs">
        {err}
        {lines.map((l, i) => (
          <div key={l.time + '-' + i} className={l.level}>
            <time>{time(l)}</time> <b>{l.source}</b> {l.message}
          </div>
        ))}
        <div ref={end} />
      </div>
    </Modal>
  )
}
