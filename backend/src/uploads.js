// Files the user gives the agent: dropped or pasted on its terminal, or
// attached on a phone. The mirror image of shared-files.js (what the agent
// shows the user). They stay out of the repo: each upload (one drop or paste,
// any number of files and folders) is a batch directory
// `/claudeconfig/uploads/<projectId>/<batch>/`, which every sandbox of the
// project sees at the same path, and the page types the paths into the agent's
// prompt.
//
// Kept, newest first, up to 50 batches and 2 GiB per project (the newest batch
// always), and for 30 days; deleting a project or workstream drops them.
import { mkdirSync, readdirSync, rmSync, renameSync, statSync, unlinkSync, createWriteStream } from 'fs';
import { join } from 'path';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';

// Where sandboxes see the store: /claudeconfig is mounted in every one.
export const SANDBOX_ROOT = '/claudeconfig/uploads';
// Where Loop writes it; overridable for tests, like LOOP_SHARED_FILES_ROOT.
const ROOT = () => process.env.LOOP_UPLOADS_ROOT || SANDBOX_ROOT;

const MAX_BATCHES = 50;
const MAX_BYTES_PER_PROJECT = 2 * 1024 ** 3;
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const MAX_DEPTH = 32;
const MAX_SEGMENT = 120;

const bad = message => Object.assign(new Error(message), { status: 400 });

// `<ms since epoch><6 digits>`: sorts by time, and the first 13 digits are when.
function stamp() {
  return `${Date.now()}${String(process.hrtime.bigint() % 1000000n).padStart(6, '0')}`;
}
const BATCH = /^\d{13}\d{6}$/;

// A path relative to the batch, from the browser (a file's name, or its place
// in a dropped folder), made safe and easy to type: each segment keeps letters,
// digits and `._+-`, anything else becomes `_`, so the path never needs quoting
// in the prompt or a shell.
export function safeRelPath(path) {
  if (typeof path !== 'string') return null;
  const segments = path.split(/[/\\]+/).filter(Boolean).map(s => {
    const clean = s.normalize('NFC').replace(/[^\p{L}\p{N}._+-]+/gu, '_').slice(0, MAX_SEGMENT);
    return /^\.*$/.test(clean) ? '_' : clean;
  });
  if (!segments.length || segments.length > MAX_DEPTH) return null;
  return segments.join('/');
}

function projectDir(projectId) {
  return join(ROOT(), projectId);
}

function dirSize(dir) {
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) bytes += dirSize(full);
    else if (entry.isFile()) bytes += statSync(full).size;
  }
  return bytes;
}

// Drop the oldest batches beyond the limits, never `keep`.
function prune(projectId, keep, now = Date.now()) {
  let batches;
  try {
    batches = readdirSync(projectDir(projectId)).filter(b => BATCH.test(b) && b !== keep).sort().reverse();
  } catch { return; }
  let count = 1;
  let bytes = 0;
  try { bytes = dirSize(join(projectDir(projectId), keep)); } catch {}
  for (const batch of batches) {
    const dir = join(projectDir(projectId), batch);
    let size = 0;
    try { size = dirSize(dir); } catch {}
    const old = now - Number(batch.slice(0, 13)) > MAX_AGE_MS;
    if (old || count >= MAX_BATCHES || bytes + size > MAX_BYTES_PER_PROJECT) {
      rmSync(dir, { recursive: true, force: true });
    } else {
      count++;
      bytes += size;
    }
  }
}

// Store one file of an upload. `readable` is the request body, `size` its
// declared length; `batch` the batch it belongs to (none: start one). Returns
// `{ batch, dir, path }`: the batch, its directory and the file as a sandbox
// sees them.
export async function storeUpload(projectId, readable, { batch, path, size }) {
  if (!projectId) throw bad('no project');
  const rel = safeRelPath(path);
  if (!rel) throw bad('That isn\'t a file name.');
  const isNew = !batch;
  if (isNew) batch = stamp();
  else if (!BATCH.test(batch)) throw bad('unknown upload');
  const batchDir = join(projectDir(projectId), batch);
  const full = join(batchDir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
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
    if (isNew) rmSync(batchDir, { recursive: true, force: true });
    throw err;
  }
  if (isNew) prune(projectId, batch);
  const dir = `${SANDBOX_ROOT}/${projectId}/${batch}`;
  return { batch, dir, path: `${dir}/${rel}` };
}

// An upload the user cancelled part way.
export function deleteUploadBatch(projectId, batch) {
  if (!BATCH.test(batch ?? '')) return false;
  rmSync(join(projectDir(projectId), batch), { recursive: true, force: true });
  return true;
}

export function clearUploads(projectId) {
  try { rmSync(projectDir(projectId), { recursive: true, force: true }); } catch {}
}
