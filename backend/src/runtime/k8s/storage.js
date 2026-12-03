// Volumes and cleanup under k8s. A compose named volume is the host directory
// <state>/volumes/<project>/<volume> (Loop's pod sees <state> at /state), so
// listing and deleting are plain directory operations. Names in the API are
// `<project>_<volume>`, like compose's own volume names; project ids never
// contain `_`, so the first `_` separates the two.
import { readdirSync, statSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { getProjectLabel } from '../../data.js';
import { listPods, selector } from './kubectl.js';
import { instance } from './instance.js';
import { catalog, listTags, deleteImage } from './registry.js';

const VOLUMES = () => join(instance.stateRoot, 'volumes');
const PROJECT_ID_RE = /^[a-z0-9]+(?:-+[a-z0-9]+)*$/;

// Loop path of a named volume → [{ name, state }] of the stack pods mounting
// it, from their `loop.volumes` annotation (compose.js). Pods started before
// that annotation existed are matched by their hostPath volumes.
async function volumeUsers() {
  const users = new Map();
  const add = (path, entry) => {
    if (!users.has(path)) users.set(path, []);
    users.get(path).push(entry);
  };
  const pods = await listPods(selector({ 'loop.instance': instance.name, 'loop.kind': 'stack' })).catch(() => []);
  const hostState = `${instance.hostStateRoot}/`;
  for (const p of pods) {
    const entry = { name: p.metadata.name, state: p.metadata.deletionTimestamp ? 'stopping' : (p.status?.phase || 'Pending').toLowerCase() };
    const annotated = p.metadata.annotations?.['loop.volumes'];
    if (annotated) {
      try { for (const path of JSON.parse(annotated)) add(path, entry); } catch {}
      continue;
    }
    for (const v of p.spec.volumes || []) {
      if (v.hostPath?.type === 'DirectoryOrCreate' && v.hostPath.path.startsWith(hostState)) {
        add(`/state/${v.hostPath.path.slice(hostState.length)}`, entry);
      }
    }
  }
  return users;
}

const ACTIVE = new Set(['running', 'pending', 'stopping']);

function volumeDirs() {
  const out = [];
  if (!existsSync(VOLUMES())) return out;
  for (const project of readdirSync(VOLUMES())) {
    const dir = join(VOLUMES(), project);
    if (!statSync(dir).isDirectory()) continue;
    for (const vol of readdirSync(dir)) {
      if (statSync(join(dir, vol)).isDirectory()) out.push({ project, vol });
    }
  }
  return out;
}

export async function listVolumes() {
  const users = await volumeUsers();
  return volumeDirs().map(({ project, vol }) => {
    const containers = users.get(`/state/volumes/${project}/${vol}`) || [];
    return {
      name: `${project}_${vol}`,
      createdAt: statSync(join(VOLUMES(), project, vol)).birthtime.toISOString(),
      project,
      projectLabel: getProjectLabel(project),
      containers,
      inUse: containers.some(c => ACTIVE.has(c.state)),
    };
  }).sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
}

export async function removeVolume(name) {
  const sep = name.indexOf('_');
  const project = name.slice(0, sep);
  const vol = name.slice(sep + 1);
  if (sep <= 0 || !PROJECT_ID_RE.test(project) || !vol || vol.includes('/') || vol.startsWith('.')) {
    throw Object.assign(new Error('invalid volume name'), { status: 400 });
  }
  const dir = join(VOLUMES(), project, vol);
  if (!existsSync(dir)) throw Object.assign(new Error('no such volume'), { status: 404 });
  const active = ((await volumeUsers()).get(`/state/volumes/${project}/${vol}`) || [])
    .filter(c => ACTIVE.has(c.state));
  if (active.length) {
    throw Object.assign(new Error(`In use by the running stack (${active.map(c => c.name).join(', ')}) — stop the project first.`), { status: 409 });
  }
  rmSync(dir, { recursive: true, force: true });
}

// Volumes and built images of projects that no longer exist. Volumes of live
// projects are never touched here; resetting one is a user action.
export async function pruneProjectStorage(isLiveProject) {
  let volumes = 0;
  if (existsSync(VOLUMES())) {
    for (const project of readdirSync(VOLUMES())) {
      if (!PROJECT_ID_RE.test(project) || isLiveProject(project)) continue;
      rmSync(join(VOLUMES(), project), { recursive: true, force: true });
      console.log(`[gc] removed volumes of deleted project ${project}`);
      volumes++;
    }
  }
  const releaseVolumes = join(instance.stateRoot, 'release-volumes');
  if (existsSync(releaseVolumes)) {
    for (const project of readdirSync(releaseVolumes)) {
      if (!PROJECT_ID_RE.test(project) || isLiveProject(project)) continue;
      rmSync(join(releaseVolumes, project), { recursive: true, force: true });
      console.log(`[gc] removed release volumes of deleted project ${project}`);
      volumes++;
    }
  }
  let images = 0;
  const prefix = `${instance.registry.slice(instance.registry.indexOf('/') + 1)}/stacks/`;
  for (const repo of await catalog(instance.registry).catch(() => [])) {
    if (!repo.startsWith(prefix)) continue;
    const project = repo.slice(prefix.length).split('/')[0];
    if (!PROJECT_ID_RE.test(project) || isLiveProject(project)) continue;
    const image = `${instance.registry.split('/')[0]}/${repo}`;
    for (const tag of await listTags(image).catch(() => [])) {
      if (await deleteImage(`${image}:${tag}`).catch(() => false)) images++;
    }
  }
  console.log(`[gc] removed ${volumes} deleted-project volume dir(s), ${images} image(s)`);
}
