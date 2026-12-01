-- Migración 027: Registro de Labores e Insumos, BUILD 41 del cliente
--
-- 1. precios_costo (BUILD 32): precios SOLO para calcular costos en la solapa
--    Costos, por empresa y campaña. No tocan stock, cierre de stock, tarifas de
--    las OT ni lo que se factura o paga. tipo='ins' → clave = id del insumo;
--    tipo='lab' → clave = 'LP|<laborId>' o 'LC|<laborId>'.
-- 2. Facturación sin "Parcial" (BUILD 32): una labor contratada queda Facturado o
--    Sin facturar. Las que hoy figuran "Parcial" pasan a "Sin facturar" con monto
--    facturado en 0, que es lo que hace la regla nueva del cliente.
-- Se puede volver a correr.

BEGIN;

CREATE TABLE IF NOT EXISTS precios_costo (
    empresa_id   TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
    campania_id  TEXT NOT NULL REFERENCES campanias(id) ON DELETE CASCADE,
    tipo         TEXT NOT NULL CHECK (tipo IN ('ins','lab')),
    clave        TEXT NOT NULL,
    precio       NUMERIC(14,4) NOT NULL CHECK (precio > 0),
    moneda       TEXT NOT NULL DEFAULT 'ARS' CHECK (moneda IN ('ARS','USD')),
    PRIMARY KEY (empresa_id, campania_id, tipo, clave)
);

UPDATE ot_trabajos SET estado_fact = 'Sin facturar', monto_facturado = 0
 WHERE estado_fact = 'Parcial';

COMMIT;
