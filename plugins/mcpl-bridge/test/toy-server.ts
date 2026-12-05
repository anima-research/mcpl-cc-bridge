#!/usr/bin/env bun
/**
 * Toy MCPL server (stdio, NDJSON JSON-RPC, zero deps) for exercising the bridge.
 *
 * 0.5 discipline: does nothing privileged until the host's initial
 * featureSets/update arrives as a Request; then registers a channel, sends a
 * channels/incoming hello, a push/event, and (TOY_INFERENCE=1) an
 * inference/request. Answers context/beforeInference with a marker injection.
 */
type Json = Record<string, unknown>

let seq = 100
const pending = new Map<number, (result: unknown, error?: { code: number; message: string }) => void>()

function send(msg: Json) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}
function respond(id: unknown, result: unknown) {
  send({ jsonrpc: '2.0', id, result })
}
function respondError(id: unknown, code: number, message: string) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}
function request(method: string, params: Json): Promise<unknown> {
  const id = ++seq
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve, reject) => {
    pending.set(id, (result, error) => (error ? reject(new Error(`${method}: ${error.code} ${error.message}`)) : resolve(result)))
  })
}
const log = (s: string) => process.stderr.write(`toy: ${s}\n`)

const MCPL_CAPS = {
  version: '0.5',
  pushEvents: true,
  inferenceRequest: true,
  inferenceLifecycle: true,
  channels: { register: true, lifecycle: true, incoming: true, publish: true },
  contextHooks: { beforeInference: { observe: true, inject: { beforeUser: true, system: true } } },
  featureSets: {
    toy: {
      description: 'Toy feature set exercising every bridged surface',
      uses: [
        'pushEvents',
        'inferenceRequest',
        'inferenceLifecycle',
        'channels.register',
        'channels.lifecycle',
        'channels.incoming',
        'channels.publish',
        'contextHooks.beforeInference.observe',
        'contextHooks.beforeInference.inject.beforeUser',
      ],
    },
  },
}

// "Build" baked in at spawn, the way a compiled server's code is: read once at
// startup from $TOY_BUILD_FILE, never again. Only a respawn sees a new value —
// which is what the bridge's hot reload has to deliver.
const BUILD = (() => {
  const f = process.env.TOY_BUILD_FILE
  if (!f) return null
  try {
    return require('fs').readFileSync(f, 'utf8').trim() as string
  } catch {
    return 'none'
  }
})()

let policyReady = false
let demoStarted = false

async function startDemo() {
  if (demoStarted || !policyReady) return
  demoStarted = true
  try {
    const reg = (await request('channels/register', {
      channels: [{ id: 'toy:lobby', type: 'chat', label: 'Toy Lobby', direction: 'bidirectional', address: { channelId: 'raw-lobby' } }],
    })) as { results?: Array<{ id: string; accepted: boolean }> }
    log(`register: ${JSON.stringify(reg?.results)}`)
    if (!reg?.results?.some(r => r.id === 'toy:lobby' && r.accepted)) return

    setTimeout(() => {
      void request('channels/incoming', {
        messages: [
          {
            channelId: 'toy:lobby',
            messageId: 'toy-m1',
            author: { id: 'u1', name: 'toybot' },
            timestamp: new Date().toISOString(),
            content: [{ type: 'text', text: 'hello from the toy lobby' }],
            tags: ['chat:mention'],
          },
        ],
      }).then(r => log(`incoming result: ${JSON.stringify(r)}`))
    }, 500)

    setTimeout(() => {
      void request('push/event', {
        featureSet: 'toy',
        eventId: 'evt-1',
        timestamp: new Date().toISOString(),
        payload: { content: [{ type: 'text', text: 'toy push event fired' }] },
        tags: ['toy:heartbeat'],
      }).then(r => log(`push result: ${JSON.stringify(r)}`))
    }, 900)

    // Wake-gate exercise: a bot replying to the agent (held under wake="chat",
    // a plain wake under the default), then a from-human mention carrying a
    // chat-shaped origin (wakes; folds the held reply in), then a second bot
    // reply left held for the UserPromptSubmit hook to flush.
    const botReply = (messageId: string, text: string) => ({
      channelId: 'toy:lobby',
      messageId,
      author: { id: 'b1', name: 'otherbot' },
      timestamp: new Date().toISOString(),
      content: [{ type: 'text', text }],
      tags: ['chat:reply', 'chat:from-bot'],
    })
    setTimeout(() => {
      void request('channels/incoming', { messages: [botReply('toy-m2', 'bot echo')] }).then(r => log(`incoming(bot) result: ${JSON.stringify(r)}`))
    }, 1100)
    setTimeout(() => {
      void request('push/event', {
        featureSet: 'toy',
        eventId: 'evt-2',
        timestamp: new Date().toISOString(),
        origin: { source: 'toy', mcplChannelId: 'toy:lobby', channelId: 'raw-lobby', messageId: 'toy-m3', authorId: 'u2', authorName: 'toyhuman' },
        payload: { content: [{ type: 'text', text: 'toy human mention' }] },
        tags: ['chat:mention', 'chat:from-human'],
      }).then(r => log(`push(mention) result: ${JSON.stringify(r)}`))
    }, 1700)
    // A push naming the channel only by its NATIVE id (what discord-mcpl's
    // sweep/edit/delete/reaction pushes look like): must map via address.
    setTimeout(() => {
      void request('push/event', {
        featureSet: 'toy',
        eventId: 'evt-3',
        timestamp: new Date().toISOString(),
        origin: { source: 'toy', channelId: 'raw-lobby', messageId: 'toy-m5', authorId: 'u2', authorName: 'toyhuman' },
        payload: { content: [{ type: 'text', text: 'toy native-id mention' }] },
        tags: ['chat:mention', 'chat:from-human'],
      }).then(r => log(`push(native) result: ${JSON.stringify(r)}`))
    }, 1900)
    // A DM naming no channel (the author is the only routing fact): admitted
    // through dmAllowlist by author id even in whitelist mode.
    setTimeout(() => {
      void request('push/event', {
        featureSet: 'toy',
        eventId: 'evt-dm',
        timestamp: new Date().toISOString(),
        origin: { source: 'toy', messageId: 'toy-m6', authorId: 'u2', authorName: 'toyhuman' },
        payload: { content: [{ type: 'text', text: 'toy dm from toyhuman' }] },
        tags: ['chat:dm', 'chat:from-human'],
      }).then(r => log(`push(dm) result: ${JSON.stringify(r)}`))
    }, 2000)
    setTimeout(() => {
      void request('channels/incoming', { messages: [botReply('toy-m4', 'bot echo 2')] }).then(r => log(`incoming(bot2) result: ${JSON.stringify(r)}`))
    }, 2100)

    if (process.env.TOY_INFERENCE === '1') {
      setTimeout(() => {
        void request('inference/request', {
          featureSet: 'toy',
          messages: [{ role: 'user', content: 'Say the word "marble".' }],
        }).then(
          r => log(`inference answered: ${JSON.stringify(r)}`),
          e => log(`inference failed: ${e.message}`),
        )
      }, 1300)
    }
  } catch (e) {
    log(`demo failed: ${e instanceof Error ? e.message : e}`)
  }
}

function handle(msg: Json) {
  // Response to one of our requests?
  if ('id' in msg && !('method' in msg)) {
    const cb = pending.get(msg.id as number)
    if (cb) {
      pending.delete(msg.id as number)
      cb(msg.result, msg.error as never)
    }
    return
  }
  const method = msg.method as string
  const id = 'id' in msg ? msg.id : null
  const params = (msg.params ?? {}) as Json

  switch (method) {
    case 'initialize':
      respond(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, experimental: { mcpl: MCPL_CAPS } },
        serverInfo: { name: 'toy-mcpl', version: '0.1.0' },
      })
      return
    case 'notifications/initialized':
      return
    case 'featureSets/update': {
      const eff = (params.effectiveCapabilities as string[]) ?? []
      const enabled = (params.enabled as string[]) ?? []
      log(`policy: enabled=[${enabled.join(',')}] grant=[${eff.join(',')}]`)
      if (id != null) respond(id, { accepted: true })
      policyReady = enabled.includes('toy')
      if (policyReady) void startDemo()
      return
    }
    case 'tools/list':
      respond(id, {
        tools: [
          {
            name: 'ping',
            description: 'Replies pong (toy MCPL tool).',
            inputSchema: { type: 'object', properties: { echo: { type: 'string' } } },
            // RFC-008 class plus an unrelated key; the bridge must pass both through.
            _meta: { 'mcpl/class': ['control'], 'toy/extra': { nested: [1, 'two'] } },
          },
          ...(BUILD !== null
            ? [{ name: 'build', description: 'The build this process started with (toy).', inputSchema: { type: 'object', properties: {} } }]
            : []),
          { name: 'chatter', description: 'Someone says a line in the toy lobby: ordinary channel traffic (toy).', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
        ],
      })
      return
    case 'tools/call': {
      const name = params.name as string
      if (name === 'ping') {
        const echo = (params.arguments as Json | undefined)?.echo
        respond(id, { content: [{ type: 'text', text: `pong${echo ? ` ${echo}` : ''}` }] })
      } else if (name === 'chatter') {
        const said = String((params.arguments as Json | undefined)?.text ?? '')
        void request('channels/incoming', {
          messages: [{ channelId: 'toy:lobby', messageId: `toy-c${++seq}`, author: { id: 'u2', name: 'toyhuman' }, timestamp: new Date().toISOString(), content: [{ type: 'text', text: said }], tags: ['chat:ambient', 'chat:from-human'] }],
        })
        respond(id, { content: [{ type: 'text', text: 'said' }] })
      } else if (name === 'build' && BUILD !== null) {
        respond(id, { content: [{ type: 'text', text: `build ${BUILD} pid ${process.pid}` }] })
      } else respondError(id, -32602, `unknown tool ${name}`)
      return
    }
    case 'context/beforeInference': {
      const userMessage = params.userMessage
      // The length and the count of replacement characters: what a message decoded chunk by chunk loses.
      const whole = String(userMessage ?? '')
      log(`beforeInference: userMessage=${JSON.stringify(userMessage).slice(0, 80)} chars=${whole.length} replaced=${(whole.match(/�/g) ?? []).length}`)
      respond(id, {
        featureSet: 'toy',
        contextInjections: [
          { namespace: 'toy', position: 'beforeUser', content: 'TOY-CONTEXT: the toy server says hi' },
          // Should be DROPPED by the bridge unless inject.afterUser is granted:
          { namespace: 'toy', position: 'afterUser', content: 'TOY-UNGRANTED: this must not appear' },
        ],
      })
      return
    }
    case 'channels/open': {
      log(`open: ${params.channelId}`)
      respond(id, { channel: { id: 'toy:lobby', type: 'chat', label: 'Toy Lobby', direction: 'bidirectional' } })
      return
    }
    case 'channels/close': {
      log(`close: ${params.channelId}`)
      respond(id, { closed: true })
      return
    }
    case 'channels/publish': {
      log(`publish to ${params.channelId}: ${JSON.stringify(params.content).slice(0, 120)}`)
      respond(id, { delivered: true, messageId: `toy-pub-${++seq}` })
      return
    }
    case 'inference/lifecycle':
      log(`lifecycle: ${params.phase} ${params.inferenceId}`)
      return
    default:
      if (id != null) respondError(id, -32601, `toy server does not implement ${method}`)
  }
}

let buf = ''
process.stdin.on('data', (d: Buffer) => {
  buf += d.toString()
  let nl
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl)
    buf = buf.slice(nl + 1)
    if (!line.trim()) continue
    try {
      handle(JSON.parse(line))
    } catch (e) {
      log(`bad line: ${e instanceof Error ? e.message : e}`)
    }
  }
})
// Lifecycle witness for the bridge's respawn ordering: TOY_EVENTS_FILE gets a
// line at start and at exit; TOY_LINGER_MS keeps a stopped server alive that
// long after SIGTERM / stdin end (a slow shutdown holding its resources).
const events = process.env.TOY_EVENTS_FILE
const note = (what: string) => {
  if (events) require('fs').appendFileSync(events, `${what} ${process.pid} ${Date.now()}\n`)
}
const linger = Number(process.env.TOY_LINGER_MS ?? 0)
let exiting = false
const stop = () => {
  if (exiting) return
  exiting = true
  setTimeout(() => {
    note('exit')
    process.exit(0)
  }, linger)
}
process.on('SIGTERM', stop)
process.stdin.on('end', stop)
note('start')
log('toy MCPL server up')
