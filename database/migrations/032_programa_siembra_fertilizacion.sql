-- Migración 032: Programa de Siembra y Fertilización (programa_siembra_fertilizacion.html, BUILD 27 del cliente)
--
-- Tablas propias del tablero, todas por empresa (confirmado por el cliente 2026-12-09):
--   psf_partidas        — partidas de semilla (genotipo, PG, P1000, pureza, vigor...).
--   psf_fert_productos  — productos fertilizantes con su composición.
--   psf_sembradoras     — sembradoras de la campaña.
--   psf_rangos          — rangos de fecha de siembra de la campaña y cultivo.
--   psf_siembra         — programación de siembra por lote (ambientes, curasemillas, inoculantes).
--   psf_fert            — fertilización por lote/ambiente (análisis, objetivos, aplicaciones).
--   psf_config          — coeficientes de la herramienta (una fila por empresa).
-- El registro completo del tablero va en `datos` (JSONB): su forma la define el
-- cliente y cambia de BUILD a BUILD; campania y lote_id van aparte para filtrar.
-- La herramienta 'ProgramaSiembra' pasa a apuntar a la página nueva (contrataciones
-- y permisos quedan como estaban).
-- Se puede volver a correr.
BEGIN;
CREATE TABLE IF NOT EXISTS psf_partidas (
    id          TEXT NOT NULL,
    empresa_id  TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    datos       JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (id, empresa_id)
);
CREATE INDEX IF NOT EXISTS idx_psf_partidas_empresa ON psf_partidas(empresa_id);
CREATE TABLE IF NOT EXISTS psf_fert_productos (
    id          TEXT NOT NULL,
    empresa_id  TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    datos       JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (id, empresa_id)
);
CREATE INDEX IF NOT EXISTS idx_psf_fert_productos_empresa ON psf_fert_productos(empresa_id);
CREATE TABLE IF NOT EXISTS psf_sembradoras (
    id          TEXT NOT NULL,
    empresa_id  TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    campania    TEXT NOT NULL DEFAULT '',
    datos       JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (id, empresa_id)
);
CREATE INDEX IF NOT EXISTS idx_psf_sembradoras_empresa ON psf_sembradoras(empresa_id, campania);
CREATE TABLE IF NOT EXISTS psf_rangos (
    id          TEXT NOT NULL,
    empresa_id  TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    campania    TEXT NOT NULL DEFAULT '',
    datos       JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (id, empresa_id)
);
CREATE INDEX IF NOT EXISTS idx_psf_rangos_empresa ON psf_rangos(empresa_id, campania);
CREATE TABLE IF NOT EXISTS psf_siembra (
    id          TEXT NOT NULL,
    empresa_id  TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    campania    TEXT NOT NULL DEFAULT '',
    lote_id     TEXT,
    datos       JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (id, empresa_id)
);
CREATE INDEX IF NOT EXISTS idx_psf_siembra_empresa ON psf_siembra(empresa_id, campania);
CREATE TABLE IF NOT EXISTS psf_fert (
    id          TEXT NOT NULL,
    empresa_id  TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    campania    TEXT NOT NULL DEFAULT '',
    lote_id     TEXT,
    datos       JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (id, empresa_id)
);
CREATE INDEX IF NOT EXISTS idx_psf_fert_empresa ON psf_fert(empresa_id, campania);
CREATE TABLE IF NOT EXISTS psf_config (
    empresa_id  TEXT PRIMARY KEY REFERENCES empresas(id) ON DELETE CASCADE,
    datos       JSONB NOT NULL DEFAULT '{}'
);
-- La herramienta conserva el id 'ProgramaSiembra' (el cliente lo mantiene en su
-- index y en pa-core); cambian el nombre, la descripción y la página.
UPDATE herramientas SET nombre = 'Programa de Siembra y Fertilización',
       descripcion = 'Programación de siembra por lote (partidas, densidad por ambiente, rangos de fecha, sembradoras) y de fertilización a partir del análisis de suelo. Necesidad de semilla e insumos.',
       url = 'programa_siembra_fertilizacion.html'
 WHERE id = 'ProgramaSiembra';
INSERT INTO migrations (migration, batch)
SELECT '032_programa_siembra_fertilizacion', COALESCE(MAX(batch),0)+1 FROM migrations
ON CONFLICT (migration) DO NOTHING;
COMMIT;
