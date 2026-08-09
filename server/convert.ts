import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CONVERTED_EXTS, type ChapterExt } from '../shared/types'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const PYTHON = 'python3'
const SCRIPT = path.resolve(__dirname, 'convert-formats.py')

/** 内存缓存：key = absPath + mtime，value = 转换后文本。 */
const cache = new Map<string, { mtime: number; text: string }>()

/**
 * 若文件为 docx/pdf/epub/html/rtf/odt 格式，调用 Python 转换器提取文本。
 * 结果按 (路径 + mtime) 缓存；mtime 不变则复用。
 * 返回 null 表示无需转换（原生文本格式）或转换失败。
 */
export function convertFormat(absPath: string, ext: ChapterExt, mtime: number): Promise<string | null> {
  if (!CONVERTED_EXTS.has(ext)) return Promise.resolve(null)

  const key = absPath + '@' + mtime
  const cached = cache.get(key)
  if (cached) return Promise.resolve(cached.text)

  return new Promise((resolve) => {
    execFile(PYTHON, [SCRIPT, absPath], {
      maxBuffer: 100 * 1024 * 1024,  // 50 MB 上限
      timeout: 120000,                // 60s 超时
    }, (err, stdout, stderr) => {
      if (err) {
        // 转换失败：返回可读的错误占位，不阻塞阅读流程
        const reason = stderr.trim() || err.message
        const fallback = `[无法读取此文件: ${reason}]\n\n文件路径: ${absPath}`
        cache.set(key, { mtime, text: fallback })
        resolve(fallback)
        return
      }
      const text = stdout || ''
      cache.set(key, { mtime, text })
      resolve(text)
    })
  })
}

/** 清理指定路径的缓存（文件被外部改动后重建时调用）。 */
export function clearConvertCache(absPath?: string): void {
  if (absPath) {
    for (const key of cache.keys()) {
      if (key.startsWith(absPath + '@')) cache.delete(key)
    }
  } else {
    cache.clear()
  }
}
