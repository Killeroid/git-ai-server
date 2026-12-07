#!/usr/bin/env bash
# Restore drill for the ClickHouse backups (T43). Usage: restore-drill.sh local | staging | local-backup
# The logic is in restore_drill.py next to this file (standard library only); see README.md in this directory.
set -euo pipefail
exec python3 -I "$(dirname "${BASH_SOURCE[0]}")/restore_drill.py" "$@"
