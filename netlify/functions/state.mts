import { getStore } from "@netlify/blobs"
import type { Config } from "@netlify/functions"
import seed from "./seed.json"
import { upgrade } from "../lib/migrate"

// The garage lives in one private blob. Anyone can read a copy without serial numbers;
// reading the full copy or saving needs the GARAGE_PASSCODE environment variable.
const PRIVATE = new Set(["Serial no.", "Bought"])
const KEY = "state"

const store = () => getStore({ name: "garage", consistency: "strong" })

function strip(state: any) {
  const s = JSON.parse(JSON.stringify(state))
  for (const b of Object.values<any>(s.bikes || {})) {
    b.details = (b.details || []).map(([k, v]: [string, string]) => (PRIVATE.has(k) ? [k, ""] : [k, v]))
  }
  return s
}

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

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } })

export default async (req: Request) => {
  const sentKey = !!req.headers.get("x-garage-key")
  const editor = isEditor(req)

  if (req.method === "GET") {
    if (sentKey && !editor) return json({ error: "Wrong passcode" }, 401)
    const rec = (await store().get(KEY, { type: "json" })) as { state: any; updatedAt: string } | null
    let current = rec ?? { state: seed, updatedAt: "2026-12-04T00:00:00.000Z" }
    // Bring an older stored copy up to the current task lists, and keep it, so the widgets see them too.
    if (rec && upgrade(rec.state)) {
      current = { state: rec.state, updatedAt: new Date().toISOString() }
      await store().setJSON(KEY, current)
    }
    return json({ state: editor ? current.state : strip(current.state), updatedAt: current.updatedAt, editor })
  }

  if (req.method === "PUT") {
    if (!editor) return json({ error: "Wrong passcode" }, 401)
    let body: any
    try { body = await req.json() } catch { return json({ error: "Body must be JSON" }, 400) }
    const state = body && body.state
    if (!state || typeof state !== "object" || !state.bikes || typeof state.bikes !== "object") return json({ error: "Missing state.bikes" }, 400)
    upgrade(state) // a page still on an old cached version can't put the old task lists back
    const text = JSON.stringify(state)
    if (text.length > 2_000_000) return json({ error: "State too large" }, 413)
    const updatedAt = new Date().toISOString()
    await store().setJSON(KEY, { state, updatedAt })
    return json({ updatedAt })
  }

  return json({ error: "Method not allowed" }, 405)
}

export const config: Config = { path: "/api/state", method: ["GET", "PUT"] }
