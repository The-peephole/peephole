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
# Layout:   <prefix>/lib/gvisor/<release>/{runsc,containerd-shim-runsc-v1,gvisor-bin/,
#                                           .manifest.sha256,.release}
#           <prefix>/bin/runsc and <prefix>/bin/containerd-shim-runsc-v1 are
#           symlinks into the active release directory.
#
# Usage:    ./install-runsc.sh [--release 20261228.0] [--prefix /usr/local]
#                              [--sha512 <hex>] [--trust-remote-checksum]
#                              [--force]
# Environment (mainly for tests): GVISOR_BASE_URL, GVISOR_TARBALL (use a local
# archive instead of downloading; --sha512 is then required),
# INSTALL_RUNSC_TEST_FAIL=after-first-link (test seam: fail while switching links).
#
# Safety: the archive is verified against a pinned or caller-supplied SHA-512
# before it is opened, listed and checked member by member (regular files and
# directories only; no absolute paths, no "..") and extracted into a private
# staging directory. The extracted runsc must report the requested release.
# Nothing is installed unless every required file is present. An existing,
# different runsc/shim or a different active release is never replaced without
# --force. An installed release is only treated as "already installed" when its
# files still match the manifest written at install time, its links point to
# it, everything is executable and runsc reports the right version. If
# switching the two links fails half-way, the previous links are restored.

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
NAMES=(runsc containerd-shim-runsc-v1)

die() { echo "install-runsc: $*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release) RELEASE="${2:?--release needs a value}"; shift 2 ;;
    --prefix) PREFIX="${2:?--prefix needs a value}"; shift 2 ;;
    --sha512) EXPECTED_SHA512="${2:?--sha512 needs a value}"; shift 2 ;;
    --trust-remote-checksum) TRUST_REMOTE=1; shift ;;
    --force) FORCE=1; shift ;;
    -h|--help) sed -n '3,34p' "$0"; exit 0 ;;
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

# Does $1 contain a complete, unmodified, executable installation of $RELEASE?
verify_release_dir() {
  local dir="$1" name line
  for name in "${NAMES[@]}"; do [[ -f "$dir/$name" && -x "$dir/$name" ]] || return 1; done
  [[ -d "$dir/gvisor-bin" ]] || return 1
  [[ -n "$(find "$dir/gvisor-bin" -type f -print -quit)" ]] || return 1
  [[ -z "$(find "$dir/gvisor-bin" -type f ! -perm -u+x -print -quit)" ]] || return 1
  [[ -f "$dir/.manifest.sha256" && -f "$dir/.release" ]] || return 1
  grep -qx "release=$RELEASE" "$dir/.release" || return 1
  (cd "$dir" && sha256sum --check --quiet --strict .manifest.sha256) >/dev/null 2>&1 || return 1
  # no file that the manifest does not know about
  diff -q <(cd "$dir" && find . -type f ! -name '.manifest.sha256' | LC_ALL=C sort) \
          <(sed 's/^[0-9a-f]*  //' "$dir/.manifest.sha256" | LC_ALL=C sort) >/dev/null || return 1
  # Capture the whole output, then take its first line. `| head -n 1` lets head
  # exit while runsc still writes its second line: runsc dies of SIGPIPE (141)
  # and `pipefail` turns a healthy installation into a failure.
  line="$("$dir/runsc" --version 2>&1)" || return 1
  line="${line%%$'\n'*}"
  [[ "$line" == *"release-$RELEASE"* ]] || return 1
}

link_state() { # prints "ok", "absent", or "other" for $BIN_DIR/$1 against this release
  local link="$BIN_DIR/$1"
  if [[ -L "$link" && "$(readlink "$link")" == "$TARGET/$1" ]]; then echo ok
  elif [[ -e "$link" || -L "$link" ]]; then echo other
  else echo absent; fi
}

# --- protect an existing installation ------------------------------------
for name in "${NAMES[@]}"; do
  if [[ "$(link_state "$name")" == "other" && $FORCE -ne 1 ]]; then
    current="$(readlink "$BIN_DIR/$name" 2>/dev/null || echo 'a regular file')"
    die "$BIN_DIR/$name already exists (points to: $current); refusing to replace it without --force"
  fi
done

# Switch both links to $TARGET; if the second switch fails, restore the first.
activate() {
  local name stamp prev_runsc prev_kind=""
  stamp="$(date +%s)"
  for name in "${NAMES[@]}"; do ln -sfn "$TARGET/$name" "$BIN_DIR/.$name.new"; done
  if [[ -L "$BIN_DIR/runsc" ]]; then prev_runsc="$(readlink "$BIN_DIR/runsc")"; prev_kind=link
  elif [[ -e "$BIN_DIR/runsc" ]]; then prev_kind=file; fi
  for name in "${NAMES[@]}"; do
    if [[ -e "$BIN_DIR/$name" && ! -L "$BIN_DIR/$name" ]]; then
      ln -- "$BIN_DIR/$name" "$BIN_DIR/$name.replaced.$stamp" 2>/dev/null \
        || cp -p -- "$BIN_DIR/$name" "$BIN_DIR/$name.replaced.$stamp"
    fi
  done
  if ! mv -fT "$BIN_DIR/.runsc.new" "$BIN_DIR/runsc"; then
    rm -f -- "$BIN_DIR/.runsc.new" "$BIN_DIR/.containerd-shim-runsc-v1.new"
    return 1
  fi
  if [[ "${INSTALL_RUNSC_TEST_FAIL:-}" == "after-first-link" ]] \
     || ! mv -fT "$BIN_DIR/.containerd-shim-runsc-v1.new" "$BIN_DIR/containerd-shim-runsc-v1"; then
    echo "install-runsc: switching the links failed; restoring the previous runsc link" >&2
    case "$prev_kind" in
      link) ln -sfn "$prev_runsc" "$BIN_DIR/.runsc.restore"; mv -fT "$BIN_DIR/.runsc.restore" "$BIN_DIR/runsc" ;;
      file) mv -f -- "$BIN_DIR/runsc.replaced.$stamp" "$BIN_DIR/runsc" ;;
      *) rm -f -- "$BIN_DIR/runsc" ;;
    esac
    rm -f -- "$BIN_DIR/.runsc.new" "$BIN_DIR/.containerd-shim-runsc-v1.new"
    return 1
  fi
}

# --- the release directory already exists --------------------------------
if [[ -e "$TARGET" ]]; then
  if verify_release_dir "$TARGET"; then
    if [[ "$(link_state runsc)" == "ok" && "$(link_state containerd-shim-runsc-v1)" == "ok" ]]; then
      echo "gVisor $RELEASE is already installed and verified ($TARGET); nothing to do"
      exit 0
    fi
    activate || die "could not activate $RELEASE"
    echo "Activated the verified installation $TARGET"
    exit 0
  fi
  [[ $FORCE -eq 1 ]] || die "$TARGET exists but is damaged or incomplete (a file changed, is missing or extra, or runsc does not report release-$RELEASE); use --force to reinstall it"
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

for required in "${NAMES[@]}"; do
  [[ -f "$EXTRACT/$required" ]] || die "the archive has no $required"
done
[[ -d "$EXTRACT/gvisor-bin" ]] || die "the archive has no gvisor-bin/ helper directory"
chmod a+rx "$EXTRACT/runsc" "$EXTRACT/containerd-shim-runsc-v1"
find "$EXTRACT/gvisor-bin" -type f -exec chmod a+rx {} +
# Whole output first, first line second (no `| head`: see verify_release_dir).
VERSION_LINE="$("$EXTRACT/runsc" --version 2>&1)" || die "the extracted runsc does not run"
VERSION_LINE="${VERSION_LINE%%$'\n'*}"
[[ "$VERSION_LINE" == *"release-$RELEASE"* ]] || die "the archive contains '$VERSION_LINE', not release-$RELEASE; nothing was installed"

# manifest of exactly what was extracted, checked again on every later run
printf 'release=%s\narchive_sha512=%s\n' "$RELEASE" "${ACTUAL_SHA512,,}" > "$EXTRACT/.release"
(cd "$EXTRACT" && find . -type f | LC_ALL=C sort | xargs -d '\n' sha256sum) > "$STAGE/manifest.sha256"
mv -- "$STAGE/manifest.sha256" "$EXTRACT/.manifest.sha256"

# --- install: versioned directory, then both links ---------------------------
if [[ -e "$TARGET" ]]; then
  mv -- "$TARGET" "$LIB_DIR/.replaced-$RELEASE.$(date +%s)"
fi
mv -- "$EXTRACT" "$TARGET"
if ! activate; then
  rm -rf -- "$TARGET" # created by this run and never made active
  die "installation of $RELEASE failed; the previous installation is unchanged"
fi

echo "Installed gVisor $RELEASE into $TARGET"
echo "$VERSION_LINE"
