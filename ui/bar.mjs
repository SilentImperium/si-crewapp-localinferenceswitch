// SI Local Inference Switch — persistent bottom bar ("show everywhere" mode).
//
// Plain-DOM ES module (no React, no build step). When its flag is on it
// mounts a full-width bar on document.body, pinned to the bottom of the
// viewport. The Kiro Crew dashboard is a single-page app, so a node outside
// the React tree survives every route change — the bar is visible on all
// pages, not just the app's.
//
// The bar occupies its OWN block: it is a position:fixed element, so the
// dashboard lays out as if it weren't there — reserve() reclaims the bar's
// band by padding the app shell (and any other scroller that dips under the
// bar) down by the overlap, so the UI is pushed up above the bar instead of
// being overlaid by it. A terminal's prompt line, a chat composer, log
// panels: their bottom edge always ends above the bar.
//
// Two load paths, same URL, so the module evaluates once per page load
// (ES module singleton) no matter which hits first:
//   1. `import "./bar.mjs"` from index.mjs / panel.mjs — the app page's
//      "everywhere" toggle flips the flag.
//   2. scripts/persistent-bar.user.js injects
//      <script type="module" src="/apps/si-crewapp-localinferenceswitch/ui/bar.mjs">
//      on full page loads (closes the reload gap: the app bundles only load
//      when the app page or side panel is opened).
//
// On/off state: localStorage "zli.persistBar" === "1" (shared with the app
// page). The "zli.*" keys are deliberately stable across app renames so a
// user's saved bar preference survives. Changes propagate via the
// "zli:persist-flag" CustomEvent (same tab),
// the "storage" event (other tabs), and a 1 s poll as a backstop.
//
// Data: GET /api/state + GET /api/metrics (the ninfer dashboard data) every
// 2.5 s — the same gateway-proxy routes the app page uses, with the dashboard
// session cookie. The bar is a compact health dashboard (status, decode speed,
// VRAM, uptime, requests) rather than raw log lines; the full process log
// lives in the Ninfer Log side panel and the app page's Live output.

import {
  getState,
  getMetrics,
  fmtDur,
  fmtBytes,
  fmtNum,
  fmtPct,
  fmtTps,
} from "./lib.mjs"

const FLAG_KEY = "zli.persistBar"
const FLAG_EVENT = "zli:persist-flag"
const BAR_ID = "zli-pbar"
const APP_ROUTE = "/apps/si-crewapp-localinferenceswitch"
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"

let root = null // <div id="zli-pbar">
let els = null // { dot, status, model, decode, vram, proc, req }
let pollTimer = null
let stateCache = null
let metricsCache = null
let apiDown = false
let mounted = false
let padStore = new Map() // node -> its inline paddingBottom before we padded
let domObserver = null
let reserveTimer = null
// Pac-Man "eating tokens" gag (right side of the bar). The rAF loop always runs
// while mounted; it reads pacTarget (set from the latest metrics) to decide
// whether Pac-Man is chomping a stream of token-dots (processing) or sitting
// idle. pacPhase drives the chomp; pacTokens is the current dot stream.
let pacRaf = null
let pacPhase = 0
let pacLast = 0
let pacTokens = null
let pacFlash = 0
let pacEaten = 0 // running count; every 8th respawn becomes a power pellet
let pacPower = 0 // ms left in "power mode" after eating a pellet
let pacOneup = 0 // ms left to show the 1UP popup
const pacTarget = { active: false, speed: 0 }

function flagOn() {
  try {
    return window.localStorage.getItem(FLAG_KEY) === "1"
  } catch {
    return false
  }
}

function el(tag, style, text) {
  const n = document.createElement(tag)
  if (style) Object.assign(n.style, style)
  if (text != null) n.textContent = text
  return n
}

// Neon ghost button (matches the AIDLC theme the app page uses).
const BTN = {
  background: "rgba(34,211,238,.04)",
  color: "#a5f3fc",
  border: "1px solid rgba(34,211,238,.35)",
  padding: "3px 10px",
  borderRadius: "6px",
  cursor: "pointer",
  fontSize: "11px",
  fontFamily: MONO,
}

// A compact stat chip: a dimmed uppercase label + a bright value, hidden
// wholesale when there's nothing to show. Carries its detail in the `title`.
function makeChip(label) {
  const c = el("span", {
    whiteSpace: "nowrap",
    display: "inline-flex",
    alignItems: "baseline",
    gap: "5px",
    // Clip inside the chip's own box when the row runs out of space, so the
    // value ellipsizes instead of spilling over a neighbouring chip (the
    // "text over text" fix from the previous bar revision).
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
  })
  c.appendChild(
    el(
      "span",
      {
        color: "#8fb8c9",
        fontSize: "10px",
        textTransform: "uppercase",
        letterSpacing: ".08em",
      },
      label + ":"
    )
  )
  const v = el("span", {
    color: "#d6fbff",
    textShadow: "0 0 6px rgba(34,211,238,.45)",
    fontSize: "12px",
    fontWeight: 700,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
  })
  c.appendChild(v)
  return { el: c, value: v }
}

function setChip(c, value, title) {
  if (value == null || value === "") {
    c.el.style.display = "none"
    c.el.removeAttribute("title")
    return
  }
  c.el.style.display = ""
  c.value.textContent = value
  c.el.title = title || ""
}

// A tiny live sparkline of the decode-throughput history, drawn on the bar's
// canvas. A cyan line + soft fill + a bright "now" dot; the whole thing takes
// on the status tone so a red/amber state reads in the chart too.
function drawSparkline(canvas, history, tone) {
  const ctx = canvas.getContext("2d")
  const w = canvas.width
  const h = canvas.height
  ctx.clearRect(0, 0, w, h)

  // faint baseline grid
  ctx.strokeStyle = "rgba(34,211,238,.12)"
  ctx.lineWidth = 1
  for (let gy = 0; gy < h; gy += 6) {
    ctx.beginPath()
    ctx.moveTo(0, gy + 0.5)
    ctx.lineTo(w, gy + 0.5)
    ctx.stroke()
  }

  // history is a list of [ts, decode_tps, total_tps]; pull the decode value.
  const raw = Array.isArray(history) ? history : []
  const pts = raw
    .map((e) => (Array.isArray(e) ? e[1] : e))
    .filter((n) => n != null && isFinite(n))
  if (pts.length < 2) {
    ctx.fillStyle = "rgba(148,163,184,.55)"
    ctx.font = "9px " + (MONO || "monospace")
    ctx.textBaseline = "middle"
    ctx.fillText(pts.length === 1 ? "warming up…" : "no data", 6, h / 2)
    return
  }
  // keep the last N points that fit the width (each point = 1px column)
  const N = 40
  const data = pts.slice(-N)
  const max = Math.max(...data, 1)
  const pad = 3
  const step = (w - 2) / (N - 1)
  const x0 = w - data.length * step
  const yFor = (v) => pad + (h - 2 * pad) * (1 - v / max)

  // filled area
  const grad = ctx.createLinearGradient(0, 0, 0, h)
  grad.addColorStop(0, tone + "55")
  grad.addColorStop(1, tone + "05")
  ctx.beginPath()
  ctx.moveTo(x0, h - pad)
  data.forEach((v, i) => ctx.lineTo(x0 + i * step, yFor(v)))
  ctx.lineTo(x0 + (data.length - 1) * step, h - pad)
  ctx.closePath()
  ctx.fillStyle = grad
  ctx.fill()

  // line
  ctx.beginPath()
  data.forEach((v, i) => (i === 0 ? ctx.moveTo(x0 + i * step, yFor(v)) : ctx.lineTo(x0 + i * step, yFor(v))))
  ctx.lineWidth = 1.5
  ctx.strokeStyle = tone
  ctx.shadowColor = tone
  ctx.shadowBlur = 5
  ctx.stroke()
  ctx.shadowBlur = 0

  // "now" dot on the latest point
  const lx = x0 + (data.length - 1) * step
  const ly = yFor(data[data.length - 1])
  ctx.beginPath()
  ctx.arc(lx, ly, 2.5, 0, Math.PI * 2)
  ctx.fillStyle = "#eafcff"
  ctx.shadowColor = tone
  ctx.shadowBlur = 6
  ctx.fill()
  ctx.shadowBlur = 0
}

// --- Pac-Man gag -----------------------------------------------------------
// A little Pac-Man on the right of the bar chomps a stream of "token" dots
// while the model is actively generating (requests.running / waiting > 0).
// The chomp + flow speed scale with the live decode rate, so a fast model
// gobbles tokens faster. Idle -> a dim, closed-mouth Pac-Man and no tokens.
function drawPac(canvas, now) {
  const ctx = canvas.getContext("2d")
  const w = canvas.width
  const h = canvas.height
  const dt = pacLast ? Math.min(64, now - pacLast) : 16
  pacLast = now
  const active = pacTarget.active
  const speed = pacTarget.speed

  // chomp + flow track the live decode rate with a low floor, so sub-~10 t/s
  // clearly crawls and only ramps up as the model gets fast (p hits 1 at ~40 t/s)
  const p = Math.min(1, speed / 40)
  // chomp stays slow + readable: ~1 s per chomp at low speed, ~0.4 s at full
  const chompRate = active ? 0.003 + 0.005 * p : 0.002
  pacPhase += dt * chompRate

  ctx.clearRect(0, 0, w, h)

  // token stream: dots flow left -> right into Pac-Man's mouth; every 100th
  // respawn is a bigger, pulsing POWER PELLET that triggers a power mode.
  const cy = h / 2
  const cx = w - 15 // pac-man centre
  const r = 7
  const eatX = cx - r + 2
  if (!pacTokens)
    pacTokens = [0, 1, 2].map((i) => ({ x: 4 + i * 26, pellet: false }))
  const power = pacPower > 0
  const flow = active ? (0.006 + 0.1 * p) * (power ? 1.5 : 1) : 0
  for (const tk of pacTokens) {
    tk.x += flow * dt
    if (tk.x >= eatX) {
      pacEaten++
      tk.x = 2 // eaten -> respawn at the left edge
      tk.pellet = pacEaten % 100 === 0
      pacFlash = 6
      if (tk.pellet) {
        pacPower = 3000 // power mode for 3 s
        pacOneup = 1200 // show the 1UP pop for a moment
      }
    }
  }
  pacFlash = Math.max(0, pacFlash - dt * 0.06)
  pacPower = Math.max(0, pacPower - dt)
  pacOneup = Math.max(0, pacOneup - dt)

  for (const tk of pacTokens) {
    const inView = tk.x > 1 && tk.x < eatX
    if (!inView && !active) continue
    if (tk.pellet) {
      // a distinct red cherry (bigger + a little stem) so it's obvious as it
      // travels in to be eaten
      const pulse = 4.2 + Math.sin(now * 0.008) * 0.7
      ctx.shadowColor = "#ff2d55"
      ctx.shadowBlur = 12
      ctx.beginPath()
      ctx.arc(tk.x, cy, pulse, 0, Math.PI * 2)
      ctx.fillStyle = "#ff2d55"
      ctx.fill()
      ctx.shadowBlur = 0
      ctx.strokeStyle = "#3ddc84"
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(tk.x, cy - pulse)
      ctx.lineTo(tk.x + 2.5, cy - pulse - 3.5)
      ctx.stroke()
    } else {
      ctx.beginPath()
      ctx.arc(tk.x, cy, power ? 2.8 : 2.2, 0, Math.PI * 2)
      ctx.fillStyle = power ? "#fff3a0" : active ? "#7dfff0" : "rgba(125,255,240,.35)"
      ctx.shadowColor = "#22d3ee"
      ctx.shadowBlur = active ? 6 : 0
      ctx.fill()
    }
  }
  ctx.shadowBlur = 0

  // Pac-Man: left-facing mouth (toward the incoming dots). In power mode he
  // swells bigger (a soft pulse) for the 3 s after a power cherry - no colour
  // strobe.
  const open = active
    ? 0.18 + 0.62 * Math.abs(Math.sin(pacPhase)) + 0.3 * (pacFlash / 6)
    : 0.1
  const rr = power ? r * (1.4 + 0.1 * Math.sin(now * 0.012)) : r
  const body = active ? "#ffe23d" : "rgba(255,226,61,.5)"
  ctx.beginPath()
  ctx.moveTo(cx, cy)
  ctx.arc(cx, cy, rr, Math.PI + open, Math.PI - open)
  ctx.closePath()
  ctx.fillStyle = body
  ctx.shadowColor = "#ffe23d"
  ctx.shadowBlur = active ? (power ? 10 : 7) : 0
  ctx.fill()
  ctx.shadowBlur = 0

  // eye (front = left, since he faces left)
  ctx.beginPath()
  ctx.arc(cx - 2, cy - 3, 1.3, 0, Math.PI * 2)
  ctx.fillStyle = "#1a1030"
  ctx.fill()

  // "1UP" pop when a power pellet is eaten
  if (pacOneup > 0) {
    ctx.font = "bold 9px " + (MONO || "monospace")
    ctx.textAlign = "right"
    ctx.fillStyle = `rgba(255,226,61,${Math.min(1, pacOneup / 600)})`
    ctx.shadowColor = "#ffe23d"
    ctx.shadowBlur = 6
    ctx.fillText("1UP", w - 2, 8)
    ctx.shadowBlur = 0
    ctx.textAlign = "left"
  }
}

function pacLoop(now) {
  if (els && els.pac) drawPac(els.pac, now)
  pacRaf = requestAnimationFrame(pacLoop)
}

function startPac() {
  if (pacRaf) return
  pacLast = 0
  pacRaf = requestAnimationFrame(pacLoop)
}

function stopPac() {
  if (pacRaf) cancelAnimationFrame(pacRaf)
  pacRaf = null
}

// The bar is a plain-DOM module (it can load standalone via the userscript
// path), so its animation keyframes are injected as a tiny <style> tag.
// Scoped `zli-bar-*` names, reduced-motion respected.
function ensureBarStyles() {
  if (document.getElementById("zli-pbar-style")) return
  const s = document.createElement("style")
  s.id = "zli-pbar-style"
  s.textContent =
    "@keyframes zli-bar-dot-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.45)}}" +
    ".zli-bar-dot-pulse{animation:zli-bar-dot-pulse 1.6s ease-in-out infinite}" +
    "@keyframes zli-bar-bg{0%{background-position:0% 50%}50%{background-position:100% 50%}100%{background-position:0% 50%}}" +
    ".zli-bar-bg{animation:zli-bar-bg 16s ease-in-out infinite}" +
    "@keyframes zli-bar-scan{0%{transform:translateY(0)}100%{transform:translateY(3px)}}" +
    ".zli-bar-scan{animation:zli-bar-scan .8s linear infinite}" +
    "@media (prefers-reduced-motion:reduce){.zli-bar-dot-pulse,.zli-bar-bg,.zli-bar-scan{animation:none!important}}"
  document.head.appendChild(s)
}

function makeBar() {
  ensureBarStyles()
  root = el(
    "div",
    {
      position: "fixed",
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: 2147483000,
      display: "flex",
      alignItems: "center",
      gap: "10px",
      padding: "8px 14px",
      backgroundImage:
        "linear-gradient(90deg, rgba(4,8,20,.97), rgba(24,10,46,.95) 35%, rgba(4,18,30,.95) 65%, rgba(4,8,20,.97))",
      backgroundSize: "300% 100%",
      borderTop: "1px solid rgba(34,211,238,.4)",
      boxShadow: "0 -8px 30px rgba(168,85,247,.22), 0 -2px 12px rgba(34,211,238,.18)",
      fontFamily: MONO,
      fontSize: "12px",
      color: "#94a3b8",
      boxSizing: "border-box",
      overflow: "hidden",
    }
  )
  root.id = BAR_ID
  root.className = "zli-bar-bg"

  // retro CRT scanlines over the whole bar (purely decorative)
  const scanlines = el("div", {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    pointerEvents: "none",
    zIndex: 2,
    opacity: ".5",
    background:
      "repeating-linear-gradient(0deg, rgba(0,0,0,0) 0px, rgba(0,0,0,0) 2px, rgba(120,220,255,.05) 2px, rgba(120,220,255,.05) 3px)",
  })
  scanlines.className = "zli-bar-scan"
  root.appendChild(scanlines)

  // neon top line (the AIDLC cards' signature gradient edge)
  root.appendChild(
    el("div", {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: "2px",
      background: "linear-gradient(90deg, transparent, #22d3ee 30%, #a855f7 70%, transparent)",
      boxShadow: "0 0 14px rgba(34,211,238,.8)",
      pointerEvents: "none",
      zIndex: 1,
    })
  )

  els = {
    dot: el("span", {
      width: "9px",
      height: "9px",
      borderRadius: "50%",
      background: "#6b7280",
      boxShadow: "0 0 7px #6b7280cc, 0 0 16px #6b728055",
      display: "inline-block",
      flexShrink: 0,
    }),
    status: el("span", {
      fontWeight: 700,
      whiteSpace: "nowrap",
      color: "#e2e8f0",
      letterSpacing: ".04em",
      minWidth: 0,
      overflow: "hidden",
      textOverflow: "ellipsis",
    }, "…"),
    spark: el("canvas", {
      width: 132,
      height: 24,
      flexShrink: 0,
      opacity: ".95",
      borderRadius: "4px",
      background: "rgba(34,211,238,.06)",
      border: "1px solid rgba(34,211,238,.18)",
    }),
    model: makeChip("model"),
    decode: makeChip("decode"),
    vram: makeChip("vram"),
    proc: makeChip("up"),
    req: makeChip("req"),
    pac: el("canvas", {
      flexShrink: 0,
      borderRadius: "4px",
      background: "rgba(0,0,0,.25)",
      border: "1px solid rgba(255,226,61,.22)",
      opacity: ".95",
    }),
  }

  const openBtn = el("button", { ...BTN }, "Open app")
  openBtn.title = "Open the SI Local Inference Switch page"
  openBtn.addEventListener("click", () => {
    window.location.assign(APP_ROUTE)
  })

  const hideBtn = el("button", { ...BTN }, "Hide")
  hideBtn.title =
    "Turn the persistent bar off (the app page's 'everywhere' toggle turns it back on)"
  hideBtn.addEventListener("click", () => setFlag(false))

  root.appendChild(els.dot)
  root.appendChild(els.status)
  // match the CSS box (132x24) so the sparkline renders 1:1, not scaled
  els.spark.width = 132
  els.spark.height = 24
  root.appendChild(els.spark)
  root.appendChild(els.model.el)
  root.appendChild(els.decode.el)
  root.appendChild(els.vram.el)
  root.appendChild(els.proc.el)
  root.appendChild(els.req.el)
  // flexible spacer: pushes Pac-Man + the buttons to the far right, leaving the
  // middle gap
  root.appendChild(el("div", { flex: "1 1 0", minWidth: "8px" }))
  // match the CSS box (96x24) so Pac-Man renders 1:1, not scaled
  els.pac.width = 96
  els.pac.height = 24
  root.appendChild(els.pac)
  root.appendChild(openBtn)
  root.appendChild(hideBtn)
}

// --- reserving the bar's band ("its own block") ----------------------------
// The bar is position:fixed, so the dashboard lays out as if the bar weren't
// there and the bar floats over whatever sits at the bottom of the viewport.
// reserve() reclaims the bar's band from the layout so the UI is pushed up
// above the bar instead of being overlaid by it:
//   * the dashboard's app shell — the topmost full-viewport box that clips its
//     own content (the overflow-hidden h-dvh root, NOT the bare #root wrapper
//     above it) — gets padding-bottom = the bar's height, so the whole UI
//     re-lays-out in the space above the bar;
//   * every other element that actually scrolls (overflow-y auto|scroll with
//     overflowing content) gets padding-bottom = how far its box dips under
//     the bar, so its scrollable content — a terminal's prompt line, chat
//     history, logs — ends above the bar. Elements inside the padded shell
//     already end at the bar's top edge, so their overlap is 0 and they get
//     nothing: each node is padded by exactly the amount it is covered.
// Pads are per-node inline styles, saved and restored on unmount.

function onResize() {
  scheduleReserve()
}

function scheduleReserve() {
  if (reserveTimer) clearTimeout(reserveTimer)
  reserveTimer = setTimeout(() => {
    reserveTimer = null
    reserve()
  }, 150)
}

function clearAllPads() {
  for (const [node, prev] of padStore) {
    node.style.paddingBottom = prev
    node.removeAttribute("data-zli-reserve")
  }
  padStore.clear()
}

function applyPad(node, px) {
  const key = String(px)
  if (node.getAttribute("data-zli-reserve") === key) return
  if (!padStore.has(node)) padStore.set(node, node.style.paddingBottom)
  node.style.paddingBottom = px + "px"
  node.setAttribute("data-zli-reserve", key)
}

// The app shell is the TOPMOST element under #root that spans the viewport and
// clips its own content (computed overflow other than `visible`). On this
// dashboard that is the `h-dvh overflow-hidden flex flex-col` box — i.e.
// height:100dvh + box-sizing:border-box — inside which the whole UI is laid out.
// We must pad THAT box's bottom, not the largest child of <body> (#root): #root
// is a plain `height:100%` wrapper, and its inner shell is sized with a VIEWPORT
// unit (100dvh) rather than a percentage of #root, so padding #root changes none
// of the shell's height and the bar keeps floating over the bottom of the UI.
function findShell() {
  const vpH = window.innerHeight
  const vpW = window.innerWidth
  if (vpH <= 0) return null
  const start = document.getElementById("root") || document.body
  if (!start) return null
  let found = null
  const walk = (node) => {
    if (found || !node || node.nodeType !== Node.ELEMENT_NODE || node === root) return
    const r = node.getBoundingClientRect()
    if (r.width < vpW * 0.5) return
    if (r.height < vpH * 0.9) return
    if (r.top > 8 || r.bottom < vpH - 2) return
    const cs = getComputedStyle(node)
    if (cs.boxSizing !== "border-box") return
    if (cs.overflowY === "visible" && cs.overflowX === "visible") return
    found = node // topmost full-viewport box that clips its content = the shell
  }
  const visit = (node) => {
    walk(node)
    if (found) return
    for (const child of node.children) {
      visit(child)
      if (found) return
    }
  }
  visit(start)
  return found
}

// Fallback if the shell can't be recognised: the largest child of <body> (the
// original heuristic). Harmless best-effort pad if the layout ever changes.
function findFallbackShell() {
  let best = null
  let bestArea = 0
  for (const node of document.body.children) {
    if (node === root || node.nodeType !== Node.ELEMENT_NODE) continue
    const r = node.getBoundingClientRect()
    const area = r.width * r.height
    if (area > bestArea) {
      bestArea = area
      best = node
    }
  }
  return best
}

function reserve() {
  if (!mounted || !root) return
  clearAllPads()
  const band = root.getBoundingClientRect()
  if (band.height <= 0) return

  // 1) the app shell (the topmost full-viewport box that clips its content).
  //    Its box reaches the bottom of the viewport, so its overlap with the bar's
  //    band is the bar's height: padding it shrinks the shell's content box by
  //    exactly that, pushing the whole layout — including the composer pinned to
  //    the column's bottom edge — up above the bar.
  const shell = findShell() || findFallbackShell()
  if (shell) {
    const overlap = Math.ceil(shell.getBoundingClientRect().bottom - band.top)
    if (overlap > 0) applyPad(shell, overlap)
  }

  // 2) everything else that actually scrolls and dips under the bar.
  const all = document.querySelectorAll("body *")
  for (const node of all) {
    if (node === shell || root.contains(node)) continue
    if (node.scrollHeight <= node.clientHeight + 4) continue
    const oy = getComputedStyle(node).overflowY
    if (oy !== "auto" && oy !== "scroll") continue
    const overlap = Math.ceil(node.getBoundingClientRect().bottom - band.top)
    if (overlap > 0) applyPad(node, overlap)
  }
}

function setFlag(v) {
  try {
    window.localStorage.setItem(FLAG_KEY, v ? "1" : "0")
  } catch {
    /* storage unavailable */
  }
  try {
    window.dispatchEvent(new CustomEvent(FLAG_EVENT))
  } catch {
    /* ignore */
  }
  sync()
}

function render() {
  if (!root || !els) return
  const proc = (stateCache && stateCache.process) || { running: false }
  const uptime =
    proc.running && proc.started_at && stateCache && stateCache.now
      ? stateCache.now - proc.started_at
      : 0
  const m = metricsCache

  // --- status -------------------------------------------------------------
  let status, tone, pulse = false, statusTip
  if (apiDown) {
    status = "backend offline"
    tone = "#f87171"
    statusTip = "can't reach the app backend — is the app enabled in Kiro Crew?"
  } else if (m && m.ok === false) {
    status = "ninfer offline"
    tone = "#fbbf24"
    statusTip = m.reason || "service unreachable"
  } else if (!proc.running) {
    status = "idle"
    tone = "#6b7280"
    statusTip = "no process running"
  } else {
    status = proc.attached === false ? "available · outside" : "available"
    tone = "#34d399"
    pulse = true
    statusTip = `${proc.profile_name || "process"} · pid ${proc.pid}`
  }

  els.dot.style.background = tone
  els.dot.style.boxShadow = `0 0 7px ${tone}cc, 0 0 16px ${tone}55`
  // live dot pulses while a managed process is running (static otherwise)
  els.dot.classList.toggle("zli-bar-dot-pulse", pulse)
  els.status.textContent = status
  els.status.title = statusTip
  els.status.style.color = tone
  els.status.style.textShadow = `0 0 8px ${tone}88`
  root.style.borderTopColor = pulse ? "rgba(52,211,153,.5)" : "rgba(34,211,238,.35)"

  // live decode-throughput sparkline (coloured by the current status tone)
  drawSparkline(els.spark, (m && m.throughput && m.throughput.history) || [], tone)

  // --- stat chips ---------------------------------------------------------
  // When the backend (or the ninfer service) is down there's no live data:
  // show only what state still tells us (a managed pid, if any) and drop the
  // service-backed chips.
  if (apiDown || (m && m.ok === false)) {
    setChip(els.model, null)
    setChip(els.decode, null)
    setChip(els.vram, null)
    setChip(els.req, null)
    setChip(els.proc, proc.running ? `pid ${proc.pid}` : null, statusTip)
    pacTarget.active = false
    pacTarget.speed = 0
    return
  }

  // model
  const model = (m && m.model && m.model.name) || ""
  setChip(els.model, model || null, model)

  // decode speed — current decode tok/s (falls back to the EMA average); the
  // tooltip carries avg, lifetime average and lifetime peak.
  const t = m && m.throughput
  if (t) {
    const cur = t.decode_tps != null ? t.decode_tps : t.decode_tps_avg
    const f = (x) => (x == null ? "—" : fmtTps(x))
    const lt = m.lifetime || {}
    if (cur != null) {
      setChip(
        els.decode,
        `${fmtTps(cur)} t/s`,
        `decode now ${f(t.decode_tps)} · avg ${f(t.decode_tps_avg)} · lifetime avg ${f(
          lt.avg_decode_tps
        )} · peak ${f(lt.max_decode_tps)} t/s`
      )
    } else setChip(els.decode, null)
  } else setChip(els.decode, null)

  // VRAM utilization
  const dev = m && m.memory && m.memory.device
  if (dev && dev.utilization != null) {
    setChip(
      els.vram,
      fmtPct(dev.utilization),
      `VRAM ${fmtBytes(dev.allocated)} / ${fmtBytes(dev.budget)} (weights ${fmtBytes(
        dev.weights
      )}, KV ${fmtBytes(dev.kv)})`
    )
  } else setChip(els.vram, null)

  // uptime + pid
  if (proc.running) {
    setChip(
      els.proc,
      `${fmtDur(uptime)} · pid ${proc.pid}`,
      `${proc.profile_name || "process"} · running`
    )
  } else setChip(els.proc, null)

  // request outcomes
  const r = m && m.requests
  if (r && (r.completed != null || r.failed != null)) {
    const ttft = r.ttft_s != null ? ` · avg TTFT ${r.ttft_s}s` : ""
    setChip(
      els.req,
      `✓ ${fmtNum(r.completed || 0)} · ✗ ${fmtNum(r.failed || 0)}`,
      `completed ${fmtNum(r.completed || 0)} · failed ${fmtNum(r.failed || 0)} · cancelled ${fmtNum(
        r.cancelled || 0
      )} · rejected ${fmtNum(r.rejected || 0)}${ttft}`
    )
  } else setChip(els.req, null)

  // drive the Pac-Man gag: chomp tokens while requests are running/waiting,
  // at a pace that tracks the live decode rate.
  pacTarget.active = !!(r && (r.running > 0 || r.waiting > 0))
  pacTarget.speed = (t && (t.decode_tps != null ? t.decode_tps : t.decode_tps_avg)) || 0
}

async function pollState() {
  // state and metrics share the backend; fetch them together so one round
  // trip's worth of latency drives both the bar text and the metrics chip.
  const [stateRes, metricsRes] = await Promise.allSettled([getState(), getMetrics()])
  if (stateRes.status === "fulfilled") {
    stateCache = stateRes.value
    apiDown = false
  } else {
    apiDown = true
  }
  if (metricsRes.status === "fulfilled") metricsCache = metricsRes.value
  render()
}

function mount() {
  if (mounted || !document.body) return
  const existing = document.getElementById(BAR_ID)
  if (existing) existing.remove() // belt and braces: module is a singleton anyway
  makeBar()
  document.body.appendChild(root)
  mounted = true
  apiDown = false
  stateCache = null
  metricsCache = null
  // Keep the reserved band in sync with the dashboard's layout: any new
  // scroll container (a freshly opened terminal, a panel, a route change)
  // mutates the DOM or the viewport, which re-runs reserve().
  domObserver = new MutationObserver(scheduleReserve)
  domObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden"],
  })
  window.addEventListener("resize", onResize)
  reserve()
  pollState()
  pollTimer = setInterval(pollState, 2500)
  startPac()
  render()
}

function unmount() {
  if (!mounted) return
  mounted = false
  if (domObserver) {
    domObserver.disconnect()
    domObserver = null
  }
  window.removeEventListener("resize", onResize)
  if (reserveTimer) {
    clearTimeout(reserveTimer)
    reserveTimer = null
  }
  clearAllPads() // give the dashboard its full height back
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  stopPac()
  pacTokens = null
  pacPhase = 0
  pacEaten = 0
  pacPower = 0
  pacOneup = 0
  if (root && root.parentNode) root.parentNode.removeChild(root)
  root = null
  els = null
}

// Idempotent: cheap no-op when the flag and the DOM already agree.
function sync() {
  if (flagOn()) mount()
  else unmount()
}

function init() {
  window.setInterval(sync, 1000) // backstop for same-tab flag changes
  window.addEventListener(FLAG_EVENT, () => sync())
  window.addEventListener(
    "storage",
    (e) => {
      if (e.key === FLAG_KEY || e.key === null) sync()
    },
    false
  )
  sync()
}

if (document.body) init()
else document.addEventListener("DOMContentLoaded", init, { once: true })
