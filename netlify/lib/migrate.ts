// The garage's task-list upgrades, run on the server too, so the stored copy (which the app,
// widgets, Siri and alerts read) is current even when nobody has opened the garage unlocked.
// Keep in step with migrate7 to migrate10 in public/index.html.

type Task = { id: string; part: string; name: string; everyKm: number; everyDays: number; lastKm: number; lastDate: string }
type Row = [string, string, string, number, number, string[]]

const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())

const TASKS7: Record<string, Row[]> = {
  canyon: [
    ["t0", "chain", "Clean and lube chain", 300, 14, ["t0", "t5"]],
    ["t1", "chain", "Check chain wear", 1000, 0, ["t1"]],
    ["t2", "chain", "Replace chain", 4000, 0, ["t2", "t3"]],
    ["t8", "brakes", "Check brake pads", 1000, 60, ["t8", "t10"]],
    ["w0", "brakes", "Replace brake pads", 2500, 0, ["w0"]],
    ["t12", "tyres", "Top up sealant", 0, 90, ["t12"]],
    ["t13", "tyres", "Replace tyres", 5000, 0, ["t13"]],
    ["t16", "shift", "Charge Di2 battery", 1000, 60, ["t16"]],
    ["b7", "cockpit", "Bolt check: stem, bars, seatpost, cranks", 0, 180, ["t4", "t18", "t19"]],
    ["a7", "frame", "Yearly service: bleed brakes, hubs, headset, Di2", 0, 365, ["t9", "t15", "t20", "t6", "t7", "t14"]],
  ],
  cowboy: [
    ["t0", "belt", "Check belt tension", 1500, 180, ["t0", "m8"]],
    ["t1", "belt", "Replace belt", 15000, 0, ["t1", "m2", "m3"]],
    ["t7", "pads", "Check brake pads", 1000, 90, ["t7", "m16"]],
    ["w0", "pads", "Replace brake pads", 1500, 0, ["w0"]],
    ["t9", "tyres", "Check tyre pressure", 0, 30, ["t9"]],
    ["t10", "tyres", "Replace tyres", 4000, 0, ["t10"]],
    ["b7", "cockpit", "Bolt check: bars, stem, seatpost, mudguards", 0, 180, ["t13", "t14", "m22", "m23", "t3", "t16"]],
    ["a7", "motor", "Yearly service: bleed brakes, motor, bearings, headset", 0, 365, ["t8", "t4", "m6", "t17", "t2", "t11"]],
  ],
}

function migrate7(s: any) {
  if ((s.v || 1) >= 7) return s
  for (const id in TASKS7) {
    const b = s.bikes?.[id]
    if (!b) continue
    const old: Task[] = b.tasks || []
    b.tasks = TASKS7[id].map(([tid, part, name, ek, ed, from]) => {
      const src = old.filter((t) => from.includes(t.id))
      const lastKm = src.length ? Math.max(...src.map((t) => t.lastKm)) : b.odo
      const lastDate = src.length ? src.map((t) => t.lastDate).sort().pop()! : today()
      return { id: tid, part, name, everyKm: ek, everyDays: ed, lastKm: Math.min(lastKm, b.odo), lastDate }
    })
  }
  s.v = 7
  return s
}

const ORIG8: Record<string, Record<string, string[]>> = {
  canyon: { t2: ["replace chain", "replace cassette"], w0: ["replace brake pads"], t13: ["replace tyres"] },
}

function migrate8(s: any) {
  if ((s.v || 1) >= 8) return s
  for (const id in ORIG8) {
    const b = s.bikes?.[id]
    if (!b) continue
    const done = new Set<string>((b.log || []).map((l: any) => String(l.text || "").toLowerCase()))
    for (const t of b.tasks as Task[]) {
      const names = ORIG8[id][t.id]
      if (names && t.lastKm > 0 && t.lastKm <= 50 && !names.some((n) => done.has(n))) t.lastKm = 0
    }
  }
  s.v = 8
  return s
}

// v9: the Canyon runs inner tubes, so there is no sealant to top up.
function migrate9(s: any) {
  if ((s.v || 1) >= 9) return s
  const c = s.bikes?.canyon
  if (c) c.tasks = (c.tasks as Task[]).filter((t) => !(t.id === "t12" && /sealant/i.test(t.name)))
  s.v = 9
  return s
}

// v10: inner tubes lose air, so the Canyon gets a tyre pressure check every 2 weeks.
function migrate10(s: any) {
  if ((s.v || 1) >= 10) return s
  const c = s.bikes?.canyon
  if (c && !(c.tasks as Task[]).some((t) => t.id === "p10"))
    c.tasks.push({ id: "p10", part: "tyres", name: "Check tyre pressure", everyKm: 0, everyDays: 14, lastKm: c.odo, lastDate: today() })
  s.v = 10
  return s
}

/** Upgrades a stored state that is already at v6 or later. Returns true if it changed. */
export function upgrade(s: any): boolean {
  const v = s?.v || 1
  if (v < 6 || v >= 10) return false
  migrate10(migrate9(migrate8(migrate7(s))))
  return true
}
