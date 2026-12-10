#!/bin/sh
# Installs Node and the agent CLIs (Claude Code, Codex, GitHub Copilot CLI,
# Google Antigravity CLI) into the `loop-agents`
# volume, mounted here read-write at /opt/loop. Run by the backend
# (agent-toolchain.js) inside a throwaway `claude-inner` container, so the
# binaries match the sandbox's arch and libc.
#
# Agent containers mount the volume read-only and reach the CLIs through
# /opt/loop/bin. Keeping them out of the image means updating them never
# invalidates the image's layers, and bundling their own Node means nothing a
# project installs in its sandbox (a different nodejs, nvm, …) can break them.
#
# Layout:
#   versions/<id>/node/   Node.js distribution used only by the CLIs
#   versions/<id>/npm/    npm --prefix: lib/node_modules + npm's bin links
#   versions/<id>/agy/    Antigravity's binary, which isn't on npm
#   versions/<id>/bin/    wrappers that run each CLI on the bundled Node
#   versions/<id>/versions.json
#   versions/<id>/current-since  when it became current (UTC, like <id>)
#   current -> versions/<id>     swapped atomically once an install succeeds
#   bin -> current/bin
#
# The last line of stdout is versions.json.
set -eu

ROOT=/opt/loop
# Claude Code declares `engines.node >=22` from 2.1.198 on, and npm silently
# installs the newest release whose engines the running Node satisfies rather
# than failing — keep this at or above every CLI's engines.node.
NODE_MAJOR=24
ID=$(date -u +%Y%m%d%H%M%S)
V="$ROOT/versions/$ID"

mkdir -p "$V/node" "$V/npm" "$V/bin"
trap 'rm -rf "$V"' EXIT

case "$(uname -m)" in
  x86_64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

DIST="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
curl -fsSL "$DIST/SHASUMS256.txt" -o "$V/SHASUMS256.txt"
TARBALL=$(awk -v re="^node-v[0-9.]+-linux-$ARCH\\.tar\\.gz\$" '$2 ~ re { print $2 }' "$V/SHASUMS256.txt")
EXPECTED=$(awk -v f="$TARBALL" '$2 == f { print $1 }' "$V/SHASUMS256.txt")
[ -n "$TARBALL" ] || { echo "no linux-$ARCH tarball in $DIST" >&2; exit 1; }
echo "Downloading $TARBALL…"
curl -fsSL "$DIST/$TARBALL" -o "$V/node.tar.gz"
ACTUAL=$(sha256sum "$V/node.tar.gz" | cut -d' ' -f1)
[ "$ACTUAL" = "$EXPECTED" ] || { echo "checksum mismatch for $TARBALL" >&2; exit 1; }
tar -xzf "$V/node.tar.gz" -C "$V/node" --strip-components=1
rm "$V/node.tar.gz" "$V/SHASUMS256.txt"

# @latest is explicit so a stale metadata cache can't pin an old version.
# Claude Code's postinstall swaps its placeholder bin for the platform's native
# binary; newer npm skips install scripts that aren't explicitly allowed, which
# would leave `claude` as a non-working stub.
PATH="$V/node/bin:$PATH" npm install -g --prefix "$V/npm" --no-fund --no-audit \
  --allow-scripts=@anthropic-ai/claude-code \
  @anthropic-ai/claude-code@latest @openai/codex@latest @github/copilot@latest

# npm's bin links run `#!/usr/bin/env node`, which would pick up whatever node
# is first on the sandbox's PATH. The wrappers pin the bundled one instead — or
# exec the target directly if a CLI ships a native binary rather than a script.
for cli in claude codex copilot; do
  target=$(readlink -f "$V/npm/bin/$cli")
  if [ "$(head -c 2 "$target")" = '#!' ] && head -n 1 "$target" | grep -q node; then
    run="\"$V/node/bin/node\" \"$target\""
  else
    run="\"$target\""
  fi
  printf '#!/bin/sh\nexec %s "$@"\n' "$run" > "$V/bin/$cli"
  chmod +x "$V/bin/$cli"
done

# Antigravity, as its own installer (https://antigravity.google/cli/install.sh)
# gets it, without the changes that makes to the home directory. The others
# don't depend on this download: if it fails, its version is null.
AGY_MANIFESTS=https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests
install_agy() {
  case "$ARCH" in x64) agy_arch=amd64 ;; *) agy_arch=$ARCH ;; esac
  mkdir -p "$V/agy" &&
  curl -fsSL --retry 3 "$AGY_MANIFESTS/linux_$agy_arch.json" -o "$V/agy/manifest.json" &&
  agy_field() { "$V/node/bin/node" -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]] || ""' "$V/agy/manifest.json" "$1"; } &&
  agy_url=$(agy_field url) && agy_sum=$(agy_field sha512) &&
  [ -n "$agy_url" ] && [ -n "$agy_sum" ] &&
  curl -fsSL --retry 3 "$agy_url" -o "$V/agy/download" &&
  echo "$agy_sum  $V/agy/download" | sha512sum -c - >/dev/null &&
  case "$agy_url" in
    *.tar.gz*) tar -xzf "$V/agy/download" -C "$V/agy" antigravity && mv "$V/agy/antigravity" "$V/agy/agy" && rm "$V/agy/download" ;;
    *) mv "$V/agy/download" "$V/agy/agy" ;;
  esac &&
  chmod +x "$V/agy/agy" &&
  printf '#!/bin/sh\nexec "%s" "$@"\n' "$V/agy/agy" > "$V/bin/agy" &&
  chmod +x "$V/bin/agy"
}

# Running each CLI proves it works (e.g. that Codex's optional platform package
# with its prebuilt binary got installed) before anything is pointed at it.
version() { AGY_CLI_DISABLE_AUTO_UPDATE=true COPILOT_AUTO_UPDATE=false "$V/bin/$1" --version | grep -oE '[0-9]+\.[0-9]+\.[0-9]+[^ ]*' | head -n 1 | sed 's/\.$//'; }
CLAUDE_VERSION=$(version claude)
CODEX_VERSION=$(version codex)
COPILOT_VERSION=$(version copilot)
AGY_VERSION=
if install_agy; then AGY_VERSION=$(version agy) || AGY_VERSION=; fi
if [ -z "$AGY_VERSION" ]; then
  echo "Antigravity could not be installed; the other agents are" >&2
  rm -rf "$V/agy" "$V/bin/agy"
fi
"$V/node/bin/node" -e 'console.log(JSON.stringify({ id: process.argv[1], claude: process.argv[2], codex: process.argv[3], copilot: process.argv[4], antigravity: process.argv[5] || null, node: process.version }))' \
  "$ID" "$CLAUDE_VERSION" "$CODEX_VERSION" "$COPILOT_VERSION" "$AGY_VERSION" > "$V/versions.json"

trap - EXIT
ln -sfn "versions/$ID" "$ROOT/current.tmp"
mv -T "$ROOT/current.tmp" "$ROOT/current"
date -u +%Y%m%d%H%M%S > "$V/current-since"
[ -L "$ROOT/bin" ] || ln -sfn current/bin "$ROOT/bin"

# Remove the installs no sandbox can be running. KEEP_FROM is the oldest one a
# running sandbox may use (the backend works it out: agent-toolchain.js); without
# it, keep the new install and the one before it, as after an update that
# restarts every sandbox. An install without versions.json never finished.
KEEP=${KEEP_FROM:-$(for d in $(ls -1 "$ROOT/versions" | sort -r); do [ -e "$ROOT/versions/$d/versions.json" ] && echo "$d"; done | sed -n 2p)}
ls -1 "$ROOT/versions" | while read -r old; do
  [ "$old" = "$ID" ] && continue
  if [ ! -e "$ROOT/versions/$old/versions.json" ] || { [ -n "$KEEP" ] && [ "$old" -lt "$KEEP" ] 2>/dev/null; }; then
    rm -rf "$ROOT/versions/$old"
  fi
done

cat "$V/versions.json"
