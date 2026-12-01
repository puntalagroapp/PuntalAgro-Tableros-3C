-- Migración 028: vencimiento de la sesión por inactividad
--
-- Además del tope de 24 h desde el ingreso (expira_en), la sesión vence si pasan
-- 2 horas sin ninguna llamada a la API. ultima_actividad se actualiza en cada
-- llamada autenticada (como mucho una vez por minuto). Las sesiones abiertas al
-- aplicar la migración arrancan con actividad = ahora. Se puede volver a correr.

ALTER TABLE sesiones ADD COLUMN IF NOT EXISTS ultima_actividad TIMESTAMPTZ NOT NULL DEFAULT NOW();
