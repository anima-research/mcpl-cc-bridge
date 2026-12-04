# mcpl-cc-bridge

A Claude Code plugin that hosts **MCPL servers** from inside a CC session. One
adapter process is simultaneously:

1. **MCP server** — proxies MCPL `tools/list`/`tools/call` as `<server>__<tool>`,
   forwards `tools/list_changed`, and adds bridge tools:
   - `mcpl_status` — connections, grants, feature sets, registered channel
     count, open channels (by label), held count, pending inference
   - `mcpl_channels` — registered channels as `label — id`, filterable
   - `mcpl_send` — `channels/publish` into a registered channel
   - `mcpl_open` / `mcpl_close` — `channels/open` / `channels/close` on a
     registered channel (subscribe to / leave its ordinary traffic)
   - `mcpl_judge` — have a small model decide when a server's ordinary
     traffic wakes the session. See [Judge rules](#judge-rules)
   - `mcpl_enable` / `mcpl_disable` — start / stop configured servers for the
     session; `mcpl_reload` — re-read the config, and with `server` hot-reload
     servers (respawn / redial). See [Managing servers](#managing-servers-from-the-session)

   Everywhere a channel is named (`channel_id`), the channel's **display
   label** is accepted as well as its id — display form == address form.
   `mcpl_channels` and the `channel="…"` attribute on delivered messages print
   exactly the string to pass back. A reference resolves when exactly **one**
   channel answers to it: by display label (trimmed, case-insensitive, leading
   `#` optional), by that label minus a trailing ` (qualifier)`, or by id. Two
   or more is an error quoting each match's label and id — no form wins over
   another, and there is no fuzzy matching, because a best guess is a silent
   wrong-room delivery. `id:<channel id>` always means that id and nothing
   else.

   Labels are **disambiguated actively** so that rule never strands a channel:
   the server's label is shown as-is unless it would also answer for another
   channel (an exact duplicate, a bare `general` beside `general (Guild)`, a
   label equal to another channel's id), in which case the channel is shown
   with its id appended — `general (discord:1234)` — or, if even that is
   taken (ids differing only in case), as the escape `id:<id>`. A label
   beginning with `id:` is shown with a leading `#`; control characters and
   line breaks collapse to spaces. Display labels follow the registered set,
   and a channel keeps answering to every label it was ever shown with, so a
   form printed before a look-alike registered still names its channel — or
   is an ambiguity error — and is never a delivery to the other room.
   - `mcpl_answer` — resolve a held `inference/request`

   A proxied tool keeps its server's `_meta` unchanged, so MCPL RFC-008 tool
   classes (`mcpl/class`) reach the client; the bridge tools declare their own
   (`src/tool-classes.ts`).
2. **Channel provider** (`claude/channel`) — `push/event`, `channels/incoming`,
   and `inference/request` arrive as `<channel source="mcpl" ...>` messages that
   start a turn (wake authority included), subject to the per-server
   [wake policy](#wake-policy).
3. **MCPL host proper** — the policy plane lives here, per SPEC 0.5:
   - effective grant = advertised ∩ config allowlist (`capabilityPatternMatches`,
     exact-depth `*`), absence is denial
   - mandatory initial `featureSets/update` as a **Request**; degradation receipts
     honored (`fallback: mcp-only | close`), never widened in response
   - dual-shape `featureSets` normalization (0.5 object / 0.4 array)
   - per-descriptor channel authorization with itemized results; host-owned
     desired-open state reconciled through `channels/open` at every registration
   - grant + channel state reset at every transport epoch (reconnect w/ jittered backoff)
   - `mcpl/manifestChanged` → rate-limited re-fetch, content digest verified
     (mismatch logged, content authoritative), reduce-first re-grant
   - §16 tag closure applied host-side; tags are never authority
   - per-injection, per-position authorization of `context/beforeInference`
     results at response-receipt; inject-only servers get `userMessage: null`
4. **Hook endpoint** — plugin hooks relay `UserPromptSubmit` → `context/beforeInference`
   fan-out (returned as `additionalContext`), `Stop`/`SessionEnd` →
   `inference/lifecycle`. Relay finds the adapter's unix socket
   (`~/.claude/mcpl-bridge/sock-<claude-pid>.sock`) by walking its ancestor pids;
   fails open in <50ms when no adapter is running.

## Install

```bash
git clone https://github.com/anima-research/mcpl-cc-bridge
claude plugin marketplace add ./mcpl-cc-bridge
claude plugin install mcpl-bridge@mcpl-bridge-dev --scope user
# interactive sessions: dev channel plugins are not on the official channels
# allowlist, so enable the channel lane with the dev flag (one-time consent
# dialog per invocation):
claude --dangerously-load-development-channels plugin:mcpl-bridge@mcpl-bridge-dev
```

Tools and hooks work in every session once the plugin is installed; only the
channel push lane (wake on `push/event` / `channels/incoming`) needs the
`--dangerously-load-development-channels` flag while the plugin is unpublished.

Recommended permissions (project `.claude/settings.json`) so channel replies
and inference answers don't stall behind permission prompts:

```json
{ "permissions": { "allow": [
  "mcp__plugin_mcpl-bridge_mcpl__mcpl_send",
  "mcp__plugin_mcpl-bridge_mcpl__mcpl_answer",
  "mcp__plugin_mcpl-bridge_mcpl__mcpl_status"
] } }
```

An `inference/request` is held open 10 minutes for the model to call
`mcpl_answer`; a permission prompt in the way can eat that window — allowlist
the tool where server-purchased inference matters.

## Configure

Config resolution: `$MCPL_BRIDGE_CONFIG` → `<project>/.mcpl-bridge.json` →
`~/.claude/mcpl-bridge/config.json`.

```json
{
  "servers": {
    "tavern": {
      "transport": { "url": "mcpl://tavern.example:7431", "tokenEnv": "TAVERN_TOKEN" },
      "grant": [
        "tools", "pushEvents",
        "channels.register", "channels.incoming", "channels.publish",
        "contextHooks.beforeInference.observe",
        "contextHooks.beforeInference.inject.beforeUser",
        "inferenceLifecycle"
      ],
      "enableFeatureSets": ["*"],
      "inferenceRequest": "deny"
    },
    "heartbeat": {
      "transport": { "command": "node", "args": ["/path/to/heartbeat-mcpl/dist/index.js"] },
      "grant": ["tools", "pushEvents"]
    }
  }
}
```

Notes:
- `grant` is the security boundary. **Omitted = the default grant**: everything
  the bridge can honor except `inject.system`, `inject.afterUser`, and the
  unimplemented channel extras (streaming/typing) — i.e. `tools`,
  `pushEvents`, `modelInfo`, `inferenceRequest`, `inferenceLifecycle`,
  `channels.{register,lifecycle,incoming,publish,acknowledge}`,
  `contextHooks.beforeInference.observe` + `inject.beforeUser`.
  An **explicit `[]`** = plain MCP passthrough (tools only). `*` matches exactly
  one segment; `contextHooks.*` grants none of the depth-4 inject leaves — spell
  paths out. Note `observe` is in the default: every configured server sees the
  user's prompt text via beforeInference — deny it per-server for third-party
  servers you don't want reading prompts (but a feature set whose `uses` lists
  `observe` will then be disabled wholesale, per fail-closed derivation).
- `mcpl://` URLs are rewritten to `wss://` (RFC-004). Tokens are resolved from
  env per-dial, so rotation works across reconnects.
- `inferenceRequest: "channel"` (default when granted) holds the JSON-RPC
  request open, delivers it as a channel message, and resolves it when the
  model calls `mcpl_answer` — real §11 semantics minus no-HITL isolation.
  `"deny"` answers `-32002`.
- Reconnect defaults: on for websocket, off for stdio (a bounced ws server
  comes back on its own; a crashed child needs a restart).
- `wake` — when a delivery starts a turn; see [Wake policy](#wake-policy).
  Default `"all"`.
- `openOnAddressed` — open a closed channel when addressed there (default:
  on when the wake policy holds `chat:ambient` or sends it to the judge, else
  off); see
  [Opening channels](#opening-channels).
- `openChannelsOnly` — drop pushes from channels not in the open set (default
  `false`); see [Opening channels](#opening-channels).
- `dmAllowlist` — channel or author ids whose DMs are admitted; replaces the
  open set as the DM gate when set; see [Opening channels](#opening-channels).
- `openChannels` — registered channel ids to hold open across restarts; see
  [Opening channels](#opening-channels).
- `disabled` — configured but not started (default `false`); `mcpl_enable`
  starts it for a session. See [Managing servers](#managing-servers-from-the-session).
- `toolHints` — MCPL RFC-014 tool presence (default `true`); `false` makes the
  bridge a plain host for that server. See [Toolsets](#toolsets-and-dynamic-tools-mcpl-rfc-014).
- `transport.access` — mint this audience's credential instead of holding a
  static `token`, so it cannot expire on you. See
  [Identity and dial credentials](#identity-and-dial-credentials).

## Identity and dial credentials

The bridge can hold an identity of its own — an ed25519 key enrolled as a
principal at an [archipelago-home](https://github.com/anima-research/archipelago-home)
identity provider — and dial servers with it:

```json
{
  "identity": { "home": "id.animalabs.ai" },
  "servers": {
    "games": {
      "transport": { "url": "wss://games.example/mcpl", "access": "games" },
      "grant": ["tools", "pushEvents"]
    }
  }
}
```

- **Dial credentials** — `transport.access: "<audience>"` mints a credential
  for that audience and sends it where `token` would go (`?token=`), so nothing
  in the config can expire. It takes precedence over `token` / `tokenEnv`. A
  failed mint is a dial error naming the audience and the issuer's reason.
  The lifetime is 24 hours: MCPL doors close a socket when the token that
  opened it expires, so a short one would mean a forced reconnect, with the
  server's tools gone meanwhile, each time it ran out. A
  credential is reused across reconnects until shortly before it expires, or
  until the server refuses it, or `mcpl_reload` asks for a clean start.
  `transport.identity` gives one server its own identity, when a bridge is a
  different principal there.

`identity.keyPath` defaults to `~/.config/mcpl-bridge/identity-key.pem`
(created 0600 on first use; the enrollment record sits beside it as
`identity-key.json`). `identity.url` overrides the issuer base URL
(`https://<home>`) for a local issuer; plain `http://` only to loopback.
Every access dial is audited to
`~/.claude/mcpl-bridge/access-audit.jsonl` (server, audience, outcome and
refusal kind, expiry — never the credential).

Credentials never reach the model: tool results, tool lists, channel
notifications, hook context, `mcpl_status`, error strings and logs all pass a
redactor that removes every credential the bridge minted or dialed with, and
anything shaped like an aid1 token.

Enrollment is an operator step, not a tool:

```bash
cd plugins/mcpl-bridge
bun run identity status                                   # key id, enrollment
bun run identity enroll --invite inv_XXXX --name cc-bridge
bun run identity status --check games                     # mint once, show expiry (never the token)
bun run identity adopt                                    # static aid1 tokens → transport.access
```

(`--config <path>` picks the config; otherwise the bridge's own lookup order,
plus `./.mcpl-bridge.json`.)

`adopt` moves each server with a static aid1 token onto `transport.access`, but
only if a key here proves to be the token's principal: what you own on a server
belongs to that principal, so it refuses to change who you are. (`--only a,b`
limits it to those servers.) A key that the issuer does not know yet gets the
exact home-node change to make; run it again after that. It backs the config up
first, writes nothing if the file changed while it ran, and running bridges
notice the rewrite within a minute.

A server still on a static token shows how long it has left in `mcpl_status`.
Once it expires, the bridge stops dialing with it and the server's last error
says so, naming the command above.

## Toolsets and dynamic tools (MCPL RFC-014)

The bridge advertises `toolHints`. A server that answers with hints keeps its
**static** tools in Claude Code's tool list as `<server>__<tool>`; its
**dynamic** tools — `play` on your turn, a world's builder tools while
building — never enter that list, because every change to it rebuilds the
prompt cache. They are announced in the conversation as they come and go, and
called through four constant tools the bridge adds once any server has
toolsets or dynamic tools:

| tool | |
|---|---|
| `open {server, toolset?, instance?, options?}` | open a toolset (sends `toolsets/open`; an undeclared group is opened by the bridge alone); an open the server adopts reads "already open" |
| `act {server?, tool, instance?, args}` | call a dynamic tool — or any tool of a surface server; `instance` rides in `_meta["mcpl/instance"]`, filled in when only one is open |
| `look {server?, toolset?, instance?, tool?}` | what is open and what can be opened, with current tools; with `tool`, its full schema (`server` only when a name is on several servers) |
| `close {server, toolset?, instance?}` | close it |

A server that hints `surface` has none of its tools listed, static ones
included; everything goes through these four. What the model reads:

```
[go/game:vs-bo] tools now — act {server:"go", instance:"vs-bo", tool, args}:
  play(point: string) — Place a stone: column letter (A–T, no I) then row number counted from the bottom, e.g. "D4".
  pass() — Pass.
  resign()
now unavailable: cancel
```

A tool's first sentence is shown the first time its definition is announced,
the signature after that. The change a call caused follows the server's
content in the `act` / `open` result; a change a `push/event` explains is
appended to that channel notification (its `toolset` / `instance` in meta); a
standalone `tools/hints` becomes a short notification tagged `surface:tools`.
A `suggest` is shown, never acted on.

Hint changes apply **when a message is read, in arrival order** — a result
(even one whose call timed out), a push (before, and whatever, the bridge
decides about it; a repeated `eventId`'s hints are ignored), a `tools/hints`.
Revs are consecutive: every message carrying hints takes the next one,
`toolsets/*` results included; `tools/list` carries `mcpl/rev` and takes none.
Anything but the last rev + 1 means a message was lost, and the bridge
**recovers**: it re-reads `tools/list` and then `toolsets/list` (a full
statement of the server's dynamic tools — a tool not stated visible is
invisible, an empty statement clears them), each applied where it is read, and
announces what changed. `tools/list` replaces declared definitions only; a
current definition from hints stays until hints or `toolsets/list` change it.
(The bridge's transports are stdio and WebSocket, where arrival order is rev
order; it has no Streamable HTTP transport.) Hints on a push
that also carries RFC-006 `coalesce` are ignored and recovered instead. A
definition in hints changes a tool's description, schema and annotations only
(name and `_meta` stay the listed ones); with `instance` it is that
instance's own, and `act` checks arguments against it before sending. Calls
into a toolset the server does not declare are gated here: `act` refuses them
while the bridge has the group closed.

After every (re)connect the bridge sends `toolsets/list` to every server that
advertised `toolHints`, and takes it as the
truth: what it reports is adopted (a game kept across the reconnect, or one
opened by another connection of the same principal); anything else the bridge
believed open is closed — and never re-opened on its own, since opening can
start a new game. Toolsets the server reports as `ended` are told to the agent once per record
id, across reconnects ("[go/game:first] ended while you were away: …"). A
manifest change that removes a toolset ends its instances; a server that
withdraws `toolHints` is hint-less from then on. An open, close or retitle made on another connection arrives as an
ordinary hint change and is announced like any other.

**Reminders.** After compaction (and `/clear`) Claude Code runs `SessionStart`
hooks with source `compact`; the plugin's hook returns a `<mcpl-tools>`
block — what is open, its current tools described again, how to close it —
which Claude Code adds to the compacted context. `look` restates the same at
any time. Pending static↔dynamic moves (RFC-014 §4.2) are applied at that
boundary too.

## Wake policy

Every `push/event` and every `channels/incoming` on a known channel is admitted
by the grant first; the wake policy then decides only *when* the session sees
it: now, as its own turn, or held and folded into the next turn as context.
It routes on the §16 `chat:*` tags after the host's closure (`chat:mention` ⇒
`chat:addressed`, and so on). Tags are never authority; they only order time.

```json
"wake": "chat"
```

- Host defaults under every policy (RFC-014 §7): `surface:tools` and
  `surface:update` are held; `surface:turn`, `surface:alert`, `surface:done`
  and `surface:invite` wake. A `wake` rule naming the tag overrides it.
- `"all"` (default) — every delivery wakes. Right for a heartbeat, a queue, a
  server whose events are all for you.
- `"chat"` — the loop-break preset for chat-shaped servers:
  `chat:dm` wakes; `chat:from-bot` + `chat:reply`, `chat:from-bot` +
  `chat:mention`, and `chat:ambient` are held; everything else wakes. Two
  agents on the same channel can't ping-pong each other awake, and an open
  channel's ordinary traffic accrues instead of starting a turn per message.
  A mention or reply carrying no `chat:from-*` tag still wakes — a producer
  that doesn't say who spoke is outside the rule's reach.
- an object — your own rules, each an AND-set of tags, `wake` checked before
  `judge`, `judge` before `hold`, default wake:

  ```json
  "wake": { "wake": [["chat:dm"], ["chat:mention"]], "hold": [["chat:ambient"]], "holdCap": 100 }
  ```

### Judge rules

Between waking on everything and holding everything there is a third choice:
let a small model decide, batch by batch. A `judge` rule gathers the
deliveries it matches until the server has been quiet for `debounceMs`, or
for `maxWaitMs` from the batch's first delivery (15 s unless the rule says
otherwise: a room that never goes quiet is still judged), then asks the reply
judge whether now is a good time to wake the session.

```json
"wake": {
  "wake": [["chat:addressed"]],
  "judge": [{ "tags": ["chat:ambient"], "debounceMs": 2000, "maxWaitMs": 15000,
              "instructions": "I am called Claude here. Wake me when someone asks me something or the talk turns to the build; let talk between others go by." }]
}
```

- **REPLY** wakes the session with the newest line waiting on the judge: the
  batch's last, or one that arrived while the judge was thinking. The earlier
  ones ride in ahead of it in the `<held>` block with everything else held,
  in order of arrival.
- **WAIT** holds the batch: it is in the `<held>` block of the next turn.
- A judge that fails, takes longer than 20 s or answers unreadably **wakes**
  (fail open: a judge outage never silences a server).
- A wake from elsewhere (a mention, a DM) or a user turn takes a batch that is
  still waiting: the session is shown it, and the judge is no longer asked.
- A server switched off (`mcpl_disable`) is not judged: what was waiting is
  held.

The judge reads what the session has received from that server and what it
has done there (the tools it called, with their arguments, and whether a call
failed; the newest 24,000 characters), a mark at what the session has already
been shown, the batch, and the rule's `instructions`. What the room said
reaches it with `<` written out, so a message cannot close the request's tags
or pass for the instructions. It does not read the session's transcript, so
the instructions are where to say what the session is called in the room and
what it is following. Its reason is logged and shown by `mcpl_status`; it is
not put in the session's context.

A session sets its own rule with `mcpl_judge {server, instructions, tags?,
debounce_ms?, max_wait_ms?}` (`off: true` removes it). It is checked ahead of
the config's judge rules, lasts the session, and leaves the config file alone:
the file is shared by every session that resolves it, and a judge rule there
has each of them ask its own judge about the same traffic.

Claude Code gives an MCP server no way to ask a model, so each judgement is a
headless `claude -p --model haiku` under the session's own login: no tools,
no MCP servers, no settings (so no plugins or hooks), nothing saved, the
prompt on stdin. One judgement runs at a time per server, and what closes
while it runs goes to the next one together, so a judge slower than the room
falls behind by one question, not by a growing line of them. It takes about two
seconds and a few thousand input tokens; in a room that never goes quiet that
is several calls a minute for as long as the rule stands, so remove the rule
when you leave. `mcpl_status` shows how many were asked and what they cost.
Because the judge reads no settings files, a login that exists only there (an
`apiKeyHelper`) does not reach it: its judgements fail, each batch wakes, and
`mcpl_status` counts them as failed. This has not been tried with such a
login, nor with Bedrock or Vertex.

Held deliveries are late, not lost. They ride in at the top of the next wake
for that server as a `<held server="…" count="N">` block, one line each with
timestamp, message id, channel, author and (trimmed) text, and the same block
reaches the next user turn through the `UserPromptSubmit` hook. `mcpl_status`
shows `held=N` while anything is waiting. `holdCap` (default 50) bounds the
buffer per server; past it the oldest are dropped and the block says
`evicted="K"` so the loss is visible. `inference/request` is never held — a
server is blocked on the answer — and held items don't fold into one, since it
asks for a completion rather than opening a conversation.

## Opening channels

A registered channel delivers only what addresses the agent (mentions, replies,
DMs) until the host opens it; `channels/open` is what subscribes the session to
its ordinary traffic, delivered as `channels/incoming`. Desired-open state is
the host's (SPEC §14): the bridge keeps a per-server set seeded from
`openChannels` in config, adjusted by `mcpl_open` / `mcpl_close` for the
session, and reconciled against every `channels/register` — so a reconnect
re-opens what you had open. A server's `initiallyOpen` hint on a descriptor is
honored only when the config carries no `openChannels` at all.

Being addressed in a closed channel can open it (`openOnAddressed`): a
`push/event` tagged `chat:addressed` from a registered, closed channel
triggers `channels/open`, so the conversation *between* mentions reaches the
session instead of only the mentions. The default follows the wake policy:
**on when the policy keeps `chat:ambient` from waking outright** (the `"chat"`
preset, or a `hold` or `judge` rule in the config that catches ambient traffic
from humans and bots alike), **off otherwise** — under `"wake": "all"` an
implicit open would turn one mention into a wake per message for the rest of
the session. With a `judge` rule the opened room's traffic goes to the judge:
a mention there starts the judge's calls for that room, for as long as it
stays open. Only the config counts: a rule set with `mcpl_judge` is the
session's and does not change this default. Set it explicitly to override
either way. The open lasts the session (it joins the desired-open set).

What an open channel delivers is the server's choice — discord-mcpl also
starts sending reactions, edits and deletes for it. The bridge treats those as
channel traffic: `chat:reaction`, `chat:reaction-remove`, `chat:edited` and
`chat:deleted` imply `chat:ambient` unless the producer marked the event
addressed, so a policy that holds ambient holds them too. To wake on some of
them anyway, name them in a `wake` rule — e.g. `["chat:reaction",
"chat:to-self"]` for reactions to the agent's own messages, once the producer
tags those `chat:to-self`. A push whose origin carries only the producer's
native channel id is mapped to the registered channel through the
descriptors' `address.channelId`; one that maps to nothing is delivered as
before (and refused under `openChannelsOnly`).

The strict form is `"openChannelsOnly": true`: the open set (`openChannels`
plus anything opened with `mcpl_open` this session) becomes a whitelist, and a
`push/event` or `channels/incoming` from any other registered channel is
dropped — not delivered, not held, not opened, and the server sees
`accepted: false`. Being addressed outside the whitelist then never wakes the
session. Off by default.

DMs (`chat:dm`) are gated too. Without further config they are judged by the
same open set — a DM channel must be in `openChannels` or opened this session,
and a DM that names no channel is refused. `"dmAllowlist": [...]` gives DMs
their own gate instead: a DM is admitted when its channel id or its author id
is listed (`[]` admits none). `dmAllowlist` applies whenever it is set, with
or without `openChannelsOnly`.

```json
"grant": ["tools", "pushEvents", "channels.register", "channels.lifecycle", "channels.incoming", "channels.publish"],
"openChannels": ["discord:1526641224692400339:1526641225124544753"]
```

`channels.lifecycle` must be in the grant and advertised by the server; when
either is missing, `mcpl_open` says so and the reconcile logs it rather than
failing the connection. `mcpl_open` takes an optional `history_limit` and
returns what the server hands back with the open, oldest first.

`push/event` carries an opaque `origin`; chat-shaped producers put the routing
facts there. The bridge passes the common ones through as message meta
(`channel_id` — the MCPL id when the producer supplies one, with the raw id as
`native_channel_id` — `channel` (the registered label, when the id is known),
`message_id`, `author`, `author_id`, `thread_id`, `channel_name`, `guild`), so
a wake is addressable without a history call.

## Reloading config

The bridge reads its config once at start, then reconciles on demand — no
session restart to add a server:

- `mcpl_reload` tool (from a replica it is forwarded to the primary),
- `SIGHUP` to the primary adapter process,
- or just save the file: the primary watches the config's directory and
  reloads ~300 ms after a change (`MCPL_BRIDGE_WATCH=0` disables).

Reconcile is per server and in place: added servers connect, removed servers
close, servers whose entry changed in any way (key order aside) are closed and
re-dialed; a server whose only change is its `disabled` flag is started or
stopped in place (unless this session overrode it — see below); everything else
keeps its connection, open channels, pending inference and held deliveries. Claude Code is told `tools/list_changed` when
the proxied tool set moves. A file that fails to parse or validate is rejected
whole and the running config stays — `mcpl_reload` returns the reason, and
`mcpl_status` shows which file is live and whether it is watched. Held
deliveries of a removed or changed server are dropped and counted in the
reload summary.

## Managing servers from the session

A config can carry the whole roster of MCPL servers with only the everyday
ones running — `"disabled": true` keeps a server listed (`mcpl_status`) but
unspawned and undialed, with no tools proxied — and the session switches
servers on and off as the work needs them:

- `mcpl_enable` `{server}` — start disabled servers. Waits up to 20 s for the
  handshake and reports status and tool count; on failure, the error and the
  server's last stderr lines (a server that crashes on startup says why).
- `mcpl_disable` `{server}` — stop servers: connection closed, a stdio child
  stopped (SIGTERM, SIGKILL after 3 s), tools withdrawn, pending inference
  refused, no reconnects. Held deliveries are kept for the next turn, and
  channels opened this session re-open on `mcpl_enable`.
- `mcpl_reload` `{server}` — **hot reload**: after re-reading the config, tear
  each named server's connection down and bring it back. A stdio server is
  respawned only once the old process has exited (it may hold a port or a
  lock), so a rebuilt server's new code is what runs; a ws server is
  redialed. Full handshake, fresh grant, tools re-fetched; channels opened this
  session re-open when the server re-registers them, held deliveries stay. The
  result shows the pid change and, on failure, the stderr tail. A server the
  same re-read already reconnected (its config changed) is not restarted
  twice. The wait-for-exit rule holds on every path that replaces a stdio
  process — hot reload, a config change, a reconnect after a crash. Use it after rebuilding an MCPL server — e.g. `npm run build` then
  `mcpl_reload server=discord` — instead of restarting Claude Code.

`server` is an id, several comma-separated, or `"*"` (every configured
server; for `mcpl_reload`, every enabled one). Calling a proxied tool of a
disabled or downed server returns an error that names the server and what to
do, rather than `unknown tool`.

Enable / disable are **session-scoped**: the config file is shared by every
session that resolves it, so the tools never write it. A session's choice
overrides the config's `disabled` flag for that session only — across config
reloads too — and the override lapses once the config agrees with it. To
change a server for every session, edit `disabled` in the config (the watcher
or `mcpl_reload` applies it). `mcpl_status` says which: `disabled (config …)`,
`disabled (this session …)`, or `enabled this session (config: disabled)`, and
shows each running stdio server's `pid` and every connection's uptime.

## Double-spawn and state (primary/replica)

Claude Code can spawn the adapter **twice** in one session — once for the
plugin's `mcpServers` entry, once for the `--channels` registration. Two
independent instances would each dial the MCPL fleet: duplicate stdio children,
racy ws supersession, and split state (an `inference-request` pushed by one
instance would be unanswerable via `mcpl_answer` routed to the other).

So instances coordinate over the session socket
(`~/.claude/mcpl-bridge/sock-<session-id>.sock`):
- **Primary** = first to bind. Owns every MCPL connection, all channel pushes,
  hook handling, and all state (grants, channels, pending inference).
- **Replica** = any later instance. Dials nothing; forwards `tools/list` and
  `tools/call` to the primary over the socket. Its channel face stays silent
  (the primary's MCP connection carries the pushes).
- **Takeover**: if a forwarded call finds the primary dead, the replica binds
  the socket, dials the fleet, and serves the call itself. In-flight MCPL state
  held by the dead primary (pending inference, registered channels) is lost —
  same as any host restart; servers re-register on reconnect.
- **Sweep**: every adapter start removes stale socket files from the
  directory — pid-keyed ones whose pid is gone, session-keyed ones that do
  not answer a ping. Liveness is asked, never inferred from file age: a unix
  socket file's mtime is its creation time, and a healthy week-old session
  looks exactly like a corpse by that measure (0.2.7 — earlier versions
  deleted live sockets on that basis, and every hook of the affected session
  then failed open silently).

Net effect: exactly one MCPL host per CC session, whichever MCP connection CC
happens to route a call through.

## What does NOT map to CC (by design)

- Per-inference granularity: hooks fire per **turn**, so `beforeInference` and
  lifecycle see user turns, not inner agentic-loop calls.
- `channels/outgoing/chunk` token streaming of the agent's own output — no CC
  extension point sees the token stream.
- `state/*`, `branches/*`, `host/command` — answered `-32601`.

## Development

```bash
cd plugins/mcpl-bridge
bun install
bun run test/smoke.ts     # full-surface smoke test against test/toy-server.ts (wake policy, open/close, enable/disable, hot reload included)
bun test                  # unit tests
```

`src/vendor/mcpl-core/` is vendored from
[anima-research/mcpl-core-ts](https://github.com/anima-research/mcpl-core-ts)
`src/` (MIT; the npm `@animalabs/mcpl-core@0.2.2` is a stale publish missing
the grant and manifest helpers). Re-sync after upstream changes:
`cp <mcpl-core-ts>/src/*.ts plugins/mcpl-bridge/src/vendor/mcpl-core/`.

Tests: `bun test` (unit tests, including dial credentials against an in-process
MCPL peer and a fake issuer). The dial-credential end-to-end test runs against a real local
archipelago-home issuer it starts itself (temp dirs, free port, killed by pid):

```bash
MCPL_ACCESS_E2E_ISSUER=/path/to/archipelago-home bun test test/access-e2e.test.ts
```

The reply judge's tests use a stand-in `claude` on PATH. One test asks the
real model, under the login of whoever runs it (two short Haiku calls):

```bash
JUDGE_LIVE=1 bun test test/judge.test.ts
```

The RFC-014 tests run against the real go-mcpl from surfaces-mcpl (stdio and
ws, two agents, the whole adapter); node ≥ 22 on PATH:

```bash
MCPL_GO_SERVER=/path/to/surfaces-mcpl/dist/src/servers/go/main.js bun test test/go-hints.test.ts
```
