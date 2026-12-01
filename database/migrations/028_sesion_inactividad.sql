-- Migración 028: vencimiento de la sesión por inactividad y tope de 8 h
--
-- El tope desde el ingreso (expira_en) baja de 24 h a 8 h (lo fija el login en
-- server.js; las sesiones ya abiertas se recortan acá). Además, la sesión vence si pasan
-- 2 horas sin ninguna llamada a la API. ultima_actividad se actualiza en cada
-- llamada autenticada (como mucho una vez por minuto). Las sesiones abiertas al
-- aplicar la migración arrancan con actividad = ahora. Se puede volver a correr.

ALTER TABLE sesiones ADD COLUMN IF NOT EXISTS ultima_actividad TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Sesiones abiertas antes del cambio: tope de 8 h desde su ingreso.
UPDATE sesiones SET expira_en = creada_en + INTERVAL '8 hours'
 WHERE expira_en IS NULL OR expira_en > creada_en + INTERVAL '8 hours';
