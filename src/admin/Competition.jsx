/* ============================================================
 * 后台 · 竞赛报名
 * ------------------------------------------------------------
 * 官网报名表把队伍信息压进线索的 note：
 *   队伍:xxx | 成员:A、B、C、D | 指导:E、F | 邮箱:x | 备注:y
 * 这里按 source=competition-2026 取线索，再把 note 解析回队列表。
 * 修改报名信息走 PATCH /leads/:id 的 team 字段（服务端重新拼 note 并同步
 * phones/classes/sids），状态流转与评奖共用同一接口；删除走 DELETE /leads/:id。
 * 权限：编辑需 leads.update，删除需 leads.delete（运营角色两者都有）。
 * ============================================================ */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Building2, Download, FileSpreadsheet, GraduationCap, Inbox as InboxIcon, Pencil, RefreshCw, Search, Trash2, Trophy, Users } from 'lucide-react'
import * as api from '../lib/adminApi'
import { useAuth } from './AuthContext'
import {
  Badge, Banner, Btn, Card, EmptyState, Field, Input, Modal, PageFade, Select, Skeleton, Textarea, cx, useToast,
} from './ui'

const SOURCE = 'competition-2026'
const LIMIT = 500

const STATUSES = [
  { value: 'new', label: '新报名', tone: 'brand' },
  { value: 'follow-up', label: '跟进中', tone: 'amber' },
  { value: 'contacted', label: '已联系', tone: 'green' },
  { value: 'invalid', label: '无效', tone: 'red' },
]
const statusMeta = (v) => STATUSES.find((s) => s.value === v) || STATUSES[0]

/* 评奖：与官网奖励办法一致的四个奖项，空值表示尚未评奖 */
const AWARDS = [
  { value: '', label: '未评奖', tone: 'neutral' },
  { value: 'first', label: '一等奖', tone: 'amber' },
  { value: 'second', label: '二等奖', tone: 'brand' },
  { value: 'third', label: '三等奖', tone: 'neutral' },
  { value: 'excellent', label: '优秀奖', tone: 'green' },
]
const awardMeta = (v) => AWARDS.find((a) => a.value === v) || AWARDS[0]

const fmtTime = (iso) => {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/* note 是「键:值 | 键:值」的扁平串，按分隔符拆回队伍字段 */
function parseNote(note = '') {
  const out = { team: '', college: '', members: [], advisors: [], email: '', extra: '' }
  for (const part of String(note).split(' | ')) {
    const at = part.indexOf(':')
    if (at < 0) continue
    const k = part.slice(0, at).trim()
    const v = part.slice(at + 1).trim()
    if (k === '队伍') out.team = v
    else if (k === '学院') out.college = v
    else if (k === '成员') out.members = v.split('、').map((s) => s.trim()).filter(Boolean)
    else if (k === '指导') out.advisors = v.split('、').map((s) => s.trim()).filter(Boolean)
    else if (k === '邮箱') out.email = v
    else if (k === '备注') out.extra = v
  }
  return out
}

export default function Competition() {
  const { can } = useAuth()
  const toast = useToast()
  const canEdit = can('leads.update')
  const canDelete = can('leads.delete')

  const [rows, setRows] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [filters, setFilters] = useState({ q: '', status: '' })
  const [active, setActive] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setErr('')
    try {
      const r = await api.listLeads({ ...filters, source: SOURCE, limit: LIMIT })
      setRows(r.items || [])
      setTotal(r.total || 0)
    } catch (e) {
      setErr(e.message)
      setRows([])
    } finally {
      setLoading(false)
    }
  }, [filters])

  useEffect(() => {
    const t = setTimeout(load, filters.q ? 260 : 0)
    return () => clearTimeout(t)
  }, [load, filters.q])

  const teams = useMemo(
    () =>
      rows.map((r) => {
        const p = parseNote(r.note)
        const members = p.members.length ? p.members : [r.name].filter(Boolean)
        return {
          ...r,
          team: p.team,
          college: r.college || p.college,
          members,
          advisors: Array.isArray(r.advisors) && r.advisors.length ? r.advisors : p.advisors,
          advisorPhones: Array.isArray(r.advisorPhones) ? r.advisorPhones : [],
          email: p.email,
          extra: p.extra,
          phones: Array.isArray(r.phones) ? r.phones : [],
          colleges: Array.isArray(r.colleges) ? r.colleges : [],
          classes: Array.isArray(r.classes) ? r.classes : [],
          sids: Array.isArray(r.sids) ? r.sids : [],
        }
      }),
    [rows],
  )

  const stats = useMemo(() => {
    const players = teams.reduce((n, t) => n + t.members.length, 0)
    const advisors = teams.reduce((n, t) => n + t.advisors.length, 0)
    const schools = new Set(teams.map((t) => (t.org || '').trim()).filter(Boolean)).size
    return [
      { k: '报名队伍', v: total, icon: Trophy },
      { k: '参赛选手', v: players, icon: Users },
      { k: '指导教师', v: advisors, icon: GraduationCap },
      { k: '覆盖院校', v: schools, icon: Building2 },
    ]
  }, [teams, total])

  const setF = (k) => (e) => setFilters((f) => ({ ...f, [k]: e.target.value }))

  const saveTeam = async (patch) => {
    try {
      const r = await api.updateLead(active.id, patch)
      setRows((list) => list.map((x) => (x.id === active.id ? { ...x, ...r.item } : x)))
      setActive((a) => ({ ...a, ...r.item }))
      toast('已保存', 'success')
      return true
    } catch (e) {
      toast(e.message || '保存失败', 'error')
      return false
    }
  }

  const deleteTeam = async () => {
    try {
      await api.deleteLead(active.id)
      setRows((list) => list.filter((x) => x.id !== active.id))
      setTotal((n) => Math.max(0, n - 1))
      setActive(null)
      toast('已删除报名', 'success')
    } catch (e) {
      toast(e.message || '删除失败', 'error')
    }
  }

  return (
    <PageFade className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-bold tracking-tight text-ink-900">竞赛报名</h1>
          <p className="mt-1 text-[13px] text-ink-500">
            2026 全国数智财经综合应用大赛 · 报名期 2026.12.01 — 12.18
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Btn variant="ghost" size="sm" onClick={load}>
            <RefreshCw className={cx('h-3.5 w-3.5', loading && 'animate-spin')} />
            刷新
          </Btn>
          <a href={api.leadsCsvUrl({ source: SOURCE })}>
            <Btn variant="ghost" size="sm">
              <Download className="h-3.5 w-3.5" />
              导出 CSV
            </Btn>
          </a>
          <a href={api.leadsXlsxUrl({ source: SOURCE })}>
            <Btn variant="dark" size="sm">
              <FileSpreadsheet className="h-3.5 w-3.5" />
              导出 Excel
            </Btn>
          </a>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {stats.map((s) => {
          const Icon = s.icon
          return (
            <Card key={s.k} className="p-4">
              <div className="flex items-center justify-between">
                <span className="text-[12px] text-ink-500">{s.k}</span>
                <Icon className="h-4 w-4 text-ink-300" strokeWidth={1.8} />
              </div>
              <p className="mt-2 text-[26px] font-bold leading-none tabular-nums text-ink-900">{s.v}</p>
            </Card>
          )
        })}
      </div>

      <Card className="p-3">
        <div className="grid gap-2.5 sm:grid-cols-[1fr_200px]">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-400" />
            <Input
              className="pl-9"
              placeholder="搜索队伍 / 院校 / 队长 / 电话"
              value={filters.q}
              onChange={setF('q')}
              aria-label="搜索报名队伍"
            />
          </div>
          <Select value={filters.status} onChange={setF('status')} aria-label="按状态筛选">
            <option value="">全部状态</option>
            {STATUSES.map((s) => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </Select>
        </div>
      </Card>

      <Banner>{err}</Banner>

      <Card className="overflow-hidden">
        {loading && !teams.length ? (
          <div className="p-5"><Skeleton lines={8} /></div>
        ) : !teams.length ? (
          <EmptyState
            icon={InboxIcon}
            title={filters.q || filters.status ? '没有符合条件的队伍' : '还没有报名队伍'}
            hint={filters.q || filters.status ? '试着放宽关键词或状态。' : '官网报名表提交后会实时出现在这里。'}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1140px] text-left text-[13px]">
              <thead className="border-b border-ink-900/8 bg-mist-100/60 text-[12px] text-ink-500">
                <tr>
                  <th className="px-4 py-2.5 font-medium">提交时间</th>
                  <th className="px-4 py-2.5 font-medium">队伍</th>
                  <th className="px-4 py-2.5 font-medium">院校 / 赛区</th>
                  <th className="px-4 py-2.5 font-medium">队长学院</th>
                  <th className="px-4 py-2.5 font-medium">队长</th>
                  <th className="px-4 py-2.5 font-medium">队员</th>
                  <th className="px-4 py-2.5 font-medium">指导教师</th>
                  <th className="px-4 py-2.5 font-medium">状态</th>
                  <th className="px-4 py-2.5 font-medium">奖项</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-900/6">
                {teams.map((t) => {
                  const sm = statusMeta(t.status)
                  return (
                    <tr
                      key={t.id}
                      tabIndex={0}
                      role="button"
                      aria-label={`查看 ${t.team || t.org || '该'} 队伍详情`}
                      onClick={() => setActive(t)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setActive(t) }
                      }}
                      className="cursor-pointer transition-colors even:bg-mist-50/40 hover:bg-mist-100/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-inset"
                    >
                      <td className="whitespace-nowrap px-4 py-3 tabular-nums text-ink-500">{fmtTime(t.ts)}</td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-ink-900">{t.team || '未命名队伍'}</div>
                        <div className="text-[12px] text-ink-400">{t.email || '—'}</div>
                      </td>
                      <td className="max-w-[220px] px-4 py-3">
                        <div className="truncate text-ink-700">{t.org || '—'}</div>
                        <div className="truncate text-[12px] text-ink-400">{t.region || '—'}</div>
                      </td>
                      <td className="max-w-[160px] px-4 py-3">
                        <div className="truncate text-ink-700" title="队长所在学院">{t.college || '—'}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-ink-900">{t.name || '—'}</div>
                        <div className="tabular-nums text-ink-400">{t.phone || '—'}</div>
                      </td>
                      <td className="px-4 py-3">
                        <span className={cx('font-medium tabular-nums', t.members.length === 4 ? 'text-ink-700' : 'text-amber-600')}>
                          {t.members.length}
                        </span>
                        <span className="text-ink-400"> / 4</span>
                      </td>
                      <td className="max-w-[160px] px-4 py-3">
                        <div className="truncate text-ink-700">{t.advisors.join('、') || '—'}</div>
                      </td>
                      <td className="px-4 py-3"><Badge tone={sm.tone}>{sm.label}</Badge></td>
                      <td className="px-4 py-3">
                        {t.award ? (
                          <Badge tone={awardMeta(t.award).tone}>{awardMeta(t.award).label}</Badge>
                        ) : (
                          <span className="text-ink-300">—</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {total > LIMIT && (
        <p className="text-center text-[12px] text-ink-400">
          共 {total} 支队伍，当前显示最近 {LIMIT} 支；请用搜索或状态筛选缩小范围。
        </p>
      )}

      <Modal open={!!active} onClose={() => setActive(null)} title="报名详情">
        {active && (
          <TeamDetail
            team={active}
            canEdit={canEdit}
            canDelete={canDelete}
            onSave={saveTeam}
            onDelete={deleteTeam}
          />
        )}
      </Modal>
    </PageFade>
  )
}

/* 报名信息 ↔ 表单：成员按 4 行对齐，队长固定在第 1 行 */
function teamToForm(team) {
  return {
    team: team.team || '',
    org: team.org || '',
    region: team.region || '',
    email: team.email || '',
    extra: team.extra || '',
    adv1: team.advisors[0] || '',
    adv2: team.advisors[1] || '',
    adv1Phone: team.advisorPhones[0] || '',
    adv2Phone: team.advisorPhones[1] || '',
    members: Array.from({ length: 4 }, (_, i) => ({
      name: team.members[i] || '',
      phone: team.phones[i] || '',
      /* 老报名只有队伍级学院，回填到队长一行，避免编辑时被判为空 */
      college: team.colleges[i] || (i === 0 ? team.college || '' : ''),
      cls: team.classes[i] || '',
      sid: team.sids[i] || '',
    })),
  }
}

function TeamDetail({ team, canEdit, canDelete, onSave, onDelete }) {
  const [status, setStatus] = useState(team.status || 'new')
  const [award, setAward] = useState(team.award || '')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [editing, setEditing] = useState(false)
  const [confirmDel, setConfirmDel] = useState(false)
  const [form, setForm] = useState(() => teamToForm(team))

  useEffect(() => {
    setStatus(team.status || 'new')
    setAward(team.award || '')
    setForm(teamToForm(team))
    setEditing(false)
    setConfirmDel(false)
  }, [team])

  const trackDirty = status !== (team.status || 'new') || award !== (team.award || '')
  const sm = statusMeta(team.status)
  const am = awardMeta(team.award)

  const setF = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }))
  const setM = (i, k) => (e) =>
    setForm((f) => ({ ...f, members: f.members.map((m, j) => (j === i ? { ...m, [k]: e.target.value } : m)) }))

  const saveTrack = async () => {
    setSaving(true)
    await onSave({ status, award })
    setSaving(false)
  }

  const submitEdit = async () => {
    if (saving) return
    setSaving(true)
    const advisorPairs = [
      [form.adv1, form.adv1Phone],
      [form.adv2, form.adv2Phone],
    ]
      .map(([name, phone]) => [name.trim(), phone.trim()])
      .filter(([name]) => name)
    const ok = await onSave({
      status,
      award,
      team: {
        team: form.team,
        org: form.org,
        region: form.region,
        email: form.email,
        extra: form.extra,
        advisors: advisorPairs.map(([name]) => name),
        advisorPhones: advisorPairs.map(([, phone]) => phone),
        members: form.members
          .map((m) => ({
            name: m.name.trim(),
            phone: m.phone.trim(),
            college: m.college.trim(),
            cls: m.cls.trim(),
            sid: m.sid.trim(),
          }))
          .filter((m) => m.name),
      },
    })
    setSaving(false)
    if (ok) setEditing(false)
  }

  const handleDelete = async () => {
    if (deleting) return
    setDeleting(true)
    await onDelete()
    setDeleting(false)
  }

  const rows = [
    ['队伍名称', team.team || '未命名队伍'],
    ['院校', team.org],
    ['所在赛区', team.region],
    ['队长', team.name],
    ['手机号', team.phone],
    ['电子邮箱', team.email],
    ['提交时间', fmtTime(team.ts)],
    ['来源', team.source],
  ]

  return (
    <div className="space-y-5">
      {editing ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="队伍名称"><Input value={form.team} onChange={setF('team')} /></Field>
            <Field label="院校" required><Input value={form.org} onChange={setF('org')} /></Field>
            <Field label="所在赛区"><Input value={form.region} onChange={setF('region')} /></Field>
            <Field label="电子邮箱"><Input type="email" value={form.email} onChange={setF('email')} /></Field>
          </div>

          <div>
            <p className="mb-2 text-[12px] font-medium text-ink-500">参赛成员（第 1 名为队长，最多 4 名）</p>
            <div className="space-y-2">
              {form.members.map((m, i) => (
                <div key={i} className="rounded-xl border border-ink-900/8 bg-mist-50/60 p-3">
                  <div className="mb-2 flex items-center gap-2">
                    <span className="font-mono text-[10px] text-ink-400">{String(i + 1).padStart(2, '0')}</span>
                    {i === 0 && <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[10px] text-brand">队长</span>}
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Field label="姓名"><Input value={m.name} onChange={setM(i, 'name')} /></Field>
                    <Field label="手机号"><Input value={m.phone} onChange={setM(i, 'phone')} inputMode="numeric" /></Field>
                    <Field label="学院"><Input value={m.college} onChange={setM(i, 'college')} /></Field>
                    <Field label="班级"><Input value={m.cls} onChange={setM(i, 'cls')} /></Field>
                    <Field label="学号"><Input value={m.sid} onChange={setM(i, 'sid')} /></Field>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="指导教师 01" required><Input value={form.adv1} onChange={setF('adv1')} /></Field>
            <Field label="指导教师 01 手机号" required>
              <Input value={form.adv1Phone} onChange={setF('adv1Phone')} inputMode="numeric" />
            </Field>
            <Field label="指导教师 02"><Input value={form.adv2} onChange={setF('adv2')} /></Field>
            <Field label="指导教师 02 手机号">
              <Input value={form.adv2Phone} onChange={setF('adv2Phone')} inputMode="numeric" />
            </Field>
          </div>
          <Field label="报名备注">
            <Textarea value={form.extra} onChange={setF('extra')} rows={3} />
          </Field>
        </>
      ) : (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 rounded-xl border border-ink-900/8 bg-white px-4 py-3 text-[13px]">
            {rows.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-ink-400">{k}</dt>
                <dd className="min-w-0 break-words text-ink-900">{v || <span className="text-ink-400">—</span>}</dd>
              </div>
            ))}
          </dl>

          <div>
            <p className="mb-2 flex items-center gap-2 text-[12px] font-medium text-ink-500">
              参赛成员
              <span className={cx('tabular-nums', team.members.length === 4 ? 'text-ink-400' : 'text-amber-600')}>
                {team.members.length} / 4
              </span>
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {team.members.map((m, i) => (
                <div key={`${m}-${i}`} className="rounded-xl border border-ink-900/8 bg-mist-50/60 px-3 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[10px] text-ink-400">{String(i + 1).padStart(2, '0')}</span>
                    <span className="text-[13px] font-medium text-ink-900">{m}</span>
                    {i === 0 && <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[10px] text-brand">队长</span>}
                  </div>
                  <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11.5px]">
                    <dt className="text-ink-400">手机号</dt>
                    <dd className="tabular-nums text-ink-600">{team.phones[i] || '—'}</dd>
                    <dt className="text-ink-400">学院</dt>
                    <dd className="text-ink-600">{team.colleges[i] || (i === 0 ? team.college : '') || '—'}</dd>
                    <dt className="text-ink-400">班级</dt>
                    <dd className="text-ink-600">{team.classes[i] || '—'}</dd>
                    <dt className="text-ink-400">学号</dt>
                    <dd className="tabular-nums text-ink-600">{team.sids[i] || '—'}</dd>
                  </dl>
                </div>
              ))}
            </div>
          </div>

          {team.advisors.length > 0 && (
            <div>
              <p className="mb-2 text-[12px] font-medium text-ink-500">指导教师</p>
              <div className="flex flex-wrap gap-2">
                {team.advisors.map((a, i) => (
                  <span key={`${a}-${i}`} className="rounded-lg border border-ink-900/8 bg-white px-2.5 py-1.5 text-[12.5px] text-ink-800">
                    <span className="font-medium">{a}</span>
                    {team.advisorPhones[i] && (
                      <span className="ml-1.5 tabular-nums text-ink-500">{team.advisorPhones[i]}</span>
                    )}
                  </span>
                ))}
              </div>
            </div>
          )}

          {team.extra && (
            <div>
              <p className="mb-1.5 text-[12px] font-medium text-ink-500">报名备注</p>
              <p className="rounded-xl bg-mist-100 px-4 py-3 text-[13px] leading-relaxed text-ink-700">{team.extra}</p>
            </div>
          )}
        </>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="跟进状态" hint={`当前：${sm.label}`}>
          <Select value={status} onChange={(e) => setStatus(e.target.value)} disabled={!canEdit}>
            {STATUSES.map((s) => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </Select>
        </Field>

        <Field label="评奖" hint={`当前：${am.label}`}>
          <Select value={award} onChange={(e) => setAward(e.target.value)} disabled={!canEdit}>
            {AWARDS.map((a) => (
              <option key={a.value || 'none'} value={a.value}>{a.label}</option>
            ))}
          </Select>
        </Field>
      </div>

      {!canEdit && !canDelete ? (
        <Banner kind="success">当前角色为只读，无法修改或删除报名信息。</Banner>
      ) : editing ? (
        <div className="flex justify-end gap-2 pt-1">
          <Btn variant="ghost" onClick={() => setEditing(false)}>取消</Btn>
          <Btn variant="primary" loading={saving} onClick={submitEdit}>保存修改</Btn>
        </div>
      ) : confirmDel ? (
        <div className="space-y-3 rounded-xl border border-[#DC2626]/25 bg-[#DC2626]/[0.04] p-4">
          <p className="text-[13px] leading-relaxed text-[#B91C1C]">
            删除后不可恢复，确认删除「{team.team || team.name || '该队伍'}」的报名吗？
          </p>
          <div className="flex justify-end gap-2">
            <Btn variant="ghost" size="sm" onClick={() => setConfirmDel(false)}>取消</Btn>
            <Btn variant="danger" size="sm" loading={deleting} onClick={handleDelete}>确认删除</Btn>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {canDelete && (
            <Btn variant="danger" onClick={() => setConfirmDel(true)}>
              <Trash2 className="h-3.5 w-3.5" />
              删除报名
            </Btn>
          )}
          {canEdit && (
            <Btn variant="ghost" onClick={() => setEditing(true)}>
              <Pencil className="h-3.5 w-3.5" />
              编辑报名信息
            </Btn>
          )}
          {canEdit && (
            <Btn variant="primary" loading={saving} disabled={!trackDirty} onClick={saveTrack}>
              保存
            </Btn>
          )}
        </div>
      )}
    </div>
  )
}
