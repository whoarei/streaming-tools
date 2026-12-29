// Regression: seeking MPEG-TS to the first PTS can skip its first keyframe.
// Verify every decoded picture, not just the progress counter or timebase.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { binary, freePort, launch, report } from './window.mjs'
const ff = promisify(execFile)
const tool = join(dirname(binary), 'resources/bin/ffmpeg.exe')
const run = (...args) =>
  ff(tool, ['-hide_banner', '-nostdin', '-v', 'error', ...args], { timeout: 45000, windowsHide: true })
const count = 150
await mkdir(report, { recursive: true })
const source = join(report, '循环验证 B frames.ts')
await run(
  '-y',
  '-f',
  'lavfi',
  '-i',
  'testsrc2=size=640x360:rate=30',
  '-f',
  'lavfi',
  '-i',
  'anullsrc=r=48000:cl=stereo',
  '-frames:v',
  String(count),
  '-c:v',
  'libx264',
  '-preset',
  'veryfast',
  '-threads:v',
  '3',
  '-profile:v',
  'high',
  '-bf',
  '3',
  '-g',
  '50',
  '-sc_threshold',
  '0',
  '-pix_fmt',
  'yuv420p',
  '-c:a',
  'aac',
  '-t',
  '5',
  '-f',
  'mpegts',
  source,
)
async function decode(args, frames) {
  const { stdout } = await run(
    ...args,
    '-map',
    '0:V:0',
    '-an',
    '-threads',
    '2',
    '-frames:v',
    String(frames),
    '-fps_mode',
    'passthrough',
    '-f',
    'framemd5',
    'pipe:1',
  )
  return stdout
    .split(/\r?\n/)
    .filter((l) => l.startsWith('0,'))
    .map((l) => l.split(',').at(-1).trim())
}
const reference = await decode(['-i', source], count)
assert.equal(reference.length, count)
assert(new Set(reference).size > count * 0.9)
const app = await launch()
const { ipc } = app
try {
  const { defaults } = await ipc('bootstrap')
  const media = await ipc('inspect_source', { path: source })
  assert(media.duration >= 4)
  const config = {
    ...defaults,
    bind: '127.0.0.1',
    allInterfaces: false,
    enabled: ['rtsp'],
    looped: true,
    stream: 'repeat',
  }
  config.ports.rtsp = await freePort()
  const state = await ipc('start', { config })
  assert.equal(state.plan.copy, true)
  const output = await decode(['-rtsp_transport', 'tcp', '-i', state.endpoints[0].url], count * 3 + 2)
  const start = output.indexOf(reference[0])
  assert(start >= 0 && start <= count, '未收到循环起点画面')
  const twoLoops = output.slice(start, start + count * 2)
  assert.equal(twoLoops.length, count * 2)
  for (let i = 0; i < twoLoops.length; i++) {
    assert.equal(twoLoops[i], reference[i % count], '循环帧不匹配 ' + i)
  }
  assert.equal((await ipc('status')).id, state.id)
  await ipc('stop')
  assert.equal((await ipc('status')).active, null)
  console.log('PASS MPEG-TS B 帧直推，连续两次循环的', twoLoops.length, '帧与源逐个匹配')
} finally {
  await ipc('stop').catch(() => {})
  await app.close()
}
