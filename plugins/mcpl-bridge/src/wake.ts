/**
 * Wake gate: decides whether a delivery from a bridged server starts a Claude
 * Code turn now, or is held and folded into the next wake as context.
 *
 * Routes on the §16 chat:* tags the host has already closed over (expandTags).
 * Tags are never authority — admission (grant, registered channel) happens
 * before this gate sees a delivery; the gate only decides *timing*. A held
 * delivery is late, not lost: it rides into the next wake for its server as a
 * <held> block, and into the next user turn via the UserPromptSubmit hook.
 *
 * A rule is an AND-set of tags. Evaluation: `wake` rules, then `judge` rules,
 * then `hold` rules, then the host defaults, then wake. An event carrying none
 * of the tags a rule names can not match it, so events outside the chat domain
 * (a heartbeat's own tags, a bare push) keep waking under every policy unless
 * a rule names their tags.
 *
 * A `judge` rule gathers its deliveries into a batch, as a debounce would, and
 * when the batch closes asks a small model (judge.ts) whether to wake the
 * session with it. REPLY wakes with the newest delivery waiting on the judge
 * (the batch's last, or one that arrived while the judge was thinking), the
 * earlier ones folded in ahead of it with everything else held; WAIT holds
 * the batch.
 * A judge that fails wakes (fail open). A wake from elsewhere, or a user turn,
 * takes a batch that is still waiting: the session has been shown it, so the
 * judge is no longer asked.
 *
 * Host defaults (MCPL RFC-014 §7), under every policy including "all":
 * `surface:tools` (a change in which tools are available, with nothing else
 * to say) and `surface:update` (ambient latest-value state) are held, not
 * woken on. `surface:turn`, `surface:alert`, `surface:done` and
 * `surface:invite` wake. A `wake` rule naming the tag overrides the default.
 */
import type { IncomingDelivery } from './mcpl-host'

export type WakeRule = string[]
export type JudgeRule = {
  /** Deliveries carrying all of these tags go to the judge. */
  tags: WakeRule
  /** Quiet period (ms) before the batch is judged. */
  debounceMs: number
  /** The longest (ms) a batch waits from its first delivery, even while more keep arriving (default 15000): a room that never goes quiet is still judged. */
  maxWaitMs?: number
  /** The session's own word to the judge: when it wants to be woken and what should go by. */
  instructions?: string
}
export type WakePolicy = {
  /** Any rule matching → wake now (checked first). */
  wake?: WakeRule[]
  /** Any rule matching → gather, then ask the judge. */
  judge?: JudgeRule[]
  /** Any rule matching → hold for the next wake. */
  hold?: WakeRule[]
  /** Max held deliveries per server; oldest evicted past this (default 50). */
  holdCap?: number
}
export type WakeConfig = 'all' | 'chat' | WakePolicy

/**
 * Loop-break preset, the discord-mcpl doctrine expressed in tags: DMs wake; a
 * bot addressing the bot (reply or mention) is held, so two agents can't
 * ping-pong each other awake; ambient traffic on an open channel accrues. A
 * mention or reply with no chat:from-* tag at all still wakes — producers that
 * don't tag author kind are outside this rule's reach.
 */
export const CHAT_PRESET: WakePolicy = {
  wake: [['chat:dm']],
  hold: [['chat:from-bot', 'chat:reply'], ['chat:from-bot', 'chat:mention'], ['chat:ambient']],
}

export function resolveWakePolicy(cfg: WakeConfig | undefined): WakePolicy | null {
  if (cfg == null || cfg === 'all') return null
  if (cfg === 'chat') return CHAT_PRESET
  return cfg
}

/**
 * Does this policy keep a channel's ordinary traffic (chat:ambient) from
 * waking outright, by holding it or sending it to the judge — for human, bot
 * and untyped authors alike? Decides whether auto-opening a channel is safe by
 * default: under a policy that wakes on ambient, one open would mean a wake
 * per message.
 */
export function holdsAmbient(cfg: WakeConfig | undefined): boolean {
  const gate = new WakeGate(cfg)
  return [[], ['chat:from-human'], ['chat:from-bot']].every(
    extra => gate.decide({ server: '', kind: 'channel-message', text: '', meta: { tags: ['chat:ambient', ...extra].join(' ') } }) !== 'wake',
  )
}

/** RFC-014 §7 tags the host holds unless a policy's wake rule names them. */
export const HELD_BY_DEFAULT: readonly string[] = ['surface:tools', 'surface:update']

export type HeldDelivery = { delivery: IncomingDelivery; heldAt: string }

export type Verdict = {
  reply: boolean
  reason: string
  /** What the judgement cost (US dollars at API prices), when known. */
  costUsd?: number
}

/** What a gate with judge rules is given to work with. */
export type JudgeDeps = {
  /** Ask the judge about a closed batch. A rejection wakes the session. */
  judge(batch: readonly HeldDelivery[], rule: JudgeRule, signal: AbortSignal): Promise<Verdict>
  /** Start a turn with this delivery; the caller folds in everything held. */
  wake(d: IncomingDelivery): void
  log(line: string): void
}

/**
 * A delivery in the gate's keeping, with its place in the order of arrival.
 * The clock cannot order them: several messages of one request share a
 * millisecond.
 */
type Entry = HeldDelivery & { seq: number }

/** Deliveries gathered for one judge rule: gathering, waiting their turn with the judge, or with it. */
type Batch = { rule: JudgeRule; items: Entry[]; firstAt: number; timer: ReturnType<typeof setTimeout> | null; stop: AbortController }

const DEFAULT_HOLD_CAP = 50
/** A judge rule's longest wait when it names none. */
export const DEFAULT_MAX_WAIT_MS = 15_000

const byArrival = (a: Entry, b: Entry) => a.seq - b.seq

export class WakeGate {
  private readonly policy: WakePolicy | null
  private readonly cap: number
  private held: Entry[] = []
  /** The next delivery's place in the order of arrival. */
  private seq = 0
  /** Entries evicted past the cap since the last flush — reported, not hidden. */
  private evicted = 0
  /** This session's own judge rule (mcpl_judge), ahead of the policy's. */
  private sessionJudge: JudgeRule | null = null
  /** Every batch no verdict has settled yet. */
  private open = new Set<Batch>()
  /** The batch each rule is still gathering. */
  private gathering = new Map<JudgeRule, Batch>()
  /** Batches that have closed and wait their turn: one judgement at a time per server. */
  private closed: Batch[] = []
  private running = false
  private asked = 0
  private woke = 0
  private failed = 0
  /** What the judgements have cost so far (US dollars at API prices). */
  private spent = 0
  private last: { at: number; reply: boolean; reason: string } | null = null

  constructor(
    cfg: WakeConfig | undefined,
    private readonly deps?: JudgeDeps,
  ) {
    this.policy = resolveWakePolicy(cfg)
    this.cap = Math.max(1, this.policy?.holdCap ?? DEFAULT_HOLD_CAP)
  }

  /** Everything the next wake would fold in: held, and still waiting on the judge. */
  get heldCount(): number {
    return this.held.length + this.judgingCount
  }

  /** Deliveries in batches no verdict has settled yet. */
  get judgingCount(): number {
    let n = 0
    for (const b of this.open) n += b.items.length
    return n
  }

  get judgeRule(): JudgeRule | null {
    return this.sessionJudge
  }

  /**
   * Set, replace or remove this session's judge rule. What was waiting on the
   * old rule is held: it was gathered under instructions that no longer stand.
   */
  setJudge(rule: JudgeRule | null): void {
    const old = this.sessionJudge
    this.sessionJudge = rule
    if (old) this.holdWaiting(old)
  }

  /**
   * Take what is waiting on the judge out of its hands and hold it: one rule's
   * batches, or all of them (the server was switched off: nothing of it is
   * judged, and nothing of it wakes).
   */
  holdWaiting(rule?: JudgeRule): void {
    for (const b of [...this.open]) {
      if (rule && b.rule !== rule) continue
      this.drop(b)
      for (const item of b.items) this.keep(item)
    }
  }

  /** Inference requests are never held: a server is blocked on the answer. */
  decide(d: IncomingDelivery): 'wake' | 'hold' | JudgeRule {
    if (d.kind === 'inference-request') return 'wake'
    const tags = new Set((d.meta.tags ?? '').split(' ').filter(Boolean))
    const matches = (rule: WakeRule) => rule.length > 0 && rule.every(t => tags.has(t))
    if ((this.policy?.wake ?? []).some(matches)) return 'wake'
    const judge = [...(this.sessionJudge ? [this.sessionJudge] : []), ...(this.policy?.judge ?? [])].find(r => matches(r.tags))
    if (judge) return judge
    if ((this.policy?.hold ?? []).some(matches)) return 'hold'
    if (HELD_BY_DEFAULT.some(t => tags.has(t))) return 'hold'
    return 'wake'
  }

  hold(d: IncomingDelivery): void {
    this.keep({ delivery: d, heldAt: new Date().toISOString(), seq: this.seq++ })
  }

  private keep(item: Entry): void {
    this.held.push(item)
    this.held.sort(byArrival)
    while (this.held.length > this.cap) {
      this.held.shift()
      this.evicted++
    }
  }

  /** Add a delivery to its rule's batch; the batch closes after the rule's quiet period, or its longest wait. */
  judgeLater(d: IncomingDelivery, rule: JudgeRule): void {
    const now = Date.now()
    let b = this.gathering.get(rule)
    if (!b) {
      b = { rule, items: [], firstAt: now, timer: null, stop: new AbortController() }
      this.gathering.set(rule, b)
      this.open.add(b)
    }
    b.items.push({ delivery: d, heldAt: new Date(now).toISOString(), seq: this.seq++ })
    const batch = b
    const wait = Math.min(rule.debounceMs, batch.firstAt + (rule.maxWaitMs ?? DEFAULT_MAX_WAIT_MS) - now)
    if (batch.timer) clearTimeout(batch.timer)
    batch.timer = setTimeout(() => {
      batch.timer = null
      this.gathering.delete(rule)
      this.closed.push(batch)
      void this.run()
    }, Math.max(0, wait))
  }

  /**
   * Ask the judge about what has closed, one question at a time. Everything
   * of one rule that closed while the judge was busy goes to it as one batch:
   * a judge slower than the room falls behind by one question, not by a
   * growing line of them.
   */
  private async run(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.closed.length) {
        const rule = this.closed[0]!.rule
        const waiting = this.closed.filter(b => b.rule === rule && this.open.has(b)) // not those a wake or a user turn has shown since
        this.closed = this.closed.filter(b => b.rule !== rule)
        const batch = waiting.shift()
        if (!batch) continue
        for (const other of waiting) {
          batch.items.push(...other.items)
          this.open.delete(other)
        }
        batch.items.sort(byArrival)
        await this.ask(batch).catch(e => this.deps?.log(`judge batch failed: ${e instanceof Error ? e.message : e}`))
      }
    } finally {
      this.running = false
    }
  }

  private async ask(b: Batch): Promise<void> {
    if (!this.open.has(b) || !this.deps) return // a wake or a user turn showed it while it waited its turn
    const started = Date.now()
    let verdict: Verdict
    let failure = ''
    try {
      verdict = await this.deps.judge(b.items, b.rule, b.stop.signal)
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e)
      verdict = { reply: true, reason: `the judge failed (${failure})` }
    }
    if (!this.open.has(b)) return // shown meanwhile: the verdict has nothing left to decide
    this.open.delete(b)
    this.asked++
    if (failure) this.failed++
    else if (verdict.reply) this.woke++
    this.spent += verdict.costUsd ?? 0
    this.last = { at: Date.now(), reply: verdict.reply, reason: verdict.reason }
    const cost = verdict.costUsd !== undefined ? `, $${verdict.costUsd.toFixed(4)}` : ''
    this.deps.log(`judge [${b.rule.tags.join(' ')}] ${b.items.length} deliver${b.items.length === 1 ? 'y' : 'ies'} → ${verdict.reply ? 'REPLY' : 'WAIT'}: ${verdict.reason} (${Date.now() - started} ms${cost})`)
    if (!verdict.reply) {
      for (const item of b.items) this.keep(item)
      return
    }
    // What arrived for the judge while it was thinking is shown with this wake
    // too. The newest line of them all is the one that wakes, so the <held>
    // block above it reads in order and nothing newer sits there as context.
    const later: Entry[] = []
    for (const other of [...this.open]) {
      this.drop(other)
      later.push(...other.items)
    }
    const lines = [...b.items, ...later].sort(byArrival)
    const waker = lines.pop()!
    for (const item of lines) this.keep(item)
    this.deps.wake(waker.delivery)
  }

  /** Take a batch out of the judge's hands: its timer, its request in flight. */
  private drop(b: Batch): void {
    if (b.timer) clearTimeout(b.timer)
    b.stop.abort()
    this.open.delete(b)
    if (this.gathering.get(b.rule) === b) this.gathering.delete(b.rule)
  }

  /** Stop every timer and request: the gate is being discarded with what it holds. */
  dispose(): void {
    for (const b of [...this.open]) this.drop(b)
  }

  /** The session's rule and the judge's record, for mcpl_status; empty when no judge rule applies and none was asked. */
  judgeNote(now = Date.now()): string {
    const rules = [...(this.sessionJudge ? [`[${this.sessionJudge.tags.join(' ')}] (this session)`] : []), ...(this.policy?.judge ?? []).map(r => `[${r.tags.join(' ')}]`)]
    if (!rules.length && !this.asked) return ''
    const s = Math.round((now - (this.last?.at ?? now)) / 1000)
    // A judgement costs a fraction of a cent: two decimals would read "$0.00" for the first dozen.
    const spent = this.spent ? `, about $${this.spent.toFixed(this.spent < 1 ? 3 : 2)} at API prices` : ''
    const record = this.asked ? `, asked ${this.asked}: woke ${this.woke}, waited ${this.asked - this.woke - this.failed}${this.failed ? `, failed ${this.failed} (woke)` : ''}${spent}` : ''
    const last = this.last ? `; last ${s < 120 ? `${s}s` : `${Math.round(s / 60)}m`} ago ${this.last.reply ? 'REPLY' : 'WAIT'}: ${this.last.reason}` : ''
    return `judge ${rules.join(', ') || 'off'}${record}${last}`
  }

  /**
   * Drain everything held, and everything still waiting on the judge, into one
   * context block in order of arrival; empty string when there is nothing.
   */
  flush(server: string): string {
    const waiting: Entry[] = []
    for (const b of [...this.open]) {
      this.drop(b)
      waiting.push(...b.items)
    }
    if (!this.held.length && !waiting.length && !this.evicted) return ''
    const all = [...this.held, ...waiting].sort(byArrival)
    const attrs = [`server="${server}"`, `count="${all.length}"`]
    if (this.evicted) attrs.push(`evicted="${this.evicted}"`)
    this.held = []
    this.evicted = 0
    return [`<held ${attrs.join(' ')}>`, ...all.map(renderHeldLine), '</held>'].join('\n')
  }
}

function renderHeldLine(h: HeldDelivery): string {
  const m = h.delivery.meta
  const stamp = [m.ts || h.heldAt, m.message_id ? `id=${m.message_id}` : ''].filter(Boolean).join(' ')
  const where = m.channel_id ? ` ${m.channel_id}` : ''
  const who = m.author ? ` ${m.author}:` : ''
  const text = h.delivery.text.replace(/\s+/g, ' ').trim()
  const body = text.length > 300 ? `${text.slice(0, 297)}...` : text
  const tags = m.tags ? ` [${m.tags}]` : ''
  // A tool announcement is read, not skimmed: cut to a line it would lose the tools it announces.
  if (h.delivery.keepWhole) return `- [${stamp}]${where}${who}${tags}\n${h.delivery.text.trim().replace(/^/gm, '  ')}`
  return `- [${stamp}]${where}${who} ${body}${tags}`
}
