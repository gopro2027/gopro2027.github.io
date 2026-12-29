#!/usr/bin/env node
/**
 * Builds the landing page's controller demo: the real firmware UI, compiled to WebAssembly.
 *
 *   node scripts/build-lvgl-demo.mjs [--force]
 *
 * Fetches Wireless_Controller from the firmware repo and runs its own
 * tools/ui_preview/web/build.sh, then drops the result in public/lvgl/. The compile itself lives in
 * the firmware repo on purpose -- it depends on that repo's ESP32 shim layer, so it belongs next to
 * the code it shims rather than here.
 *
 * The artifacts are committed. This does NOT run during `next build`: a Pages deploy must not be
 * able to fail because the firmware moved. Run it from .github/workflows/build-lvgl-demo.yml, or by
 * hand when you want the demo to pick up firmware changes.
 *
 * Needs git, and either emscripten or Docker. On Windows that means Docker plus Git Bash.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT = resolve(HERE, "..")

// Overridable so a firmware branch can be tried before it is merged:
//   FIRMWARE_REF=some-branch node scripts/build-lvgl-demo.mjs --force
const FIRMWARE_REPO =
  process.env.FIRMWARE_REPO || "https://github.com/gopro2027/ArduinoAirSuspensionController.git"
const FIRMWARE_REF = process.env.FIRMWARE_REF || "main"

const CACHE = join(PROJECT, "node_modules", ".cache", "lvgl-demo")
const FIRMWARE = join(CACHE, "firmware")
const OUT = join(PROJECT, "public", "lvgl")
const INFO = join(OUT, "build-info.json")
const MODELS = join(PROJECT, "public", "models")
/** The printed case, as the firmware repo ships it for printing. */
const CASE_STL = "3d Prints/Waveshare 2.8 Controller (2 buttons).stl"

const force = process.argv.includes("--force")

const log = (...a) => console.log("[lvgl-demo]", ...a)

function git(args, opts = {}) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...opts }).trim()
}

/** Current SHA of the firmware ref, without cloning anything. */
function remoteSha() {
  const out = git(["ls-remote", FIRMWARE_REPO, FIRMWARE_REF])
  const sha = out.split(/\s+/)[0]
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`could not resolve ${FIRMWARE_REF}: ${out}`)
  return sha
}

/**
 * Shallow, sparse, blobless checkout of just the parts the UI build compiles.
 *
 * The full repo is several hundred MB of PCB files, 3D prints and firmware binaries; this is ~3 MB.
 */
function fetchFirmware(sha) {
  if (!existsSync(join(FIRMWARE, ".git"))) {
    rmSync(FIRMWARE, { recursive: true, force: true })
    mkdirSync(FIRMWARE, { recursive: true })
    log(`cloning firmware @ ${FIRMWARE_REF}`)
    git(["clone", "--filter=blob:none", "--no-checkout", "--depth", "1", "--branch", FIRMWARE_REF, FIRMWARE_REPO, FIRMWARE])
  } else {
    log("updating firmware checkout")
    git(["fetch", "--depth", "1", "origin", FIRMWARE_REF], { cwd: FIRMWARE })
  }
  // Set every run, not just on a fresh clone: adding a path here has to reach a cache that was
  // made before it existed, or the build fails on a file the repo plainly has.
  git(["sparse-checkout", "set", "--no-cone",
    "Wireless_Controller/src",
    "Wireless_Controller/include",
    "Wireless_Controller/tools/ui_preview",
    "Wireless_Controller/device_libs/ws2p8/images",
    "/Wireless_Controller/platformio.ini", // leading slash: a single file, not a prefix
    "ESP32_SHARED_LIBS/src",
    `/${CASE_STL}`,
  ], { cwd: FIRMWARE })
  git(["checkout", "--force", sha], { cwd: FIRMWARE })
  return git(["rev-parse", "HEAD"], { cwd: FIRMWARE })
}

function runBuild() {
  const script = join(FIRMWARE, "Wireless_Controller", "tools", "ui_preview", "web", "build.sh")
  if (!existsSync(script)) {
    throw new Error(
      `${script} is missing.\n` +
        `The web harness is not on firmware ${FIRMWARE_REF} yet -- land tools/ui_preview/web/ there first.`,
    )
  }
  log("compiling (this takes a few minutes the first time)")
  const r = spawnSync("bash", [script], { stdio: "inherit", cwd: dirname(script) })
  if (r.error) throw new Error(`could not run bash: ${r.error.message} (on Windows, use Git Bash)`)
  if (r.status !== 0) throw new Error(`build.sh exited ${r.status}`)
  return join(dirname(script), "build", "dist")
}


/** Read a binary STL into a flat list of triangles: a face normal, then three corners. */
function readStl(path) {
  const d = readFileSync(path)
  const count = d.readUInt32LE(80)
  if (d.length !== 84 + count * 50) throw new Error(`${path}: not a binary STL`)
  const tris = []
  for (let i = 0; i < count; i++) {
    const at = 84 + i * 50
    const v = []
    for (let k = 0; k < 12; k++) v.push(d.readFloatLE(at + k * 4))
    tris.push(v)
  }
  return tris
}

function writeStl(path, tris) {
  const d = Buffer.alloc(84 + tris.length * 50)
  d.write("OASMan split shell", 0, "ascii")
  d.writeUInt32LE(tris.length, 80)
  tris.forEach((t, i) => {
    const at = 84 + i * 50
    // Normals carried through rather than zeroed. The page shades these flat, which ignores
    // them, but a file whose normals are all zero is only usable by a loader that recomputes
    // them -- and that would be a trap for whoever opens one of these in anything else.
    for (let k = 0; k < 12; k++) d.writeFloatLE(t[k], at + k * 4)
  })
  writeFileSync(path, d)
}

/**
 * Split the printed case into its separate shells.
 *
 * The STL is a print layout, not an assembly: the case and the two button caps lie side by side on
 * the bed as one mesh of three disconnected shells. The page needs them apart, so it can seat the
 * caps in their wall openings and sink one when it is pressed. Shells are found by welding
 * vertices and taking connected components, which is exact here because the parts do not touch.
 */
function splitCase(root) {
  const tris = readStl(join(root, CASE_STL))

  // Weld on a 0.1 micron grid: STL repeats every vertex per triangle, so shared corners only match
  // once they are quantised.
  const at = (t, c, a) => t[3 + c * 3 + a] // 3 past the face normal
  const key = (t, c) => `${at(t, c, 0).toFixed(4)},${at(t, c, 1).toFixed(4)},${at(t, c, 2).toFixed(4)}`
  const parent = new Map()
  const find = (a) => {
    while (parent.get(a) !== a) {
      parent.set(a, parent.get(parent.get(a)))
      a = parent.get(a)
    }
    return a
  }
  const union = (a, b) => {
    for (const x of [a, b]) if (!parent.has(x)) parent.set(x, x)
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(ra, rb)
  }
  for (const t of tris) {
    const k = [key(t, 0), key(t, 1), key(t, 2)]
    union(k[0], k[1])
    union(k[1], k[2])
  }

  const shells = new Map()
  for (const t of tris) {
    const r = find(key(t, 0))
    if (!shells.has(r)) shells.set(r, [])
    shells.get(r).push(t)
  }

  const parts = [...shells.values()].map((group) => {
    const lo = [Infinity, Infinity, Infinity]
    const hi = [-Infinity, -Infinity, -Infinity]
    for (const t of group)
      for (let c = 0; c < 3; c++)
        for (let a = 0; a < 3; a++) {
          const v = at(t, c, a)
          if (v < lo[a]) lo[a] = v
          if (v > hi[a]) hi[a] = v
        }
    return { group, volume: (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]) }
  })
  parts.sort((a, b) => b.volume - a.volume)

  // Bail rather than guess: if the case is ever redrawn with a different number of loose parts,
  // the names below would silently land on the wrong geometry.
  if (parts.length !== 3)
    throw new Error(`${CASE_STL}: expected 3 shells (case + 2 buttons), found ${parts.length}`)

  mkdirSync(MODELS, { recursive: true })
  // Largest first: the case, then the wide cap, then the small one. The wide cap is not shipped --
  // it plugs a hole that is really the USB-C cutout, and the page shows a USB-C port there -- but
  // it is still split out, because finding it is how we know the other two are what we think.
  const names = ["controller-case", null, "controller-button"]
  const sizes = {}
  parts.forEach((p, i) => {
    if (!names[i]) return
    const file = `${names[i]}.stl`
    writeStl(join(MODELS, file), p.group)
    const bytes = readFileSync(join(MODELS, file))
    sizes[file] = { bytes: bytes.length, gzipped: gzipSync(bytes, { level: 9 }).length }
  })
  return sizes
}

function main() {
  const sha = remoteSha()
  const prev = existsSync(INFO) ? JSON.parse(readFileSync(INFO, "utf8")) : null

  if (!force && prev?.firmwareSha === sha && existsSync(join(OUT, "oasman-ui.wasm"))) {
    log(`up to date (firmware ${sha.slice(0, 12)}) -- use --force to rebuild`)
    return
  }

  const checkedOut = fetchFirmware(sha)
  const dist = runBuild()
  const models = splitCase(FIRMWARE)

  mkdirSync(OUT, { recursive: true })

  // The loader is published as .js, not .mjs, though emcc insists on emitting .mjs under
  // EXPORT_ES6. Nothing about the file changes -- only how a static host labels it. A dynamic
  // import() is rejected outright unless the response carries a JavaScript MIME type, and .mjs is
  // missing from enough servers' tables (Python's http.server calls it text/plain) that relying on
  // the host to know the extension is a needless way for the demo to die in production.
  const artifacts = [
    ["oasman-ui.mjs", "oasman-ui.js"],
    ["oasman-ui.wasm", "oasman-ui.wasm"],
  ]
  for (const [from, to] of artifacts) copyFileSync(join(dist, from), join(OUT, to))

  const sizes = {}
  for (const [, to] of artifacts) {
    const bytes = readFileSync(join(OUT, to))
    sizes[to] = { bytes: bytes.length, gzipped: gzipSync(bytes, { level: 9 }).length }
  }

  writeFileSync(
    INFO,
    JSON.stringify(
      {
        firmwareRepo: FIRMWARE_REPO.replace(/\.git$/, ""),
        firmwareRef: FIRMWARE_REF,
        firmwareSha: checkedOut,
        builtAt: new Date().toISOString(),
        sizes,
        models,
      },
      null,
      2,
    ) + "\n",
  )

  log(`firmware ${checkedOut.slice(0, 12)}`)
  for (const [f, s] of Object.entries(sizes))
    log(`  ${f.padEnd(16)} ${s.bytes} raw / ${s.gzipped} gzipped`)
  for (const [f, s] of Object.entries(models))
    log(`  ${f.padEnd(30)} ${s.bytes} raw / ${s.gzipped} gzipped`)
  log(`written to public/lvgl/ and public/models/ -- commit these`)
}

try {
  main()
} catch (err) {
  console.error(`[lvgl-demo] ${err.message}`)
  process.exit(1)
}
