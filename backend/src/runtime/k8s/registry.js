// The local registry (zot on 127.0.0.1:5005, host network, as is Loop's pod)
// over the OCI distribution API: plain HTTP, no auth, reachable only on the host.
const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

// 127.0.0.1:5005/loop/x/sandbox:tag → { host, repo, ref }
export function parseRef(image) {
  const slash = image.indexOf('/');
  const host = image.slice(0, slash);
  let rest = image.slice(slash + 1);
  let ref = 'latest';
  const at = rest.indexOf('@');
  if (at !== -1) {
    ref = rest.slice(at + 1);
    rest = rest.slice(0, at);
  } else {
    const colon = rest.lastIndexOf(':');
    if (colon !== -1) {
      ref = rest.slice(colon + 1);
      rest = rest.slice(0, colon);
    }
  }
  return { host, repo: rest, ref };
}

// The manifest digest an image reference resolves to, or null if it's missing.
export async function manifestDigest(image) {
  const { host, repo, ref } = parseRef(image);
  const res = await fetch(`http://${host}/v2/${repo}/manifests/${ref}`, { method: 'HEAD', headers: { Accept: ACCEPT } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`registry: HEAD ${image} → ${res.status}`);
  return res.headers.get('docker-content-digest');
}

export async function listTags(repoImage) {
  const { host, repo } = parseRef(`${repoImage}:x`);
  const res = await fetch(`http://${host}/v2/${repo}/tags/list`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`registry: tags of ${repoImage} → ${res.status}`);
  return (await res.json()).tags || [];
}

// Untag an image (the registry's GC then frees layers nothing else uses).
export async function deleteImage(image) {
  const digest = await manifestDigest(image);
  if (!digest) return false;
  const { host, repo } = parseRef(image);
  const res = await fetch(`http://${host}/v2/${repo}/manifests/${digest}`, { method: 'DELETE' });
  return res.ok || res.status === 404;
}

// Every repository in the registry (`registry` is `host[/prefix]`; only the
// host is used).
export async function catalog(registry) {
  const host = registry.split('/')[0];
  const res = await fetch(`http://${host}/v2/_catalog?n=10000`);
  if (!res.ok) throw new Error(`registry: catalog → ${res.status}`);
  return (await res.json()).repositories || [];
}
