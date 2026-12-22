-- Migración 035: Requerimiento de Fitosanitarios (Fitosanitarios.html, BUILD 4 del cliente)
--
-- Reemplaza al Fitosanitarios.html viejo (standalone, nunca migrado: no hay datos que traer).
-- Tablas en columnas (no JSONB), con tablas hijas para líneas, cultivos, lotes y etapas:
--   fito_etapas              etapas (global; las edita admin_general).
--   fito_recetas_genericas   recetas genéricas de Puntal (global; admin_general). Insumos y
--                            cultivos por nombre, porque cada empresa tiene su catálogo.
--   fito_recetas             recetas por empresa y campaña (generica_id: de qué genérica partió, solo referencia).
--   fito_programaciones      programaciones por empresa y campaña.
--   fito_prog_lotes          actividades del Plan de Uso de cada programación. Sin FK a
--                            actividades: la carga del Plan desde Excel las borra y las vuelve
--                            a crear; se re-vinculan por lote + cultivo + 1ra/2da (lote_id,
--                            tipo_actividad_id y es_segunda quedan guardados para eso).
--   fito_prog_etapas         receta elegida para cada etapa de una programación.
--   fito_precios             precio de planificación (U$S) por empresa e insumo.
--   fito_stock               stock corregido a mano por empresa e insumo (sin fila = el real).
-- version: control de edición simultánea (el guardado manda la que leyó; si cambió, 409).
-- El precio de referencia del insumo (U$S) va en insumos.datos->precioRef (Maestros).
-- Se puede volver a correr.
BEGIN;
CREATE TABLE IF NOT EXISTS fito_etapas (
    id      TEXT PRIMARY KEY,
    nombre  TEXT NOT NULL,
    orden   INTEGER NOT NULL DEFAULT 0,
    activo  BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fito_etapas_nombre ON fito_etapas (lower(trim(nombre)));
--
CREATE TABLE IF NOT EXISTS fito_recetas_genericas (
    id        TEXT PRIMARY KEY,
    nombre    TEXT NOT NULL,
    etapa_id  TEXT NOT NULL REFERENCES fito_etapas(id) ON DELETE RESTRICT,
    obs       TEXT NOT NULL DEFAULT '',
    version   INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS fito_generica_lineas (
    generica_id    TEXT NOT NULL REFERENCES fito_recetas_genericas(id) ON DELETE CASCADE,
    orden          INTEGER NOT NULL,
    insumo_id      TEXT,
    insumo_nombre  TEXT NOT NULL,
    dosis          NUMERIC(14,4),
    PRIMARY KEY (generica_id, orden)
);
CREATE TABLE IF NOT EXISTS fito_generica_cultivos (
    generica_id        TEXT NOT NULL REFERENCES fito_recetas_genericas(id) ON DELETE CASCADE,
    orden              INTEGER NOT NULL,
    tipo_actividad_id  TEXT,
    nombre             TEXT NOT NULL,
    PRIMARY KEY (generica_id, orden)
);
--
CREATE TABLE IF NOT EXISTS fito_recetas (
    id           TEXT NOT NULL,
    empresa_id   TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    campania_id  TEXT NOT NULL REFERENCES campanias(id) ON DELETE RESTRICT,
    nombre       TEXT NOT NULL,
    etapa_id     TEXT NOT NULL REFERENCES fito_etapas(id) ON DELETE RESTRICT,
    obs          TEXT NOT NULL DEFAULT '',
    generica_id  TEXT,
    version      INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (id, empresa_id)
);
CREATE INDEX IF NOT EXISTS idx_fito_recetas_empresa ON fito_recetas (empresa_id, campania_id);
CREATE TABLE IF NOT EXISTS fito_receta_lineas (
    receta_id   TEXT NOT NULL,
    empresa_id  TEXT NOT NULL,
    orden       INTEGER NOT NULL,
    insumo_id   TEXT NOT NULL,
    dosis       NUMERIC(14,4),
    PRIMARY KEY (receta_id, empresa_id, orden),
    FOREIGN KEY (receta_id, empresa_id) REFERENCES fito_recetas(id, empresa_id) ON DELETE CASCADE,
    FOREIGN KEY (insumo_id, empresa_id) REFERENCES insumos(id, empresa_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_fito_receta_lineas_insumo ON fito_receta_lineas (insumo_id, empresa_id);
CREATE TABLE IF NOT EXISTS fito_receta_cultivos (
    receta_id          TEXT NOT NULL,
    empresa_id         TEXT NOT NULL,
    tipo_actividad_id  TEXT NOT NULL,
    PRIMARY KEY (receta_id, empresa_id, tipo_actividad_id),
    FOREIGN KEY (receta_id, empresa_id) REFERENCES fito_recetas(id, empresa_id) ON DELETE CASCADE,
    FOREIGN KEY (tipo_actividad_id, empresa_id) REFERENCES tipos_actividad(id, empresa_id) ON DELETE RESTRICT
);
--
CREATE TABLE IF NOT EXISTS fito_programaciones (
    id                 TEXT NOT NULL,
    empresa_id         TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    campania_id        TEXT NOT NULL REFERENCES campanias(id) ON DELETE RESTRICT,
    nombre             TEXT NOT NULL DEFAULT '',
    tipo_actividad_id  TEXT,
    ha                 NUMERIC(12,2),
    ha_plan_ref        NUMERIC(12,2),
    eventual           BOOLEAN NOT NULL DEFAULT false,
    sumar              BOOLEAN NOT NULL DEFAULT true,
    version            INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (id, empresa_id),
    FOREIGN KEY (tipo_actividad_id, empresa_id) REFERENCES tipos_actividad(id, empresa_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_fito_prog_empresa ON fito_programaciones (empresa_id, campania_id);
CREATE TABLE IF NOT EXISTS fito_prog_lotes (
    prog_id            TEXT NOT NULL,
    empresa_id         TEXT NOT NULL,
    actividad_id       TEXT NOT NULL,
    lote_id            TEXT,
    tipo_actividad_id  TEXT,
    es_segunda         BOOLEAN NOT NULL DEFAULT false,
    ha_manual          NUMERIC(12,2),
    PRIMARY KEY (prog_id, empresa_id, actividad_id),
    FOREIGN KEY (prog_id, empresa_id) REFERENCES fito_programaciones(id, empresa_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_fito_prog_lotes_lote ON fito_prog_lotes (empresa_id, lote_id);
CREATE TABLE IF NOT EXISTS fito_prog_etapas (
    prog_id     TEXT NOT NULL,
    empresa_id  TEXT NOT NULL,
    etapa_id    TEXT NOT NULL REFERENCES fito_etapas(id) ON DELETE CASCADE,
    receta_id   TEXT NOT NULL,
    PRIMARY KEY (prog_id, empresa_id, etapa_id),
    FOREIGN KEY (prog_id, empresa_id) REFERENCES fito_programaciones(id, empresa_id) ON DELETE CASCADE,
    FOREIGN KEY (receta_id, empresa_id) REFERENCES fito_recetas(id, empresa_id) ON DELETE CASCADE
);
--
CREATE TABLE IF NOT EXISTS fito_precios (
    empresa_id  TEXT NOT NULL,
    insumo_id   TEXT NOT NULL,
    precio      NUMERIC(14,4) NOT NULL CHECK (precio >= 0),
    PRIMARY KEY (empresa_id, insumo_id),
    FOREIGN KEY (insumo_id, empresa_id) REFERENCES insumos(id, empresa_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS fito_stock (
    empresa_id  TEXT NOT NULL,
    insumo_id   TEXT NOT NULL,
    stock       NUMERIC(14,4) NOT NULL,
    PRIMARY KEY (empresa_id, insumo_id),
    FOREIGN KEY (insumo_id, empresa_id) REFERENCES insumos(id, empresa_id) ON DELETE CASCADE
);
-- Etapas iniciales del cliente
INSERT INTO fito_etapas (id, nombre, orden) VALUES
    ('et_0', 'Barbecho largo', 1),
    ('et_1', 'Barbecho corto', 2),
    ('et_2', 'Presiembra / Preemergencia', 3),
    ('et_3', 'Posemergencia', 4),
    ('et_4', 'Fungicidas / Insecticidas', 5)
ON CONFLICT DO NOTHING;
-- La herramienta mantiene el id 'Fitosanitarios' (contrataciones y permisos siguen valiendo)
UPDATE herramientas SET nombre = 'Requerimiento de Fitosanitarios',
       descripcion = 'Recetas, programación por etapa y necesidad de insumos fitosanitarios'
 WHERE id = 'Fitosanitarios';
INSERT INTO migrations (migration, batch)
SELECT '035_fitosanitarios', COALESCE(MAX(batch),0)+1 FROM migrations
ON CONFLICT (migration) DO NOTHING;
COMMIT;
