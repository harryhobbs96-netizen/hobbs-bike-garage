import type { Config } from "@netlify/functions"
import { CACHE_MS, cached, creds, readBike } from "../lib/cowboy.ts"

// Every 10 minutes: read the Cowboy so the battery log keeps filling while nobody has the garage open.
export default async () => {
  const { email, password } = creds()
  if (!email || !password) return
  const last = await cached()
  if (last && Date.now() - last.fetchedAt < CACHE_MS) return
  try { await readBike() } catch {}
}

export const config: Config = { schedule: "*/10 * * * *" }
