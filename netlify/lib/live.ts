import crypto from "node:crypto"
import http2 from "node:http2"
import { store, type Reading } from "./cowboy.ts"

// Live Activities on Harry's iPhone, started and ended from here through Apple's push service, so they
// work with the Garage app closed. Two kinds, one Swift type (CowboyBatteryAttributes):
//   morning: from 07:30 (Amsterdam), only if the Cowboy's battery is still out on charge; ends when it goes back in
//   low:     when the battery drops under 30%; follows the % and range; ends once it's charging or back over 35%
// Needs APNS_KEY_ID and APNS_KEY (the .p8 key's text) in the Netlify environment. Without them nothing is sent.

const TEAM = "34QNHCL595"
const TOPIC = "com.hobbs.garage.push-type.liveactivity"
const KEY = "live-activities"
const TZ = "Europe/Amsterdam"
const MORNING_FROM = 7 * 60 + 30, MORNING_UNTIL = 10 * 60, MORNING_END = 11 * 60
const LOW_UNDER = 30, LOW_CLEAR = 35
const MAX_TOKENS = 6

type Tok = { t: string; sb: boolean; at: number }
type Kind = "morning" | "low"
type Act = { on: boolean; startedAt: number; tokens: Tok[]; last?: string }
type Live = { start: Tok[]; acts: Record<Kind, Act>; outSince: number | null; lastMorning: string; lastLow: string }
export type State = { kind: Kind; percent?: number | null; rangeKm?: number | null; outSince?: number | null; done: boolean }

const blank = (): Live => ({ start: [], acts: { morning: { on: false, startedAt: 0, tokens: [] }, low: { on: false, startedAt: 0, tokens: [] } }, outSince: null, lastMorning: "", lastLow: "" })

async function load(): Promise<Live> {
  const l = (await store().get(KEY, { type: "json" })) as Live | null
  return l ? { ...blank(), ...l, acts: { ...blank().acts, ...(l.acts || {}) } } : blank()
}
const save = (l: Live) => store().setJSON(KEY, l)

export const configured = () => !!(Netlify.env.get("APNS_KEY_ID") && Netlify.env.get("APNS_KEY"))

// --- tokens from the app ---------------------------------------------------------------

const okToken = (t: unknown): t is string => typeof t === "string" && /^[0-9a-f]{32,400}$/i.test(t)
const addTok = (list: Tok[], t: string, sb: boolean) => [{ t, sb, at: Date.now() }, ...list.filter(x => x.t !== t)].slice(0, MAX_TOKENS)

export async function register(body: any): Promise<boolean> {
  if (!body || !okToken(body.token)) return false
  const sb = body.sandbox === true
  const l = await load()
  if (body.type === "start") l.start = addTok(l.start, body.token, sb)
  else if (body.type === "activity" && (body.kind === "morning" || body.kind === "low")) {
    const a = l.acts[body.kind as Kind]
    a.tokens = addTok(a.tokens, body.token, sb)
  } else return false
  await save(l)
  return true
}

// --- talking to Apple ------------------------------------------------------------------

let jwt: { tok: string; at: number } | null = null
function bearer(): string {
  if (jwt && Date.now() - jwt.at < 40 * 60 * 1000) return jwt.tok
  const kid = (Netlify.env.get("APNS_KEY_ID") || "").trim()
  let key = (Netlify.env.get("APNS_KEY") || "").replace(/\\n/g, "\n").trim()
  if (!key.includes("BEGIN")) key = `-----BEGIN PRIVATE KEY-----\n${key.replace(/\s+/g, "").match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url")
  const unsigned = `${b64({ alg: "ES256", kid })}.${b64({ iss: TEAM, iat: Math.floor(Date.now() / 1000) })}`
  const sig = crypto.sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")
  jwt = { tok: `${unsigned}.${sig}`, at: Date.now() }
  return jwt.tok
}

function send(tok: Tok, payload: unknown): Promise<{ status: number; reason: string }> {
  return new Promise(resolve => {
    const host = tok.sb ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com"
    let auth: string
    try { auth = bearer() } catch (e) { return resolve({ status: 0, reason: "key: " + String(e) }) }
    const c = http2.connect(host)
    const done = (r: { status: number; reason: string }) => { try { c.close() } catch {} resolve(r) }
    c.on("error", e => done({ status: 0, reason: String(e) }))
    const req = c.request({
      ":method": "POST", ":path": `/3/device/${tok.t}`, authorization: `bearer ${auth}`,
      "apns-push-type": "liveactivity", "apns-topic": TOPIC, "apns-priority": "10", "content-type": "application/json",
    })
    let status = 0, data = ""
    req.setEncoding("utf8")
    req.on("response", h => { status = Number(h[":status"]) })
    req.on("data", d => { data += d })
    req.on("end", () => done({ status, reason: data }))
    req.on("error", e => done({ status: 0, reason: String(e) }))
    req.setTimeout(10000, () => { req.close(); done({ status: 0, reason: "timeout" }) })
    req.end(JSON.stringify(payload))
  })
}

// send to every token; drop the ones Apple says are gone
async function sendAll(list: Tok[], payload: unknown): Promise<{ list: Tok[]; ok: number }> {
  const keep: Tok[] = []
  let ok = 0
  for (const t of list) {
    const r = await send(t, payload)
    if (r.status === 200) ok++
    if (r.status === 410 || /BadDeviceToken|Unregistered|ExpiredToken/.test(r.reason)) continue
    if (r.status !== 200) console.warn("apns", r.status, r.reason)
    keep.push(t)
  }
  return { list: keep, ok }
}

const now = () => Math.floor(Date.now() / 1000)

function startPayload(state: State, title: string, body: string) {
  return { aps: { timestamp: now(), event: "start", "content-state": state, "attributes-type": "CowboyBatteryAttributes", attributes: {}, alert: { title, body, sound: "default" }, "stale-date": now() + 6 * 3600 } }
}
const updatePayload = (state: State) => ({ aps: { timestamp: now(), event: "update", "content-state": state, "stale-date": now() + 6 * 3600 } })
const endPayload = (state: State, afterSec: number) => ({ aps: { timestamp: now(), event: "end", "content-state": state, "dismissal-date": now() + afterSec } })

// --- every 10 minutes, after reading the bike ------------------------------------------

function local(t = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(t).map(x => [x.type, x.value]))
  return { day: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) }
}

export async function tick(r: Reading | null) {
  if (!r) return
  const l = await load()
  const before = JSON.stringify(l)
  const { day, min } = local()
  const out = r.inserted === false
  const pct = r.battery == null ? null : Math.round(r.battery)
  const rangeKm = r.range == null ? null : Math.round(r.range)

  // when did the battery come out (to within the 10-minute check)
  if (out && l.outSince == null) l.outSince = Date.now()
  if (r.inserted === true) l.outSince = null
  const outSince = l.outSince == null ? null : Math.floor(l.outSince / 1000)

  if (configured()) {
    // morning
    const m = l.acts.morning
    if (!m.on && out && l.lastMorning !== day && min >= MORNING_FROM && min < MORNING_UNTIL && l.start.length) {
      const state: State = { kind: "morning", percent: pct, rangeKm: null, outSince, done: false }
      const res = await sendAll(l.start, startPayload(state, "Cowboy battery is still on charge", "Take it with you before you head out."))
      l.start = res.list
      if (res.ok) { m.on = true; m.startedAt = Date.now(); m.tokens = []; m.last = JSON.stringify(state); l.lastMorning = day }
    } else if (m.on && (!out || min >= MORNING_END || Date.now() - m.startedAt > 8 * 3600e3)) {
      const state: State = { kind: "morning", percent: pct, rangeKm, outSince: null, done: true }
      await sendAll(m.tokens, endPayload(state, out ? 0 : 15 * 60))
      m.on = false; m.tokens = []
    }

    // low battery
    const lo = l.acts.low
    if (!lo.on && !out && pct != null && pct < LOW_UNDER && l.lastLow !== day && l.start.length) {
      const state: State = { kind: "low", percent: pct, rangeKm, outSince: null, done: false }
      const res = await sendAll(l.start, startPayload(state, `Cowboy battery at ${pct}%`, rangeKm != null ? `About ${rangeKm} km left. Time to charge it.` : "Time to charge it."))
      l.start = res.list
      if (res.ok) { lo.on = true; lo.startedAt = Date.now(); lo.tokens = []; lo.last = JSON.stringify(state); l.lastLow = day }
    } else if (lo.on && (out || (pct != null && pct >= LOW_CLEAR) || Date.now() - lo.startedAt > 8 * 3600e3)) {
      const state: State = { kind: "low", percent: pct, rangeKm, outSince, done: true }
      await sendAll(lo.tokens, endPayload(state, out ? 30 * 60 : 5 * 60))
      lo.on = false; lo.tokens = []
    } else if (lo.on && lo.tokens.length) {
      const state: State = { kind: "low", percent: pct, rangeKm, outSince: null, done: false }
      const s = JSON.stringify(state)
      if (s !== lo.last) { const res = await sendAll(lo.tokens, updatePayload(state)); lo.tokens = res.list; lo.last = s }
    }
  }

  if (JSON.stringify(l) !== before) await save(l)
}

/** For a quick check from the browser: what's registered and running (no tokens shown). */
export async function status() {
  const l = await load()
  return {
    configured: configured(),
    phones: l.start.length,
    morning: { on: l.acts.morning.on, last: l.lastMorning },
    low: { on: l.acts.low.on, last: l.lastLow },
    outSince: l.outSince,
  }
}
