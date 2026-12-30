"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { ControllerScene, type ButtonKind, type ScreenHit } from "./ControllerScene"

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
  /** The BOOT button: the upper of the two on the case's top right. Hold it and let go to start
   *  picking a preset, then tap once per preset.
   *
   *  Optional: it arrived with the firmware's boot-button preview support, and the demo is
   *  rebuilt from firmware main on its own schedule, so an older artifact may not export it. */
  _oas_button?: (down: number) => void
  /** The power button: the lower of the two. A short press sleeps, a hold of a second or more
   *  shuts down; the firmware's own PWR_Loop() decides which. Optional for the same reason. */
  _oas_power?: (down: number) => void
  /** 0 running, 1 asleep, 2 shut down. Optional for the same reason. */
  _oas_power_state?: () => number
  /** Panel backlight as a percentage, 0..100 -- Set_Backlight()'s own scale, not a byte.
   *  Optional for the same reason. */
  _oas_brightness?: () => number
}

/** What the firmware's power code has decided. Mirrors _oas_power_state(). */
const POWER = { RUNNING: 0, ASLEEP: 1, OFF: 2 } as const

/** Dynamic import the bundler cannot see.
 *
 *  oasman-ui.js is a build artifact served from public/, not a module in the graph -- webpack and
 *  turbopack would both try to resolve it at build time and fail. Going through Function keeps the
 *  import opaque to static analysis, which is the one thing both bundlers respect. */
const importRuntime = new Function("url", "return import(url)") as (
  url: string,
) => Promise<{ default: (opts?: Record<string, unknown>) => Promise<OasModule> }>

type Status = "idle" | "loading" | "running" | "failed"

/** One thing the user did to the controller, waiting to be handed to the firmware. */
type Input =
  | { kind: "screen"; x: number; y: number; down: boolean }
  | { kind: "button"; which: ButtonKind; down: boolean }

/**
 * The real controller, in three dimensions.
 *
 * The case is the printed part from the firmware repo's `3d Prints/`, and the screen is not a
 * picture of the UI: it is `Wireless_Controller/src/ui` compiled to WebAssembly, the same C++ the
 * device runs, rendering through LVGL into a canvas that becomes a texture. Both side buttons are
 * the firmware's own too: BOOT runs bootButtonFunctionality(), so holding it starts the preset
 * picker exactly as it does on the bench, and power runs PWR_Loop(), so a short press sleeps and a
 * hold shuts down. See tools/ui_preview/web/ in gopro2027/ArduinoAirSuspensionController.
 */
export default function LvglControllerDemo() {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const mountRef = useRef<HTMLDivElement | null>(null)
  const modRef = useRef<OasModule | null>(null)
  const rafRef = useRef<number | null>(null)
  const sceneRef = useRef<ControllerScene | null>(null)
  /** LVGL paints here. It never enters the DOM -- Three.js takes it as a texture source. */
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  /** Input waiting for the firmware, one step per frame. See pushInput. */
  const inputRef = useRef<Input[]>([])

  const [status, setStatus] = useState<Status>("idle")
  const [focused, setFocused] = useState(false)

  // Refs, not state: the frame loop and the observers read these without re-subscribing, and a
  // re-render must never tear down the running module.
  const activeRef = useRef(false) // visible AND tab in foreground -> the loop should run
  const visibleRef = useRef(false) // last word from the IntersectionObserver
  const startedRef = useRef(false) // the wasm is fetched exactly once
  const offRef = useRef(false) // the firmware shut itself down; only a power press revives it
  const litRef = useRef(true) // the backlight is on, so the panel is worth touching
  const factoryRef = useRef<((opts?: Record<string, unknown>) => Promise<OasModule>) | null>(null)
  const rebootingRef = useRef(false)

  const stopLoop = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const startLoop = useCallback(() => {
    if (rafRef.current !== null) return
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    const frame = () => {
      rafRef.current = null
      if (!activeRef.current) return
      const m = modRef.current

      // A shut-down device still turns in your hand, so the scene keeps rendering below; what
      // stops is the firmware, until a power press builds a fresh module.
      if (m && !offRef.current) {
        // One input per frame, before the tick that will read it. The firmware samples the
        // touch panel and the buttons once per tick, so a press and its release applied between
        // two ticks cancel out and the tap never happened -- which is exactly what a fast tap
        // is. Spacing them over frames means every press is seen at least once.
        const next = inputRef.current.shift()
        if (next?.kind === "screen") m._oas_pointer(next.x, next.y, next.down ? 1 : 0)
        else if (next?.kind === "button") {
          if (next.which === "power") m._oas_power?.(next.down ? 1 : 0)
          else m._oas_button?.(next.down ? 1 : 0)
        }

        m._oas_tick()

        // What the power code decided this tick. Sleeping and shutting down both take the
        // backlight to zero on their way out, so the panel blacks itself; the state is read on
        // top of that because a shutdown has to stop the loop and arm the reboot.
        offRef.current = m._oas_power_state?.() === POWER.OFF
        const lit = m._oas_brightness?.() ?? 100
        litRef.current = lit > 0
        sceneRef.current?.setBrightness(lit / 100)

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
      }

      sceneRef.current?.render()
      rafRef.current = requestAnimationFrame(frame)
    }

    rafRef.current = requestAnimationFrame(frame)
  }, [])

  /** Run the loop exactly when the demo is on screen and the tab is in front. */
  const sync = useCallback(() => {
    activeRef.current = visibleRef.current && !document.hidden
    if (activeRef.current) startLoop()
    else stopLoop()
  }, [startLoop, stopLoop])

  /** Power on again after a shutdown.
   *
   *  The device leaves deep sleep by rebooting, so this does too: the module is discarded and a
   *  fresh one built, which replays the splash, reloads the stored settings and comes up on the
   *  home screen exactly as a cold boot does. */
  const reboot = useCallback(async () => {
    const factory = factoryRef.current
    if (!factory || rebootingRef.current) return
    rebootingRef.current = true
    modRef.current = null
    inputRef.current = []
    try {
      modRef.current = await factory({ locateFile: (f: string) => `${BASE}/${f}` })
      offRef.current = false
    } catch (err) {
      console.error("[oasman] controller UI failed to restart", err)
      setStatus("failed")
    } finally {
      rebootingRef.current = false
    }
  }, [])

  // ─── The scene ───
  // Built immediately, before the wasm lands: the case is 38 KB of STL and showing it right away
  // is the difference between a demo that appears and one that hangs on a blank panel.
  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return

    const canvas = document.createElement("canvas")
    canvas.width = 240
    canvas.height = 320
    const ctx = canvas.getContext("2d")
    if (ctx) {
      ctx.fillStyle = "#05070d"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
    }
    canvasRef.current = canvas

    // Queue an input. Consecutive events of the same kind and state collapse, so a drag does
    // not build a backlog, but a press is never merged into its own release.
    const pushInput = (next: Input) => {
      const q = inputRef.current
      const last = q[q.length - 1]
      if (last && last.kind === next.kind && last.down === next.down) q[q.length - 1] = next
      else q.push(next)
    }

    const scene = new ControllerScene(mount, canvas, {
      onScreen: (hit: ScreenHit | null, down: boolean) => {
        // A dark panel is one that is asleep or still booting. The device ignores touches then,
        // so the demo does too, rather than letting an unseen tap land on a screen the user
        // cannot see and leaving the UI somewhere else when it lights up.
        if (!litRef.current) return
        // Released off the panel: LVGL still needs to see the lift, or the widget stays held.
        const at = hit ?? { x: 0, y: 0 }
        if (hit || !down) pushInput({ kind: "screen", x: at.x, y: at.y, down })
      },
      onButton: (kind: ButtonKind, down: boolean) => {
        // Once it is off, the case answers one thing: the power button, which starts it again.
        if (offRef.current) {
          if (kind === "power" && down) void reboot()
          return
        }
        pushInput({ kind: "button", which: kind, down })
      },
      onFocusChange: setFocused,
    })
    sceneRef.current = scene

    return () => {
      scene.dispose()
      sceneRef.current = null
      canvasRef.current = null
    }
  }, [reboot])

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
        factoryRef.current = factory // a shutdown reboots by building a second module from it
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

  return (
    <div className="ctrl-stage" ref={hostRef}>
      <div
        className="ctrl-mount"
        ref={mountRef}
        role="img"
        aria-label="A 3D model of the OAS-MAN controller running its real firmware. Drag to turn it, click the screen to look at it head-on, hold the upper BOOT button on the top right to choose a preset, and press the lower power button to put it to sleep or hold it to switch it off."
      />

      <div className="ctrl-hint oas-mono">
        {status === "failed" ? (
          <span>
            Demo unavailable — try the{" "}
            <a href="/controller" style={{ color: "var(--oas-air)" }}>
              web controller
            </a>
          </span>
        ) : status !== "running" ? (
          <span>Booting firmware…</span>
        ) : focused ? (
          <button type="button" className="ctrl-hint-btn" onClick={() => sceneRef.current?.setFocused(false)}>
            ← Turn it back
          </button>
        ) : (
          <span>Drag to turn · click the screen to use it</span>
        )}
      </div>
    </div>
  )
}
