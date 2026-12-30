#!/usr/bin/env bash
set -euo pipefail

# Installs a pinned gVisor release (runsc, containerd-shim-runsc-v1 and the
# gvisor-bin/ helper directory that runsc expects next to itself).
#
# gVisor now publishes one archive per release and architecture
# (<base>/<release>/<arch>/gvisor.tar.bz2 plus .sha512); the old per-binary
# paths under .../latest/<arch>/ return 404 and the old script also dropped
# the helper directory.
#
# Layout:   <prefix>/lib/gvisor/<release>/{runsc,containerd-shim-runsc-v1,gvisor-bin/}
#           <prefix>/bin/runsc and <prefix>/bin/containerd-shim-runsc-v1 are
#           symlinks into the active release directory.
#
# Usage:    ./install-runsc.sh [--release 20261228.0] [--prefix /usr/local]
#                              [--sha512 <hex>] [--trust-remote-checksum]
#                              [--force]
# Environment (mainly for tests): GVISOR_BASE_URL, GVISOR_TARBALL (use a local
# archive instead of downloading; --sha512 is then required).
#
# Safety: the archive is verified against a pinned or caller-supplied SHA-512
# before it is opened, listed and checked member by member (regular files and
# directories only; no absolute paths, no "..") and extracted into a private
# staging directory; nothing is installed unless every required file is
# present. An existing, different runsc or a different active release is never
# replaced without --force. Re-running the same release is a no-op.

DEFAULT_RELEASE="20261228.0"
# SHA-512 of gvisor.tar.bz2 for DEFAULT_RELEASE on x86_64 (verified against the
# published .sha512 on 2026-12-31).
DEFAULT_SHA512_X86_64="762f9518dd5a0c9139ef0b27b5c85e5973b7a93308a04cf02fb23a1df229d4986070086edb192b0cfe21318a60c85172b4a665688b76aec2c6035cb35e71d417"

RELEASE="$DEFAULT_RELEASE"
PREFIX="/usr/local"
EXPECTED_SHA512=""
TRUST_REMOTE=0
FORCE=0
BASE_URL="${GVISOR_BASE_URL:-https://storage.googleapis.com/gvisor/releases/release}"
LOCAL_TARBALL="${GVISOR_TARBALL:-}"

die() { echo "install-runsc: $*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release) RELEASE="${2:?--release needs a value}"; shift 2 ;;
    --prefix) PREFIX="${2:?--prefix needs a value}"; shift 2 ;;
    --sha512) EXPECTED_SHA512="${2:?--sha512 needs a value}"; shift 2 ;;
    --trust-remote-checksum) TRUST_REMOTE=1; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) sed -n '3,28p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ "$RELEASE" =~ ^[0-9]{8}\.[0-9]+$ ]] || die "release must look like 20261228.0 (got: $RELEASE)"
[[ "$PREFIX" == /* ]] || die "--prefix must be an absolute path"
[[ -z "$EXPECTED_SHA512" || "$EXPECTED_SHA512" =~ ^[0-9a-fA-F]{128}$ ]] || die "--sha512 must be 128 hex characters"
ARCH="$(uname -m)"
[[ "$ARCH" =~ ^[A-Za-z0-9_]+$ ]] || die "unexpected architecture: $ARCH"

LIB_DIR="$PREFIX/lib/gvisor"
BIN_DIR="$PREFIX/bin"
TARGET="$LIB_DIR/$RELEASE"
mkdir -p "$LIB_DIR" "$BIN_DIR" 2>/dev/null || die "cannot create $LIB_DIR or $BIN_DIR (run as root for /usr/local)"

# --- protect an existing installation ------------------------------------
for name in runsc containerd-shim-runsc-v1; do
  link="$BIN_DIR/$name"
  if [[ -e "$link" || -L "$link" ]]; then
    if [[ -L "$link" && "$(readlink "$link")" == "$TARGET/$name" ]]; then
      continue # already this release
    fi
    if [[ $FORCE -ne 1 ]]; then
      current="$(readlink "$link" 2>/dev/null || echo 'a regular file')"
      die "$link already exists (points to: $current); refusing to replace it without --force"
    fi
  fi
done
if [[ -L "$BIN_DIR/runsc" && "$(readlink "$BIN_DIR/runsc")" == "$TARGET/runsc" && -x "$TARGET/runsc" \
      && -d "$TARGET/gvisor-bin" && -L "$BIN_DIR/containerd-shim-runsc-v1" ]]; then
  echo "gVisor $RELEASE is already installed ($TARGET); nothing to do"
  exit 0
fi

# --- obtain and verify the archive ----------------------------------------
STAGE="$(mktemp -d "$LIB_DIR/.stage.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
ARCHIVE="$STAGE/gvisor.tar.bz2"

if [[ -n "$LOCAL_TARBALL" ]]; then
  [[ -f "$LOCAL_TARBALL" ]] || die "GVISOR_TARBALL does not exist: $LOCAL_TARBALL"
  [[ -n "$EXPECTED_SHA512" ]] || die "a local tarball requires --sha512"
  cp -- "$LOCAL_TARBALL" "$ARCHIVE"
else
  URL="$BASE_URL/$RELEASE/$ARCH/gvisor.tar.bz2"
  echo "Downloading $URL"
  curl --fail --silent --show-error --location --proto '=https' --retry 3 --max-time 600 \
    -o "$ARCHIVE" "$URL" || die "download failed: $URL"
  if [[ -z "$EXPECTED_SHA512" && "$RELEASE" == "$DEFAULT_RELEASE" && "$ARCH" == "x86_64" ]]; then
    EXPECTED_SHA512="$DEFAULT_SHA512_X86_64"
  fi
  REMOTE_SHA512="$(curl --fail --silent --show-error --location --proto '=https' --retry 3 --max-time 60 "$URL.sha512" | awk '{print $1; exit}')" \
    || die "could not fetch $URL.sha512"
  if [[ -z "$EXPECTED_SHA512" ]]; then
    [[ $TRUST_REMOTE -eq 1 ]] || die "no pinned checksum for $RELEASE/$ARCH: pass --sha512 <hex> (or --trust-remote-checksum to accept the published one)"
    EXPECTED_SHA512="$REMOTE_SHA512"
  elif [[ "${REMOTE_SHA512,,}" != "${EXPECTED_SHA512,,}" ]]; then
    die "the published checksum differs from the pinned checksum for $RELEASE/$ARCH"
  fi
fi

ACTUAL_SHA512="$(sha512sum "$ARCHIVE" | awk '{print $1}')"
[[ "${ACTUAL_SHA512,,}" == "${EXPECTED_SHA512,,}" ]] || die "SHA-512 mismatch for the archive (expected ${EXPECTED_SHA512:0:16}..., got ${ACTUAL_SHA512:0:16}...); nothing was installed"

# --- inspect members, then extract into the private staging directory ------
LISTING="$(tar -tvjf "$ARCHIVE")" || die "cannot read the archive"
while IFS= read -r line; do
  kind="${line:0:1}"
  [[ "$kind" == "-" || "$kind" == "d" ]] || die "unsafe archive member type '$kind' (only regular files and directories are allowed)"
done <<<"$LISTING"
while IFS= read -r member; do
  [[ "$member" != /* && "$member" != *".."* ]] || die "unsafe archive member name: $member"
done < <(tar -tjf "$ARCHIVE")

EXTRACT="$STAGE/extract"
mkdir "$EXTRACT"
tar -xjf "$ARCHIVE" -C "$EXTRACT" --no-same-owner

for required in runsc containerd-shim-runsc-v1; do
  [[ -f "$EXTRACT/$required" ]] || die "the archive has no $required"
done
[[ -d "$EXTRACT/gvisor-bin" ]] || die "the archive has no gvisor-bin/ helper directory"
chmod a+rx "$EXTRACT/runsc" "$EXTRACT/containerd-shim-runsc-v1"
find "$EXTRACT/gvisor-bin" -type f -exec chmod a+rx {} +
VERSION_LINE="$("$EXTRACT/runsc" --version 2>&1 | head -n 1)" || die "the extracted runsc does not run"

# --- install: versioned directory, then symlinks ---------------------------
if [[ -e "$TARGET" ]]; then
  [[ $FORCE -eq 1 ]] || die "$TARGET already exists but is not the active installation; use --force to replace it"
  mv -- "$TARGET" "$LIB_DIR/.replaced-$RELEASE.$(date +%s)"
fi
mv -- "$EXTRACT" "$TARGET"
for name in runsc containerd-shim-runsc-v1; do
  link="$BIN_DIR/$name"
  if [[ -e "$link" && ! -L "$link" ]]; then
    mv -- "$link" "$link.replaced.$(date +%s)"
  fi
  ln -sfn "$TARGET/$name" "$BIN_DIR/.$name.new"
  mv -fT "$BIN_DIR/.$name.new" "$link"
done

echo "Installed gVisor $RELEASE into $TARGET"
echo "$VERSION_LINE"
