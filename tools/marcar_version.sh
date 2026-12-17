#!/bin/sh
# Marca la versión que se sube a producción. Correr en main, justo antes del
# pase, con todo ya mergeado y sin cambios pendientes:
#   sh tools/marcar_version.sh
# Escribe en backend/VERSION "v<fecha>-<commit>" (ej. v2026.12.17-db9e9df) y lo
# commitea. El commit que figura es el último con código: lo subido incluye
# todo hasta ese commit, más este que solo cambia VERSION. Si hay dos subidas
# el mismo día, el commit las distingue.
set -e
cd "$(dirname "$0")/.."
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Hay cambios sin commitear; commitealos antes de marcar la versión." >&2
  exit 1
fi
v="v$(date +%Y.%m.%d)-$(git rev-parse --short=7 HEAD)"
printf '%s\n' "$v" > backend/VERSION
git add backend/VERSION
git commit -q -m "Versión $v"
echo "$v"
