// Observe the marker packet of each video frame on our own RTSP/TCP stream.
// ffprobe timestamps alone cannot distinguish a smooth clock from a burst.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createConnection } from 'node:net'

export function intervals(times) {
  assert(times.length >= 2, '没有足够的帧用于采样')
  const elapsed = times.at(-1) - times[0]
  const gaps = times
    .slice(1)
    .map((n, i) => n - times[i])
    .sort((a, b) => a - b)
  const round = (n) => Number(n.toFixed(2))
  const p = (q) => round(gaps[Math.floor(gaps.length * q)])
  return {
    frames: times.length,
    fps: round(((times.length - 1) * 1000) / elapsed),
    medianMs: p(0.5),
    p95Ms: p(0.95),
    p99Ms: p(0.99),
    maxMs: round(gaps.at(-1)),
    over100ms: gaps.filter((n) => n > 100).length,
  }
}

export async function observeRtp(url, seconds) {
  const host = new URL(url)
  assert.equal(host.hostname, '127.0.0.1')
  const socket = createConnection({ host: host.hostname, port: Number(host.port) })
  const timer = setTimeout(() => socket.destroy(Error('等待 RTSP 画面超时')), (seconds + 20) * 1000)
  try {
    await once(socket, 'connect')
    socket.setNoDelay(true)
    let session = '',
      seq = 0,
      setup = false,
      keepAlive = 0
    let previousSeq,
      previousStamp,
      ticks = 0,
      missing = 0
    let rest = Buffer.alloc(0)
    const times = []
    const request = (method, target, extra = '') => {
      const sessionHeader = session ? 'Session: ' + session + '\r\n' : ''
      socket.write(
        method + ' ' + target + ' RTSP/1.0\r\nCSeq: ' + ++seq + '\r\n' + sessionHeader + extra + '\r\n',
      )
    }
    request('DESCRIBE', url, 'Accept: application/sdp\r\n')
    for await (const chunk of socket) {
      rest = rest.length ? Buffer.concat([rest, chunk]) : chunk
      while (rest.length >= 4) {
        if (rest[0] !== 36) {
          const end = rest.indexOf('\r\n\r\n')
          if (end < 0) break
          const header = rest.toString('ascii', 0, end)
          assert(header.startsWith('RTSP/1.0 200'), header.slice(0, 64))
          const length = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1] || 0)
          if (rest.length < end + 4 + length) break
          const body = rest.toString('utf8', end + 4, end + 4 + length)
          rest = rest.subarray(end + 4 + length)
          if (!setup) {
            const track = body.split('m=video')[1].match(/^a=control:([^\r\n]+)/m)[1]
            const target = new URL(track, url + '/')
            assert.equal(target.host, host.host)
            setup = true
            request('SETUP', target.toString(), 'Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n')
          } else if (!session) {
            session = header.match(/Session:\s*([^;\r\n]+)/i)[1]
            request('PLAY', url + '/')
            keepAlive = performance.now()
          }
          continue
        }
        const length = rest.readUInt16BE(2),
          channel = rest[1]
        if (rest.length < length + 4) break
        const packet = rest.subarray(4, 4 + length)
        rest = rest.subarray(4 + length)
        if (channel !== 0 || length < 12) continue
        const n = packet.readUInt16BE(2)
        if (previousSeq != null && ((n - previousSeq) & 65535) !== 1) missing++
        previousSeq = n
        if (!(packet[1] & 0x80)) continue
        const now = performance.now(),
          stamp = packet.readUInt32BE(4)
        if (previousStamp != null) ticks += (stamp - previousStamp) | 0
        previousStamp = stamp
        times.push(now)
        if (now - keepAlive > 20000) {
          request('GET_PARAMETER', url + '/')
          keepAlive = now
        }
        if (now - times[0] >= seconds * 1000)
          return {
            ...intervals(times),
            mediaFps: +(((times.length - 1) * 90000) / ticks).toFixed(3),
            sequenceGaps: missing,
          }
      }
    }
    throw Error('RTSP 提前断开')
  } finally {
    clearTimeout(timer)
    socket.destroy()
  }
}
