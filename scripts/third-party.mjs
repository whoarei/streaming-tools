import { execFileSync } from 'node:child_process'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'

export async function createNotices(root, out) {
  const entries = []
  const texts = new Map()
  async function append(pkg, dir, url) {
    const licenseFiles = (await readdir(dir, { withFileTypes: true }))
      .filter(
        (e) =>
          e.isFile() && /^(licen[sc]e|notice|copying|copyright|unlicense)([-._ ].*)?$/i.test(e.name),
      )
      .map((e) => e.name)
      .sort()
    const indices = []
    for (const name of licenseFiles) {
      const content = (await readFile(join(dir, name), 'utf8')).replace(/\r\n/g, '\n').trim()
      if (!content) continue
      if (!texts.has(content)) texts.set(content, texts.size + 1)
      indices.push('#' + texts.get(content))
    }
    if (!indices.length) {
      const extra =
        pkg.name === 'selectors'
          ? 'selectors-MPL-2.0.txt'
          : pkg.name === 'alloc-stdlib'
            ? 'alloc-stdlib-LICENSE.txt'
            : pkg.name.startsWith('webview2-com')
              ? 'webview2-LICENSE.txt'
              : null
      if (extra) indices.push(extra)
    }
    entries.push([pkg.name + ' ' + pkg.version, pkg.license || '', url, indices.join(', ')].join(' | '))
  }
  const rust = JSON.parse(
    execFileSync(
      'cargo',
      [
        'metadata',
        '--locked',
        '--format-version',
        '1',
        '--manifest-path',
        'src-tauri/Cargo.toml',
        '--filter-platform',
        'x86_64-pc-windows-msvc',
      ],
      { cwd: root, windowsHide: true, maxBuffer: 24 * 1024 * 1024, encoding: 'utf8' },
    ),
  )
  for (const pkg of rust.packages.filter((p) => p.source)) {
    await append(
      pkg,
      dirname(pkg.manifest_path),
      'https://crates.io/crates/' + pkg.name + '/' + pkg.version,
    )
  }
  const js = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
  for (const [path, pkg] of Object.entries(js.packages)) {
    if (!path || pkg.dev) continue
    const name = path.split('node_modules/').pop()
    await append(
      { ...pkg, name },
      join(root, path),
      'https://www.npmjs.com/package/' + name + '/v/' + pkg.version,
    )
  }
  const contents = [
    'StreamDesk · 依赖版本与许可文本',
    '本清单包含 Windows x64 构建与运行依赖。相同内容合并列出，编号对应后文。媒体组件另见本目录随附文件。',
    ...entries.sort(),
    '',
    ...[...texts].map(([body, i]) => '\n---------- #' + i + ' ----------\n\n' + body),
  ]
  await writeFile(join(out, 'dependencies.txt'), contents.join('\n') + '\n')
}
