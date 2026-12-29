import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'

type Picture = { bitmap: ImageBitmap; seq: number; due: number }

function draw(canvas: HTMLCanvasElement | null, source: ImageBitmap | HTMLCanvasElement, seq: number) {
  if (!canvas) return
  if (canvas.width !== source.width) canvas.width = source.width
  if (canvas.height !== source.height) canvas.height = source.height
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('无法显示监看画面')
  ctx.drawImage(source, 0, 0)
  canvas.dataset.frame = String(seq)
}

// Keep the decoder and UI independent. A single request may be in flight.
// Drop old pictures instead of replaying an accumulated backlog after a stall.
export function useLivePreview(id: string | null, paused: boolean, fps: number, large: boolean) {
  const screen = useRef<HTMLCanvasElement>(null)
  const full = useRef<HTMLCanvasElement>(null)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (large && ready && screen.current)
      draw(full.current, screen.current, Number(screen.current.dataset.frame))
  }, [large, ready])
  useEffect(() => {
    if (!id || paused) return
    const waiting: Picture[] = []
    let seq = 0,
      active = true,
      displayed = false,
      tick = 0,
      next = 0,
      lastPaint = performance.now()
    let retry: ReturnType<typeof setTimeout>
    const period = 1000 / Math.min(60, fps || 30)
    const lookahead = Math.min(65, period * 2.5)
    const release = () => {
      while (waiting.length) waiting.shift()!.bitmap.close()
    }
    const refresh = () => {
      if (!active) return
      lastPaint = performance.now()
      while (waiting.length > 1 && waiting[1].due <= lastPaint) waiting.shift()!.bitmap.close()
      const first = waiting[0]
      if (first && first.due <= lastPaint) {
        waiting.shift()
        try {
          draw(screen.current, first.bitmap, first.seq)
          draw(full.current, first.bitmap, first.seq)
          if (!displayed) {
            setError('')
            setReady(true)
            displayed = true
          }
        } catch {
          setError('预览暂时不可用，可用右侧地址播放')
        } finally {
          first.bitmap.close()
        }
      }
      tick = requestAnimationFrame(refresh)
    }
    let since = performance.now()
    async function read() {
      while (active) {
        if (document.visibilityState !== 'visible' || performance.now() - lastPaint > 300) {
          release()
          seq = 0
          since = performance.now()
          retry = setTimeout(read, 200)
          return
        }
        try {
          const data = await invoke<ArrayBuffer>('preview', { id, seq })
          if (!active) return
          if (data.byteLength <= 8) {
            // The session may have just ended while its last UI state is still visible.
            if (data.byteLength === 0) await new Promise((resolve) => setTimeout(resolve, 15))
            if (!active) return
            if (performance.now() - since > 10000) {
              setError('等待关键帧，可用右侧地址单独播放')
              displayed = false
            }
            continue
          }
          const number = Number(new DataView(data).getBigUint64(0, true))
          const blob = new Blob([new Uint8Array(data, 8)], { type: 'image/jpeg' })
          const bitmap = await createImageBitmap(blob)
          if (!active) {
            bitmap.close()
            return
          }
          const now = performance.now()
          since = now
          next += (number - seq) * period
          if (!seq || number <= seq || next < now - 30 || next > now + lookahead + 65)
            next = now + lookahead
          seq = number
          if (waiting.length >= 7) waiting.shift()!.bitmap.close()
          waiting.push({ bitmap, seq, due: next })
        } catch {
          if (active) {
            setError('预览暂时不可用，可用右侧地址播放')
            displayed = false
            retry = setTimeout(read, 1000)
          }
          return
        }
      }
    }
    tick = requestAnimationFrame(refresh)
    void read()
    return () => {
      active = false
      cancelAnimationFrame(tick)
      clearTimeout(retry)
      release()
    }
  }, [id, paused, fps])
  return { screen, full, ready, error }
}
