#!/usr/bin/env bash
# Firmamint (copied from LOCL-292 B2): install the Bitwarden Secrets Manager CLI (bws), pinned and
# checksum-verified, for cloud runs (Linux x86_64) and the Mac.
#
#   bash scripts/install-bws.sh            # installs to ~/.local/bin/bws
#   BWS_INSTALL_DIR=/opt/bin bash scripts/install-bws.sh
#
# Prints only what it does; never reads or prints BWS_ACCESS_TOKEN.
set -euo pipefail

VERSION="2.1.0"
DEST="${BWS_INSTALL_DIR:-$HOME/.local/bin}"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) TARGET="x86_64-unknown-linux-gnu" ;;
  Linux-aarch64) TARGET="aarch64-unknown-linux-gnu" ;;
  Darwin-arm64) TARGET="aarch64-apple-darwin" ;;
  Darwin-x86_64) TARGET="x86_64-apple-darwin" ;;
  *) echo "install-bws: unsupported platform $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

if command -v bws >/dev/null 2>&1 && bws --version 2>/dev/null | grep -q "$VERSION"; then
  echo "install-bws: bws $VERSION already installed ($(command -v bws))"
  exit 0
fi

BASE="https://github.com/bitwarden/sdk-sm/releases/download/bws-v${VERSION}"
ZIP="bws-${TARGET}-${VERSION}.zip"
SUMS="bws-sha256-checksums-${VERSION}.txt"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "install-bws: downloading $ZIP"
curl -fsSL -o "$WORK/$ZIP" "$BASE/$ZIP"
curl -fsSL -o "$WORK/$SUMS" "$BASE/$SUMS"

# Verify the zip against the release's checksum file before unpacking.
(
  cd "$WORK"
  grep " ${ZIP}\$" "$SUMS" > expected.txt || { echo "install-bws: $ZIP not in $SUMS" >&2; exit 1; }
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c expected.txt
  else
    shasum -a 256 -c expected.txt
  fi
)

mkdir -p "$DEST"
unzip -o -q "$WORK/$ZIP" -d "$WORK/out"
install -m 0755 "$WORK/out/bws" "$DEST/bws"
echo "install-bws: installed $("$DEST/bws" --version) to $DEST/bws"
case ":$PATH:" in *":$DEST:"*) ;; *) echo "install-bws: add $DEST to PATH" ;; esac
