import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';

const root = mkdtempSync(join(tmpdir(), 'loop-uploads-'));
process.env.LOOP_UPLOADS_ROOT = root;
const { storeUpload, deleteUploadBatch, clearUploads, safeRelPath, SANDBOX_ROOT } = await import('../src/uploads.js');

const body = text => Readable.from([Buffer.from(text)]);
const store = (projectId, text, opts) => storeUpload(projectId, body(text), { size: Buffer.byteLength(text), ...opts });
const onDisk = sandboxPath => join(root, sandboxPath.slice(SANDBOX_ROOT.length + 1));

test('names become safe to type, and never leave the batch', () => {
  assert.equal(safeRelPath('report.pdf'), 'report.pdf');
  assert.equal(safeRelPath('My Report (final).pdf'), 'My_Report_final_.pdf');
  assert.equal(safeRelPath('photos/été 2026/a.jpg'), 'photos/été_2026/a.jpg');
  assert.equal(safeRelPath('../../etc/passwd'), '_/_/etc/passwd');
  assert.equal(safeRelPath('/abs\\win\\x.txt'), 'abs/win/x.txt');
  assert.equal(safeRelPath('.env'), '.env');
  assert.equal(safeRelPath(''), null);
  assert.equal(safeRelPath('///'), null);
  assert.equal(safeRelPath(42), null);
});

test('a drop is one batch: files and folders under one directory the sandbox sees', async () => {
  const first = await store('p1', 'hello', { path: 'notes.txt' });
  assert.match(first.batch, /^\d{19}$/);
  assert.equal(first.dir, `${SANDBOX_ROOT}/p1/${first.batch}`);
  assert.equal(first.path, `${first.dir}/notes.txt`);
  const second = await store('p1', 'img', { path: 'shots/a b.png', batch: first.batch });
  assert.equal(second.path, `${first.dir}/shots/a_b.png`);
  assert.equal(readFileSync(onDisk(first.path), 'utf8'), 'hello');
  assert.equal(readFileSync(onDisk(second.path), 'utf8'), 'img');
});

test('refuses a body longer or shorter than declared, leaving nothing', async () => {
  await assert.rejects(storeUpload('p2', body('too long'), { path: 'x', size: 3 }), /larger than declared/);
  await assert.rejects(storeUpload('p2', body('ab'), { path: 'x', size: 3 }), /incomplete/);
  assert.deepEqual(readdirSync(join(root, 'p2')), []);
});

test('refuses a batch it did not make and a name that is nothing', async () => {
  await assert.rejects(store('p3', 'x', { path: 'a', batch: '../p1' }), { status: 400 });
  await assert.rejects(store('p3', 'x', { path: '/' }), { status: 400 });
  assert.equal(deleteUploadBatch('p3', '../p1'), false);
});

test('cancelling deletes the batch; deleting the project deletes them all', async () => {
  const { batch, path } = await store('p4', 'x', { path: 'a.txt' });
  assert.ok(deleteUploadBatch('p4', batch));
  assert.ok(!existsSync(onDisk(path)));
  await store('p4', 'y', { path: 'b.txt' });
  clearUploads('p4');
  assert.ok(!existsSync(join(root, 'p4')));
});

test('a new batch drops batches past 30 days and past 50, keeping the newest', async () => {
  const dir = join(root, 'p5');
  const old = `${Date.now() - 31 * 24 * 3600 * 1000}000000`;
  mkdirSync(join(dir, old), { recursive: true });
  writeFileSync(join(dir, old, 'a'), 'x');
  const recent = [];
  for (let i = 0; i < 55; i++) {
    const b = `${Date.now() - (i + 1) * 60000}000000`;
    recent.push(b);
    mkdirSync(join(dir, b), { recursive: true });
  }
  const { batch } = await store('p5', 'new', { path: 'new.txt' });
  const left = readdirSync(dir).sort().reverse();
  assert.equal(left.length, 50);
  assert.equal(left[0], batch);
  assert.ok(!left.includes(old));
  assert.deepEqual(left.slice(1), recent.slice(0, 49));
});
