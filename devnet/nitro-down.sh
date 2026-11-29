#!/usr/bin/env bash
# FM-41: stop the local Nitro testnode and remove its containers and volumes. Safe to run when it isn't up.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/nitro-env.sh"
if [ ! -f "$NITRO_DIR/docker-compose.yaml" ] || ! command -v docker >/dev/null; then
  echo "nitro: no testnode checkout or no docker, nothing to stop"
  exit 0
fi
nitro_compose down -v --remove-orphans >/dev/null 2>&1 || true
echo "nitro testnode down"
