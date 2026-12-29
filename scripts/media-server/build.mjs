import { execFileSync } from 'node:child_process'
import { copyFile, readFile, readdir, writeFile, mkdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { strict as assert } from 'node:assert'

export const serverVersion = 'v1.23.0-streamdesk.2'
export const goVersion = 'go1.27.5'
export const serverAssets = [
  {
    id: 'mediamtx',
    file: 'mediamtx-v1.23.0.tar.gz',
    url: 'https://codeload.github.com/bluenviron/mediamtx/tar.gz/refs/tags/v1.23.0',
    sha256: 'acaf06c3cbf67f4b388c047f4a77233de4f09cb65891e386a6b430a03688efa1',
  },
  {
    id: 'hls.js',
    file: 'hls.js-v1.7.5-release.zip',
    url: 'https://github.com/video-dev/hls.js/releases/download/v1.7.5/release.zip',
    sha256: 'd5449bfa250cd8d31ae9e64cc1f15f70a963aaf6c0b1a8018477c6bdacf22a65',
  },
  {
    id: 'mediamtx-ui',
    file: 'mediamtx-ui-v1.0.1.tar.gz',
    url: 'https://github.com/bluenviron/mediamtx-ui/releases/download/v1.0.1/mediamtx-ui.tar.gz',
    sha256: '305c7dd634aa176333a033baa7e13f8f9a853fc4b02a3f9e422ae150ddbb8ab3',
  },
  {
    id: 'gosrt',
    file: 'gosrt-e88101f1e96e.zip',
    url: 'https://proxy.golang.org/github.com/datarhei/gosrt/@v/v0.13.1-0.20261215080708-e88101f1e96e.zip',
    sha256: '3a964bdf5121f66e23328ec405bf877596095d682b8a509f9e065ab6c9b803ea',
  },
]

const read = async (path) => (await readFile(path, 'utf8')).replaceAll('\r\n', '\n')
const srtSource = 'd4fae046023ef673e4f579dd067ab63fbd965e246f92c940ffd3a2864cb61060'

async function applyQueueFix(root, vendor, digest) {
  // Patch only the private vendor copy. Never modify a shared Go cache.
  const pkg = join(vendor, 'github.com/datarhei/gosrt')
  const conn = join(pkg, 'connection.go')
  assert.equal(await digest(conn), srtSource, 'Unexpected gosrt revision')
  const src = await read(conn)
  const begin = src.indexOf('\t\t// Non-blocking write to the write queue\n')
  const end = src.indexOf('\n\t\tif c.writeBuffer.Len() == 0 {', begin)
  assert(begin > 0 && end > begin && src.slice(begin, end).includes('case c.writeQueue <- p:'))
  const replacement = [
    '\t\tif err := c.streamdeskEnqueue(p); err != nil {',
    '\t\t\tp.Decommission()',
    '\t\t\treturn 0, err',
    '\t\t}',
    '',
  ].join('\n')
  await writeFile(conn, src.slice(0, begin) + replacement + src.slice(end))
  for (const file of ['streamdesk_queue.go', 'streamdesk_queue_test.go']) {
    await copyFile(join(root, 'scripts/media-server', file), join(pkg, file))
  }
}

async function applyFileClock(root, cwd, digest) {
  const pkg = join(cwd, 'internal/servers/rtsp')
  const file = join(pkg, 'session.go')
  assert.equal(
    await digest(file),
    'f0c8f89136c23125169d7486b90f9c1c10d60e62cf19639783a01b3106eded8d',
    'Unexpected RTSP session source',
  )
  const src = await read(file)
  const init = src.indexOf('\trtsp.ToStream(\n')
  const end = src.indexOf('\n\n\ts.path = res.Path', init)
  assert(init > 0 && end > init)
  const patched = (
    src.slice(0, init) +
    '\tif !s.startFileClock(res.SubStream) {\n' +
    src
      .slice(init, end)
      .split('\n')
      .map((line) => '\t' + line)
      .join('\n') +
    '\n\t}' +
    src.slice(end)
  )
    .replace('type session struct {', 'type session struct {\n\tfileClock *fileClock')
    .replace(
      'func (s *session) onClose(err error) {',
      'func (s *session) onClose(err error) {\n\ts.stopFileClock()',
    )
    .replace(
      '\tcase gortsplib.ServerSessionStateRecord:\n\t\ts.path.RemovePublisher(',
      '\tcase gortsplib.ServerSessionStateRecord:\n\t\ts.stopFileClock()\n\t\ts.path.RemovePublisher(',
    )
  assert.equal(patched.split('s.stopFileClock()').length, 3)
  await writeFile(file, patched)
  for (const f of ['streamdesk_clock.go', 'streamdesk_clock_test.go']) {
    await copyFile(join(root, 'scripts/media-server', f), join(pkg, f))
  }
}

async function notices(vendor, goRoot, ui, lic) {
  const files = (await readdir(vendor, { recursive: true, withFileTypes: true }))
    .filter(
      (e) =>
        e.isFile() &&
        /^(licen[sc]e|notice|copying|copyright|unlicense|patents)([-._ ].*)?$/i.test(e.name) &&
        !e.name.endsWith('.go'),
    )
    .map((e) => relative(vendor, join(e.parentPath, e.name)).replaceAll('\\', '/'))
    .sort()
  assert(files.includes('github.com/datarhei/gosrt/LICENSE'))
  const lines = [
    'MediaMTX ' + serverVersion + ' | ' + goVersion + ' | Windows x64',
    'Go | https://go.dev/',
    await read(join(goRoot, 'LICENSE')),
    'MediaMTX UI | https://github.com/bluenviron/mediamtx-ui',
    await read(join(ui, 'build/LICENSE')),
    'Go modules (vendor/modules.txt)',
    await read(join(vendor, 'modules.txt')),
  ]
  for (const file of files) lines.push('----- ' + file + ' -----', await read(join(vendor, file)))
  await writeFile(join(lic, 'MediaMTX-dependencies.txt'), lines.join('\n') + '\n')
}

export async function buildServer({ root, work, bin, lic, archive, digest }) {
  const [mtx, player, uiAsset] = serverAssets
  const cwd = join(work, 'mediamtx-1.23.0')
  const env = {
    ...process.env,
    CGO_ENABLED: '0',
    GOARCH: 'amd64',
    GOOS: 'windows',
    GOAMD64: 'v1',
    GOFLAGS: '',
    GOWORK: 'off',
    GOTOOLCHAIN: goVersion,
    GOMAXPROCS: '5',
  }
  function run(cmd, args, output = false) {
    return execFileSync(cmd, args, {
      cwd: cmd === 'tar.exe' ? root : cwd,
      windowsHide: true,
      timeout: 600000,
      encoding: 'utf8',
      stdio: output ? ['ignore', 'pipe', 'inherit'] : 'inherit',
      env,
    })
  }
  run('tar.exe', ['-xf', await archive(mtx), '-C', work])
  const hls = join(cwd, 'internal/servers/hls')
  const ui = join(cwd, 'internal/ui')
  assert.equal((await read(join(hls, 'hlsjsdownloader/HASH'))).trim(), player.sha256)
  assert.equal((await read(join(ui, 'mtxuidownloader/HASH_MEDIAMTX_UI_TAR_GZ'))).trim(), uiAsset.sha256)
  run('tar.exe', ['-xf', await archive(player), '-C', hls, '--strip-components', '1', 'dist/hls.min.js'])
  await mkdir(join(ui, 'build'))
  run('tar.exe', ['-xf', await archive(uiAsset), '-C', join(ui, 'build')])
  await writeFile(join(cwd, 'internal/core/VERSION'), serverVersion)
  await copyFile(join(cwd, 'LICENSE'), join(lic, 'MediaMTX-MIT.txt'))
  assert.equal(run('go', ['env', 'GOVERSION'], true).trim(), goVersion)
  const goRoot = run('go', ['env', 'GOROOT'], true).trim()
  const mod = join(cwd, 'go.mod'),
    sum = join(cwd, 'go.sum')
  const original = [await digest(mod), await digest(sum)]
  run('go', ['mod', 'vendor'])
  run('go', ['mod', 'verify'])
  assert.deepEqual([await digest(mod), await digest(sum)], original, 'Upstream Go locks changed')
  const vendor = join(cwd, 'vendor')
  await applyQueueFix(root, vendor, digest)
  await applyFileClock(root, cwd, digest)
  await notices(vendor, goRoot, ui, lic)
  run('go', ['test', '-mod=vendor', '-count=1', 'github.com/datarhei/gosrt'])
  run('go', [
    'test',
    '-mod=vendor',
    '-count=1',
    '-run',
    '^TestStreamDeskClock',
    './internal/servers/rtsp',
  ])
  const dest = join(bin, 'mediamtx.exe')
  run('go', [
    'build',
    '-mod=vendor',
    '-buildvcs=false',
    '-trimpath',
    '-ldflags=-s -w -buildid=',
    '-o',
    dest,
    '.',
  ])
}
