import type { Config } from "@netlify/functions"
import { CACHE_MS, cached, creds, readBike } from "../lib/cowboy.ts"
import { tick } from "../lib/live.ts"

// Every 10 minutes: read the Cowboy so the battery log keeps filling while nobody has the garage open,
// then start, update or end the iPhone's Live Activities (morning charging reminder, low battery).
export default async () => {
  const { email, password } = creds()
  if (!email || !password) return
  const last = await cached()
  let reading = last
  if (!last || Date.now() - last.fetchedAt >= CACHE_MS) {
    try { reading = await readBike() } catch {}
  }
  try { await tick(reading) } catch (e) { console.warn("live", e) }
}

export const config: Config = { schedule: "*/10 * * * *" }
