#!/bin/sh
# Lista las migraciones de database/migrations que NO están anotadas en la tabla
# migrations de la base (migración 031). Correr desde la carpeta del repo:
#   sh database/tools/migraciones_pendientes.sh
# Sin salida = no falta ninguna. Las que aparezcan se corren en orden, con:
#   docker exec -i pa_postgres_db sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < database/migrations/NNN_xxx.sql
DIR="$(dirname "$0")/../migrations"
ls "$DIR" | grep -E '^[0-9]{3}_.*\.sql$' | sed 's/\.sql$//' | sort > /tmp/pa_mig_archivos.txt
docker exec pa_postgres_db sh -c 'psql -tA -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT migration FROM migrations"' | sort > /tmp/pa_mig_base.txt || exit 1
comm -23 /tmp/pa_mig_archivos.txt /tmp/pa_mig_base.txt
rm -f /tmp/pa_mig_archivos.txt /tmp/pa_mig_base.txt
