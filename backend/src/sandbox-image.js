// Per-project sandbox images. A repo extends its sandbox with, in `.loop/`:
//   sandbox.json        { "use": ["blender", …] } — layers from the shared
//                       library (sandbox-layers.js)
//   sandbox.Dockerfile  its own Dockerfile *fragment* (RUN/ENV/COPY…, no FROM),
//                       built with `.loop/` as the context
// Loop stacks them on the base `claude-inner` image: library layers in id order
// (a fixed order, so projects sharing layers share their cached prefix), then
// the repo's fragment. Tools a project needs then survive across sessions and
// workstreams instead of being reinstalled by setup scripts every time.
//
// Images are content-addressed: tagged `loop-sandbox:<hash>` of the base image
// id, the library layers used and the rest of `.loop/`. Workstreams (and
// projects) with the same inputs share one image, an unchanged setup costs only
// an `image exists` check, and any edit yields a new tag on the next session
// start. The agent
// CLIs come from the loop-agents volume (agent-toolchain.js), so updating them
// never invalidates these images.
//
// The build runs inside the terminal session itself (each runtime's
// sandboxCommand), so its output streams to the agent/shell tab the user is
// already looking at.
//
// This module is runtime-neutral. The runtime supplies an image backend:
//   { baseImage, imageRepo, baseImageId(), imageExists(tag) }
// baseImage/imageRepo name the images (the instance's `claude-inner` and
// `loop-sandbox` in the registry), baseImageId() identifies the base image's current contents for
// the content hash, and imageExists(tag) says whether a build can be skipped.
import { createHash } from 'crypto';
import {
  existsSync, readFileSync, readdirSync, lstatSync, readlinkSync, mkdirSync, writeFileSync, unlinkSync,
} from 'fs';
import { join } from 'path';
import { getLayer, layerFragmentError } from './sandbox-layers.js';

export const CONTEXT_DIR = '.loop';
export const FRAGMENT = `${CONTEXT_DIR}/sandbox.Dockerfile`;
const CONFIG_NAME = 'sandbox.json';
export const CONFIG = `${CONTEXT_DIR}/${CONFIG_NAME}`;
// Generated Dockerfiles live outside the repo, so the build context stays the
// repo's own `.loop/` and building never dirties the working tree.
const BUILD_DIR = '/tmp/loop-sandbox';

// Hash of every path, file and symlink target under dir, in a stable order.
// Top-level names in `skip` are left out.
function hashTree(hash, dir, rel = '', skip = new Set()) {
  if (!existsSync(join(dir, rel))) return;
  for (const name of readdirSync(join(dir, rel)).sort()) {
    if (!rel && skip.has(name)) continue;
    const path = rel ? `${rel}/${name}` : name;
    const stat = lstatSync(join(dir, path));
    if (stat.isDirectory()) {
      hash.update(`d\0${path}\0`);
      hashTree(hash, dir, path);
    } else if (stat.isSymbolicLink()) {
      hash.update(`l\0${path}\0${readlinkSync(join(dir, path))}\0`);
    } else if (stat.isFile()) {
      hash.update(`f\0${path}\0${stat.mode & 0o111 ? 'x' : '-'}\0`);
      hash.update(readFileSync(join(dir, path)));
      hash.update('\0');
    }
  }
}

// The project's `.loop/sandbox.json` as { use: [layer ids] }. Throws on a file
// that isn't valid JSON.
export function readSandboxConfig(repoPath) {
  const path = join(repoPath, CONFIG);
  if (!existsSync(path)) return { use: [] };
  const config = JSON.parse(readFileSync(path, 'utf8'));
  const use = Array.isArray(config?.use) ? config.use.filter(id => typeof id === 'string') : [];
  return { ...config, use };
}

// Write `use` (sorted, deduplicated) back to `.loop/sandbox.json`, keeping any
// other keys. Removes the file when nothing is left in it.
export function writeSandboxConfig(repoPath, use) {
  const path = join(repoPath, CONFIG);
  let config = {};
  try { config = readSandboxConfig(repoPath); } catch {}
  config.use = [...new Set(use)].sort();
  if (config.use.length === 0) delete config.use;
  if (Object.keys(config).length === 0) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  mkdirSync(join(repoPath, CONTEXT_DIR), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

export function readSandboxFragment(repoPath) {
  const path = join(repoPath, FRAGMENT);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

export function removeSandboxFragment(repoPath) {
  const path = join(repoPath, FRAGMENT);
  if (existsSync(path)) unlinkSync(path);
}

// The image a repo's sandbox should run on, without building anything:
//   { tag, dockerfile, layers, warnings }  — tag is the content address and
//                                            dockerfile the text to build it
//   { error, warnings }                    — the repo's setup can't be used
//   { warnings }                           — nothing to add; use the base image
async function resolveSandbox(repoPath, backend) {
  const warnings = [];
  let config;
  try {
    config = readSandboxConfig(repoPath);
  } catch (err) {
    return { error: `${CONFIG} is not valid JSON (${err.message}).`, warnings };
  }
  const fragment = readSandboxFragment(repoPath);
  // A FROM would start a new stage and drop the base image (and with it the
  // /opt/loop links the agent CLIs are reached through).
  if (fragment !== null && /^\s*FROM\s/im.test(fragment)) {
    return { error: `${FRAGMENT} must not contain FROM — it is layered on Loop's base sandbox image.`, warnings };
  }

  const layers = [];
  for (const id of [...new Set(config.use)].sort()) {
    const layer = getLayer(id);
    const problem = !layer ? 'is not in the library' : layerFragmentError(layer.fragment);
    if (problem) warnings.push(`Skipping library layer "${id}" from ${CONFIG}: ${problem}`);
    else layers.push(layer);
  }
  if (layers.length === 0 && fragment === null) return { warnings };

  const hash = createHash('sha256');
  hash.update(`${await backend.baseImageId()}\0`);
  for (const layer of layers) hash.update(`layer\0${layer.id}\0${layer.fragment}\0`);
  // sandbox.json is covered by the layers above; leaving it out lets repos that
  // list the same layers in a different order or format share one image.
  hashTree(hash, join(repoPath, CONTEXT_DIR), '', new Set([CONFIG_NAME]));

  const dockerfile = [
    `FROM ${backend.baseImage}`,
    ...layers.map(l => `# Library layer: ${l.id}\n${l.fragment.trim()}`),
    ...(fragment !== null ? [`# ${FRAGMENT}\n${fragment.trim()}`] : []),
  ].join('\n\n');
  return {
    tag: `${backend.imageRepo}:${hash.digest('hex').slice(0, 16)}`,
    dockerfile: `${dockerfile}\n`,
    layers: layers.map(l => l.id),
    warnings,
  };
}

// What the project's sandbox resolves to right now, for the UI.
export async function describeSandbox(repoPath, backend) {
  let resolved;
  try {
    resolved = await resolveSandbox(repoPath, backend);
  } catch (err) {
    resolved = { error: `Could not read ${CONTEXT_DIR}/: ${err.message}`, warnings: [] };
  }
  const image = resolved.tag || backend.baseImage;
  return {
    image,
    built: resolved.tag ? await backend.imageExists(resolved.tag) : true,
    layers: resolved.layers || [],
    error: resolved.error || null,
    warnings: resolved.warnings,
  };
}

// What a session starting now needs: { image } when it can start right away, or
// a build/warning step to run in the terminal first. Never throws — any problem
// degrades to the base image with a warning shown in the terminal.
export async function prepareSandbox(repoPath, backend) {
  let resolved;
  try {
    resolved = await resolveSandbox(repoPath, backend);
  } catch (err) {
    resolved = { error: `Could not read ${CONTEXT_DIR}/: ${err.message}`, warnings: [] };
  }
  const notes = [...resolved.warnings];
  if (resolved.error) notes.push(`${resolved.error} Starting on the base image.`);
  const warning = notes.join('\n') || undefined;
  if (!resolved.tag) return { image: backend.baseImage, warning };
  if (await backend.imageExists(resolved.tag)) return { image: resolved.tag, warning };

  mkdirSync(BUILD_DIR, { recursive: true });
  const dockerfile = join(BUILD_DIR, `${resolved.tag.split(':').pop()}.Dockerfile`);
  writeFileSync(dockerfile, resolved.dockerfile);
  // A build needs a context directory even when only library layers are used.
  const context = join(repoPath, CONTEXT_DIR);
  mkdirSync(context, { recursive: true });
  return {
    image: resolved.tag,
    warning,
    build: { tag: resolved.tag, dockerfile, context },
  };
}

// The tag each repo's current `.loop/` resolves to, for image cleanup: any
// sandbox image not in this set was left behind by an edited fragment or a
// deleted project.
export async function currentSandboxTags(repoPaths, backend) {
  const keep = new Set();
  for (const repoPath of repoPaths) {
    const resolved = await resolveSandbox(repoPath, backend).catch(() => null);
    if (resolved?.tag) keep.add(resolved.tag);
  }
  return keep;
}
