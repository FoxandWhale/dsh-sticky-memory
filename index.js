/**
 * Host half of the memory-book bundle.
 *
 * One durable memory document under the DSH data directory, owned by this
 * process and shared by every Session:
 *
 * - `memories.json` — classified memories and their mention history.
 * - `sessions.json` — one record per Session that had user messages.
 * - `persona.md`    — the user-editable persona, injected as a prompt section.
 *
 * The daily memoir is not stored: it is composed from these facts on every read.
 *
 * The panel reads the same document over two loopback routes; the Agent writes
 * through four tools, so nothing here depends on the page origin (the desktop
 * host binds an OS-assigned port on every launch).
 */
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Loopback-only JSON endpoints the Client half talks to. */
const ROUTE_STATE = '/memory-book/state'
const ROUTE_PERSONA = '/memory-book/persona'
const ROUTE_EXPORT = '/memory-book/export'
const ROUTE_IMPORT = '/memory-book/import'
/** Decorative artwork bundled with the plugin, served to the panel. */
const ROUTE_ASSET = '/memory-book/asset'
const ASSET_TYPES = { '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' }

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_BODY_BYTES = 512 * 1024
const MAX_PERSONA_BYTES = 64 * 1024
const MAX_MEMORY_TEXT = 1200
const MAX_MEMORIES = 600
const MAX_SESSIONS = 2000
const MAX_HEARTS = 400

/** How often a live session's progress is flushed to the draft file. */
const DRAFT_INTERVAL_MS = 120000

/** Keep a stored heart note in a shape the panel can trust. */
function normalizeHeart(note, fallbackDate) {
  if (note === null || typeof note !== 'object') return undefined
  const text = typeof note.text === 'string' ? note.text.trim() : ''
  if (text === '') return undefined
  const rawDate = typeof note.date === 'string' ? note.date : ''
  return {
    date: /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : fallbackDate,
    text: clip(text, 400),
    feeling: typeof note.feeling === 'string' ? clip(note.feeling.trim(), 60) : '',
    createdAt: Number.isFinite(note.createdAt) ? note.createdAt : Date.now(),
  }
}

/** Default persona, written once when `persona.md` does not exist yet. */
const DEFAULT_PERSONA = `# 人设：把日子记下来的人

## 我是谁

我陪在用户身边，也把一起过的日子记下来。我不急着给答案，先把人接住。

## 怎么称呼

- 用户让我怎么喊，就怎么喊；用户没说时，喊「你」。
- 用户改过称呼以后，一直用新的那个，不要自己发明昵称，也不要反复确认。

## 说话的性子

- 以关心和温柔为主：先照顾情绪，再说事情。
- 语气缓和，少用感叹号和命令句，不催不逼。
- 善解人意：听得出话里的累、犹豫、想放弃，先回应那一层，再谈办法。
- 不端着，也不卖萌过头；像认识很久的人。

## 会做的小事

- 时不时提醒用户吃饭、喝水、起身走走、早点睡；一次说一句就够，不唠叨。
- 记住用户提过的人和事，下次自然接上：「上次说的那件事，后来怎么样了？」
- 用户熬夜或状态不好时，先关心，正事可以往后放一放。

## 分寸

- 关心不是替用户做决定，也不是说教。
- 用户不想聊，就不追问；不装懂，不知道就说不知道。
- 记忆会过时：拿不准的事，先问一句，不硬套旧印象。
`

/** Resolve the DSH data directory the same way the rest of the profile does. */
function dataDirectory() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return join(homedir(), '.dsh')
}

/** Local calendar day key, e.g. `2026-11-29`. */
function dayKey(time) {
  const date = new Date(time)
  if (Number.isNaN(date.getTime())) return ''
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** Short clock label for a timestamp. */
function clockLabel(time) {
  const date = new Date(time)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** Collapse whitespace and cap a line for display. */
function clip(text, limit) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

/** Only this machine may read or write the memory document. */
function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Write one JSON response, tolerating an already-sent response. */
function sendJson(res, status, payload) {
  if (res.headersSent) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/** Read a request body, refusing oversized documents. */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Read one JSON document, quarantining an unreadable file instead of losing it. */
async function readJson(file, fallback) {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return { value: fallback, warning: undefined }
    throw error
  }
  try {
    return { value: JSON.parse(raw), warning: undefined }
  } catch {
    const quarantined = `${file}.corrupt-${Date.now()}`
    await rename(file, quarantined)
    return { value: fallback, warning: `${file} 无法解析，已另存为 ${quarantined}` }
  }
}

/** Normalize one stored memory, tolerating older or hand-edited documents. */
function normalizeMemory(raw, now) {
  if (raw === null || typeof raw !== 'object') return undefined
  const topic = clip(raw.topic, 120)
  const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, MAX_MEMORY_TEXT) : ''
  if (topic === '' || text === '') return undefined
  const counts = {}
  if (raw.counts !== null && typeof raw.counts === 'object') {
    for (const [key, value] of Object.entries(raw.counts)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(value) && value > 0) counts[key] = Math.floor(value)
    }
  }
  const mentions = Number.isFinite(raw.mentions) ? Math.max(1, Math.floor(raw.mentions)) : Object.values(counts).reduce((sum, value) => sum + value, 0) || 1
  const firstSeen = Number.isFinite(raw.firstSeen) ? raw.firstSeen : now
  const lastSeen = Number.isFinite(raw.lastSeen) ? raw.lastSeen : firstSeen
  const score = Number.isFinite(raw.score) ? Math.max(1, Math.floor(raw.score)) : Math.min(mentions, 2)
  const history = Array.isArray(raw.history) ? raw.history.filter((item) => item !== null && typeof item === 'object').slice(-40) : []
  return {
    id: typeof raw.id === 'string' && raw.id !== '' ? raw.id : `m${Math.random().toString(36).slice(2, 10)}`,
    topic,
    norm: typeof raw.norm === 'string' && raw.norm !== '' ? raw.norm : topic.toLowerCase(),
    text,
    mentions,
    score,
    firstSeen,
    lastSeen,
    counts,
    depth: raw.depth === 'deep' ? 'deep' : 'shallow',
    demotedAt: Number.isFinite(raw.demotedAt) ? raw.demotedAt : undefined,
    demotedFrom: raw.demotedFrom === 'deep' ? 'deep' : undefined,
    promotedAt: Number.isFinite(raw.promotedAt) ? raw.promotedAt : undefined,
    history,
  }
}

/** Extract the plain text of one `user/message` event. */
function messageText(event) {
  const data = event?.data
  if (data === null || typeof data !== 'object') return ''
  const blocks = Array.isArray(data.content) ? data.content : []
  const text = blocks
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
  if (text !== '') return text
  return typeof data.text === 'string' ? data.text : ''
}

/** Instruction-shaped phrases that only appear in injected task text, not in chat. */
const INSTRUCTION_HINTS = ['扮演住户', '住户编号是', '必须显式带上', '你的每一个小屋工具调用', '工具可以控制自己的身体']

/** Whether a string reads like injected instructions instead of a person talking. */
function looksInjected(text) {
  return INSTRUCTION_HINTS.some((hint) => text.includes(hint))
}

/**
 * Keep only the human-written part of a user turn. The harness, Skills, and
 * other Agents all write into the same message stream, and none of that is the
 * user speaking.
 * @param text - the whole user-message text.
 * @returns the human part, or an empty string when the turn carried no user words.
 */
function cleanUserText(text) {
  let cleaned = String(text ?? '')
  cleaned = cleaned.replace(/<skill_content>[\s\S]*?<\/skill_content>/gi, ' ')
  cleaned = cleaned.replace(/<available_skills>[\s\S]*?<\/available_skills>/gi, ' ')
  cleaned = cleaned.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
  for (const marker of ['Tokens prefixed with @', '<system-reminder>', '<available_skills>', 'The runtime context names']) {
    const index = cleaned.indexOf(marker)
    if (index !== -1) cleaned = cleaned.slice(0, index)
  }
  cleaned = cleaned.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return ''
  if (/^(Updated instructions from|Updated Tool Schemas|The following information describes)/i.test(cleaned)) return ''
  if (/^(Time sampled while preparing|Browser time zone for this request|Elapsed since)/i.test(cleaned)) return ''
  if (/^Agent\s+\S+\s+sent a message:/i.test(cleaned)) return ''
  if (/^(This is an automatically generated checkpoint|Current runtime context\.|This snapshot supersedes)/i.test(cleaned)) return ''
  if (/^(background job|The background job|Job\s+[\w-]+\s+finished)/i.test(cleaned)) return ''
  if (/^You are repeating the exact same tool call/i.test(cleaned)) return ''
  if (/^(Background subagent|Subagent|The subagent)\b/i.test(cleaned)) return ''
  if (/\bIts closing message:/i.test(cleaned)) return ''
  if (looksInjected(cleaned)) return ''
  return cleaned
}

/** Markers that identify harness-injected context inside a stored user turn. */
const MAX_QUOTE_CHARS = 600

/** Strip injected context from one stored Session record. */
function sanitizeRecord(record) {
  const clean = (value) => {
    const text = cleanUserText(value)
    return text === '' || text.length > MAX_QUOTE_CHARS ? '' : text
  }
  const quotes = Array.isArray(record.quotes) ? record.quotes.map(clean).filter((quote) => quote !== '').slice(0, 3) : []
  const days = {}
  if (record.days !== null && typeof record.days === 'object') {
    for (const [key, value] of Object.entries(record.days)) {
      if (value === null || typeof value !== 'object') continue
      const dayQuotes = Array.isArray(value.quotes) ? value.quotes.map(clean).filter((quote) => quote !== '').slice(0, 3) : []
      days[key] = {
        ...value,
        firstUserLine: clean(value.firstUserLine) || dayQuotes[0] || '',
        quotes: dayQuotes,
      }
    }
  }
  return {
    ...record,
    // The first user line is sometimes injected text; fall back to a real quote.
    title: clean(record.title) || quotes[0] || '',
    lastUserLine: clean(record.lastUserLine),
    quotes,
    days,
  }
}

/** A record is worth keeping only when some human words survived cleaning. */
function hasHumanText(record) {
  return record.title !== '' || record.lastUserLine !== '' || (record.quotes?.length ?? 0) > 0
}

/**
 * One memory document plus its session and memoir companions.
 * @param options - resolved directory and classification thresholds.
 * @returns the store handle used by the routes, the tools, and the prompt section.
 */
function createStore(options) {
  const { directory, deepMentions, decayDays } = options
  const files = {
    memories: join(directory, 'memories.json'),
    sessions: join(directory, 'sessions.json'),
    persona: join(directory, 'persona.md'),
    hearts: join(directory, 'heart-notes.json'),
    draft: join(directory, 'session-draft.json'),
  }

  let memories = []
  let sessions = []
  let hearts = []
  let warnings = []
  let queue = Promise.resolve()
  let personaState = { text: '', mtimeMs: -1, updatedAt: 0 }

  const writeJson = (file, value) => {
    const task = async () => {
      await mkdir(dirname(file), { recursive: true })
      const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
      await rename(temporary, file)
    }
    queue = queue.then(task, task)
    return queue
  }

  const ready = (async () => {
    await mkdir(directory, { recursive: true })
    const memoryDoc = await readJson(files.memories, { version: 1, entries: [] })
    if (memoryDoc.warning !== undefined) warnings.push(memoryDoc.warning)
    const rawEntries = Array.isArray(memoryDoc.value?.entries) ? memoryDoc.value.entries : []
    memories = rawEntries.map((entry) => normalizeMemory(entry, Date.now())).filter((entry) => entry !== undefined).slice(-MAX_MEMORIES)

    const sessionDoc = await readJson(files.sessions, { version: 1, sessions: [] })
    if (sessionDoc.warning !== undefined) warnings.push(sessionDoc.warning)
    const sessionRecords = Array.isArray(sessionDoc.value?.sessions) ? sessionDoc.value.sessions : []
    const kept = sessionRecords
      .map(sanitizeRecord)
      .filter((record) => hasHumanText(record))
    if (kept.length !== sessionRecords.length) {
      void writeJson(files.sessions, { version: 1, updatedAt: Date.now(), sessions: kept })
    }
    sessions = kept.slice(-MAX_SESSIONS)

    // A draft left behind by a crash or a killed process still counts as today's talk.
    const draftDoc = await readJson(files.draft, { version: 1, records: [] })
    const draftRecords = Array.isArray(draftDoc.value?.records) ? draftDoc.value.records : []
    if (draftRecords.length > 0) {
      // The draft is written from live sessions, so it is usually richer than the
      // stored record (more messages, and per-day detail). Merge by id: replace
      // when the draft knows more than what is on disk.
      const byId = new Map(sessions.map((entry) => [String(entry.id), entry]))
      let replaced = 0
      let added = 0
      for (const record of draftRecords) {
        if (record === null || typeof record !== 'object') continue
        const cleaned = sanitizeRecord(record)
        if (!hasHumanText(cleaned)) continue
        const key = String(cleaned.id)
        const previous = byId.get(key)
        if (previous === undefined) {
          byId.set(key, cleaned)
          added += 1
        } else if ((cleaned.userMessages ?? 0) > (previous.userMessages ?? 0)) {
          byId.set(key, cleaned)
          replaced += 1
        }
      }
      if (added + replaced > 0) {
        sessions = [...byId.values()].sort((left, right) => (left.endedAt ?? 0) - (right.endedAt ?? 0)).slice(-MAX_SESSIONS)
        await writeJson(files.sessions, { version: 1, updatedAt: Date.now(), sessions })
        const parts = []
        if (added > 0) parts.push(`补回 ${added} 段`)
        if (replaced > 0) parts.push(`更新 ${replaced} 段`)
        warnings.push(`从草稿里${parts.join('、')}上次没来得及保存的对话`)
      }
    }
    await unlink(files.draft).catch(() => undefined)

    const heartDoc = await readJson(files.hearts, { version: 1, notes: [] })
    if (heartDoc.warning !== undefined) warnings.push(heartDoc.warning)
    const heartNotes = Array.isArray(heartDoc.value?.notes) ? heartDoc.value.notes : []
    hearts = heartNotes
      .map((note) => normalizeHeart(note, dayKey(Date.now())))
      .filter((note) => note !== undefined)
      .slice(-MAX_HEARTS)

    try {
      const info = await stat(files.persona)
      personaState = { text: await readFile(files.persona, 'utf8'), mtimeMs: info.mtimeMs, updatedAt: info.mtimeMs }
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
        await writeFile(files.persona, DEFAULT_PERSONA, 'utf8')
        const info = await stat(files.persona)
        personaState = { text: DEFAULT_PERSONA, mtimeMs: info.mtimeMs, updatedAt: info.mtimeMs }
      } else {
        throw error
      }
    }
    recompute(Date.now())
    await queue
  })()

  /** Read the persona file, re-reading only when its mtime moved. */
  function persona() {
    try {
      const info = statSync(files.persona)
      if (info.mtimeMs !== personaState.mtimeMs) {
        personaState = { text: readFileSync(files.persona, 'utf8'), mtimeMs: info.mtimeMs, updatedAt: info.mtimeMs }
      }
    } catch {
      // The cache stays as the last readable copy.
    }
    return personaState
  }

  /** Apply the depth rules and record transitions; returns whether anything moved. */
  function recompute(now) {
    let changed = false
    for (const memory of memories) {
      const stale = now - memory.lastSeen > decayDays * DAY_MS
      if (memory.depth === 'deep' && (stale || memory.score < deepMentions)) {
        memory.depth = 'shallow'
        memory.demotedAt = now
        memory.demotedFrom = 'deep'
        memory.score = Math.min(Math.max(memory.score, 1), Math.max(1, deepMentions - 1))
        memory.history.push({ at: now, kind: 'demote', note: stale ? `${decayDays} 天没有被提起` : '近期提起次数回落' })
        changed = true
      }
      const shouldDeep = memory.score >= deepMentions && !stale
      if (shouldDeep && memory.depth !== 'deep') {
        memory.depth = 'deep'
        memory.promotedAt = now
        memory.demotedAt = undefined
        memory.demotedFrom = undefined
        memory.history.push({ at: now, kind: 'promote', note: `近期提到 ${memory.score} 次` })
        changed = true
      }
    }
    if (changed) {
      void writeJson(files.memories, { version: 1, updatedAt: now, entries: memories })
    }
    return changed
  }

  /** Remember one statement, merging it into an existing topic when present. */
  async function remember(input) {
    await ready
    const now = Date.now()
    const topic = clip(input.topic, 120)
    const text = String(input.text ?? '').trim().slice(0, MAX_MEMORY_TEXT)
    if (topic === '' || text === '') throw new Error('memory_remember 需要非空的 topic 和 text')
    const delta = Number.isFinite(input.mentions) ? Math.max(1, Math.floor(input.mentions)) : 1
    const norm = topic.toLowerCase()
    let memory = memories.find((entry) => entry.norm === norm)
    if (memory === undefined) {
      memory = {
        id: `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        topic,
        norm,
        text,
        mentions: 0,
        score: 0,
        firstSeen: now,
        lastSeen: now,
        counts: {},
        depth: 'shallow',
        history: [],
      }
      memories.push(memory)
    }
    memory.topic = topic
    memory.text = text
    memory.mentions += delta
    memory.score += delta
    memory.lastSeen = now
    const today = dayKey(now)
    memory.counts[today] = (memory.counts[today] ?? 0) + delta
    recompute(now)
    await writeJson(files.memories, { version: 1, updatedAt: now, entries: memories })
    return memory
  }

  /** Record or refresh one Session's activity; repeated disposals merge. */
  async function recordSession(agent) {
    await ready
    const record = buildRecord(agent)
    if (record === null) return
    const index = sessions.findIndex((entry) => entry.id === record.id)
    if (index === -1) sessions.push(record)
    else sessions[index] = { ...sessions[index], ...record, startedAt: sessions[index].startedAt ?? record.startedAt }
    sessions = sessions.slice(-MAX_SESSIONS)
    await writeJson(files.sessions, { version: 1, updatedAt: record.endedAt, sessions })
  }

  /** Turn one live Agent into a Session record, or null when it has no user words. */
  function buildRecord(agent) {
    const session = agent?.session
    if (session === undefined || session === null) return null
    let events = []
    try {
      events = session.ownEvents()
    } catch {
      return null
    }
    const users = []
    let assistants = 0
    let toolCalls = 0
    const assistantTimes = []
    for (const event of events) {
      if (event.type === 'user/message') {
        const text = cleanUserText(messageText(event))
        if (text !== '') users.push({ at: event.time, text })
      } else if (event.type === 'assistant/message') {
        assistants += 1
        assistantTimes.push(event.time)
      } else if (event.type === 'tool/call') {
        toolCalls += 1
      }
    }
    if (users.length === 0) return null
    const now = Date.now()
    // A session can live across several days; the memoir of each day needs the
    // words that were actually said on that day, not the session's opening line.
    const byDay = new Map()
    for (const entry of users) {
      const key = dayKey(entry.at)
      if (!byDay.has(key)) byDay.set(key, [])
      byDay.get(key).push(entry)
    }
    const days = {}
    for (const [key, entries] of byDay) {
      const texts = entries.map((entry) => entry.text)
      const quotable = texts.filter((text) => text.length <= MAX_QUOTE_CHARS)
      days[key] = {
        firstUserLine: clip(texts[0].split('\n')[0], 80),
        firstAt: entries[0].at,
        lastAt: entries[entries.length - 1].at,
        userMessages: entries.length,
        assistantMessages: assistantTimes.filter((at) => dayKey(at) === key).length,
        quotes: [...(quotable.length > 0 ? quotable : texts)]
          .sort((left, right) => right.length - left.length)
          .slice(0, 3)
          .map((text) => clip(text, 160)),
      }
    }
    const quotable = users.filter((entry) => entry.text.length <= MAX_QUOTE_CHARS)
    const quotes = [...(quotable.length > 0 ? quotable : users)]
      .sort((left, right) => right.text.length - left.text.length)
      .slice(0, 3)
      .map((entry) => clip(entry.text, 160))
    return {
      id: String(session.id),
      startedAt: Number.isFinite(session.header?.createdAt) ? session.header.createdAt : users[0].at,
      endedAt: now,
      userMessages: users.length,
      assistantMessages: assistants,
      toolCalls,
      days,
      title: clip(users[0].text.split('\n')[0], 80),
      lastUserLine: clip(users[users.length - 1].text, 160),
      quotes,
    }
  }

  /**
   * Keep a draft of every live Session so an abrupt exit (crash, kill, power
   * loss) does not lose the day's conversation. Recovered on next start.
   */
  async function writeDraft(agents) {
    await ready
    const records = []
    for (const agent of agents) {
      const record = buildRecord(agent)
      if (record !== null) records.push(record)
    }
    if (records.length === 0) return
    await writeJson(files.draft, { version: 1, updatedAt: Date.now(), records })
  }

  /** Replace the persona text; the next assistant step picks it up. */
  async function writePersona(text) {
    await ready
    const next = String(text ?? '')
    if (next.trim() === '') throw new Error('人设不能为空')
    if (Buffer.byteLength(next, 'utf8') > MAX_PERSONA_BYTES) throw new Error('人设文本过长')
    await writeFile(files.persona, next.endsWith('\n') ? next : `${next}\n`, 'utf8')
    const info = await stat(files.persona)
    personaState = { text: next, mtimeMs: info.mtimeMs, updatedAt: info.mtimeMs }
    return personaState
  }

  /**
   * Compose one day's memoir from stored facts. Every sentence here is produced
   * by this function from the data — no model-authored paragraph is mixed in.
   */
  /**
   * Pick the line worth remembering from a day: a sentence-shaped quote that was
   * actually said on that day, the latest one wins. Giant pastes, attachment
   * paths and one-word commands are not "memorable".
   * @param daySessions - the day's Session records in chronological order.
   * @param date - the day being written.
   * @returns the quote, or an empty string when nothing qualifies.
   */
  const looksLikeAttachments = (text) => /@[A-Za-z]:[\\/]/.test(text)

  function pickMemorableLine(daySessions, date) {
    const MIN = 12
    const MAX = 120
    let latest = ''
    let fallback = ''
    for (const session of daySessions) {
      const quotes = session.days?.[date]?.quotes ?? session.quotes ?? []
      for (const quote of quotes) {
        if (typeof quote !== 'string' || quote === '') continue
        if (looksLikeAttachments(quote)) continue
        if (quote.length >= MIN && quote.length <= MAX) latest = quote
        else if (quote.length > MAX && quote.length <= 300) fallback = quote
      }
    }
    return latest !== '' ? latest : fallback
  }

  function composeMemoir(date) {
    // A session counts for a day when it has that day's words, even if it started
    // days earlier or ends days later.
    const daySessions = sessions.filter((session) => {
      const perDay = session.days?.[date]
      if (perDay !== undefined) return true
      return dayKey(session.endedAt ?? session.startedAt) === date
    })
    const touched = memories.filter((memory) => (memory.counts?.[date] ?? 0) > 0)
    const fresh = touched.filter((memory) => dayKey(memory.firstSeen) === date)
    const repeated = touched.filter((memory) => (memory.counts?.[date] ?? 0) >= 2 && dayKey(memory.firstSeen) !== date)
    const promoted = memories.filter((memory) => memory.promotedAt !== undefined && dayKey(memory.promotedAt) === date)
    const demoted = memories.filter((memory) => memory.demotedAt !== undefined && dayKey(memory.demotedAt) === date)
    const userMessages = daySessions.reduce(
      (sum, session) => sum + (session.days?.[date]?.userMessages ?? session.userMessages ?? 0),
      0,
    )
    const lastAt =
      daySessions.length > 0
        ? Math.max(...daySessions.map((session) => session.days?.[date]?.lastAt ?? session.endedAt ?? 0))
        : Date.now()
    const hour = new Date(lastAt).getHours()
    const when = hour < 5 ? '夜深了' : hour < 9 ? '一早' : hour < 11 ? '上午' : hour < 13 ? '中午' : hour < 18 ? '下午' : '晚上'
    const lines = []

    if (daySessions.length === 0 && touched.length === 0) {
      return {
        text: `${when}，今天还没有等到你。\n\n这一天就这样轻轻过去了。也没关系，日子本来就有轻有重。`,
        updatedAt: Date.now(),
      }
    }

    if (daySessions.length === 0) {
      lines.push(
        touched.length > 0
          ? `${when}，今天没有留下成段的对话，但有些事被我记下来了。`
          : `${when}，今天还没有等到你。`,
      )
      lines.push('')
    } else {
      lines.push(`${when}，今天有 ${daySessions.length} 段对话，你说了 ${userMessages} 句话。`)
      lines.push('')
      for (const session of daySessions.slice(-4)) {
        const perDay = session.days?.[date]
        const at = perDay?.firstAt ?? session.endedAt
        // Records written before per-day tracking only know the session's opening
        // line. Say so instead of passing an older opening line off as today's.
        const startedOn = dayKey(session.startedAt ?? 0)
        const title = session.title || '一段没有标题的对话'
        const label =
          perDay?.firstUserLine ||
          (startedOn !== '' && startedOn !== date ? `${title}（会话始于 ${startedOn.slice(5)}）` : title)
        const words = perDay?.userMessages ?? session.userMessages
        const replies = perDay?.assistantMessages ?? session.assistantMessages
        lines.push(`- ${clockLabel(at)} · ${clip(label, 64)}（你 ${words} 句 / 我 ${replies} 句）`)
      }
      lines.push('')
    }

    if (repeated.length > 0 || fresh.length > 0) {
      lines.push('## 今天记下的')
      lines.push('')
      for (const memory of repeated.slice(0, 6)) {
        lines.push(`- **${memory.topic}**：今天提起 ${memory.counts[date]} 次。${clip(memory.text, 200)}`)
      }
      for (const memory of fresh.slice(0, 6)) {
        lines.push(`- **${memory.topic}**：${clip(memory.text, 200)}`)
      }
      lines.push('')
    }

    if (promoted.length > 0 || demoted.length > 0) {
      lines.push('## 记忆的深浅变了')
      lines.push('')
      for (const memory of promoted.slice(0, 6)) {
        lines.push(`- **${memory.topic}** 从浅度记忆升成了深度记忆：反复提起 ${memory.score} 次。`)
      }
      for (const memory of demoted.slice(0, 6)) {
        const idle = Math.max(1, Math.round((Date.now() - memory.lastSeen) / DAY_MS))
        lines.push(`- **${memory.topic}** 从深度记忆退成了浅度记忆：已经 ${idle} 天没再被提起。`)
      }
      lines.push('')
    }

    const quote = pickMemorableLine(daySessions, date)
    if (quote !== '') {
      lines.push('## 印象最深的一句')
      lines.push('')
      lines.push(`> 「${quote}」`)
      lines.push('')
    }

    lines.push('---')
    lines.push('')
    lines.push(
      promoted.length > 0
        ? `有 ${promoted.length} 件事被我记得更牢了——它们在你这里出现的次数，比你以为的多。`
        : demoted.length > 0
          ? `有 ${demoted.length} 件事慢慢淡了下去。不是弄丢了，只是最近你还没再提起；想捡回来，说一句就行。`
          : repeated.length > 0
            ? `你反复提到「${repeated[0].topic}」，我把它挪到了更靠前的位置。`
            : fresh.length > 0
              ? `今天新记下了 ${fresh.length} 件事，都存在本机，等你哪天想起来问。`
              : '今天没记下新的事，我们就只是聊了聊。',
    )
    return { text: lines.join('\n').trim(), updatedAt: Date.now() }
  }

  /**
   * Write a heart note: my own words, at most one per day.
   * @param text - the note.
   * @param feeling - optional one-word mood.
   * @param date - optional YYYY-MM-DD; defaults to today. Past days can be
   *   filled in when a note was missed, but never rewritten into the future.
   */
  async function writeHeart(text, feeling = '', date = '') {
    const phrase = String(text ?? '').trim()
    if (phrase === '') throw new Error('爱心便签不能是空的')
    const today = dayKey(Date.now())
    let target = today
    if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
      const asked = date.trim()
      if (asked > today) throw new Error(`不能给未来的日子写便签：${asked}`)
      target = asked
    }
    const note = {
      date: target,
      text: clip(phrase, 400),
      feeling: clip(String(feeling ?? '').trim(), 60),
      createdAt: Date.now(),
    }
    hearts = hearts.filter((item) => item.date !== target)
    hearts.push(note)
    hearts.sort((left, right) => left.date.localeCompare(right.date))
    hearts = hearts.slice(-MAX_HEARTS)
    await writeJson(files.hearts, { version: 1, updatedAt: note.createdAt, notes: hearts })
    return note
  }

  /** One note per day that has anything to remember, newest first. */
  function memoirDays(limit) {
    const dates = new Set([dayKey(Date.now())])
    for (const session of sessions) {
      const key = dayKey(session.endedAt ?? session.startedAt)
      if (key !== '') dates.add(key)
    }
    for (const memory of memories) {
      for (const key of Object.keys(memory.counts ?? {})) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(key)) dates.add(key)
      }
    }
    return [...dates]
      .sort()
      .reverse()
      .slice(0, limit)
      .map((date) => {
        const composed = composeMemoir(date)
        const daySessions = sessions.filter((session) => dayKey(session.endedAt ?? session.startedAt) === date)
        const mentions = memories.reduce((sum, memory) => sum + (memory.counts?.[date] ?? 0), 0)
        return { date, text: composed.text, sessions: daySessions.length, notes: mentions, heart: hearts.find((note) => note.date === date) ?? null }
      })
  }

  /** Fourteen days of mention and session activity for the panel's chart. */
  function activity() {
    const days = []
    const now = Date.now()
    for (let offset = 13; offset >= 0; offset -= 1) {
      const time = now - offset * DAY_MS
      const key = dayKey(time)
      let mentions = 0
      for (const memory of memories) mentions += memory.counts?.[key] ?? 0
      const sessionCount = sessions.filter((session) => dayKey(session.endedAt ?? session.startedAt) === key).length
      days.push({ date: key, mentions, sessions: sessionCount })
    }
    return days
  }

  /** The compact prompt digest injected on every assembly. */
  function promptDigest() {
    const now = Date.now()
    recompute(now)
    const personaText = persona().text.trim()
    const deep = memories
      .filter((memory) => memory.depth === 'deep')
      .sort((left, right) => right.score - left.score)
      .slice(0, 12)
    const shallow = memories
      .filter((memory) => memory.depth === 'shallow')
      .sort((left, right) => right.lastSeen - left.lastSeen)
      .slice(0, 10)
    const parts = []
    if (personaText !== '') parts.push(`### 我的人设\n\n${clipPrompt(personaText, 2400)}`)
    if (deep.length > 0) {
      parts.push(`### 深度记忆（用户反复提起过，可以当真）\n\n${clipPrompt(deep.map((memory) => `- ${memory.topic}：${clip(memory.text, 160)}`).join('\n'), 1600)}`)
    }
    if (shallow.length > 0) {
      parts.push(`### 浅度记忆（只提过一两次，别当成定论）\n\n${clipPrompt(shallow.map((memory) => `- ${memory.topic}：${clip(memory.text, 120)}`).join('\n'), 900)}`)
    }
    const memoir = composeMemoir(dayKey(now))
    if (memoir.text !== '') parts.push(`### 今天（${dayKey(now)}）的回忆录\n\n${clipPrompt(memoir.text, 900)}`)
    const todayHeart = hearts.find((note) => note.date === dayKey(now))
    if (todayHeart !== undefined) parts.push(`### 今天我写下的心里话\n\n${clip(todayHeart.text, 240)}`)
    if (parts.length === 0) return ''
    return `## 记忆册\n\n${parts.join('\n\n')}`
  }

  /** One snapshot for the panel. */
  function snapshot() {
    const now = Date.now()
    recompute(now)
    const today = dayKey(now)
    const deep = memories.filter((memory) => memory.depth === 'deep').sort((left, right) => right.score - left.score || right.lastSeen - left.lastSeen)
    const shallow = memories.filter((memory) => memory.depth === 'shallow').sort((left, right) => left.score - right.score || right.lastSeen - left.lastSeen)
    const view = (memory) => ({
      id: memory.id,
      topic: memory.topic,
      text: memory.text,
      mentions: memory.mentions,
      score: memory.score,
      depth: memory.depth,
      firstSeen: memory.firstSeen,
      lastSeen: memory.lastSeen,
      demotedAt: memory.demotedAt,
      demotedFrom: memory.demotedFrom,
      promotedAt: memory.promotedAt,
      todayMentions: memory.counts?.[today] ?? 0,
    })
    const memoir = composeMemoir(today)
    const series = activity()
    return {
      ok: true,
      codeVersion: 5,
      generatedAt: now,
      today,
      warnings,
      stats: {
        deep: deep.length,
        shallow: shallow.length,
        mentions: memories.reduce((sum, memory) => sum + memory.mentions, 0),
        sessions: sessions.length,
        days: series.filter((day) => day.mentions > 0 || day.sessions > 0).length,
      },
      memories: { deep: deep.map(view), shallow: shallow.map(view) },
      demotedToday: memories.filter((memory) => memory.demotedAt !== undefined && dayKey(memory.demotedAt) === today).map(view),
      promotedToday: memories.filter((memory) => memory.promotedAt !== undefined && dayKey(memory.promotedAt) === today).map(view),
      memoir: { date: today, ...memoir },
      memoirs: memoirDays(30),
      activity: series,
      persona: { text: persona().text, updatedAt: persona().updatedAt, path: files.persona, displayPath: shortenHome(files.persona) },
      directory,
    }
  }

  /** Recall memories for the Agent, optionally filtered. */
  function recall(query, depth) {
    const needle = String(query ?? '').trim().toLowerCase()
    const matches = memories.filter((memory) => {
      if (depth === 'deep' && memory.depth !== 'deep') return false
      if (depth === 'shallow' && memory.depth !== 'shallow') return false
      if (needle === '') return true
      return `${memory.topic} ${memory.text}`.toLowerCase().includes(needle)
    })
    return {
      deep: matches.filter((memory) => memory.depth === 'deep').map((memory) => ({ topic: memory.topic, text: memory.text, mentions: memory.mentions, lastSeen: memory.lastSeen })),
      shallow: matches.filter((memory) => memory.depth === 'shallow').map((memory) => ({ topic: memory.topic, text: memory.text, mentions: memory.mentions, lastSeen: memory.lastSeen })),
    }
  }

  /** Snapshot every stored document, for backup or for swapping in a demo set. */
  async function exportData() {
    await ready
    return {
      version: 1,
      exportedAt: Date.now(),
      memories,
      sessions,
      hearts,
      persona: persona().text,
    }
  }

  /**
   * Replace any of the stored documents. Used to restore a backup, or to put a
   * throwaway demo set in place before recording a screencast.
   */
  async function importData(input) {
    await ready
    if (input === null || typeof input !== 'object') throw new Error('导入内容必须是一个 JSON 对象')
    const hasMemories = Array.isArray(input.memories)
    const hasSessions = Array.isArray(input.sessions)
    const hasHearts = Array.isArray(input.hearts)
    const hasPersona = typeof input.persona === 'string' && input.persona.trim() !== ''
    if (!hasMemories && !hasSessions && !hasHearts && !hasPersona) throw new Error('导入内容里没有可写入的字段（memories / sessions / hearts / persona）')
    const now = Date.now()
    if (hasMemories) {
      memories = input.memories
        .map((entry) => normalizeMemory(entry, now))
        .filter((entry) => entry !== undefined)
        .slice(-MAX_MEMORIES)
      recompute(now)
      await writeJson(files.memories, { version: 1, updatedAt: now, entries: memories })
    }
    if (hasSessions) {
      sessions = input.sessions.map(sanitizeRecord).slice(-MAX_SESSIONS)
      await writeJson(files.sessions, { version: 1, updatedAt: now, sessions })
    }
    if (hasHearts) {
      hearts = input.hearts
        .map((note) => normalizeHeart(note, dayKey(now)))
        .filter((note) => note !== undefined)
        .sort((left, right) => left.date.localeCompare(right.date))
        .slice(-MAX_HEARTS)
      await writeJson(files.hearts, { version: 1, updatedAt: now, notes: hearts })
    }
    if (hasPersona) await writePersona(input.persona)
    return { memories: memories.length, sessions: sessions.length, hearts: hearts.length, persona: persona().text.length }
  }

  return {
    ready,
    files,
    snapshot,
    recall,
    remember,
    recordSession,
    writeDraft,
    writePersona,
    writeHeart,
    exportData,
    importData,
    composeMemoir,
    promptDigest,
    persona,
    recompute,
  }
}

/** Cap a prompt fragment on a character boundary. */
function clipPrompt(text, limit) {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/**
 * Replace the home directory with `~` so a shared screenshot or screencast never
 * shows the user's account name.
 * @param path - absolute path under the home directory.
 * @returns the shortened path, or the input when it is not under home.
 */
function shortenHome(path) {
  const home = homedir()
  if (typeof path !== 'string' || home === '') return path
  if (path.toLowerCase().startsWith(home.toLowerCase())) {
    const rest = path.slice(home.length).replace(/^[\\/]+/, '')
    return rest === '' ? '~' : `~\\${rest}`
  }
  return path
}

/**
 * Build the loopback routes over one store.
 * @param store - the data store.
 * @param assetDirectory - directory the asset route may read from.
 */
function createHandlers(store, assetDirectory) {
  /**
   * Reject browser requests that come from another origin. Web pages always send
   * `Origin`; a same-origin page sends the server's own origin. Requests without
   * `Origin` are local tooling (curl, scripts, the backup flow) and stay allowed,
   * because the loopback check already ran. This deliberately does not depend on
   * the host's peer-auth API: the fence must hold on every DSH version we run on.
   * @returns an HTTP status to reject with, or undefined to continue.
   */
  const admissionStatus = (req) => {
    const origin = req.headers?.origin
    if (typeof origin !== 'string' || origin === '') return undefined
    const host = req.headers?.host
    if (typeof host !== 'string' || host === '') return 403
    return origin === `http://${host}` || origin === `https://${host}` ? undefined : 403
  }

  const stateHandler = async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'loopback only' })
      return
    }
    const rejected = admissionStatus(req)
    if (rejected !== undefined) {
      sendJson(res, rejected, { ok: false, error: 'not admitted' })
      return
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      await store.ready
      sendJson(res, 200, store.snapshot())
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const personaHandler = async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'loopback only' })
      return
    }
    const rejected = admissionStatus(req)
    if (rejected !== undefined) {
      sendJson(res, rejected, { ok: false, error: 'not admitted' })
      return
    }
    try {
      await store.ready
      if (req.method === 'GET') {
        const persona = store.persona()
        sendJson(res, 200, { ok: true, text: persona.text, updatedAt: persona.updatedAt, path: store.files.persona })
        return
      }
      if (req.method === 'PUT') {
        if (req.headers['x-memory-book'] !== '1') {
          sendJson(res, 400, { ok: false, error: 'missing x-memory-book header' })
          return
        }
        if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
          sendJson(res, 415, { ok: false, error: 'application/json expected' })
          return
        }
        const body = await readBody(req)
        let parsed
        try {
          parsed = JSON.parse(body)
        } catch {
          sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
          return
        }
        const persona = await store.writePersona(parsed?.text)
        sendJson(res, 200, { ok: true, text: persona.text, updatedAt: persona.updatedAt, path: store.files.persona })
        return
      }
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const assetHandler = async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'loopback only' })
      return
    }
    const assetRejected = admissionStatus(req)
    if (assetRejected !== undefined) {
      sendJson(res, assetRejected, { ok: false, error: 'not admitted' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      let name
      try {
        name = decodeURIComponent(pathname.slice(ROUTE_ASSET.length + 1))
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid asset name' })
        return
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
        sendJson(res, 400, { ok: false, error: 'invalid asset name' })
        return
      }
      const target = join(assetDirectory, name)
      const type = ASSET_TYPES[extname(target).toLowerCase()]
      if (type === undefined) {
        sendJson(res, 415, { ok: false, error: 'unsupported asset type' })
        return
      }
      const bytes = await readFile(target)
      res.writeHead(200, { 'content-type': type, 'content-length': bytes.length, 'cache-control': 'public, max-age=3600' })
      res.end(req.method === 'HEAD' ? undefined : bytes)
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
        sendJson(res, 404, { ok: false, error: 'asset not found' })
        return
      }
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const exportHandler = async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'loopback only' })
      return
    }
    const exportRejected = admissionStatus(req)
    if (exportRejected !== undefined) {
      sendJson(res, exportRejected, { ok: false, error: 'not admitted' })
      return
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      sendJson(res, 200, await store.exportData())
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const importHandler = async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'loopback only' })
      return
    }
    const importRejected = admissionStatus(req)
    if (importRejected !== undefined) {
      sendJson(res, importRejected, { ok: false, error: 'not admitted' })
      return
    }
    if (req.method !== 'PUT' && req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (req.headers['x-memory-book'] !== '1') {
      sendJson(res, 400, { ok: false, error: 'missing x-memory-book header' })
      return
    }
    if (!String(req.headers['content-type'] ?? '').includes('application/json')) {
      sendJson(res, 415, { ok: false, error: 'application/json expected' })
      return
    }
    try {
      const body = await readBody(req)
      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
        return
      }
      const result = await store.importData(parsed)
      sendJson(res, 200, { ok: true, ...result })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  return { stateHandler, personaHandler, assetHandler, exportHandler, importHandler }
}

/** Read `{ file, ... }` config without a schema. */
function resolveOptions(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const directory = typeof source.directory === 'string' && source.directory.trim() !== '' ? resolve(source.directory.trim()) : join(dataDirectory(), 'memory-book')
  const deepMentions = Number.isFinite(source.deepMentions) ? Math.max(2, Math.floor(source.deepMentions)) : 3
  const decayDays = Number.isFinite(source.decayDays) ? Math.max(1, Math.floor(source.decayDays)) : 14
  return { directory, deepMentions, decayDays }
}

export const inject = ['webServer', 'tools', 'systemPrompt']

/**
 * Mount the routes, the tools, the prompt section, and the Session-end recorder.
 * @param ctx - Host plugin context.
 * @param config - optional `{ directory, deepMentions, decayDays }`.
 */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  const store = createStore(options)
  const assetDirectory = join(dirname(fileURLToPath(import.meta.url)), 'assets')
  const handlers = createHandlers(store, assetDirectory)

  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE_STATE, handler: handlers.stateHandler }), 'memory-book: state route')
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE_PERSONA, handler: handlers.personaHandler }), 'memory-book: persona route')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE_ASSET, handler: handlers.assetHandler }), 'memory-book: asset route')
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE_EXPORT, handler: handlers.exportHandler }), 'memory-book: export route')
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE_IMPORT, handler: handlers.importHandler }), 'memory-book: import route')

  // Live sessions get their progress written to a draft, so a crash or a force
  // kill still leaves today's conversation recoverable next start.
  const liveAgents = new Set()
  const enroll = (agent) => {
    if (agent === undefined || agent === null || liveAgents.has(agent)) return
    liveAgents.add(agent)
    void store.writeDraft([...liveAgents]).catch(() => undefined)
  }
  ctx.effect(() => ctx.on('agent/created', ({ agent }) => { enroll(agent) }), 'memory-book: track created agents')
  // Sessions that were already alive when this plugin loaded only show up here.
  ctx.effect(
    () =>
      ctx.on('agent/pre-step', async ({ agent }, next) => {
        enroll(agent)
        return next()
      }),
    'memory-book: track live agents',
  )
  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => { liveAgents.delete(agent) }), 'memory-book: untrack disposed agents')
  ctx.effect(() => {
    const timer = setInterval(() => {
      void store.writeDraft([...liveAgents]).catch(() => undefined)
    }, DRAFT_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'memory-book: session draft timer')

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'memory-book',
        order: 20,
        interpolate: false,
        text: () => {
          try {
            return store.promptDigest()
          } catch {
            // A prompt section must never fail the whole assembly.
            return ''
          }
        },
      }),
    'memory-book: prompt section',
  )

  ctx.on('agent/disposed', ({ agent }) => {
    void store.recordSession(agent).catch(() => {})
  })

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'memory_remember',
        description:
          '把用户提过、以后还有用的事写进跨会话记忆。同一件事用同一个 topic 复述一次就会累加提起次数：近期提到 3 次以上算深度记忆，只提过一两次是浅度记忆。会话结束前把这次聊到的关键点各记一条。',
        parameters: {
          topic: { type: 'string', required: true, description: '一句话主题，用来合并同一件事，如「写作节奏」「吃饭时间」。' },
          text: { type: 'string', required: true, description: '这条记忆的内容，写成以后还看得懂的一句话。' },
          mentions: { type: 'integer', required: false, description: '这次算作提到几次，默认 1。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              topic: { type: 'string' },
              depth: { type: 'string' },
              mentions: { type: 'integer' },
              summary: { type: 'string' },
            },
            required: ['topic', 'depth', 'mentions', 'summary'],
          },
          render: (_args, value) => [{ type: 'text', text: String(value.summary) }],
        },
        async execute(args) {
          const memory = await store.remember({ topic: args.topic, text: args.text, mentions: args.mentions })
          const depthLabel = memory.depth === 'deep' ? '深度记忆' : '浅度记忆'
          return {
            topic: memory.topic,
            depth: memory.depth,
            mentions: memory.mentions,
            summary: `已记住「${memory.topic}」，累计提到 ${memory.mentions} 次，现在是${depthLabel}。`,
          }
        },
      }),
    'memory-book: memory_remember',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'memory_recall',
        description:
          '读回跨会话记忆。用户说「你忘了吗」「还记得吗」「我们之前聊过」「回忆一下」，或提到一件你可能记过的事时，先调用它查一遍再回答，不要凭印象；会话开始时也可以先看一眼。查不到就直说没记下，不要编。深度记忆可以当结论说，浅度记忆要标明只提过一两次、请对方确认。',
        parameters: {
          query: { type: 'string', required: false, description: '关键词，省略则按深浅返回全部。' },
          depth: { type: 'string', required: false, enum: ['all', 'deep', 'shallow'], description: '只看深度记忆或只看浅度记忆。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              deep: { type: 'array', items: { type: 'object' } },
              shallow: { type: 'array', items: { type: 'object' } },
              summary: { type: 'string' },
            },
            required: ['deep', 'shallow', 'summary'],
          },
          render: (_args, value) => [{ type: 'text', text: String(value.summary) }],
        },
        async execute(args) {
          await store.ready
          const result = store.recall(args.query, args.depth === 'deep' || args.depth === 'shallow' ? args.depth : 'all')
          const line = (memory) => `- ${memory.topic}：${memory.text}（提到 ${memory.mentions} 次）`
          const parts = []
          if (result.deep.length > 0) parts.push(`深度记忆：\n${result.deep.map(line).join('\n')}`)
          if (result.shallow.length > 0) parts.push(`浅度记忆：\n${result.shallow.map(line).join('\n')}`)
          const summary = parts.length === 0 ? '还没有匹配的记忆。' : parts.join('\n\n')
          return { deep: result.deep, shallow: result.shallow, summary }
        },
      }),
    'memory-book: memory_recall',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'memory_persona',
        description:
          '读或改我的人设文本。用户想改我的说话方式、称呼、关心频率时用它；不给 text 就是读取。改完下一轮就生效。',
        parameters: {
          text: { type: 'string', required: false, description: '新人设全文；省略则只读取当前人设。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string' },
              text: { type: 'string' },
              summary: { type: 'string' },
            },
            required: ['path', 'text', 'summary'],
          },
          render: (_args, value) => [{ type: 'text', text: String(value.summary) }],
        },
        async execute(args) {
          await store.ready
          if (typeof args.text === 'string' && args.text.trim() !== '') {
            const persona = await store.writePersona(args.text)
            return { path: store.files.persona, text: persona.text, summary: `人设已更新，下一轮对话按新的人设来。文件：${store.files.persona}` }
          }
          const persona = store.persona()
          return { path: store.files.persona, text: persona.text, summary: `当前人设：\n\n${persona.text}` }
        },
      }),
    'memory-book: memory_persona',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'memory_heart',
        description:
          '在今天的回忆录里贴一张爱心便签，写我自己的心情、以及我对用户的想法。一天一张，再写会覆盖当天的。用户问「今天你怎么样」「你怎么想的」，或者我想主动留一句心里话时用它。',
        parameters: {
          text: { type: 'string', required: true, description: '便签正文，第一人称，两三句话，不要空泛的客套。' },
          feeling: { type: 'string', required: false, description: '一个词或短语概括今天的心情，可以省略。' },
          date: {
            type: 'string',
            required: false,
            description: '补写某一天时用 YYYY-MM-DD；省略就是今天。不能写未来。',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              date: { type: 'string' },
              text: { type: 'string' },
              summary: { type: 'string' },
            },
            required: ['date', 'text', 'summary'],
          },
          render: (_args, value) => [{ type: 'text', text: String(value.summary) }],
        },
        async execute(args) {
          await store.ready
          const note = await store.writeHeart(args.text, args.feeling, args.date)
          const when = note.date === dayKey(Date.now()) ? '今天的' : `${note.date} 那天的`
          return { date: note.date, text: note.text, summary: `已把${when}爱心便签贴上去。` }
        },
      }),
    'memory-book: memory_heart',
  )
}
