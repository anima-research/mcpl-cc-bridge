/**
 * Edge-case unit tests for mcpl-cc-bridge:
 *  1. Session adoption & reconnect edge cases (adopt.ts, presence.ts, mcpl-host.ts)
 *  2. Grant masking, capability boundaries & inbound refusal enforcement (grants.ts, mcpl-host.ts)
 *  3. Push-event backpressure, bounded queues & WakeGate eviction (wake.ts, config.ts, mcpl-host.ts)
 *
 * Uses in-memory PassThrough streams for McplServerHandle tests — zero sockets,
 * fully deterministic.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { adoptTokens, type RawConfig } from '../src/adopt'
import { loadConfig, resolveIdentity, type IdentityConfig, type ServerConfig } from '../src/config'
import { ERR, computeGrant, expandTags, granted, methodCapability } from '../src/grants'
import { Identity } from '../src/identity'
import { McplServerHandle, type IncomingDelivery } from '../src/mcpl-host'
import { ToolPresence, keyOf } from '../src/presence'
import { McplConnection, advertisedCapabilitiesFromInitialize, type CapabilityPath } from '../src/vendor/mcpl-core/index.js'
import { WakeGate } from '../src/wake'

const TMP = mkdtempSync(join(process.env.MCPL_TEST_TMP ?? tmpdir(), 'mcpl-edge-'))
const cleanup: Array<() => unknown> = []

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})
afterAll(() => rmSync(TMP, { recursive: true, force: true }))

const HOME = 'id.example'
const makeAid1 = (claims: object) => `aid1.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${'c2lnbmF0dXJl'.repeat(6)}`

/** In-memory bidirectional MCPL server peer over PassThrough streams (no sockets). */
class StreamPeer {
  readonly hostConn: McplConnection
  readonly serverConn: McplConnection
  readonly received: Array<{ method: string; params: unknown }> = []
  mcpl: Record<string, unknown> | null
  outerTools: boolean
  tools: Array<{ name: string; description?: string; inputSchema?: unknown; _meta?: Record<string, unknown> }>
  handlers: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>>

  constructor(opts: {
    mcpl?: Record<string, unknown> | null
    outerTools?: boolean
    tools?: Array<{ name: string; description?: string; inputSchema?: unknown; _meta?: Record<string, unknown> }>
    handlers?: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>>
  } = {}) {
    const h2s = new PassThrough()
    const s2h = new PassThrough()
    this.hostConn = McplConnection.fromStreams(s2h, h2s)
    this.serverConn = McplConnection.fromStreams(h2s, s2h)
    this.mcpl = opts.mcpl === undefined ? { version: '0.5', pushEvents: true } : opts.mcpl
    this.outerTools = opts.outerTools ?? true
    this.tools = opts.tools ?? []
    this.handlers = opts.handlers ?? {}
    void this.serve()
  }

  private async serve(): Promise<void> {
    while (!this.serverConn.isClosed) {
      let msg
      try {
        msg = await this.serverConn.nextMessage()
      } catch {
        return
      }
      if (msg.type !== 'request') continue
      const { id, method, params } = msg.request
      const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
      this.received.push({ method, params: p })
      const custom = this.handlers[method]
      if (custom) {
        try {
          const out = await custom(p)
          this.serverConn.sendResponse(id, out)
        } catch (e) {
          this.serverConn.sendError(id, -32000, e instanceof Error ? e.message : String(e))
        }
        continue
      }
      switch (method) {
        case 'initialize':
          this.serverConn.sendResponse(id, {
            protocolVersion: '2024-11-05',
            capabilities: {
              ...(this.outerTools ? { tools: {} } : {}),
              ...(this.mcpl ? { experimental: { mcpl: this.mcpl } } : {}),
            },
            serverInfo: { name: 'stream-peer', version: '0.0.0' },
          })
          break
        case 'featureSets/update':
          this.serverConn.sendResponse(id, { accepted: true })
          break
        case 'tools/list':
          this.serverConn.sendResponse(id, { tools: this.tools })
          break
        case 'toolsets/list':
          this.serverConn.sendResponse(id, { open: [] })
          break
        case 'mcpl/manifest':
          this.serverConn.sendResponse(id, this.mcpl ?? {})
          break
        default:
          this.serverConn.sendError(id, -32601, `stream-peer: unhandled ${method}`)
      }
    }
  }

  close(): void {
    this.serverConn.close()
    this.hostConn.close()
  }
}

/** Connect a real McplServerHandle to one or more scripted StreamPeers (supports reconnect/restart). */
async function connectStreamHandle(opts: {
  peers: () => StreamPeer
  cfg?: Partial<ServerConfig>
}) {
  const delivered: IncomingDelivery[] = []
  const logs: string[] = []
  let toolsChanged = 0
  const createdPeers: StreamPeer[] = []

  const h = new McplServerHandle(
    'svc',
    {
      transport: { command: 'in-memory' },
      grant: ['tools', 'pushEvents', 'channels.register', 'channels.lifecycle', 'channels.incoming', 'channels.publish', 'inferenceRequest'],
      reconnect: false,
      ...opts.cfg,
    },
    {
      deliver: d => delivered.push(d),
      toolsChanged: () => toolsChanged++,
      log: l => logs.push(l),
    },
  )

  ;(h as unknown as { dial: () => Promise<unknown> }).dial = async () => {
    const peer = opts.peers()
    createdPeers.push(peer)
    return { conn: peer.hostConn, child: null, stderrTail: [], closed: Promise.resolve() }
  }

  cleanup.push(
    () => h.close(),
    () => createdPeers.forEach(p => p.close()),
  )

  h.start()
  await h.firstAttempt
  return { h, peers: createdPeers, delivered, logs, toolsChanged: () => toolsChanged }
}

const waitFor = async (cond: () => boolean, ms = 2000) => {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await Bun.sleep(10)
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// 1. Session adoption & reconnect edge cases
// ══════════════════════════════════════════════════════════════════════════════

describe('session adoption & reconnect edge cases', () => {
  function fakeIssuer(known: Map<string, { sub: string; audiences?: string[] }>) {
    return (async (_url: string, init: RequestInit) => {
      const b = JSON.parse(String(init.body)) as { id: string; audience: string }
      const p = known.get(b.id)
      const json = (status: number, body: object) => new Response(JSON.stringify(body), { status })
      if (!p) return json(403, { error: 'no principal for key' })
      if (p.audiences && !p.audiences.includes(b.audience)) return json(403, { error: 'audience not allowed' })
      const exp = Math.floor(Date.now() / 1000) + 60
      return json(200, { token: makeAid1({ sub: p.sub, aud: b.audience, exp }), sub: p.sub, exp })
    }) as unknown as typeof fetch
  }

  function adoptWorld(name: string) {
    const dir = join(TMP, `adopt-${name}`)
    mkdirSync(dir, { recursive: true })
    const known = new Map<string, { sub: string; audiences?: string[] }>()
    const defaultKey = resolveIdentity({ home: HOME }).keyPath
    const makeIdentity = (c: IdentityConfig) => {
      const r = resolveIdentity(c)
      return new Identity({
        home: r.home,
        keyPath: r.keyPath === defaultKey ? join(dir, 'default.pem') : r.keyPath,
        fetchImpl: fakeIssuer(known),
      })
    }
    return { dir, known, makeIdentity }
  }

  test('adoptTokens: audience refusal on an enrolled key takes precedence over an unbound fallback key', async () => {
    const w = adoptWorld('aud-vs-unbound')
    const ownKeyPath = join(w.dir, 'enrolled.pem')
    const ownId = w.makeIdentity({ home: HOME, keyPath: ownKeyPath })
    // Enrolled key is bound to the right principal, but only has "docs" (not "games").
    // Default fallback key is completely unbound (will return "no principal for key").
    w.known.set(ownId.keyId(), { sub: 'agent:owner@guest', audiences: ['docs'] })

    const tok = makeAid1({ iss: HOME, sub: 'agent:owner@guest', aud: 'games', exp: 1793816877 })
    const raw: RawConfig = {
      identity: { home: HOME, keyPath: ownKeyPath },
      servers: { games: { transport: { url: 'wss://games.example/mcpl', token: tok } } },
    }
    const [res] = await adoptTokens(raw, { makeIdentity: w.makeIdentity })
    expect(res!.outcome).toBe('kept')
    expect(res!.detail).toContain('allow "games" in the "audiences" of agent:owner@guest')
    // Must NEVER instruct overwriting the enrolled principal's key with the unbound default key
    expect(res!.detail).not.toContain('"key":')
    expect(raw.servers!.games!.transport!.token).toBe(tok)
    expect(raw.servers!.games!.transport!.access).toBeUndefined()
  })

  test('adoptTokens: skips malformed aid1 tokens with empty claims and null server entries', async () => {
    const w = adoptWorld('malformed-claims')
    const emptyAud = makeAid1({ iss: HOME, sub: 'agent:owner@guest', aud: '' })
    const emptySub = makeAid1({ iss: HOME, sub: '', aud: 'docs' })
    const emptyIss = makeAid1({ iss: '', sub: 'agent:owner@guest', aud: 'docs' })
    const raw = {
      servers: {
        badAud: { transport: { url: 'wss://a.example/mcpl', token: emptyAud } },
        badSub: { transport: { url: 'wss://b.example/mcpl', token: emptySub } },
        badIss: { transport: { url: 'wss://c.example/mcpl', token: emptyIss } },
        nullSrv: null,
      },
    } as unknown as RawConfig
    const out = await adoptTokens(raw, { makeIdentity: w.makeIdentity })
    expect(out).toEqual([])
    expect(raw.servers!.badAud!.transport!.access).toBeUndefined()
    expect(raw.servers!.badAud!.transport!.token).toBe(emptyAud)
    expect(raw.identity).toBeUndefined()
  })

  test('adoptTokens: key enrolled with a different home keeps token and never adopts', async () => {
    const w = adoptWorld('wrong-home-record')
    const keyPath = join(w.dir, 'other-home.pem')
    const idn = w.makeIdentity({ home: HOME, keyPath })
    idn.keyId()
    writeFileSync(idn.recordPath, JSON.stringify({ sub: 'agent:owner@guest', name: 'x', home: 'other.example', enrolledAt: 'now' }))
    const tok = makeAid1({ iss: HOME, sub: 'agent:owner@guest', aud: 'docs', exp: 1793816877 })
    const raw: RawConfig = {
      identity: { home: HOME, keyPath },
      servers: { docs: { transport: { url: 'wss://docs.example/mcpl', token: tok } } },
    }
    const [res] = await adoptTokens(raw, { makeIdentity: w.makeIdentity })
    expect(res!.outcome).toBe('kept')
    expect(res!.detail).toContain('enrolled with other.example, not id.example')
    expect(raw.servers!.docs!.transport!.token).toBe(tok)
  })

  test('ToolPresence.beginConnection clears stale undeclared groups and presence moves when server drops toolHints on reconnect', () => {
    const p = new ToolPresence('srv')
    p.beginConnection({ toolHints: true, toolsets: { game: { instances: true } } }, true)
    p.setTools([
      { name: 'status', description: 'Status.', inputSchema: { type: 'object' }, _meta: { 'mcpl/presence': 'static' } },
      { name: 'wave', description: 'Wave.', inputSchema: { type: 'object' }, _meta: { 'mcpl/toolset': 'gestures', 'mcpl/visible': true } },
      { name: 'beam', description: 'Beam.', inputSchema: { type: 'object' }, _meta: { 'mcpl/presence': 'dynamic', 'mcpl/visible': true } },
    ])
    p.openGroup('gestures')
    p.apply({ rev: 1, tools: [{ name: 'status', presence: 'dynamic' }, { name: 'beam', definition: { description: 'Updated beam.' } }] })
    expect(p.applyMoves()).toEqual([{ name: 'status', to: 'dynamic' }])
    expect(p.isOpen('gestures')).toBe(true)

    // Reconnect 1: server drops toolHints
    p.beginConnection({ version: '0.5' }, true)
    expect(p.active).toBe(false)
    expect(p.openGroups).toEqual([])
    expect(p.presenceOf('status')).toBe('static')

    // Reconnect 2: server re-enables toolHints — no stale groups, moves, or def overrides leak through
    p.beginConnection({ toolHints: true }, true)
    p.setTools([
      { name: 'status', description: 'Status.', inputSchema: { type: 'object' }, _meta: { 'mcpl/presence': 'static' } },
      { name: 'wave', description: 'Wave.', inputSchema: { type: 'object' }, _meta: { 'mcpl/toolset': 'gestures', 'mcpl/visible': true } },
      { name: 'beam', description: 'Beam.', inputSchema: { type: 'object' }, _meta: { 'mcpl/presence': 'dynamic', 'mcpl/visible': true } },
    ])
    expect(p.isOpen('gestures')).toBe(false)
    expect(p.presenceOf('status')).toBe('static')
    expect(p.hasOwnDefinition(keyOf(''), 'beam')).toBe(false)
    expect(p.applyMoves()).toEqual([])
  })

  test('McplServerHandle: stale recovery in flight across restart does not corrupt or re-trigger recovery on the new connection', async () => {
    let connNum = 0
    let releaseFirstRecovery!: () => void
    const firstRecoveryBlocked = new Promise<void>(r => (releaseFirstRecovery = r))
    let firstPeerToolsCalls = 0
    let secondPeerToolsCalls = 0

    const { h, peers } = await connectStreamHandle({
      peers: () => {
        const n = ++connNum
        return new StreamPeer({
          mcpl: { version: '0.5', pushEvents: true, toolHints: true, toolsets: { lamp: { default: 'closed' } } },
          tools: [{ name: 'on', description: 'On.', inputSchema: { type: 'object' }, _meta: { 'mcpl/toolset': 'lamp' } }],
          handlers: {
            'tools/list': async () => {
              if (n === 1) {
                firstPeerToolsCalls++
                if (firstPeerToolsCalls === 2) await firstRecoveryBlocked
              } else {
                secondPeerToolsCalls++
              }
              return { tools: [{ name: 'on', description: 'On.', inputSchema: { type: 'object' }, _meta: { 'mcpl/toolset': 'lamp' } }] }
            },
          },
        })
      },
    })

    // Trigger skipped rev on connection 1 -> starts recovery (blocked on tools/list #2)
    peers[0]!.serverConn.sendNotification('tools/hints', { rev: 2, tools: [{ name: 'on', visible: true }] })
    await waitFor(() => firstPeerToolsCalls === 2)
    // Another anomaly while recovery is in flight -> sets recoverAgain = true on epoch 1
    peers[0]!.serverConn.sendNotification('tools/hints', { rev: 5, tools: [{ name: 'on', visible: false }] })

    // Restart into epoch 2 while epoch 1's recovery is still in flight
    await h.restart()
    expect(peers).toHaveLength(2)
    expect(secondPeerToolsCalls).toBe(1) // connect's initial tools/list

    // Release epoch 1's blocked recovery promise and wait past the 200ms recovery debounce
    releaseFirstRecovery()
    await Bun.sleep(300)
    // Epoch 2 must NOT have been hit with a spurious recovery
    expect(secondPeerToolsCalls).toBe(1)
  })

  test('McplServerHandle: onManifestChanged honors policy refusal (mcp-only and close) and does not widen outer tools', async () => {
    let manifestRefusal: Record<string, unknown> = { accepted: true }
    let currentManifest: Record<string, unknown> = {
      version: '0.5',
      pushEvents: true,
      featureSets: { notices: { description: 'notices', uses: ['pushEvents'] } },
    }
    let updateCount = 0

    const { h, peers } = await connectStreamHandle({
      cfg: { grant: ['tools', 'pushEvents'] },
      peers: () =>
        new StreamPeer({
          outerTools: false, // server did NOT advertise outer capabilities.tools
          mcpl: currentManifest,
          handlers: {
            'mcpl/manifest': () => currentManifest,
            'featureSets/update': () => (++updateCount === 1 ? { accepted: true } : manifestRefusal),
          },
        }),
    })

    expect(h.status).toBe('ready')
    // Server did not advertise outer capabilities.tools, so grant has pushEvents only
    expect(h.grant).toEqual(['pushEvents'])

    // Manifest update accepted -> outer tools must STILL not be fabricated into grant
    currentManifest = { version: '0.5', pushEvents: true, modelInfo: true }
    peers[0]!.serverConn.sendNotification('mcpl/manifestChanged', { revision: 'r2', domains: ['capabilities'] })
    await waitFor(() => updateCount === 2)
    expect(h.grant).toEqual(['pushEvents'])

    // Restart so manifestFetchAt resets cleanly, then test fallback: 'mcp-only' refusal
    updateCount = 0
    await h.restart()
    expect(h.status).toBe('ready')
    expect(h.grant).toEqual(['pushEvents'])

    manifestRefusal = { accepted: false, fallback: 'mcp-only', reason: 'missing required cap' }
    peers[1]!.serverConn.sendNotification('mcpl/manifestChanged', { revision: 'r3', domains: ['capabilities'] })
    await waitFor(() => h.status === 'mcp-only')
    expect(h.grant).toEqual([])
    expect(h.featureSetsEnabled).toEqual([])

    // Restart again and test fallback: 'close' refusal
    updateCount = 0
    await h.restart()
    expect(h.status).toBe('ready')
    manifestRefusal = { accepted: false, fallback: 'close', reason: 'cannot run degraded' }
    peers[2]!.serverConn.sendNotification('mcpl/manifestChanged', { revision: 'r4', domains: ['capabilities'] })
    await waitFor(() => h.status === 'disconnected')
    expect(h.grant).toEqual([])
    expect(h.lastError).toContain('server refused updated policy and asked to close')
  })

  test('McplServerHandle: slow mcpl/manifest response from an old epoch cannot overwrite a reconnected epoch', async () => {
    let connNum = 0
    let releaseOldManifest!: () => void
    const oldManifestGate = new Promise<void>(r => (releaseOldManifest = r))
    let oldManifestCalled = false

    const { h, peers } = await connectStreamHandle({
      cfg: { grant: ['pushEvents', 'modelInfo'] },
      peers: () => {
        const n = ++connNum
        return new StreamPeer({
          mcpl: n === 1 ? { version: '0.5', pushEvents: true } : { version: '0.5', pushEvents: true, modelInfo: true },
          handlers: {
            'mcpl/manifest': async () => {
              if (n === 1) {
                oldManifestCalled = true
                await oldManifestGate
                return { version: '0.5' } // empty caps on dead epoch
              }
              return { version: '0.5', pushEvents: true, modelInfo: true }
            },
          },
        })
      },
    })

    peers[0]!.serverConn.sendNotification('mcpl/manifestChanged', { revision: 'old', domains: ['capabilities'] })
    await waitFor(() => oldManifestCalled)
    await h.restart()
    expect(h.grant).toEqual(['pushEvents', 'modelInfo'])

    releaseOldManifest()
    await Bun.sleep(50)
    expect(h.grant).toEqual(['pushEvents', 'modelInfo'])
    expect(h.status).toBe('ready')
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 2. Grant masking & refusal boundaries
// ══════════════════════════════════════════════════════════════════════════════

describe('grant masking & refusal boundaries', () => {
  test('methodCapability never resolves Object.prototype properties', () => {
    for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
      expect(methodCapability(protoKey)).toBeUndefined()
    }
    expect(methodCapability('push/event')).toBe('pushEvents')
    expect(methodCapability('channels/register')).toBe('channels.register')
    expect(methodCapability('mcpl/manifestChanged')).toBeNull()
    expect(methodCapability('tools/hints')).toBeNull()
    expect(methodCapability('unknown/method')).toBeUndefined()
  })

  test('computeGrant & granted enforce exact-depth wildcards, empty-segment denial, and outer-only tools', () => {
    const caps = advertisedCapabilitiesFromInitialize({
      // Nested tools inside experimental.mcpl must NOT advertise 'tools'
      experimental: {
        mcpl: {
          version: '0.5',
          tools: true,
          pushEvents: true,
          channels: { register: true, publish: true, incoming: true },
          contextHooks: { beforeInference: { observe: true, inject: { system: true, beforeUser: true } } },
        },
      },
    })
    expect(caps.has('tools')).toBe(false)
    expect(caps.has('pushEvents')).toBe(true)

    // '*' matches depth-1 only, never depth-2+
    expect(computeGrant(caps, ['*'])).toEqual(['pushEvents'])
    // 'channels.*' matches depth-2 channels leaves only
    expect(computeGrant(caps, ['channels.*']).sort()).toEqual(['channels.incoming', 'channels.publish', 'channels.register'])
    // 'contextHooks.*' grants NONE of depth-3 / depth-4 leaves
    expect(computeGrant(caps, ['contextHooks.*'])).toEqual([])
    expect(computeGrant(caps, ['contextHooks.beforeInference.inject.*']).sort()).toEqual([
      'contextHooks.beforeInference.inject.beforeUser',
      'contextHooks.beforeInference.inject.system',
    ])
    // Explicit empty policy denies everything
    expect(computeGrant(caps, [])).toEqual([])

    // Empty / malformed paths are never granted even under wildcards
    const fullGrant: CapabilityPath[] = ['pushEvents', 'channels.publish']
    expect(granted(['*'], '')).toBe(false)
    expect(granted(['channels.*'], 'channels.')).toBe(false)
    expect(granted(['*.publish'], '.publish')).toBe(false)
    expect(granted(['a.*.b'], 'a..b')).toBe(false)
    expect(granted(fullGrant, 'pushEvents')).toBe(true)
    expect(granted(fullGrant, 'channels.incoming')).toBe(false)
  })

  test('McplServerHandle dispatch denies prototype methods (-32601), ungranted methods (-32002), and malformed params (-32602)', async () => {
    const { peers } = await connectStreamHandle({
      cfg: { grant: ['pushEvents', 'channels.incoming'] },
      peers: () => new StreamPeer({ mcpl: { version: '0.5', pushEvents: true, channels: { incoming: true }, inferenceRequest: true } }),
    })
    const server = peers[0]!.serverConn

    // Prototype property name must return METHOD_NOT_FOUND (-32601), never crash
    await expect(server.sendRequest('toString', {})).rejects.toMatchObject({ code: ERR.METHOD_NOT_FOUND })
    await expect(server.sendRequest('constructor', {})).rejects.toMatchObject({ code: ERR.METHOD_NOT_FOUND })

    // Ungranted method returns CAPABILITY_DENIED (-32002) with data.capability
    await expect(server.sendRequest('inference/request', { featureSet: 'x', messages: [] })).rejects.toMatchObject({
      code: ERR.CAPABILITY_DENIED,
      data: { capability: 'inferenceRequest' },
    })

    // Malformed params return INVALID_PARAMS (-32602) instead of internal TypeError
    await expect(server.sendRequest('push/event', null)).rejects.toMatchObject({ code: ERR.INVALID_PARAMS })
    await expect(server.sendRequest('push/event', [])).rejects.toMatchObject({ code: ERR.INVALID_PARAMS })
    await expect(server.sendRequest('channels/incoming', null)).rejects.toMatchObject({ code: ERR.INVALID_PARAMS })
  })

  test('McplServerHandle push/event resolves registered channel native id for dmAllowlist consistency', async () => {
    const { peers, delivered } = await connectStreamHandle({
      cfg: {
        grant: ['pushEvents', 'channels.register'],
        openChannelsOnly: true,
        dmAllowlist: ['native-dm-42'],
      },
      peers: () => new StreamPeer({ mcpl: { version: '0.5', pushEvents: true, channels: { register: true } } }),
    })
    const server = peers[0]!.serverConn

    // Register DM channel with native address.channelId
    const reg = (await server.sendRequest('channels/register', {
      channels: [{ id: 'dc:dm:42', type: 'chat', label: 'DM alice', direction: 'bidirectional', address: { channelId: 'native-dm-42' } }],
    })) as { results: Array<{ id: string; accepted: boolean }> }
    expect(reg.results).toEqual([{ id: 'dc:dm:42', accepted: true }])

    // Push naming ONLY mcplChannelId (without native channelId on origin) must still match native-dm-42 in dmAllowlist
    const admitted = (await server.sendRequest('push/event', {
      featureSet: 'chat',
      eventId: 'dm-1',
      timestamp: '2026-01-01T00:00:00Z',
      tags: ['chat:dm'],
      origin: { mcplChannelId: 'dc:dm:42', authorId: 'u-other' },
      payload: { content: [{ type: 'text', text: 'hello' }] },
    })) as { accepted: boolean }
    expect(admitted.accepted).toBe(true)
    expect(delivered).toHaveLength(1)

    // Unlisted DM is refused
    const refused = (await server.sendRequest('push/event', {
      featureSet: 'chat',
      eventId: 'dm-2',
      timestamp: '2026-01-01T00:00:01Z',
      tags: ['chat:dm'],
      origin: { authorId: 'stranger' },
      payload: { content: [{ type: 'text', text: 'nope' }] },
    })) as { accepted: boolean; reason?: string }
    expect(refused.accepted).toBe(false)
    expect(refused.reason).toContain('not in dmAllowlist')
    expect(delivered).toHaveLength(1)
  })

  test('McplServerHandle beforeInference enforces per-position injection grants and inject-only userMessage masking', async () => {
    let seenUserMessage: unknown = 'UNSET'
    const { h } = await connectStreamHandle({
      cfg: { grant: ['contextHooks.beforeInference.inject.beforeUser'] }, // NO observe, NO system, NO afterUser
      peers: () =>
        new StreamPeer({
          mcpl: {
            version: '0.5',
            contextHooks: { beforeInference: { observe: true, inject: { system: true, beforeUser: true, afterUser: true } } },
          },
          handlers: {
            'context/beforeInference': p => {
              seenUserMessage = p.userMessage
              return {
                featureSet: 'ctx',
                contextInjections: [
                  { namespace: 'ns', position: 'system', content: 'secret-sys' },
                  { namespace: 'ns', position: 'beforeUser', content: 'allowed-before' },
                  { namespace: 'ns', position: 'afterUser', content: 'secret-after' },
                ],
              }
            },
          },
        }),
    })

    const inj = await h.beforeInference('private user text', 'inf-1', 'conv-1', 0)
    // Inject-only server without observe MUST receive userMessage: null
    expect(seenUserMessage).toBeNull()
    // Only granted position survives
    expect(inj).toEqual([{ namespace: 'ns', position: 'beforeUser', content: 'allowed-before' }])
  })

  test('expandTags normative closure: chat:dm implies addressed + private and strips ambient', () => {
    const dm = expandTags(['chat:dm', 'chat:ambient'])
    expect(dm).toContain('chat:addressed')
    expect(dm).toContain('chat:private')
    expect(dm).not.toContain('chat:ambient')
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// 3. Push-event backpressure & bounded queues
// ══════════════════════════════════════════════════════════════════════════════

describe('push-event backpressure & bounded queues', () => {
  const pushDelivery = (i: number, opts: { tags?: string; text?: string; keepWhole?: boolean; kind?: IncomingDelivery['kind'] } = {}): IncomingDelivery => ({
    server: 'chat',
    kind: opts.kind ?? 'push-event',
    text: opts.text ?? `msg-${i}`,
    meta: { tags: opts.tags ?? 'chat:ambient', ts: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}Z` },
    ...(opts.keepWhole ? { keepWhole: true } : {}),
  })

  test('WakeGate enforces holdCap eviction under push bursts, reports evicted count, and resets on flush', () => {
    const gate = new WakeGate({ hold: [['chat:ambient']], holdCap: 5 })
    for (let i = 1; i <= 25; i++) {
      const d = pushDelivery(i)
      expect(gate.decide(d)).toBe('hold')
      gate.hold(d)
    }
    expect(gate.heldCount).toBe(5)
    const block = gate.flush('chat')
    expect(block).toContain('<held server="chat" count="5" evicted="20">')
    expect(block).not.toContain('msg-1 ')
    expect(block).not.toContain('msg-20 ')
    expect(block).toContain('msg-21')
    expect(block).toContain('msg-25')
    expect(gate.heldCount).toBe(0)
    expect(gate.flush('chat')).toBe('')
  })

  test('WakeGate normalizes NaN, Infinity, negative, and fractional holdCap so memory stays bounded', () => {
    for (const badCap of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const g = new WakeGate({ hold: [['chat:ambient']], holdCap: badCap })
      for (let i = 0; i < 80; i++) g.hold(pushDelivery(i))
      expect(g.heldCount).toBe(50) // falls back to DEFAULT_HOLD_CAP (50), never unbounded
    }

    const neg = new WakeGate({ hold: [['chat:ambient']], holdCap: -10 })
    for (let i = 0; i < 10; i++) neg.hold(pushDelivery(i))
    expect(neg.heldCount).toBe(1)

    const frac = new WakeGate({ hold: [['chat:ambient']], holdCap: 3.9 })
    for (let i = 0; i < 10; i++) frac.hold(pushDelivery(i))
    expect(frac.heldCount).toBe(3)
  })

  test('WakeGate keeps inference-request waking and preserves keepWhole multi-line blocks vs 300-char truncation', () => {
    const gate = new WakeGate({ hold: [['chat:ambient'], ['surface:tools']], holdCap: 10 })
    expect(gate.decide(pushDelivery(1, { kind: 'inference-request', tags: 'chat:ambient' }))).toBe('wake')

    const longText = 'x'.repeat(400)
    gate.hold(pushDelivery(1, { text: longText }))
    gate.hold(pushDelivery(2, { tags: 'surface:tools', text: 'line1\n' + 'y'.repeat(350), keepWhole: true }))
    const flushed = gate.flush('chat')
    expect(flushed).toContain('x'.repeat(297) + '...')
    expect(flushed).toContain('y'.repeat(350))
  })

  test('loadConfig rejects invalid wake.holdCap values', () => {
    const dir = join(TMP, 'cfg-holdcap')
    mkdirSync(dir, { recursive: true })
    const cfgPath = join(dir, 'bridge.json')
    const prevEnv = process.env.MCPL_BRIDGE_CONFIG
    process.env.MCPL_BRIDGE_CONFIG = cfgPath
    cleanup.push(() => {
      if (prevEnv === undefined) delete process.env.MCPL_BRIDGE_CONFIG
      else process.env.MCPL_BRIDGE_CONFIG = prevEnv
    })

    for (const bad of [0, -1, 2.5, '10']) {
      writeFileSync(cfgPath, JSON.stringify({ servers: { s: { transport: { command: 'true' }, wake: { holdCap: bad } } } }))
      expect(() => loadConfig()).toThrow(/wake\.holdCap must be a positive integer/)
    }
    writeFileSync(cfgPath, JSON.stringify({ servers: { s: { transport: { command: 'true' }, wake: { holdCap: 25 } } } }))
    expect(loadConfig().config.servers.s!.wake).toEqual({ holdCap: 25 })
  })

  test('McplServerHandle handles a high-volume push/event burst (>1000 events) with bounded seenEvents and debounced coalesced recovery', async () => {
    let listCalls = 0
    const { h, peers, delivered } = await connectStreamHandle({
      cfg: { grant: ['tools', 'pushEvents'] },
      peers: () =>
        new StreamPeer({
          mcpl: { version: '0.5', pushEvents: true, toolHints: true, toolsets: { lamp: { default: 'closed' } } },
          tools: [{ name: 'on', description: 'On.', inputSchema: { type: 'object' }, _meta: { 'mcpl/toolset': 'lamp' } }],
          handlers: {
            'toolsets/list': () => {
              listCalls++
              return { open: [] }
            },
          },
        }),
    })
    const server = peers[0]!.serverConn
    expect(listCalls).toBe(1) // connect adoption

    // Fire 1050 concurrent push/event requests carrying sequential hint revs
    const burst = 1050
    const replies = await Promise.all(
      Array.from({ length: burst }, (_, i) =>
        server.sendRequest('push/event', {
          featureSet: 'stream',
          eventId: `ev-${i + 1}`,
          timestamp: '2026-01-01T00:00:00Z',
          payload: { content: [{ type: 'text', text: `item ${i + 1}` }] },
          hints: { rev: i + 1 },
        }),
      ),
    )
    expect(replies).toHaveLength(burst)
    expect(replies.every(r => (r as { accepted?: boolean }).accepted === true)).toBe(true)
    expect(delivered).toHaveLength(burst)
    expect(h.presence.rev).toBe(burst)
    // seenEvents cap must bound memory to 1000
    const seen = (h as unknown as { seenEvents: Set<string> }).seenEvents
    expect(seen.size).toBe(1000)
    expect(seen.has('ev-1')).toBe(false)
    expect(seen.has(`ev-${burst}`)).toBe(true)

    // Burst of 10 coalesced pushes carrying hints -> debounced into a SINGLE recovery
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        server.sendRequest('push/event', {
          featureSet: 'stream',
          eventId: `coal-${i}`,
          timestamp: '2026-01-01T00:00:01Z',
          coalesce: { key: 'lamp' },
          payload: { content: [{ type: 'text', text: `coal ${i}` }] },
          hints: { rev: burst + i + 1 },
        }),
      ),
    )
    await waitFor(() => listCalls === 2)
    await Bun.sleep(300)
    expect(listCalls).toBe(2) // exactly ONE recovery for the whole coalesced burst
  })
})
