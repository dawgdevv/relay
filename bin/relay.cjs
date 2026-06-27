#!/bin/sh
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node --import tsx/esm "$SCRIPT_DIR/../src/index.ts" "$@"
