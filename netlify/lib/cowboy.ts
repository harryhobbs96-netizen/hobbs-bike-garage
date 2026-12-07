import { getStore } from "@netlify/blobs"

// Cowboy has no public API. This uses the same unofficial endpoints as the community
// Home Assistant integration (github.com/elsbrock/cowboy-ha), signed in with the owner's
// own account from COWBOY_EMAIL and COWBOY_PASSWORD. Only mileage and battery figures are
// kept or returned: never location, serial or account details.

const BASE = "https://app-api.cowboy.bike"
const APP_TOKEN = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" // public app header, as in the community integration
const CLIENT_TYPE = "HobbsGarage"
const SESSION = "cowboy-session", CACHE = "cowboy-cache", FAIL = "cowboy-login-failed", LOG = "cowboy-battery-log", TRIPS = "cowboy-trips", ALT = "cowboy-distances"
export const CACHE_MS = 5 * 60 * 1000
const RETRY_LOGIN_MS = 30 * 60 * 1000, MAX_POINTS = 25000, MAX_TRIPS = 5000, TRIPS_EVERY_MS = 6 * 3600 * 1000

export const store = () => getStore({ name: "garage", consistency: "strong" })

type Sess = { accessToken: string; uid: string; client: string; expiry: number; bikeId: number | string }
export type Reading = { configured: true; connected: true; fetchedAt: number; km: number | null; battery: number | null; range: number | null; health: number | null; seenAt: string | null; inserted: boolean | null; dist?: Dist[] }
// every distance Cowboy reports, so the garage can follow the same figure the Cowboy app shows: [where it came from, km]
export type Dist = [string, number]
// one battery log point: [time ms, odometer km, battery %]
export type Point = [number, number, number]
// one Cowboy trip: start and end time (ms), km, and battery % at start and end when Cowboy reports them
export type Trip = { id: string; s: number; e: number; km: number; b0: number | null; b1: number | null }

export const creds = () => ({ email: Netlify.env.get("COWBOY_EMAIL") || "", password: Netlify.env.get("COWBOY_PASSWORD") || "" })

const baseHeaders = { "content-type": "application/json", "X-Cowboy-App-Token": APP_TOKEN, "Client-Type": CLIENT_TYPE }
const authHeaders = (s: Sess) => ({ ...baseHeaders, "Access-Token": s.accessToken, Uid: s.uid, Client: s.client })

// Cowboy rotates the session headers on responses: keep whatever comes back
function absorb(s: Sess, r: Response): Sess {
  const h = r.headers
  return { ...s, accessToken: h.get("Access-Token") || s.accessToken, uid: h.get("Uid") || s.uid, client: h.get("Client") || s.client, expiry: Number(h.get("Expiry")) || s.expiry }
}

export class LoginError extends Error {}

async function login(email: string, password: string): Promise<Sess> {
  const r = await fetch(`${BASE}/auth/sign_in`, { method: "POST", headers: baseHeaders, body: JSON.stringify({ email, password }) })
  if (r.status === 401 || r.status === 422) throw new LoginError("Cowboy did not accept the email or password")
  if (!r.ok) throw new Error("Cowboy sign-in " + r.status)
  const body = await r.json()
  const bikeId = body?.data?.bike?.id
  if (bikeId == null) throw new Error("No bike on this Cowboy account")
  return absorb({ accessToken: "", uid: "", client: "", expiry: 0, bikeId }, r)
}

const num = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : typeof v === "string" && v !== "" && isFinite(+v) ? +v : null)

function summarise(bike: any): Reading {
  const charge = num(bike.battery_state_of_charge)
  const autonomies = Array.isArray(bike.autonomies) ? bike.autonomies : []
  const full = num(autonomies.find((a: any) => a && a.ride_mode === bike.last_ride_mode)?.full_battery_range)
  const now = num(bike.autonomy)
  const fullOrNow = full ?? now
  return {
    configured: true, connected: true, fetchedAt: Date.now(),
    km: num(bike.total_distance),
    battery: charge,
    range: charge != null && fullOrNow != null ? Math.round((charge / 100) * fullOrNow) : null,
    health: now != null && full ? Math.round((now / full) * 100) : null,
    seenAt: typeof bike.seen_at === "string" ? bike.seen_at : null,
    // false while the battery is out of the bike (usually on charge); its charge can't be read then
    inserted: typeof bike.battery_inserted === "boolean" ? bike.battery_inserted : null,
  }
}

// Read the bike now: reuse the stored session, sign in again when Cowboy asks for it.
export async function readBike(force = false): Promise<Reading> {
  const { email, password } = creds()
  const s = store()
  let sess = (await s.get(SESSION, { type: "json" })) as Sess | null
  const signIn = async () => {
    const failed = (await s.get(FAIL, { type: "json" })) as { at: number } | null
    // after a rejected password, don't keep hammering Cowboy's sign-in
    if (failed && Date.now() - failed.at < RETRY_LOGIN_MS && !force) throw new LoginError("Cowboy did not accept the email or password")
    try { sess = await login(email, password); await s.delete(FAIL) }
    catch (e) { if (e instanceof LoginError) await s.setJSON(FAIL, { at: Date.now() }); throw e }
  }
  if (!sess || (sess.expiry && sess.expiry * 1000 < Date.now() + 60_000)) await signIn()
  let r = await fetch(`${BASE}/bikes/${sess!.bikeId}`, { headers: authHeaders(sess!) })
  if (r.status === 401) { await signIn(); r = await fetch(`${BASE}/bikes/${sess!.bikeId}`, { headers: authHeaders(sess!) }) }
  if (!r.ok) throw new Error("Cowboy " + r.status)
  sess = absorb(sess!, r)
  await s.setJSON(SESSION, sess)
  const bike = await r.json()
  const out = summarise(bike)
  const prev = (await s.get(CACHE, { type: "json" })) as (Reading & { tripsAt?: number; tripsKm?: number }) | null
  // trips only change when the bike has moved: ask for them then, and every few hours anyway
  let tripsAt = prev?.tripsAt || 0, tripsKm = prev?.tripsKm ?? null
  if (out.km != null && (out.km !== tripsKm || Date.now() - tripsAt > TRIPS_EVERY_MS)) {
    try { await pullTrips(sess!); tripsAt = Date.now(); tripsKm = out.km } catch {}
  }
  // trip statistics: fetched with the trips, the first time, and whenever the owner presses Sync now
  let statsDist = (await s.get(ALT, { type: "json" })) as Dist[] | null
  if (!statsDist || force || tripsAt === Date.now()) {
    try { const st = await fetch(`${BASE}/trips/metrics/stats`, { headers: authHeaders(sess!) }); if (st.ok) { statsDist = distances(await st.json(), "trip stats"); await s.setJSON(ALT, statsDist) } } catch {}
  }
  statsDist = statsDist || []
  out.dist = [...distances(bike, "bike"), ...statsDist]
  await s.setJSON(CACHE, { ...out, tripsAt, tripsKm })
  await logPoint(out)
  return out
}

// The trip list the Cowboy app shows. Only times, distance and battery are kept: never routes or places.
async function pullTrips(sess: Sess) {
  const s = store()
  const get = async (path: string) => { const r = await fetch(`${BASE}${path}`, { headers: authHeaders(sess) }); return r.ok ? r.json() : null }
  const res = (await get("/trips/recent")) ?? (await get(`/bikes/${sess.bikeId}/trips`))
  const raw: any[] = Array.isArray(res) ? res : Array.isArray(res?.trips) ? res.trips : Array.isArray(res?.data) ? res.data : []
  const fresh = raw.map(parseTrip).filter((t): t is Trip => !!t)
  if (!fresh.length) return
  const have = await readTrips()
  const byId = new Map(have.map(t => [t.id, t]))
  for (const t of fresh) byId.set(t.id, { ...byId.get(t.id), ...t })
  const all = [...byId.values()].sort((a, b) => a.s - b.s).slice(-MAX_TRIPS)
  await s.setJSON(TRIPS, { trips: all })
}

// battery fields on a trip, if Cowboy sends any: names like battery_start / start_battery_state_of_charge
function tripBattery(t: any, end: boolean): number | null {
  for (const k of Object.keys(t)) {
    const kl = k.toLowerCase()
    if (!/batter|soc|state_of_charge/.test(kl) || /health|range|autonomy/.test(kl)) continue
    if (end ? /end|stop|finish|after|arriv/.test(kl) : /start|begin|before|depart/.test(kl)) { const v = num(t[k]); if (v != null && v >= 0 && v <= 100) return v }
  }
  return null
}

function parseTrip(t: any): Trip | null {
  if (!t || typeof t !== "object") return null
  const e = Date.parse(t.ended_at || t.finished_at || "")
  const dur = num(t.duration) ?? num(t.moving_time)
  let st = Date.parse(t.started_at || t.begun_at || "")
  if (!isFinite(st) && isFinite(e) && dur != null) st = e - dur * 1000
  let km = num(t.distance) ?? num(t.distance_km)
  if (km != null && km > 300) km = km / 1000 // some responses give metres
  if (!isFinite(e) || !isFinite(st) || km == null || km <= 0) return null
  return { id: String(t.id ?? e), s: st, e, km: Math.round(km * 100) / 100, b0: tripBattery(t, false), b1: tripBattery(t, true) }
}

// Walk a Cowboy response and keep every number whose key says it's a distance. Places, positions and
// anything that isn't a distance are left out. Metres are turned into km when the key or the size says so.
function distances(obj: any, root: string): Dist[] {
  const out: Dist[] = []
  const walk = (o: any, path: string, depth: number) => {
    if (depth > 5 || o == null) return
    if (Array.isArray(o)) { o.slice(0, 12).forEach((v, i) => walk(v, `${path}[${i}]`, depth + 1)); return }
    if (typeof o !== "object") return
    for (const [k, v] of Object.entries(o)) {
      if (/position|location|place|address|lat|lng|lon|autonom|range|speed|record/i.test(k)) continue
      const p = path ? `${path}.${k}` : k
      if (typeof v === "number" && isFinite(v) && v > 0 && /distance|mileage|odometer|km/i.test(k)) {
        const metres = /_m$|meter|metre/i.test(k) || v > 200000
        out.push([`${root}: ${p}`, Math.round((metres ? v / 1000 : v) * 100) / 100])
      } else if (typeof v === "object") walk(v, p, depth + 1)
    }
  }
  walk(obj, "", 0)
  return out.slice(0, 40)
}

export async function readTrips(): Promise<Trip[]> {
  const l = (await store().get(TRIPS, { type: "json" })) as { trips: Trip[] } | null
  return l && Array.isArray(l.trips) ? l.trips : []
}

export const cached = async () => {
  const c = (await store().get(CACHE, { type: "json" })) as (Reading & { tripsAt?: number; tripsKm?: number }) | null
  if (!c) return null
  const { tripsAt, tripsKm, ...out } = c
  return out as Reading
}

export async function readLog(): Promise<Point[]> {
  const l = (await store().get(LOG, { type: "json" })) as { pts: Point[] } | null
  return l && Array.isArray(l.pts) ? l.pts : []
}

// Keep a point whenever the odometer or the charge has moved since the last one.
async function logPoint(r: Reading) {
  if (r.km == null || r.battery == null) return
  const t = (r.seenAt && Date.parse(r.seenAt)) || r.fetchedAt
  const pts = await readLog()
  const last = pts[pts.length - 1]
  const km = Math.round(r.km * 10) / 10
  if (last && (t <= last[0] || (Math.abs(last[1] - km) < 0.05 && last[2] === r.battery))) return
  pts.push([t, km, r.battery])
  if (pts.length > MAX_POINTS) pts.splice(0, pts.length - MAX_POINTS)
  await store().setJSON(LOG, { pts })
}
