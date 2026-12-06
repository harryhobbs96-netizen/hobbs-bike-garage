import { getStore } from "@netlify/blobs"
import type { Config } from "@netlify/functions"

// Strava link for the garage.
//   POST /api/strava/start       (passcode)  -> { url } to Strava's consent page
//   GET  /api/strava/callback    (from Strava) stores the tokens, back to the garage
//   GET  /api/strava/bikes       (anyone)    -> the bikes on the linked Strava account with their total km
//   POST /api/strava/disconnect  (passcode)  revokes the link
// Needs STRAVA_CLIENT_ID and STRAVA_CLIENT_SECRET in the site's environment; tokens never leave this function.

const store = () => getStore({ name: "garage", consistency: "strong" })
const AUTH = "strava-auth", BIKES = "strava-bikes", NONCE = "strava-nonce"
const CACHE_MS = 10 * 60 * 1000

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })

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
const creds = () => ({ id: Netlify.env.get("STRAVA_CLIENT_ID") || "", secret: Netlify.env.get("STRAVA_CLIENT_SECRET") || "" })

type Auth = { access_token: string; refresh_token: string; expires_at: number; athlete?: { id: number; firstname?: string; lastname?: string } }

async function token(params: Record<string, string>) {
  const { id, secret } = creds()
  const r = await fetch("https://www.strava.com/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secret, ...params }),
  })
  if (!r.ok) throw new Error("Strava token " + r.status)
  return r.json()
}

async function freshAuth(): Promise<Auth | null> {
  const s = store()
  const a = (await s.get(AUTH, { type: "json" })) as Auth | null
  if (!a) return null
  if (a.expires_at * 1000 > Date.now() + 60_000) return a
  const t = await token({ grant_type: "refresh_token", refresh_token: a.refresh_token })
  const next: Auth = { ...a, access_token: t.access_token, refresh_token: t.refresh_token, expires_at: t.expires_at }
  await s.setJSON(AUTH, next)
  return next
}

export default async (req: Request) => {
  const url = new URL(req.url)
  const route = url.pathname.replace(/^\/api\/strava\/?/, "")
  const { id, secret } = creds()
  const s = store()

  if (route === "start" && req.method === "POST") {
    if (!isEditor(req)) return json({ error: "Wrong passcode" }, 401)
    if (!id || !secret) return json({ error: "Strava isn't set up on the server yet" }, 503)
    const nonce = crypto.randomUUID()
    await s.setJSON(NONCE, { nonce, at: Date.now() })
    const q = new URLSearchParams({
      client_id: id, response_type: "code", approval_prompt: "auto",
      redirect_uri: `${url.origin}/api/strava/callback`, scope: "read,profile:read_all", state: nonce,
    })
    return json({ url: `https://www.strava.com/oauth/authorize?${q}` })
  }

  if (route === "callback" && req.method === "GET") {
    const back = (msg: string) => Response.redirect(`${url.origin}/?strava=${msg}`, 302)
    const saved = (await s.get(NONCE, { type: "json" })) as { nonce: string; at: number } | null
    const state = url.searchParams.get("state") || "", code = url.searchParams.get("code") || ""
    if (!saved || !sameText(state, saved.nonce) || Date.now() - saved.at > 15 * 60_000) return back("expired")
    await s.delete(NONCE)
    if (url.searchParams.get("error") || !code) return back("cancelled")
    if (!(url.searchParams.get("scope") || "").includes("profile:read_all")) return back("noscope")
    try {
      const t = await token({ code, grant_type: "authorization_code" })
      await s.setJSON(AUTH, { access_token: t.access_token, refresh_token: t.refresh_token, expires_at: t.expires_at, athlete: t.athlete && { id: t.athlete.id, firstname: t.athlete.firstname, lastname: t.athlete.lastname } })
      await s.delete(BIKES)
      return back("connected")
    } catch { return back("failed") }
  }

  if (route === "bikes" && req.method === "GET") {
    const cached = (await s.get(BIKES, { type: "json" })) as any
    const force = url.searchParams.has("fresh") && isEditor(req)
    // the athlete's name is only shown to passcode holders
    const view = (o: any) => (isEditor(req) || !o ? o : { ...o, athlete: undefined })
    if (cached && !force && Date.now() - cached.fetchedAt < CACHE_MS) return json(view(cached))
    let a: Auth | null
    try { a = await freshAuth() } catch { return json(view(cached) || { connected: true, error: "Couldn't refresh the Strava link" }) }
    if (!a) return json({ connected: false, configured: !!(id && secret) })
    const r = await fetch("https://www.strava.com/api/v3/athlete", { headers: { authorization: `Bearer ${a.access_token}` } })
    if (r.status === 401) return json({ connected: false, configured: true, error: "Strava link expired, connect again" })
    if (!r.ok) return json(view(cached) || { connected: true, error: "Strava " + r.status })
    const me = await r.json()
    const out = {
      connected: true, fetchedAt: Date.now(),
      athlete: [me.firstname, me.lastname].filter(Boolean).join(" "),
      bikes: (me.bikes || []).map((b: any) => ({ id: b.id, name: b.nickname || b.name, km: Math.round((b.distance || 0) / 100) / 10, primary: !!b.primary, retired: !!b.retired })),
    }
    await s.setJSON(BIKES, out)
    return json(view(out))
  }

  if (route === "disconnect" && req.method === "POST") {
    if (!isEditor(req)) return json({ error: "Wrong passcode" }, 401)
    const a = (await s.get(AUTH, { type: "json" })) as Auth | null
    if (a) { try { await fetch("https://www.strava.com/oauth/deauthorize", { method: "POST", headers: { authorization: `Bearer ${a.access_token}` } }) } catch {} }
    await s.delete(AUTH); await s.delete(BIKES)
    return json({ connected: false })
  }

  return json({ error: "Not found" }, 404)
}

export const config: Config = { path: "/api/strava/*" }
