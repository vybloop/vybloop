// What an agent showed the user in the web UI (loop-api.js show): files —
// screenshots, build artifacts, whole app bundles (a directory is archived on
// the way in) — and views: the Logs or Metrics page with filters set. A view
// entry holds the filters only. The agent never gets what the view shows, so
// showing the release's logs needs no approval (reading them does:
// agent-access.js).
//
// The client uploads the file over the sandbox API (sandbox-api.js), and
// storeSharedFile() writes it under `/claudeconfig/shared-files/<projectId>/`.
// The backend owns the metadata index so the tool script can stay dumb.
import {
  mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, renameSync,
} from 'fs';
import { join, basename, extname } from 'path';
import { createWriteStream, unlinkSync } from 'fs';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import { API_CLIENT_PATH } from './sandbox-client.js';
import { RANGES } from './log-history.js';

// Overridable for tests, like LOOP_DB_PATH.
const ROOT = process.env.LOOP_SHARED_FILES_ROOT || '/claudeconfig/shared-files';
// Where the store lived when it only held images; moved over on startup.
const LEGACY_ROOT = '/claudeconfig/shared-images';
const TOOL_PATH = '/claudeconfig/loop-share.sh';
// The old image-only tool name, removed at startup.
const LEGACY_TOOL_PATH = '/claudeconfig/loop-share-image.sh';
const MAX_PER_PROJECT = 50;
// Views are counted apart, so showing many never pushes files out.
const MAX_VIEWS = 20;
// Artifacts can be big; past this many bytes per project the oldest entries are
// dropped. The newest entry is always kept, however large.
const MAX_BYTES_PER_PROJECT = 2 * 1024 ** 3;

// The tool the inner agent runs. Written next to the Stop hook at startup so a
// sandbox image rebuild is not needed to pick up changes to it.
export function installShareTool() {
  if (existsSync(LEGACY_ROOT) && !existsSync(ROOT)) {
    try { renameSync(LEGACY_ROOT, ROOT); } catch {}
  }
  mkdirSync(ROOT, { recursive: true });
  writeFileSync(TOOL_PATH, shareToolScript(), { mode: 0o755 });
  rmSync(LEGACY_TOOL_PATH, { force: true });
}

// The share tool's text (exported for tests).
export function shareToolScript() {
  return `#!/bin/sh
# Show a file or directory to the user: loop-share <path> [caption...]
# Kept for agents that were told about it; new ones use loop-api.js show.
if [ -z "$1" ]; then echo "usage: loop-share <file-or-directory> [caption...]" >&2; exit 2; fi
src="$1"; shift
case "$src" in /*|./*|../*) ;; *) src="./$src" ;; esac
exec node ${API_CLIENT_PATH} show "$src" "$@"
`;
}

function projectDir(projectId) {
  return join(ROOT, projectId);
}

function indexPath(projectId) {
  return join(projectDir(projectId), 'index.json');
}

function readIndex(projectId) {
  try {
    const entries = JSON.parse(readFileSync(indexPath(projectId), 'utf8'));
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function writeIndex(projectId, entries) {
  mkdirSync(projectDir(projectId), { recursive: true });
  writeFileSync(indexPath(projectId), JSON.stringify(entries, null, 2));
}

// A file name is only ever a bare `<timestamp>[.<ext>]` we generated; reject
// anything that could escape the project's directory.
function safeFile(file) {
  if (typeof file !== 'string' || !file || file !== basename(file)) return null;
  if (file === 'index.json' || file === '.' || file === '..') return null;
  return file;
}

// Files previewed in the page, and the types they're served with. Anything
// else is only ever a download.
const MEDIA = {
  image: {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
  },
  audio: {
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
    '.opus': 'audio/ogg; codecs=opus', '.flac': 'audio/flac', '.m4a': 'audio/mp4',
    '.aac': 'audio/aac', '.weba': 'audio/webm',
  },
  video: {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
    '.mov': 'video/quicktime', '.ogv': 'video/ogg',
  },
};

// 'image', 'audio', 'video' or 'file', by extension.
export function sharedFileKind(file) {
  const ext = extname(file).toLowerCase();
  return Object.keys(MEDIA).find(kind => ext in MEDIA[kind]) ?? 'file';
}

// A file's kind comes from its extension each time, so entries recorded
// before a kind existed (no `kind`, or audio and video as 'file') get it.
function withKind(entry) {
  return entry.view ? entry : { ...entry, kind: sharedFileKind(entry.file) };
}

// Record a file the share tool just dropped. Returns the new entry, or null if
// the message was malformed or the file never landed.
function recordSharedFile({ projectId, file, name, caption }) {
  const safe = safeFile(file);
  if (!projectId || !safe) return null;
  const full = join(projectDir(projectId), safe);
  if (!existsSync(full)) return null;

  const entry = {
    file: safe,
    name: name ? basename(name) : safe,
    kind: sharedFileKind(safe),
    caption: typeof caption === 'string' ? caption.slice(0, 500) : '',
    size: statSync(full).size,
    createdAt: new Date().toISOString(),
  };

  const all = readIndex(projectId).filter(e => e.file !== safe);
  const views = all.filter(e => e.view);
  const entries = [entry, ...all.filter(e => !e.view)];
  // Keep the list bounded by count and total size; drop the oldest off the end.
  let keep = Math.min(entries.length, MAX_PER_PROJECT);
  let bytes = 0;
  for (let i = 0; i < keep; i++) {
    bytes += entries[i].size || 0;
    if (i > 0 && bytes > MAX_BYTES_PER_PROJECT) { keep = i; break; }
  }
  for (const stale of entries.splice(keep)) {
    try { rmSync(join(projectDir(projectId), stale.file), { force: true }); } catch {}
  }
  writeIndex(projectId, newestFirst([...entries, ...views]));
  return entry;
}

const newestFirst = entries => entries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));

const bad = message => Object.assign(new Error(message), { status: 400 });

// Record a view the agent shows: { what: 'logs' | 'metrics', kind, q, range,
// name, caption } (name: a metric). Showing the same view again moves it up.
// `file` is only its id here.
export function recordShownView(projectId, { what, kind, q = '', range = '', name = '', caption = '' }) {
  if (what !== 'logs' && what !== 'metrics') throw bad('what is logs or metrics');
  if (kind !== 'dev' && kind !== 'release') throw bad('kind is dev or release');
  if (range && !RANGES[range] && !(what === 'logs' && range === 'live')) throw bad(`range is one of ${Object.keys(RANGES).join(', ')}`);
  if (q.length > 200) throw bad('That search is too long.');
  if (name && !/^[a-zA-Z_:][a-zA-Z0-9_:]{0,199}$/.test(name)) throw bad('That isn\'t a metric name.');
  const view = what === 'logs' ? { kind, range, q } : { kind, range, name };
  const entry = { file: stamp(), name: what, kind: what, view, caption: String(caption).slice(0, 500), size: 0, createdAt: new Date().toISOString() };
  const all = readIndex(projectId);
  const same = e => e.kind === what && JSON.stringify(e.view) === JSON.stringify(view);
  const views = [entry, ...all.filter(e => e.view && !same(e))].slice(0, MAX_VIEWS);
  writeIndex(projectId, newestFirst([...views, ...all.filter(e => !e.view)]));
  return entry;
}

function stamp() {
  return `${Date.now()}${String(process.hrtime.bigint() % 1000000n).padStart(6, '0')}`;
}

// Store a file uploaded over the sandbox API (`readable` is the request body,
// `size` its declared length) and record it. The stored name is generated
// (`<timestamp>[.<ext>]`, ext from the shared name); the shared name is only
// kept for display and downloads.
export async function storeSharedFile(projectId, readable, { name, caption, size }) {
  if (!projectId) return null;
  const ext = extname(basename(name)).slice(1).replace(/[^A-Za-z0-9]/g, '').slice(0, 16);
  const file = safeFile(`${stamp()}${ext ? `.${ext}` : ''}`);
  mkdirSync(projectDir(projectId), { recursive: true });
  const full = join(projectDir(projectId), file);
  const part = `${full}.part`;
  let seen = 0;
  // Never write more than was declared, whatever the client sends.
  const limit = new Transform({
    transform(chunk, _enc, done) {
      seen += chunk.length;
      done(seen > size ? new Error('upload larger than declared') : null, chunk);
    },
  });
  try {
    await pipeline(readable, limit, createWriteStream(part));
    if (seen !== size) throw new Error(`upload incomplete (${seen} of ${size} bytes)`);
    renameSync(part, full);
  } catch (err) {
    try { unlinkSync(part); } catch {}
    throw err;
  }
  return recordSharedFile({ projectId, file, name, caption });
}

// Newest first.
export function listSharedFiles(projectId) {
  return readIndex(projectId)
    .filter(e => e.view || existsSync(join(projectDir(projectId), e.file)))
    .map(withKind);
}

// The on-disk path plus the name the agent shared it under (for downloads).
export function getSharedFile(projectId, file) {
  const safe = safeFile(file);
  if (!safe) return null;
  const full = join(projectDir(projectId), safe);
  if (!existsSync(full)) return null;
  const entry = readIndex(projectId).find(e => e.file === safe);
  return { path: full, name: entry?.name || safe };
}

export function deleteSharedFile(projectId, file) {
  const safe = safeFile(file);
  if (!safe) return false;
  try { rmSync(join(projectDir(projectId), safe), { force: true }); } catch {}
  writeIndex(projectId, readIndex(projectId).filter(e => e.file !== safe));
  return true;
}

export function clearSharedFiles(projectId) {
  try { rmSync(projectDir(projectId), { recursive: true, force: true }); } catch {}
}

// The type a previewed file is served with, or null for a download.
export function sharedMediaMime(file) {
  const ext = extname(file).toLowerCase();
  for (const types of Object.values(MEDIA)) if (ext in types) return types[ext];
  return null;
}
