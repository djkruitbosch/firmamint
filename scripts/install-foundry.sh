#!/usr/bin/env bash
# Install the pinned Foundry (forge, anvil, cast) for a cloud run or a Mac pane (FM-1).
#
#   bash scripts/install-foundry.sh          # then: export PATH="$HOME/.foundry/bin:$PATH"
#
# Order: foundryup (official), else the official npm packages @foundry-rs/{forge,anvil,cast} (same release,
# published by the Foundry team with provenance). The cloud proxy blocks foundryup's attestation download and
# GitHub release pages, but allows registry.npmjs.org, so cloud runs end up on the npm route.
#
# Solidity compiler: forge downloads solc from binaries.soliditylang.org. If that host is blocked (cloud runs,
# 2026-11-23), set FOUNDRY_SOLC to a local solc; `--solcjs` writes a shim around the npm `solc` package (same
# version as foundry.toml) at $HOME/.foundry/solc-shim/solc and prints the export line. Local use only; CI
# downloads solc itself.
set -euo pipefail

FOUNDRY_VERSION="1.7.1"   # pin; bump only in its own ticket, together with .github/workflows/pr-check.yml (FM-9)
SOLC_VERSION="0.8.28"     # must match contracts/foundry.toml solc_version
BIN="$HOME/.foundry/bin"
mkdir -p "$BIN"

have_pinned() { command -v "$BIN/forge" >/dev/null 2>&1 && "$BIN/forge" --version 2>/dev/null | grep -q "Version: $FOUNDRY_VERSION"; }

if have_pinned; then
  echo "foundry $FOUNDRY_VERSION already installed in $BIN"
else
  if command -v foundryup >/dev/null 2>&1 && foundryup --install "v$FOUNDRY_VERSION" 2>/dev/null; then
    echo "foundry $FOUNDRY_VERSION installed with foundryup"
  else
    echo "foundryup not available here; installing @foundry-rs/*@$FOUNDRY_VERSION from npm"
    dir="$HOME/.foundry/npm"
    mkdir -p "$dir"
    [ -f "$dir/package.json" ] || echo '{"private":true}' > "$dir/package.json"
    npm install --prefix "$dir" --no-audit --no-fund --silent \
      "@foundry-rs/forge@$FOUNDRY_VERSION" "@foundry-rs/anvil@$FOUNDRY_VERSION" "@foundry-rs/cast@$FOUNDRY_VERSION"
    case "$(uname -s)-$(uname -m)" in
      Linux-x86_64) plat=linux-amd64 ;;
      Linux-aarch64) plat=linux-arm64 ;;
      Darwin-arm64) plat=darwin-arm64 ;;
      Darwin-x86_64) plat=darwin-amd64 ;;
      *) echo "unsupported platform $(uname -s)-$(uname -m)" >&2; exit 1 ;;
    esac
    for t in forge anvil cast; do
      ln -sf "$dir/node_modules/@foundry-rs/$t-$plat/bin/$t" "$BIN/$t"
    done
  fi
fi
"$BIN/forge" --version | head -1

if [ "${1:-}" = "--solcjs" ]; then
  shim="$HOME/.foundry/solc-shim"
  mkdir -p "$shim"
  [ -f "$shim/package.json" ] || echo '{"private":true}' > "$shim/package.json"
  npm install --prefix "$shim" --no-audit --no-fund --silent "solc@$SOLC_VERSION"
  cat > "$shim/solc" <<EOF
#!/usr/bin/env bash
# forge -> solcjs shim (local only; see scripts/install-foundry.sh).
if [[ " \$* " == *" --version "* ]]; then
  v=\$(node -e "console.log(require('$shim/node_modules/solc').version())")
  echo "solc, the solidity compiler commandline interface"; echo "Version: \${v%.Emscripten.clang}"; exit 0
fi
exec node -e "
const solc=require('$shim/node_modules/solc');const fs=require('fs');let i='';
process.stdin.on('data',d=>i+=d).on('end',()=>{
  const imp=p=>{try{return{contents:fs.readFileSync(p,'utf8')}}catch(e){return{error:e.message}}};
  process.stdout.write(solc.compile(i,{import:imp}));
});"
EOF
  chmod +x "$shim/solc"
  echo "solc shim: export FOUNDRY_SOLC=$shim/solc FOUNDRY_OFFLINE=true"
fi
