import { spawnSync, execFile } from 'node:child_process'
import { once } from 'node:events'
import { createSocket } from 'node:dgram'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { binary, launch, report } from './window.mjs'

const run = promisify(execFile)
const bin = join(dirname(binary), 'resources/bin')
const seconds = Number(process.env.STREAM_TEST_SECONDS || 12)
assert(Number.isInteger(seconds) && seconds >= 10 && seconds <= 3600)
await mkdir(report, { recursive: true })
const video = join(report, 'srt-keyframes.mp4')
// Random pixels at a low frame rate make large independent access units.
// This stresses packet bursts without a GPU, personal video or external host.
const generate = spawnSync(
  join(bin, 'ffmpeg.exe'),
  [
    '-nostdin',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'nullsrc=s=1920x1080:r=2,noise=alls=100:allf=t+u:all_seed=19',
    '-frames:v',
    '6',
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-g',
    '1',
    '-threads',
    '3',
    '-pix_fmt',
    'yuv420p',
    '-qp',
    '6',
    video,
  ],
  { windowsHide: true, timeout: 45000, encoding: 'utf8' },
)
assert.equal(generate.status, 0, generate.error?.message || generate.stderr)
async function receive(url) {
  const { stdout, stderr } = await run(
    join(bin, 'ffprobe.exe'),
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-analyzeduration',
      '1000000',
      '-probesize',
      '24000000',
      '-read_intervals',
      '%+' + seconds,
      '-show_packets',
      '-show_entries',
      'packet=pts_time,size',
      '-of',
      'json',
      url,
    ],
    { windowsHide: true, timeout: (seconds + 30) * 1000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
  )
  const { packets } = JSON.parse(stdout)
  // ffprobe may return zero even if an SRT read failed. Verify actual
  // timestamps and received packet sizes, not just the exit code.
  assert(packets?.length >= (seconds - 1) * 2, 'SRT stopped before the requested duration')
  const pts = packets.map((p) => Number(p.pts_time))
  for (let i = 1; i < pts.length; i++)
    assert(Math.abs(pts[i] - pts[i - 1] - 0.5) < 0.002, 'SRT timeline gap')
  const max = Math.max(...packets.map((p) => Number(p.size)))
  assert(max > 1024 * 1316, 'Test frames too small for the burst regression')
  assert.equal(stderr.trim(), '')
  return { frames: pts.length, seconds: pts.at(-1) - pts[0], maxBytes: max }
}

const app = await launch()
try {
  const { defaults } = await app.ipc('bootstrap')
  const s = createSocket('udp4')
  const ready = once(s, 'listening')
  s.bind(0, '127.0.0.1')
  await ready
  defaults.ports.srt = s.address().port
  await new Promise((resolve) => s.close(resolve))
  await app.ipc('inspect_source', { path: video })
  const config = {
    ...defaults,
    bind: '127.0.0.1',
    allInterfaces: false,
    enabled: ['srt'],
    stream: 'srt-stress',
    looped: true,
  }
  const state = await app.ipc('start', { config })
  assert.equal(state.plan.copy, true)
  const { url } = state.endpoints.find((e) => e.protocol === 'srt')
  assert(url.startsWith('srt://127.0.0.1:'))
  const readers = await Promise.allSettled(Array.from({ length: 3 }, () => receive(url)))
  console.log(
    'SRT simultaneous readers',
    readers.map((r) => r.value || r.reason?.message),
  )
  for (const r of readers) if (r.status === 'rejected') throw r.reason
  assert.equal((await app.ipc('status')).id, state.id)
} finally {
  await app.ipc('stop').catch(() => {})
  await app.close()
}
