import { expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { RoomLog, askClaude, judgeQuestion, judgeSystemPrompt, makeJudge, parseVerdict } from '../src/judge'
import type { IncomingDelivery } from '../src/mcpl-host'
import { WakeGate, holdsAmbient, type HeldDelivery, type JudgeRule, type Verdict } from '../src/wake'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const msg = (text: string, tags = 'chat:ambient chat:from-human', extra: Record<string, string> = {}): IncomingDelivery => ({
  server: 'room',
  kind: 'channel-message',
  text,
  meta: { tags, author: 'ada', channel: 'Lobby', channel_id: 'room:lobby', ...extra },
})
const RULE: JudgeRule = { tags: ['chat:ambient'], debounceMs: 30, maxWaitMs: 200 }

/** A gate whose judge is `answer`, recording what it was asked and what woke. */
function gateWith(answer: (batch: readonly HeldDelivery[], signal: AbortSignal) => Promise<Verdict> | Verdict, cfg: ConstructorParameters<typeof WakeGate>[0] = { wake: [['chat:addressed']], judge: [RULE], hold: [['chat:ambient']] }) {
  const asked: string[][] = []
  const woke: string[] = []
  const logged: string[] = []
  const gate = new WakeGate(cfg, {
    judge: async (batch, _rule, signal) => {
      asked.push(batch.map(b => b.delivery.text))
      return answer(batch, signal)
    },
    wake: d => woke.push(d.text),
    log: l => logged.push(l),
  })
  /** Route a delivery as the bridge does. */
  const deliver = (d: IncomingDelivery) => {
    const decision = gate.decide(d)
    if (decision === 'wake') woke.push(d.text)
    else if (decision === 'hold') gate.hold(d)
    else gate.judgeLater(d, decision)
  }
  return { gate, asked, woke, logged, deliver }
}

test('a verdict is the last REPLY or WAIT line in capitals', () => {
  expect(parseVerdict('REPLY: asked a question')).toEqual({ reply: true, reason: 'asked a question' })
  expect(parseVerdict('WAIT - talk between others')).toEqual({ reply: false, reason: 'talk between others' })
  expect(parseVerdict('Wait, they did ask.\n**REPLY:** it was asked')).toEqual({ reply: true, reason: 'it was asked' })
  expect(parseVerdict('REPLY: first thought\nWAIT: on reflection')).toEqual({ reply: false, reason: 'on reflection' })
  expect(parseVerdict('I would reply to this.')).toBeUndefined()
})

test('wake rules come before judge rules, and judge rules before hold rules', () => {
  const { gate } = gateWith(() => ({ reply: false, reason: '' }))
  expect(gate.decide(msg('hi', 'chat:mention chat:addressed'))).toBe('wake')
  expect(gate.decide(msg('hi', 'chat:ambient'))).toBe(RULE)
  expect(gate.decide(msg('hi', 'toy:heartbeat'))).toBe('wake')
  // A policy that sends ambient traffic to the judge does not wake on it outright: opening a channel is safe.
  expect(holdsAmbient({ judge: [RULE] })).toBe(true)
  expect(holdsAmbient({ wake: [['chat:ambient']], judge: [RULE] })).toBe(false)
})

test('a batch closes after the quiet period and REPLY wakes with its last delivery, the earlier ones held ahead of it', async () => {
  const { gate, asked, woke, deliver } = gateWith(() => ({ reply: true, reason: 'asked' }))
  deliver(msg('one'))
  await sleep(10)
  deliver(msg('two'))
  expect(gate.heldCount).toBe(2)
  expect(gate.judgingCount).toBe(2)
  await sleep(80)
  expect(asked).toEqual([['one', 'two']])
  expect(woke).toEqual(['two'])
  expect(gate.judgingCount).toBe(0)
  const block = gate.flush('room')
  expect(block).toContain('<held server="room" count="1">')
  expect(block).toContain('one')
  expect(block).not.toContain('two')
})

test('WAIT holds the batch for the next wake', async () => {
  const { gate, woke, deliver } = gateWith(() => ({ reply: false, reason: 'between others', costUsd: 0.012 }))
  deliver(msg('one'))
  deliver(msg('two'))
  await sleep(80)
  expect(woke).toEqual([])
  expect(gate.heldCount).toBe(2)
  expect(gate.judgingCount).toBe(0)
  expect(gate.judgeNote()).toContain('asked 1: woke 0, waited 1, about $0.01 at API prices')
  expect(gate.judgeNote()).toContain('WAIT: between others')
  expect(gate.flush('room')).toContain('count="2"')
})

test('maxWaitMs closes a batch while deliveries keep arriving', async () => {
  const { asked, deliver } = gateWith(() => ({ reply: false, reason: '' }), { judge: [{ tags: ['chat:ambient'], debounceMs: 50, maxWaitMs: 120 }] })
  const started = Date.now()
  while (Date.now() - started < 200) {
    deliver(msg('more'))
    await sleep(20)
  }
  expect(asked.length).toBeGreaterThanOrEqual(1)
  expect(asked[0]!.length).toBeLessThan(10)
})

test('a judge that fails wakes the session', async () => {
  const { gate, woke, logged, deliver } = gateWith(() => {
    throw new Error('no answer in 20 s')
  })
  deliver(msg('one'))
  await sleep(80)
  expect(woke).toEqual(['one'])
  expect(gate.judgeNote()).toContain('failed 1 (woke)')
  expect(logged.join('\n')).toContain('the judge failed (no answer in 20 s)')
})

test('a wake from elsewhere takes a batch that is still gathering: it is shown, and the judge is not asked', async () => {
  const { gate, asked, woke, deliver } = gateWith(() => ({ reply: true, reason: '' }))
  gate.hold(msg('held earlier'))
  deliver(msg('gathering'))
  const block = gate.flush('room')
  expect(block).toContain('count="2"')
  expect(block.indexOf('held earlier')).toBeLessThan(block.indexOf('gathering'))
  await sleep(80)
  expect(asked).toEqual([])
  expect(woke).toEqual([])
  expect(gate.heldCount).toBe(0)
})

test('a wake while the judge is thinking stops it, and its verdict wakes nothing', async () => {
  let stopped = false
  const { gate, woke, deliver } = gateWith(
    (_batch, signal) =>
      new Promise<Verdict>((resolve, reject) => {
        signal.addEventListener('abort', () => {
          stopped = true
          reject(new Error('stopped'))
        })
        setTimeout(() => resolve({ reply: true, reason: 'late' }), 150)
      }),
  )
  deliver(msg('one'))
  await sleep(60) // the batch has closed; the judge is thinking
  expect(gate.flush('room')).toContain('one')
  expect(stopped).toBe(true)
  await sleep(150)
  expect(woke).toEqual([])
  expect(gate.judgeNote()).not.toContain('asked')
})

test('judgements run one at a time, in the order their batches closed', async () => {
  let running = 0
  let most = 0
  const { asked, deliver } = gateWith(async () => {
    most = Math.max(most, ++running)
    await sleep(80)
    running--
    return { reply: false, reason: '' }
  })
  deliver(msg('first'))
  await sleep(50)
  deliver(msg('second'))
  await sleep(250)
  expect(asked).toEqual([['first'], ['second']])
  expect(most).toBe(1)
})

test("the session's own rule comes before the config's, and removing it holds what waited on it", async () => {
  const { gate, asked, deliver } = gateWith(() => ({ reply: false, reason: '' }), 'chat')
  expect(gate.decide(msg('hi'))).toBe('hold')
  const own: JudgeRule = { tags: ['chat:ambient'], debounceMs: 30 }
  gate.setJudge(own)
  expect(gate.decide(msg('hi'))).toBe(own)
  expect(gate.decide(msg('hi', 'chat:dm chat:addressed'))).toBe('wake')
  expect(gate.judgeNote()).toBe('judge [chat:ambient] (this session)')
  deliver(msg('waiting'))
  gate.setJudge(null)
  expect(gate.judgingCount).toBe(0)
  expect(gate.heldCount).toBe(1)
  await sleep(80)
  expect(asked).toEqual([])
  expect(gate.decide(msg('hi'))).toBe('hold')
  expect(gate.judgeNote()).toBe('')
})

test('a discarded gate asks nothing more', async () => {
  const { gate, asked, woke, deliver } = gateWith(() => ({ reply: true, reason: '' }))
  deliver(msg('one'))
  gate.dispose()
  await sleep(80)
  expect(asked).toEqual([])
  expect(woke).toEqual([])
})

test('the judge reads the room, what the agent did, what it has seen, the batch and the instructions', () => {
  const now = Date.parse('2026-12-04T10:00:00Z')
  const log = new RoomLog()
  log.received(msg('good morning'), now - 300_000)
  log.shown(now - 299_000)
  log.shown(now - 298_000) // nothing new since: no second marker
  log.acted('say', { text: 'morning, Ada' }, now - 290_000)
  log.received(msg('Claude, are you there?', 'chat:mention chat:addressed', { author: 'bo' }), now - 4_000)
  const batch: HeldDelivery[] = [{ delivery: msg('Claude, are you there?', 'chat:mention chat:addressed', { author: 'bo' }), heldAt: new Date(now - 4_000).toISOString() }]
  const q = judgeQuestion(log, batch, { tags: ['chat:ambient'], debounceMs: 1, instructions: 'I am called Claude here. Wake me when I am asked something.' }, now)
  const lines = q.split('\n')
  expect(lines).toContain('- 5m ago in Lobby from ada: good morning')
  expect(lines.filter(l => l.includes('has been shown everything above')).length).toBe(1)
  expect(lines).toContain('- 5m ago: the agent called say {"text":"morning, Ada"}')
  expect(q.indexOf('good morning')).toBeLessThan(q.indexOf('has been shown everything above'))
  expect(q).toContain('<new_events count="1">\n- 4s ago in Lobby from bo (addresses the agent): Claude, are you there?\n</new_events>')
  expect(q).toContain('<instructions_from_the_agent>\nI am called Claude here. Wake me when I am asked something.\n</instructions_from_the_agent>')
  expect(q.trimEnd().endsWith('"REPLY: <reason>" or "WAIT: <reason>".')).toBe(true)
  expect(judgeSystemPrompt('room')).toContain('a server named "room"')
})

test('a long room is cut from its oldest end, and a long line keeps its head and tail', () => {
  const now = Date.now()
  const log = new RoomLog()
  for (let i = 0; i < 400; i++) log.received(msg(`line ${i} ${'x'.repeat(200)}`), now - (400 - i) * 1000)
  log.received(msg(`HEAD${'y'.repeat(5000)}TAIL`), now)
  const tail = log.tail(now)
  expect(tail.earlier).toBe(true)
  expect(tail.lines.join('\n').length).toBeLessThanOrEqual(24_000)
  const lastLine = tail.lines.at(-1)!
  expect(lastLine).toContain('HEAD')
  expect(lastLine).toContain('TAIL')
  expect(lastLine).toContain('characters cut')
  expect(lastLine.length).toBeLessThan(700)
})

test('makeJudge reads the verdict, and an answer without one is a failure', async () => {
  const log = new RoomLog()
  const seen: string[] = []
  const judge = makeJudge('room', log, async q => {
    seen.push(q.system, q.prompt)
    return { text: 'thinking about it…\nWAIT: nothing for the agent', costUsd: 0.004 }
  })
  const batch: HeldDelivery[] = [{ delivery: msg('hello all'), heldAt: new Date().toISOString() }]
  expect(await judge(batch, RULE, new AbortController().signal)).toEqual({ reply: false, reason: 'nothing for the agent', costUsd: 0.004 })
  expect(seen[0]).toContain('reply judge')
  expect(seen[1]).toContain('hello all')
  const mute = makeJudge('room', log, async () => ({ text: 'I cannot tell.' }))
  await expect(mute(batch, RULE, new AbortController().signal)).rejects.toThrow('held no verdict')
})

// A stand-in `claude` on PATH: records how it was called and answers as a headless run does.
function withStubClaude(script: string): { dir: string; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mcpl-judge-'))
  writeFileSync(join(dir, 'claude'), `#!/bin/sh\n${script}\n`)
  chmodSync(join(dir, 'claude'), 0o755)
  const path = process.env.PATH
  const session = process.env.CLAUDE_CODE_SESSION_ID
  process.env.PATH = `${dir}:${path}`
  process.env.CLAUDE_CODE_SESSION_ID = 'the-real-session'
  return {
    dir,
    restore: () => {
      process.env.PATH = path
      if (session === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
      else process.env.CLAUDE_CODE_SESSION_ID = session
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('the judge runs as a headless claude: the prompt on stdin, no tools, settings or session plumbing, and it is not waited on', async () => {
  const stub = withStubClaude(
    [
      'DIR="$(dirname "$0")"',
      'for a in "$@"; do printf "%s\\n" "[$a]" >> "$DIR/args"; done',
      'cat > "$DIR/stdin"',
      'printf "%s" "${CLAUDE_CODE_SESSION_ID:-unset}" > "$DIR/session"',
      'pwd > "$DIR/cwd"',
      `printf '%s\\n' '{"type":"result","is_error":false,"result":"REPLY: asked","total_cost_usd":0.0002}'`,
      'sleep 5', // a real run lingers after its result; the bridge must not
    ].join('\n'),
  )
  try {
    const started = Date.now()
    const answer = await askClaude({ system: 'SYSTEM TEXT', prompt: 'the room, on stdin', signal: new AbortController().signal })
    expect(answer).toEqual({ text: 'REPLY: asked', costUsd: 0.0002 })
    expect(Date.now() - started).toBeLessThan(3000)
    const args = readFileSync(join(stub.dir, 'args'), 'utf8').split('\n')
    expect(args).toContain('[-p]')
    expect(args.join(' ')).toContain('[--model] [haiku]')
    expect(args.join(' ')).toContain('[--system-prompt] [SYSTEM TEXT]')
    expect(args.join(' ')).toContain('[--tools] []')
    expect(args.join(' ')).toContain('[--setting-sources] []')
    expect(args).toContain('[--strict-mcp-config]')
    expect(args).toContain('[--no-session-persistence]')
    expect(args.join(' ')).not.toContain('the room')
    expect(readFileSync(join(stub.dir, 'stdin'), 'utf8')).toBe('the room, on stdin')
    expect(readFileSync(join(stub.dir, 'session'), 'utf8')).toBe('unset')
    expect(readFileSync(join(stub.dir, 'cwd'), 'utf8').trim()).not.toBe(process.cwd())
  } finally {
    stub.restore()
  }
})

test('a headless claude that reports an error, prints nothing or is stopped is a failure', async () => {
  const failing = withStubClaude(`cat > /dev/null; printf '%s\\n' '{"type":"result","is_error":true,"result":"Invalid API key"}'`)
  try {
    await expect(askClaude({ system: 's', prompt: 'p', signal: new AbortController().signal })).rejects.toThrow('Invalid API key')
  } finally {
    failing.restore()
  }
  const silent = withStubClaude('cat > /dev/null; echo "not logged in" >&2; exit 1')
  try {
    await expect(askClaude({ system: 's', prompt: 'p', signal: new AbortController().signal })).rejects.toThrow('exited 1 with no result: not logged in')
  } finally {
    silent.restore()
  }
  const slow = withStubClaude('cat > /dev/null; sleep 5')
  try {
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 100)
    const started = Date.now()
    await expect(askClaude({ system: 's', prompt: 'p', signal: stop.signal })).rejects.toThrow('stopped')
    expect(Date.now() - started).toBeLessThan(3000)
  } finally {
    slow.restore()
  }
})

// The real thing, with the login of whoever runs it: JUDGE_LIVE=1 bun test test/judge.test.ts
test.skipIf(process.env.JUDGE_LIVE !== '1')('live: Haiku wakes for a question to the agent and lets talk between others go by', async () => {
  const instructions = 'I am called Claude in this room. Wake me when someone speaks to me or asks me something; let talk between other people go by.'
  const ask = async (text: string) => {
    const log = new RoomLog()
    log.received(msg('morning everyone', 'chat:ambient chat:from-human', { author: 'ada' }), Date.now() - 60_000)
    const d = msg(text, 'chat:ambient chat:from-human', { author: 'bo' })
    log.received(d)
    return makeJudge('room', log)([{ delivery: d, heldAt: new Date().toISOString() }], { ...RULE, instructions }, new AbortController().signal)
  }
  const asked = await ask('Claude, what time does the keynote start?')
  const others = await ask('Ada, did you remember to bring the projector cable?')
  console.log('live verdicts:', asked, others)
  expect(asked.reply).toBe(true)
  expect(others.reply).toBe(false)
}, 60_000)
