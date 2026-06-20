import Fastify, { type FastifyInstance } from 'fastify'
import fastifyWebsocket from '@fastify/websocket'
import { stat, readdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { normalizeRoot, isWithinBase } from './paths'
import { loadConfig } from './config'
import { ChapterStore } from './store'
import { readRaw, ConflictError } from './files'
import { startWatcher, SelfWriteGuard } from './watcher'
import { WSHub, snapshotMessage } from './ws'
import { buildTxt, buildMarkdown, buildHtml, buildChapterPreviewHtml, buildEpub } from './export'
import { escapeRegExp, countMatches as countMatchesIn } from '../core/regex'
import { tidyText, type TidyOptions } from '../core/tidy'
import type { AppConfig, SaveRequest } from '../shared/types'

declare module 'fastify' {
  interface FastifyInstance {
    effectiveRoot: string
  }
}

export interface BuildOptions {
  explicitRoot?: string
  configFile: string
  /** 闂佽崵濮崇粈浣规櫠娴犲鍋柛鈩冪☉鐟?/api 濠?/ws 闂傚倸鍊稿ú鐘诲磻閹剧粯鍋ㄦい鏍ュ€濆顔姐亜閹烘挾绠栫紒鍌涘浮婵″爼宕惰閺?x-cv-token 濠?/ Authorization: Bearer / ?token=);闂備焦妞垮鍧楀礉鐎ｎ剝濮虫い鎺戝€甸崑鎾绘偨閸偄娈屽銈忕畱椤兘寮婚崼銉ノ╃憸鎴︻敊婢舵劖鈷戦柡澶嬪灩閹界姵绻涢悡搴ｅⅵ濠?*/
  token?: string
  /** 闂佽崵濮崇粈浣规櫠娴犲鍋柛鈩冪☉鐟?闂備胶鍎甸弲鈺呭窗閺嶎偆绀婄€广儱鎮跨涵鍛杸婵ê鍚嬬紞灞剧箾閹寸偞灏悗娑掓櫊閹囧箻椤旇棄鍓銈嗘閸嬫劗绮旈崸妤佸仩婵鍘ф禍鐗堜繆閻愵剚銇濈€规洘姘ㄩ幑鍕倻濡灝鎯堥梺鑽ゅТ濞层垽宕曢崘瑁佹椽骞忕仦璁虫睏闂佸搫娲ㄩ崑娑㈠极?婵犵數鍋涢張顒勬偡瑜旈、?,闂傚倸鍊搁崯顐㈩嚕閸洦鏁嗘繛鎴炵婵ジ鏌涜椤ㄥ棝鏁嶉弽顓熺厸闁割偅绻勫瓭婵犳鍠氶崰鏍х暦閹惰棄惟闁靛鍎辩欢顓㈡煟鎼达絾鍤€闁哥啿鏅濈槐鐐哄川椤栨粎锛炲銈嗘閵嗏偓闁?*/
  baseDir?: string
}

interface ReplaceBody { find: string; replace: string; useRegex?: boolean; dryRun?: boolean }
interface TidyBody { options?: TidyOptions }

const ASSET_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
}
function assetMime(p: string): string {
  return ASSET_MIME[path.extname(p).toLowerCase()] ?? 'application/octet-stream'
}

const HTML_FILE_RE = /\.html?$/i

async function htmlBaseRoot(root: string): Promise<string> {
  return (await stat(root)).isFile() ? path.dirname(root) : root
}

async function listHtmlFiles(root: string): Promise<{ path: string; name: string }[]> {
  const baseRoot = await htmlBaseRoot(root)
  const result: { path: string; name: string }[] = []
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      const abs = path.join(dir, e.name)
      if (e.isDirectory()) {
        await walk(abs)
      } else if (e.isFile() && HTML_FILE_RE.test(e.name)) {
        const rel = path.relative(baseRoot, abs).split(path.sep).join('/')
        result.push({ path: rel, name: e.name })
      }
    }
  }
  await walk(baseRoot)
  const collator = new Intl.Collator(undefined, { numeric: true })
  return result.sort((a, b) => collator.compare(a.path, b.path))
}

export async function buildApp(opts: BuildOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false })
  await app.register(fastifyWebsocket)

  // Auth guard is opt-in: protect /api and /ws only when a token is configured.
  if (opts.token) {
    const expected = Buffer.from(opts.token)
    // Constant-time comparison avoids leaking token length or byte timing.
    const tokenOk = (got: string | undefined): boolean => {
      if (got == null) return false
      const g = Buffer.from(got)
      return g.length === expected.length && timingSafeEqual(g, expected)
    }
    app.addHook('onRequest', async (req, reply) => {
      const url = req.url
      if (!url.startsWith('/api') && !url.startsWith('/ws')) return
      const auth = req.headers['authorization']
      const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined
      const header = req.headers['x-cv-token']
      const q = (req.query as { token?: string } | undefined)?.token
      const got = (typeof header === 'string' ? header : undefined) ?? bearer ?? q
      if (!tokenOk(got)) return reply.code(401).send({ error: 'unauthorized', message: 'unauthorized' })
    })
  }
  const base = opts.baseDir ? normalizeRoot(opts.baseDir) : null
  /** 婵犵數鍋涢張顒勬偡瑜旈、娆撳醇閵夈儱鍞ㄩ梺璺ㄥ枔婵嘲鐣?闂備礁鎼悧婊勭閿濆鏁?base 闂備礁鎲＄敮妤呮偡閿曞倸妫樺ù锝囧劋閸?闂佽崵濮崇粈浣姐亹閻愪絻濮抽柨鐔哄Т缁€鍡樼箾閸℃ê淇繛璇х稻閹?p 闂?base 闂備礁鎲￠崝鏇㈠箠瀹€鍕劦?*/
  const allowed = (p: string): boolean => !base || isWithinBase(base, p)

  // Server config stays in memory; the browser remembers root/sort/title settings.
  let cfg: AppConfig = await loadConfig(opts.configFile, opts.explicitRoot ?? process.cwd())
  if (opts.explicitRoot) cfg = { ...cfg, root: normalizeRoot(opts.explicitRoot), fixedRoot: true }
  app.decorate('effectiveRoot', cfg.root)
  const store = new ChapterStore(cfg)
  await store.rebuild()

  const guard = new SelfWriteGuard()
  const hub = new WSHub()
  const now = () => Date.now()
  let watcher = startWatcher({ store, cfg, guard, broadcast: (m) => hub.broadcast(m), now })

  app.get('/api/chapters', async () => store.list())

  app.get<{ Params: { id: string } }>('/api/chapters/:id/raw', async (req, reply) => {
    const abs = store.absOf(req.params.id)
    if (!abs) return reply.code(404).send({ error: 'not found', message: 'chapter not found' })
    if (store.isSingleFile()) {
      const [content, s] = await Promise.all([store.readContent(req.params.id), stat(abs)])
      return { content, mtime: s.mtimeMs }
    }
    return readRaw(abs)
  })

  app.put<{ Params: { id: string }; Body: SaveRequest }>('/api/chapters/:id', async (req, reply) => {
    const abs = store.absOf(req.params.id)
    if (!abs) return reply.code(404).send({ error: 'not found', message: 'chapter not found' })
    guard.mark(abs, now())
    try {
      const res = await store.saveChapter(req.params.id, req.body.content, req.body.baseMtime)
      // 闂備礁鎲￠崝鏍偡閵夆晛鐭楅柛鈩冪憿閸嬫捇鎮烽悧鍫熸嫳闂佹悶鍔嶅畝绋跨暦閵夛附鍎熼柍銉ㄦ珪濞呭啫鈹?mark:濠电姰鍨归悥銏ゅ礋椤掑倵鍋撻娴庡綊鎮╅悜妯笺€愰梺鍝ュ枑閹瑰洤鐣峰Δ鍛ㄩ柕澶堝劥椤斿姊洪悡搴℃毐闁逞屽墰閸熷潡宕戦幘婢勬梹鎷呯拠鈩冃?change 濠电偛鐡ㄧ划宀勵敄閸曨偀鏋庨柕蹇嬪灪閺嗘粎绱掔€ｎ偄顕滈棅?saveChapter 闂佽崵鍠愰悷杈╁緤妤ｅ啯鍊靛ù鐘差儏鐟欙箓骞栧ǎ顒€鐏╂い銈呮嚇閺?
      guard.mark(abs, now())
      if (store.isSingleFile()) {
        hub.broadcast({ type: 'reset', chapters: store.list() })
      } else {
        const ev = await store.upsertFile(abs)
        if (ev) hub.broadcast(ev)
      }
      return res
    } catch (e) {
      if (e instanceof ConflictError) return reply.code(409).send({ error: 'conflict', diskMtime: e.diskMtime, message: 'conflict' })
      throw e
    }
  })

  // 缂傚倷鐒﹀缁樻叏閻愵兛绻嗘い鎾跺Х娑撳秹鏌ㄥ☉妯侯仾闁?闂備礁鎼崐鐟邦熆濡偐纾?/ 闂傚倷鐒﹁ぐ鍐矓閹绢喖绠犻柨鐔哄Т鐟?/ 闂備礁鎲＄敮鐐寸箾閳ь剚绻涢崨顓㈠弰濠碘剝鎸冲畷鎺戭煥閸涱厾鍘峰┑鐐村灦閹告挳宕戦幘缁樼厱闁挎柨鎼俊濂告煕閻斿憡宕岀€规洘顨婃俊鐑藉Ψ閵夘喗鐎?mark self-write 闂佽崵濮崇拃锕傚垂閹殿喗顐?
  app.post<{ Body: { title?: string; afterId?: string } }>('/api/chapters', async (req, reply) => {
    const title = (req.body?.title ?? '').trim()
    if (!title) return reply.code(400).send({ error: 'empty_title', message: 'empty title' })
    const abs = await store.createChapter({ title, afterId: req.body?.afterId })
    guard.mark(abs, now())
    await store.rebuild()
    guard.mark(abs, now()) // 闂備礁鎲￠崝鏍偡閵夆晛鐭?+rebuild)闂佽娴烽幊鎾诲嫉椤掑嫬鍨傛慨妯挎硾鐟欙箓骞栫划鍏夊亾閾忣偅鐝?mark,闂佽崵鍠愬ú鏍涘☉妯忕儤绻濋崘鈺€姘﹂梺缁樻煥閸㈡煡鎮￠崒鐐寸厽?change 濠电偛鐡ㄧ划宀勵敄閸曨偀鏋?
    hub.broadcast({ type: 'reset', chapters: store.list() })
    return { ok: true }
  })

  app.put<{ Params: { id: string }; Body: { title?: string } }>('/api/chapters/:id/rename', async (req, reply) => {
    const title = (req.body?.title ?? '').trim()
    if (!title) return reply.code(400).send({ error: 'empty_title', message: 'empty title' })
    if (!store.absOf(req.params.id)) return reply.code(404).send({ error: 'not found', message: 'chapter not found' })
    const oldAbs = store.absOf(req.params.id)!
    const newAbs = await store.renameChapter(req.params.id, title)
    guard.mark(oldAbs, now())
    guard.mark(newAbs, now())
    await store.rebuild()
    guard.mark(oldAbs, now())
    guard.mark(newAbs, now())
    hub.broadcast({ type: 'reset', chapters: store.list() })
    return { ok: true }
  })

  app.delete<{ Params: { id: string } }>('/api/chapters/:id', async (req, reply) => {
    if (!store.absOf(req.params.id)) return reply.code(404).send({ error: 'not found', message: 'chapter not found' })
    const abs = await store.deleteChapter(req.params.id)
    guard.mark(abs, now())
    await store.rebuild()
    guard.mark(abs, now()) // rebuild 闂佽娴烽幊鎾诲嫉椤掑嫬鍨傛慨妯挎硾鐟欙箓骞栫划鍏夊亾閾忣偅鐝?mark,闂佽崵鍠愬ú鏍涘☉妯忕儤绻濋崘鈺€姘﹂梺缁樻煥閸㈡煡鎮￠崒鐐寸厽?unlink/change 濠电偛鐡ㄧ划宀勵敄閸曨偀鏋?
    hub.broadcast({ type: 'reset', chapters: store.list() })
    return { ok: true }
  })

  app.get<{ Querystring: { q?: string } }>('/api/search', async (req) => {
    return store.search(req.query.q ?? '')
  })

  app.post<{ Body: ReplaceBody }>('/api/replace', async (req, reply) => {
    const { find, replace, useRegex = false, dryRun = false } = req.body ?? ({} as ReplaceBody)
    if (typeof find !== 'string' || find.length === 0) {
      return reply.code(400).send({ error: 'empty_find', message: 'empty find' })
    }
    let pattern: RegExp
    try {
      pattern = new RegExp(useRegex ? find : escapeRegExp(find), 'g')
    } catch (e) {
      return reply.code(400).send({ error: 'invalid_regex', message: 'invalid regex: ' + (e as Error).message })
    }
    // 闂佽瀛╃粙鎺椼€冩繝鍌ょ劷闁哄顕抽悢鐓庣伋鐎规洖娲ㄩ、鍛箾?闂備礁鎼ú锔锯偓绗涘啰鏆﹂柛娆忣槺閳绘棃鏌＄仦璇插姎婵炲拑绻濋弻?$ 闂傚鍋勫ú銈夊箠濮椻偓婵＄绠涢弮鈧慨婊勩亜閹达絾纭堕柣?String.replace 濠电偞娼欓崥瀣枈瀹ュ棔绻?$$闂?&闂?` 缂傚倷鐒︾粙鎴λ囬婊呯閻庯綆鍠楅崑瀣偡濞嗗繐顏柡鍡樻礃娣囧﹪顢涘璇蹭壕鐎规洖娲ㄩ、?
    const repl = useRegex ? replace : String(replace).replace(/\$/g, '$$$$')
    const countMatches = (text: string): number => countMatchesIn(pattern, text)

    const chapters = store.list()

    if (dryRun) {
      let total = 0
      const affected: { id: string; title: string; count: number }[] = []
      for (const c of chapters) {
        const text = await store.readContent(c.id)
        const count = countMatches(text)
        if (count > 0) { total += count; affected.push({ id: c.id, title: c.title, count }) }
      }
      return { total, chapters: affected }
    }

    if (store.isSingleFile()) {
      // 闂備礁鎲￠〃鍡椕哄鈧鎼佸礃閳哄喚娴?濠电偞鍨堕幐鎾磻閹惧绠鹃柛鈥崇箰婢ф煡鏌￠崱顓犵М鐎殿噮鍓熷畷鍫曟晜缁涘浠洪梻浣筋潐椤旀牠宕戦崨顓у殨?闂備礁鎼ú锔锯偓绗涘啰鏆?闂備礁鎲￠崝鏍偡閵夆晛鐭楅柛鈩冪☉杩濋梺绋挎湰閼瑰墽绱為埀顒勬偡濠婂嫭绶茬€规洦鍓熼獮鏍槹鎼达絽宕ラ梺缁樏幖顐ョ亹闂?replaced)= 闂?>=1 闂備礁鎲＄粙鎺楀垂濠靛鍤堥柟杈鹃檮閸?section 闂?
      let replaced = 0
      for (const c of chapters) {
        if (countMatches(await store.readContent(c.id)) > 0) replaced++
      }
      const root = cfg.root
      const whole = await readFile(root, 'utf8')
      const total = countMatches(whole)
      if (total === 0) return { replaced: 0, total: 0 }
      pattern.lastIndex = 0
      const next = whole.replace(pattern, repl)
      guard.mark(root, now())
      await writeFile(root, next, 'utf8')
      await store.rebuild()
      guard.mark(root, now()) // 闂備礁鎲￠崝鏍偡閵夆晛鐭?+rebuild)闂佽娴烽幊鎾诲嫉椤掑嫬鍨傛慨妯挎硾鐟欙箓骞栫划鍏夊亾閾忣偅鐝?mark,闂佽崵鍠愬ú鏍涘☉妯忕儤绻濋崘鈺€姘﹂梺缁樻煥閸㈡煡鎮￠崒鐐寸厽?change 濠电偛鐡ㄧ划宀勵敄閸曨偀鏋?
      hub.broadcast({ type: 'reset', chapters: store.list() })
      return { replaced, total }
    }

    let replaced = 0
    let total = 0
    let failed = 0
    const marked: string[] = []
    for (const c of chapters) {
      const abs = store.absOf(c.id)
      if (!abs) continue
      try {
        const fresh = await readRaw(abs) // 闂備胶绮划宥嗗垔娴犲鏁嬪ù鐓庣摠閸嬫繈鏌℃径濠勪虎闁?闂佽崵鍠愰悷銉р偓姘卞鐎靛ジ鍩￠崨顔规寖闂佸壊鍋嗛崰鎰版晬?mtime 闂備礁鎲￠崝妯间焊濞嗘挻鍋?
        const count = countMatches(fresh.content)
        if (count === 0) continue
        pattern.lastIndex = 0
        const newContent = fresh.content.replace(pattern, repl)
        guard.mark(abs, now())
        await store.saveChapter(c.id, newContent, fresh.mtime)
        await store.upsertFile(abs) // 闂備礁鎼ú锔锯偓绗涘啰鏆﹂柡灞诲劚閻銇勯弽銊х畵闁告ɑ鎸抽弻锟犲焵椤掑嫭鍋￠柡澶庢硶閸樻帡姊洪崫鍕㈡繛宸弮閵嗗倿鎮剧仦鎯т粧?闂備礁鎲＄敮锟犲绩闁秴钃?title/wordCount 闂備胶顭堢换鎰板疮椤栫偛姹查柣鏃傚帶缁?        marked.push(abs)
        replaced++
        total += count
      } catch {
        // 闂備礁鎲￠〃鍡椕哄鈧鎼佸礃閳哄喚娴勯柣鐘靛劋娴滆姤绂嶆總鍛婂仯?闂佽崵濮村ú鈺咁敋瑜斿畷?闂備礁鎲￠崝妯间焊濞嗘挻鍋?:闂佽崵濮崇欢姘躲€傞敂鍓у崥閻庨潧鎽滅粻鏃堟煛閸愩劌鈧綊宕哄☉姘辩＝濞撴艾娲ら獮鏍ㄣ亜閿旇娅婇柟顔肩埣瀹曞崬螖閳ь剙顕ラ幘瓒?濠电偞鍨堕幐鍝ョ矓閻戠瓔鏁婇柍褜鍓熼弻鈩冩媴閾忓湱鐦堥梻浣稿级缁酣骞忛悩娲绘晣闁绘柨鎽滄禍褰掓⒑閸涘娈旈柨鏇樺劦瀹曠懓顫濈捄杞扮炊婵炶揪绲介幉锟犲礋?500闂?        failed++
      }
    }
    for (const abs of marked) guard.mark(abs, now())
    if (failed > 0 && replaced === 0) {
      return reply.code(500).send({ error: 'replace_failed', message: 'replace failed', failed, total: 0 })
    }
    hub.broadcast({ type: 'reset', chapters: store.list() })
    const result: { replaced: number; total: number; failed?: number } = { replaced, total }
    if (failed > 0) result.failed = failed
    return result
  })

  app.post<{ Body: TidyBody }>('/api/tidy', async (req, reply) => {
    const options = req.body?.options ?? {}
    const chapters = store.list()

    if (store.isSingleFile()) {
      const root = cfg.root
      const whole = await readFile(root, 'utf8')
      const ext = root.toLowerCase().endsWith('.txt') ? 'txt' : 'md'
      const next = tidyText(whole, options, ext)
      if (next === whole) return { changed: 0 }
      guard.mark(root, now())
      await writeFile(root, next, 'utf8')
      await store.rebuild()
      guard.mark(root, now())
      hub.broadcast({ type: 'reset', chapters: store.list() })
      return { changed: 1 }
    }

    let changed = 0
    let failed = 0
    const marked: string[] = []
    for (const c of chapters) {
      const abs = store.absOf(c.id)
      if (!abs) continue
      try {
        const fresh = await readRaw(abs)
        const next = tidyText(fresh.content, options, c.ext)
        if (next === fresh.content) continue
        guard.mark(abs, now())
        await store.saveChapter(c.id, next, fresh.mtime)
        await store.upsertFile(abs) // 闂備浇妗ㄧ粈渚€顢氶銏犵畺濠电姴娲ら惌妤併亜閺嶃劎绠撻柛妯绘尦閺岋繝鍩€椤掑嫭鍋￠柡澶庢硶閸樻帡姊洪崫鍕㈡繛宸弮閵嗗倿鎮剧仦鎯т粧?闂備礁鎲＄敮锟犲绩闁秴钃?title/wordCount
        marked.push(abs)
        changed++
      } catch {
        failed++
      }
    }
    for (const abs of marked) guard.mark(abs, now())
    if (failed > 0 && changed === 0) {
      return reply.code(500).send({ error: 'tidy_failed', message: 'tidy failed', failed })
    }
    hub.broadcast({ type: 'reset', chapters: store.list() })
    const result: { changed: number; failed?: number } = { changed }
    if (failed > 0) result.failed = failed
    return result
  })

  app.get<{ Querystring: { path?: string } }>('/api/asset', async (req, reply) => {
    const rel = req.query?.path
    if (typeof rel !== 'string' || rel.length === 0) {
      return reply.code(400).send({ error: 'empty_path', message: 'missing path' })
    }
    if (store.isSingleFile()) return reply.code(404).send({ error: 'no_asset', message: 'single file mode has no asset' })
    const root = cfg.root
    const abs = path.resolve(root, rel)
    if (!isWithinBase(root, abs) || !allowed(abs)) {
      return reply.code(403).send({ error: 'forbidden', message: 'forbidden' })
    }
    if (!existsSync(abs)) return reply.code(404).send({ error: 'not_found', message: 'asset not found' })
    const data = await readFile(abs)
    reply.header('content-type', assetMime(abs))
    reply.header('cache-control', 'no-cache')
    return reply.send(data)
  })

  app.get('/api/html-files', async () => listHtmlFiles(cfg.root))

  app.get<{ Querystring: { path?: string } }>('/api/html-file', async (req, reply) => {
    const rel = req.query?.path
    if (typeof rel !== 'string' || rel.length === 0) {
      return reply.code(400).send({ error: 'empty_path', message: 'missing path' })
    }
    if (!HTML_FILE_RE.test(rel)) {
      return reply.code(400).send({ error: 'bad_ext', message: 'only HTML files are supported' })
    }
    const baseRoot = await htmlBaseRoot(cfg.root)
    const abs = path.resolve(baseRoot, rel)
    if (!isWithinBase(baseRoot, abs) || !allowed(abs)) {
      return reply.code(403).send({ error: 'forbidden', message: 'forbidden' })
    }
    if (!existsSync(abs)) return reply.code(404).send({ error: 'not_found', message: 'file not found' })
    return { path: rel, content: await readFile(abs, 'utf8') }
  })

  app.get<{ Params: { id: string } }>('/api/chapters/:id/html-preview', async (req, reply) => {
    const chapter = store.list().find((c) => c.id === req.params.id)
    if (!chapter) return reply.code(404).send({ error: 'not_found', message: 'chapter not found' })
    const result = await buildChapterPreviewHtml(chapter, await store.readContent(chapter.id))
    return { id: chapter.id, title: chapter.title, content: String(result.buffer) }
  })

  app.get<{ Querystring: { format?: string; scope?: string } }>('/api/export', async (req, reply) => {
    const format = req.query.format ?? 'txt'
    const scope = req.query.scope ?? 'all'
    let chapters = store.list()
    if (scope && scope !== 'all' && scope.startsWith('vol:')) {
      const vol = scope.slice('vol:'.length)
      chapters = chapters.filter((c) => c.volume === vol)
    }
    if (chapters.length === 0) return reply.code(404).send({ error: 'no_chapters', message: 'no chapters to export' })
    // Book name comes from root basename.
    const base = path.basename(cfg.root).replace(/\.[^.]+$/, '')
    const bookName = base || 'export'
    const getContent = (id: string) => store.readContent(id)

    let result
    if (format === 'md' || format === 'markdown') result = await buildMarkdown(chapters, getContent, bookName)
    else if (format === 'html') result = await buildHtml(chapters, getContent, bookName)
    else if (format === 'epub') result = await buildEpub(chapters, getContent, bookName)
    else if (format === 'txt') result = await buildTxt(chapters, getContent)
    else return reply.code(400).send({ error: 'bad_format', message: 'format must be txt, md, html, or epub' })

    const filename = `${bookName}.${result.ext}`
    const encoded = encodeURIComponent(filename)
    reply
      .header('Content-Type', result.mime)
      .header('Content-Disposition', `attachment; filename="${encoded}"; filename*=UTF-8''${encoded}`)
    return reply.send(result.buffer)
  })

  app.put<{ Body: { order?: unknown } }>('/api/order', async (req, reply) => {
    const order = req.body?.order
    if (!Array.isArray(order) || order.some((x) => typeof x !== 'string')) {
      return reply.code(400).send({ error: 'invalid_field', message: 'order must be a string array' })
    }
    store.setManualOrder(order as string[])
    // 闂佸搫顦遍崑娑⑩€﹂悜钘夐棷婵炲樊浜炲畵渚€鏌熺粙鍨劉閻?濠电偛顕慨鎾箠濮椻偓瀹曟娊骞栨担鍝ヮ唺?濠电偞鍨堕幐鍝ョ矓绾惧浜?reset(闂傚倷绶￠崜娆撴倶濠靛鍌ㄩ柕鍫濇礌閸嬫捇鐛崹顔句痪闂佺硶鏅滅粙鎾跺垝閳哄拋鏁嶆繛鎴炲嚬娴兼洖鈹戦鐣岀缂佹煡绠栧鎼佸礃椤忓棛锛濋梺瑙勫劤绾绢參骞?/ 闂傚倷鐒﹁ぐ鍐矓閸洘鍋柛鈩冾殢閻撱儲鎱ㄥ鍡楀鐞氱喐绻涙潏鍓у埌缂佸鐖奸幃?闂?    hub.broadcast({ type: 'reorder', order: order as string[] })
    return { ok: true }
  })

  app.get('/api/config', async () => cfg)
  app.put<{ Body: Partial<AppConfig> }>('/api/config', async (req, reply) => {
    const body = (req.body ?? {}) as Partial<AppConfig> & Record<string, unknown>
    const patch: Partial<AppConfig> = {}

    if (body.root != null) {
      if (typeof body.root !== 'string') {
        return reply.code(400).send({ error: 'invalid_field', message: 'invalid root' })
      }
      const root = normalizeRoot(body.root)
      if (!allowed(root)) {
        return reply.code(403).send({ error: 'forbidden', message: 'forbidden' })
      }
      if (root !== cfg.root) {
        try {
          const st = await stat(root)
          if (!st.isDirectory() && !st.isFile()) throw new Error('not a dir or file')
        } catch {
          return reply.code(400).send({ error: 'invalid_root', message: 'invalid root' })
        }
      }
      patch.root = root
    }

    if (body.sortMode != null) {
      if (body.sortMode !== 'path' && body.sortMode !== 'global' && body.sortMode !== 'volume' && body.sortMode !== 'manual') {
        return reply.code(400).send({ error: 'invalid_field', message: 'invalid sort mode' })
      }
      patch.sortMode = body.sortMode
    }

    if (body.titleSource != null) {
      if (body.titleSource !== 'heading' && body.titleSource !== 'filename') {
        return reply.code(400).send({ error: 'invalid_field', message: 'invalid title source' })
      }
      patch.titleSource = body.titleSource
    }

    if (body.ignore != null) {
      if (!Array.isArray(body.ignore) || body.ignore.some((x) => typeof x !== 'string')) {
        return reply.code(400).send({ error: 'invalid_field', message: 'ignore must be a string array' })
      }
      patch.ignore = body.ignore
    }

    cfg = { ...cfg, ...patch }
    store.setConfig(cfg)
    await store.rebuild()
    await watcher.close()
    watcher = startWatcher({ store, cfg, guard, broadcast: (m) => hub.broadcast(m), now })
    hub.broadcast({ type: 'reset', chapters: store.list() })
    return cfg
  })

  app.get<{ Querystring: { path?: string } }>('/api/browse', async (req, reply) => {
    const target = req.query.path ? normalizeRoot(req.query.path) : (base ?? os.homedir())
    if (!allowed(target)) {
      return reply.code(403).send({ error: 'forbidden', message: 'forbidden' })
    }
    let entries
    try {
      entries = await readdir(target, { withFileTypes: true })
    } catch {
      return reply.code(400).send({ error: 'cannot_read', message: 'cannot read directory' })
    }
    const dirs: string[] = []
    const files: string[] = []
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      try {
        if (e.isDirectory()) dirs.push(e.name)
        else if (e.isFile() && /\.(md|txt)$/i.test(e.name)) files.push(e.name) // 闂備礁鎲￠悷顖炲垂椤栨粎绀婇柡鍐ｅ亾缂佸顦靛畷顐﹀礋椤愩値妲归梻浣告惈閸婄煤閿濆應鏋?root
      } catch {
      }
    }
    const collator = new Intl.Collator(undefined, { numeric: true })
    dirs.sort((a, b) => collator.compare(a, b))
    files.sort((a, b) => collator.compare(a, b))
    const parentDir = path.dirname(target)
    const parent = parentDir === target || !allowed(parentDir) ? null : parentDir
    const result: { path: string; parent: string | null; dirs: string[]; files: string[]; drives?: string[] } = {
      path: target, parent, dirs, files,
    }
    if (process.platform === 'win32' && !base) {
      const drives: string[] = []
      for (let c = 65; c <= 90; c++) {
        const d = String.fromCharCode(c) + ':\\'
        try { if (existsSync(d)) drives.push(d) } catch { /* skip */ }
      }
      result.drives = drives
    }
    return result
  })

  app.get('/ws', { websocket: true }, (socket) => {
    hub.add(socket as any)
    // 闂佸搫顦弲婵嬪磻閻愬灚鏆?闂傚倷鐒﹁ぐ鍐矓妞嬪孩宕叉繛鎴欏灩绾偓闁诲骸婀辨慨鏉戔枔娴煎瓨鐓?缂傚倷鐒﹂弻銊╊敄閸涙潙鏄ラ柕蹇嬪€曢惌妤呮煙鐎涙绠樼紒澶娿偢閺屾盯骞樺畷鍥嗐垽鏌涘▎蹇曠闁哄苯鐭佺粻娑㈠即閻樻彃鈻忛梻浣哄帶閹碱偊宕愰幖浣哥闁冲搫鎳忛崑?reset)闂備線娼уΛ妤呭磹閹间緡鏁囩憸鐗堝笒缁狅絽顪冪€ｎ亜鐦ㄥù鐓庡€块弻锟犲磼閵堝懎绠婚梺鎼炲€曢柊锝咁嚕閻㈠憡鍋勯柛蹇曘€嬬槐鐢告⒒娴ｇ懓顕滈柣鐔村妿閹广垽宕橀钘夊壄?    // added/removed/changed/reset 濠电姭鎷冮崨顓濇闂?闂備線娼荤拹鐔煎礉閹达箑闂柛娑橈攻娴溿倝鏌ｉ幇顒傛憼妞は佸洦鐓熼柕蹇ョ悼缁ㄨ法绱掔紒妯煎缂佸顦甸崺鈧い鎺戝€归弳婊呮喐閹达絾锛傚┑?闂傚倷绶￠崜娆撴倶濠靛鍌ㄩ柕鍫濇媼濞尖晠姊婚埀顒勫箛椤旂偓姣岄梻鍌氬€哥€氼剟鎮ф繝鍋芥盯顢曢敃鈧繚?    try { (socket as any).send(JSON.stringify(snapshotMessage(store.list()))) } catch { /* 闂備礁鎲￠悷锕傚垂閸ф鐒垫い鎴ｆ硶椤︼箓鏌曢崶銊ョ仼闁?socket 闁诲海鎳撻幉陇銇愰崘顔肩煑?闂傚鍋勫ú銊╁疾椤愶箑姹?*/ }
    socket.on('close', () => hub.remove(socket as any))
  })

  app.addHook('onClose', async () => { await watcher.close() })
  return app
}
