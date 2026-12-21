# Test fixtures

Committed `.heic` files are canonical bytes; decode behavior is pinned per
file in `test/unit/wasm-golden.test.ts` (`FIXTURE_GOLDENS`). Real-camera
files carry provenance below — regenerate synthetic ones only by following
the documented commands, never by re-encoding with a newer tool and hoping.

## `iphone17-pro-max-udr.heic`

- **Source:** original iPhone 17 Pro Max photo (`IMG_4863.HEIC`), owner-
  contributed for this repository's test corpus (2026-12-16).
- **Why it exists:** the first real-camera fixture — a 24.5 MP tiled HEVC
  grid with a `tmap` gain map, Apple UDR aux items (`hdrgainmap`, semantic
  masks, linear thumbnail), `irot` present at rotation 0, Display P3 +
  BT.2020 color, and a populated EXIF/GPS IFD. Encoder-made fixtures exercise
  none of this. It is the fixture behind the README's verified
  new-iPhone-compatibility claim.
- **Privacy surgery:** the GPS IFD's value bytes were zeroed **in place** by
  `zero-gps.mjs` (55 bytes, offsets 98359–98626) — file length, container
  structure, and every other byte are identical, so the decode is
  byte-authentic except the coordinates (Null Island). Pixels are provably
  unaffected: the RGBA sha256 matches the pre-surgery original.
  - sha256 before zeroing (original): `b2e235faff1a28733c6d72d8a7177609482d6df98f7eda5d83b74138afe7ecee`
  - sha256 as committed: `89fb47c50bd9d283bd316fc32e600f71b6efd6c49418693482f0c149265cfe2a`
- **Decode pin:** 5712×4284, `orientation: undefined` (the container `irot`
  suppresses EXIF-274 reporting per the orientation policy; the stored tag is
  `1` anyway), `exif` block 3014 bytes.

## `zero-gps.mjs`

`node test/fixtures/zero-gps.mjs <file.heic>` — locates the `Exif\0\0` +
TIFF payload by signature, walks IFD0 → GPS IFD (tag 34853), and zeroes every
GPS entry's value bytes in place. Fails without touching the file if the
container does not parse as expected. Run the wasm-golden suite afterwards;
the pinned `rgbaSha256` is the durable proof the surgery moved no pixels.

## `multi-image.heic`

- **Source:** generated locally 2026-12-19 with the host `heif-enc`
  (libheif 1.23.4): `heif-enc -o multi-image.heic red.png green.png`, where
  `red.png`/`green.png` are 64×64 solid-color PNGs (`magick -size 64x64
  xc:red` / `xc:rgb(0,255,0)`).
- **Why it exists:** a two-image HEIC collection — the burst-shaped container
  every single-image fixture lacks. `getHeicInfo` counts 2 top-level images;
  the decoder returns the **primary** item (id=1, red). The fixture behind
  `decodeHeicAll()`, the multi-image raw-decode entry point.
- **sha256 as committed:** `c73a1651bcad2f55d568e57c69b003bfd67bbbd648dea6a6d3cfc650313d9615` (482 bytes).
- **Decode pin:** 64×64 primary, `orientation: undefined`, no Exif item (see
  `FIXTURE_GOLDENS`). Also listed in `MUTATED_FIXTURES` — its rows extend the
  hostile corpus to a multi-image container; the file is small, so the suite
  runtime concern that kept the 2.9 MB iPhone fixture out of the mutation
  corpus does not apply here.

## `portrait-depth.heic` and orientation variants

- **Source:** generated locally 2026-12-21 by
  `node test/fixtures/make-portrait-fixtures.mjs` using the host `heif-enc`
  (libheif 1.23.4) plus explicit ISO-BMFF assembly. Synthetic only — no
  camera sample is committed. Rerunning the generator reproduces every file
  byte-identically.
- **Why they exist:** the fixtures exercise iPhone-style depth channels and
  the renderer's orientation/transform alignment:
  - `portrait-depth.heic` — 128×128 primary + 64×64 depth: 4:2:0 RGB primary,
    8-bit monochrome `auxl` depth item with `auxC urn:mpeg:hevc:2015:auxid:2`,
    SEI depth-representation info (uniform disparity, d-min 0.348389 /
    d-max 0.655762), and a hidden `mime` XMP item (`cdsc` → depth) carrying
    Apple's `apdi` scale plus `depthBlurEffect:SimulatedAperture` 2.8. The
    depth plane is a top-to-bottom grayscale ramp (top far 0 → bottom near
    255); the primary is a colored quadrant/stripe pattern.
  - `portrait-depth-exif6.heic` — 128×96 stored primary + 64×48 depth, with
    an Exif item (`cdsc` → primary) carrying Orientation 6, Make `Synthetic`,
    Model `PortraitFixture` and no `irot`/`imir`. Exercises EXIF-only
    orientation (display 96×128 after the EXIF rotation), EXIF preservation/
    editing, and crop/resize/background composition with portrait blur.
  - `portrait-depth-irot90.heic` — 128×96 coded primary + 64×48 coded depth,
    both associated with one `irot` 90° CCW property (libheif rotates both:
    decoded primary 96×128, decoded depth 48×64, depth ramp left far 0 →
    right near 255). Exercises `irot` depth alignment.
  - `portrait-depth-imir.heic` — 128×96 primary + 64×48 depth, both
    associated with one vertical `imir` property (decoded depth top near 255
    → bottom far 0). Exercises mirror alignment.
  The non-square depth item is coded 64×64 with a `clap` clean-aperture
  property cropping to 64×48; the generator preserves `clap` alongside
  `hvcC`/`colr`/`ispe`/`pixi`/`auxC` property associations.
- **sha256 as committed:**
  - `portrait-depth.heic`: `502a1dc042ec9e2ac81d84854d2573a3bd8fe7f9a5090e9cd0ab41b02a967060` (2349 bytes)
  - `portrait-depth-exif6.heic`: `0a812959f28a98c0576f682e50ce95990fab938b7d54a51bdfbcefadf63ad7ab` (2426 bytes)
  - `portrait-depth-irot90.heic`: `99b3a0b4b5411f6cc84185f4b8e712f179408b2a92658b83447589b41cbc1d00` (2298 bytes)
  - `portrait-depth-imir.heic`: `f85af378119bdde7de777e0fcd7bb6cd3faa6140a39f60699253a74149f0468e` (2298 bytes)
- **Decode pins:** `portrait-depth.heic` is in `FIXTURE_GOLDENS` (128×128
  primary, no Exif item, `imageCount: 1`, 64×64 depth — see
  `portrait-depth.test.ts`); orientation variants are pinned in
  `portrait-orientation.test.ts` and `convert.portrait-compose.test.ts`
  (EXIF-only 128×96/orientation 6/depth 64×48; irot90 96×128/depth 48×64;
  imir 128×96/depth 64×48 with mirrored ramp).
  Regenerate only with `heif-enc` 1.23.x; a different encoder version may
  change the HEVC bitstream bytes.
