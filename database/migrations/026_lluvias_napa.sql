-- Migración 026: Registro de Lluvias y Napa (lluvias_napa.html, BUILD 64 del cliente)
--
-- Tablas propias del tablero (no usan el blob `tableros` ni /api/maestros):
--   pluviometros                — pluviómetros/freatímetros de la empresa (campo opcional).
--                                 `ref` = serie histórica de comparación del pluviómetro
--                                 ('h0'… fija del tablero, o 'pv:<id>' otro pluviómetro).
--   lluvia_registros            — dato diario por pluviómetro (mm, napa, obs, adversidades).
--   pluviometros_fuera_servicio — períodos en que el pluviómetro no midió.
-- Alta de la herramienta 'lluvias_napa' y contratación para todos los clientes
-- existentes (mismo criterio que la 025: producción no pierde acceso).
-- Se puede volver a correr.

BEGIN;

CREATE TABLE IF NOT EXISTS pluviometros (
    id          TEXT PRIMARY KEY,
    empresa_id  TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    campo_id    TEXT REFERENCES campos(id) ON DELETE SET NULL,  -- NULL = de la empresa
    nombre      TEXT NOT NULL,
    localidad   TEXT NOT NULL DEFAULT '',
    ref         TEXT NOT NULL DEFAULT '',
    napa        BOOLEAN NOT NULL DEFAULT false,
    lat         DOUBLE PRECISION,
    lng         DOUBLE PRECISION,
    desde       DATE,
    umbral      NUMERIC CHECK (umbral IS NULL OR umbral BETWEEN 0 AND 4),
    obs         TEXT NOT NULL DEFAULT '',
    activo      BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS idx_pluviometros_empresa ON pluviometros(empresa_id);

CREATE TABLE IF NOT EXISTS lluvia_registros (
    pluviometro_id TEXT NOT NULL REFERENCES pluviometros(id) ON DELETE CASCADE,
    fecha          DATE NOT NULL,
    mm             NUMERIC CHECK (mm IS NULL OR mm BETWEEN 0 AND 400),
    napa           NUMERIC CHECK (napa IS NULL OR napa BETWEEN 0 AND 4),
    obs            TEXT NOT NULL DEFAULT '',
    adversidades   TEXT[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (pluviometro_id, fecha)
);

CREATE TABLE IF NOT EXISTS pluviometros_fuera_servicio (
    id             TEXT PRIMARY KEY,
    pluviometro_id TEXT NOT NULL REFERENCES pluviometros(id) ON DELETE CASCADE,
    desde          DATE NOT NULL,
    hasta          DATE,
    motivo         TEXT NOT NULL DEFAULT '',
    CHECK (hasta IS NULL OR hasta >= desde)
);
CREATE INDEX IF NOT EXISTS idx_pluv_fs_pluviometro ON pluviometros_fuera_servicio(pluviometro_id);

INSERT INTO herramientas (id, nombre, descripcion, tipo, url, dominio, asignable) VALUES
    ('lluvias_napa', 'Registro de Lluvias y Napa',
     'Registro diario por pluviómetro de lluvia, profundidad de napa freática y adversidades (helada, granizo, viento). Acumulados por ventana y campaña, y comparación con el histórico de la zona.',
     'propia', 'lluvias_napa.html', 'Clima', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO cliente_herramientas (cliente_id, herramienta_id)
SELECT c.id, 'lluvias_napa' FROM clientes c
ON CONFLICT DO NOTHING;

COMMIT;
