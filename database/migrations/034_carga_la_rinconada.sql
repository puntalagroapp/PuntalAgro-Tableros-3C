-- Migración 034: carga única de La Rinconada - Picurú (Registro de Pastoreos)
--
-- Crea el cliente, la empresa, sus tipos de actividad y los 5 ingredientes de
-- suplementación con su % MS. Después, en este orden:
--   1. Carga de datos desde Excel → Plan de Uso con database/carga_la_rinconada/PlanUsoSueloRP-Ene2023.xlsx
--      (crea los campos RIN y PSA, los lotes, las campañas y las actividades).
--   2. Registro de Pastoreos → Alertas e histórico → importar (usuario admin_general)
--      database/carga_la_rinconada/historico_pastoreos_la_rinconada_migracion.json
--      (generado con generar_historico.js: lotes con los nombres del Plan y sin los
--      lotes que no tienen un lote claro en el Plan).
-- Requiere la 033. Se puede volver a correr: no duplica nada.
BEGIN;
INSERT INTO clientes (id, nombre, activo) VALUES ('cli_la_rinconada', 'La Rinconada - Picurú', true) ON CONFLICT (id) DO NOTHING;
INSERT INTO empresas (id, cliente_id, razon_social, activo) VALUES ('e_la_rinconada', 'cli_la_rinconada', 'María Isabel Racedo y Florencia María Racedo S.H.', true) ON CONFLICT (id) DO NOTHING;
-- tipos de actividad de la empresa (mismo formato que el alta de empresa)
INSERT INTO tipos_actividad (id, empresa_id, datos)
SELECT 'ta_' || 'e_la_rinconada' || '_' || c.id, 'e_la_rinconada',
       jsonb_build_object('id', 'ta_' || 'e_la_rinconada' || '_' || c.id, 'empresaId', 'e_la_rinconada', 'nombre', c.nombre, 'sigla', c.sigla,
                          'esCultivo', c.es_cultivo, 'actividad', c.actividad, 'especieId', c.especie_id,
                          'graminea', c.graminea, 'default2da', c.default2da, 'activo', true)
  FROM cultivos_default c WHERE c.activo = true
ON CONFLICT (id, empresa_id) DO NOTHING;
-- ingredientes de suplementación (categoría OTRO, en kg) con su % de materia seca
INSERT INTO insumos (id, empresa_id, datos, pct_ms) VALUES
    ('ins_rinc_avena', 'e_la_rinconada', '{"id":"ins_rinc_avena","empresaId":"e_la_rinconada","nombre":"Avena","tipo":"OTRO","unidadId":"u_2","activo":true,"moneda":"ARS","stockMin":0}'::jsonb, 86),
    ('ins_rinc_maiz', 'e_la_rinconada', '{"id":"ins_rinc_maiz","empresaId":"e_la_rinconada","nombre":"Maíz","tipo":"OTRO","unidadId":"u_2","activo":true,"moneda":"ARS","stockMin":0}'::jsonb, 85.5),
    ('ins_rinc_limitador', 'e_la_rinconada', '{"id":"ins_rinc_limitador","empresaId":"e_la_rinconada","nombre":"Limitador","tipo":"OTRO","unidadId":"u_2","activo":true,"moneda":"ARS","stockMin":0}'::jsonb, 85),
    ('ins_rinc_sal_proteica', 'e_la_rinconada', '{"id":"ins_rinc_sal_proteica","empresaId":"e_la_rinconada","nombre":"Sal Proteica","tipo":"OTRO","unidadId":"u_2","activo":true,"moneda":"ARS","stockMin":0}'::jsonb, 90),
    ('ins_rinc_controlmix', 'e_la_rinconada', '{"id":"ins_rinc_controlmix","empresaId":"e_la_rinconada","nombre":"Controlmix","tipo":"OTRO","unidadId":"u_2","activo":true,"moneda":"ARS","stockMin":0}'::jsonb, 70)
ON CONFLICT (id, empresa_id) DO NOTHING;
-- herramientas contratadas (como cualquier cliente nuevo: todas las propias asignables)
INSERT INTO cliente_herramientas (cliente_id, herramienta_id)
SELECT 'cli_la_rinconada', h.id FROM herramientas h WHERE h.tipo = 'propia' AND h.asignable = true
ON CONFLICT DO NOTHING;
INSERT INTO migrations (migration, batch)
SELECT '034_carga_la_rinconada', COALESCE(MAX(batch),0)+1 FROM migrations
ON CONFLICT (migration) DO NOTHING;
COMMIT;
