#!/usr/bin/env bash
# Launch skills-manager in development mode.
# Usage: ./scripts/launch.sh [args...]
set -euo pipefail

cd "$(dirname "$0")/.."
npm run build --silent
exec node dist/cli.js "$@"
