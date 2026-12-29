import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, rename } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export async function digest(file) {
  const h = createHash('sha256')
  for await (const data of createReadStream(file)) h.update(data)
  return h.digest('hex')
}

// Prefer a verified local cache, then the snapshots shipped with source ZIPs.
export async function archive({ file, url, sha256 }) {
  const dest = join(root, 'artifacts/cache', file)
  if (!existsSync(dest)) {
    const bundled = join(root, 'upstream', file)
    const pending = dest + '.download'
    if (existsSync(bundled)) await copyFile(bundled, pending)
    else
      execFileSync(
        'curl.exe',
        [
          '--fail',
          '--location',
          '--show-error',
          '--silent',
          '--retry',
          '3',
          '--max-time',
          '600',
          '--proto',
          '=https',
          '--output',
          pending,
          url,
        ],
        { cwd: root, windowsHide: true, stdio: 'inherit' },
      )
    if ((await digest(pending)) !== sha256) throw Error('归档校验不符 ' + file)
    await rename(pending, dest)
  }
  if ((await digest(dest)) !== sha256) throw Error('缓存校验不符，请移走后重试 ' + dest)
  return dest
}
