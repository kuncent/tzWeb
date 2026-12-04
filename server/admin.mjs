/* ============================================================
 * 天择官网 · 管理后台服务端（零依赖，挂在既有 /api/ai 代理下的 /admin/*）
 * ------------------------------------------------------------
 * 设计要点（与方案一致）：
 *   · 口令用 node 内置 scrypt 加盐哈希，校验走 timingSafeEqual。
 *   · 会话是无状态签名 token（HMAC(AUTH_SECRET)），放 httpOnly + SameSite=Strict
 *     cookie；token 里带 uid + 该用户 tokenVersion(tv) + 过期，改密/禁用/删除即
 *     自增 tv 让旧 cookie 当场失效，不需要服务端会话表。
 *   · 权限用「能力串」而非写死角色枚举：角色=一组串，用户可再追加；未来加模块
 *     只是多注册一条权限串与一个 handler，天然兼容扩展。
 *   · Secure cookie 只在显式声明生产时开启（AUTH_COOKIE_SECURE=1）：本机 dev/preview
 *     是 http，开了 Secure 浏览器不会回传，登录就废了。
 * ============================================================ */
import crypto from 'node:crypto'
import ExcelJS from 'exceljs'
import { FILES, readJson, writeJsonAtomic, readJsonl, writeJsonlAtomic } from './data.mjs'
import { loadWindow, getOverview, getDaily, getRegions, getPages, getSources, getBots, getDevices } from './stats.mjs'
import { seoAudit } from './lib/seoAudit.mjs'
import { geoAudit } from './lib/geoAudit.mjs'
import { recordAudit, listAudits, diffContent, auditContentPublish } from './audit.mjs'
import { ROLES, hasImplied } from './roles.mjs'
import { logError } from './error-log.mjs'

const COOKIE = 'tianze_admin'
const SESSION_TTL_MS = 12 * 60 * 60 * 1000

/* ---------- 配置 ----------
   env 惰性读取：被 Vite 的 config 加载器挂进来时，.env 只在 ai-proxy 里手动解析、
   不会进 process.env，且本模块的 import 求值早于 ai-proxy 运行 —— 所以在模块作用域抓
   env 会拿空。做法：ai-proxy 调 configureAdmin(ENV) 注入一份回落表，这里每次现读。 */
let FALLBACK_ENV = {}
export function configureAdmin(map) {
  FALLBACK_ENV = map || {}
}
const env = (k) => process.env[k] || FALLBACK_ENV[k] || ''
const AUTH_SECRET = () => env('AUTH_SECRET')
/* 生产部署（Nginx TLS + 反代）在进程环境里置 AUTH_COOKIE_SECURE=1；本地 dev/preview 不要置 */
const SECURE_COOKIE = () => /^(1|true|yes)$/i.test(env('AUTH_COOKIE_SECURE'))
export const adminEnabled = () => !!env('AUTH_SECRET')

/* ---------- 权限模型（从 roles.mjs 单一真相源拿） ---------- */
export { ROLES } from './roles.mjs'
export const MODULES = {
  leads: { read: 'leads.read', write: 'leads.update' },
  content: { read: 'content.read', write: 'content.manage' },
  users: { read: 'users.read', write: 'users.manage' },
  analytics: { read: 'analytics.read', write: 'analytics.read' },
  audit: { read: 'audit.read', write: 'audit.read' },
  settings: { read: null, write: null },
}

function effectivePerms(user) {
  const role = ROLES[user.role] || []
  return Array.from(new Set([...role, ...(Array.isArray(user.perms) ? user.perms : [])]))
}
function hasPerm(user, need) {
  if (!need) return !!user
  return hasImplied(effectivePerms(user), need)
}

/* ---------- 口令 ---------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16)
  const N = 16384, r = 8, p = 1, keylen = 32
  const hash = crypto.scryptSync(pw, salt, keylen, { N, r, p })
  return `scrypt$${N}$${r}$${p}$${salt.toString('hex')}$${hash.toString('hex')}`
}
function verifyPassword(pw, stored) {
  try {
    const [tag, N, r, p, saltHex, hashHex] = String(stored).split('$')
    if (tag !== 'scrypt') return false
    const salt = Buffer.from(saltHex, 'hex')
    const want = Buffer.from(hashHex, 'hex')
    const got = crypto.scryptSync(pw, salt, want.length, { N: +N, r: +r, p: +p })
    return got.length === want.length && crypto.timingSafeEqual(got, want)
  } catch {
    return false
  }
}
/* 邮箱不存在时也拿它跑一次同量级 scrypt，抹平「命中/未命中」的耗时差，防计时枚举账号 */
const DUMMY_HASH = hashPassword('tianze-dummy-' + crypto.randomUUID())

/* ---------- 签名会话 token ---------- */
const b64u = (s) => Buffer.from(s).toString('base64url')
function sig(payloadStr) {
  return crypto.createHmac('sha256', AUTH_SECRET()).update(payloadStr).digest('base64url')
}
function makeToken(user) {
  const p = b64u(JSON.stringify({ uid: user.id, tv: user.tv || 0, exp: Date.now() + SESSION_TTL_MS }))
  return `${p}.${sig(p)}`
}
function parseToken(tok) {
  if (!tok || !tok.includes('.')) return null
  const [p, s] = tok.split('.')
  const expect = sig(p)
  const a = Buffer.from(s || '', 'utf8')
  const b = Buffer.from(expect, 'utf8')
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try {
    const d = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'))
    if (!d.uid || !d.exp || d.exp < Date.now()) return null
    return d
  } catch {
    return null
  }
}

/* ---------- cookie ---------- */
function parseCookies(req) {
  const out = {}
  const raw = req.headers.cookie
  if (!raw) return out
  for (const part of raw.split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}
function setCookie(res, value, maxAgeSec) {
  const attrs = [`${COOKIE}=${encodeURIComponent(value)}`, 'Path=/api/ai', 'HttpOnly', 'SameSite=Strict']
  if (SECURE_COOKIE()) attrs.push('Secure')
  attrs.push(`Max-Age=${maxAgeSec}`)
  const prev = res.getHeader('set-cookie')
  const arr = prev ? (Array.isArray(prev) ? prev : [prev]) : []
  res.setHeader('set-cookie', [...arr, attrs.join('; ')])
}

/* ---------- 用户库 ---------- */
function loadUsers() {
  return readJson(FILES.users, [])
}
function saveUsers(list) {
  writeJsonAtomic(FILES.users, list)
}
/* 首启建 owner（env 提供口令）；没配 ADMIN_EMAIL/ADMIN_PASSWORD 则不建，后台保持禁用 */
function bootstrap() {
  const users = loadUsers()
  if (users.length) return users
  const email = env('ADMIN_EMAIL').trim().toLowerCase()
  const pw = env('ADMIN_PASSWORD')
  if (!email || !pw) return []
  const owner = {
    id: crypto.randomUUID(),
    email,
    name: '初始管理员',
    role: 'owner',
    perms: [],
    tv: 0,
    disabled: false,
    hash: hashPassword(pw),
    createdAt: new Date().toISOString(),
  }
  saveUsers([owner])
  console.log('[admin] 已用 ADMIN_EMAIL 建立初始 owner：', email)
  return [owner]
}
function findUser(pred) {
  return loadUsers().find(pred)
}
/* 会话 -> 当前用户（校验 tv，禁用/改密即吊销） */
function currentUser(req) {
  const d = parseToken(parseCookies(req)[COOKIE])
  if (!d) return null
  const u = findUser((x) => x.id === d.uid)
  if (!u || u.disabled) return null
  if ((u.tv || 0) !== d.tv) return null
  return u
}
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, perms: u.perms || [], disabled: !!u.disabled, createdAt: u.createdAt })

/* ---------- 登录限流（内存，按 IP） ---------- */
const RATE = new Map()
const RATE_WINDOW_MS = 60000
const RATE_MAX = 8
function rateOk(ip) {
  const now = Date.now()
  if (RATE.size > 5000) for (const [k, v] of RATE) if (v.reset < now) RATE.delete(k) // 惰性清扫，防常驻 Map 慢漏
  const rec = RATE.get(ip)
  if (!rec || rec.reset < now) {
    RATE.set(ip, { n: 1, reset: now + RATE_WINDOW_MS })
    return { ok: true }
  }
  rec.n++
  if (rec.n <= RATE_MAX) return { ok: true }
  const retryAfter = Math.max(1, Math.ceil((rec.reset - now) / 1000))
  return { ok: false, retryAfter }
}
/* 只有确认在反向代理后（生产，AUTH_COOKIE_SECURE=1）才采信 X-Forwarded-For：
   本地直连时 socket 地址就是真实客户端，误信可伪造的 XFF 会让限流被绕过。 */
function clientIp(req) {
  const sock = req.socket?.remoteAddress || '?'
  if (!SECURE_COOKIE()) return sock
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || sock
}

/* ---------- 内容（发布版，供后台读与官网公开读） ---------- */
export function readPublishedContent() {
  return readJson(FILES.content, {})
}

/* 内容补丁的深合并：
   · 嵌套普通对象 → 递归合并（只覆盖被编辑的叶子，其余保留），深度钳 8 层防病态入参；
   · 数组 / string / number / boolean → 整值替换（数组作为产品条目、标签列表等，不做逐项并）；
   · null → 删除该键（回落到 site.js 默认）；
   这样官网侧只需把 content.json 当作嵌套 overlay 深合并到默认上，两边同构。
   函数、undefined、超长字符串在写入前钳掉。 */
const isPlainObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
function mergeContent(base, patch, depth = 0) {
  // 只在 patch 为普通对象时递归合并；基座不是对象就当作空对象（新建分支）
  const out = isPlainObj(base) ? { ...base } : {}
  if (depth > 8 || !isPlainObj(patch)) return out
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) { delete out[k]; continue }
    if (isPlainObj(v)) {
      out[k] = mergeContent(isPlainObj(out[k]) ? out[k] : {}, v, depth + 1)
    } else if (typeof v === 'function' || v === undefined) {
      /* 忽略不可序列化值 */
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, 4000)
    } else if (typeof v === 'number' || typeof v === 'boolean' || Array.isArray(v)) {
      out[k] = v
    }
  }
  return out
}

/* ---------- 工具：字段钳制 ---------- */
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max)
const cleanEmail = (v) => str(v, 120).toLowerCase()

/* ---------- CSV 注入转义：开头 = + - @ 或制表/回车前缀单引号 ---------- */
function csvCell(v) {
  let s = v == null ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/* 从竞赛报名 note（「键:值 | 键:值」）中取指定键的值 */
function noteValue(note, key) {
  for (const part of String(note || '').split(' | ')) {
    const at = part.indexOf(':')
    if (at > 0 && part.slice(0, at).trim() === key) return part.slice(at + 1).trim()
  }
  return ''
}

/* 从竞赛报名 note 中取出「成员:张三、李四」的姓名列表 */
function noteMembers(note) {
  return noteValue(note, '成员').split('、').map((s) => s.trim()).filter(Boolean)
}

/* 队员手机号（队长之外），按 phones 与成员姓名平行对齐，导出成「姓名 手机号」串 */
function memberPhonesCell(row) {
  const phones = Array.isArray(row.phones) ? row.phones : []
  if (phones.length < 2) return ''
  const names = noteMembers(row.note)
  return phones
    .slice(1)
    .map((p, i) => {
      const phone = str(p, 20)
      if (!phone) return ''
      const name = names[i + 1]
      return name ? `${name} ${phone}` : phone
    })
    .filter(Boolean)
    .join('、')
}

/* 队员学院（队长之外），按 colleges 与姓名平行对齐，导出成「姓名 学院」串 */
function memberCollegesCell(row) {
  const colleges = Array.isArray(row.colleges) ? row.colleges : []
  if (colleges.length < 2) return ''
  const names = noteMembers(row.note)
  return colleges
    .slice(1)
    .map((c, i) => {
      const college = str(c, 60)
      if (!college) return ''
      const name = names[i + 1]
      return name ? `${name} ${college}` : college
    })
    .filter(Boolean)
    .join('、')
}

/* ---------- Excel 导出：按队伍展开成员行，队伍级字段纵向合并 ---------- */
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const CELL_BORDER = {
  top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' },
}

function teamMembers(row) {
  const names = noteMembers(row.note)
  const phones = Array.isArray(row.phones) && row.phones.length ? row.phones : [row.phone]
  const colleges = Array.isArray(row.colleges) ? row.colleges : []
  const classes = Array.isArray(row.classes) ? row.classes : []
  const sids = Array.isArray(row.sids) ? row.sids : []
  const count = Math.max(names.length, phones.length, 1)
  return Array.from({ length: count }, (_, i) => ({
    name: names[i] || (i === 0 ? str(row.name, 40) : ''),
    phone: str(phones[i], 20),
    college: str(colleges[i], 60),
    cls: str(classes[i], 40),
    sid: str(sids[i], 30),
  }))
}

function teamAdvisors(row) {
  const names = Array.isArray(row.advisors) && row.advisors.length
    ? row.advisors
    : noteValue(row.note, '指导').split('、').map((s) => s.trim()).filter(Boolean)
  const phones = Array.isArray(row.advisorPhones) ? row.advisorPhones : []
  return names.slice(0, 2).map((name, i) => ({ name: str(name, 40), phone: str(phones[i], 20) }))
}

async function buildTeamsXlsx(rows) {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('竞赛报名')
  ws.columns = [
    { width: 16 }, { width: 16 }, { width: 20 }, { width: 18 },
    { width: 10 }, { width: 16 }, { width: 15 },
    { width: 12 }, { width: 16 }, { width: 12 }, { width: 16 },
  ]
  const header = ws.addRow([
    '学校', '学院名称', '班级名称', '队伍名称', '姓名', '学号', '手机号',
    '指导老师1', '指导老师1手机号', '指导老师2', '指导老师2手机号',
  ])
  header.font = { bold: true }
  header.alignment = { vertical: 'middle', horizontal: 'center' }
  header.eachCell((cell) => {
    cell.border = CELL_BORDER
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } }
  })
  ws.views = [{ state: 'frozen', ySplit: 1 }]

  for (const row of rows) {
    const members = teamMembers(row)
    const advisors = teamAdvisors(row)
    const school = str(row.org, 60)
    const college = str(row.college, 60) || noteValue(row.note, '学院')
    const team = noteValue(row.note, '队伍')
    const start = ws.rowCount + 1
    members.forEach((m, i) => {
      const first = i === 0
      const line = ws.addRow([
        first ? school : '',
        /* 每位队员的学院可能不同，逐行填写；老数据仅有队伍级学院时回落到队长行 */
        m.college || (first ? college : ''),
        m.cls,
        first ? team : '',
        m.name,
        m.sid,
        m.phone,
        first ? advisors[0]?.name || '' : '',
        first ? advisors[0]?.phone || '' : '',
        first ? advisors[1]?.name || '' : '',
        first ? advisors[1]?.phone || '' : '',
      ])
      line.eachCell((cell) => {
        cell.border = CELL_BORDER
        cell.alignment = { vertical: 'middle', wrapText: true }
      })
    })
    const end = ws.rowCount
    if (end > start) {
      /* 学校 / 队伍 / 指导教师信息按队伍纵向合并；学院与班级逐人填写，不合并 */
      for (const col of ['A', 'D', 'H', 'I', 'J', 'K']) {
        ws.mergeCells(`${col}${start}:${col}${end}`)
        ws.getCell(`${col}${start}`).alignment = { vertical: 'middle', wrapText: true }
      }
    }
  }
  return wb.xlsx.writeBuffer()
}

/* 线索查询：读全表→按行号标 id→按 q/status/product/source 过滤→新到旧。
   GET 分页与 CSV 导出共用同一套过滤，确保「筛完导出」与「屏上看到」的一致。 */
function queryLeads(search) {
  const q = new URLSearchParams(search || '')
  let rows = readJsonl(FILES.leads).map((r, i) => {
    if (!String(r.source || '').startsWith('competition')) return { id: String(i), ...r }
    /* 兼容历史报名：学院可能只写在 note 里，或只有队伍级 college，补成 colleges 平行数组 */
    const college = str(r.college, 60) || noteValue(r.note, '学院')
    const colleges = Array.isArray(r.colleges) && r.colleges.length ? r.colleges : (college ? [college] : [])
    return { id: String(i), ...r, college, colleges }
  })
  const term = str(q.get('q'), 60).toLowerCase()
  const status = str(q.get('status'), 20)
  const product = str(q.get('product'), 40)
  const source = str(q.get('source'), 40)
  if (term) rows = rows.filter((r) => [r.name, r.phone, r.org, r.region, r.note].join(' ').toLowerCase().includes(term))
  if (status) rows = rows.filter((r) => (r.status || 'new') === status)
  if (product) rows = rows.filter((r) => r.product === product)
  if (source) rows = rows.filter((r) => r.source === source)
  rows.reverse()
  return rows
}

/* 竞赛报名信息整体回写：把结构化队伍拼回「队伍:… | 成员:…」note，
   并同步队长（name/phone）与 phones/classes/sids 平行数组，保持与报名表同构。
   返回空串表示成功，否则返回给前端的校验提示。 */
function applyTeamEdit(row, t) {
  if (!isPlainObj(t)) return '报名信息格式不正确'
  const teamName = str(t.team, 60)
  const org = str(t.org, 60)
  const region = str(t.region, 40)
  const email = str(t.email, 120)
  const extra = str(t.extra, 500)
  const advisorPhones = Array.isArray(t.advisorPhones) ? t.advisorPhones : []
  const advisors = (Array.isArray(t.advisors) ? t.advisors : [])
    .map((name, i) => ({ name: str(name, 40), phone: str(advisorPhones[i], 20) }))
    .filter((a) => a.name)
    .slice(0, 2)
  const members = (Array.isArray(t.members) ? t.members : [])
    .map((m) => ({
      name: str(m?.name, 40),
      phone: str(m?.phone, 20),
      college: str(m?.college, 60),
      cls: str(m?.cls, 40),
      sid: str(m?.sid, 30),
    }))
    .filter((m) => m.name)
    .slice(0, 4)
  if (!members.length) return '至少保留 1 名参赛成员'
  if (!org) return '请填写院校名称'
  if (!advisors.length) return '请填写指导教师 01'
  if (!/^1\d{10}$/.test(advisors[0].phone)) return '请输入正确的指导教师 01 手机号'
  if (advisors[1]?.phone && !/^1\d{10}$/.test(advisors[1].phone)) return '请输入正确的指导教师 02 手机号'
  /* 队伍归属学院按队长所在学院计 */
  const college = members[0]?.college || str(t.college, 60)
  for (let i = 0; i < members.length; i++) {
    if (!members[i].phone) return i === 0 ? '请填写队长手机号' : `请填写第 ${i + 1} 名成员手机号`
    if (!/^1\d{10}$/.test(members[i].phone)) return `第 ${i + 1} 名成员手机号格式不正确`
    if (!members[i].college) return i === 0 ? '请填写队长学院' : `请填写第 ${i + 1} 名成员学院`
  }
  const parts = []
  if (teamName) parts.push(`队伍:${teamName}`)
  if (college) parts.push(`学院:${college}`)
  parts.push(`成员:${members.map((m) => m.name).join('、')}`)
  if (advisors.length) parts.push(`指导:${advisors.map((a) => a.name).join('、')}`)
  if (email) parts.push(`邮箱:${email}`)
  if (extra) parts.push(`备注:${extra}`)
  row.name = members[0].name
  row.phone = members[0].phone
  row.org = org
  row.college = college
  row.colleges = members.map((m) => m.college)
  row.advisors = advisors.map((a) => a.name)
  row.advisorPhones = advisors.map((a) => a.phone)
  row.region = region
  row.note = parts.join(' | ').slice(0, 500)
  row.phones = members.map((m) => m.phone)
  row.classes = members.map((m) => m.cls)
  row.sids = members.map((m) => m.sid)
  return ''
}

/* ---------- 主处理器：url 形如 /admin/... ---------- */
export async function handleAdmin(req, res, url, deps) {
  const { json, readBody } = deps
  if (!adminEnabled()) return json(res, 503, { error: 'admin-disabled', message: '服务端未配置 AUTH_SECRET，管理后台未启用' })

  const sub = url.replace(/^\/admin/, '') || '/'
  const method = req.method
  const ip = clientIp(req)

  /* --- 公开（无需登录）：登录 / 登出 / 我 --- */
  if (sub === '/login' && method === 'POST') {
    const rate = rateOk(ip)
    if (!rate.ok) {
      res.setHeader('retry-after', String(rate.retryAfter))
      return json(res, 429, { error: 'too-many', message: `尝试过于频繁，请 ${rate.retryAfter}s 后再试`, retryAfter: rate.retryAfter })
    }
    const body = await readBody(req).catch(() => ({}))
    const email = cleanEmail(body.email)
    const pw = String(body.password || '')
    const user = findUser((u) => u.email === email && !u.disabled)
    /* 无论账号是否存在都跑一次等量哈希校验，抹平耗时差（防计时枚举邮箱） */
    const ok = verifyPassword(pw, user ? user.hash : DUMMY_HASH)
    if (!user || !ok) return json(res, 401, { error: 'bad-credentials', message: '邮箱或密码不正确' })
    setCookie(res, makeToken(user), Math.floor(SESSION_TTL_MS / 1000))
    recordAudit({ actor: user, action: 'auth.login', target: user.email, ip })
    return json(res, 200, { user: publicUser(user), perms: effectivePerms(user) })
  }
  if (sub === '/logout' && method === 'POST') {
    const u = currentUser(req)
    if (u) recordAudit({ actor: u, action: 'auth.logout', target: u.email, ip })
    setCookie(res, '', 0)
    return json(res, 200, { ok: true })
  }
  if (sub === '/me' && method === 'GET') {
    const u = currentUser(req)
    if (!u) return json(res, 401, { error: 'unauthorized' })
    return json(res, 200, { user: publicUser(u), perms: effectivePerms(u) })
  }

  /* --- 以下都要登录 --- */
  const user = currentUser(req)
  if (!user) return json(res, 401, { error: 'unauthorized', message: '未登录或会话已过期' })
  /* CSRF-lite：写操作要求自定义头（跨站表单发不出这个头，配合 SameSite=Strict 双保险） */
  if (method !== 'GET' && req.headers['x-admin'] !== '1') {
    return json(res, 403, { error: 'csrf', message: '缺少 x-admin 头' })
  }

  /* --- 本人自助（仅需登录）：改自己的资料 / 密码 --- */
  if (sub === '/profile' && method === 'PATCH') {
    const body = await readBody(req).catch(() => ({}))
    const users = loadUsers()
    const me = users.find((u) => u.id === user.id)
    me.name = str(body.name, 40) || me.name
    saveUsers(users)
    return json(res, 200, { user: publicUser(me), perms: effectivePerms(me) })
  }
  if (sub === '/password' && method === 'POST') {
    const body = await readBody(req).catch(() => ({}))
    const users = loadUsers()
    const me = users.find((u) => u.id === user.id)
    if (!verifyPassword(String(body.current || ''), me.hash)) return json(res, 400, { error: 'bad-current', message: '原密码不正确' })
    const npw = String(body.password || '')
    if (npw.length < 8) return json(res, 422, { error: 'weak', message: '新密码至少 8 位' })
    me.hash = hashPassword(npw)
    me.tv = (me.tv || 0) + 1 // 吊销包括自己在内的旧会话，需重新登录
    saveUsers(users)
    recordAudit({ actor: me, action: 'user.password.self_reset', target: me.id, ip })
    setCookie(res, '', 0)
    return json(res, 200, { ok: true, reauth: true })
  }

  /* --- 线索 --- */
  if (sub === '/leads' && method === 'GET') {
    if (!hasPerm(user, 'leads.read')) return json(res, 403, { error: 'forbidden' })
    const search = (req.url || '').split('?')[1] || ''
    const rows = queryLeads(search)
    const q = new URLSearchParams(search)
    const offset = Math.max(0, Number(q.get('offset')) || 0)
    const limit = Math.min(500, Math.max(1, Number(q.get('limit')) || 200))
    return json(res, 200, { total: rows.length, offset, limit, items: rows.slice(offset, offset + limit) })
  }
  if (sub === '/leads.csv' && method === 'GET') {
    if (!hasPerm(user, 'leads.read')) return json(res, 403, { error: 'forbidden' })
    /* 遵循当前筛选：与列表同一套 queryLeads，避免「筛完导出」与实际不一致 */
    const rows = queryLeads((req.url || '').split('?')[1] || '')
    const head = ['提交时间', '姓名', '手机号', '队员手机号', '单位', '队长学院', '队员学院', '所在地区', '职位', '意向方向', '来源', '状态', '奖项', '备注', 'IP']
    const AWARD_LABEL = { first: '一等奖', second: '二等奖', third: '三等奖', excellent: '优秀奖' }
    const body = rows
      .map((r) => [r.ts, r.name, r.phone, memberPhonesCell(r), r.org, r.college || '', memberCollegesCell(r), r.region, r.role, r.product, r.source, r.status || 'new', AWARD_LABEL[r.award] || '', r.note, r.ip].map(csvCell).join(','))
      .join('\r\n')
    res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="leads-${Date.now()}.csv"`,
      'cache-control': 'no-store',
    })
    return res.end('\ufeff' + head.join(',') + '\r\n' + body) // BOM 让 Excel 正确认 UTF-8
  }
  if (sub === '/leads.xlsx' && method === 'GET') {
    if (!hasPerm(user, 'leads.read')) return json(res, 403, { error: 'forbidden' })
    const rows = queryLeads((req.url || '').split('?')[1] || '')
    const buf = await buildTeamsXlsx(rows)
    res.writeHead(200, {
      'content-type': XLSX_MIME,
      'content-disposition': `attachment; filename="leads-${Date.now()}.xlsx"`,
      'cache-control': 'no-store',
    })
    return res.end(Buffer.from(buf))
  }
  let m
  if ((m = sub.match(/^\/leads\/(\d+)$/)) && method === 'PATCH') {
    if (!hasPerm(user, 'leads.update')) return json(res, 403, { error: 'forbidden' })
    const idx = Number(m[1])
    const rows = readJsonl(FILES.leads)
    if (!rows[idx]) return json(res, 404, { error: 'not-found' })
    const body = await readBody(req).catch(() => ({}))
    /* 竞赛报名信息整体回写（队伍 / 成员 / 指导教师 / 邮箱 / 备注） */
    if (body.team != null) {
      const bad = applyTeamEdit(rows[idx], body.team)
      if (bad) return json(res, 422, { error: 'invalid', message: bad })
    }
    if (body.status) rows[idx].status = str(body.status, 20)
    /* 通用线索才接受直接改 note；报名队伍由 team 回写，避免把结构化 note 改散 */
    if (body.note != null && body.team == null) rows[idx].note = str(body.note, 500)
    /* 评奖：只接受约定码值，空串表示撤销评奖；非法值不入库 */
    if (body.award != null) {
      const award = str(body.award, 20)
      if (['', 'first', 'second', 'third', 'excellent'].includes(award)) rows[idx].award = award
    }
    rows[idx].updatedBy = user.email
    rows[idx].updatedAt = new Date().toISOString()
    writeJsonlAtomic(FILES.leads, rows)
    return json(res, 200, { ok: true, item: { id: String(idx), ...rows[idx] } })
  }
  if ((m = sub.match(/^\/leads\/(\d+)$/)) && method === 'DELETE') {
    if (!hasPerm(user, 'leads.delete')) return json(res, 403, { error: 'forbidden' })
    const idx = Number(m[1])
    const rows = readJsonl(FILES.leads)
    if (!rows[idx]) return json(res, 404, { error: 'not-found' })
    const [removed] = rows.splice(idx, 1)
    writeJsonlAtomic(FILES.leads, rows)
    recordAudit({
      actor: user,
      action: 'lead.delete',
      target: String(idx),
      diff: [{ path: 'name', from: removed.name || null, to: null }, { path: 'org', from: removed.org || null, to: null }],
      ip,
    })
    return json(res, 200, { ok: true })
  }

  /* --- 用户管理 --- */
  if (sub === '/users' && method === 'GET') {
    /* 列表：manager/admin/owner 都可读（users.read）；写操作需 users.manage */
    if (!hasPerm(user, 'users.read')) return json(res, 403, { error: 'forbidden' })
    return json(res, 200, { items: loadUsers().map(publicUser), roles: Object.keys(ROLES).filter((r) => !['owner', 'editor', 'viewer'].includes(r)) })
  }
  if (sub === '/users' && method === 'POST') {
    if (!hasPerm(user, 'users.manage')) return json(res, 403, { error: 'forbidden' })
    const body = await readBody(req).catch(() => ({}))
    const email = cleanEmail(body.email)
    const role = ROLES[body.role] ? body.role : 'ops'
    const pw = String(body.password || '')
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(res, 422, { error: 'bad-email' })
    if (pw.length < 8) return json(res, 422, { error: 'weak', message: '初始密码至少 8 位' })
    const users = loadUsers()
    if (users.some((u) => u.email === email)) return json(res, 409, { error: 'exists' })
    const nu = { id: crypto.randomUUID(), email, name: str(body.name, 40) || email.split('@')[0], role, perms: [], tv: 0, disabled: false, hash: hashPassword(pw), createdAt: new Date().toISOString() }
    saveUsers([...users, nu])
    recordAudit({ actor: user, action: 'user.create', target: nu.id, diff: [{ path: 'role', from: null, to: role }, { path: 'email', from: null, to: email }], ip })
    return json(res, 200, { user: publicUser(nu) })
  }
  if ((m = sub.match(/^\/users\/([\w-]+)(\/password)?$/))) {
    if (!hasPerm(user, 'users.manage')) return json(res, 403, { error: 'forbidden' })
    const users = loadUsers()
    const target = users.find((u) => u.id === m[1])
    if (!target) return json(res, 404, { error: 'not-found' })
    const owners = users.filter((u) => u.role === 'owner' && !u.disabled)
    if (method === 'PATCH') {
      const body = await readBody(req).catch(() => ({}))
      const before = { role: target.role, name: target.name, disabled: !!target.disabled }
      if (body.role && ROLES[body.role]) {
        if (target.role === 'owner' && body.role !== 'owner' && owners.length <= 1) return json(res, 409, { error: 'last-owner', message: '不能降级最后一个 owner' })
        target.role = body.role
      }
      if (body.name != null) target.name = str(body.name, 40) || target.name
      if (typeof body.disabled === 'boolean') {
        if (target.id === user.id) return json(res, 409, { error: 'self', message: '不能禁用自己' })
        if (target.role === 'owner' && body.disabled && owners.length <= 1) return json(res, 409, { error: 'last-owner' })
        target.disabled = body.disabled
        target.tv = (target.tv || 0) + 1
      }
      saveUsers(users)
      const after = { role: target.role, name: target.name, disabled: !!target.disabled }
      const patchDiff = diffContent(before, after)
      if (patchDiff.length) recordAudit({ actor: user, action: 'user.update', target: target.id, diff: patchDiff, ip })
      return json(res, 200, { user: publicUser(target) })
    }
    if (method === 'POST' && m[2] === '/password') {
      const body = await readBody(req).catch(() => ({}))
      const pw = String(body.password || '')
      if (pw.length < 8) return json(res, 422, { error: 'weak' })
      target.hash = hashPassword(pw)
      target.tv = (target.tv || 0) + 1
      saveUsers(users)
      recordAudit({ actor: user, action: 'user.password.reset', target: target.id, ip })
      return json(res, 200, { ok: true })
    }
    if (method === 'DELETE') {
      if (target.id === user.id) return json(res, 409, { error: 'self', message: '不能删除自己' })
      if (target.role === 'owner' && owners.length <= 1) return json(res, 409, { error: 'last-owner' })
      saveUsers(users.filter((u) => u.id !== target.id))
      recordAudit({ actor: user, action: 'user.delete', target: target.id, diff: [{ path: 'email', from: target.email, to: null }], ip })
      return json(res, 200, { ok: true })
    }
  }

  /* --- 访问统计（analytics.read） / SEO 与 GEO 审计（audit.read）---
     数据量 demo 级，一次 loadWindow 拼回 N 天的 visits，reducer 内存聚合。
     ownHosts 从 Host 头取，供 sources 分桶时把“站内自跳”剔出去。 */
  if (sub === '/seo' || sub === '/geo') {
    if (!hasPerm(user, 'audit.read')) return json(res, 403, { error: 'forbidden' })
    const q = new URLSearchParams((req.url || '').split('?')[1] || '')
    const days = Math.min(180, Math.max(1, Number(q.get('days')) || 30))
    if (sub === '/seo') return json(res, 200, seoAudit())
    const { rows } = loadWindow(days)
    return json(res, 200, geoAudit({ rows }))
  }
  if (sub.startsWith('/stats/')) {
    if (!hasPerm(user, 'analytics.read')) return json(res, 403, { error: 'forbidden' })
    const q = new URLSearchParams((req.url || '').split('?')[1] || '')
    const days = Math.min(180, Math.max(1, Number(q.get('days')) || 30))
    const { rows } = loadWindow(days)
    if (sub === '/stats/overview') return json(res, 200, { days, ...getOverview(rows) })
    if (sub === '/stats/daily') return json(res, 200, { days, items: getDaily(rows, days) })
    if (sub === '/stats/regions') return json(res, 200, { days, ...getRegions(rows) })
    if (sub === '/stats/pages') {
      const limit = Math.min(100, Math.max(1, Number(q.get('limit')) || 20))
      return json(res, 200, { days, items: getPages(rows, limit) })
    }
    if (sub === '/stats/sources') {
      const host = String(req.headers.host || '').split(':')[0].toLowerCase()
      const ownHosts = [host, 'localhost', '127.0.0.1'].filter(Boolean)
      return json(res, 200, { days, items: getSources(rows, ownHosts) })
    }
    if (sub === '/stats/bots') return json(res, 200, { days, items: getBots(rows) })
    if (sub === '/stats/devices') return json(res, 200, { days, items: getDevices(rows) })
    return json(res, 404, { error: 'no-route' })
  }

  /* --- 内容编辑 --- */
  if (sub === '/content' && method === 'GET') {
    if (!hasPerm(user, 'content.read')) return json(res, 403, { error: 'forbidden' })
    return json(res, 200, { content: readPublishedContent() })
  }
  if (sub === '/content' && method === 'PUT') {
    if (!hasPerm(user, 'content.manage')) return json(res, 403, { error: 'forbidden' })
    const body = await readBody(req).catch(() => ({}))
    if (!isPlainObj(body)) return json(res, 422, { error: 'bad-patch' })
    /* 从请求体里剥出 _note（可选备注）；剩余部分才进入 overlay，避免污染发布内容 */
    const note = typeof body._note === 'string' ? body._note : ''
    const patch = { ...body }
    delete patch._note
    /* 嵌套 overlay：只把被编辑的叶子盖到已发布内容上，官网侧同样深合并到 site.js 默认 */
    const before = readPublishedContent()
    const after = mergeContent(before, patch)
    // 存储上一次发布快照供回滚
    writeJsonAtomic(FILES.contentPrev || FILES.content.replace('content.json', 'content.prev.json'), before)
    writeJsonAtomic(FILES.content, after)
    auditContentPublish({ actor: user, before, after, note, ip })
    return json(res, 200, { ok: true, content: after })
  }
  /* 回滚到上一次发布快照 */
  if (sub === '/content/rollback' && method === 'POST') {
    if (!hasPerm(user, 'content.manage')) return json(res, 403, { error: 'forbidden' })
    const prevFile = FILES.contentPrev || FILES.content.replace('content.json', 'content.prev.json')
    const prev = readJson(prevFile, null)
    if (!prev) return json(res, 400, { error: 'no-rollback', message: '无可回滚的历史快照' })
    const current = readPublishedContent()
    writeJsonAtomic(FILES.content, prev)
    writeJsonAtomic(prevFile, current) // 双向交换，支持 “回滚回来”
    auditContentPublish({ actor: user, before: current, after: prev, note: 'rollback', ip })
    return json(res, 200, { ok: true, content: prev })
  }

  /* --- 操作日志 --- */
  if (sub === '/audit' && method === 'GET') {
    if (!hasPerm(user, 'audit.read')) return json(res, 403, { error: 'forbidden' })
    const q = new URLSearchParams((req.url || '').split('?')[1] || '')
    const r = listAudits({
      days: Number(q.get('days')) || 30,
      userId: q.get('user') || undefined,
      action: q.get('action') || undefined,
      limit: Number(q.get('limit')) || 100,
      offset: Number(q.get('offset')) || 0,
    })
    return json(res, 200, r)
  }

  return json(res, 404, { error: 'no-route' })
}

/* 供 ai-proxy 独立进程 / 测试：确保 owner 就绪 */
export function ensureAdminBoot() {
  if (!adminEnabled()) return { enabled: false, owners: 0 }
  const users = bootstrap()
  return { enabled: true, owners: users.filter((u) => u.role === 'owner' && !u.disabled).length }
}
