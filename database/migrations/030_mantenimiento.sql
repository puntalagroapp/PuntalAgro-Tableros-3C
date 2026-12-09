-- Migración 030: mantenimiento programado
--
-- Una sola fila (id = 1). Con "desde" y "hasta" cargados:
--   * hasta (desde - aviso_minutos): banner informativo en todas las páginas.
--   * en los aviso_minutos previos: aviso en rojo con cuenta regresiva.
--   * entre desde y hasta: la aplicación queda en mantenimiento. Se cierran las
--     sesiones de todos los usuarios salvo admin_general y nadie más puede entrar.
--   * pasado "hasta" vuelve a la normalidad sola.
-- Se administra desde Administración → Mantenimiento programado. Desde SQL:
--   UPDATE mantenimiento SET desde = '2026-12-05 13:00-03', hasta = '2026-12-05 13:30-03',
--          mensaje = 'Actualización de versión', aviso_minutos = 10 WHERE id = 1;
--   UPDATE mantenimiento SET desde = NULL, hasta = NULL, mensaje = NULL WHERE id = 1;  -- cancelar
-- (la API lo toma en hasta 15 segundos). Se puede volver a correr.
-- Sin líneas en blanco: DBeaver las toma como fin de sentencia.
CREATE TABLE IF NOT EXISTS mantenimiento (
    id               INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    desde            TIMESTAMPTZ,
    hasta            TIMESTAMPTZ,
    mensaje          TEXT,
    aviso_minutos    INTEGER NOT NULL DEFAULT 10 CHECK (aviso_minutos BETWEEN 0 AND 240),
    actualizado_por  TEXT,
    actualizado_en   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (desde IS NULL OR (hasta IS NOT NULL AND hasta > desde))
);
INSERT INTO mantenimiento (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
