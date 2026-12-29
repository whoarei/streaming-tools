import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  allUrls,
  clock,
  codec,
  draftKey,
  enabledPort,
  localIp,
  planInfo,
  preference,
  protocols,
  rate,
  validateLocal,
} from '../src/model.ts'

function config() {
  return {
    stream: 'live',
    bind: localIp,
    enabled: [...protocols],
    ports: {
      rtsp: 554,
      rtmp: 1935,
      hls: 8888,
      webrtc: 8889,
      srt: 8890,
      ice: 8189,
      rtp: 8000,
      rtcp: 8001,
    },
    looped: true,
    audio: true,
    rtspUdp: false,
    quality: 'source',
    custom: { height: 720, bitrate: 2500, fps: 25 },
  }
}

test('format media rates, time and codecs', () => {
  assert.equal(clock(0), '00:00')
  assert.equal(clock(3602.999), '01:00:02')
  assert.equal(clock(3599, true), '00:59:59')
  assert.equal(clock(24 * 3600), '24:00:00')
  assert.equal(rate(30000 / 1001), '29.97 fps')
  assert.equal(rate(0), '')
  assert.equal(codec('hevc'), 'H.265')
  assert.equal(codec('h264'), 'H.264')
  assert.equal(
    planInfo({
      width: 854,
      height: 480,
      codec: 'H.264',
      fps: 25,
      copy: false,
      aac: true,
      opus: true,
      bitrate: 1000,
    }),
    '854 × 480  ·  25 fps  ·  H.264 转码  ·  1000 kbps  ·  AAC / Opus',
  )
})
test('only copy enabled endpoints, including the WHEP URL', () => {
  const urls = [
    { protocol: 'rtsp', url: 'rtsp://127.0.0.1:554/live' },
    { protocol: 'webrtc', url: 'http://localhost:8889/live/', whep: 'http://localhost:8889/live/whep' },
  ]
  assert.equal(allUrls(urls, ['webrtc']), urls[1].url + '\r\n' + urls[1].whep)
  assert.equal(allUrls(urls, ['rtsp']), urls[0].url)
  assert.equal(allUrls(urls, []), '')
})

test('acceleration selection and the actual runtime encoder stay distinct', () => {
  const s = config()
  assert.equal(draftKey(s), draftKey({ ...s, acceleration: 'auto' }))
  assert.notEqual(draftKey(s), draftKey({ ...s, acceleration: 'intel' }))
  assert.equal(JSON.parse(preference({ ...s, acceleration: 'cpu' })).acceleration, 'cpu')
  const plan = {
    width: 3840,
    height: 2160,
    fps: 60000 / 1001,
    copy: false,
    codec: 'H.264',
    aac: true,
    opus: true,
    bitrate: 40000,
  }
  assert.match(planInfo({ ...plan, engine: 'qsv' }), /59.94 fps.*QSV/)
  assert.match(planInfo({ ...plan, engine: 'vulkanNvenc' }), /NVENC/)
  assert.match(planInfo({ ...plan, engine: 'stagedNvenc' }), /NVENC/)
})
test('bind address is reset but configuration changes are retained', () => {
  const s = config()
  s.bind = '192.168.0.4'
  s.allInterfaces = true
  s.ports.rtsp = 9554
  s.stream = 'hall/cam1'
  const stored = JSON.parse(preference(s))
  assert.equal(stored.bind, localIp)
  assert.equal(stored.allInterfaces, false)
  assert.equal(stored.stream, 'hall/cam1')
  assert.equal(stored.ports.rtsp, 9554)
  assert.equal(s.bind, '192.168.0.4')
})
test('pending changes are independent of JSON or protocol order', () => {
  const a = config(),
    b = config()
  b.enabled.reverse()
  assert.equal(draftKey(a), draftKey(b))
  b.rtspUdp = true
  assert.notEqual(draftKey(a), draftKey(b))
  b.rtspUdp = false
  b.quality = 'custom'
  assert.notEqual(draftKey(a), draftKey(b))
  a.quality = 'custom'
  assert.equal(draftKey(a), draftKey(b))
  b.custom.fps = 30
  assert.notEqual(draftKey(a), draftKey(b))
})
test('validate grouped paths, port pairs and quality bounds', () => {
  const s = config()
  assert.equal(validateLocal(s), '')
  for (const k of ['', 'a?x', 'folder/', '../abc', 'all', 'all_others', 'bad name', 'a'.repeat(65)]) {
    assert(validateLocal({ ...s, stream: k }))
  }
  assert.equal(validateLocal({ ...s, stream: 'area-1/cam_2' }), '')
  assert(validateLocal({ ...s, enabled: [] }))
  assert(validateLocal({ ...s, ports: { ...s.ports, hls: 65536 } }))
  assert(validateLocal({ ...s, rtspUdp: true, ports: { ...s.ports, rtp: 8881, rtcp: 8882 } }))
  assert(!enabledPort('rtp', s))
  assert(enabledPort('rtp', { ...s, rtspUdp: true }))
  assert(!enabledPort('ice', { ...s, enabled: ['hls'] }))
  for (const delta of [{ height: 721 }, { fps: 61 }, { bitrate: 99 }, { height: 0 }, { fps: -1 }])
    assert(validateLocal({ ...s, quality: 'custom', custom: { ...s.custom, ...delta } }))
})
