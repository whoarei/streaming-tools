import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Check,
  CircleAlert,
  FileVideo2,
  LoaderCircle,
  Play,
  RadioTower,
  RefreshCw,
  ScrollText,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react'
import { LogDialog, NetworkDialog, QualityDialog } from './controls'
import { OutputPanel, SettingsPanel, SourcePanel } from './panels'
import { Updates } from './Updates'
import {
  clock,
  draftKey,
  localIp,
  message,
  planInfo,
  prefKey,
  preference,
  validateLocal,
  type Bootstrap,
  type Check as Preflight,
  type Media,
  type Protocol,
  type Settings,
  type Status,
} from './model'
import mark from './mark.svg'
import './styles.css'

type Dialog = 'network' | 'logs' | 'quality' | 'updates' | null
type Busy = '' | 'start' | 'stop' | 'load' | 'pick' | 'apply'

async function restore(boot: Bootstrap) {
  if (boot.status.active) return boot.status.active
  try {
    const raw = localStorage.getItem(prefKey)
    if (raw) {
      const config = {
        ...boot.defaults,
        ...JSON.parse(raw),
        bind: localIp,
        allInterfaces: false,
      } as Settings
      if (!validateLocal(config)) {
        await invoke('preflight', { config })
        return config
      }
    }
  } catch {
    /* Ignore corrupt or obsolete preferences. */
  }
  return boot.defaults
}

function App() {
  const [boot, setBoot] = useState<Bootstrap>()
  const [initial, setInitial] = useState<Settings>()
  const [fatal, fail] = useState('')
  useEffect(() => {
    async function init() {
      const result = await invoke<Bootstrap>('bootstrap')
      const config = await restore(result)
      setInitial(config)
      setBoot(result)
    }
    void init().catch((e) => fail(message(e)))
  }, [])
  if (fatal)
    return (
      <div className="startup">
        <CircleAlert />
        <strong>桌面服务连接失败</strong>
        <span>{fatal}</span>
        <button className="secondary" onClick={() => location.reload()}>
          重试
        </button>
      </div>
    )
  if (!boot || !initial)
    return (
      <div className="startup">
        <img src={mark} alt="" />
        正在打开推流台…
      </div>
    )
  return <Studio boot={boot} initial={initial} />
}

function Studio({ boot, initial }: { boot: Bootstrap; initial: Settings }) {
  const [config, configure] = useState<Settings>(initial)
  const [networks, setNetworks] = useState(boot.networks)
  const [media, setMedia] = useState<Media | null>(boot.media)
  const [status, setStatus] = useState<Status>(boot.status)
  const [busy, setBusy] = useState<Busy>('')
  const [modal, setModal] = useState<Dialog>(null)
  const [drop, drag] = useState(false)
  const [error, setError] = useState('')
  const [toast, setToast] = useState<{ msg: string; error: boolean } | null>(null)
  const [preflight, checked] = useState<{ key: string; check?: Preflight; error?: string }>({ key: '' })
  const live = !!status.active
  const pending = !!status.active && draftKey(status.active) !== draftKey(config)
  const locked = !!busy
  const operation = useRef(0)
  const stamp = JSON.stringify([draftKey(config), media?.path, media?.video, media?.fps, status.id])
  const ready = preflight.key === stamp
  const check = ready ? preflight.check : null
  const conflict = check?.conflicts[0]
  const invalid = validateLocal(config) || (ready ? preflight.error : '') || conflict?.reason || ''
  const canStart = !locked && !!media && !!check && !invalid
  const banner = invalid || error
  const notify = (msg: string, error = false) => setToast({ msg, error })
  const close = () => setModal(null)
  function change(delta: Partial<Settings>) {
    configure((c) => ({ ...c, ...delta }))
    setError('')
  }

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), toast.error ? 5400 : 2200)
    return () => clearTimeout(t)
  }, [toast])

  useEffect(() => {
    const invalid = validateLocal(config)
    if (invalid) {
      checked({ key: stamp, error: invalid })
      return
    }
    let current = true
    const t = setTimeout(() => {
      invoke<Preflight>('preflight', { config })
        .then((v) => {
          if (!current) return
          checked({ key: stamp, check: v })
          if (!pending && !v.conflicts.length) {
            try {
              localStorage.setItem(prefKey, preference(config))
            } catch {
              /* Optional storage. */
            }
          }
        })
        .catch((e) => {
          if (current) checked({ key: stamp, error: message(e) })
        })
    }, 100)
    return () => {
      current = false
      clearTimeout(t)
    }
  }, [config, stamp, pending])

  // A port may be released by another app while this window stays open.
  useEffect(() => {
    if (!conflict || locked || modal) return
    const t = setTimeout(() => configure((s) => ({ ...s })), 3500)
    return () => clearTimeout(t)
  }, [conflict, locked, modal])

  async function select(path: string | null, pick = false) {
    if (live || busy) return
    const id = ++operation.current
    try {
      if (pick) {
        setBusy('pick')
        path = await invoke<string | null>('browse_video')
        if (!path) return
      }
      setBusy('load')
      setError('')
      const m = await invoke<Media>('inspect_source', { path })
      if (id === operation.current) {
        setMedia(m)
        setStatus(await invoke<Status>('status'))
        configure((prev) => ({ ...prev }))
      }
    } catch (e) {
      setError(message(e))
    } finally {
      if (id === operation.current) setBusy('')
    }
  }
  const first = useEffectEvent(() => {
    if (!boot.media) void select(null)
  })
  useEffect(() => {
    first()
  }, [])

  const onDrop = useEffectEvent((files: string[]) => {
    if (busy || modal) return
    if (live) {
      notify('请先停止推流，再更换视频。', true)
      return
    }
    if (files.length !== 1) {
      notify('一次请拖入一个视频。', true)
      return
    }
    void select(files[0])
  })
  useEffect(() => {
    const off = getCurrentWebview().onDragDropEvent(({ payload }) => {
      drag(payload.type === 'enter' || payload.type === 'over')
      if (payload.type === 'drop') onDrop(payload.paths)
    })
    off.catch((e) => notify('拖放不可用，请点击选择视频。' + message(e), true))
    return () => {
      void off.then((f) => f()).catch(() => {})
    }
  }, [])

  // Do not let a stale poll overwrite the result of a more recent stop/start.
  useEffect(() => {
    if (!status.id || locked) return
    let current = true
    const id = operation.current
    let waiting = false
    const tick = async () => {
      if (waiting) return
      waiting = true
      try {
        const s = await invoke<Status>('status')
        if (!current || id !== operation.current) return
        setStatus(s)
        if (s.error) setError(s.error)
        if (s.ended) notify('视频已播完，推流已自动停止。')
      } catch (e) {
        if (current) setError(message(e))
      } finally {
        waiting = false
      }
    }
    const timer = setInterval(tick, 500)
    return () => {
      current = false
      clearInterval(timer)
    }
  }, [status.id, locked])

  async function toggle(action: 'start' | 'stop' | 'apply') {
    if (locked || (action !== 'stop' && !canStart)) return
    ++operation.current
    setBusy(action)
    setError('')
    try {
      const s =
        action === 'stop' ? await invoke<Status>('stop') : await invoke<Status>('start', { config })
      setStatus(s)
      if (action === 'apply') notify('设置已生效，请让播放器重新连接。')
      if (action === 'stop') notify('已停止推流，端口已释放。')
    } catch (e) {
      setError(message(e))
      setStatus(await invoke<Status>('status'))
      configure((prev) => ({ ...prev }))
    } finally {
      setBusy('')
    }
  }
  const refresh = () =>
    invoke<Bootstrap>('bootstrap')
      .then((b) => setNetworks(b.networks))
      .catch((e) => setError(message(e)))
  const openNetwork = () => {
    void refresh()
    setModal('network')
  }
  const save = (s: Settings) => {
    configure(s)
    setError('')
    close()
  }
  const play = (protocol: Protocol) =>
    void invoke('open_player', { protocol }).catch((e) => setError(message(e)))
  const manual = () => void invoke('open_manual').catch((e) => setError(message(e)))
  const state =
    busy === 'start'
      ? '正在启动'
      : busy === 'stop'
        ? '正在停止'
        : busy === 'apply'
          ? '正在切换'
          : busy === 'load'
            ? '读取视频'
            : live
              ? '推流中'
              : status.ended
                ? '已播完'
                : '未推流'
  const label = busy === 'start' ? '启动中' : busy === 'stop' ? '停止中' : live ? '停止推流' : '开始推流'
  const working = ['start', 'stop', 'apply'].includes(busy)
  const plan = live && !pending ? status.plan : check?.plan || null
  const flow = status.progress
  return (
    <>
      <header className="app-header">
        <div className="wrap topbar">
          <div className="brand">
            <img src={mark} alt="" />
            <h1>流光推流台</h1>
            <span>StreamDesk</span>
          </div>
          <span className="vline" />
          <div className={`status ${live ? 'online' : ''}`} role="status">
            <i />
            {state}
            {live && <time>{clock(status.elapsed, true)}</time>}
          </div>
          <span className="flex-fill" />
          <nav>
            <Updates
              version={boot.version}
              portable={boot.portable}
              live={live}
              locked={locked}
              show={modal === 'updates'}
              open={() => setModal('updates')}
              close={close}
              notify={notify}
            />
            <button className="text-btn" onClick={() => setModal('logs')}>
              <ScrollText />
              运行日志
            </button>
            <button className="text-btn" onClick={manual}>
              <BookOpen />
              使用手册
            </button>
          </nav>
          <button
            className={`action ${live ? 'stop' : 'primary'}`}
            disabled={live ? locked : !canStart}
            title={live ? '停止所有协议并释放端口' : invalid || '开始向本地媒体服务推流'}
            onClick={() => toggle(live ? 'stop' : 'start')}
          >
            {working ? (
              <LoaderCircle className="spin" />
            ) : live ? (
              <Square fill="currentColor" />
            ) : (
              <Play fill="currentColor" />
            )}
            {label}
          </button>
        </div>
      </header>
      <main className="wrap">
        {banner && (
          <div className="banner error" role="alert">
            <AlertTriangle />
            <span className="flex-fill">{banner}</span>
            {conflict && <button onClick={openNetwork}>修改端口</button>}
            {!invalid && (
              <>
                <button onClick={() => setModal('logs')}>查看日志</button>
                <button aria-label="关闭提示" onClick={() => setError('')}>
                  <X />
                </button>
              </>
            )}
          </div>
        )}
        <div className="dashboard">
          <div className="left">
            <SourcePanel
              media={media}
              status={status}
              busy={busy}
              choose={() => void select(null, true)}
              sample={() => void select(null)}
            />
            <SettingsPanel
              config={config}
              media={media}
              change={change}
              plan={plan}
              locked={locked}
              customize={() => setModal('quality')}
            />
          </div>
          <OutputPanel
            config={config}
            switchExternal={async (v) => {
              if (!v) {
                change({ bind: localIp, allInterfaces: false })
                return
              }
              try {
                const { networks: list } = await invoke<Bootstrap>('bootstrap')
                setNetworks(list)
                const first = list.find((n) => n.ip !== localIp)
                if (!first) {
                  setError('未找到可用网卡，请连接网络后重试。')
                  return
                }
                change({ bind: first.ip, allInterfaces: true })
                notify('已选择所有网卡，能连接到端口的设备均可观看。可在端口设置中指定网卡。', true)
              } catch (e) {
                setError(message(e))
              }
            }}
            change={change}
            status={status}
            endpoints={live ? status.endpoints : check?.endpoints || []}
            network={openNetwork}
            locked={locked}
            player={play}
            notify={notify}
          />
        </div>
        {pending ? (
          <div className="banner pending" role="status">
            <RefreshCw />
            <span className="flex-fill">地址仍为当前推流。应用后从头播放，客户端可能需要重连。</span>
            <button disabled={locked} onClick={() => save(status.active!)}>
              撤销
            </button>
            <button className="primary" disabled={!canStart} onClick={() => toggle('apply')}>
              应用并重启
            </button>
          </div>
        ) : (
          <footer className="foot">
            {live ? (
              <>
                <Activity />
                <span title={status.plan ? planInfo(status.plan) : ''}>
                  已输出 {flow.frames.toLocaleString()} 帧
                </span>
                <span className="dot" /> <span>{flow.fps.toFixed(1)} fps</span>
                <span className="dot" />
                <span
                  className={flow.speed > 0 && flow.speed < 0.9 && status.elapsed > 5 ? 'warn-text' : ''}
                >
                  {flow.speed.toFixed(2)}× 实时速度
                </span>
              </>
            ) : (
              <>
                <FileVideo2 />
                <span>拖入一个视频文件即可更换视频源</span>
              </>
            )}
            <span className="flex-fill" />
            {(status.active || config).bind === localIp ? (
              <>
                <ShieldCheck />
                仅本机访问
              </>
            ) : (
              <>
                <RadioTower />
                {(status.active || config).allInterfaces ? '所有网卡 · 免密读取' : '指定网卡 · 免密读取'}
              </>
            )}
            <span className="dot" />
            <span className="ip">{(status.active || config).bind}</span>
          </footer>
        )}
      </main>
      {modal === 'network' && (
        <NetworkDialog {...{ config, save, close, networks, refresh }} defaults={boot.defaults} />
      )}
      {modal === 'quality' && <QualityDialog {...{ config, save, close }} />}
      {modal === 'logs' && <LogDialog {...{ close, notify }} version={boot.version} />}
      {drop && !modal && (
        <div className="drop">
          <FileVideo2 />
          {live ? '请先停止推流，再更换视频' : '松开以载入视频文件'}
        </div>
      )}
      {toast && !modal && (
        <div className={`toast ${toast.error ? 'bad' : ''}`} role="status">
          {toast.error ? <CircleAlert /> : <Check />}
          {toast.msg}
        </div>
      )}
    </>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
