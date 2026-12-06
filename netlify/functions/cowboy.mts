import { getStore } from "@netlify/blobs"
import type { Config } from "@netlify/functions"

// Cowboy link for the garage: mileage and battery from Cowboy's app servers.
// Cowboy has no public API. This uses the same unofficial endpoints as the community
// Home Assistant integration (github.com/elsbrock/cowboy-ha), signed in with the owner's
// own account from COWBOY_EMAIL and COWBOY_PASSWORD in the site's environment.
//   GET /api/cowboy  (anyone) -> { configured, connected, km, battery, range, health, seenAt, fetchedAt }
// Only mileage and battery figures leave this function: never location, serial or account details.

const BASE = "https://app-api.cowboy.bike"
const APP_TOKEN = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" // public app header, as in the community integration
const CLIENT_TYPE = "HobbsGarage"
const SESSION = "cowboy-session", CACHE = "cowboy-cache", FAIL = "cowboy-login-failed"
const CACHE_MS = 5 * 60 * 1000, RETRY_LOGIN_MS = 30 * 60 * 1000

const store = () => getStore({ name: "garage", consistency: "strong" })
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } })

type Sess = { accessToken: string; uid: string; client: string; expiry: number; bikeId: number | string }

function sameText(a: string, b: string) {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}
function isEditor(req: Request) {
  const want = Netlify.env.get("GARAGE_PASSCODE") || ""
  const got = (req.headers.get("x-garage-key") || "").trim().toUpperCase()
  return want.length >= 8 && sameText(got, want.trim().toUpperCase())
}

const baseHeaders = { "content-type": "application/json", "X-Cowboy-App-Token": APP_TOKEN, "Client-Type": CLIENT_TYPE }

// Cowboy rotates the session headers on responses: keep whatever comes back
function absorb(s: Sess, r: Response): Sess {
  const h = r.headers
  return {
    ...s,
    accessToken: h.get("Access-Token") || s.accessToken,
    uid: h.get("Uid") || s.uid,
    client: h.get("Client") || s.client,
    expiry: Number(h.get("Expiry")) || s.expiry,
  }
}

class LoginError extends Error {}

async function login(email: string, password: string): Promise<Sess> {
  const r = await fetch(`${BASE}/auth/sign_in`, { method: "POST", headers: baseHeaders, body: JSON.stringify({ email, password }) })
  if (r.status === 401 || r.status === 422) throw new LoginError("Cowboy did not accept the email or password")
  if (!r.ok) throw new Error("Cowboy sign-in " + r.status)
  const body = await r.json()
  const bikeId = body?.data?.bike?.id
  if (bikeId == null) throw new Error("No bike on this Cowboy account")
  return absorb({ accessToken: "", uid: "", client: "", expiry: 0, bikeId }, r)
}

const authHeaders = (s: Sess) => ({ ...baseHeaders, "Access-Token": s.accessToken, Uid: s.uid, Client: s.client })

const num = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : typeof v === "string" && v !== "" && isFinite(+v) ? +v : null)

function summarise(bike: any) {
  const charge = num(bike.battery_state_of_charge)
  const autonomies = Array.isArray(bike.autonomies) ? bike.autonomies : []
  const full = num(autonomies.find((a: any) => a && a.ride_mode === bike.last_ride_mode)?.full_battery_range)
  const now = num(bike.autonomy)
  const fullOrNow = full ?? now
  return {
    km: num(bike.total_distance),
    battery: charge,
    range: charge != null && fullOrNow != null ? Math.round((charge / 100) * fullOrNow) : null,
    health: now != null && full ? Math.round((now / full) * 100) : null,
    seenAt: typeof bike.seen_at === "string" ? bike.seen_at : null,
  }
}

export default async (req: Request) => {
  const email = Netlify.env.get("COWBOY_EMAIL") || "", password = Netlify.env.get("COWBOY_PASSWORD") || ""
  if (!email || !password) return json({ configured: false, connected: false })
  const s = store()
  const url = new URL(req.url)
  const cached = (await s.get(CACHE, { type: "json" })) as any
  const force = url.searchParams.has("fresh") && isEditor(req)
  if (cached && cached.connected && !force && Date.now() - cached.fetchedAt < CACHE_MS) return json(cached)

  const fallback = (error: string) => json(cached ? { ...cached, error } : { configured: true, connected: false, error })

  let sess = (await s.get(SESSION, { type: "json" })) as Sess | null
  const signIn = async () => {
    const failed = (await s.get(FAIL, { type: "json" })) as { at: number } | null
    // after a rejected password, don't keep hammering Cowboy's sign-in
    if (failed && Date.now() - failed.at < RETRY_LOGIN_MS && !force) throw new LoginError("Cowboy did not accept the email or password")
    try { sess = await login(email, password); await s.delete(FAIL) }
    catch (e) { if (e instanceof LoginError) await s.setJSON(FAIL, { at: Date.now() }); throw e }
  }

  try {
    if (!sess || (sess.expiry && sess.expiry * 1000 < Date.now() + 60_000)) await signIn()
    let r = await fetch(`${BASE}/bikes/${sess!.bikeId}`, { headers: authHeaders(sess!) })
    if (r.status === 401) { await signIn(); r = await fetch(`${BASE}/bikes/${sess!.bikeId}`, { headers: authHeaders(sess!) }) }
    if (!r.ok) throw new Error("Cowboy " + r.status)
    sess = absorb(sess!, r)
    await s.setJSON(SESSION, sess)
    const out = { configured: true, connected: true, fetchedAt: Date.now(), ...summarise(await r.json()) }
    await s.setJSON(CACHE, out)
    return json(out)
  } catch (e) {
    return fallback(e instanceof Error ? e.message : "Cowboy is not reachable right now")
  }
}

export const config: Config = { path: "/api/cowboy" }
