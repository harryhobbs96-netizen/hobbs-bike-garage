import type { Config } from "@netlify/functions"
import { CACHE_MS, cached, creds, readBike, readLog, readTrips } from "../lib/cowboy.ts"

// GET /api/cowboy        (anyone) -> latest mileage and battery
// GET /api/cowboy?log=1  (anyone) -> battery log points [time, km, %] and Cowboy's trips;
//                                    times only to the day unless unlocked

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } })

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

export default async (req: Request) => {
  const { email, password } = creds()
  if (!email || !password) return json({ configured: false, connected: false })
  const url = new URL(req.url)
  if (url.searchParams.has("log")) {
    const [pts, trips] = await Promise.all([readLog(), readTrips()])
    if (isEditor(req)) return json({ pts, trips: withBattery(trips, pts) })
    // visitors get the same maths, worked out here, with times cut to the day
    const day = (t: number) => Math.floor(t / 864e5) * 864e5
    return json({ pts: pts.map(([t, k, p]) => [day(t), k, p]), trips: withBattery(trips, pts).map(t => ({ ...t, s: day(t.s), e: day(t.e) })) })
  }
  const last = await cached()
  const force = url.searchParams.has("fresh") && isEditor(req)
  if (last && last.connected && !force && Date.now() - last.fetchedAt < CACHE_MS) return json(last)
  try { return json(await readBike(force)) }
  catch (e) {
    const error = e instanceof Error ? e.message : "Cowboy is not reachable right now"
    return json(last ? { ...last, error } : { configured: true, connected: false, error })
  }
}

// battery at each end of a trip: Cowboy's own figure if it sends one, else the logged reading
// just before the start and just after the end, as long as no other trip sits in between
type T = { id: string; s: number; e: number; km: number; b0: number | null; b1: number | null }
function withBattery(trips: T[], pts: [number, number, number][]) {
  return trips.map((t, i) => {
    const prevEnd = i ? trips[i - 1].e : -Infinity, nextStart = i < trips.length - 1 ? trips[i + 1].s : Infinity
    let b0 = t.b0, b1 = t.b1
    if (b0 == null) { const p = [...pts].reverse().find(q => q[0] <= t.s + 60e3); if (p && p[0] >= prevEnd - 60e3) b0 = p[2] }
    if (b1 == null) { const p = pts.find(q => q[0] >= t.e - 60e3); if (p && p[0] <= nextStart + 60e3) b1 = p[2] }
    return { ...t, b0, b1 }
  })
}

export const config: Config = { path: "/api/cowboy" }
