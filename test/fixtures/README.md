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

## `portrait-depth.heic`

- **Source:** generated locally 2026-12-21 by
  `node test/fixtures/make-portrait-fixtures.mjs` using the host `heif-enc`
  (libheif 1.23.4) plus explicit ISO-BMFF assembly. Synthetic only — no
  camera sample is committed.
- **Why it exists:** the first fixture with an iPhone-style depth channel:
  a 128×128 4:2:0 primary and a 64×64 8-bit monochrome `auxl` depth item with
  `auxC urn:mpeg:hevc:2015:auxid:2`, SEI depth-representation info (uniform
  disparity, d-min 0.348389 / d-max 0.655762), and a hidden `mime` XMP item
  (`cdsc` → depth) carrying Apple's `apdi` scale plus
  `depthBlurEffect:SimulatedAperture` 2.8. The depth plane is a top-to-bottom
  grayscale ramp; the primary is a colored quadrant/stripe pattern.
- **sha256 as committed:** `502a1dc042ec9e2ac81d84854d2573a3bd8fe7f9a5090e9cd0ab41b02a967060` (2349 bytes).
- **Decode pin:** 128×128 primary, no Exif item, `imageCount: 1`, depth
  channel 64×64 (see `FIXTURE_GOLDENS` and `portrait-depth.test.ts`).
  Regenerate only with `heif-enc` 1.23.x; a different encoder version may
  change the HEVC bitstream bytes.
