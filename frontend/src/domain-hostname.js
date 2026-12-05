// What a hostname typed in the release dialog would be, given the domains
// service's list (backend/src/app-domains.js) and the release (project id).
// Kinds:
//   empty, invalid
//   dup         already this release's
//   inuse       another release's (from): adding moves it here
//   covered     a domain, or a name under a wildcard, that's verified (via)
//   unverified  the same, not verified yet: it can be added, and goes live
//               once its DNS checks pass
//   deep        under one of the domains, but not covered by it (via)
//   foreign     not under any of the domains (apex: its last two labels)
const ROUTED = new Set(['active', 'failing']);
const HOST_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export function normalizeHostname(raw) {
  return String(raw ?? '').trim().toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d*$/, '').replace(/\.$/, '');
}

export function classifyHostname(raw, domains, release) {
  const h = normalizeHostname(raw);
  if (!h) return { kind: 'empty', h };
  if (h.length > 253 || !HOST_RE.test(h)) return { kind: 'invalid', h };
  const verified = d => ROUTED.has(d.status);
  const entry = domains.find(d => d.name === h);
  if (entry) {
    const via = entry.under ?? h;
    if (entry.release === release) return { kind: 'dup', h, via };
    if (entry.release) return { kind: 'inuse', h, via, from: entry.release, domain: entry };
    return { kind: verified(entry) ? 'covered' : 'unverified', h, via, domain: entry };
  }
  const wildcard = domains.find(d => d.name === `*.${h.slice(h.indexOf('.') + 1)}`);
  if (wildcard) return { kind: verified(wildcard) ? 'covered' : 'unverified', h, via: wildcard.name, domain: wildcard };
  const base = domains.find(d => !d.under && h.endsWith(`.${d.name.replace(/^\*\./, '')}`));
  if (base) return { kind: 'deep', h, via: base.name, domain: base };
  return { kind: 'foreign', h, apex: h.split('.').slice(-2).join('.') };
}

// The domain a status links to for verifying: a wildcard's base, else the name.
export const zoneOf = name => name.replace(/^\*\./, '');
