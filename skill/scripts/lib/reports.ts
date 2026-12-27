// The reports: the short text report and the JSON one, both measured from a session's log. The types stay loose:
// every value here is a log record read by key.
const fs = process.getBuiltinModule('node:fs')
const path = process.getBuiltinModule('node:path')
import { comma, cpHead, fixed, fmtPercent, format, get, has, isOsError, splitLines, type Cfg, type Changed, type Rec } from './base.ts'
import { answerText, git, scope } from './gates.ts'
import { rechecked, reviewed } from './review.ts'
import { job, turnKind } from './stats.ts'
import { NEXT, SEVERITY } from './texts.ts'
import type { Session } from './session.ts'

/** Tokens in thousands, one decimal, as `kilo` printed them: 12345 becomes "12.3k". */
export function kilo(n: number): string {
  return fixed(n / 1000, 1) + 'k'
}

/** Cached share of the input tokens, over the turns where the provider reported it. None if it never did. */
export function cachedShare(usage: Rec[]): number | null {
  const known = (usage).filter((u: any) => u['hit'] !== null)
  if (!known.length) return null
  const hit = known.reduce((n: number, u: any) => n + u['hit'], 0)
  const prompt = known.reduce((n: number, u: any) => n + u['prompt'], 0)
  return hit / Math.max(1, prompt)
}

/** One line per turn: input tokens, cache hits and misses, output tokens, and what the script did. */
export function turnLine(s: Session, turn: number): string {
  const S = s as any
  const u = (S.of('usage')).slice().reverse().find((r: any) => r['turn'] === turn)!
  const hit = u['hit'] === null ? '?' : u['hit']
  const miss = u['hit'] === null ? '?' : u['prompt'] - u['hit']
  let acts = (S.of('ledger')).filter((r: any) => r['turn'] === turn).map((r: any) => {
    let act = cpHead(`${r['fn']} ${r['arg']}`, 50).replace(/\n/g, ' ')
    act += has(r, 'err') ? ' ✗' : r['fn'] === 'sh' ? ` → ${r['code']}` : ''
    return act
  })
  acts = acts.length > 8 ? [...acts.slice(0, 8), `and ${acts.length - 8} more`] : acts.slice(0, 8)
  const failedRec = (S.of('result')).find((r: any) => r['turn'] === turn && r['fail'])
  const failed = failedRec ? failedRec['fail'] : ''
  return (`t${String(turn).padEnd(3)} in ${String(u['prompt']).padStart(7)} hit ${String(hit).padStart(7)} miss ${String(miss).padStart(7)} out ${String(u['out']).padStart(6)} | `
    + (failed ? `[${failed}] ` : '') + acts.join('; '))
}

/** A review delta includes paths restored to their original contents. A whole diff stays cumulative. */
export function workerDiff(s: Session, previous?: Rec): string {
  const st = s.last('state')
  const paths = new Set<string>()
  for (const state of [previous, st]) {
    for (const [, , p] of (state?.changed ?? []) as Changed[]) paths.add(':(literal)' + p)
  }
  if (!paths.size || !st?.end) return ''
  return git(s.head.root, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/',
    previous?.end ?? scope(s).start, st.end, '--', ...paths])
}

/**
 * The checks the worker ran itself, and saw pass, in a turn before the first one that changed a file: a check
 * that passes on the untouched tree cannot show that the task was done. A round the lead started with a reject
 * also counts the checks dsk ran when the rejected round stopped. Only what the log holds: a worker that never
 * ran the check first leaves this empty, which says nothing about the check.
 */
export function passedBefore(s: Session): string[] {
  const S = s as any
  const checks = new Map<string, string>()
  for (const cmd of scope(S)['checks'] as string[]) checks.set(cpHead(cmd, 200), cmd)  // the ledger keeps 200 characters
  const recs = S.recs
  let start = 0
  recs.forEach((r: any, i: number) => { if (r['t'] === 'base' || r['t'] === 'reject') start = i })
  let passed: string[] = []
  let turn: string[] = []
  if (recs[start] && recs[start]['t'] === 'reject') {  // dsk ran these when the rejected round stopped
    const prior = recs.slice(0, start)
    const stopped = prior.findLast((r: Rec) => r.t === 'round' || r.t === 'checks')
    const priorEnd = prior.findLast((r: Rec) => r.t === 'state')?.end
    if (stopped?.t === 'checks' && (!stopped.tree || stopped.tree === priorEnd)) {
      passed = stopped.results.filter(([, code]: [string, number]) => code === 0).map(([cmd]: [string, number]) => cmd)
    }
  }
  for (const r of recs.slice(start)) {
    const touched = r['touched']
    if ((r['t'] === 'ledger' && (r['fn'] === 'write' || r['fn'] === 'edit') && !has(r, 'err'))
        || (r['t'] === 'gate' && (Array.isArray(touched) ? touched.length > 0 : touched))) break
    if (r['t'] === 'ledger' && r['fn'] === 'sh' && r['code'] === 0 && checks.has(r['arg'])) turn.push(checks.get(r['arg'])!)
    else if (r['t'] === 'result') {  // only now is it known that the turn changed nothing
      passed = passed.concat(turn)
      turn = []
    }
  }
  return [...new Set(passed)]
}

/**
 * The profiles a session left after sending them a request, in order. A profile whose slots were all taken was
 * passed over before any request: naming it ("thirdparty after opendesign") read as a failover in 4 of 16 reports
 * of a batch whose runs had not failed anywhere.
 */
export function leftProfiles(S: Session): string[] {
  const asked: string[] = []
  let current = ''
  for (const r of S.recs) {
    if (r['t'] === 'series') current = get(r, 'profile') as string
    else if (r['t'] === 'req' && current && !asked.includes(current)) asked.push(current)
  }
  return asked.filter((p) => p !== S.profile)
}

/**
 * The share of the input a provider had been sent already, by the turn before on the same profile and with no
 * compaction between, that it did not serve from its cache. What a turn adds is always a miss, so the share of all
 * input that was cached flagged 23 of 119 logged sessions whose providers cached all they could: in those, this
 * share never passed 7%. None when fewer than two turns can be compared, or the provider reports no cache.
 */
export function rereadShare(S: Session): number | null {
  const compacted = new Set(S.of('series').filter((r: any) => r['why'] === 'compact').map((r: any) => r['turn']))
  const usage: any[] = S.of('usage')
  let sent = 0, missed = 0, pairs = 0
  for (let i = 1; i < usage.length; i++) {
    const [a, b] = [usage[i - 1], usage[i]]
    if (b['hit'] === null || b['profile'] !== a['profile'] || b['turn'] !== a['turn'] + 1 || compacted.has(a['turn'])) continue
    sent += a['prompt']
    missed += Math.max(0, a['prompt'] - b['hit'])
    pairs += 1
  }
  return pairs >= 2 && sent ? missed / sent : null
}

/** The first line of a report: the session, how it stands, its profile and the ones it left, turns and tokens. */
function headline(S: Session, status: string): string {
  const usage = S.of('usage')
  const ledger = S.of('ledger')
  const turns = S.turn
  const cached = cachedShare(usage)
  const earlier = leftProfiles(S)
  const shown = S.profile + (earlier.length ? ' after ' + earlier.join(', ') : '')  // a failover says which profile came before
  const top = [`dsk ${S.id}`, status, shown, `${turns} turn${turns === 1 ? '' : 's'}`,
    `in ${kilo(usage.reduce((n: number, u: any) => n + u['prompt'], 0))}` + (cached === null ? '' : ` (${fmtPercent(cached, 0)} cached)`),
    `out ${kilo(usage.reduce((n: number, u: any) => n + u['out'], 0))}`]
  for (const fn of ['search', 'fetch']) {
    const n = ledger.filter((r: any) => r['fn'] === fn && !r['cached']).length
    if (n) top.push(`${fn} ${n}`)
  }
  return top.join(' · ')
}

/** The evidence both report formats show. Only the latest check of this round can describe this snapshot. */
function evidence(s: Session) {
  const state: Rec = s.last('state')
  const mark = s.last('round', 'checks')
  const last = mark?.t === 'checks' ? mark : null
  const stale = Boolean(last?.tree && last.tree !== state.end)
  const results: [string, number][] = state.checked === false ? [] : (last?.results ?? [])
  const current = stale ? results.filter(([, code]) => code !== 0) : results
  const records = s.last('base') ? s.since('base', 'ledger', 'gate') : s.of('ledger', 'gate')
  const passing = new Set(current.filter(([, code]) => code === 0).map(([cmd]) => cmd))
  const files = ((state.changed ?? []) as Changed[]).map(([a, d, path]) => ({
    path, added: a === '-' ? null : Number(a), deleted: d === '-' ? null : Number(d),
  }))
  return {
    files,
    checks: current.map(([cmd, code]) => ({ cmd, code })),
    checked: stale ? false : get(state, 'checked'),
    checks_stale: stale,
    passed_before: files.length ? passedBefore(s).filter((cmd) => passing.has(cmd)) : [],
    recheck: rechecked(s),
    reviewer: reviewed(s),
    notes: records.filter((r) => r.t === 'ledger' && r.fn === 'note').map((r) => String(r.arg)),
    reverted: [...new Set<string>(records.flatMap((g) => g.reverted ?? []))],
    ignored: (state.ignored ?? []) as string[],
    mixed: (state.mixed ?? []) as string[],
    late: (state.late ?? []) as string[],
    ...(has(state, 'cited') ? { cited: state.cited, search_only: state.search_only ?? [], unverified: state.unverified } : {}),
  }
}

type Evidence = ReturnType<typeof evidence>

/** The checks that still describe this tree, or the reason none are available. */
function checksText(s: Session, status: string, data: Evidence): string {
  const lines = data.checks.map(({ cmd, code }) => `${cmd} → ${code}`)
  if (data.checks_stale) lines.unshift('files changed since checks began, rerun checks before accepting')
  if ((status === 'stuck' || status === 'limit') && data.checked === false && scope(s).checks?.length)
    return 'not run: the worker changed no files'
  return lines.join('; ')
}

/** Checks that passed before the change too say little about whether it fixed the problem. */
function cautionText(S: Session, before: string[]): string {
  if (!before.length) return ''
  const mark = S.last('base', 'reject') || {}
  return get(mark, 't') === 'reject'  // checks dsk ran last round say little about this one
    ? `${before.join('; ')} passed before this round's changes too, so ${before.length === 1 ? 'it does' : 'they do'} not show that the defects were fixed: rerun each defect yourself`
    : `${before.join('; ')} passed before the worker changed anything, so ${before.length === 1 ? 'it does' : 'they do'} not show that the task was done`
}

/** The `recheck:` line of a round that had a second look due: why it was skipped, or when it was asked and what came of it. */
function recheckText(look: { turn: number; skipped: string; reasoning: number | null; changed: string[] }): string {
  if (look['skipped']) return `skipped: ${look['skipped']}`
  const thought = look['reasoning'] === null ? 'no reply yet' : !look['reasoning'] ? 'no reasoning came back'
    : `${comma(look['reasoning'])} characters of reasoning`
  return [`asked after turn ${look['turn']}`, thought,
    look['changed'] && look['changed'].length ? 'changed ' + look['changed'].join(', ') : 'no change'].join(' · ')
}

/** The `review:` line: each reviewer call's findings by severity, and how many quotes of those sent back are still in the code. */
function reviewText(verdicts: NonNullable<Evidence['reviewer']>, st: Rec): string {
  const parts: string[] = []
  ;(verdicts['calls']).forEach((c, i: number) => {
    const n = i + 1
    if (get(c, 'skipped') || get(c, 'error')) {
      parts.push(get(c, 'skipped') ? `skipped: ${c['skipped']}` : `call ${n}: no verdict, ${c['error']}`)
      return
    }
    const count: Record<string, number> = {}
    for (const k of SEVERITY) count[k] = (c['findings']).filter((f: any) => f['severity'] === k).length
    const found = SEVERITY.filter((k: any) => count[k]).map((k: any) => `${count[k]} ${k}`).join(', ') || 'nothing'
    parts.push(`call ${n}: ${found}` + (c['dropped'] ? `, ${c['dropped']} dropped` : '')
      + (get(c, 'cut') ? ', cut off' : '') + ` in ${fixed(c['seconds'], 0)} s`)
  })
  if ((verdicts['sent']).length && get(st, 'end')) {
    parts.push(`quotes still in the code: ${(verdicts['still_there']).length} of ${(verdicts['sent']).length}`)
  }
  if (verdicts.stale) parts.push('files changed since the last review')
  return parts.join(' · ')
}

/** The `ignored:` line: a write() to files git ignores is in no diff, so nothing else in the report names them. */
function ignoredText(S: Session, ignoredPaths: string[]): string {
  if (!ignoredPaths.length) return ''
  const many = ignoredPaths.length > 1
  const where = S.head['worktree']
    ? `${many ? 'they are' : 'it is'} only in the worktree ${S.head['workdir']}, which dsk accept and --drop delete`
    : `written, but in no diff, and --drop leaves ${many ? 'them' : 'it'}`
  return `${ignoredPaths.join(', ')} (git ignores ${many ? 'them' : 'it'}: ${where})`
}

/** The `spent:` line of a run that got stuck or hit a limit: the turns of the round by kind, the most frequent first. */
function spentText(S: Session): string {
  const acts = S.of('ledger')
  const kinds = new Map<string, number>()
  for (const r of S.since('round', 'result')) {
    const kind = turnKind(r, acts.filter((a: any) => a['turn'] === r['turn']))
    kinds.set(kind, (kinds.get(kind) || 0) + 1)
  }
  return [...kinds.entries()].sort((a, b) => b[1] - a[1]).map(([kind, n]) => `${kind} ${n}`).join(' · ')
}

/** The `last:` line: what the worker last printed, for a run that stopped badly without changing anything. */
function lastText(S: Session): string {
  try {
    return cpHead(fs.readFileSync(path.join(S.dir, 'out', String(S.last('result')['turn'])), 'utf8')
      .replace(/\r\n?/g, '\n'), 1500).trim()  // universal newlines, as Python's text mode read it
  } catch (e) {  // a turn that was never run has no output file
    if (!isOsError(e)) throw e
    return ''
  }
}

/** The `context:` line: how full the next request would be, against the point where dsk compacts the series. */
function contextText(S: Session, cfg: Cfg | null): string {
  const lastUsage = S.last('usage')
  if (!(cfg && Object.keys(cfg).length && lastUsage)) return ''
  const compacts = (S.of('series')).filter((r: any) => r['why'] === 'compact').length
  const profiles = get(cfg, 'profiles', {})
  const profile = get(profiles, S.profile, {})
  return `${kilo(lastUsage['prompt'] + lastUsage['out'])} of ${kilo(get(profile, 'compact_at', 32000) ?? 32000)}`
    + (compacts ? ` · compacted ${compacts}×` : '')
}

/** The diff a review packet or a bad stop ends with: what changed since the lead's last review of the round, cut to `cap` lines. */
function diffLines(S: Session, status: string, cap: number): string[] {
  const reviews = S.last('base') ? S.since('base', 'state') : S.of('state')
  const previous = status === 'review' || status === 'done'
    ? reviews.slice(0, -1).findLast((r) => r.status === 'review' && r.end) : undefined
  const diff = splitLines(workerDiff(S, previous))
  const lines = previous ? [`diff since your last review (the whole diff: dsk show ${S.id} --diff)`] : []
  lines.push(...diff.slice(0, cap))
  if (diff.length > cap) lines.push(`... ${diff.length - cap} more diff lines: dsk show ${S.id} --diff`)
  return lines
}

/** The short report for the session's last stop, or the review packet. `summary`, `answer`, `question`, `notes`
 * and `open` are the worker's words, and a `finding` line is the reviewer's; every other line is measured. */
export function report(S: Session, review = false, cfg: Cfg | null = null): string {
  const st: Rec = S.last('state')
  const data = evidence(S)
  const status = S.status()
  const lines = [headline(S, status)]
  const partial = review || status === 'stuck' || status === 'limit'

  const line = (label: string, text: any): void => {
    if (text) lines.push(`${label + ':'}`.padEnd(8) + ' ' + text)
  }

  line('brief', review && (get(scope(S), 'task') || S.head['brief']))
  line('allow', review && (scope(S)['allow']).join(', '))
  line('where', review && S.head['worktree'] && S.head['workdir'])
  line('question', get(st, 'question'))
  line('error', get(st, 'error') || (st['status'] === 'running' && status === 'error' && 'interrupted: its dsk process is gone'))
  line('why', get(st, 'why'))
  line('sandbox', get(S.head, 'unsandboxed') && `off: ${S.head['unsandboxed']}`)
  line('notes', partial && data.notes.join(' | '))
  line(status === 'done' ? 'answer' : 'summary',
    cpHead(status === 'done' ? answerText(S) : (get(st, 'summary', '') ?? ''), 1500))
  line('open', get(st, 'open'))
  line('checks', checksText(S, status, data))
  line('caution', cautionText(S, data.passed_before))
  const look = data.recheck
  if (look) line('recheck', recheckText(look))
  const verdicts = data.reviewer
  if (verdicts) {
    line('review', reviewText(verdicts, st))
    for (const c of partial ? verdicts['calls'] : []) {
      for (const f of get(c, 'findings', []) as any[]) {
        line('finding', `${f['id']} ${f['severity']} ${f['path']}:${f['line']} · input: ${f['input']} · actual: ${f['actual']}`)
      }
    }
  }
  line('scope', data.reverted.length ? `reverted ${data.reverted.join(', ')} (copies in ${path.join(S.dir, 'reverted')})` : '')
  line('changed', data.files.map(({ path, added, deleted }) =>
    `${path} (${added === null ? 'binary' : `+${added}` + (deleted ? ` -${deleted}` : '')})`).join(', '))
  line('mixed', data.mixed.length && `${data.mixed.join(', ')} also changed outside the worker's turns`)
  line('late', data.late.length && `other edits in the worktree: ${data.late.join(', ')}`)
  line('ignored', ignoredText(S, data.ignored))
  if (data.cited !== undefined) {
    const bad = data.unverified
    const found = data.search_only.length
    line('sources', `${data.cited} cited, ` + (bad.length ? `${bad.length} unverified: ${bad.slice(0, 5).join(' ')}`
      : found ? `${found} from search results only, ${data.cited - found} opened` : 'all opened in this session'))
  }
  const reread = rereadShare(S)
  if (reread !== null && reread > 0.2) line('cache', `low: ${fmtPercent(reread, 0)} of the input the provider had been sent already missed its cache`)
  if (status === 'stuck' || status === 'limit') {  // where the turns went, and what the worker last saw when it changed nothing
    line('spent', spentText(S))
    const stChanged = get(st, 'changed')
    if (!(stChanged && stChanged.length)) line('last', lastText(S))
  }
  line('context', contextText(S, cfg))
  if (partial) lines.push(...diffLines(S, status, review ? 300 : 120))
  line('next', format(get(NEXT, status, '') as string, { id: S.id }))
  return lines.join('\n')
}

/** The report as one JSON object: `job()`'s measured data, plus the words the text report says, measured from
 * the log the same way `report()` measures them, so the two never disagree. */
export function reportJson(S: Session, cfg: Cfg): Record<string, any> {
  const st: Rec = S.last('state')
  const status = S.status()
  const head = S.head
  const last = S.last('usage')
  const profiles = cfg ? get(cfg, 'profiles', {}) : {}
  const profile = get(profiles, S.profile, {})
  return {
    ...job(S, cfg),
    ...evidence(S),
    left: leftProfiles(S),
    summary: get(st, 'summary', ''), answer: status === 'done' ? answerText(S) : '',
    question: get(st, 'question') || '', error: get(st, 'error') || '', why: get(st, 'why') || '',
    open: get(st, 'open', ''),
    workdir: head['worktree'] ? head['workdir'] : '',
    context: { used: last ? last['prompt'] + last['out'] : 0,
               limit: get(profile, 'compact_at', 32000),
               compactions: (S.of('series')).filter((r: any) => r['why'] === 'compact').length },
    next: format(get(NEXT, status, '') as string, { id: S.id }),
  }
}
