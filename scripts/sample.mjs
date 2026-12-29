// Rebuild the silent, seamless test clip entirely offline. The scenery,
// ripples, birds and sail are drawn from geometry, with no source footage.
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  const page = await browser.newPage()
  await page.evaluate(() => {
    const W = 1280,
      H = 720,
      horizon = 423,
      tau = Math.PI * 2
    let seed = 46228
    const rnd = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296
    const make = () => {
      const canvas = document.createElement('canvas')
      canvas.width = W
      canvas.height = H
      return canvas.getContext('2d', { alpha: false, willReadFrequently: true })
    }
    const still = make(),
      out = make()
    let c = still
    function shape(fill, points) {
      c.beginPath()
      points.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)))
      c.closePath()
      c.fillStyle = fill
      c.fill()
    }
    function grad(top, bottom, colors) {
      const g = c.createLinearGradient(0, top, 0, bottom)
      colors.forEach(([p, color]) => g.addColorStop(p, color))
      return g
    }
    function disc(x, y, r, color) {
      c.fillStyle = color
      c.beginPath()
      c.arc(x, y, r, 0, tau)
      c.fill()
    }
    function glow(x, y, r, color) {
      const g = c.createRadialGradient(x, y, 0, x, y, r)
      g.addColorStop(0, color)
      g.addColorStop(1, 'rgba(255,133,102,0)')
      c.fillStyle = g
      c.fillRect(x - r, y - r, r * 2, r * 2)
    }
    const sky = grad(0, horizon, [
      [0, '#35529e'],
      [0.25, '#9581c8'],
      [0.52, '#ef93a7'],
      [0.74, '#ffb189'],
      [1, '#ffe0ad'],
    ])
    c.fillStyle = sky
    c.fillRect(0, 0, W, H)
    const sx = 787,
      sy = 245
    glow(sx, sy, 460, '#ffc784')
    for (let i = 0; i < 95; i++) {
      const x = rnd() * W,
        y = rnd() * 145
      disc(x, y, rnd() * 0.9 + 0.4, '#ffffff66')
    }
    for (let i = 0; i < 32; i++) {
      const x = rnd() * W,
        y = 90 + rnd() * 185,
        w = rnd() * 130 + 12
      for (let j = 0; j < 13; j++) {
        c.fillStyle = i % 2 ? '#ffddd318' : '#ffac9f28'
        c.beginPath()
        c.ellipse(x + rnd() * w, y - rnd() * 6, rnd() * w, rnd() * 2 + 0.2, -0.04, 0, tau)
        c.fill()
      }
    }
    glow(sx, sy, 135, '#ffe38d')
    disc(sx, sy, 62, '#fff4c6')
    // Split hand-placed ridges into progressively smaller facets.
    function ridge(points, roughness = 0.12) {
      const out = [points[0]]
      function subdivide([x, y], [x1, y1]) {
        if (x1 - x < 2) {
          out.push([x1, y1])
          return
        }
        const mid = [(x + x1) / 2, (y + y1) / 2 + (rnd() - 0.5) * roughness * (x1 - x)]
        subdivide([x, y], mid)
        subdivide(mid, [x1, y1])
      }
      for (let i = 1; i < points.length; i++) subdivide(points[i - 1], points[i])
      return out
    }
    function mountains(points, base, lit, shade, snow) {
      const rim = ridge(points, 0.19)
      c.save()
      shape(base, [[0, horizon], ...rim, [W, horizon]])
      c.clip()
      for (let j = 1; j < rim.length; j++) {
        const [x, y] = rim[j - 1],
          [xx, yy] = rim[j]
        const valley = Math.min(horizon, y + 65 + Math.sin(x / 27) * 35)
        const delta = 45 * Math.sin(x / 58) + 72
        if ((yy - y) * (sx - x) > 0) {
          shape(lit, [
            [x, y],
            [xx, yy],
            [xx + delta, valley],
            [x + delta - 3, valley - 3],
          ])
        } else if (rnd() < 0.34) {
          shape(shade, [
            [x, y],
            [xx, yy],
            [x - delta * 0.45, valley],
          ])
        }
        if (snow && y < 229 + Math.sin(x / 35) * 13) {
          const len = Math.abs(234 - y) * (0.2 + rnd() * 0.9)
          shape(yy > y == x < sx ? '#ffe1d3bb' : '#c1bce542', [
            [x, y],
            [xx, yy],
            [x + len * 0.77, y + len],
          ])
        }
      }
      c.restore()
    }
    mountains(
      [
        [0, 196],
        [198, 270],
        [252, 229],
        [386, 316],
        [449, 286],
        [508, 249],
        [615, 305],
        [682, 271],
        [742, 318],
        [811, 299],
        [850, 307],
        [950, 237],
        [1033, 268],
        [1206, 206],
        [1280, 232],
      ],
      '#d47f9b',
      '#ffb59833',
      '#994f9111',
    )
    mountains(
      [
        [0, 161],
        [83, 209],
        [165, 86],
        [209, 141],
        [247, 108],
        [298, 178],
        [333, 166],
        [464, 314],
        [501, 302],
        [584, 346],
        [665, 316],
        [735, 365],
        [883, 316],
        [998, 198],
        [1024, 235],
        [1151, 93],
        [1245, 222],
        [1280, 217],
      ],
      grad(95, horizon, [
        [0, '#454b93'],
        [0.53, '#765696'],
        [1, '#f59b9c'],
      ]),
      '#ffb29155',
      '#42338129',
      true,
    )
    mountains(
      [
        [0, 239],
        [86, 260],
        [138, 220],
        [196, 280],
        [311, 250],
        [398, 326],
        [445, 321],
        [572, 373],
        [665, 367],
        [722, 394],
        [928, 341],
        [1025, 259],
        [1070, 309],
        [1217, 218],
        [1280, 254],
      ],
      grad(191, horizon, [
        [0, '#353579'],
        [1, '#b16e9c'],
      ]),
      '#e08ca329',
      '#11185026',
    )
    function tree(x, y, h, color) {
      const w = h * (0.1 + rnd() * 0.13)
      c.fillStyle = color
      c.fillRect(x - h * 0.01, y - h * 0.9, h * 0.02, h * 0.92)
      const pts = [[x, y - h]]
      for (let side of [1, -1]) {
        for (let i = 0; i <= 8; i++) {
          const k = side > 0 ? i : 8 - i,
            d = k / 10 + 0.1
          const tip = [x + side * w * d * (0.76 + rnd() * 0.45), y - h * (0.92 - d)]
          const inner = [x + side * w * d * 0.42, y - h * (1.01 - d)]
          pts.push(...(side === 1 ? [inner, tip] : [tip, inner]))
        }
        if (side === 1) pts.push([x, y])
      }
      shape(color, pts)
    }
    function forest(points, color, scale) {
      const rim = ridge(points, 0.11)
      shape(color, [[0, horizon], ...rim, [W, horizon]])
      for (const [x, y] of rim) {
        tree(x, y + 4, Math.pow(rnd(), 3) * scale * (0.14 + Math.abs(x - 720) / 640) + 5, color)
      }
    }
    forest(
      [
        [0, 267],
        [180, 314],
        [254, 304],
        [386, 369],
        [494, 387],
        [627, 420],
        [819, 415],
        [961, 378],
        [1131, 330],
        [1280, 263],
      ],
      '#514784',
      23,
    )
    forest(
      [
        [0, 312],
        [98, 314],
        [224, 373],
        [341, 391],
        [495, 416],
        [580, 423],
        [947, 423],
        [1098, 388],
        [1280, 353],
      ],
      '#292960',
      55,
    )
    forest(
      [
        [0, 376],
        [162, 397],
        [222, 415],
        [332, 422],
        [1021, 423],
        [1202, 392],
        [1280, 378],
      ],
      '#171d49',
      77,
    )
    glow(sx, horizon - 38, 243, '#ffa76855')
    c.fillStyle = '#fcb9a990'
    c.fillRect(0, horizon - 1, W, 2)
    const water = grad(horizon, H, [
      [0, '#ffb195aa'],
      [0.32, '#ad6da973'],
      [1, '#142458ea'],
    ])
    const sparkles = Array.from({ length: 290 }, () => [rnd(), rnd(), rnd(), rnd()])
    const shore = Array.from({ length: 80 }, () => [rnd() * 184, rnd() * 20, 50 + rnd() * 210])
    c = out
    window.paint = (t) => {
      const a = t * tau
      c.drawImage(still.canvas, 0, 0)
      for (let k = 0; k < H - horizon; k++) {
        const d = k / (H - horizon),
          ripple = Math.sin(k * 0.94 + a * 3) + Math.sin(k * 1.67 - a * 4) + Math.cos(k * 0.39 + a * 2)
        const off = Math.round((d + 0.04) * ripple * 9)
        c.drawImage(
          still.canvas,
          0,
          horizon - 1 - Math.max(0, k + off),
          W,
          1,
          -8 + off / 3,
          horizon + k,
          W + 16,
          1,
        )
      }
      c.fillStyle = water
      c.fillRect(0, horizon, W, H - horizon)
      for (const [x, y, s, z] of sparkles) {
        const py = horizon + y * y * 292,
          dx = (x - 0.5) * (120 + y * 60)
        c.fillStyle =
          'rgba(255,226,158,' + (0.55 + 0.32 * Math.sin(a * 4 + z * 22)) * (1 - y * 0.86) + ')'
        c.fillRect(
          sx + dx + Math.sin(a * 2 + s * 25) * 8,
          py,
          3 + Math.sin(z * 32 + a * 2) * 3 + s * y * 50,
          0.7 + 2 * y,
        )
      }
      // Periodic motion, including a drifting sail and a flock crossing the sun.
      for (let i = 0; i < 7; i++) {
        const x = ((t + 0.27) % 1) * 1640 - 165 - i * 28,
          y = 146 + i * 9 + Math.sin(5 * tau * t + i) * 6
        const v = 4 * Math.sin(a * 18 + i),
          w = 5 + (i % 3) * 2
        c.beginPath()
        c.moveTo(x - w, y - v)
        c.quadraticCurveTo(x - 2, y - 2, x, y + 2)
        c.quadraticCurveTo(x + 3, y - 2, x + w, y - v * 0.81)
        c.strokeStyle = '#37244d'
        c.lineWidth = 2
        c.stroke()
      }
      c.save()
      c.translate(611 + Math.cos(a) * 42, 527 + Math.sin(a * 4) * 2)
      c.rotate(0.036 * Math.sin(a * 3))
      shape('#212550', [
        [-41, -3],
        [38, -3],
        [25, 9],
        [-31, 9],
      ])
      shape('#201e45', [
        [-5, -91],
        [-2, -91],
        [-2, 1],
        [-5, 1],
      ])
      shape('#ffedd0', [
        [1, -84],
        [35, -10],
        [1, -10],
      ])
      shape('#ff9579', [
        [-9, -70],
        [-9, -11],
        [-33, -11],
      ])
      shape('#ff584f', [
        [-5, -90],
        [-23, -86 + Math.sin(a * 7) * 2],
        [-5, -82],
      ])
      for (let i = 0; i < 19; i++) {
        c.fillStyle = i < 4 ? '#211e4788' : '#ffe7ce63'
        c.fillRect(Math.sin(i * 4 + a * 5) * 5 - 31 + i * 1.5, 10 + i * 4, 68 - i * 3.5, 2)
      }
      c.restore()
      shape('#101837', [
        [0, 578],
        [194, 660],
        [379, 700],
        [403, 720],
        [0, 720],
      ])
      shape('#0c1535', [
        [987, 720],
        [1280, 599],
        [1280, 720],
      ])
      seed = 123
      for (const [x, y, h] of shore) {
        tree(x - 18, 616 + x * 0.4 + y, h * (1 - x / 220), '#101837')
        tree(1300 - x, 649 + x * 0.4 + y, h * (1 - x / 250), '#0c1535')
      }
      return c.canvas.toDataURL('image/jpeg', 0.94).split(',')[1]
    }
  })
  await mkdir('media', { recursive: true })
  const ff = spawn(
    resolve('src-tauri/resources/bin/ffmpeg.exe'),
    [
      '-v',
      'error',
      '-y',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      '-framerate',
      '25',
      '-i',
      'pipe:0',
      '-vf',
      'scale=in_range=full:out_range=tv:out_color_matrix=bt709,format=yuv420p',
      '-color_range',
      'tv',
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-pix_fmt',
      'yuv420p',
      '-c:v',
      'libx264',
      '-profile:v',
      'baseline',
      '-crf',
      '19',
      '-preset',
      'medium',
      '-g',
      '25',
      '-sc_threshold',
      '0',
      '-bf',
      '0',
      '-threads',
      '5',
      '-movflags',
      '+faststart',
      'media/sample.mp4',
    ],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'] },
  )
  const closed = once(ff, 'close')
  for (let i = 0; i < 300; i++) {
    const frame = Buffer.from(await page.evaluate((i) => window.paint(i / 300), i), 'base64')
    if (i === 20) await writeFile('artifacts/sample.jpg', frame)
    if (!ff.stdin.write(frame)) await once(ff.stdin, 'drain')
  }
  ff.stdin.end()
  const [code] = await closed
  if (code) throw new Error('测试视频编码失败 (' + code + ')')
} finally {
  await browser.close()
}
