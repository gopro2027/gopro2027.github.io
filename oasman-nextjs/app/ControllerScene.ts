import * as THREE from "three"
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js"

/**
 * The controller, in three dimensions: the printed case from the firmware repo, with the real
 * firmware UI running on a texture in the screen aperture and the side button clickable.
 *
 * Vanilla Three.js on purpose, for the same reason PCBViewer.tsx is: @react-three/fiber bundles a
 * react-reconciler that reads React-version-specific internals, and breaks when the host app's
 * React differs from what fiber expects.
 *
 * Geometry note: the STLs are a print layout, not an assembly. The case sits at X 26.76..102.06,
 * Y -86.75..-33.75, Z 0..19 (millimetres), and the two button parts lie flat on the bed below it
 * rather than in their holes. Everything below seats them, so the constants are measured from the
 * mesh rather than guessed -- see the openings found in the walls.
 */

/** Where scripts/ puts the split shells. */
const MODELS = "/models"

// ─── Measured from controller-case.stl ────────────────────────────────────────────────────────
/** Outer faces of the case, in model millimetres. */
const CASE = { x0: 26.76, x1: 102.06, y0: -86.75, y1: -33.75, z0: 0, z1: 19 }
/** Inner cavity, i.e. the screen aperture: walls are 2.5 mm thick. */
const APERTURE = { x0: 29.26, x1: 99.26, y0: -85.25, y1: -35.25 }
/** The single opening in the +X wall, which the large button caps. */
const BIG_BUTTON = { y: -60.25, z: 11.09 }
/** The pair of openings in the +Y wall, which take the small button. */
const SMALL_BUTTONS = [
  { x: 41.71, z: 11.45 },
  { x: 57.3, z: 11.45 },
]

/** The invisible target around the large button, in millimetres: roomy enough to hit. */
const BUTTON_HIT = { wide: 17, tall: 14, deep: 7 }
/** How far a button sinks when pressed, in millimetres. */
const PRESS_TRAVEL = 0.9
/** The screen sits a hair below the top rim so the bezel reads as a bezel. */
const SCREEN_INSET = 0.6

const CASE_COLOR = 0x15171c
const BUTTON_COLOR = 0x2b2f38

export type ScreenHit = { x: number; y: number }

export type SceneCallbacks = {
  /** A pointer landed on the screen, in canvas pixels. */
  onScreen: (hit: ScreenHit | null, down: boolean) => void
  /** The large side button went down or up. */
  onButton: (down: boolean) => void
  /** The user asked to look at the screen head-on, by clicking it while angled away. */
  onFocusChange: (focused: boolean) => void
}

/** The resting pose: angled, so it reads as an object rather than a picture of one. */
const ANGLED = { yaw: -0.62, pitch: 0.42 }
/** Head-on, for actually using the UI. */
const FOCUSED = { yaw: 0, pitch: 0 }

export class ControllerScene {
  private renderer: THREE.WebGLRenderer
  private scene = new THREE.Scene()
  private camera: THREE.PerspectiveCamera
  private root = new THREE.Group()
  private model = new THREE.Group()
  private rig = new THREE.Group()

  private screenMesh: THREE.Mesh | null = null
  private caseMesh: THREE.Mesh | null = null
  private bigButton: THREE.Mesh | null = null
  /** An invisible, generous stand-in for the button, so the ray has something to hit. */
  private bigButtonHit: THREE.Mesh | null = null
  private bigButtonHome = 0
  private texture: THREE.CanvasTexture

  private raycaster = new THREE.Raycaster()
  private ndc = new THREE.Vector2()

  private yaw = ANGLED.yaw
  private pitch = ANGLED.pitch
  private targetYaw = ANGLED.yaw
  private targetPitch = ANGLED.pitch
  private focused = false

  /** Set while a drag is orbiting, so the same gesture never also pokes the UI. */
  private orbiting = false
  private pressedScreen = false
  private pressedButton = false
  private last = { x: 0, y: 0 }
  private fitHalf = { w: 0, h: 0 }

  private disposed = false

  constructor(
    private mount: HTMLElement,
    private source: HTMLCanvasElement,
    private cb: SceneCallbacks,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.setSize(mount.clientWidth || 360, mount.clientHeight || 460)
    this.renderer.domElement.style.touchAction = "pan-y" // vertical drags stay the page's
    mount.appendChild(this.renderer.domElement)

    this.camera = new THREE.PerspectiveCamera(32, 1, 1, 2000)
    this.camera.position.set(0, 0, 230)

    this.texture = new THREE.CanvasTexture(source)
    this.texture.colorSpace = THREE.SRGBColorSpace
    // The panel is 240x320; without this, the GPU's default filtering blurs the LVGL text.
    this.texture.minFilter = THREE.LinearFilter
    this.texture.magFilter = THREE.LinearFilter
    this.texture.generateMipmaps = false

    this.scene.add(this.rig)
    this.rig.add(this.root)
    this.root.add(this.model)
    // The case is 75 mm along X and 53 along Y, and the screen's long axis runs along X, so
    // the controller is held with X upright -- a tall remote, as in the product photo.
    this.root.rotation.z = Math.PI / 2

    this.scene.add(new THREE.AmbientLight(0xffffff, 0.55))
    const key = new THREE.DirectionalLight(0xffffff, 1.5)
    key.position.set(-80, 120, 160)
    this.scene.add(key)
    const rim = new THREE.DirectionalLight(0x6ea8ff, 0.8)
    rim.position.set(140, -60, -80)
    this.scene.add(rim)

    this.resize()
    window.addEventListener("resize", this.resize)
    this.bindPointer()
    void this.load()
  }

  // ─── Assembly ───────────────────────────────────────────────────────────────────────────────

  private async load() {
    const loader = new STLLoader()
    const url = (n: string) => `${MODELS}/controller-${n}.stl`
    const [caseGeo, bigGeo, smallGeo] = await Promise.all([
      loader.loadAsync(url("case")),
      loader.loadAsync(url("button-large")),
      loader.loadAsync(url("button-small")),
    ])
    if (this.disposed) return

    const shell = new THREE.MeshStandardMaterial({
      color: CASE_COLOR,
      roughness: 0.62,
      metalness: 0.12,
      flatShading: true, // a printed mechanical part: smoothing its normals would be a lie
    })
    const cap = new THREE.MeshStandardMaterial({
      color: BUTTON_COLOR,
      roughness: 0.45,
      metalness: 0.2,
      flatShading: true,
    })

    this.caseMesh = new THREE.Mesh(caseGeo, shell)
    this.model.add(this.caseMesh)

    // The large button caps the +X wall opening. Its printed form lies flat (10 x 7 x 2.5), so
    // rotating about Y stands its 2.5 mm thickness along X, pointing out of the wall.
    const big = new THREE.Mesh(bigGeo, cap)
    this.seat(big, bigGeo, "x", CASE.x1, BIG_BUTTON.y, BIG_BUTTON.z)
    this.bigButton = big
    this.bigButtonHome = big.position.x
    this.model.add(big)

    // The cap is 10 x 7 mm and stands 2.5 mm proud, which from the resting angle is a sliver
    // a few pixels tall -- too small to hit reliably with a mouse, let alone a thumb. This box
    // is never drawn; it exists so the ray has a fair target. The case is raycast alongside it,
    // so a click that lands on the case in front of the box still counts as a miss.
    const hit = new THREE.Mesh(
      new THREE.BoxGeometry(BUTTON_HIT.deep, BUTTON_HIT.wide, BUTTON_HIT.tall),
      new THREE.MeshBasicMaterial(),
    )
    hit.visible = false
    hit.position.set(CASE.x1 + BUTTON_HIT.deep / 2 - 1.5, BIG_BUTTON.y, BIG_BUTTON.z)
    this.bigButtonHit = hit
    this.model.add(hit)

    for (const slot of SMALL_BUTTONS) {
      const small = new THREE.Mesh(smallGeo, cap)
      this.seat(small, smallGeo, "y", CASE.y1, slot.x, slot.z)
      this.model.add(small)
    }

    // The screen. The aperture is 70 x 50 mm and the panel is 240x320, so the UI's long axis runs
    // along the case's X: the controller is held with X vertical.
    const plane = new THREE.PlaneGeometry(1, 1)
    this.screenMesh = new THREE.Mesh(
      plane,
      new THREE.MeshBasicMaterial({ map: this.texture, toneMapped: false }),
    )
    this.fitScreen()
    this.orientTexture()
    this.model.add(this.screenMesh)

    // Centre the assembly on its own bounding box, so it turns about its middle rather than
    // about the corner the print layout happened to start from.
    const local = this.localBox()
    this.model.position.sub(local.getCenter(new THREE.Vector3()))
    // Fit against the box as the camera sees it at rest, which is after root stands it upright.
    this.root.updateMatrix()
    this.frameCamera(local.applyMatrix4(this.root.matrix))
  }

  /** The assembly's own bounding box.
   *
   *  Box3.setFromObject would be the obvious thing, but it measures in world space, and by the
   *  time the model lands the rig is already turned to its resting angle -- so that returns the
   *  axis-aligned box of a turned object, which is both larger than the case and off-centre. */
  private localBox() {
    const box = new THREE.Box3()
    for (const child of this.model.children) {
      const mesh = child as THREE.Mesh
      if (!mesh.geometry) continue
      mesh.geometry.computeBoundingBox()
      mesh.updateMatrix()
      box.union(mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrix))
    }
    return box
  }

  /** Stand a printed-flat button part up in a wall opening. */
  private seat(
    mesh: THREE.Mesh,
    geo: THREE.BufferGeometry,
    axis: "x" | "y",
    plane: number,
    along: number,
    z: number,
  ) {
    geo.computeBoundingBox()
    const bb = geo.boundingBox!
    const size = bb.getSize(new THREE.Vector3())
    const mid = bb.getCenter(new THREE.Vector3())

    // Move the part's own centre to the origin, then stand it up.
    mesh.geometry = geo
    if (axis === "x") {
      mesh.rotation.set(0, Math.PI / 2, 0)
      mesh.position.set(plane + size.z / 2 - SCREEN_INSET, along, z)
    } else {
      mesh.rotation.set(-Math.PI / 2, 0, 0)
      mesh.position.set(along, plane + size.z / 2 - SCREEN_INSET, z)
    }
    // rotation moves the part about its own origin, which is not its centre; correct for that.
    const offset = mid.clone().applyEuler(mesh.rotation)
    mesh.position.sub(offset)
  }

  /** The physical panel: a fixed rectangle in the aperture, 3:4 like the 240x320 it is.
   *
   *  Its size does not depend on what the UI is currently doing. Rotating the UI to Landscape
   *  turns the image on the glass, not the glass -- so that is handled on the texture. */
  private fitScreen() {
    if (!this.screenMesh) return
    const alongX = APERTURE.x1 - APERTURE.x0 // 70 mm, the panel's long axis
    const alongY = APERTURE.y1 - APERTURE.y0 // 50 mm, its short one

    let h = alongX
    let w = (h * 240) / 320
    if (w > alongY) {
      w = alongY
      h = (w * 320) / 240
    }
    this.screenMesh.geometry.dispose()
    // Local width runs along the case's Y and local height along its X, once the rotation
    // below puts the texture's "up" on +X.
    this.screenMesh.geometry = new THREE.PlaneGeometry(w, h)
    this.screenMesh.rotation.set(0, 0, -Math.PI / 2)
    this.screenMesh.position.set(
      (APERTURE.x0 + APERTURE.x1) / 2,
      (APERTURE.y0 + APERTURE.y1) / 2,
      CASE.z1 - SCREEN_INSET,
    )
  }

  /** Landscape renders 320x240 into the same physical panel, so turn the image, not the plane. */
  private orientTexture() {
    const landscape = this.source.width > this.source.height
    this.texture.center.set(0.5, 0.5)
    this.texture.rotation = landscape ? -Math.PI / 2 : 0
  }

  private frameCamera(box: THREE.Box3) {
    const size = box.getSize(new THREE.Vector3())
    // Not the bounding sphere: the case is 19 mm thick against 75 long, and a sphere around
    // that is mostly empty, which pushes the camera far enough back to leave the demo small.
    // What actually matters is how wide and tall it gets as it turns, which for a box is the
    // diagonal of the face in play.
    this.fitHalf = {
      w: Math.hypot(size.x, size.z) * 0.5,
      h: Math.hypot(size.y, size.z) * 0.5,
    }
    this.applyFit()
  }

  /** Pull the camera back just far enough for the current viewport shape. */
  private applyFit() {
    if (this.fitHalf.h === 0) return
    const halfFovY = (this.camera.fov * Math.PI) / 360
    const tanY = Math.tan(halfFovY)
    const tanX = tanY * this.camera.aspect
    // Whichever axis runs out first decides, so a narrow phone crops nothing.
    const dist = Math.max(this.fitHalf.h / tanY, this.fitHalf.w / tanX)
    this.camera.position.set(0, 0, dist * 1.06)
    this.camera.lookAt(0, 0, 0)
  }

  // ─── Interaction ────────────────────────────────────────────────────────────────────────────

  private bindPointer() {
    const el = this.renderer.domElement
    el.addEventListener("pointerdown", this.onDown)
    el.addEventListener("pointermove", this.onMove)
    el.addEventListener("pointerup", this.onUp)
    el.addEventListener("pointercancel", this.onUp)
  }

  /** Where a client point lands on the screen mesh, in canvas pixels, or null if it misses. */
  private pick(e: PointerEvent): { screen: ScreenHit | null; button: boolean } {
    const r = this.renderer.domElement.getBoundingClientRect()
    this.ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1))
    this.raycaster.setFromCamera(this.ndc, this.camera)

    // The case is in here only to occlude: whichever of the three the ray reaches first wins.
    const targets: THREE.Object3D[] = []
    if (this.screenMesh) targets.push(this.screenMesh)
    if (this.bigButtonHit) targets.push(this.bigButtonHit)
    if (this.caseMesh) targets.push(this.caseMesh)
    const hits = this.raycaster.intersectObjects(targets, false)
    if (hits.length === 0) return { screen: null, button: false }

    const hit = hits[0]
    if (hit.object === this.bigButtonHit) return { screen: null, button: true }
    if (hit.object !== this.screenMesh || !hit.uv) return { screen: null, button: false }
    return {
      screen: {
        x: Math.round(hit.uv.x * (this.source.width || 240)),
        y: Math.round((1 - hit.uv.y) * (this.source.height || 320)),
      },
      button: false,
    }
  }

  /** Keep tracking a drag that leaves the canvas.
   *
   *  setPointerCapture throws for a pointer the element does not currently own, and a capture
   *  that fails must never swallow the press that came with it. */
  private capture(e: PointerEvent) {
    try {
      this.renderer.domElement.setPointerCapture(e.pointerId)
    } catch {
      /* non-fatal: the drag just stops tracking once it leaves the canvas */
    }
  }

  private onDown = (e: PointerEvent) => {
    const { screen, button } = this.pick(e)
    this.last = { x: e.clientX, y: e.clientY }

    if (button) {
      this.pressedButton = true
      this.cb.onButton(true)
      this.capture(e)
      return
    }

    if (screen && this.focused) {
      this.pressedScreen = true
      this.cb.onScreen(screen, true)
      this.capture(e)
      return
    }

    if (screen && !this.focused) {
      // Clicking the screen while it is angled away means "let me use it", not "tap the UI".
      this.setFocused(true)
      return
    }

    this.orbiting = true
    this.capture(e)
  }

  private onMove = (e: PointerEvent) => {
    if (this.pressedButton) return
    if (this.pressedScreen) {
      const { screen } = this.pick(e)
      if (screen) this.cb.onScreen(screen, true)
      return
    }
    if (!this.orbiting) return

    const dx = e.clientX - this.last.x
    const dy = e.clientY - this.last.y
    this.last = { x: e.clientX, y: e.clientY }

    this.targetYaw += dx * 0.009
    // Touch keeps vertical drags for the page, which is why only a mouse changes pitch.
    if (e.pointerType === "mouse") {
      this.targetPitch = clamp(this.targetPitch - dy * 0.009, -0.9, 0.9)
    }
    if (this.focused) this.setFocused(false)
  }

  private onUp = (e: PointerEvent) => {
    if (this.pressedButton) this.cb.onButton(false)
    if (this.pressedScreen) {
      const { screen } = this.pick(e)
      this.cb.onScreen(screen, false)
    }
    this.pressedButton = false
    this.pressedScreen = false
    this.orbiting = false
    try {
      if (this.renderer.domElement.hasPointerCapture(e.pointerId))
        this.renderer.domElement.releasePointerCapture(e.pointerId)
    } catch {
      /* nothing to release */
    }
  }

  setFocused(on: boolean) {
    if (this.focused === on) return
    this.focused = on
    this.targetYaw = on ? FOCUSED.yaw : ANGLED.yaw
    this.targetPitch = on ? FOCUSED.pitch : ANGLED.pitch
    this.cb.onFocusChange(on)
  }

  isFocused() {
    return this.focused
  }

  // ─── Frame ──────────────────────────────────────────────────────────────────────────────────

  /** Called once per animation frame, after the firmware has repainted the source canvas. */
  render() {
    if (this.disposed) return

    // Ease towards the target pose. Framerate-independent enough for a demo, and it means a
    // focus change reads as the object turning rather than cutting.
    this.yaw += (this.targetYaw - this.yaw) * 0.12
    this.pitch += (this.targetPitch - this.pitch) * 0.12
    this.rig.rotation.set(this.pitch, this.yaw, 0)

    if (this.bigButton) {
      const want = this.pressedButton ? this.bigButtonHome - PRESS_TRAVEL : this.bigButtonHome
      this.bigButton.position.x += (want - this.bigButton.position.x) * 0.35
    }

    // The panel swaps dimensions when the UI rotates to Landscape.
    const dims = `${this.source.width}x${this.source.height}`
    if (this.screenMesh && this.lastCanvas !== dims) {
      this.lastCanvas = dims
      this.orientTexture()
    }

    this.texture.needsUpdate = true
    this.renderer.render(this.scene, this.camera)
  }

  private lastCanvas = ""

  private resize = () => {
    const w = this.mount.clientWidth || 360
    const h = this.mount.clientHeight || 460
    this.renderer.setSize(w, h, false)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
    this.applyFit()
  }

  dispose() {
    this.disposed = true
    window.removeEventListener("resize", this.resize)
    const el = this.renderer.domElement
    el.removeEventListener("pointerdown", this.onDown)
    el.removeEventListener("pointermove", this.onMove)
    el.removeEventListener("pointerup", this.onUp)
    el.removeEventListener("pointercancel", this.onUp)
    this.texture.dispose()
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh
      if (m.geometry) m.geometry.dispose()
      const mat = m.material as THREE.Material | THREE.Material[] | undefined
      if (Array.isArray(mat)) mat.forEach((x) => x.dispose())
      else mat?.dispose()
    })
    this.renderer.dispose()
    if (el.parentNode) el.parentNode.removeChild(el)
  }
}

function clamp(v: number, lo: number, hi: number) {
  return v < lo ? lo : v > hi ? hi : v
}
