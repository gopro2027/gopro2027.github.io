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
    git(["sparse-checkout", "set", "--no-cone",
      "Wireless_Controller/src",
      "Wireless_Controller/include",
      "Wireless_Controller/tools/ui_preview",
      "Wireless_Controller/device_libs/ws2p8/images",
      "Wireless_Controller/platformio.ini",
      "ESP32_SHARED_LIBS/src",
    ], { cwd: FIRMWARE })
  } else {
    log("updating firmware checkout")
    git(["fetch", "--depth", "1", "origin", FIRMWARE_REF], { cwd: FIRMWARE })
  }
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

function main() {
  const sha = remoteSha()
  const prev = existsSync(INFO) ? JSON.parse(readFileSync(INFO, "utf8")) : null

  if (!force && prev?.firmwareSha === sha && existsSync(join(OUT, "oasman-ui.wasm"))) {
    log(`up to date (firmware ${sha.slice(0, 12)}) -- use --force to rebuild`)
    return
  }

  const checkedOut = fetchFirmware(sha)
  const dist = runBuild()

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
      },
      null,
      2,
    ) + "\n",
  )

  log(`firmware ${checkedOut.slice(0, 12)}`)
  for (const [f, s] of Object.entries(sizes))
    log(`  ${f.padEnd(16)} ${s.bytes} raw / ${s.gzipped} gzipped`)
  log(`written to public/lvgl/ -- commit these`)
}

try {
  main()
} catch (err) {
  console.error(`[lvgl-demo] ${err.message}`)
  process.exit(1)
}
