/* =============================================================================
   padron_fitosanitarios_a_sql.js — genera el SQL del padrón de fitosanitarios
   =============================================================================
   Lee el Excel del padrón (hoja "EIQ Análisis", formato del archivo
   "Mayor Fitosanitarios Jun2026.xlsx" que mandó el cliente) y escribe:
     - una migración con la tabla + TRUNCATE + INSERT (para producción), y
     - database/init_padron_fitosanitarios.sql con solo los INSERT (base nueva:
       Docker lo corre después de init.sql, por orden alfabético).
   Para actualizar el padrón: correr de nuevo con el Excel nuevo y un número de
   migración nuevo. Los insumos ya cargados no se tocan.

   Uso (necesita el paquete xlsx; no es dependencia del backend):
     mkdir /tmp/padron && cd /tmp/padron && npm i xlsx@0.18.5
     NODE_PATH=/tmp/padron/node_modules node database/tools/padron_fitosanitarios_a_sql.js \
       "Mayor Fitosanitarios Jun2026.xlsx" database/migrations/029_padron_fitosanitarios.sql
   ============================================================================= */
'use strict';
const X = require('xlsx');
const fs = require('fs');
const path = require('path');

const [, , xlsxPath, migPath] = process.argv;
if (!xlsxPath || !migPath) { console.error('Uso: node padron_fitosanitarios_a_sql.js <padron.xlsx> <migracion.sql>'); process.exit(1); }

const wb = X.readFile(xlsxPath);
const ws = wb.Sheets['EIQ Análisis'];
if (!ws) { console.error('El Excel no tiene la hoja "EIQ Análisis"'); process.exit(1); }
const filas = X.utils.sheet_to_json(ws, { header: 1, defval: '' });
const cab = filas[0].map(String);
if (cab[0] !== 'N° Registro' || cab[1] !== 'Marca' || cab[7] !== 'EIQ Producto') {
  console.error('Encabezado inesperado en "EIQ Análisis": ' + cab.slice(0, 8).join(' | ')); process.exit(1);
}

const txt = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
const num = v => (v === '' || v == null || isNaN(Number(v))) ? null : Number(v);
const q = s => s == null ? 'NULL' : "'" + String(s).replace(/'/g, "''") + "'";
const BANDAS = { IA: 'Ia', IB: 'Ib', II: 'II', III: 'III', IV: 'IV' };

const vistos = new Set(), valores = [];
for (const r of filas.slice(1)) {
  const registro = txt(r[0]), marca = txt(r[1]);
  if (!registro || !marca || vistos.has(registro)) continue;
  vistos.add(registro);
  const activos = [];
  for (const i of [8, 11, 14, 17]) {          // Activo N, concentración %, EIQ ppio N
    const nombre = txt(r[i]); if (!nombre) continue;
    activos.push({ nombre, concentracion: num(r[i + 1]), eiq: num(r[i + 2]) });
  }
  const banda = BANDAS[txt(r[4]).toUpperCase()] || '';
  const form = txt(r[6]);
  valores.push('(' + [q(registro), q(marca), q(txt(r[2]) || null), q(txt(r[3]) || null), q(banda),
    q(txt(r[5]) || null), q(form ? form.split(/[\s(]/)[0].toUpperCase() : null), q(form || null),
    num(r[7]) == null ? 'NULL' : num(r[7]), q(JSON.stringify(activos)) + '::jsonb'].join(',') + ')');
}

const DDL = `CREATE TABLE IF NOT EXISTS padron_fitosanitarios (
    registro          TEXT PRIMARY KEY,          -- N° de registro SENASA
    marca             TEXT NOT NULL,
    empresa           TEXT,
    activos_texto     TEXT,                      -- "BICICLOPIRONA 3,75%, BROMOXINIL 25,48%"
    banda             TEXT NOT NULL DEFAULT '',  -- Ia, Ib, II, III, IV o '' (sin dato)
    uso               TEXT,                      -- Herbicida, Insecticida, Fungicida, Coadyuvante...
    formulacion_cod   TEXT,                      -- WG, SC, EC... (se cruza con formulaciones.codigo)
    formulacion       TEXT,
    eiq               NUMERIC(10,4),             -- EIQ del producto según el padrón
    activos           JSONB NOT NULL DEFAULT '[]' -- [{nombre, concentracion (%), eiq}]
);
CREATE INDEX IF NOT EXISTS idx_padron_fito_marca ON padron_fitosanitarios (lower(marca));`;

const inserts = [];
for (let i = 0; i < valores.length; i += 500) {
  inserts.push('INSERT INTO padron_fitosanitarios (registro, marca, empresa, activos_texto, banda, uso, formulacion_cod, formulacion, eiq, activos) VALUES\n' +
    valores.slice(i, i + 500).join(',\n') + ';');
}
const fuente = path.basename(xlsxPath);
const mig = `-- Migración: padrón de fitosanitarios (SENASA) para el alta de insumos en Maestros
-- Generado por database/tools/padron_fitosanitarios_a_sql.js desde "${fuente}" (${valores.length} productos).
-- Catálogo global de solo lectura: el alta de insumos lo usa para precargar nombre,
-- formulación, principios activos, banda y EIQ. Reemplaza el padrón entero; los
-- insumos ya cargados no se tocan. Se puede volver a correr.
-- Sin líneas en blanco: DBeaver las toma como fin de sentencia y corta el script.
BEGIN;
${DDL}
TRUNCATE padron_fitosanitarios;
${inserts.join('\n')}
COMMIT;
`;
fs.writeFileSync(migPath, mig);
const initPath = path.join(path.dirname(migPath), '..', 'init_padron_fitosanitarios.sql');
fs.writeFileSync(initPath, `-- Padrón de fitosanitarios para una base nueva (Docker corre este archivo después de
-- init.sql, por orden alfabético). Generado desde "${fuente}" (${valores.length} productos)
-- por database/tools/padron_fitosanitarios_a_sql.js; mismo contenido que la migración.
${inserts.join('\n')}
`);
console.log('OK:', valores.length, 'productos →', migPath, 'y', initPath);
