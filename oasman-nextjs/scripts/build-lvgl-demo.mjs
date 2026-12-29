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
import { deflateSync, gzipSync, inflateSync } from "node:zlib"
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
/** The badge, which the page etches into the rear of the case. Already in the sparse set, since
 *  the same directory holds the splash the firmware itself draws at boot. */
const SPLASH = "Wireless_Controller/device_libs/ws2p8/images/oasman_splash.png"
/** How large a mask to make of it. The etch is 30 mm on a case that is 75 mm tall, so it is never
 *  shown above a few hundred pixels; 384 keeps it crisp at a sixth of the splash's weight. */
const ETCH_PX = 384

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

// ─── PNG, enough of it ────────────────────────────────────────────────────────────────────────
// The mask could come from sharp, which Next.js happens to install. It is deliberately not used:
// the demo workflow runs this script with no `npm install` at all, so anything out of
// node_modules is simply absent there. zlib is in Node.

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Read an 8-bit RGBA PNG. Only the shape the splash actually is; anything else throws. */
function readPng(path) {
  const d = readFileSync(path)
  if (d.readUInt32BE(0) !== 0x89504e47) throw new Error(`${path}: not a PNG`)

  let w = 0
  let h = 0
  let depth = 0
  let colour = 0
  let interlace = 0
  const idat = []
  for (let i = 8; i + 8 <= d.length; ) {
    const len = d.readUInt32BE(i)
    const type = d.toString("latin1", i + 4, i + 8)
    const body = d.subarray(i + 8, i + 8 + len)
    if (type === "IHDR") {
      w = body.readUInt32BE(0)
      h = body.readUInt32BE(4)
      depth = body[8]
      colour = body[9]
      interlace = body[12]
    } else if (type === "IDAT") idat.push(body)
    else if (type === "IEND") break
    i += 12 + len
  }
  if (depth !== 8 || colour !== 6 || interlace !== 0)
    throw new Error(
      `${path}: expected 8-bit RGBA, non-interlaced (got depth ${depth}, colour ${colour}, interlace ${interlace})`,
    )

  const bpp = 4
  const stride = w * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const out = Buffer.alloc(h * stride)
  let p = 0
  for (let y = 0; y < h; y++) {
    const filter = raw[p++]
    const line = raw.subarray(p, p + stride)
    p += stride
    const cur = out.subarray(y * stride, (y + 1) * stride)
    const up = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0
      const b = up ? up[x] : 0
      const c = up && x >= bpp ? up[x - bpp] : 0
      let v = line[x]
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) v += paeth(a, b, c)
      else if (filter !== 0) throw new Error(`${path}: unknown row filter ${filter}`)
      cur[x] = v & 0xff
    }
  }
  return { w, h, data: out }
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function pngChunk(type, body) {
  const out = Buffer.alloc(body.length + 12)
  out.writeUInt32BE(body.length, 0)
  out.write(type, 4, "latin1")
  body.copy(out, 8)
  let c = -1
  const covered = out.subarray(4, 8 + body.length)
  for (let i = 0; i < covered.length; i++) c = CRC_TABLE[(c ^ covered[i]) & 0xff] ^ (c >>> 8)
  out.writeUInt32BE((c ^ -1) >>> 0, 8 + body.length)
  return out
}

/** Write an 8-bit greyscale PNG. */
function writeGreyPng(path, w, h, pixels) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 0 // colour type: greyscale
  const raw = Buffer.alloc(h * (w + 1))
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0 // row filter: none. Flat artwork deflates well without one.
    pixels.copy(raw, y * (w + 1) + 1, y * w, (y + 1) * w)
  }
  writeFileSync(
    path,
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", deflateSync(raw, { level: 9 })),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  )
}

/**
 * Turn the firmware's splash into the mask the page etches into the rear of the case.
 *
 * The splash is white artwork on a transparent field, so its alpha channel is the mark itself and
 * the colour channels carry nothing. Taking alpha alone gives a greyscale image the page tints,
 * at a fraction of the bytes.
 */
function makeEtch(root) {
  const src = readPng(join(root, SPLASH))
  const alpha = (x, y) =>
    x < 0 || y < 0 || x >= src.w || y >= src.h ? 0 : src.data[(y * src.w + x) * 4 + 3]

  // Trim to the artwork: the splash is padded for the device's screen, and keeping that padding
  // would shrink the badge inside its own square on the case.
  let x0 = src.w
  let y0 = src.h
  let x1 = -1
  let y1 = -1
  for (let y = 0; y < src.h; y++) {
    for (let x = 0; x < src.w; x++) {
      if (alpha(x, y) <= 8) continue
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  }
  if (x1 < x0) throw new Error(`${SPLASH}: no opaque pixels to etch`)

  // Sample a square window around the artwork rather than stretching its bounding box to one, so
  // a round badge stays round. Outside the image reads as nothing etched.
  const side = Math.max(x1 - x0 + 1, y1 - y0 + 1)
  const wx = Math.round((x0 + x1 + 1 - side) / 2)
  const wy = Math.round((y0 + y1 + 1 - side) / 2)

  // Box filter. The badge is drawn far larger than it is ever shown at, so averaging whatever
  // source pixels land in each cell is both the cheap answer and the right one.
  const px = Buffer.alloc(ETCH_PX * ETCH_PX)
  for (let ty = 0; ty < ETCH_PX; ty++) {
    const ya = wy + Math.floor((ty * side) / ETCH_PX)
    const yb = Math.max(wy + Math.floor(((ty + 1) * side) / ETCH_PX), ya + 1)
    for (let tx = 0; tx < ETCH_PX; tx++) {
      const xa = wx + Math.floor((tx * side) / ETCH_PX)
      const xb = Math.max(wx + Math.floor(((tx + 1) * side) / ETCH_PX), xa + 1)
      let sum = 0
      let n = 0
      for (let y = ya; y < yb; y++)
        for (let x = xa; x < xb; x++) {
          sum += alpha(x, y)
          n++
        }
      px[ty * ETCH_PX + tx] = Math.round(sum / n)
    }
  }

  mkdirSync(MODELS, { recursive: true })
  const file = "oasman-etch.png"
  writeGreyPng(join(MODELS, file), ETCH_PX, ETCH_PX, px)
  const bytes = readFileSync(join(MODELS, file))
  return { [file]: { bytes: bytes.length, gzipped: gzipSync(bytes, { level: 9 }).length } }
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
  const models = { ...splitCase(FIRMWARE), ...makeEtch(FIRMWARE) }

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
