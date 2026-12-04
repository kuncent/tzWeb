import { useEffect, useState } from 'react'
import { Search, X } from 'lucide-react'

/* ============================================================
 * 报名结果查询弹窗
 * ------------------------------------------------------------
 * 输入队长/成员姓名或报名手机号，向 /api/ai/competition/query 精确匹配，
 * 返回队伍、成员学院与班级、报名状态、奖项。接口不回手机号与学号。
 * ============================================================ */

const STATUS = {
  new: { label: '报名成功', cls: 'bg-[#e8f7ee] text-[#1a7f45]' },
  'follow-up': { label: '审核中', cls: 'bg-[#fff6e3] text-[#9a6a00]' },
  contacted: { label: '已联系', cls: 'bg-[#e9f2ff] text-[#1f5f9e]' },
  invalid: { label: '报名无效', cls: 'bg-[#fdecec] text-[#b3261e]' },
}

const AWARD = { first: '一等奖', second: '二等奖', third: '三等奖', excellent: '优秀奖' }

const fmtTime = (iso) => {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export default function CompetitionQuery({ open, onClose }) {
  const [keyword, setKeyword] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [result, setResult] = useState(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  useEffect(() => {
    if (open) return
    setBusy(false)
    setErr('')
    setResult(null)
  }, [open])

  if (!open) return null

  const submit = async (e) => {
    e.preventDefault()
    const kw = keyword.trim()
    if (!kw) {
      setErr('请输入姓名或手机号')
      return
    }
    setBusy(true)
    setErr('')
    setResult(null)
    try {
      const res = await fetch('/api/ai/competition/query', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keyword: kw }),
      })
      const j = await res.json().catch(() => null)
      if (!res.ok) throw new Error(j?.fields?.keyword || j?.message || '查询失败，请稍后再试')
      setResult(j)
    } catch (e2) {
      setErr(e2.message || '网络异常，请稍后再试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[90] flex items-start justify-center overflow-y-auto bg-[#06101f]/60 px-4 py-10 backdrop-blur-sm sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="报名结果查询"
      onClick={onClose}
      data-lenis-prevent-wheel
    >
      <div
        className="w-full max-w-[600px] rounded-[20px] border border-[#0b2038]/10 bg-white p-6 shadow-[0_40px_90px_-30px_rgba(6,16,31,0.55)] sm:p-8"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-[20px] font-extrabold tracking-tight text-[#0b2038]">报名结果查询</h3>
            <p className="mt-1.5 text-[13px] leading-relaxed text-[#5b6b7f]">
              输入队长或任一位成员的姓名，或报名时填写的手机号。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-[#5b6b7f] transition-colors hover:bg-[#0b2038]/[0.06] hover:text-[#0b2038]"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        <form onSubmit={submit} className="mt-5">
          <div className="flex gap-2">
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="姓名或 11 位手机号"
              maxLength={40}
              className="h-11 min-w-0 flex-1 rounded-xl border border-[#0b2038]/15 bg-[#f7fafe] px-3.5 text-[14px] text-[#0b2038] outline-none transition-colors placeholder:text-[#96a2b2] focus:border-[#b0812f]/60 focus:bg-white"
            />
            <button
              type="submit"
              disabled={busy}
              className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-[linear-gradient(135deg,#f9e2b4,#e8b863_60%,#cf9c37)] px-5 text-[14px] font-bold text-[#241704] transition-opacity disabled:opacity-60"
            >
              <Search className="h-4 w-4" />
              {busy ? '查询中' : '查询'}
            </button>
          </div>
          {err && <p className="mt-2 text-[12.5px] text-[#c0392b]">{err}</p>}
        </form>

        {result && (
          <div className="mt-5">
            {result.items?.length ? (
              <>
                <p className="text-[12.5px] text-[#5b6b7f]">
                  共找到 <b className="tabular-nums text-[#0b2038]">{result.total}</b> 条报名记录
                  {result.total > result.items.length && '，以下展示最近 10 条'}
                </p>
                <div className="mt-3 max-h-[46vh] space-y-3 overflow-y-auto pr-1" data-lenis-prevent-wheel>
                  {result.items.map((t, idx) => {
                    const st = STATUS[t.status] || STATUS.new
                    return (
                      <article key={idx} className="rounded-2xl border border-[#0b2038]/10 bg-[#f7fafe] p-4">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[15px] font-bold text-[#0b2038]">{t.team}</span>
                          <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${st.cls}`}>{st.label}</span>
                          {t.award && (
                            <span className="rounded-full bg-[#fdf3dd] px-2 py-0.5 text-[11px] font-semibold text-[#8a5c12]">
                              {AWARD[t.award] || t.award}
                            </span>
                          )}
                        </div>
                        <p className="mt-1.5 text-[12.5px] text-[#5b6b7f]">
                          {[t.org, t.college, t.region].filter(Boolean).join(' · ') || '—'}
                        </p>
                        <div className="mt-2.5 grid gap-1.5 sm:grid-cols-2">
                          {t.members.map((m, i) => (
                            <div key={i} className="flex items-baseline gap-2 text-[12.5px]">
                              <span className="font-medium text-[#0b2038]">{m.name}</span>
                              {i === 0 && <span className="rounded bg-[#0b2038]/[0.08] px-1.5 py-px text-[10px] text-[#0b2038]">队长</span>}
                              <span className="min-w-0 truncate text-[#7a8797]">
                                {[m.college, m.cls].filter(Boolean).join(' · ') || '—'}
                              </span>
                            </div>
                          ))}
                        </div>
                        {t.advisors?.length > 0 && (
                          <p className="mt-2 text-[12px] text-[#7a8797]">指导教师：{t.advisors.join('、')}</p>
                        )}
                        <p className="mt-2 text-[11.5px] text-[#96a2b2]">提交时间 {fmtTime(t.ts)}</p>
                      </article>
                    )
                  })}
                </div>
              </>
            ) : (
              <div className="rounded-2xl border border-dashed border-[#0b2038]/15 bg-[#f7fafe] px-4 py-6 text-center text-[13px] text-[#5b6b7f]">
                未查询到报名记录，请核对姓名或手机号；如有疑问请联系报名咨询。
              </div>
            )}
          </div>
        )}

        <p className="mt-5 text-[11.5px] leading-relaxed text-[#96a2b2]">
          为保护隐私，查询结果不展示手机号与学号。仅支持已提交报名的参赛队伍。
        </p>
      </div>
    </div>
  )
}
