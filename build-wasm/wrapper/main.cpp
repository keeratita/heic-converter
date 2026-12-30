// First-party WASM wrapper around libheif (NOT generated — this file is the
// single source of truth; build-scripts/build-wasm.sh compiles it directly).
// Keep the decode limits below in sync with MAX_CANVAS_DIMENSION in
// src/render/canvas.ts and the wrapper contract in src/wasm/wrapper.ts.
//
// Raw C ABI — no embind (the build links without --bind): the exported
// surface is heic_decode / heic_decode_depth / heic_image_count /
// heic_decode_at / heic_result_free / heic_depth_result_free below plus
// _malloc/_free from the
// allocator. embind's typeinfo/marshalling tables in the module and its
// runtime in the glue measured 13.7 KB gz combined at the pinned flags, so
// the JS side reads the fixed-layout DecodeResult header through a DataView
// and copies the plane itself. Progress reaches JS through the EM_JS
// trampoline — EM_JS compiles to a plain glue function, so
// DYNAMIC_EXECUTION=0 is unaffected — with the host callback installed as
// Module.__progressCb by src/wasm/wrapper.ts immediately around the
// synchronous heic_decode() call.
#include <emscripten.h>
#include <libheif/heif.h>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

namespace {

// Hard caps on decoded output, enforced *before* pixel allocation so a
// crafted HEIC file cannot make us allocate an unbounded RGBA buffer.
// kMaxDecodeDimension matches MAX_CANVAS_DIMENSION in src/render/canvas.ts;
// kMaxDecodePixels keeps the RGBA buffer we hand to JS <= 256 MB. libheif's
// own default is 32768^2 pixels (~4 GB RGBA), far too large for a browser.
// src/wasm/native.ts pins its own caps to these two constants by parsing
// this file — keep the declarations in sync or that test fails.
const int kMaxDecodeDimension = 16384;
const uint64_t kMaxDecodePixels = 64ULL * 1024 * 1024;
// Depth maps are low-resolution by nature (iPhone Portrait disparity maps are
// ~0.4 MP); a tighter cap than the primary keeps a crafted auxiliary item from
// allocating a 64 MP plane before JS can reject it. 16 MP * 2 B = 32 MB max.
const uint64_t kMaxDepthPixels = 16ULL * 1024 * 1024;
// Depth XMP is a small RDF block; refuse oversized metadata items before copying
// (same fail-safe posture as kMaxExifParseBytes).
const size_t kMaxDepthXmpBytes = 64 * 1024;
// Apple portrait-effects matte URI used when callers omit an explicit auxType.
const char kPortraitEffectsMatteType[] = "urn:com:apple:photo:2018:aux:portraiteffectsmatte";
// Defensive caps on auxiliary image enumeration and caller-provided URI length.
const int kMaxAuxImages = 64;
const size_t kMaxAuxTypeBytes = 256;

// Orientation reading is metadata-only work; refuse to parse absurdly large
// Exif blocks (normal ones are a few KB).
const size_t kMaxExifParseBytes = 4 * 1024 * 1024;
// Defensive cap: enough blocks for any real file, bounds a crafted count.
const int kMaxMetadataBlocks = 64;

// Temporarily tightens one libheif context security limit and restores it on
// scope exit, so a future early return can never leak the tighter cap into
// the rest of the decode or teardown.
class ScopedSecurityLimit {
public:
    ScopedSecurityLimit(heif_security_limits* limits,
                        uint64_t heif_security_limits::*field,
                        uint64_t value)
        : limits_(limits), field_(field), saved_(limits ? limits->*field : 0) {
        if (limits_) {
            limits_->*field = value;
        }
    }

    ~ScopedSecurityLimit() {
        if (limits_) {
            limits_->*field_ = saved_;
        }
    }

    ScopedSecurityLimit(const ScopedSecurityLimit&) = delete;
    ScopedSecurityLimit& operator=(const ScopedSecurityLimit&) = delete;

    void update(uint64_t value) {
        if (limits_) {
            limits_->*field_ = value;
        }
    }

private:
    heif_security_limits* limits_;
    uint64_t heif_security_limits::*field_;
    uint64_t saved_;
};

// Frees info, then the depth handle before the primary; nullable so
// partial-failure paths share one cleanup.
void release_depth_handles(const heif_depth_representation_info* info,
                           heif_image_handle* depth_handle,
                           heif_image_handle* primary) {
    if (info != nullptr) {
        heif_depth_representation_info_free(info);
    }
    if (depth_handle != nullptr) {
        heif_image_handle_release(depth_handle);
    }
    if (primary != nullptr) {
        heif_image_handle_release(primary);
    }
}

std::string heif_error_to_string(const heif_error& err) {
    std::string msg = "Error code " + std::to_string(err.code) +
                      " (subcode " + std::to_string(err.subcode) + "): ";
    if (err.message) {
        msg += err.message;
    } else {
        msg += "No message";
    }
    return msg;
}

// Whole-container fourcc scan. The first-byte search is the hot part: memchr
// measured 2.8x over the naive per-byte loop on the adversarial worst case
// (full double pass with no early meta-box hit), while typical files cost
// ~0.1% of decode time either way. Semantics are the naive scan's exactly:
// true when the 4 bytes occur anywhere in [bytes, bytes+len).
bool contains_fourcc(const uint8_t* bytes, size_t len, const char* cc) {
    const uint8_t* p = bytes;
    const uint8_t* end = bytes + len;
    while (end - p >= 4) {
        p = (const uint8_t*)memchr(p, (uint8_t)cc[0], (size_t)(end - p));
        if (p == nullptr) {
            return false;
        }
        if (end - p >= 4 && memcmp(p, cc, 4) == 0) {
            return true;
        }
        ++p;
    }
    return false;
}

// Bounds-checked 16/32-bit reads over a fixed buffer with fixed endianness.
// Every read that fails its bounds check aborts orientation parsing.
class ByteReader {
public:
    ByteReader(const uint8_t* data, size_t size, bool little_endian)
        : data_(data), size_(size), le_(little_endian) {}

    bool u16(size_t at, uint16_t* out) const {
        if (at + 2 > size_) {
            return false;
        }
        *out = le_ ? (uint16_t)(data_[at] | ((uint16_t)data_[at + 1] << 8))
                   : (uint16_t)(data_[at + 1] | ((uint16_t)data_[at] << 8));
        return true;
    }

    bool u32(size_t at, uint32_t* out) const {
        if (at + 4 > size_) {
            return false;
        }
        *out = le_ ? ((uint32_t)data_[at] | ((uint32_t)data_[at + 1] << 8) |
                      ((uint32_t)data_[at + 2] << 16) | ((uint32_t)data_[at + 3] << 24))
                   : ((uint32_t)data_[at + 3] | ((uint32_t)data_[at + 2] << 8) |
                      ((uint32_t)data_[at + 1] << 16) | ((uint32_t)data_[at] << 24));
        return true;
    }

private:
    const uint8_t* data_;
    size_t size_;
    bool le_;
};

// Extracts the EXIF orientation tag (0x0112, values 1-8) from IFD0 of a TIFF
// block. Returns 0 when the block is not a TIFF at all, 1 (identity) for a
// TIFF without a usable orientation tag — orientation is advisory and must
// never fail a decode.
int parse_tiff_orientation(const uint8_t* tiff, size_t tiff_size) {
    if (tiff_size < 8) {
        return 0;
    }
    bool little_endian;
    if (tiff[0] == 'I' && tiff[1] == 'I') {
        little_endian = true;
    } else if (tiff[0] == 'M' && tiff[1] == 'M') {
        little_endian = false;
    } else {
        return 0;
    }
    ByteReader rd(tiff, tiff_size, little_endian);
    uint16_t magic = 0;
    if (!rd.u16(2, &magic) || magic != 42) {
        return 0;
    }
    uint32_t ifd0 = 0;
    uint16_t entry_count = 0;
    if (!rd.u32(4, &ifd0) || !rd.u16(ifd0, &entry_count)) {
        return 1;
    }
    for (uint16_t i = 0; i < entry_count; ++i) {
        const size_t entry = (size_t)ifd0 + 2 + (size_t)i * 12;
        uint16_t tag = 0;
        if (!rd.u16(entry, &tag)) {
            return 1;
        }
        if (tag != 0x0112) {
            continue;
        }
        uint16_t type = 0;
        uint32_t count = 0;
        uint16_t value16 = 0;
        uint32_t value32 = 0;
        if (!rd.u16(entry + 2, &type) || !rd.u32(entry + 4, &count)) {
            return 1;
        }
        // SHORT count 1 (canonical) or LONG count 1 (seen from some writers).
        if (type == 3 && count == 1 && rd.u16(entry + 8, &value16)) {
            return (value16 >= 1 && value16 <= 8) ? (int)value16 : 1;
        }
        if (type == 4 && count == 1 && rd.u32(entry + 8, &value32)) {
            return (value32 >= 1 && value32 <= 8) ? (int)value32 : 1;
        }
        return 1; // malformed orientation entry
    }
    return 1;
}

// Extracts the orientation from a HEIF Exif item payload:
// [4-byte BE offset][Exif\0\0][TIFF], where the offset is counted from just
// past the 4-byte field (so it typically resolves past the 'Exif\0\0'
// marker). Tolerates writers that store raw TIFF without the prefix.
// Returns 1 (identity) for anything absent or malformed.
int parse_exif_orientation(const uint8_t* data, size_t size) {
    if (size < 12) {
        return 1;
    }
    const uint8_t* body = data + 4;
    const size_t body_size = size - 4;
    const uint32_t tiff_off = ((uint32_t)data[0] << 24) | ((uint32_t)data[1] << 16) |
                              ((uint32_t)data[2] << 8) | (uint32_t)data[3];
    if ((uint64_t)tiff_off + 8 <= body_size) {
        int parsed = parse_tiff_orientation(body + tiff_off, body_size - tiff_off);
        if (parsed > 0) {
            return parsed;
        }
    }
    int direct = parse_tiff_orientation(body, body_size);
    return direct > 0 ? direct : 1;
}

// Returns true when [p, p+size) starts with a TIFF header (II*/MM* + magic 42).
bool is_tiff_header(const uint8_t* p, size_t size) {
    if (size < 8) {
        return false;
    }
    const bool le = (p[0] == 'I' && p[1] == 'I');
    const bool be = (p[0] == 'M' && p[1] == 'M');
    if (!le && !be) {
        return false;
    }
    const uint16_t magic = le ? (uint16_t)(p[2] | (p[3] << 8)) : (uint32_t)(p[3] | (p[2] << 8));
    return magic == 42;
}

const char kExifMarker[6] = {'E', 'x', 'i', 'f', 0, 0};

// Normalizes a HEIF Exif item payload to the standard "Exif\0\0" + TIFF block
// (the JPEG APP1 payload form) so consumers can embed it verbatim. Payload
// layout: [4-byte BE offset][Exif\0\0][TIFF], offset counted from just past
// the 4-byte field; writers also store raw TIFF without the marker. Returns
// an empty vector when no TIFF header is found at any candidate position.
std::vector<uint8_t> normalize_exif_item(const uint8_t* data, size_t size) {
    std::vector<uint8_t> out;
    if (size < 12) {
        return out;
    }
    const uint8_t* body = data + 4;
    const size_t body_size = size - 4;
    const uint32_t tiff_off = ((uint32_t)data[0] << 24) | ((uint32_t)data[1] << 16) |
                              ((uint32_t)data[2] << 8) | (uint32_t)data[3];

    // Candidate TIFF start positions inside the body: the declared offset,
    // the body start (raw TIFF writers), and just past the Exif marker.
    size_t candidates[3];
    int count = 0;
    if ((uint64_t)tiff_off + 8 <= body_size) {
        candidates[count++] = tiff_off;
    }
    candidates[count++] = 0;
    if (body_size >= 6 && memcmp(body, kExifMarker, 6) == 0) {
        candidates[count++] = 6;
    }
    for (int i = 0; i < count; ++i) {
        const size_t at = candidates[i];
        if (at >= body_size || !is_tiff_header(body + at, body_size - at)) {
            continue;
        }
        const size_t tiff_size = body_size - at;
        out.reserve(6 + tiff_size);
        out.insert(out.end(), kExifMarker, kExifMarker + 6);
        out.insert(out.end(), body + at, body + at + tiff_size);
        return out;
    }
    return out;
}

// Progress trampoline: EM_JS compiles this into the glue as a plain function
// (no eval / new Function — DYNAMIC_EXECUTION=0 is unaffected). The host
// callback is Module.__progressCb, installed by src/wasm/wrapper.ts
// immediately before the synchronous heic_decode() call and cleared after.
// A throwing host callback must never unwind through libheif (raw
// ctx/handle/img would leak) or abort the module; the JS wrapper records host
// throws at its own boundary and this catch swallows anything that still
// escapes.
EM_JS(void, call_js_progress, (double percent), {
  try {
    if (Module.__progressCb) {
      Module.__progressCb(percent);
    }
  } catch (e) {}
});

// Single-threaded, synchronous decode: this file-scope state is race-free.
int g_max_progress = 0;

} // namespace

// The JS-visible header is nine 4-byte fields at fixed offsets (static
// asserted below), read through a DataView in src/wasm/wrapper.ts. Everything
// after error_len is C++-private bookkeeping that JS must never read; the
// struct and what it owns are released only by heic_result_free.
struct DecodeResult {
    int32_t width;       // 0 => error; read error/error_len for the detail
    int32_t height;
    int32_t orientation; // 1..8 as parsed; JS applies its own range guard
    uint32_t plane;      // RGBA bytes: `height` rows of `stride` bytes
    uint32_t stride;
    uint32_t exif;       // "Exif\0\0"+TIFF block, or 0
    uint32_t exif_len;
    uint32_t error;      // utf8 detail bytes, or 0
    uint32_t error_len;
    // Private state — released by heic_result_free, never read by JS:
    heif_image* img;
    heif_context* ctx;
    std::vector<uint8_t>* exif_store;
    std::vector<char>* error_store;
};

static_assert(offsetof(DecodeResult, width) == 0, "layout");
static_assert(offsetof(DecodeResult, error_len) == 32, "layout");
static_assert(sizeof(DecodeResult) == 52, "layout");

// JS-visible header of the depth decode result: 80 bytes, read through a
// DataView in src/wasm/wrapper.ts. width === 0 with error === 0 means the
// primary image has no depth channel; width === 0 with error !== 0 is a typed
// decode failure. Private ownership fields follow the header and are released
// only by heic_depth_result_free.
struct DepthResult {
    int32_t width;          // 0 => no depth (error == 0) or error detail (error != 0)
    int32_t height;
    int32_t bit_depth;      // storage bits per sample: 8 or 16
    int32_t representation; // heif_depth_representation_type enum, or -1 when absent
    uint32_t flags;         // bit 0 z_near, 1 z_far, 2 d_min, 3 d_max present
    uint32_t plane;         // raw monochrome samples: `height` rows of `stride` bytes
    uint32_t stride;
    uint32_t xmp;           // depth-item XMP bytes, or 0
    uint32_t xmp_len;
    uint32_t error;         // utf8 detail bytes, or 0
    uint32_t error_len;
    uint32_t reserved;      // pad header to 8-byte alignment for the doubles
    double d_min;
    double d_max;
    double z_near;
    double z_far;
    // Private state — released by heic_depth_result_free, never read by JS:
    heif_image* img;
    heif_context* ctx;
    std::vector<uint8_t>* xmp_store;
    std::vector<char>* error_store;
};

static_assert(offsetof(DepthResult, width) == 0, "depth layout");
static_assert(offsetof(DepthResult, plane) == 20, "depth layout");
static_assert(offsetof(DepthResult, error_len) == 40, "depth layout");
static_assert(offsetof(DepthResult, d_min) == 48, "depth layout");
static_assert(offsetof(DepthResult, z_far) == 72, "depth layout");
static_assert(offsetof(DepthResult, img) == 80, "depth layout");

// JS-visible header of the auxiliary matte decode result: 36 bytes, read
// through a DataView in src/wasm/wrapper.ts. width === 0 with error === 0
// means no matching auxiliary matte exists; width === 0 with error !== 0 is a
// typed decode failure. Private ownership fields follow and are released only
// by heic_matte_result_free.
struct MatteResult {
    int32_t width;        // 0 => absent (error == 0) or error detail (error != 0)
    int32_t height;
    int32_t bit_depth;    // storage bits per sample: 8 or 16
    uint32_t plane;       // raw monochrome samples: `height` rows of `stride` bytes
    uint32_t stride;
    uint32_t aux_type;    // utf8 auxiliary URI bytes, or 0
    uint32_t aux_type_len;
    uint32_t error;       // utf8 detail bytes, or 0
    uint32_t error_len;
    // Private state — released by heic_matte_result_free, never read by JS:
    heif_image* img;
    heif_context* ctx;
    std::vector<char>* aux_type_store;
    std::vector<char>* error_store;
};

static_assert(offsetof(MatteResult, width) == 0, "matte layout");
static_assert(offsetof(MatteResult, plane) == 12, "matte layout");
static_assert(offsetof(MatteResult, aux_type) == 20, "matte layout");
static_assert(offsetof(MatteResult, error_len) == 32, "matte layout");
static_assert(offsetof(MatteResult, img) == 36, "matte layout");

namespace {

MatteResult* make_matte_empty() {
    MatteResult* r = new MatteResult();
    r->width = 0;
    r->height = 0;
    r->bit_depth = 0;
    r->plane = 0;
    r->stride = 0;
    r->aux_type = 0;
    r->aux_type_len = 0;
    r->error = 0;
    r->error_len = 0;
    r->img = nullptr;
    r->ctx = nullptr;
    r->aux_type_store = nullptr;
    r->error_store = nullptr;
    return r;
}

MatteResult* make_matte_error(const std::string& message) {
    MatteResult* r = make_matte_empty();
    r->error_store = new std::vector<char>(message.begin(), message.end());
    r->error = r->error_store->empty() ? 0 : (uint32_t)(uintptr_t)r->error_store->data();
    r->error_len = (uint32_t)r->error_store->size();
    return r;
}

DepthResult* make_depth_empty() {
    DepthResult* r = new DepthResult();
    r->width = 0;
    r->height = 0;
    r->bit_depth = 0;
    r->representation = -1;
    r->flags = 0;
    r->plane = 0;
    r->stride = 0;
    r->xmp = 0;
    r->xmp_len = 0;
    r->error = 0;
    r->error_len = 0;
    r->reserved = 0;
    r->d_min = 0.0;
    r->d_max = 0.0;
    r->z_near = 0.0;
    r->z_far = 0.0;
    r->img = nullptr;
    r->ctx = nullptr;
    r->xmp_store = nullptr;
    r->error_store = nullptr;
    return r;
}

DepthResult* make_depth_error(const std::string& message) {
    DepthResult* r = make_depth_empty();
    r->error_store = new std::vector<char>(message.begin(), message.end());
    r->error = r->error_store->empty() ? 0 : (uint32_t)(uintptr_t)r->error_store->data();
    r->error_len = (uint32_t)r->error_store->size();
    return r;
}

DecodeResult* make_error(const std::string& message) {
    DecodeResult* r = new DecodeResult();
    r->width = 0;
    r->height = 0;
    r->orientation = 0;
    r->plane = 0;
    r->stride = 0;
    r->exif = 0;
    r->exif_len = 0;
    r->error_store = new std::vector<char>(message.begin(), message.end());
    r->error = r->error_store->empty() ? 0 : (uint32_t)(uintptr_t)r->error_store->data();
    r->error_len = (uint32_t)r->error_store->size();
    r->img = nullptr;
    r->ctx = nullptr;
    r->exif_store = nullptr;
    return r;
}

// Parses the container with the decode caps applied — the shared front of
// all three decode exports. Returns the context on success; on failure
// `err` holds the detail and the context is already freed (nothing to leak).
heif_context* parse_context(const uint8_t* bytes, size_t len, std::string* err) {
    heif_context* ctx = heif_context_alloc();
    if (!ctx) {
        *err = "Failed to allocate heif context";
        return nullptr;
    }

    // Cap memory libheif itself allocates for one (possibly adversarial)
    // file, well below the 1.23.x default of 32768^2 pixels.
    heif_security_limits* limits = heif_context_get_security_limits(ctx);
    if (limits) {
        limits->max_image_size_pixels = kMaxDecodePixels;
    }

    heif_error read_err = heif_context_read_from_memory_without_copy(ctx, bytes, len, nullptr);
    if (read_err.code != heif_error_Ok) {
        *err = heif_error_to_string(read_err);
        heif_context_free(ctx);
        return nullptr;
    }
    return ctx;
}

// Top-level image IDs with the primary (pitm) first: the order
// heic_decode_at addresses and heic_image_count counts, so index i of the
// enumeration is image i of the decode loop. Files without a usable pitm
// keep libheif's own order. "Top-level" excludes thumbnails, grid tiles,
// and aux sources — libheif removes them from the list while parsing
// derived relationships (the same semantics the JS container walker mirrors
// for its imageCount). The enumeration is bounded by libheif's max_items
// security limit (1000 by default in 1.23.7), so a crafted file cannot
// inflate the loop.
std::vector<heif_item_id> top_level_ids_with_primary_first(heif_context* ctx) {
    const int count = heif_context_get_number_of_top_level_images(ctx);
    std::vector<heif_item_id> ids;
    if (count <= 0) {
        return ids;
    }
    ids.resize((size_t)count);
    const int got = heif_context_get_list_of_top_level_image_IDs(ctx, ids.data(), count);
    ids.resize(got > 0 ? (size_t)got : 0);
    heif_item_id primary = 0;
    if (heif_context_get_primary_image_ID(ctx, &primary).code == heif_error_Ok) {
        for (size_t i = 1; i < ids.size(); ++i) {
            if (ids[i] == primary) {
                std::swap(ids[0], ids[i]);
                break;
            }
        }
    }
    return ids;
}

// Progress-callback decoding options shared by the primary and depth decode
// paths so the progress plumbing exists once.
heif_decoding_options* make_progress_options() {
    g_max_progress = 0;
    heif_decoding_options* options = heif_decoding_options_alloc();
    options->start_progress = [](enum heif_progress_step, int max_progress, void*) {
        g_max_progress = max_progress;
    };
    options->on_progress = [](enum heif_progress_step, int progress, void*) {
        if (g_max_progress > 0) {
            call_js_progress((double)progress / (double)g_max_progress * 100.0);
        }
    };
    options->progress_user_data = nullptr;
    call_js_progress(0.0);
    return options;
}

std::string depth_dimension_error(int width, int height) {
    return "Depth image dimensions " + std::to_string(width) + "x" + std::to_string(height) +
           " exceed the supported limits (" + std::to_string(kMaxDecodeDimension) +
           "px per side, " + std::to_string(kMaxDepthPixels / (1024 * 1024)) + "MP total)";
}

bool depth_dimensions_exceed_limits(int width, int height) {
    return width > kMaxDecodeDimension || height > kMaxDecodeDimension ||
           (width > 0 && height > 0 &&
            (uint64_t)width * (uint64_t)height > kMaxDepthPixels);
}

// Decodes one image handle to completion: progress plumbing, the
// orientation/EXIF policy, the dimension caps, and the owned-copy result.
// Shared by heic_decode (primary) and heic_decode_at (indexed) so the
// per-image contract exists once. On failure the context is freed here; on
// success the context rides inside the result and heic_result_free ends it.
DecodeResult* decode_image_from_handle(heif_context* ctx, heif_image_handle* handle,
                                       const uint8_t* bytes, size_t len) {
    heif_decoding_options* options = make_progress_options();

    heif_image* img = nullptr;
    heif_error err = heif_decode_image(handle, &img, heif_colorspace_RGB, heif_chroma_interleaved_RGBA, options);

    // Orientation policy:
    // - `irot`/`imir` display transforms are applied by libheif during
    //   decode (dimensions come back swapped), so files carrying those
    //   boxes must never be rotated further — Apple-style files have both
    //   irot and EXIF tag 274, and reading EXIF unconditionally would
    //   double-rotate them.
    // - Otherwise honor the EXIF orientation tag (274) from the Exif
    //   item: the file class written by editors that only rewrite EXIF
    //   metadata; browsers honor it, so we must too.
    // The irot/imir check is a whole-container fourcc scan: conservative
    // by design, the worst case is "not rotated" (pre-fix behavior),
    // never "double-rotated".
    //
    // The raw Exif *bytes* are read regardless of the fourcc guard (for
    // metadata preservation in converted output): files that both carry
    // irot and hold EXIF should still be able to preserve the block —
    // only the orientation value is guarded.
    int orientation = 1;
    std::vector<uint8_t> exif_block;
    if (err.code == heif_error_Ok) {
        const bool pending_transform =
            contains_fourcc(bytes, len, "irot") || contains_fourcc(bytes, len, "imir");
        int n_blocks = heif_image_handle_get_number_of_metadata_blocks(handle, "Exif");
        if (n_blocks > kMaxMetadataBlocks) {
            n_blocks = kMaxMetadataBlocks;
        }
        if (n_blocks > 0) {
            // `get_metadata_size` eagerly materializes the item before returning
            // its size and keeps it attached to the context until free. Lower
            // the per-block limit to the REMAINING aggregate budget so repeated
            // extents/blocks cannot retain up to 64 × 4 GB before our cap runs.
            heif_security_limits* limits = heif_context_get_security_limits(ctx);
            ScopedSecurityLimit exif_block_limit(
                limits, &heif_security_limits::max_memory_block_size, kMaxExifParseBytes);
            uint64_t exif_budget = kMaxExifParseBytes;
            std::vector<heif_item_id> ids((size_t)n_blocks);
            int got = heif_image_handle_get_list_of_metadata_block_IDs(
                handle, "Exif", ids.data(), n_blocks);
            for (int i = 0; i < got; ++i) {
                if (!exif_block.empty() && (pending_transform || orientation != 1)) {
                    break; // have everything we came for
                }
                if (exif_budget < 8) {
                    break; // no room for a valid Exif block
                }
                exif_block_limit.update(exif_budget);
                size_t msize = heif_image_handle_get_metadata_size(handle, ids[i]);
                if (msize == 0 || msize > exif_budget) {
                    continue;
                }
                // The loaded block stays resident in the context even when we
                // skip it below; charge it against the aggregate budget.
                exif_budget -= msize;
                if (msize < 8) {
                    continue;
                }
                std::vector<uint8_t> buf(msize);
                heif_error merr = heif_image_handle_get_metadata(handle, ids[i], buf.data());
                if (merr.code != heif_error_Ok) {
                    continue;
                }
                if (exif_block.empty()) {
                    exif_block = normalize_exif_item(buf.data(), msize);
                }
                if (!pending_transform && orientation == 1) {
                    orientation = parse_exif_orientation(buf.data(), msize);
                }
            }
        }
    }

    heif_image_handle_release(handle);
    heif_decoding_options_free(options);

    if (err.code != heif_error_Ok) {
        heif_context_free(ctx);
        return make_error(heif_error_to_string(err));
    }

    int width = heif_image_get_width(img, heif_channel_interleaved);
    int height = heif_image_get_height(img, heif_channel_interleaved);

    // Trust nothing returned by the decoder: validate dimensions in
    // 64-bit arithmetic *before* allocating (width*height*4 overflows
    // int above ~2^29 pixels), then reject anything beyond our caps.
    if (width <= 0 || height <= 0 ||
        width > kMaxDecodeDimension || height > kMaxDecodeDimension ||
        (uint64_t)width * (uint64_t)height > kMaxDecodePixels) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_error("Decoded image dimensions " + std::to_string(width) + "x" +
                          std::to_string(height) +
                          " exceed the supported limits (" +
                          std::to_string(kMaxDecodeDimension) + "px per side, " +
                          std::to_string(kMaxDecodePixels / (1024 * 1024)) + "MP total)");
    }

    int stride = 0;
    const uint8_t* p = heif_image_get_plane_readonly(img, heif_channel_interleaved, &stride);
    const uint64_t row_bytes = (uint64_t)width * 4;
    if (p == nullptr || stride < (int)row_bytes) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_error("Failed to access decoded pixel plane");
    }

    call_js_progress(100.0);

    // The image and context stay alive until JS has copied the plane (one
    // copy, same as the old embind path did on the C++ side);
    // heic_result_free ends them. Until then this is the only owner, so the
    // plane/exif pointers JS reads are stable for the duration.
    DecodeResult* r = new DecodeResult();
    r->width = width;
    r->height = height;
    r->orientation = orientation;
    r->plane = (uint32_t)(uintptr_t)p;
    r->stride = (uint32_t)stride;
    r->error = 0;
    r->error_len = 0;
    r->error_store = nullptr;
    r->img = img;
    r->ctx = ctx;
    if (!exif_block.empty()) {
        r->exif_store = new std::vector<uint8_t>(std::move(exif_block));
        r->exif = (uint32_t)(uintptr_t)r->exif_store->data();
        r->exif_len = (uint32_t)r->exif_store->size();
    } else {
        r->exif_store = nullptr;
        r->exif = 0;
        r->exif_len = 0;
    }
    return r;
}

DecodeResult* decode_raw(const uint8_t* bytes, size_t len) {
    if (bytes == nullptr || len == 0) {
        return make_error("Empty decode input");
    }
    std::string err;
    heif_context* ctx = parse_context(bytes, len, &err);
    if (ctx == nullptr) {
        return make_error(err);
    }
    heif_image_handle* handle = nullptr;
    heif_error err_handle = heif_context_get_primary_image_handle(ctx, &handle);
    if (err_handle.code != heif_error_Ok) {
        heif_context_free(ctx);
        return make_error(heif_error_to_string(err_handle));
    }
    return decode_image_from_handle(ctx, handle, bytes, len);
}


// Decodes the primary image's depth channel (the HEIF depth auxiliary image
// that libheif recognizes via auxC urn:mpeg:hevc:2015:auxid:2 or the MIAF
// depth URI). No depth channel is a successful empty result (width 0,
// error 0); only a real parse/decode/cap failure carries error detail. The
// depth item's XMP metadata (attached via cdsc) is copied too; malformed or
// oversized metadata is ignored, never fatal.
DepthResult* decode_depth_raw(const uint8_t* bytes, size_t len) {
    if (bytes == nullptr || len == 0) {
        return make_depth_error("Empty decode input");
    }
    std::string err;
    heif_context* ctx = parse_context(bytes, len, &err);
    if (ctx == nullptr) {
        return make_depth_error(err);
    }
    heif_image_handle* primary = nullptr;
    heif_error herr = heif_context_get_primary_image_handle(ctx, &primary);
    if (herr.code != heif_error_Ok) {
        heif_context_free(ctx);
        return make_depth_error(heif_error_to_string(herr));
    }
    if (!heif_image_handle_has_depth_image(primary)) {
        heif_image_handle_release(primary);
        heif_context_free(ctx);
        return make_depth_empty();
    }
    const int n_depth = heif_image_handle_get_number_of_depth_images(primary);
    if (n_depth <= 0) {
        heif_image_handle_release(primary);
        heif_context_free(ctx);
        return make_depth_empty();
    }
    std::vector<heif_item_id> depth_ids((size_t)n_depth);
    const int got_depth =
        heif_image_handle_get_list_of_depth_image_IDs(primary, depth_ids.data(), n_depth);
    if (got_depth <= 0) {
        heif_image_handle_release(primary);
        heif_context_free(ctx);
        return make_depth_empty();
    }
    const heif_item_id depth_id = depth_ids[0];

    // Representation info comes from the auxC SEI subtype (d-min/d-max,
    // representation type); copy it before releasing the handle.
    int32_t representation = -1;
    uint32_t flags = 0;
    double d_min = 0.0;
    double d_max = 0.0;
    double z_near = 0.0;
    double z_far = 0.0;
    const heif_depth_representation_info* info = nullptr;
    if (heif_image_handle_get_depth_image_representation_info(primary, depth_id, &info) &&
        info != nullptr) {
        if (info->has_z_near) {
            flags |= 1;
            z_near = info->z_near;
        }
        if (info->has_z_far) {
            flags |= 2;
            z_far = info->z_far;
        }
        if (info->has_d_min) {
            flags |= 4;
            d_min = info->d_min;
        }
        if (info->has_d_max) {
            flags |= 8;
            d_max = info->d_max;
        }
        representation = (int32_t)info->depth_representation_type;
    }

    heif_image_handle* depth_handle = nullptr;
    herr = heif_image_handle_get_depth_image_handle(primary, depth_id, &depth_handle);
    if (herr.code != heif_error_Ok) {
        release_depth_handles(info, nullptr, primary);
        heif_context_free(ctx);
        return make_depth_error(heif_error_to_string(herr));
    }

    // Reject over-cap signalled dimensions before decoding allocates a plane.
    // The post-decode check below remains authoritative (signalled sizes can lie).
    const int signalled_width = heif_image_handle_get_width(depth_handle);
    const int signalled_height = heif_image_handle_get_height(depth_handle);
    if (depth_dimensions_exceed_limits(signalled_width, signalled_height)) {
        release_depth_handles(info, depth_handle, primary);
        heif_context_free(ctx);
        return make_depth_error(depth_dimension_error(signalled_width, signalled_height));
    }

    // XMP is a `mime` metadata block attached to the depth item via `cdsc`
    // (not the primary's own XMP). Bounded and fail-safe. libheif's metadata
    // getter eagerly materializes the item before returning its size, so lower
    // the context's per-block limit to the XMP cap for the duration of the
    // metadata loop: an oversized item is refused before it allocates.
    std::vector<uint8_t> xmp_bytes;
    heif_security_limits* limits = heif_context_get_security_limits(ctx);
    {
        ScopedSecurityLimit xmp_block_limit(
            limits, &heif_security_limits::max_memory_block_size, kMaxDepthXmpBytes);
        int n_blocks = heif_image_handle_get_number_of_metadata_blocks(depth_handle, "mime");
        if (n_blocks > kMaxMetadataBlocks) {
            n_blocks = kMaxMetadataBlocks;
        }
        if (n_blocks > 0) {
            std::vector<heif_item_id> meta_ids((size_t)n_blocks);
            const int got_meta = heif_image_handle_get_list_of_metadata_block_IDs(
                depth_handle, "mime", meta_ids.data(), n_blocks);
            for (int i = 0; i < got_meta && xmp_bytes.empty(); ++i) {
                const char* content_type =
                    heif_image_handle_get_metadata_content_type(depth_handle, meta_ids[(size_t)i]);
                if (content_type == nullptr ||
                    std::strcmp(content_type, "application/rdf+xml") != 0) {
                    continue;
                }
                const size_t msize =
                    heif_image_handle_get_metadata_size(depth_handle, meta_ids[(size_t)i]);
                if (msize == 0 || msize > kMaxDepthXmpBytes) {
                    continue;
                }
                std::vector<uint8_t> buf(msize);
                if (heif_image_handle_get_metadata(depth_handle, meta_ids[(size_t)i],
                                                   buf.data())
                        .code == heif_error_Ok) {
                    xmp_bytes = std::move(buf);
                }
            }
        }
    }

    heif_decoding_options* options = make_progress_options();
    heif_image* img = nullptr;
    {
        // Tighten the context's pixel budget for the depth decode itself so a
        // codec cannot allocate more than the depth cap even if the bitstream
        // lies about dimensions; the guard restores it immediately after.
        ScopedSecurityLimit depth_pixel_limit(
            limits, &heif_security_limits::max_image_size_pixels, kMaxDepthPixels);
        herr = heif_decode_image(depth_handle, &img, heif_colorspace_monochrome,
                                 heif_chroma_monochrome, options);
    }
    heif_decoding_options_free(options);
    release_depth_handles(info, depth_handle, primary);
    if (herr.code != heif_error_Ok) {
        if (img != nullptr) {
            heif_image_release(img);
        }
        heif_context_free(ctx);
        return make_depth_error(heif_error_to_string(herr));
    }

    const int width = heif_image_get_width(img, heif_channel_Y);
    const int height = heif_image_get_height(img, heif_channel_Y);
    if (width <= 0 || height <= 0 || depth_dimensions_exceed_limits(width, height)) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_depth_error(depth_dimension_error(width, height));
    }
    const int storage_bits = heif_image_get_bits_per_pixel(img, heif_channel_Y);
    if (storage_bits != 8 && storage_bits != 16) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_depth_error("Unsupported depth image bit depth " + std::to_string(storage_bits));
    }
    int stride = 0;
    const uint8_t* p = heif_image_get_plane_readonly(img, heif_channel_Y, &stride);
    const uint64_t row_bytes = (uint64_t)width * (uint64_t)(storage_bits / 8);
    if (p == nullptr || stride < (int)row_bytes) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_depth_error("Failed to access decoded depth pixel plane");
    }
    call_js_progress(100.0);

    DepthResult* r = make_depth_empty();
    r->width = width;
    r->height = height;
    r->bit_depth = storage_bits;
    r->representation = representation;
    r->flags = flags;
    r->d_min = d_min;
    r->d_max = d_max;
    r->z_near = z_near;
    r->z_far = z_far;
    r->plane = (uint32_t)(uintptr_t)p;
    r->stride = (uint32_t)stride;
    r->img = img;
    r->ctx = ctx;
    if (!xmp_bytes.empty()) {
        r->xmp_store = new std::vector<uint8_t>(std::move(xmp_bytes));
        r->xmp = (uint32_t)(uintptr_t)r->xmp_store->data();
        r->xmp_len = (uint32_t)r->xmp_store->size();
    }
    return r;
}

// Decodes a named auxiliary monochrome matte attached to the primary image
// (defaults to Apple's portrait effects matte URI when requested_len == 0).
// Reuses libheif's unmodified public auxiliary-image API and the same 16 MP
// depth pixel cap. Missing matte is an empty success result (width 0, error 0).
MatteResult* decode_matte_raw(const uint8_t* bytes, size_t len,
                              const char* requested_type, size_t requested_len) {
    if (bytes == nullptr || len == 0) {
        return make_matte_error("Empty decode input");
    }
    if (requested_len > kMaxAuxTypeBytes) {
        return make_matte_error("Auxiliary type URI exceeds maximum supported length");
    }
    if (requested_len > 0 && requested_type == nullptr) {
        return make_matte_error("Auxiliary type URI pointer is null");
    }
    const std::string target_type = requested_len > 0
                                        ? std::string(requested_type, requested_len)
                                        : std::string(kPortraitEffectsMatteType);
    std::string err;
    heif_context* ctx = parse_context(bytes, len, &err);
    if (ctx == nullptr) {
        return make_matte_error(err);
    }
    heif_image_handle* primary = nullptr;
    heif_error herr = heif_context_get_primary_image_handle(ctx, &primary);
    if (herr.code != heif_error_Ok) {
        heif_context_free(ctx);
        return make_matte_error(heif_error_to_string(herr));
    }
    const int filter = LIBHEIF_AUX_IMAGE_FILTER_OMIT_ALPHA | LIBHEIF_AUX_IMAGE_FILTER_OMIT_DEPTH;
    int n_aux = heif_image_handle_get_number_of_auxiliary_images(primary, filter);
    if (n_aux <= 0) {
        heif_image_handle_release(primary);
        heif_context_free(ctx);
        return make_matte_empty();
    }
    if (n_aux > kMaxAuxImages) {
        n_aux = kMaxAuxImages;
    }
    std::vector<heif_item_id> aux_ids((size_t)n_aux);
    const int got_aux =
        heif_image_handle_get_list_of_auxiliary_image_IDs(primary, filter, aux_ids.data(), n_aux);
    heif_image_handle* matte_handle = nullptr;
    std::string matched_type;
    for (int i = 0; i < got_aux; ++i) {
        heif_image_handle* candidate = nullptr;
        herr = heif_image_handle_get_auxiliary_image_handle(primary, aux_ids[(size_t)i], &candidate);
        if (herr.code != heif_error_Ok || candidate == nullptr) {
            continue;
        }
        const char* raw_type = nullptr;
        herr = heif_image_handle_get_auxiliary_type(candidate, &raw_type);
        bool matches = false;
        if (herr.code == heif_error_Ok && raw_type != nullptr) {
            const size_t raw_len = std::strlen(raw_type);
            if (raw_len <= kMaxAuxTypeBytes && target_type.size() == raw_len &&
                std::memcmp(raw_type, target_type.data(), raw_len) == 0) {
                matches = true;
                matched_type.assign(raw_type, raw_len);
            }
        }
        if (raw_type != nullptr) {
            heif_image_handle_release_auxiliary_type(candidate, &raw_type);
        }
        if (matches) {
            matte_handle = candidate;
            break;
        }
        heif_image_handle_release(candidate);
    }
    heif_image_handle_release(primary);
    if (matte_handle == nullptr) {
        heif_context_free(ctx);
        return make_matte_empty();
    }

    const int signalled_width = heif_image_handle_get_width(matte_handle);
    const int signalled_height = heif_image_handle_get_height(matte_handle);
    if (depth_dimensions_exceed_limits(signalled_width, signalled_height)) {
        heif_image_handle_release(matte_handle);
        heif_context_free(ctx);
        return make_matte_error("Matte image dimensions " + std::to_string(signalled_width) +
                                "x" + std::to_string(signalled_height) +
                                " exceed the supported limits (" +
                                std::to_string(kMaxDecodeDimension) + "px per side, " +
                                std::to_string(kMaxDepthPixels / (1024 * 1024)) + "MP total)");
    }

    heif_security_limits* limits = heif_context_get_security_limits(ctx);
    heif_decoding_options* options = make_progress_options();
    heif_image* img = nullptr;
    {
        ScopedSecurityLimit matte_pixel_limit(
            limits, &heif_security_limits::max_image_size_pixels, kMaxDepthPixels);
        herr = heif_decode_image(matte_handle, &img, heif_colorspace_monochrome,
                                 heif_chroma_monochrome, options);
    }
    heif_decoding_options_free(options);
    heif_image_handle_release(matte_handle);
    if (herr.code != heif_error_Ok) {
        if (img != nullptr) {
            heif_image_release(img);
        }
        heif_context_free(ctx);
        return make_matte_error(heif_error_to_string(herr));
    }

    const int width = heif_image_get_width(img, heif_channel_Y);
    const int height = heif_image_get_height(img, heif_channel_Y);
    if (width <= 0 || height <= 0 || depth_dimensions_exceed_limits(width, height)) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_matte_error("Matte image dimensions " + std::to_string(width) + "x" +
                                std::to_string(height) + " exceed the supported limits (" +
                                std::to_string(kMaxDecodeDimension) + "px per side, " +
                                std::to_string(kMaxDepthPixels / (1024 * 1024)) + "MP total)");
    }
    const int storage_bits = heif_image_get_bits_per_pixel(img, heif_channel_Y);
    if (storage_bits != 8 && storage_bits != 16) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_matte_error("Unsupported matte image bit depth " + std::to_string(storage_bits));
    }
    int stride = 0;
    const uint8_t* p = heif_image_get_plane_readonly(img, heif_channel_Y, &stride);
    const uint64_t row_bytes = (uint64_t)width * (uint64_t)(storage_bits / 8);
    if (p == nullptr || stride < (int)row_bytes) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_matte_error("Failed to access decoded matte pixel plane");
    }
    call_js_progress(100.0);

    MatteResult* r = make_matte_empty();
    r->width = width;
    r->height = height;
    r->bit_depth = storage_bits;
    r->plane = (uint32_t)(uintptr_t)p;
    r->stride = (uint32_t)stride;
    r->img = img;
    r->ctx = ctx;
    r->aux_type_store = new std::vector<char>(matched_type.begin(), matched_type.end());
    r->aux_type = r->aux_type_store->empty() ? 0 : (uint32_t)(uintptr_t)r->aux_type_store->data();
    r->aux_type_len = (uint32_t)r->aux_type_store->size();
    return r;
}

} // namespace

extern "C" {

// heap_ptr must reference `len` bytes of a file already placed in the WASM
// heap by the caller (malloc + HEAPU8.set). Returns a heap-allocated result;
// the caller MUST call heic_result_free exactly once after copying the data.
DecodeResult* heic_decode(uintptr_t heap_ptr, uint32_t len) {
    const uint8_t* ptr = reinterpret_cast<const uint8_t*>(heap_ptr);
    if (heap_ptr == 0 || ptr == nullptr || len == 0) {
        return make_error("Empty decode input");
    }
    return decode_raw(ptr, static_cast<size_t>(len));
}

// Number of top-level images in the file (thumbnails, grid tiles, and aux
// sources excluded — libheif's semantics; this matches the JS container
// walker's imageCount on standard containers, but libheif additionally
// enumerates item types this build cannot decode and omits hidden items, so
// exotic containers can diverge). -1 when the container cannot be parsed;
// JS maps that to decode_failed. The int32 ABI carries no detail channel:
// the parse detail is discarded here deliberately — JS routes the failure
// through heic_decode to surface it (see src/wasm/wrapper.ts decodeAll).
// Bounded by libheif's max_items security limit, so a crafted file cannot
// inflate the enumeration.
int32_t heic_image_count(uintptr_t heap_ptr, uint32_t len) {
    if (heap_ptr == 0 || len == 0) {
        return -1;
    }
    const uint8_t* ptr = reinterpret_cast<const uint8_t*>(heap_ptr);
    std::string err;
    heif_context* ctx = parse_context(ptr, static_cast<size_t>(len), &err);
    if (ctx == nullptr) {
        return -1;
    }
    const int count = heif_context_get_number_of_top_level_images(ctx);
    heif_context_free(ctx);
    return (int32_t)count;
}

// Decodes the image at `index` of the primary-first top-level order
// heic_image_count counts. Same result protocol as heic_decode: a heap
// pointer to DecodeResult (width 0 => error detail in error/error_len), or
// 0 when even the allocation failed — a module fault. The caller MUST call
// heic_result_free exactly once after copying. An out-of-range index is an
// error result, not a crash.
DecodeResult* heic_decode_at(uintptr_t heap_ptr, uint32_t len, int32_t index) {
    if (heap_ptr == 0 || len == 0) {
        return make_error("Empty decode input");
    }
    const uint8_t* ptr = reinterpret_cast<const uint8_t*>(heap_ptr);
    std::string err;
    heif_context* ctx = parse_context(ptr, static_cast<size_t>(len), &err);
    if (ctx == nullptr) {
        return make_error(err);
    }
    const std::vector<heif_item_id> ids = top_level_ids_with_primary_first(ctx);
    if (index < 0 || (size_t)index >= ids.size()) {
        heif_context_free(ctx);
        return make_error("Image index " + std::to_string(index) + " out of range (" +
                          std::to_string(ids.size()) + " top-level images)");
    }
    heif_image_handle* handle = nullptr;
    heif_error err_handle = heif_context_get_image_handle(ctx, ids[(size_t)index], &handle);
    if (err_handle.code != heif_error_Ok) {
        heif_context_free(ctx);
        return make_error(heif_error_to_string(err_handle));
    }
    return decode_image_from_handle(ctx, handle, ptr, static_cast<size_t>(len));
}

// Depth decode entry point: same heap upload protocol as heic_decode.
// Returns a heap pointer to DepthResult, or 0 when even the allocation failed
// (a module fault). The caller MUST call heic_depth_result_free exactly once
// after copying the plane/XMP. A container with no depth channel yields an
// empty success result (width 0, error 0).
DepthResult* heic_decode_depth(uintptr_t heap_ptr, uint32_t len) {
    const uint8_t* ptr = reinterpret_cast<const uint8_t*>(heap_ptr);
    if (heap_ptr == 0 || ptr == nullptr || len == 0) {
        return make_depth_error("Empty decode input");
    }
    return decode_depth_raw(ptr, static_cast<size_t>(len));
}

void heic_depth_result_free(DepthResult* r) {
    if (r == nullptr) {
        return;
    }
    if (r->img) {
        heif_image_release(r->img);
    }
    if (r->ctx) {
        heif_context_free(r->ctx);
    }
    delete r->xmp_store;
    delete r->error_store;
    delete r;
}

// Auxiliary matte decode entry point: same heap upload protocol as
// heic_decode_depth. When aux_type_len == 0, searches for Apple's portrait
// effects matte URI. The caller MUST call heic_matte_result_free exactly once.
MatteResult* heic_decode_matte(uintptr_t heap_ptr, uint32_t len,
                               uintptr_t aux_type_ptr, uint32_t aux_type_len) {
    const uint8_t* ptr = reinterpret_cast<const uint8_t*>(heap_ptr);
    if (heap_ptr == 0 || ptr == nullptr || len == 0) {
        return make_matte_error("Empty decode input");
    }
    const char* type_ptr = reinterpret_cast<const char*>(aux_type_ptr);
    return decode_matte_raw(ptr, static_cast<size_t>(len), type_ptr,
                            static_cast<size_t>(aux_type_len));
}

void heic_matte_result_free(MatteResult* r) {
    if (r == nullptr) {
        return;
    }
    if (r->img) {
        heif_image_release(r->img);
    }
    if (r->ctx) {
        heif_context_free(r->ctx);
    }
    delete r->aux_type_store;
    delete r->error_store;
    delete r;
}

void heic_result_free(DecodeResult* r) {
    if (r == nullptr) {
        return;
    }
    if (r->img) {
        heif_image_release(r->img);
    }
    if (r->ctx) {
        heif_context_free(r->ctx);
    }
    delete r->exif_store;
    delete r->error_store;
    delete r;
}

} // extern "C"
