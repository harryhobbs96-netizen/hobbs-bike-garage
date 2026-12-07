import type { Config } from "@netlify/functions"
import { register, status } from "../lib/live.ts"

// The Garage iPhone app sends its Live Activity tokens here (POST). GET shows whether pushes are set up,
// without any tokens.
const json = (body: unknown, code = 200) => Response.json(body, { status: code, headers: { "cache-control": "no-store" } })

export default async (req: Request) => {
  if (req.method === "GET") return json(await status())
  let body: unknown = null
  try { body = await req.json() } catch {}
  return (await register(body)) ? json({ ok: true }) : json({ error: "Bad request" }, 400)
}

export const config: Config = { path: "/api/push", method: ["GET", "POST"] }
