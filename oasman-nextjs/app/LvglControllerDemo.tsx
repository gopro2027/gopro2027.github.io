"use client"

import { useCallback, useEffect, useRef, useState } from "react"

/** Where scripts/build-lvgl-demo.mjs puts the compiled firmware UI. */
const BASE = "/lvgl"

/** Minimum of the emscripten module we touch. */
type OasModule = {
  HEAPU8: Uint8Array
  _oas_tick: () => void
  _oas_width: () => number
  _oas_height: () => number
  _oas_framebuffer: () => number
  _oas_pointer: (x: number, y: number, down: number) => void
}

/** Dynamic import the bundler cannot see.
 *
 *  oasman-ui.js is a build artifact served from public/, not a module in the graph -- webpack and
 *  turbopack would both try to resolve it at build time and fail. Going through Function keeps the
 *  import opaque to static analysis, which is the one thing both bundlers respect. */
const importRuntime = new Function("url", "return import(url)") as (
  url: string,
) => Promise<{ default: (opts?: Record<string, unknown>) => Promise<OasModule> }>

type Status = "idle" | "loading" | "running" | "failed"

/**
 * The real controller firmware UI, compiled to WebAssembly.
 *
 * This is not a re-creation: it is `Wireless_Controller/src/ui` from the firmware repo, the same
 * C++ the device runs, rendering through LVGL into a canvas and talking to a simulated manifold.
 * See tools/ui_preview/web/ in gopro2027/ArduinoAirSuspensionController.
 */
export default function LvglControllerDemo() {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const modRef = useRef<OasModule | null>(null)
  const rafRef = useRef<number | null>(null)
  const [status, setStatus] = useState<Status>("idle")

  // Refs, not state: the frame loop and the observers read these without re-subscribing, and a
  // re-render must never tear down the running module.
  const activeRef = useRef(false)   // visible AND tab in foreground -> the loop should run
  const visibleRef = useRef(false)  // last word from the IntersectionObserver
  const startedRef = useRef(false)  // the wasm is fetched exactly once

  const stopLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const startLoop = useCallback(() => {
    const mod = modRef.current
    const canvas = canvasRef.current
    if (!mod || !canvas || rafRef.current !== null) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    const frame = () => {
      rafRef.current = null
      if (!activeRef.current || !modRef.current) return
      const m = modRef.current

      m._oas_tick()

      // Both change when the UI is rotated to Landscape in Screen Settings, so they are re-read
      // every frame rather than captured once.
      const w = m._oas_width()
      const h = m._oas_height()
      if (w > 0 && h > 0) {
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w
          canvas.height = h
        }
        // HEAPU8.buffer is re-read each frame: ALLOW_MEMORY_GROWTH detaches the old one when the
        // heap grows, which would leave a cached view pointing at nothing.
        const ptr = m._oas_framebuffer()
        // Cast: emscripten types HEAPU8's buffer as ArrayBufferLike, which admits
        // SharedArrayBuffer; ImageData only takes an ArrayBuffer-backed view.
        const pixels = new Uint8ClampedArray(m.HEAPU8.buffer as ArrayBuffer, ptr, w * h * 4)
        ctx.putImageData(new ImageData(pixels, w, h), 0, 0)
      }

      rafRef.current = requestAnimationFrame(frame)
    }

    rafRef.current = requestAnimationFrame(frame)
  }, [])

  /** Run the loop exactly when the demo is on screen and the tab is in front. */
  const sync = useCallback(() => {
    activeRef.current = visibleRef.current && !document.hidden
    if (activeRef.current && modRef.current) startLoop()
    else stopLoop()
  }, [startLoop, stopLoop])

  // ─── Load on first sight, and only then ───
  // The wasm is ~300 KB gzipped; someone who never scrolls to the demo should never pay for it.
  //
  // This effect deliberately does not depend on `status`. It used to, and the result was that
  // setStatus("loading") re-ran the effect, whose cleanup cancelled the very load that had just
  // set it -- the firmware booted but the canvas never appeared.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let mounted = true

    const load = async () => {
      if (startedRef.current) return
      startedRef.current = true
      setStatus("loading")
      try {
        // .js, not emcc's .mjs: import() refuses anything the host does not label as
        // JavaScript, and .mjs is missing from enough MIME tables to be a real risk.
        const { default: factory } = await importRuntime(`${BASE}/oasman-ui.js`)
        const mod = await factory({ locateFile: (f: string) => `${BASE}/${f}` })
        if (!mounted) return
        modRef.current = mod
        setStatus("running")
        sync()
      } catch (err) {
        console.error("[oasman] controller UI failed to load", err)
        if (mounted) setStatus("failed")
      }
    }

    const io = new IntersectionObserver(
      (entries) => {
        visibleRef.current = entries.some((e) => e.isIntersecting)
        if (visibleRef.current) void load()
        sync()
      },
      { rootMargin: "200px" },
    )
    io.observe(host)
    document.addEventListener("visibilitychange", sync)

    return () => {
      mounted = false
      io.disconnect()
      document.removeEventListener("visibilitychange", sync)
      stopLoop()
    }
  }, [sync, stopLoop])

  // ─── Touch and mouse ───
  const sendPointer = useCallback((e: React.PointerEvent<HTMLCanvasElement>, down: boolean) => {
    const mod = modRef.current
    const canvas = canvasRef.current
    if (!mod || !canvas) return
    const r = canvas.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return
    // Canvas is CSS-scaled off its native panel size, so client coords need the ratio applied.
    const x = Math.round(((e.clientX - r.left) * canvas.width) / r.width)
    const y = Math.round(((e.clientY - r.top) * canvas.height) / r.height)
    mod._oas_pointer(x, y, down ? 1 : 0)
  }, [])

  const onDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      // The press goes through first: setPointerCapture throws for a pointer the element does not
      // currently own, and a capture failure must never swallow the touch.
      sendPointer(e, true)
      // Capture so a drag that leaves the panel still tracks -- sliders and the colour picker
      // depend on it.
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        /* non-fatal: the drag just stops tracking once it leaves the canvas */
      }
    },
    [sendPointer],
  )

  const onMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.buttons === 0 && e.pointerType === "mouse") return
      sendPointer(e, true)
    },
    [sendPointer],
  )

  const onUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      sendPointer(e, false)
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        /* nothing to release */
      }
    },
    [sendPointer],
  )

  return (
    <div className="ctrl-frame" ref={hostRef}>
      <div className="ctrl-screen">
        <canvas
          ref={canvasRef}
          className="ctrl-canvas"
          width={240}
          height={320}
          role="img"
          aria-label="OAS-MAN controller firmware running in your browser. Hold the arrows to air the car up or down, and switch tabs at the bottom."
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          style={{ opacity: status === "running" ? 1 : 0 }}
        />

        {status !== "running" && (
          <div className="ctrl-overlay">
            {status === "failed" ? (
              <span className="oas-mono ctrl-overlay-text">
                Demo unavailable — try the{" "}
                <a href="/controller" style={{ color: "var(--oas-air)" }}>
                  web controller
                </a>
              </span>
            ) : (
              <span className="oas-mono ctrl-overlay-text">Booting firmware…</span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
