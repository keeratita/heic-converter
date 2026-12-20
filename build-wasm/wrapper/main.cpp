// First-party WASM wrapper around libheif (NOT generated — this file is the
// single source of truth; build-scripts/build-wasm.sh compiles it directly).
// Keep the decode limits below in sync with MAX_CANVAS_DIMENSION in
// src/render/canvas.ts and the wrapper contract in src/wasm/wrapper.ts.
//
// Raw C ABI — no embind (the build links without --bind): the exported
// surface is heic_decode / heic_image_count / heic_decode_at /
// heic_result_free below plus _malloc/_free from the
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

// Orientation reading is metadata-only work; refuse to parse absurdly large
// Exif blocks (normal ones are a few KB).
const size_t kMaxExifParseBytes = 4 * 1024 * 1024;
// Defensive cap: enough blocks for any real file, bounds a crafted count.
const int kMaxMetadataBlocks = 64;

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

namespace {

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

// Decodes one image handle to completion: progress plumbing, the
// orientation/EXIF policy, the dimension caps, and the owned-copy result.
// Shared by heic_decode (primary) and heic_decode_at (indexed) so the
// per-image contract exists once. On failure the context is freed here; on
// success the context rides inside the result and heic_result_free ends it.
DecodeResult* decode_image_from_handle(heif_context* ctx, heif_image_handle* handle,
                                       const uint8_t* bytes, size_t len) {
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
            std::vector<heif_item_id> ids((size_t)n_blocks);
            int got = heif_image_handle_get_list_of_metadata_block_IDs(
                handle, "Exif", ids.data(), n_blocks);
            for (int i = 0; i < got; ++i) {
                if (!exif_block.empty() && (pending_transform || orientation != 1)) {
                    break; // have everything we came for
                }
                size_t msize = heif_image_handle_get_metadata_size(handle, ids[i]);
                if (msize < 8 || msize > kMaxExifParseBytes) {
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

} // namespace

// --- Depth image probe/decode ---------------------------------------------
//
// The portrait-editor algorithm needs per-pixel depth; libheif exposes the
// depth channel through heif_aux_images.h (number_of_depth_images / depth
// image IDs / representation info). This pair mirrors DecodeResult's
// ownership contract: the returned struct owns what it references (the
// decoded depth plane lives in libheif's image until heic_depth_result_free
// ends it), and JS reads the fixed-layout header through a DataView over the
// post-decode heap. `has` is 0 for a successful probe with nothing to read —
// errors carry error/error_len like DecodeResult.
struct DepthResult {
    int32_t has;             // 1 => a depth image was decoded; 0 => none or error
    int32_t count;           // depth images on the primary handle
    int32_t width;            // 0 => error; read error/error_len for the detail
    int32_t height;
    int32_t representation;  // heif_depth_representation_type_* (0..3), -1 unknown
    uint32_t plane;           // heap pointer: `height` rows of `stride` bytes, or 0
    uint32_t stride;
    uint32_t error;            // utf8 detail bytes, or 0
    uint32_t error_len;
    // Private state — released by heic_depth_result_free, never read by JS:
    heif_image* img;
    heif_context* ctx;
    std::vector<char>* error_store;
};
static_assert(offsetof(DepthResult, width) == 8, "layout");
static_assert(offsetof(DepthResult, error_len) == 32, "layout");
static_assert(sizeof(DepthResult) == 48, "layout");

DepthResult* make_depth_error(const std::string& message) {
    DepthResult* r = new DepthResult();
    memset(r, 0, sizeof(*r));
    r->representation = -1;
    r->error_store = new std::vector<char>(message.begin(), message.end());
    r->error = (uint32_t)(uintptr_t)r->error_store->data();
    r->error_len = (uint32_t)r->error_store->size();
    return r;
}

DepthResult* decode_depth(const uint8_t* bytes, size_t len) {
    // Shared parse front (the one heic_decode/heic_decode_at use): applies the
    // decode security limits (max_image_size_pixels), checks heif_context_alloc,
    // and returns sanitized error strings — a depth plane is a decode like any
    // other and must not bypass those bounds.
    std::string err;
    heif_context* ctx = parse_context(bytes, len, &err);
    if (ctx == nullptr) {
        return make_depth_error(err);
    }
    heif_image_handle* handle = nullptr;
    heif_error err_handle = heif_context_get_primary_image_handle(ctx, &handle);
    if (err_handle.code != heif_error_Ok) {
        heif_context_free(ctx);
        return make_depth_error(heif_error_to_string(err_handle));
    }
    const int count = heif_image_handle_get_number_of_depth_images(handle);
    if (count <= 0) {
        // A successful probe with nothing to read. The primary handle is owned
        // here and must be released; the result owns only the context.
        heif_image_handle_release(handle);
        DepthResult* r = new DepthResult();
        memset(r, 0, sizeof(*r));
        r->representation = -1;
        r->count = count;
        r->ctx = ctx;
        return r;
    }
    heif_item_id ids[4] = {0, 0, 0, 0};
    const int listed = heif_image_handle_get_list_of_depth_image_IDs(handle, ids, 4);
    if (listed <= 0) {
        heif_image_handle_release(handle);
        heif_context_free(ctx);
        return make_depth_error("depth image IDs unreadable");
    }
    // libheif heap-allocates the representation info and the caller must free
    // it (heif_depth_representation_info_free); read the enum, then release.
    int32_t representation = -1;
    const heif_depth_representation_info* info = nullptr;
    if (heif_image_handle_get_depth_image_representation_info(handle, ids[0], &info) == heif_error_Ok &&
        info != nullptr) {
        representation = (int32_t)info->depth_representation_type;
        heif_depth_representation_info_free(info);
    }
    heif_image_handle* dhandle = nullptr;
    heif_error err_depth = heif_image_handle_get_depth_image_handle(handle, ids[0], &dhandle);
    // The primary handle is no longer needed — the depth handle holds its own
    // reference to the depth image item — so release it on both paths.
    heif_image_handle_release(handle);
    if (err_depth.code != heif_error_Ok) {
        heif_context_free(ctx);
        return make_depth_error(heif_error_to_string(err_depth));
    }
    heif_image* img = nullptr;
    // undefined colorspace/chroma => libheif picks the depth image's native
    // representation (monochrome at its native bit depth).
    heif_error err_decode = heif_decode_image(dhandle, &img, heif_colorspace_undefined, heif_chroma_undefined, nullptr);
    // The depth handle is spent once the image is decoded; release on both paths.
    heif_image_handle_release(dhandle);
    if (err_decode.code != heif_error_Ok) {
        heif_context_free(ctx);
        return make_depth_error(heif_error_to_string(err_decode));
    }
    int stride = 0;
    heif_channel channel = heif_channel_interleaved;
    const uint8_t* p = heif_image_get_plane_readonly(img, heif_channel_interleaved, &stride);
    if (p == nullptr) {
        p = heif_image_get_plane_readonly(img, heif_channel_Y, &stride);
        channel = heif_channel_Y;
    }
    const int width = p == nullptr ? 0 : heif_image_get_width(img, channel);
    const int height = p == nullptr ? 0 : heif_image_get_height(img, channel);
    if (p == nullptr || width <= 0 || height <= 0 || stride < width) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_depth_error("Failed to access decoded depth plane");
    }
    // Same decode caps as the RGB path: a depth plane is a decode like any
    // other, and an uncapped container-declared size would OOM the heap.
    if (width > kMaxDecodeDimension || height > kMaxDecodeDimension ||
        (uint64_t)width * height > kMaxDecodePixels) {
        heif_image_release(img);
        heif_context_free(ctx);
        return make_depth_error("Depth plane exceeds the supported limits");
    }
    // Allocate the result only on success — every failure path above returns
    // make_depth_error directly, so there is no early allocation to leak. The
    // image and context stay alive until JS copies the plane;
    // heic_depth_result_free ends them.
    DepthResult* r = new DepthResult();
    memset(r, 0, sizeof(*r));
    r->has = 1;
    r->count = count;
    r->width = width;
    r->height = height;
    r->representation = representation;
    r->plane = (uint32_t)(uintptr_t)p;
    r->stride = (uint32_t)stride;
    r->img = img;
    r->ctx = ctx;
    return r;
}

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

// Depth probe/decode — same heap protocol as heic_decode: heap_ptr must
// reference `len` bytes already placed in the WASM heap, and the caller MUST
// call heic_depth_result_free exactly once after copying the plane. `has` is
// 0 for a successful probe with no depth image; errors carry error/error_len.
DepthResult* heic_depth_decode(uintptr_t heap_ptr, uint32_t len) {
    const uint8_t* ptr = reinterpret_cast<const uint8_t*>(heap_ptr);
    if (heap_ptr == 0 || ptr == nullptr || len == 0) {
        return make_depth_error("Empty decode input");
    }
    return decode_depth(ptr, static_cast<size_t>(len));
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
    delete r->error_store;
    delete r;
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
