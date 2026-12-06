import type { Config } from "@netlify/functions"
import { CACHE_MS, cached, creds, readBike, readLog } from "../lib/cowboy.ts"

// GET /api/cowboy        (anyone) -> latest mileage and battery
// GET /api/cowboy?log=1  (anyone) -> battery log points [time, km, %]; times only to the day unless unlocked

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
    const pts = await readLog()
    const ed = isEditor(req)
    return json({ pts: ed ? pts : pts.map(([t, k, p]) => [Math.floor(t / 864e5) * 864e5, k, p]) })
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

export const config: Config = { path: "/api/cowboy" }
