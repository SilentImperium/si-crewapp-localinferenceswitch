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
        color: "#64748b",
        fontSize: "10px",
        textTransform: "uppercase",
        letterSpacing: ".06em",
      },
      label
    )
  )
  const v = el("span", {
    color: "#e2e8f0",
    fontSize: "12px",
    fontWeight: 600,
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

// The bar is a plain-DOM module (it can load standalone via the userscript
// path), so its one animation keyframe is injected as a tiny <style> tag.
// Scoped `zli-bar-*` names, reduced-motion respected.
function ensurePulseStyle() {
  if (document.getElementById("zli-pbar-style")) return
  const s = document.createElement("style")
  s.id = "zli-pbar-style"
  s.textContent =
    "@keyframes zli-bar-dot-pulse{0%,100%{transform:scale(1)}50%{transform:scale(1.45)}}" +
    ".zli-bar-dot-pulse{animation:zli-bar-dot-pulse 1.6s ease-in-out infinite}" +
    "@media (prefers-reduced-motion:reduce){.zli-bar-dot-pulse{animation:none!important}}"
  document.head.appendChild(s)
}

function makeBar() {
  ensurePulseStyle()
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
      background: "rgba(5,7,18,.97)",
      borderTop: "1px solid rgba(34,211,238,.35)",
      boxShadow: "0 -8px 24px rgba(34,211,238,.12)",
      fontFamily: MONO,
      fontSize: "12px",
      color: "#94a3b8",
      boxSizing: "border-box",
    }
  )
  root.id = BAR_ID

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
    model: makeChip("model"),
    decode: makeChip("decode"),
    vram: makeChip("vram"),
    proc: makeChip("up"),
    req: makeChip("req"),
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
  root.appendChild(els.model.el)
  root.appendChild(els.decode.el)
  root.appendChild(els.vram.el)
  root.appendChild(els.proc.el)
  root.appendChild(els.req.el)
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
  root.style.borderTopColor = pulse ? "rgba(52,211,153,.5)" : "rgba(34,211,238,.35)"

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
