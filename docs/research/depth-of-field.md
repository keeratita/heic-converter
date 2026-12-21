# Calibrating a simulated f-stop depth-of-field control

> Research note, created 2026-12-20. **This file was newly created** — the repo had no
> `docs/research/` convention before this note; the closest existing precedent is the
> root-level `WASM_DEPENDENCIES.md` design note. Research only: no source was modified.

Goal: calibrate the demo's f-stop dial (f/1.4 … f/16) so its background blur reads like
Apple's Portrait-mode depth control, for a HEIC→web converter that decodes a depth/disparity
plane alongside the raster. Every claim below carries its source; claims that rest on the
repo's own code cite the file and line.

## TL;DR

- Apple documents the *behavior* of its Depth Control slider but **not** the f-number→blur
  math. There is no public Apple model of the curve; matching it is calibration/approximation,
  not replication of a published formula.
- The **depth plane is the right per-pixel input**; the **EXIF f-number is the wrong driver**.
  The dial's f-number is a synthetic Portrait control, not the capture aperture in EXIF.
- Physically, blur radius ∝ `1/N` (aperture) × (distance from the focus plane). That shape is
  the defensible basis for the dial's radius table; the current table is already a rough
  `1/N` approximation, so the fix is calibration constants + blur quality, not a new input.
- The decoded raster is **already sharp**; the blur is purely additive. "f/16 = 0 px" is the
  correct floor — there is no baked-in optical blur to remove, only synthetic blur to add.

---

## Q1. How does Apple's Portrait-mode f-stop control map f-number to blur strength?

**Short answer: it is not publicly documented.** Apple's official docs describe what the
control *does*, never *how* the f-number maps to blur:

- "You can apply a depth-of-field effect that keeps your subject … sharp while creating a
  beautifully blurred foreground and background."
  — [Apple iPhone User Guide, *Take portraits*](https://support.apple.com/guide/iphone/take-portraits-iphd7d3a91a2/ios)
- "Use the Depth Control slider to adjust the level of background blur in your portraits."
  — same page, *Adjust the background blur*.
- In Photos: "Tap Portrait, then drag the Depth Control slider … to increase or decrease the
  background blur effect. **A gray dot marks the original depth value for the photo.**"
  — [Apple iPhone User Guide, *Edit Portrait mode photos*](https://support.apple.com/guide/iphone/edit-portrait-mode-photos-iph310a9a220/27/ios/27)
- "When you select a new subject, the background blur automatically adjusts so the new subject
  appears sharp and in focus." (focus point re-anchors the blur) — same page, *Change the
  focus point of a portrait*.

What these establish:

1. The f-number scale is a **UI metaphor** for blur strength. Apple never publishes the
   mapping from the chosen f-number to a per-pixel blur radius.
2. The slider has a marked **default/original** position ("gray dot") — i.e. there is a
   "natural" depth-of-field anchor, but its value is the photo's captured depth, not a
   published EXIF number.
3. Changing the **focus point** re-renders the blur — confirming the blur is computed from a
   depth map + focus anchor, not baked into the pixels.

**Access limitation (honesty note):** `developer.apple.com` is a client-rendered SPA and could
not be fetched from this environment, so I could not inspect any PhotoCore/Depth API or Apple
ML depth documentation directly. Based on the reachable primary sources (Apple support docs),
**no public Apple artifact documents the f-stop→blur curve**. The depth *data* is standardized
(see Q2); the *rendering curve* is proprietary to Apple's Camera/Photos apps. Any calibration
here is therefore an approximation, and should be presented as such — not as "matching Apple's
algorithm."

**What *is* standardized** is the depth signal itself. HEIF (ISO/IEC 23008-12) stores depth as
an **auxiliary image item**:

- "Auxiliary image items: Storage of image data, such as an alpha plane or a **depth map**,
  which complements another image item."
  — [Wikipedia, *High Efficiency Image File Format*](https://en.wikipedia.org/wiki/High_Efficiency_Image_File_Format)
  (standard: [ISO/IEC 23008-12](https://www.iso.org/standard/89035.html); developed by MPEG).
- libheif confirms the same surface: "alpha channels, **depth maps**, thumbnails, auxiliary
  images" — [libheif README](https://github.com/strukturag/libheif).

So: the file's 576×768 depth plane is exactly the signal Apple's Portrait control grades.
The user's test photo carries it; this repo already decodes it (see Q4). The f-stop dial is a
synthetic strength control on top of that plane.

---

## Q2. Should blur radius be derived from EXIF f-number + focal length + depth plane?

**The depth plane: yes (it is the per-pixel weighting signal). The EXIF f-number: no.**

### The physically correct relationship

For a real lens focused at distance `s`, an object at distance `D`, focal length `f`, f-number
`N`, the **blur disk diameter** on the sensor is (Wikipedia, *Depth of field*, §Foreground and
background blur — [link](https://en.wikipedia.org/wiki/Depth_of_field)):

```
x_d = |D − s|                          (distance from the plane of focus)
b   = (f · m_s / N) · x_d / (s ± x_d)  (− foreground, + background;  s ± x_d = D)
    ≈ (f² / N) · |1/s − 1/D|           (for s ≫ f)
```

In sensor pixels, divide by the pixel pitch `p`: `b_px = b / p`. Two consequences:

- **`b ∝ 1/N`** — "Reducing the aperture diameter (increasing the f-number) narrows the cones
  of light … so the blur spots of out-of-focus points become smaller." —
  [Wikipedia, *Depth of field*, §Effect of lens aperture](https://en.wikipedia.org/wiki/Depth_of_field)
- **`b` grows with distance from the focus plane** — "The blur increases with the distance from
  the subject; when b is less than the circle of confusion, the detail is within the depth of
  field." — same section.

The companion depth-of-field formula is `DOF ≈ 2·u²·N·c / f²` (u = subject distance, c =
acceptable CoC): "Depth of field changes linearly with f-number and circle of confusion, but
changes in proportion to the square of the distance to the subject and inversely in proportion
to the square of the focal length." — [Wikipedia, *Depth of field*](https://en.wikipedia.org/wiki/Depth_of_field).
"Acceptably sharp" means the blur spot is smaller than the **circle of confusion** (CoC); a
common full-frame limit is `d/1500 ≈ 0.029 mm`. — [Wikipedia, *Circle of confusion*](https://en.wikipedia.org/wiki/Circle_of_confusion).

### Why the EXIF f-number is the wrong driver here

1. **Different quantity.** EXIF `FNumber` (tag 33437) is the **capture aperture** the real
   lens used. The Portrait dial's f-number is a **synthetic, post-capture** control (Apple's
   docs above). They are unrelated: a photo captured at f/1.78 can be re-rendered at a
   simulated f/1.4 or f/16. Deriving blur from EXIF conflates the two.
2. **The full CoC model is under-determined anyway.** `b ≈ (f²/N)·|1/s − 1/D|` needs *metric*
   scene depths `D` and a focus distance `s`. A decoded depth plane is a normalized/disparity
   value, not meters, and EXIF carries **no focus distance**. HEIF *can* carry metric bounds
   (`z_near`/`z_far`/`d_min`/`d_max` in the depth representation info — see below), but they are
   optional and often absent, and focus distance is never stored. So a physically exact CoC
   computation is not available for a typical Portrait HEIC.
3. **Apple's look is not a physically exact lens simulation.** It is a depth-map-driven
   synthetic blur (Q1). Chasing exact optics would not reproduce the Apple feel regardless.

The repo already reads the EXIF values if a caller wants them — `FNumber` (33437) and
`FocalLength` (37386) via `getHeicInfo`
(`src/inspect-walker.ts:498-515`, typed in `src/inspect.ts:102-107`) — but they should inform
*labeling/anchoring*, not drive the radius.

### The depth plane *is* the right signal

libheif (pinned `v1.23.7`, the version this repo builds) exposes the depth channel and its
representation — [`heif_aux_images.h`](https://github.com/strukturag/libheif/blob/v1.23.7/libheif/api/libheif/heif_aux_images.h)
(local: `build-wasm/src/libheif/libheif/api/libheif/heif_aux_images.h:36-97`):

```c
heif_depth_representation_type:
  uniform_inverse_Z   = 0
  uniform_disparity   = 1
  uniform_Z           = 2
  nonuniform_disparity= 3
```

plus `heif_depth_representation_info { z_near, z_far, d_min, d_max, … }` (lines 61-83). These
are parsed from an HEVC SEI message with `payload_id == 177`
([`hevc_boxes.cc`](https://github.com/strukturag/libheif/blob/v1.23.7/libheif/codecs/hevc_boxes.cc),
local `build-wasm/src/libheif/libheif/codecs/hevc_boxes.cc:427-489,546`). This repo's C++
wrapper already surfaces the plane through `DepthResult { has, count, width, height, stride,
representation, … }` (`build-wasm/wrapper/main.cpp:534-551`), and the JS depth pass consumes
it (`src/render/depth-blur.ts`).

**Polarity note:** because the representation can be disparity, inverse-Z, or Z, the blur weight
must be invariant under a global flip. The repo does this correctly — weight is
`|depth − focus|` (`src/render/depth-blur.ts:151-164`), which is sign-agnostic, matching libheif's
four representation types.

---

## Q3. What makes f/16 "fully sharp" and f/1.4 "maximum blur"? Is it ∝1/N, ∝depth, or both?

**Both, multiplicatively.** From Q2's physics:

- **Aperture term `1/N`:** smaller f-number → larger blur. This is the *global strength* the
  dial sets. f/1.4 (largest `1/N`) = maximum blur; f/16 (smallest `1/N`) = minimum blur.
- **Depth term `x_d` / `|depth − focus|`:** per-pixel, blur grows with distance from the focus
  plane. This is what makes the *subject* sharp and the *background* soft at any f-stop.

So the implementable model is:

```
blur_weight(pixel) = g(|depth(pixel) − focus_depth|)     (0 at focus → 1 far away)
blur_radius(N)    = R_max · h(N)                          (h decreasing in N, e.g. ∝ 1/N)
per-pixel mix     = blur_weight · blur_radius             (sharp ↔ blurred layer)
```

This is exactly the shape `src/render/depth-blur.ts` already implements: a per-pixel weight
`(|d − focus| / maxDelta)^1.3` (lines 151-164) mixed between the sharp raster and a full-radius
blurred layer (lines 215-226). The **dial only changes `blur_radius`** (the `radius` argument);
the depth weighting is independent of it.

**Is there a standard "f-stop → blur" curve?** No single standard exists, and Apple publishes
none (Q1). The physically motivated choice is `h(N) ∝ 1/N` (since `b ∝ 1/N`). Note the full-frame
f-stop series is geometric (each stop = √2× the previous), so `1/N` is also geometric — a natural
basis for a table. There is **no** requirement that f/16 be mathematically zero blur: physically
f/16 gives a *small* blur below the CoC threshold ("acceptably sharp"). Mapping f/16 → 0 px is a
**design floor** meaning "add no synthetic blur," which is a legitimate and common choice — but
it is a calibration decision, not a law of optics.

---

## Q4. Concrete recommendation for the demo

### Current state (what the code does today)

- Dial stops and radii — `docs/demo.js:79,83`:
  `DEPTH_STOPS = [1.4, 2, 2.8, 4, 5.6, 8, 11, 16]`,
  `DEPTH_BLUR_PX = [64, 48, 36, 24, 16, 8, 3, 0]`.
- Radii are scaled by source width — `docs/demo.js:87-88`:
  `scale = sourceWidth / 480`, `blur = round(DEPTH_BLUR_PX[i] * scale)`, so the look is
  invariant across preview/export sizes.
- Per-pixel grading — `src/render/depth-blur.ts:151-164` (weight `|d − focus|^1.3`), mixed
  RGB-only at lines 215-226.

### Should the demo read the EXIF f-number? **No.**

The dial's f-number is a synthetic Portrait control (Q1), not the capture aperture (Q2). Reading
EXIF `FNumber` to *drive* the radius would mislabel a synthetic control as a physical one and
would not reproduce Apple's behavior. EXIF `FNumber`/`FocalLength` may optionally be used to
**label** the photo's *captured* DoF (e.g. place the "gray dot"-style original anchor), but the
radius must come from the dial + depth plane.

### Recommended calibration

Keep the **shape** (it is already ≈ `1/N`), and fix the **constants** and **quality**:

1. **Use a `1/N`-shaped, floor-anchored table.** A clean, defensible formula (monotonic, 0 at
   the largest stop, `R_max` at the smallest):

   ```
   radius(N) = R_max · (1/N − 1/N_max) / (1/N_min − 1/N_max)
   ```

   with `N_min = 1.4`, `N_max = 16`. Example at `R_max = 48` (lowered from 64 — see #2):

   | f-stop | 1.4 | 2 | 2.8 | 4 | 5.6 | 8 | 11 | 16 |
   | --- | --- | --- | --- | --- | --- | --- | --- | --- |
   | radius (px) | 48 | 32 | 22 | 14 | 9 | 5 | 2 | 0 |

   This is smoother and less aggressive in the mid stops than the current
   `[64, 48, 36, 24, 16, 8, 3, 0]`, directly addressing "f/1.4 too blur" (lower `R_max`) and
   "f/16 clearly sharper" (steeper falloff toward the floor). Tune `R_max` to taste; the formula
   regenerates the whole table.

2. **Lower `R_max` if f/1.4 reads "too blur."** The current 64 px (≈13% of a 480 px preview,
   scaled up for a 3024 px source) is an aggressive Gaussian. A Portrait-style maximum is usually
   more moderate; start around 40-50% of the current value and tune against the test photo.

3. **Keep f/16 = 0 px as the floor, and say why.** The decoded raster is already sharp (there is
   **no baked-in blur to remove** — the original's natural DoF is already in the pixels; the dial
   only *adds* synthetic blur). f/16 = 0 means "add nothing," i.e. the original. If f/16 still
   reads soft, the cause is elsewhere (see #4), not the radius table.

4. **Treat "ashy" as a blur-*quality* issue, not a radius issue.** The repo already mixes RGB
   only to avoid the alpha-edge darkening ("ash" cast) documented at
   `src/render/depth-blur.ts:215-226`. Any remaining milky/low-contrast look comes from a plain
   Gaussian kernel averaging background detail toward the mean; a larger radius will not fix it.
   Improving the kernel (edge-aware / higher-quality downsample-blur-upsample, or preserving more
   local contrast) is the lever. This is a rendering-quality follow-up, distinct from calibration.

5. **Mind the depth-plane resolution.** The plane (576×768) is ~5× smaller per axis than the
   raster (3024×4032); the JS pass nearest-neighbour-samples it (`xs[]` precompute,
   `src/render/depth-blur.ts:147-150,207-211`), which can make weight boundaries blocky/harsh.
   Bilinear sampling of the plane would soften the subject/background transition.

6. **Keep scale-invariance.** Radii stay in source pixels and scale by `sourceWidth/480`
   (`docs/demo.js:87-88`) so preview and Original export grade identically.

### Pitfalls checklist

- **Do not** wire EXIF `FNumber` into the radius (it is the capture aperture, not the synthetic
  dial value).
- **Do not** try to "unblur" — the raster is sharp; blur is additive only.
- **Do** keep `|depth − focus|` (polarity-invariant) so disparity/inverse-Z/Z planes all grade
  correctly (libheif's four representation types, Q2).
- **Do** keep the radius table monotonic and floored at f/16 = 0.
- **Do** present the result as an Apple-*inspired* approximation; Apple's curve is unpublished (Q1).

---

## Sources

Primary / authoritative:

- Apple iPhone User Guide — *Take portraits* (Depth Control slider behavior):
  <https://support.apple.com/guide/iphone/take-portraits-iphd7d3a91a2/ios>
- Apple iPhone User Guide — *Edit Portrait mode photos* (Depth Control, gray-dot original depth,
  focus-point re-anchor):
  <https://support.apple.com/guide/iphone/edit-portrait-mode-photos-iph310a9a220/27/ios/27>
- libheif (pinned `v1.23.7`) — depth API & representation types:
  <https://github.com/strukturag/libheif/blob/v1.23.7/libheif/api/libheif/heif_aux_images.h>
  (local: `build-wasm/src/libheif/libheif/api/libheif/heif_aux_images.h`)
- libheif — depth representation SEI parsing (`payload_id 177`):
  <https://github.com/strukturag/libheif/blob/v1.23.7/libheif/codecs/hevc_boxes.cc>
  (local: `build-wasm/src/libheif/libheif/codecs/hevc_boxes.cc`)
- libheif README — "depth maps" support, ISO/IEC 23008-12:
  <https://github.com/strukturag/libheif>
- ISO/IEC 23008-12 (HEIF) landing page: <https://www.iso.org/standard/89035.html>
- Wikipedia — *High Efficiency Image File Format* (depth map = auxiliary image item; standard
  number; MIAF): <https://en.wikipedia.org/wiki/High_Efficiency_Image_File_Format>
- Wikipedia — *Depth of field* (blur disk `b = (f·m_s/N)·x_d/(s±x_d)`; `DOF ≈ 2u²Nc/f²`;
  aperture effect): <https://en.wikipedia.org/wiki/Depth_of_field>
- Wikipedia — *Circle of confusion* (CoC limit `d/1500`; blur spot vs. acceptably sharp):
  <https://en.wikipedia.org/wiki/Circle_of_confusion>

Repo-internal evidence (primary for "what the code does"):

- `docs/demo.js:79,83,87-88` — `DEPTH_STOPS`, `DEPTH_BLUR_PX`, source-width scaling.
- `src/render/depth-blur.ts:147-164,207-226` — depth weighting, nearest-neighbour plane
  sampling, RGB-only mix ("ash" cast note).
- `build-wasm/wrapper/main.cpp:534-551` — `DepthResult` (width/height/stride/representation).
- `src/inspect-walker.ts:498-515`, `src/inspect.ts:102-107` — EXIF `FNumber` (33437) /
  `FocalLength` (37386) are already read by `getHeicInfo`.

Limitations:

- `developer.apple.com` is client-rendered and could not be fetched here; the "no documented
  Apple f-stop→blur model" conclusion rests on the reachable Apple support docs, which describe
  behavior only. Apple's exact curve is proprietary.
- ISO/IEC 23008-12 full text is paywalled; the depth-as-auxiliary-image claim is corroborated by
  the libheif implementation (which the repo builds) and the Wikipedia HEIF summary.