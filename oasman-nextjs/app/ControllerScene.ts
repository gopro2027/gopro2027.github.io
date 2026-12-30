import * as THREE from "three"
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js"

/**
 * The controller, in three dimensions: the printed case from the firmware repo, with the real
 * firmware UI running on a texture in the screen aperture and the BOOT button clickable.
 *
 * Vanilla Three.js on purpose, for the same reason PCBViewer.tsx is: @react-three/fiber bundles a
 * react-reconciler that reads React-version-specific internals, and breaks when the host app's
 * React differs from what fiber expects.
 *
 * Geometry note: the STLs are a print layout, not an assembly. The case sits at X 26.76..102.06,
 * Y -86.75..-33.75, Z 0..19 (millimetres) and the button cap lies flat on the bed beside it, so
 * everything below seats it. Every constant here was measured off the mesh rather than guessed.
 */

/** Where scripts/build-lvgl-demo.mjs puts the split shells and the etch mask. */
const MODELS = "/models"

// ─── Measured from controller-case.stl ────────────────────────────────────────────────────────
/** Outer faces of the case, in model millimetres. */
const CASE = { x0: 26.76, x1: 102.06, y0: -86.75, y1: -33.75, z0: 0, z1: 19 }

/** The 12.9 x 7.4 mm opening in the +X wall. Not a button: the USB-C port lives behind it. */
const USB_C = { y: -60.25, z: 11.09 }

/** The two 5.2 x 3.2 mm openings in the +Y wall.
 *
 *  +X points down on screen (see ROOT_TURN), so the smaller X is the upper of the two: that one
 *  is the BOOT button, and the lower is power. The firmware reads both. */
const BOOT_BUTTON = { x: 41.71, z: 11.45 }
const POWER_BUTTON = { x: 57.3, z: 11.45 }

/** The four countersunk holes in the rear face, at z = 0. */
const SCREWS = { x: [34.28, 94.29], y: [-80.7, -39.8], dia: 5.3 }

/** The etched badge on the rear, sized to clear the screws. */
const ETCH = { x: 64.41, y: -60.25, size: 30 }

/** The invisible target around each button, in millimetres: roomy enough to hit.
 *
 *  Narrower than the 15.6 mm between them, so a click never picks the wrong one. */
const BUTTON_HIT = { wide: 12, tall: 11, deep: 7 }
/** How far the button sinks when pressed, in millimetres. */
const PRESS_TRAVEL = 0.9
/** How far a button cap sits into its wall, in millimetres. */
const CAP_INSET = 0.6

/** The cover glass is bonded over the whole front, so it runs out to the case's own rounded
 *  corners rather than sitting down inside the aperture. Fitting the mesh gives 2.49 mm at the
 *  -X end and 2.80 at the +X; this is the larger of the two, so the glass never overhangs. */
const CORNER_R = 2.8

/** The black border between the glass edge and the lit area, in millimetres.
 *
 *  Measured from the outside of the case, which is where the glass now reaches. Sides are even;
 *  whatever is left along the case's length after a 240x320 panel goes above and below, the
 *  larger share below: 4.0 up, 6.0 down. */
const BEZEL = { side: 2, top: 4 }

/** The case is 75 mm along X and 53 along Y, and it is held with X upright -- a tall remote.
 *
 *  -PI/2 and not +PI/2: that puts the USB-C opening at the bottom and the two buttons on the top
 *  right, which is how the case is actually held. The screen plane is turned to match, below. */
const ROOT_TURN = -Math.PI / 2

const CASE_COLOR = 0x15171c
const BUTTON_COLOR = 0x2b2f38
const METAL_COLOR = 0x8b9099
const DARK_COLOR = 0x05060a
const ETCH_COLOR = 0x737b88

export type ScreenHit = { x: number; y: number }

/** The two buttons on the case's top right, top to bottom. */
export type ButtonKind = "boot" | "power"

export type SceneCallbacks = {
  /** A pointer landed on the screen, in canvas pixels. */
  onScreen: (hit: ScreenHit | null, down: boolean) => void
  /** One of the two side buttons went down or up. */
  onButton: (kind: ButtonKind, down: boolean) => void
  /** The user asked to look at the screen head-on, by clicking it while angled away. */
  onFocusChange: (focused: boolean) => void
}

/** The resting pose: angled, so it reads as an object rather than a picture of one.
 *
 *  After ROOT_TURN the button wall's normal points along +X, and a camera on +Z sees that face
 *  only while the yaw is negative. A button nobody can see is a button nobody presses. */
const ANGLED = { yaw: -0.62, pitch: 0.42 }
/** Head-on, for actually using the UI. */
const FOCUSED = { yaw: 0, pitch: 0 }

/** A rounded rectangle, the shape of the case's front. Built in the XY plane, centred. */
function roundedRect(w: number, h: number, r: number) {
  const s = new THREE.Shape()
  const x = w / 2 - r
  const y = h / 2 - r
  s.absarc(x, y, r, 0, Math.PI / 2, false)
  s.absarc(-x, y, r, Math.PI / 2, Math.PI, false)
  s.absarc(-x, -y, r, Math.PI, Math.PI * 1.5, false)
  s.absarc(x, -y, r, Math.PI * 1.5, Math.PI * 2, false)
  s.closePath()
  return s
}

/** A rounded-end slot, the shape of a USB-C mouth. Built in the XY plane. */
function stadium(w: number, h: number) {
  const s = new THREE.Shape()
  const r = h / 2
  const x = Math.max(w / 2 - r, 0.001)
  s.absarc(x, 0, r, -Math.PI / 2, Math.PI / 2, false)
  s.absarc(-x, 0, r, Math.PI / 2, Math.PI * 1.5, false)
  s.closePath()
  return s
}

/** Extrude a shape `depth` deep and pull it back, so it occupies local z -depth..0. */
function extrudeBack(shape: THREE.Shape, depth: number) {
  const g = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments: 12 })
  g.translate(0, 0, -depth)
  return g
}

export class ControllerScene {
  private renderer: THREE.WebGLRenderer
  private scene = new THREE.Scene()
  private camera: THREE.PerspectiveCamera
  private root = new THREE.Group()
  private model = new THREE.Group()
  private rig = new THREE.Group()

  private screenMesh: THREE.Mesh | null = null
  /** The dark glass filling the aperture, which the lit area sits inside. */
  private glassMesh: THREE.Mesh | null = null
  private caseMesh: THREE.Mesh | null = null
  /** The two caps, each with the invisible stand-in the ray actually hits and the resting Y the
   *  cap returns to. Same printed part, same behaviour; only what the firmware does with the
   *  press differs. */
  private buttons: { kind: ButtonKind; mesh: THREE.Mesh; hit: THREE.Mesh; home: number }[] = []
  private texture: THREE.CanvasTexture
  private etchTexture: THREE.Texture | null = null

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
  private pressedButton: ButtonKind | null = null
  private last = { x: 0, y: 0 }
  private fitHalf = { w: 0, h: 0 }
  private lastCanvas = ""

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
    this.root.rotation.z = ROOT_TURN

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
    const [caseGeo, capGeo] = await Promise.all([
      loader.loadAsync(`${MODELS}/controller-case.stl`),
      loader.loadAsync(`${MODELS}/controller-button.stl`),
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

    // Both caps are the same printed part, seated in the two +Y wall openings. BOOT is the upper
    // one, nearer the top of the case as it is held; power is below it.
    for (const [kind, at] of [
      ["boot", BOOT_BUTTON],
      ["power", POWER_BUTTON],
    ] as const) {
      const mesh = new THREE.Mesh(capGeo, cap)
      this.seat(mesh, capGeo, at.x, at.z)
      this.model.add(mesh)

      // The cap is 6.4 x 4.4 mm and stands 2.5 mm proud, which from the resting angle is a sliver
      // a few pixels tall -- too small to hit reliably with a mouse, let alone a thumb. This box
      // is never drawn; it exists so the ray has a fair target. The case is raycast alongside it,
      // so a click that lands on the case in front of the box still counts as a miss. The two
      // boxes are 15.6 mm apart and 12 wide, so they do not overlap.
      const hit = new THREE.Mesh(
        new THREE.BoxGeometry(BUTTON_HIT.wide, BUTTON_HIT.deep, BUTTON_HIT.tall),
        new THREE.MeshBasicMaterial(),
      )
      hit.visible = false
      hit.position.set(at.x, CASE.y1 + BUTTON_HIT.deep / 2 - 1.5, at.z)
      this.model.add(hit)

      this.buttons.push({ kind, mesh, hit, home: mesh.position.y })
    }

    this.model.add(this.buildUsbC())
    this.model.add(this.buildScrews())

    // The glass, over the whole front and out to the case's own corners. It is bonded on rather
    // than dropped into the aperture, so it covers the rim too -- set down inside the opening it
    // leaves a step around the edge, which is not what the device looks like.
    this.glassMesh = new THREE.Mesh(
      new THREE.ShapeGeometry(roundedRect(CASE.y1 - CASE.y0, CASE.x1 - CASE.x0, CORNER_R), 16),
      new THREE.MeshStandardMaterial({ color: 0x050607, roughness: 0.22, metalness: 0.1 }),
    )
    this.glassMesh.rotation.set(0, 0, Math.PI / 2)
    this.glassMesh.position.set(
      (CASE.x0 + CASE.x1) / 2,
      (CASE.y0 + CASE.y1) / 2,
      CASE.z1 + 0.05, // a hair proud, the way cover glass sits
    )
    this.model.add(this.glassMesh)

    // The lit area, sat on the glass. The panel is 240x320, so the UI's long axis runs along the
    // case's X.
    this.screenMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: this.texture, toneMapped: false }),
    )
    this.fitScreen()
    this.orientTexture()
    this.model.add(this.screenMesh)

    // Centre the assembly on its own bounding box, so it turns about its middle rather than about
    // the corner the print layout happened to start from.
    const local = this.localBox()
    this.model.position.sub(local.getCenter(new THREE.Vector3()))
    // Fit against the box as the camera sees it at rest, which is after root stands it upright.
    this.root.updateMatrix()
    this.frameCamera(local.applyMatrix4(this.root.matrix))

    // Last, and allowed to fail quietly: the badge is decoration, not the demo.
    this.loadEtch()
  }

  /** Stand a printed-flat button cap up in its +Y wall opening. */
  private seat(mesh: THREE.Mesh, geo: THREE.BufferGeometry, x: number, z: number) {
    geo.computeBoundingBox()
    const bb = geo.boundingBox!
    const size = bb.getSize(new THREE.Vector3())
    const mid = bb.getCenter(new THREE.Vector3())

    // The cap is printed lying down, so its 2.5 mm thickness is along Z. Turning it about X stands
    // that thickness along Y, pointing out of the wall.
    mesh.rotation.set(-Math.PI / 2, 0, 0)
    mesh.position.set(x, CASE.y1 + size.z / 2 - CAP_INSET, z)
    // The turn happens about the part's own origin, which the print layout left far from its
    // centre; this puts the centre where it was asked for.
    mesh.position.sub(mid.clone().applyEuler(mesh.rotation))
  }

  /** The USB-C receptacle, recessed in the +X wall opening. */
  private buildUsbC() {
    const g = new THREE.Group()
    // Local X runs along the case's Y, local Y along its Z, and the extrusion inward along +X.
    g.setRotationFromMatrix(
      new THREE.Matrix4().makeBasis(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(1, 0, 0),
      ),
    )
    g.position.set(CASE.x1 - 0.8, USB_C.y, USB_C.z)

    const metal = new THREE.MeshStandardMaterial({
      color: METAL_COLOR,
      roughness: 0.32,
      metalness: 0.9,
    })
    const dark = new THREE.MeshStandardMaterial({ color: DARK_COLOR, roughness: 0.9 })

    // A real receptacle is 8.94 x 3.16 mm with 1.58 mm ends.
    const sleeve = new THREE.Mesh(extrudeBack(stadium(8.94, 3.16), 5), metal)
    g.add(sleeve)

    // Drawn a hair proud of the sleeve, so what reads is a dark mouth inside a metal rim. A hole
    // in the extruded shape would do the same job and bring winding rules with it.
    const mouth = new THREE.Mesh(extrudeBack(stadium(7.7, 2.0), 4.3), dark)
    mouth.position.z = 0.01
    g.add(mouth)

    const tongue = new THREE.Mesh(
      new THREE.BoxGeometry(6.6, 0.62, 1.7),
      new THREE.MeshStandardMaterial({ color: 0xb9bfc8, roughness: 0.5, metalness: 0.3 }),
    )
    tongue.position.set(0, 0, -1.6)
    g.add(tongue)

    // Backs the whole opening, so the case interior is not visible through the gap around the
    // connector -- the case cutout is 12.9 x 7.4, much larger than the port.
    const backing = new THREE.Mesh(new THREE.BoxGeometry(13.6, 8.1, 1), dark)
    backing.position.set(0, 0, -6.2)
    g.add(backing)

    return g
  }

  /** Four countersunk screws in the rear face. */
  private buildScrews() {
    const g = new THREE.Group()
    const steel = new THREE.MeshStandardMaterial({
      color: 0x20242b,
      roughness: 0.38,
      metalness: 0.85,
    })
    const socket = new THREE.MeshStandardMaterial({ color: 0x040507, roughness: 0.95 })

    for (const x of SCREWS.x) {
      for (const y of SCREWS.y) {
        // A countersunk head: wide at the rear face, tapering into the case.
        const head = new THREE.Mesh(
          new THREE.CylinderGeometry(SCREWS.dia / 2 - 0.15, 1.5, 1.6, 24),
          steel,
        )
        head.rotation.x = Math.PI / 2 // the cylinder's axis is Y by default; stand it along Z
        head.position.set(x, y, 0.82)
        g.add(head)

        // The hex socket, sunk just below the head's face.
        const hex = new THREE.Mesh(new THREE.CylinderGeometry(1.25, 1.25, 0.9, 6), socket)
        hex.rotation.x = Math.PI / 2
        hex.position.set(x, y, 0.42)
        g.add(hex)
      }
    }
    return g
  }

  /** The badge, etched into the rear face. */
  private loadEtch() {
    new THREE.TextureLoader().load(
      `${MODELS}/oasman-etch.png`,
      (tex) => {
        if (this.disposed) return
        this.etchTexture = tex
        const plane = new THREE.Mesh(
          new THREE.PlaneGeometry(ETCH.size, ETCH.size),
          new THREE.MeshStandardMaterial({
            color: ETCH_COLOR,
            alphaMap: tex,
            transparent: true,
            roughness: 0.95,
            metalness: 0,
            // Flat against an opaque face, so there is nothing behind it to sort against.
            depthWrite: false,
          }),
        )
        // Face out the back, with the badge upright: the case's -X is up on screen, and a viewer
        // behind it sees the case's -Y to their right.
        plane.setRotationFromMatrix(
          new THREE.Matrix4().makeBasis(
            new THREE.Vector3(0, -1, 0),
            new THREE.Vector3(-1, 0, 0),
            new THREE.Vector3(0, 0, -1),
          ),
        )
        // A hair proud of z = 0, or it fights the rear face for the same pixels. Model-local, so
        // the centring offset the group already carries applies to it too.
        plane.position.set(ETCH.x, ETCH.y, -0.02)
        this.model.add(plane)
      },
      undefined,
      () => {
        /* no badge; the controller is still the controller */
      },
    )
  }

  /**
   * The assembly's own bounding box.
   *
   * Box3.setFromObject would be the obvious thing, but it measures in world space, and by the time
   * the model lands the rig is already turned to its resting angle -- so that returns the
   * axis-aligned box of a turned object, which is both larger than the case and off-centre.
   */
  private localBox() {
    const box = new THREE.Box3()
    const walk = (o: THREE.Object3D, parent: THREE.Matrix4) => {
      o.updateMatrix()
      const m = parent.clone().multiply(o.matrix)
      const mesh = o as THREE.Mesh
      if (mesh.geometry) {
        mesh.geometry.computeBoundingBox()
        box.union(mesh.geometry.boundingBox!.clone().applyMatrix4(m))
      }
      for (const c of o.children) walk(c, m)
    }
    for (const child of this.model.children) walk(child, new THREE.Matrix4())
    return box
  }

  /** The physical panel: a fixed rectangle in the aperture, 3:4 like the 240x320 it is.
   *
   *  Its size does not depend on what the UI is currently doing. Rotating the UI to Landscape
   *  turns the image on the glass, not the glass -- so that is handled on the texture. */
  private fitScreen() {
    if (!this.screenMesh) return
    const w = CASE.y1 - CASE.y0 - BEZEL.side * 2 // 49 mm across
    const h = (w * 320) / 240 // 65.3 mm along, so the pixels stay square

    this.screenMesh.geometry.dispose()
    // Local width runs along the case's Y and local height along its X. +PI/2, not -PI/2: the
    // case is held USB-C down, so the UI's "up" is the case's -X.
    this.screenMesh.geometry = new THREE.PlaneGeometry(w, h)
    this.screenMesh.rotation.set(0, 0, Math.PI / 2)
    // -X is up, so the top bezel is measured from the case's low X edge. The remainder falls below
    // the panel, which is why the bottom border is the widest one.
    this.screenMesh.position.set(
      CASE.x0 + BEZEL.top + h / 2,
      (CASE.y0 + CASE.y1) / 2,
      CASE.z1 + 0.07, // just above the glass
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
    // Not the bounding sphere: the case is 19 mm thick against 75 long, and a sphere around that
    // is mostly empty, which pushes the camera far enough back to leave the demo small. What
    // actually matters is how wide and tall it gets as it turns, which for a box is the diagonal
    // of the face in play.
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

  /** Keep tracking a drag that leaves the canvas.
   *
   *  setPointerCapture throws for a pointer the element does not currently own, and a capture that
   *  fails must never swallow the press that came with it. */
  private capture(e: PointerEvent) {
    try {
      this.renderer.domElement.setPointerCapture(e.pointerId)
    } catch {
      /* non-fatal: the drag just stops tracking once it leaves the canvas */
    }
  }

  /** Where a client point lands, in canvas pixels for the screen, or null if it misses.
   *
   *  `glass` is the bezel: not somewhere to tap the UI, but still the screen as far as "let me
   *  look at this head-on" is concerned. */
  /** Scale the panel by the firmware's backlight, 0..1.
   *
   *  Everything the device does to its own brightness arrives through here: the slider in Screen
   *  Settings, the blackout while the splash renders, and the power code's dim-as-a-warning before
   *  a shutdown. 0 is what asleep and off look like. */
  setBrightness(level: number) {
    const mat = this.screenMesh?.material as THREE.MeshBasicMaterial | undefined
    mat?.color.setScalar(Math.min(1, Math.max(0, level)))
  }

  private pick(e: PointerEvent): { screen: ScreenHit | null; button: ButtonKind | null; glass: boolean } {
    const r = this.renderer.domElement.getBoundingClientRect()
    this.ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1))
    this.raycaster.setFromCamera(this.ndc, this.camera)

    // The case is in here only to occlude: whichever of the three the ray reaches first wins.
    const targets: THREE.Object3D[] = []
    if (this.screenMesh) targets.push(this.screenMesh)
    if (this.glassMesh) targets.push(this.glassMesh)
    for (const b of this.buttons) targets.push(b.hit)
    if (this.caseMesh) targets.push(this.caseMesh)
    const miss = { screen: null, button: null, glass: false }
    const hits = this.raycaster.intersectObjects(targets, false)
    if (hits.length === 0) return miss

    const hit = hits[0]
    const pressed = this.buttons.find((b) => b.hit === hit.object)
    if (pressed) return { screen: null, button: pressed.kind, glass: false }
    if (hit.object === this.glassMesh) return { screen: null, button: null, glass: true }
    if (hit.object !== this.screenMesh || !hit.uv) return miss
    return {
      screen: {
        x: Math.round(hit.uv.x * (this.source.width || 240)),
        y: Math.round((1 - hit.uv.y) * (this.source.height || 320)),
      },
      button: null,
      glass: false,
    }
  }

  private onDown = (e: PointerEvent) => {
    const { screen, button, glass } = this.pick(e)
    this.last = { x: e.clientX, y: e.clientY }

    if (button) {
      this.pressedButton = button
      this.cb.onButton(button, true)
      this.capture(e)
      return
    }

    if (screen && this.focused) {
      this.pressedScreen = true
      this.cb.onScreen(screen, true)
      this.capture(e)
      return
    }

    if ((screen || glass) && !this.focused) {
      // Clicking the screen while it is angled away means "let me use it", not "tap the UI". The
      // bezel counts: at this angle it is a couple of millimetres, and nobody aims for it.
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
    if (this.focused) {
      // Not setFocused(false), which would snap the pose back to the resting angle and only then
      // apply the drag. Turning something you are looking at should start where it is.
      this.focused = false
      this.cb.onFocusChange(false)
    }
  }

  private onUp = (e: PointerEvent) => {
    if (this.pressedButton) this.cb.onButton(this.pressedButton, false)
    if (this.pressedScreen) {
      const { screen } = this.pick(e)
      this.cb.onScreen(screen, false)
    }
    this.pressedButton = null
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

    // Ease towards the target pose. Framerate-independent enough for a demo, and it means a focus
    // change reads as the object turning rather than cutting.
    this.yaw += (this.targetYaw - this.yaw) * 0.12
    this.pitch += (this.targetPitch - this.pitch) * 0.12
    this.rig.rotation.set(this.pitch, this.yaw, 0)

    for (const b of this.buttons) {
      // The cap stands proud along +Y, so a press sinks it the other way.
      const want = this.pressedButton === b.kind ? b.home - PRESS_TRAVEL : b.home
      b.mesh.position.y += (want - b.mesh.position.y) * 0.35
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
    this.etchTexture?.dispose()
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
