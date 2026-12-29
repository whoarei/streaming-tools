import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  ArrowUpCircle,
  CheckCircle2,
  CloudDownload,
  ExternalLink,
  LoaderCircle,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react'
import { Modal, Toggle, type Notify } from './controls'
import { message } from './model'

type Available = { version: string; notes: string }
type Progress = { downloaded: number; total: number | null }
type Phase =
  'initial' | 'checking' | 'latest' | 'found' | 'downloading' | 'ready' | 'installing' | 'failed'
const autoKey = 'streamdesk-auto-update'
const mb = (n: number) => (n / 1048576).toFixed(1) + ' MB'

export function Updates({
  version,
  portable,
  live,
  locked,
  show,
  open,
  close,
  notify,
}: {
  version: string
  portable: boolean
  live: boolean
  locked: boolean
  show: boolean
  open: () => void
  close: () => void
  notify: Notify
}) {
  const [auto, setAuto] = useState(() => {
    try {
      return localStorage.getItem(autoKey) !== 'off'
    } catch {
      return false
    }
  })
  const [phase, setPhase] = useState<Phase>('initial')
  const [next, setNext] = useState<Available | null>(null)
  const [progress, setProgress] = useState<Progress>({ downloaded: 0, total: null })
  const [error, setError] = useState('')
  const active = useRef(false)
  const [time, setTime] = useState('')
  async function check() {
    if (active.current) return
    active.current = true
    setPhase('checking')
    setError('')
    setNext(null)
    try {
      const result = await invoke<Available | null>('check_update')
      setNext(result)
      setPhase(result ? 'found' : 'latest')
      setTime(new Date().toLocaleTimeString('zh-CN', { hour12: false }))
    } catch (e) {
      setPhase('failed')
      setError(message(e))
    } finally {
      active.current = false
    }
  }
  useEffect(() => {
    if (!auto || phase !== 'initial' || import.meta.env.DEV) return
    const timer = setTimeout(() => void check(), 4500)
    return () => clearTimeout(timer)
  }, [auto, phase])
  async function download() {
    if (!next || active.current) return
    active.current = true
    setProgress({ downloaded: 0, total: null })
    setPhase('downloading')
    setError('')
    let off: (() => void) | undefined
    try {
      off = await listen<Progress>('update-progress', (e) => setProgress(e.payload))
      await invoke('download_update', { version: next.version })
      setPhase('ready')
    } catch (e) {
      setPhase('found')
      setError(message(e))
    } finally {
      off?.()
      active.current = false
    }
  }
  async function install() {
    if (!next || live || locked || active.current) return
    active.current = true
    setPhase('installing')
    setError('')
    try {
      await invoke('install_update', { version: next.version })
    } catch (e) {
      setError(message(e))
      setPhase('found')
      active.current = false
    }
  }
  const action = next ? '发现新版本 ' + next.version : '检查更新'
  const checking = phase === 'checking'
  const downloading = phase === 'downloading'
  const ready = phase === 'ready'
  const installing = phase === 'installing'
  const percent = progress.total
    ? Math.min(100, Math.round((progress.downloaded * 100) / progress.total))
    : null
  const body = checking
    ? '正在检查 GitHub 发布版本…'
    : phase === 'latest'
      ? '已是最新版本'
      : installing
        ? '正在安装更新…'
        : ready
          ? '签名与版本验证通过'
          : downloading
            ? percent === 100
              ? '正在验证更新签名…'
              : '正在下载更新…'
            : next
              ? '发现新版本 v' + next.version
              : '暂时无法获取更新'
  return (
    <>
      <button
        className={`text-btn update-link ${next ? 'highlight' : ''}`}
        aria-label={action}
        title={`StreamDesk v${version} · ${action}`}
        onClick={() => {
          open()
          if (phase === 'initial' || phase === 'failed') void check()
        }}
      >
        {downloading ? <LoaderCircle className="spin" /> : <ArrowUpCircle />}
        <span>{ready ? '更新就绪' : downloading ? '下载中' : next ? '有新版本' : '检查更新'}</span>
      </button>
      {show && (
        <Modal
          title="软件更新"
          icon={<ArrowUpCircle />}
          close={() => {
            if (!installing) close()
          }}
          className="update-dialog"
          footer={
            <>
              <button
                className="text-btn"
                onClick={() =>
                  void invoke('open_releases').catch((e) => {
                    close()
                    notify(message(e), true)
                  })
                }
              >
                <ExternalLink />
                GitHub 发布页
              </button>
              <span className="flex-fill" />
              <button className="secondary" disabled={installing} onClick={close}>
                {downloading ? '后台下载' : next ? '稍后' : '关闭窗口'}
              </button>
              {next ? (
                <button
                  className="primary"
                  disabled={installing || downloading || (ready && (live || locked))}
                  onClick={() => void (ready ? install() : download())}
                >
                  {ready ? <ShieldCheck /> : <CloudDownload />}
                  {installing
                    ? '正在安装'
                    : ready
                      ? portable
                        ? '解压并打开新版'
                        : '安装并重启'
                      : downloading
                        ? '下载中'
                        : error
                          ? '重新下载'
                          : '下载更新'}
                </button>
              ) : (
                <button className="primary" disabled={checking} onClick={() => void check()}>
                  {checking ? '检查中' : '重新检查'}
                </button>
              )}
            </>
          }
        >
          <div className="update-state">
            {checking || downloading || installing ? (
              <LoaderCircle className="spin" />
            ) : phase === 'failed' ? (
              <TriangleAlert />
            ) : next && !ready ? (
              <CloudDownload />
            ) : (
              <CheckCircle2 />
            )}
            <div>
              <strong>{body}</strong>
              <div className="helper">
                当前版本 v{version} · {portable ? '免安装版' : '安装版'} {time && ' · ' + time}
              </div>
            </div>
          </div>
          {next?.notes && <div className="release-notes">{next.notes}</div>}
          {downloading && (
            <div className="update-progress">
              <progress value={percent ?? undefined} max="100" />
              <div className="helper">
                {mb(progress.downloaded)}{' '}
                {progress.total ? ` / ${mb(progress.total)} · ${percent}%` : ''}
              </div>
            </div>
          )}
          {error && (
            <p className="callout warn">
              <TriangleAlert />
              {error}
            </p>
          )}
          {next && (
            <p className="helper">
              {portable
                ? '校验后在旁边新建版本目录，保留原目录。下次请从新版目录启动。'
                : '验证通过后，确认安装会关闭程序并启动安装器。'}
            </p>
          )}
          {next && live && (
            <p className="callout warn">
              <TriangleAlert />
              可在推流期间下载。请先手动停止推流，再安装更新。
            </p>
          )}
          <div className="option-row">
            <div>
              <strong>启动时检查更新</strong>
              <p className="helper">只检查版本，下载和安装均需确认。</p>
            </div>
            <Toggle
              label="启动时检查更新"
              checked={auto}
              onChange={(value) => {
                setAuto(value)
                try {
                  localStorage.setItem(autoKey, value ? 'on' : 'off')
                } catch {
                  /* Session preference only. */
                }
              }}
            />
          </div>
          {ready && (
            <button
              className="text-btn"
              onClick={() =>
                void invoke('discard_update')
                  .then(() => {
                    setPhase('found')
                  })
                  .catch((e) => setError(message(e)))
              }
            >
              清除已下载的更新
            </button>
          )}
        </Modal>
      )}
    </>
  )
}
