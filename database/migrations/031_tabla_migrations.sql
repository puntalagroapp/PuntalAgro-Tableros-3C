-- Migración 031: tabla migrations (como la de Laravel)
--
-- Registra qué migraciones se corrieron en esta base. Desde la 031, cada
-- migración termina con su propio INSERT INTO migrations, dentro del mismo
-- BEGIN/COMMIT: si algo falla, no queda anotada.
--
-- Esta migración además anota las anteriores (001 a 030), pero solo las que
-- están aplicadas de verdad: para cada una mira si existe lo que crea (tabla,
-- columna o fila). Las que falten no se anotan y quedan a la vista como
-- pendientes. La 002 y la 016 no dejan rastro propio: se dan por hechas si
-- están la 003 y la 017. batch = 0 marca las anotadas así.
--
-- Para ver qué falta en una base: database/tools/migraciones_pendientes.sh
-- Se puede volver a correr. Sin líneas en blanco: DBeaver las toma como fin de sentencia.
BEGIN;
CREATE TABLE IF NOT EXISTS migrations (
    id          SERIAL PRIMARY KEY,
    migration   TEXT NOT NULL UNIQUE,                -- nombre del archivo, sin .sql
    batch       INTEGER NOT NULL,                    -- tanda en que se corrió (0 = anotada por la 031)
    aplicada_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Migraciones anteriores que están aplicadas en esta base.
INSERT INTO migrations (migration, batch) SELECT '001_tc_mensual_y_facturacion_ot', 0 WHERE to_regclass('public.tipo_cambio_mensual') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '002_quita_lotes_desperdicios', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='usuarios' AND column_name='herramientas_internas') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '003_herramientas_internas', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='usuarios' AND column_name='herramientas_internas') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '004_usuario_interno', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='usuarios' AND column_name='usuario_interno') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '005_grupos_herramientas', 0 WHERE to_regclass('public.grupos_herramientas') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '006_descripcion_grupos_herramientas', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='grupos_herramientas' AND column_name='descripcion') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '007_tablero_financiero', 0 WHERE EXISTS (SELECT 1 FROM herramientas WHERE id='tablero_financiero') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '008_calendario_actividades', 0 WHERE to_regclass('public.calendario_actividades_config') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '009_cargas_excel', 0 WHERE to_regclass('public.cargas_excel') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '010_maestros_como_permiso', 0 WHERE EXISTS (SELECT 1 FROM herramientas WHERE id='maestros') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '011_ot_trabajos', 0 WHERE to_regclass('public.ot_trabajos') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '012_tarifas_referencia_labor', 0 WHERE to_regclass('public.tarifas_referencia_labor') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '013_ot_ultimo_registro', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ordenes_trabajo' AND column_name='ultimo_registro') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '014_tanda_e_impresa', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='comprobantes' AND column_name='ref_tanda') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '015_ot_rapida', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ordenes_trabajo' AND column_name='rapida') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '016_unificar_campanias_duplicadas', 0 WHERE to_regclass('public.cierres_stock') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '017_stock_precios_y_cierres', 0 WHERE to_regclass('public.cierres_stock') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '018_ot_num_decimal', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ordenes_trabajo' AND column_name='num' AND data_type='numeric') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '019_lotes_geo', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='lotes' AND column_name='geo') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '022_normalizar_ot_destinos_depositos', 0 WHERE to_regclass('public.ot_destinos') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='depositos' AND column_name='campo_id') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '023_categorias_insumo_por_codigo', 0 WHERE EXISTS (SELECT 1 FROM categorias_insumo WHERE codigo='OTRO') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '024_usuarios_multicliente', 0 WHERE to_regclass('public.usuario_clientes') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '025_cliente_herramientas', 0 WHERE to_regclass('public.cliente_herramientas') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '026_lluvias_napa', 0 WHERE to_regclass('public.pluviometros') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '027_precios_costo_y_facturacion', 0 WHERE to_regclass('public.precios_costo') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '028_sesion_inactividad', 0 WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='sesiones' AND column_name='ultima_actividad') ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '029_padron_fitosanitarios', 0 WHERE to_regclass('public.padron_fitosanitarios') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
INSERT INTO migrations (migration, batch) SELECT '030_mantenimiento', 0 WHERE to_regclass('public.mantenimiento') IS NOT NULL ON CONFLICT (migration) DO NOTHING;
-- Esta misma migración.
INSERT INTO migrations (migration, batch)
SELECT '031_tabla_migrations', COALESCE(MAX(batch), 0) + 1 FROM migrations
ON CONFLICT (migration) DO NOTHING;
COMMIT;
