#!/bin/sh
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not available. Use the original server window to stop Basket Studio."
  exit 1
fi
exec node local/stop.mjs
