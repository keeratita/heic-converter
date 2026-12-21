import http from 'http';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { pipeline } from 'stream';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

const PORT = 3000;

const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.json': 'application/json'
};

// Text-like types that benefit from gzip/brotli (the `.wasm` dominates the
// payload).
const COMPRESSIBLE_EXTENSIONS = new Set(['.html', '.css', '.js', '.mjs', '.wasm', '.svg', '.json']);

// Exact-match routes (URL path -> file on disk). The legacy standalone
// sandbox index page was removed; `/` and `/index.html` redirect to the demo.
const EXACT_ROUTES = new Map([
  ['/api-test.html', path.join(__dirname, 'api-test.html')],
  ['/api-test.js', path.join(__dirname, 'api-test.js')],
  ['/webkit-native.html', path.join(__dirname, 'webkit-native.html')],
  ['/webkit-native.js', path.join(__dirname, 'webkit-native.js')],
  // N7 measurement-gate harness (one-shot; `node test/browser/measure-n7.mjs`).
  ['/measure-n7.html', path.join(__dirname, 'measure-n7.html')],
  ['/measure-n7.js', path.join(__dirname, 'measure-n7.js')],
  ['/measure-portrait.html', path.join(__dirname, 'measure-portrait.html')],
  // IIFE/CDN E2E (classic-script load of dist/index.iife.js under the sandbox CSP).
  ['/iife.html', path.join(__dirname, 'iife.html')],
  ['/iife-e2e.js', path.join(__dirname, 'iife-e2e.js')],
  // The `docs/worker.js` copy doubles as the E2E worker — one file, one
  // protocol (a second copy drifted once). Its relative `./dist/index.mjs`
  // import resolves against `/worker.js` to the `/dist/` prefix below.
  ['/worker.js', path.join(ROOT_DIR, 'docs/worker.js')],
  // GitHub Pages demo (`docs/`) served with `./dist/` alongside, like the
  // deployed artifact. Relative assets (`./demo.js`, `./dist/*`,
  // `./worker.js`) must resolve under `/demo/`, or the demo's JS silently
  // 404s — hence the `/demo` redirect below.
  ['/demo/', path.join(ROOT_DIR, 'docs/index.html')],
  ['/demo/demo.js', path.join(ROOT_DIR, 'docs/demo.js')],
  ['/demo/worker.js', path.join(ROOT_DIR, 'docs/worker.js')],
]);

// Prefix routes: [prefix, resolver(url) -> file path].
const PREFIX_ROUTES = [
  ['/demo/dist/', (reqUrl) => path.join(ROOT_DIR, reqUrl.slice('/demo'.length))],
  ['/dist/', (reqUrl) => path.join(ROOT_DIR, reqUrl)],
  ['/test/fixtures/', (reqUrl) => path.join(ROOT_DIR, reqUrl)],
];

function resolveRoute(reqUrl) {
  const exact = EXACT_ROUTES.get(reqUrl);
  if (exact) {
    return exact;
  }
  for (const [prefix, resolvePath] of PREFIX_ROUTES) {
    if (reqUrl.startsWith(prefix)) {
      return resolvePath(reqUrl);
    }
  }
  return null;
}

const server = http.createServer((req, res) => {
  let reqUrl = req.url || '/';
  reqUrl = reqUrl.split('?')[0];

  // Reject path traversal outright: every matched route stays under
  // `ROOT_DIR`, but a `..` segment could otherwise read ANY repository file.
  if (reqUrl.split('/').includes('..')) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  // Root and the retired legacy index both land on the demo. `/demo` then
  // canonicalizes to `/demo/` so the demo's relative assets resolve under it.
  if (reqUrl === '/' || reqUrl === '/index.html') {
    res.writeHead(302, { Location: '/demo' });
    res.end();
    return;
  }
  if (reqUrl === '/demo') {
    res.writeHead(302, { Location: '/demo/' });
    res.end();
    return;
  }

  const filePath = resolveRoute(reqUrl);
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
    return;
  }

  // Defense in depth: the resolved path must still sit under `ROOT_DIR`.
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(ROOT_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  fs.stat(resolvedPath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('File Not Found');
      return;
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    let encodedPath = null;
    let transform = null;
    let contentEncoding = null;
    if (COMPRESSIBLE_EXTENSIONS.has(ext)) {
      const acceptEncoding = req.headers['accept-encoding'] || '';
      const wantsBr = /\bbr\b/.test(acceptEncoding);
      const wantsGzip = /\bgzip\b/.test(acceptEncoding);
      // Prefer the pre-compressed artifacts emitted by the build; fall back
      // to compressing on the fly so the sandbox mirrors what a CDN does.
      if (wantsBr && fs.existsSync(`${resolvedPath}.br`)) {
        encodedPath = `${resolvedPath}.br`;
        contentEncoding = 'br';
      } else if (wantsGzip && fs.existsSync(`${resolvedPath}.gz`)) {
        encodedPath = `${resolvedPath}.gz`;
        contentEncoding = 'gzip';
      } else if (wantsBr) {
        transform = zlib.createBrotliCompress();
        contentEncoding = 'br';
      } else if (wantsGzip) {
        transform = zlib.createGzip();
        contentEncoding = 'gzip';
      }
    }

    const headers = {
      'Content-Type': contentType,
      // Strict CSP — the sandbox's whole point: no `eval`/`new Function`;
      // WASM runs only via `'wasm-unsafe-eval'`.
      // - `default-src 'self'`: blocks everything by default.
      // - `script-src 'self' 'wasm-unsafe-eval'`: self scripts + WASM, no eval.
      // - `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`:
      //   sandbox styles + Google Fonts CSS.
      // - `font-src https://fonts.gstatic.com`: Google Fonts files.
      // - `img-src 'self' blob: data:`: local + converted (blob/data) images.
      // - `connect-src 'self'`: fetches the `.wasm` module binary.
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' blob: data:; connect-src 'self';"
    };

    if (contentEncoding) {
      headers['Content-Encoding'] = contentEncoding;
      headers['Vary'] = 'Accept-Encoding';
    }

    res.writeHead(200, headers);

    // `stream.pipeline` (not `.pipe`): a mid-stream error — or the browser
    // disconnecting early — tears down every stream in the chain, instead of
    // leaking file descriptors and unobserved `error` events.
    const streams = [fs.createReadStream(encodedPath ?? resolvedPath)];
    if (transform) {
      streams.push(transform);
    }
    streams.push(res);
    pipeline(...streams, (err) => {
      if (!err) {
        return;
      }
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal Server Error');
      } else {
        res.destroy();
      }
    });
  });
});

// Local dev server only: never bind to non-loopback interfaces.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n🚀 CSP Sandbox Server running at: http://localhost:${PORT}`);
  console.log(`🔒 Content-Security-Policy is active.`);
  console.log(`📂 Serving the demo from docs/index.html at /demo/ (root redirects there)`);
  console.log(`Press Ctrl+C to stop.\n`);
});
