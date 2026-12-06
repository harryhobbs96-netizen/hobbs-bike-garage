import { getStore } from "@netlify/blobs"

// Cowboy has no public API. This uses the same unofficial endpoints as the community
// Home Assistant integration (github.com/elsbrock/cowboy-ha), signed in with the owner's
// own account from COWBOY_EMAIL and COWBOY_PASSWORD. Only mileage and battery figures are
// kept or returned: never location, serial or account details.

const BASE = "https://app-api.cowboy.bike"
const APP_TOKEN = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" // public app header, as in the community integration
const CLIENT_TYPE = "HobbsGarage"
const SESSION = "cowboy-session", CACHE = "cowboy-cache", FAIL = "cowboy-login-failed", LOG = "cowboy-battery-log"
export const CACHE_MS = 5 * 60 * 1000
const RETRY_LOGIN_MS = 30 * 60 * 1000, MAX_POINTS = 25000

export const store = () => getStore({ name: "garage", consistency: "strong" })

type Sess = { accessToken: string; uid: string; client: string; expiry: number; bikeId: number | string }
export type Reading = { configured: true; connected: true; fetchedAt: number; km: number | null; battery: number | null; range: number | null; health: number | null; seenAt: string | null }
// one battery log point: [time ms, odometer km, battery %]
export type Point = [number, number, number]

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
  const out = summarise(await r.json())
  await s.setJSON(CACHE, out)
  await logPoint(out)
  return out
}

export const cached = async () => (await store().get(CACHE, { type: "json" })) as Reading | null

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
