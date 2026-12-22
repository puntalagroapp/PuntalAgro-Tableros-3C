/* =============================================================================
   server.js — API backend Puntal Agro (Node.js + Express + PostgreSQL)
   =============================================================================
   Endpoints:
     GET  /api/init                         Todos los datos del usuario actual
     GET  /api/context?empresaId=           Contexto y permisos para una empresa
     POST /api/auth/login                   Iniciar sesión (email)
     POST /api/auth/logout                  Cerrar sesión

     POST   /api/maestros/:coleccion        Crear registro
     PUT    /api/maestros/:coleccion/:id    Actualizar registro
     DELETE /api/maestros/:coleccion/:id    Eliminar registro
   ============================================================================= */

const express = require('express');
const path    = require('path');
const fs      = require('fs');
const cors    = require('cors');
const crypto  = require('crypto');
const multer  = require('multer');
const { Pool } = require('pg');

function hashearPassword(password) {
  return new Promise(function(resolve, reject) {
    var salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, function(err, key) {
      if (err) return reject(err);
      resolve(salt + ':' + key.toString('hex'));
    });
  });
}

function verificarPassword(password, hash) {
  return new Promise(function(resolve, reject) {
    var parts = hash.split(':');
    crypto.scrypt(password, parts[0], 64, function(err, key) {
      if (err) return reject(err);
      resolve(key.toString('hex') === parts[1]);
    });
  });
}

// ── CORS ────────────────────────────────────────────────────────────────────
// Orígenes permitidos vienen de la variable de entorno ALLOWED_ORIGINS
// (lista separada por comas). Si no está definida se permite todo (dev fallback).
const _allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

const app = express();
app.use(cors({
  origin: function (origin, callback) {
    if (!origin) return callback(null, true); // same-origin / curl / Postman
    if (!_allowedOrigins.length) return callback(null, true); // sin restricción si no está configurado
    if (_allowedOrigins.indexOf(origin) !== -1) return callback(null, true);
    callback(null, false); // rechazar silenciosamente
  }
}));
// La carga desde Excel manda la campaña entera de una vez (OT, movimientos) y el
// mapa de un campo (KML) trae miles de vértices, y la importación de lluvias trae años
// de registros diarios: esas rutas aceptan más que el resto.
const jsonChico = express.json({ limit: '2mb' });
const jsonGrande = express.json({ limit: '40mb' });
app.use((req, res, next) => ((req.path.indexOf('/api/carga-excel/') === 0 || req.path === '/api/lotes-geo' || req.path === '/api/lluvias/registros' || req.path === '/api/psf/guardar') ? jsonGrande : jsonChico)(req, res, next));

// ── RATE LIMITING (en memoria, login) ───────────────────────────────────────
const _loginRateMap = new Map();
const RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutos
const RATE_MAX = 10;                    // intentos por ventana por IP

function loginRateLimitExcedido(ip) {
  const ahora = Date.now();
  let e = _loginRateMap.get(ip);
  if (!e || ahora > e.resetAt) {
    e = { count: 0, resetAt: ahora + RATE_WINDOW_MS };
    _loginRateMap.set(ip, e);
  }
  e.count++;
  return e.count > RATE_MAX;
}

// Sirve el frontend de forma estática
app.use(express.static(path.join(__dirname, '../frontend')));

// ── Tableros de decisión propios: fallback si todavía no se publicó ────────
// El cliente publica cada tablero (Comercial Agrícola, Evolución de
// Variables, etc.) subiendo su index.html por SFTP a una carpeta fija
// (frontend/tableros-decision/<carpeta>/). Si esa carpeta no tiene
// index.html todavía (recién creada, o una transferencia que quedó a medias)
// express.static no encuentra nada y, sin esto, Express devolvería un 404
// crudo sin estilo. Solo se llega hasta acá cuando el archivo NO existe: si
// existe, express.static ya lo sirvió arriba y esta ruta nunca corre.
app.get(/^\/tableros-decision\/([a-z0-9-]+)\/?$/, (req, res) => {
  res.status(404).send(
    '<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">' +
    '<title>Tablero no disponible · Puntal Agro</title>' +
    '<style>' +
    'body{margin:0;font-family:"DM Sans",sans-serif;background:#F0F2F5;color:#0F1923;' +
    'min-height:100vh;display:flex;align-items:center;justify-content:center}' +
    '.card{background:#fff;border:1px solid #E4E8EE;border-radius:12px;padding:32px 36px;' +
    'max-width:420px;text-align:center;box-shadow:0 1px 3px rgba(15,25,35,.04)}' +
    'h1{font-size:17px;margin:0 0 8px}' +
    'p{font-size:13px;color:#7A8899;line-height:1.5;margin:0 0 20px}' +
    'a{font-size:12px;font-weight:600;color:#4A6533;text-decoration:none}' +
    'a:hover{color:#C8642D}' +
    '</style></head><body>' +
    '<div class="card">' +
    '<h1>Este tablero todavía no fue publicado</h1>' +
    '<p>El contenido de este tablero de decisión está pendiente de carga. Volvé a intentarlo más tarde.</p>' +
    '<a href="/index.html#dec">← Volver a Tableros de Decisión</a>' +
    '</div></body></html>'
  );
});

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// ── PDFs de herramientas externas (subidos por admin_general) ──────────────
const HERRAMIENTAS_UPLOADS_DIR = path.join(__dirname, '../frontend/uploads/herramientas');
fs.mkdirSync(HERRAMIENTAS_UPLOADS_DIR, { recursive: true });

const uploadPdfHerramienta = multer({
  storage: multer.diskStorage({
    destination: function (req, file, cb) { cb(null, HERRAMIENTAS_UPLOADS_DIR); },
    filename: function (req, file, cb) { cb(null, req.params.id + '_' + Date.now() + '.pdf'); }
  }),
  fileFilter: function (req, file, cb) {
    if (file.mimetype !== 'application/pdf') return cb(new Error('Solo se aceptan archivos PDF'));
    cb(null, true);
  },
  limits: { fileSize: 15 * 1024 * 1024 } // 15MB
}).single('pdf');

// Borra un archivo previamente subido a HERRAMIENTAS_UPLOADS_DIR a partir de la
// url guardada en la fila (nunca fuera de esa carpeta: path.basename() descarta
// cualquier intento de traversal en el valor guardado).
function borrarPdfHerramientaSiPropio(urlAnterior) {
  if (!urlAnterior || urlAnterior.indexOf('uploads/herramientas/') !== 0) return;
  const archivo = path.basename(urlAnterior);
  fs.unlink(path.join(HERRAMIENTAS_UPLOADS_DIR, archivo), function () {});
}

// ── Archivos de herramientas internas (tipo='interna', "Herramientas Puntal") ──
// A diferencia de HERRAMIENTAS_UPLOADS_DIR (externas: públicas, serán servidas
// tal cual por express.static), esta carpeta vive FUERA de frontend/ a
// propósito: nadie puede descargarla pisando la URL a mano. Solo se llega al
// archivo real vía /api/herramientas/:id/archivo-url + /archivo, que chequean
// sesión y el permiso herramientas_internas antes de entregar nada.
const HERRAMIENTAS_INTERNAS_DIR = path.join(__dirname, '../uploads-internos/herramientas');
fs.mkdirSync(HERRAMIENTAS_INTERNAS_DIR, { recursive: true });

const EXT_INTERNA_POR_MIME = {
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
};

const uploadArchivoInterno = multer({
  storage: multer.diskStorage({
    // mkdirSync de nuevo acá (no solo al arrancar el server): esta carpeta vive
    // en un volumen Docker aparte (uploads-internos/) que puede llegar vacío
    // en un deploy nuevo, así que se re-crea sola si hace falta en vez de
    // fallar con ENOENT en el primer archivo que alguien suba.
    destination: function (req, file, cb) {
      fs.mkdirSync(HERRAMIENTAS_INTERNAS_DIR, { recursive: true });
      cb(null, HERRAMIENTAS_INTERNAS_DIR);
    },
    filename: function (req, file, cb) {
      const ext = EXT_INTERNA_POR_MIME[file.mimetype] || path.extname(file.originalname || '').slice(0, 10);
      cb(null, req.params.id + '_' + Date.now() + ext);
    }
  }),
  fileFilter: function (req, file, cb) {
    if (!EXT_INTERNA_POR_MIME[file.mimetype]) return cb(new Error('Formato no admitido (PDF, Word o Excel)'));
    cb(null, true);
  },
  limits: { fileSize: 15 * 1024 * 1024 } // 15MB
}).single('archivo');

function borrarArchivoInternoSiPropio(urlAnterior) {
  if (!urlAnterior || urlAnterior.indexOf('interno:') !== 0) return;
  const archivo = path.basename(urlAnterior.slice('interno:'.length));
  fs.unlink(path.join(HERRAMIENTAS_INTERNAS_DIR, archivo), function () {});
}

// Tokens de un solo uso para abrir un archivo interno desde un <a>/window.open
// (no puede llevar el header Authorization). Vida corta y de un solo uso: se
// piden recién al hacer clic, ya habiendo pasado el chequeo de permiso.
const _tokensArchivoInterno = new Map(); // token -> { herramientaId, expira }
function mintTokenArchivoInterno(herramientaId) {
  const token = crypto.randomBytes(24).toString('hex');
  _tokensArchivoInterno.set(token, { herramientaId: herramientaId, expira: Date.now() + 30000 });
  return token;
}
function consumirTokenArchivoInterno(token, herramientaId) {
  const entry = _tokensArchivoInterno.get(token);
  _tokensArchivoInterno.delete(token);
  return !!entry && entry.herramientaId === herramientaId && entry.expira > Date.now();
}

const UNIQUE_ERROR_MESSAGES = {
  'uq_clientes_nombre':                'Ya existe un cliente con ese nombre',
  'uq_clientes_cuit':                  'Ya existe un cliente con ese CUIT',
  'uq_empresas_rs_cliente':            'Ya existe una empresa con esa razón social para este cliente',
  'uq_empresas_cuit':                  'Ya existe una empresa con ese CUIT',
  'uq_campos_nombre_empresa':          'Ya existe un campo con ese nombre en esta empresa',
  'uq_labores_nombre':                 'Ya existe una labor con ese nombre',
  'uq_especies_nombre':                'Ya existe una especie con ese nombre',
  'uq_modos_accion_sistema_codigo':    'Ya existe un modo de acción con ese código en este sistema',
  'uq_terceros_nombre_empresa':        'Ya existe un proveedor/cliente con ese nombre en esta empresa',
  'uq_choferes_nombre_empresa':        'Ya existe un chofer con ese nombre en esta empresa',
  'uq_depositos_nombre_empresa':       'Ya existe un depósito con ese nombre en esta empresa',
  'uq_tipos_actividad_nombre_empresa': 'Ya existe un cultivo/uso con ese nombre en esta empresa',
  'ux_insumos_empresa_nombre_tipo':    'Ya existe un insumo con ese nombre y tipo para esta empresa',
  'uq_usuarios_email':                 'El email ya está registrado por otro usuario',
  'uq_unidades_sigla':                 'Ya existe una unidad de medida con esa sigla',
  'uq_tipos_proveedor_nombre':         'Ya existe un tipo de proveedor con ese nombre',
  'uq_lotes_nombre_empresa':           'Ya existe un lote con ese nombre en esta empresa',
  'uq_campanias_nombre':               'Ya existe una campaña con ese nombre',
  'uq_categorias_insumo_codigo':       'Ya existe una categoría de insumo con ese código',
  'uq_usos_actividad_codigo':          'Ya existe un uso con ese código',
  'uq_tenencias_nombre':               'Ya existe una tenencia con ese nombre',
  'uq_formulaciones_descripcion':      'Ya existe una formulación con esa descripción',
  'uq_principios_activos_nombre':      'Ya existe un principio activo con ese nombre',
  'uq_socios_nombre_empresa':          'Ya existe un socio con ese nombre en esta empresa',
  'uq_categorias_hacienda_nombre':     'Ya existe una categoría de hacienda con ese nombre',
  'uq_negocios_ganaderos_nombre':     'Ya existe una unidad de negocio con ese nombre',
  'uq_rodeos_nombre':                 'Ya existe un rodeo con ese nombre',
  'uq_raciones_nombre':               'Ya existe una ración con ese nombre',
};
// datos del insumo + % de materia seca (columna propia, la carga Registro de Pastoreos)
const SQL_INSUMO_DATOS = `CASE WHEN pct_ms IS NULL THEN datos ELSE datos || jsonb_build_object('pctMS', pct_ms) END AS datos`;
function uniqueViolation(err) {
  if (err.code !== '23505') return null;
  return UNIQUE_ERROR_MESSAGES[err.constraint] || 'Ya existe un registro con esos datos';
}

const FK_ERROR_MESSAGES = {
  'empresas_cliente_id_fkey': 'No se puede borrar: el cliente tiene empresas asociadas',
  'usuarios_cliente_id_fkey': 'No se puede borrar: el cliente tiene usuarios asociados',
  'comprobantes_ref_ot_trabajo_empresa_id_fkey': 'No se puede borrar: ya generó movimientos de stock (comprobantes)',
  'ot_destino_lineas_insumo_fk':    'No se puede borrar: el insumo está usado en órdenes de trabajo',
  'ot_plantilla_insumo_fk':         'No se puede borrar: el insumo está usado en órdenes de trabajo',
  'ot_destino_lineas_deposito_fk':  'No se puede borrar: el depósito está usado en órdenes de trabajo',
  'ot_plantilla_deposito_fk':       'No se puede borrar: el depósito está usado en órdenes de trabajo',
  'movimientos_insumo_id_empresa_id_fkey':           'No se puede borrar: el insumo tiene movimientos de stock',
  'movimientos_origen_deposito_id_empresa_id_fkey':  'No se puede borrar: el depósito tiene movimientos de stock',
  'movimientos_destino_deposito_id_empresa_id_fkey': 'No se puede borrar: el depósito tiene movimientos de stock',
  'ot_destinos_campo_fk':           'No se puede borrar: el campo tiene órdenes de trabajo',
  'depositos_campo_fk':             'No se puede borrar: el campo tiene depósitos',
  'depositos_especie_fk':           'No se puede borrar: hay depósitos de granos de esa especie',
  'fito_receta_lineas_insumo_id_empresa_id_fkey':          'No se puede borrar: el insumo está usado en recetas de Fitosanitarios',
  'fito_receta_cultivos_tipo_actividad_id_empresa_id_fkey': 'No se puede borrar: el cultivo está usado en recetas de Fitosanitarios',
  'fito_programaciones_tipo_actividad_id_empresa_id_fkey':  'No se puede borrar: el cultivo está usado en programaciones de Fitosanitarios',
  'fito_recetas_etapa_id_fkey':            'No se puede borrar: hay recetas de Fitosanitarios en esa etapa',
  'fito_recetas_genericas_etapa_id_fkey':  'No se puede borrar: hay recetas genéricas en esa etapa',
  'fito_recetas_campania_id_fkey':         'No se puede borrar: la campaña tiene recetas de Fitosanitarios',
  'fito_programaciones_campania_id_fkey':  'No se puede borrar: la campaña tiene programaciones de Fitosanitarios',
};
// Mismo código de error (23503) cuando lo que se guarda apunta a algo que no existe.
const FK_FALTANTE_MESSAGES = {
  'ot_destino_lineas_insumo_fk':   'La OT usa un insumo que ya no existe',
  'ot_plantilla_insumo_fk':        'La OT usa un insumo que ya no existe',
  'ot_destino_lineas_deposito_fk': 'La OT usa un depósito que ya no existe',
  'ot_plantilla_deposito_fk':      'La OT usa un depósito que ya no existe',
  'ot_destinos_campo_fk':          'La OT tiene un lote de un campo que ya no existe',
  'depositos_campo_fk':            'El campo elegido para el depósito ya no existe',
  'depositos_especie_fk':          'La especie elegida para el depósito ya no existe',
  'fito_receta_lineas_insumo_id_empresa_id_fkey':          'La receta usa un insumo que ya no existe',
  'fito_receta_cultivos_tipo_actividad_id_empresa_id_fkey': 'La receta usa un cultivo que ya no existe',
  'fito_programaciones_tipo_actividad_id_empresa_id_fkey':  'La programación usa un cultivo que ya no existe',
  'fito_prog_etapas_receta_id_empresa_id_fkey':            'La programación usa una receta que ya no existe (la borró otro usuario: recargá)',
  'fito_recetas_etapa_id_fkey':            'La receta usa una etapa que ya no existe',
  'fito_recetas_genericas_etapa_id_fkey':  'La receta genérica usa una etapa que ya no existe',
  'fito_prog_etapas_etapa_id_fkey':        'La programación usa una etapa que ya no existe',
  'fito_recetas_campania_id_fkey':         'La campaña elegida ya no existe',
  'fito_programaciones_campania_id_fkey':  'La campaña elegida ya no existe',
};
function fkViolation(err) {
  if (err.code !== '23503') return null;
  if (/is not present in table/.test(err.detail || '')) {
    return FK_FALTANTE_MESSAGES[err.constraint] || 'Hace referencia a un registro que ya no existe';
  }
  return FK_ERROR_MESSAGES[err.constraint] || 'No se puede borrar: tiene registros asociados';
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPER: recupera la sesión del usuario a partir del header Authorization.
// Devuelve null si no hay token válido (el endpoint decide si bloquear o no).
// ─────────────────────────────────────────────────────────────────────────────
// La sesión vence a las 8 h del ingreso (expira_en) o tras este tiempo sin
// ninguna llamada a la API, lo que pase primero (migración 028).
const SESION_INACTIVIDAD = '2 hours';
// ---------------------------------------------------------------------------
// Mantenimiento programado (migración 030). Una fila: desde/hasta/mensaje.
// Estados: null (nada), 'programado' (banner), 'aviso' (últimos aviso_minutos,
// cuenta regresiva), 'activo' (entre desde y hasta: solo admin_general).
// Se lee como mucho cada 15 s (obtenerSesion lo consulta en cada llamada).
// ---------------------------------------------------------------------------
let _mantCache = null, _mantLeido = 0;
async function leerMantenimiento(forzar) {
  if (!forzar && _mantCache && Date.now() - _mantLeido < 15000) return _mantCache;
  try {
    const r = await pool.query('SELECT desde, hasta, mensaje, aviso_minutos FROM mantenimiento WHERE id = 1');
    _mantCache = r.rows[0] || null;
  } catch (e) {
    _mantCache = null; // sin la tabla (migración 030 sin correr) la aplicación sigue normal
  }
  _mantLeido = Date.now();
  return _mantCache;
}
async function estadoMantenimiento(forzar) {
  const m = await leerMantenimiento(forzar);
  const ahora = Date.now();
  const base = { estado: null, ahora: new Date(ahora).toISOString() };
  if (!m || !m.desde || !m.hasta) return base;
  const desde = new Date(m.desde).getTime(), hasta = new Date(m.hasta).getTime();
  if (ahora >= hasta) return base;
  const aviso = (Number(m.aviso_minutos) || 0) * 60000;
  return {
    estado: ahora >= desde ? 'activo' : (ahora >= desde - aviso ? 'aviso' : 'programado'),
    desde: new Date(desde).toISOString(), hasta: new Date(hasta).toISOString(),
    mensaje: m.mensaje || '', avisoMinutos: Number(m.aviso_minutos) || 0, ahora: base.ahora
  };
}

async function obtenerSesion(req) {
  const auth = req.headers['authorization'] || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  try {
    const r = await pool.query(
      `SELECT u.id, u.nombre, u.email, u.rol, u.cliente_id, u.herramientas_internas, u.usuario_interno, s.empresa_id_activa,
              ARRAY(SELECT uc.cliente_id FROM usuario_clientes uc WHERE uc.usuario_id = u.id ORDER BY 1) AS clientes_admin
         FROM sesiones s
         JOIN usuarios u ON u.id = s.usuario_id
        WHERE s.token = $1
          AND (s.expira_en IS NULL OR s.expira_en > NOW())
          AND s.ultima_actividad > NOW() - $2::interval`,
      [token, SESION_INACTIVIDAD]
    );
    if (!r.rows[0]) return null;
    // Mantenimiento en curso: solo admin_general sigue. A los demás se les cierra
    // la sesión (el 401 los lleva al login, que muestra el aviso de mantenimiento).
    if (r.rows[0].rol !== 'admin_general' && (await estadoMantenimiento()).estado === 'activo') {
      pool.query('DELETE FROM sesiones WHERE token = $1', [token]).catch(function () {});
      return null;
    }
    // Actividad: se registra como mucho una vez por minuto (no hace falta esperar la escritura).
    pool.query(
      `UPDATE sesiones SET ultima_actividad = NOW()
        WHERE token = $1 AND ultima_actividad < NOW() - INTERVAL '1 minute'`, [token]
    ).catch(function (e) { console.error('ultima_actividad:', e.message); });
    return r.rows[0];
  } catch { return null; }
}

// Devuelve { campoIds, herramientas, nivel } si el usuario tiene acceso a la
// empresa indicada, o null si no tiene acceso o no está autenticado.
// campoIds = [] significa acceso a todos los campos de la empresa.
async function obtenerPermiso(req, empresaId) {
  const sesion = await obtenerSesion(req);
  if (!sesion) return null;
  return permisoDeSesion(sesion, empresaId);
}

// Usuarios multicliente (migración 024): un admin_cliente administra la LISTA de
// clientes de usuario_clientes (acceso pleno a todas sus empresas) y, como
// cualquier usuario, puede tener además permisos por empresa en otros clientes.
// Toda decisión de "¿administra esta empresa?" pasa por el cliente de ESA
// empresa — nunca por el rol solo.
function clientesAdmin(sesion) {
  return sesion && sesion.rol === 'admin_cliente' ? (sesion.clientes_admin || []) : [];
}
function administraCliente(sesion, clienteId) {
  if (!sesion) return false;
  if (sesion.rol === 'admin_general') return true;
  return !!clienteId && clientesAdmin(sesion).indexOf(clienteId) >= 0;
}
// herramientasCliente (migración 025): las herramientas que el cliente de la
// empresa tiene contratadas. Es un techo para todos menos admin_general (que
// recibe null = sin techo): ni nivel 'administrar' ni un permiso viejo con una
// herramienta tildada habilitan una herramienta que el cliente no contrató.
async function herramientasDeCliente(clienteId) {
  if (!clienteId) return [];
  const r = await pool.query(
    'SELECT herramienta_id FROM cliente_herramientas WHERE cliente_id = $1 ORDER BY 1', [clienteId]
  );
  return r.rows.map(function (x) { return x.herramienta_id; });
}
async function permisoDeSesion(sesion, empresaId) {
  if (sesion.rol === 'admin_general') {
    return { campoIds: [], herramientas: [], nivel: 'administrar', herramientasCliente: null };
  }
  if (!empresaId) return null;
  const emp = await pool.query('SELECT cliente_id, activo FROM empresas WHERE id = $1', [empresaId]);
  const clienteId = emp.rows.length ? emp.rows[0].cliente_id : null;
  if (clienteId && emp.rows[0].activo && clientesAdmin(sesion).indexOf(clienteId) >= 0) {
    return { campoIds: [], herramientas: [], nivel: 'administrar', herramientasCliente: await herramientasDeCliente(clienteId) };
  }
  const r = await pool.query(
    'SELECT campo_ids AS "campoIds", herramientas, nivel FROM permisos WHERE usuario_id = $1 AND empresa_id = $2',
    [sesion.id, empresaId]
  );
  if (!r.rows[0]) return null;
  return Object.assign(r.rows[0], { herramientasCliente: await herramientasDeCliente(clienteId) });
}

// Sólo admin_general puede crear/editar/borrar catálogos globales (colecciones con porEmpresa=false).
function esAdminGeneral(sesion) {
  return sesion.rol === 'admin_general';
}

// admin_general/admin_cliente siempre pueden escribir maestros de empresa; un usuario
// común necesita nivel 'cargar' o 'administrar' (nivel 'ver' sólo lee).
function puedeEscribirMaestroEmpresa(sesion, permiso) {
  return sesion.rol === 'admin_general' || !!(permiso && (permiso.nivel === 'administrar' || permiso.nivel === 'cargar'));
}

// Nivel del usuario sobre una herramienta (ver < cargar < administrar).
// herramientas=[] significa "todas" solo con nivel 'administrar' (admin_general y
// admin_cliente lo tienen siempre vía obtenerPermiso); con 'ver'/'cargar' la
// herramienta tiene que estar tildada en el permiso.
const NIVEL_RANGO = { ver: 1, cargar: 2, administrar: 3 };
function puedeEnHerramienta(permiso, herramienta, nivelRequerido) {
  if (!permiso) return false;
  // Techo del cliente (ver permisoDeSesion): null = sin techo (admin_general).
  if (Array.isArray(permiso.herramientasCliente) && permiso.herramientasCliente.indexOf(herramienta) === -1) return false;
  if ((NIVEL_RANGO[permiso.nivel] || 0) < (NIVEL_RANGO[nivelRequerido] || 1)) return false;
  if (permiso.nivel === 'administrar') return true;
  return (permiso.herramientas || []).indexOf(herramienta) !== -1;
}

// Depósito general (sin campoId): lo ve cualquiera de la empresa, pero solo lo
// crea/edita/borra nivel 'administrar' (admin_general/admin_cliente siempre
// tienen ese nivel vía obtenerPermiso). Depósito de campo: alcanza 'cargar' +
// que el campo esté dentro de los campoIds del usuario (si tiene restricción).
function depositoAccesibleParaEscritura(permiso, campoId) {
  if (!campoId) return permiso.nivel === 'administrar';
  const campoIds = permiso.campoIds || [];
  if (campoIds.length === 0) return true;
  return campoIds.indexOf(campoId) !== -1;
}

// OT y campos habilitados (mismo criterio que destinoVisible() del tablero):
// un lote sin campo cuenta como visible. Una OT se ve si no tiene lotes o si
// al menos uno es de un campo habilitado; las mixtas viajan enteras porque al
// guardarlas el tablero reenvía todos sus lotes (los ajenos quedan de solo lectura).
function campoHabilitado(permiso, campoId) {
  const campoIds = permiso.campoIds || [];
  return !campoId || campoIds.length === 0 || campoIds.indexOf(campoId) !== -1;
}
function destinosDeTrabajos(trabajos) {
  const out = [];
  for (const t of trabajos || []) for (const d of (t && t.destinos) || []) if (d) out.push(d);
  return out;
}
function otVisibleParaPermiso(permiso, trabajos) {
  if (!(permiso.campoIds || []).length) return true;
  const ds = destinosDeTrabajos(trabajos);
  return !ds.length || ds.some(d => campoHabilitado(permiso, d.campoId));
}
// ids de los lotes de la OT que son de campos NO habilitados (para comparar antes/después)
async function trabajosGuardadosDeOt(db, otId, empresaId) {
  // Solo hace falta id y campo de cada lote (ver destinosAjenos/otVisibleParaPermiso).
  const r = await db.query(
    `SELECT d.id, d.campo_id AS "campoId"
       FROM ot_destinos d JOIN ot_trabajos t ON t.id = d.trabajo_id AND t.empresa_id = d.empresa_id
      WHERE t.ot_id = $1 AND t.empresa_id = $2`, [otId, empresaId]);
  return [{ destinos: r.rows }];
}
function destinosAjenos(permiso, trabajos) {
  return destinosDeTrabajos(trabajos).filter(d => !campoHabilitado(permiso, d.campoId))
    .map(d => String(d.id || '') + '|' + d.campoId).sort();
}

// Movimientos y campos habilitados (mismo criterio que renderMovtos() del tablero):
// un movimiento es "ajeno" si toca algún depósito y ninguno de sus depósitos es
// de un campo habilitado. Un depósito sin campo (general) lo ve cualquiera.
// Devuelve null si el usuario no tiene restricción de campos.
async function depositosAjenos(db, permiso, empresaId) {
  const campoIds = permiso.campoIds || [];
  if (!campoIds.length) return null;
  const r = await db.query(
    `SELECT id FROM depositos
      WHERE empresa_id = $1 AND campo_id IS NOT NULL
        AND NOT (campo_id = ANY($2::text[]))`,
    [empresaId, campoIds]);
  return new Set(r.rows.map(x => x.id));
}
function lineaAjena(ajenos, origenId, destinoId) {
  if (!ajenos || (!origenId && !destinoId)) return false;
  const visO = origenId && !ajenos.has(origenId), visD = destinoId && !ajenos.has(destinoId);
  return !visO && !visD;
}
const MSG_COMP_AJENO = 'El comprobante tiene movimientos de depósitos de campos que tu usuario no tiene habilitados';
async function comprobanteTieneAjenos(db, ajenos, compId, empresaId) {
  if (!ajenos) return false;
  const r = await db.query(
    `SELECT origen_deposito_id AS o, destino_deposito_id AS d FROM movimientos WHERE comprobante_id=$1 AND empresa_id=$2`,
    [compId, empresaId]);
  return r.rows.some(x => lineaAjena(ajenos, x.o, x.d));
}

// ─────────────────────────────────────────────────────────────────────────────
// LOCKING PESIMISTA DE REGISTROS
// Evita que dos usuarios de la MISMA empresa pisen el mismo registro editando
// a la vez. 'tabla' es un identificador lógico (nombre de colección, o
// namespace tipo 'plan_uso_suelo:lote' para sub-recursos dentro de un blob).
// Un lock vence solo por timeout (no hay heartbeat); se acepta ese trade-off.
// ─────────────────────────────────────────────────────────────────────────────
const LOCK_TIMEOUT_MINUTES = 10;

// Devuelve { usuarioId, usuarioNombre } si el registro está bloqueado por OTRO
// usuario de forma vigente, o null si está libre / vencido / es el dueño.
async function verificarLockPropio(tabla, id, sesion) {
  const r = await pool.query(
    `SELECT rl.usuario_id AS "usuarioId", u.nombre AS "usuarioNombre"
       FROM registro_locks rl JOIN usuarios u ON u.id = rl.usuario_id
      WHERE rl.tabla = $1 AND rl.registro_id = $2
        AND rl.bloqueado_en > NOW() - ($3 || ' minutes')::interval`,
    [tabla, id, String(LOCK_TIMEOUT_MINUTES)]
  );
  if (!r.rows.length) return null;
  if (r.rows[0].usuarioId === sesion.id) return null;
  return r.rows[0];
}

// ─────────────────────────────────────────────────────────────────────────────
// TABLA: sesiones  (agregamos columna empresa_id_activa si no existe)
// Se ejecuta al arrancar para asegurar la columna de empresa activa.
// ─────────────────────────────────────────────────────────────────────────────
pool.query(`
  ALTER TABLE sesiones
    ADD COLUMN IF NOT EXISTS empresa_id_activa TEXT
`).catch(() => {});

// ─────────────────────────────────────────────────────────────────────────────
// COLECCIONES MAESTRAS
// Define qué tablas acepta el endpoint genérico /api/maestros/:coleccion.
// porEmpresa = true  → los registros llevan empresa_id; se filtra al leer.
// ─────────────────────────────────────────────────────────────────────────────
// Depósitos: columnas propias (migración 022). Se arma el mismo objeto que
// antes guardaba datos JSONB, que es lo que esperan pa-core y los tableros.
const SQL_DEPOSITO_DATOS = `jsonb_build_object('id',id,'empresaId',empresa_id,'campoId',campo_id,'nombre',nombre,
                                               'clase',clase,'especieId',especie_id,'activo',activo)`;
// Clase de depósito: solo 'insumos' o 'granos'. Si no viene (o viene vacía) es
// 'insumos', como hace la pantalla; cualquier otro valor es un error (null).
function claseDeposito(v) {
  if (v === undefined || v === null || v === '') return 'insumos';
  return v === 'insumos' || v === 'granos' ? v : null;
}
const ERR_CLASE_DEPOSITO = 'La clase del depósito tiene que ser "insumos" o "granos"';

// Categoría de un insumo (datos.tipo): tiene que ser un código activo de
// categorias_insumo. En el alta es obligatoria; en la modificación solo se
// valida si viene, porque el PUT hace merge (tablero_insumos_ot manda solo
// los campos operativos, sin tipo). Devuelve el mensaje de error o null.
async function errorTipoInsumo(db, obj, esAlta) {
  if (!esAlta && !Object.prototype.hasOwnProperty.call(obj, 'tipo')) return null;
  if (obj.tipo === undefined || obj.tipo === null || String(obj.tipo).trim() === '') return 'Falta la categoría del insumo';
  const r = await db.query('SELECT 1 FROM categorias_insumo WHERE codigo = $1 AND activo = true', [String(obj.tipo)]);
  return r.rows.length ? null : 'La categoría "' + obj.tipo + '" no existe o no está activa';
}

async function guardarDeposito(db, obj) {
  await db.query(
    `INSERT INTO depositos (id, empresa_id, nombre, clase, campo_id, especie_id, activo)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id, empresa_id) DO UPDATE
       SET nombre=$3, clase=$4, campo_id=$5, especie_id=$6, activo=$7`,
    [obj.id, obj.empresaId, String(obj.nombre || '').trim(), claseDeposito(obj.clase) || 'insumos',
     obj.campoId || null, obj.especieId || null, obj.activo !== false]
  );
}

const COLECCIONES = {
  'terceros':          { tabla: 'terceros',          porEmpresa: true  },
  'choferes':          { tabla: 'choferes',          porEmpresa: true  },
  'depositos':         { tabla: 'depositos',         porEmpresa: true  },
  'insumos':           { tabla: 'insumos',           porEmpresa: true  },
  'tipos-actividad':   { tabla: 'tipos_actividad',   porEmpresa: true  },
  'socios':            { tabla: 'socios',            porEmpresa: true  },
  'labores':           { tabla: 'labores',           porEmpresa: false },
  'especies':          { tabla: 'especies',          porEmpresa: false },
  'unidades':          { tabla: 'unidades',          porEmpresa: false },
  'modos-accion':      { tabla: 'modos_accion',      porEmpresa: false },
  'tipos-proveedor':   { tabla: 'tipos_proveedor',   porEmpresa: false },
  'categorias-insumo': { tabla: 'categorias_insumo', porEmpresa: false },
  'usos':              { tabla: 'usos_actividad',    porEmpresa: false },
  'tenencias':         { tabla: 'tenencias',         porEmpresa: false },
  'formulaciones':     { tabla: 'formulaciones',     porEmpresa: false },
  'principios-activos':{ tabla: 'principios_activos',porEmpresa: false },
  'lotes':             { tabla: 'lotes',             porEmpresa: true  },
  'ambientes':         { tabla: 'ambientes',         porEmpresa: true  },
  'actividades':     { tabla: 'actividades',     porEmpresa: true  },
  'campanias':       { tabla: 'campanias',       porEmpresa: false },
  'cultivos-default':{ tabla: 'cultivos_default', porEmpresa: false },
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/globales
// Solo listas fijas mantenidas por Puntal: labores, especies, unidades,
// modos_accion, tipos_proveedor + empresas disponibles para el usuario.
// Son datos pequeños que no crecen con el volumen de cada cliente.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/globales', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });

    const [labores, especies, unidades, modosAccion, tiposProveedor, campanias,
           categoriasInsumo, usos, formulaciones, principiosActivos, tenencias] = await Promise.all([
      pool.query('SELECT id, nombre, unidad_labor AS "unidadLabor", precio_ref AS "precioRef", activo FROM labores WHERE activo = true ORDER BY nombre'),
      pool.query('SELECT id, nombre, sigla, activo FROM especies WHERE activo = true ORDER BY nombre'),
      pool.query('SELECT id, sigla, nombre, activo FROM unidades WHERE activo = true ORDER BY sigla'),
      pool.query('SELECT id, sistema, codigo, descripcion, activo FROM modos_accion WHERE activo = true ORDER BY sistema, codigo'),
      pool.query('SELECT id, nombre FROM tipos_proveedor ORDER BY nombre'),
      pool.query('SELECT id, nombre, orden, activa FROM campanias ORDER BY orden'),
      pool.query('SELECT id, codigo, label, base, fito, subcat, activo FROM categorias_insumo WHERE activo = true ORDER BY label'),
      pool.query('SELECT id, codigo, label, color, activo FROM usos_actividad WHERE activo = true ORDER BY label'),
      pool.query('SELECT id, codigo, descripcion, orden, activo FROM formulaciones WHERE activo = true ORDER BY orden'),
      pool.query('SELECT id, nombre, eiq, uso, activo FROM principios_activos WHERE activo = true ORDER BY nombre'),
      pool.query('SELECT id, nombre, activo FROM tenencias WHERE activo = true ORDER BY nombre'),
    ]);

    const payload = {
      labores:            labores.rows,
      especies:           especies.rows,
      unidades:           unidades.rows,
      modosAccion:        modosAccion.rows,
      tiposProveedor:     tiposProveedor.rows,
      campanias:          campanias.rows,
      categoriasInsumo:   categoriasInsumo.rows,
      usos:               usos.rows,
      formulaciones:      formulaciones.rows,
      principiosActivos:  principiosActivos.rows,
      tenencias:          tenencias.rows,
      empresas:       [],
      clientes:       [],
      campos:         [],
      sesion:         null,
    };

    if (!sesion) return res.json(payload);

    const token = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
    payload.sesion = { id: sesion.id, nombre: sesion.nombre, email: sesion.email, rol: sesion.rol, clienteId: sesion.cliente_id || null, clientesAdmin: clientesAdmin(sesion), token };

    const empresaQuery = sesion.rol === 'admin_general'
      ? pool.query(`SELECT id, cliente_id AS "clienteId", razon_social AS "razonSocial", cuit,
                           condicion_iva AS "condicionIVA", direccion, activo
                      FROM empresas ORDER BY razon_social`)
      : pool.query(
          // Empresas de los clientes que administra + empresas con permiso propio.
          `SELECT e.id, e.cliente_id AS "clienteId", e.razon_social AS "razonSocial", e.cuit,
                  e.condicion_iva AS "condicionIVA", e.direccion, e.activo
             FROM empresas e
            WHERE e.cliente_id = ANY($2::text[])
               OR EXISTS (SELECT 1 FROM permisos p WHERE p.empresa_id = e.id AND p.usuario_id = $1)
            ORDER BY e.razon_social`,
          [sesion.id, clientesAdmin(sesion)]
        );

    const clienteQuery = sesion.rol === 'admin_general'
      ? pool.query(`SELECT id, nombre, email, telefono, nombre_contacto AS "nombreContacto",
                           razon_social AS "razonSocial", cuit, direccion,
                           factura_centralizada AS "facturaCentralizada",
                           activo, fecha_alta AS "fechaAlta"
                      FROM clientes ORDER BY nombre`)
      : pool.query(
          `SELECT DISTINCT c.id, c.nombre, c.email, c.telefono,
                  c.nombre_contacto AS "nombreContacto", c.razon_social AS "razonSocial",
                  c.cuit, c.direccion, c.factura_centralizada AS "facturaCentralizada",
                  c.activo, c.fecha_alta AS "fechaAlta"
             FROM clientes c
            WHERE c.id = ANY($2::text[])
               OR EXISTS (SELECT 1 FROM empresas e JOIN permisos p ON p.empresa_id = e.id
                           WHERE e.cliente_id = c.id AND p.usuario_id = $1)
            ORDER BY c.nombre`,
          [sesion.id, clientesAdmin(sesion)]
        );

    const camposQuery = sesion.rol === 'admin_general'
      ? pool.query(`SELECT id, empresa_id AS "empresaId", nombre, localidad, partido, provincia,
                           ha_totales AS "haTotales" FROM campos ORDER BY nombre`)
      : pool.query(
          // Para rol 'usuario': filtra por campo_ids del permiso.
          // campo_ids = '{}' (vacío) significa acceso a todos los campos de la empresa.
          // Los de clientes que administra (todos) + los habilitados por permiso.
          `SELECT DISTINCT ca.id, ca.empresa_id AS "empresaId", ca.nombre, ca.localidad,
                  ca.partido, ca.provincia, ca.ha_totales AS "haTotales"
             FROM campos ca
             JOIN empresas e ON e.id = ca.empresa_id
            WHERE e.cliente_id = ANY($2::text[])
               OR EXISTS (SELECT 1 FROM permisos p WHERE p.empresa_id = ca.empresa_id AND p.usuario_id = $1
                            AND (p.campo_ids = '{}' OR ca.id = ANY(p.campo_ids)))
            ORDER BY ca.nombre`,
          [sesion.id, clientesAdmin(sesion)]
        );

    const [empresaRes, clienteRes, camposRes] = await Promise.all([empresaQuery, clienteQuery, camposQuery]);
    payload.empresas = empresaRes.rows;
    payload.clientes = clienteRes.rows;
    payload.campos   = camposRes.rows;
    res.json(payload);
  } catch (err) {
    console.error('/api/globales error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/maestros-empresa/:empresaId
// Maestros propios de una empresa: campos, terceros, choferes, depósitos,
// insumos, tipos de actividad y ambientes. Se llama desde loadContext() después de
// que el usuario seleccionó (o tiene) una empresa activa.
// Solo devuelve datos de la empresa solicitada → volumen acotado.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/maestros-empresa/:empresaId', async (req, res) => {
  try {
    const empresaId = req.params.empresaId;
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });

    // campoIds = [] → acceso total; si tiene elementos, filtra campos, lotes y actividades
    const campoIds = permiso.campoIds || [];
    const filtraCampos = campoIds.length > 0;

    const [campos, terceros, choferes, depositos, insumos, tiposActividad, ambientes, lotes, actividades] = await Promise.all([
      pool.query(
        filtraCampos
          ? 'SELECT id, empresa_id AS "empresaId", nombre, localidad, partido, provincia, ha_totales AS "haTotales" FROM campos WHERE empresa_id = $1 AND id = ANY($2::text[]) ORDER BY nombre'
          : 'SELECT id, empresa_id AS "empresaId", nombre, localidad, partido, provincia, ha_totales AS "haTotales" FROM campos WHERE empresa_id = $1 ORDER BY nombre',
        filtraCampos ? [empresaId, campoIds] : [empresaId]
      ),
      pool.query('SELECT datos FROM terceros        WHERE empresa_id = $1', [empresaId]),
      pool.query('SELECT datos FROM choferes        WHERE empresa_id = $1', [empresaId]),
      pool.query(`SELECT ${SQL_DEPOSITO_DATOS} AS datos FROM depositos WHERE empresa_id = $1`, [empresaId]),
      pool.query(`SELECT ${SQL_INSUMO_DATOS} FROM insumos WHERE empresa_id = $1`, [empresaId]),
      pool.query('SELECT datos FROM tipos_actividad WHERE empresa_id = $1', [empresaId]),
      pool.query('SELECT datos FROM ambientes       WHERE empresa_id = $1', [empresaId]),
      pool.query(
        filtraCampos
          ? `SELECT jsonb_build_object('id',id,'campoId',campo_id,'empresaId',empresa_id,'nombre',nombre,'ha',ha,
                                       'ambiente',ambiente,'explotable',explotable,'activo',activo,'tipoOverride',tipo_override,'geo',geo) AS datos
               FROM lotes WHERE empresa_id = $1 AND campo_id = ANY($2::text[])`
          : `SELECT jsonb_build_object('id',id,'campoId',campo_id,'empresaId',empresa_id,'nombre',nombre,'ha',ha,
                                       'ambiente',ambiente,'explotable',explotable,'activo',activo,'tipoOverride',tipo_override,'geo',geo) AS datos
               FROM lotes WHERE empresa_id = $1`,
        filtraCampos ? [empresaId, campoIds] : [empresaId]
      ),
      pool.query(
        filtraCampos
          ? `SELECT jsonb_build_object('id',a.id,'empresaId',a.empresa_id,'loteId',a.lote_id,'campaniaId',a.campania_id,
                                       'tipoActividadId',a.tipo_actividad_id,'ha',a.ha,'esSegunda',a.es_segunda,'tenenciaId',a.tenencia_id) AS datos
               FROM actividades a
               JOIN lotes l ON l.id = a.lote_id
              WHERE a.empresa_id = $1 AND l.campo_id = ANY($2::text[])`
          : `SELECT jsonb_build_object('id',id,'empresaId',empresa_id,'loteId',lote_id,'campaniaId',campania_id,
                                       'tipoActividadId',tipo_actividad_id,'ha',ha,'esSegunda',es_segunda,'tenenciaId',tenencia_id) AS datos
               FROM actividades WHERE empresa_id = $1`,
        filtraCampos ? [empresaId, campoIds] : [empresaId]
      ),
    ]);

    res.json({
      campos:         campos.rows,
      terceros:       terceros.rows.map(r => r.datos),
      choferes:       choferes.rows.map(r => r.datos),
      depositos:      depositos.rows.map(r => r.datos),
      insumos:        insumos.rows.map(r => r.datos),
      tiposActividad: tiposActividad.rows.map(r => r.datos),
      ambientes:      ambientes.rows.map(r => r.datos),
      lotes:          lotes.rows.map(r => r.datos),
      actividades:    actividades.rows.map(r => r.datos),
    });
  } catch (err) {
    console.error('/api/maestros-empresa error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Mantener /api/init por compatibilidad — redirige a /api/globales
app.get('/api/init', (req, res) => res.redirect('/api/globales'));

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/context?empresaId=
// Devuelve el contexto del usuario para la empresa solicitada:
// { usuario, empresaActivaId, empresasDisponibles, permiso }
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/context', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });

    // Empresas disponibles para el usuario
    let empresaQuery;
    if (sesion.rol === 'admin_general') {
      empresaQuery = pool.query(
        'SELECT id, razon_social AS "razonSocial", cliente_id AS "clienteId" FROM empresas WHERE activo = true ORDER BY razon_social'
      );
    } else {
      // Empresas de los clientes que administra + empresas con permiso propio
      // (pueden ser de clientes distintos).
      empresaQuery = pool.query(
        `SELECT e.id, e.razon_social AS "razonSocial", e.cliente_id AS "clienteId"
           FROM empresas e
          WHERE e.activo = true
            AND (e.cliente_id = ANY($2::text[])
                 OR EXISTS (SELECT 1 FROM permisos p WHERE p.empresa_id = e.id AND p.usuario_id = $1))
          ORDER BY e.razon_social`,
        [sesion.id, clientesAdmin(sesion)]
      );
    }
    const empresas = await empresaQuery;
    const lista    = empresas.rows;

    // Sin empresaId explícito en el query: proponer la última empresa activa
    // de la sesión (la que se dejó seleccionada en index.html), si sigue
    // siendo una empresa a la que el usuario tiene acceso; si no, la primera.
    const activaValida = sesion.empresa_id_activa && lista.some(function (e) { return e.id === sesion.empresa_id_activa; });
    const empresaId = req.query.empresaId || (activaValida ? sesion.empresa_id_activa : null) || (lista.length ? lista[0].id : null);

    // Para 'usuario' el default es "sin acceso" (nivel null, herramientas=[]):
    // si no hay empresaId (ej. le borraron todos sus permisos) o no hay fila
    // en `permisos` para esa empresa, NO hay que caer en nivel='administrar'
    // — ese default es correcto solo para admin_general/admin_cliente, que
    // siempre administran. Antes se inicializaba en 'administrar' para todos
    // y un 'usuario' sin ninguna empresa terminaba viendo todas las
    // herramientas en el inicio (puedeVer trata nivel='administrar' como
    // acceso total), aunque el selector de empresa quedara vacío.
    // Multicliente: el nivel depende de la empresa (administra su cliente →
    // 'administrar'; si no, su fila de permisos o nada).
    let permiso = (await permisoDeSesion(sesion, empresaId)) || { campoIds: [], herramientas: [], nivel: null };

    // Actualizar empresa activa en la sesión
    if (empresaId) {
      await pool.query(
        'UPDATE sesiones SET empresa_id_activa = $1 WHERE token = $2',
        [empresaId, req.headers['authorization'].replace(/^Bearer\s+/i,'').trim()]
      ).catch(() => {});
    }

    res.json({
      usuario: { id: sesion.id, nombre: sesion.nombre, email: sesion.email, rol: sesion.rol, clienteId: sesion.cliente_id || null, clientesAdmin: clientesAdmin(sesion), herramientasInternas: sesion.herramientas_internas === true, usuarioInterno: sesion.usuario_interno === true },
      empresaActivaId:      empresaId,
      empresasDisponibles:  lista,
      permiso,
    });
  } catch (err) {
    console.error('/api/context error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/auth/login   { email, password }
// ─────────────────────────────────────────────────────────────────────────────
// Versión instalada (commit de git), para el pie del login. Lee el .git del
// repo montado de solo lectura en /usr/src/repo-git (docker-compose.yml); sin
// el montaje, o en otro entorno, prueba ../.git y si no hay nada devuelve null.
// Primero mira backend/VERSION (una línea, ej. v2026.12.17; se actualiza en cada pase): sirve en
// servidores que reciben los archivos sin la carpeta .git.
function leerVersion() {
  try {
    const v = fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').split('\n')[0].trim();
    if (v) return { commit: null, fecha: null, etiqueta: v };
  } catch (e) { /* sin archivo VERSION: probar con .git */ }
  const zlib = require('zlib');
  const dirs = ['/usr/src/repo-git', path.join(__dirname, '..', '.git')];
  for (const dir of dirs) {
    try {
      let head = fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim();
      let sha = head;
      const m = /^ref:\s*(.+)$/.exec(head);
      if (m) {
        const refPath = path.join(dir, m[1]);
        if (fs.existsSync(refPath)) sha = fs.readFileSync(refPath, 'utf8').trim();
        else {
          const packed = fs.readFileSync(path.join(dir, 'packed-refs'), 'utf8');
          const linea = packed.split('\n').find(l => l.endsWith(' ' + m[1]));
          sha = linea ? linea.split(' ')[0] : '';
        }
      }
      if (!/^[0-9a-f]{40}$/.test(sha)) continue;
      let fecha = null;
      try { // fecha del commit (solo si el objeto está suelto, no empaquetado)
        const obj = zlib.inflateSync(fs.readFileSync(path.join(dir, 'objects', sha.slice(0, 2), sha.slice(2)))).toString('utf8');
        const c = /\ncommitter .*> (\d+) [+-]\d{4}\n/.exec(obj);
        if (c) fecha = new Date(Number(c[1]) * 1000).toISOString();
      } catch (e) { /* empaquetado: sin fecha */ }
      return { commit: sha.slice(0, 7), fecha };
    } catch (e) { /* probar el siguiente */ }
  }
  return null;
}
app.get('/api/version', (req, res) => {
  res.json(leerVersion() || { commit: null, fecha: null });
});

app.post('/api/auth/login', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress;
  if (loginRateLimitExcedido(ip)) {
    return res.status(429).json({ error: 'Demasiados intentos. Esperá 15 minutos.' });
  }

  // Validar API key si está configurada en el entorno
  const apiKey = process.env.API_KEY;
  if (apiKey) {
    const bearer = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
    if (bearer !== apiKey) return res.status(401).json({ error: 'No autorizado' });
  }

  const { email, password } = req.body || {};
  if (!email || typeof email !== 'string' || !password || typeof password !== 'string') {
    return res.status(400).json({ error: 'Falta email o contraseña' });
  }
  if (email.length > 254 || password.length > 200) {
    return res.status(400).json({ error: 'Datos de entrada inválidos' });
  }

  try {
    const userRow = await pool.query(
      'SELECT id, nombre, email, rol, cliente_id AS "clienteId", password_hash FROM usuarios WHERE email = $1 AND activo = true',
      [email.trim().toLowerCase()]
    );
    if (!userRow.rows.length) return res.status(401).json({ error: 'Email o contraseña incorrectos' });

    const usuario = userRow.rows[0];

    if (!usuario.password_hash) {
      return res.status(401).json({ error: 'Contraseña no configurada. Contacte al administrador.' });
    }

    const ok = await verificarPassword(password, usuario.password_hash);
    if (!ok) return res.status(401).json({ error: 'Email o contraseña incorrectos' });

    if (usuario.rol !== 'admin_general') {
      const mant = await estadoMantenimiento();
      if (mant.estado === 'activo') {
        return res.status(503).json({ error: 'La aplicación está en mantenimiento. Volvé a ingresar más tarde.', mantenimiento: mant });
      }
    }

    const token = 'tok_' + crypto.randomBytes(32).toString('hex');
    await pool.query(
      'INSERT INTO sesiones (token, usuario_id, expira_en) VALUES ($1, $2, NOW() + INTERVAL \'8 hours\')',
      [token, usuario.id]
    );

    const { password_hash, ...sesionData } = usuario;
    res.json({ sesion: { ...sesionData, token } });
  } catch (err) {
    console.error('/api/auth/login error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// POST /api/auth/logout
// Mantenimiento programado. GET es público (lo consultan también el login y las
// páginas antes de validar la sesión); admin_general además ve las sesiones
// abiertas de los demás usuarios. PUT programa/modifica, DELETE cancela o termina.
app.get('/api/mantenimiento', async (req, res) => {
  try {
    const est = await estadoMantenimiento();
    const sesion = await obtenerSesion(req);
    if (sesion && sesion.rol === 'admin_general') {
      const m = await leerMantenimiento();
      const r = await pool.query(
        `SELECT count(*)::int AS n FROM sesiones s JOIN usuarios u ON u.id = s.usuario_id
          WHERE u.rol <> 'admin_general' AND (s.expira_en IS NULL OR s.expira_en > NOW())
            AND s.ultima_actividad > NOW() - $1::interval`, [SESION_INACTIVIDAD]);
      est.sesionesAbiertas = r.rows[0].n;
      est.programa = m ? { desde: m.desde, hasta: m.hasta, mensaje: m.mensaje || '', avisoMinutos: m.aviso_minutos } : null;
    }
    res.json(est);
  } catch (err) {
    console.error('/api/mantenimiento GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.put('/api/mantenimiento', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Solo el administrador general programa el mantenimiento' });
    const b = req.body || {};
    const desde = new Date(b.desde), hasta = new Date(b.hasta);
    if (isNaN(desde.getTime()) || isNaN(hasta.getTime())) return res.status(400).json({ error: 'Indicá el inicio y el fin del mantenimiento' });
    if (hasta <= desde) return res.status(400).json({ error: 'El fin tiene que ser posterior al inicio' });
    if (hasta.getTime() <= Date.now()) return res.status(400).json({ error: 'El fin ya pasó' });
    if (hasta - desde > 24 * 3600000) return res.status(400).json({ error: 'El mantenimiento no puede durar más de 24 horas' });
    const aviso = b.avisoMinutos == null || b.avisoMinutos === '' ? 10 : Number(b.avisoMinutos);
    if (!Number.isInteger(aviso) || aviso < 0 || aviso > 240) return res.status(400).json({ error: 'El aviso previo va de 0 a 240 minutos' });
    const mensaje = typeof b.mensaje === 'string' ? b.mensaje.trim().slice(0, 300) : '';
    await pool.query(
      `UPDATE mantenimiento SET desde = $1, hasta = $2, mensaje = $3, aviso_minutos = $4,
              actualizado_por = $5, actualizado_en = NOW() WHERE id = 1`,
      [desde.toISOString(), hasta.toISOString(), mensaje || null, aviso, sesion.id]);
    res.json(await estadoMantenimiento(true));
  } catch (err) {
    console.error('/api/mantenimiento PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/mantenimiento', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Solo el administrador general programa el mantenimiento' });
    await pool.query(
      `UPDATE mantenimiento SET desde = NULL, hasta = NULL, mensaje = NULL,
              actualizado_por = $1, actualizado_en = NOW() WHERE id = 1`, [sesion.id]);
    res.json(await estadoMantenimiento(true));
  } catch (err) {
    console.error('/api/mantenimiento DELETE error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  const auth  = req.headers['authorization'] || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (token) {
    try {
      const s = await pool.query('SELECT usuario_id FROM sesiones WHERE token = $1', [token]);
      await pool.query('DELETE FROM sesiones WHERE token = $1', [token]);
      // Libera todos los locks de registros que tuviera tomados este usuario.
      if (s.rows.length) {
        await pool.query('DELETE FROM registro_locks WHERE usuario_id = $1', [s.rows[0].usuario_id]);
      }
    } catch (e) {}
  }
  res.json({ status: 'ok' });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET    /api/maestros/:coleccion    Listar registros
// POST   /api/maestros/:coleccion    Crear registro
// PUT    /api/maestros/:coleccion/:id  Actualizar registro
// DELETE /api/maestros/:coleccion/:id  Eliminar registro
//
// Las tablas con porEmpresa=true almacenan el objeto completo en JSONB (datos).
// Las tablas globales (labores, especies, unidades…) tienen columnas propias.
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// PADRÓN DE FITOSANITARIOS (SENASA, migración 029) — alta de insumos en Maestros
// Catálogo global de solo lectura. La búsqueda la usa el selector del nombre; al
// elegir un producto, "preparar" da de alta los principios activos que falten en
// el catálogo global (con el EIQ del padrón) y devuelve los datos para el formulario.
// ─────────────────────────────────────────────────────────────────────────────
const USO_A_CATEGORIA = [
  [/^herbicida|^protector/i, 'HERB', null],
  [/^insecticida|^fumigante|^feromona|^molusquicida|acaricida/i, 'INSE', null],
  [/^fungicida/i, 'FUNG', null],
  [/^coadyuvante/i, 'COAD', 'Coadyuvante'],
];

app.get('/api/padron-fitosanitarios', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const texto = String(req.query.q || '').trim().toLowerCase();
    if (texto.length < 2) return res.json([]);
    const like = texto.replace(/[\\%_]/g, m => '\\' + m);
    const r = await pool.query(
      `SELECT registro, marca, empresa, activos_texto AS "activosTexto", banda, uso, formulacion
         FROM padron_fitosanitarios
        WHERE lower(marca) LIKE '%' || $1 || '%' OR lower(activos_texto) LIKE '%' || $1 || '%' OR registro = $2
        ORDER BY (lower(marca) LIKE $1 || '%') DESC, (lower(marca) LIKE '%' || $1 || '%') DESC, marca
        LIMIT 30`, [like, texto]);
    res.json(r.rows);
  } catch (err) {
    console.error('/api/padron-fitosanitarios GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/padron-fitosanitarios/:registro/preparar', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = (req.body || {}).empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEscribirMaestroEmpresa(sesion, permiso)) return res.status(403).json({ error: 'Tu usuario no puede cargar insumos en esta empresa' });
    const pr = await pool.query('SELECT * FROM padron_fitosanitarios WHERE registro = $1', [req.params.registro]);
    if (!pr.rows.length) return res.status(404).json({ error: 'El producto no está en el padrón' });
    const p = pr.rows[0];

    // Principios activos: los que faltan en el catálogo global se crean con el EIQ del padrón.
    const activos = [], creados = [];
    for (const a of (p.activos || [])) {
      const nombre = String(a.nombre || '').trim(); if (!nombre) continue;
      let ex = await pool.query('SELECT id FROM principios_activos WHERE trim(lower(nombre)) = trim(lower($1))', [nombre]);
      if (!ex.rows.length) {
        const id = 'pa_' + crypto.randomBytes(6).toString('hex');
        await pool.query(
          `INSERT INTO principios_activos (id, nombre, eiq, uso, activo) VALUES ($1,$2,$3,$4,true) ON CONFLICT DO NOTHING`,
          [id, nombre, (a.eiq === null || a.eiq === undefined || isNaN(Number(a.eiq))) ? null : Number(a.eiq), p.uso || null]);
        ex = await pool.query('SELECT id FROM principios_activos WHERE trim(lower(nombre)) = trim(lower($1))', [nombre]);
        creados.push(nombre);
      }
      activos.push({ paId: ex.rows[0].id, concentracion: a.concentracion, concUnidad: '%' });
    }
    let formulacionId = null;
    if (p.formulacion_cod) {
      const f = await pool.query('SELECT id FROM formulaciones WHERE upper(codigo) = upper($1) AND activo = true LIMIT 1', [p.formulacion_cod]);
      if (f.rows.length) formulacionId = f.rows[0].id;
    }
    let categoria = null, subcategoria = null;
    for (const [re, cod, sub] of USO_A_CATEGORIA) { if (re.test(p.uso || '')) { categoria = cod; subcategoria = sub; break; } }
    res.json({
      registro: p.registro, nombre: p.marca, empresa: p.empresa, uso: p.uso,
      categoria, subcategoria, formulacionId, formulacion: p.formulacion, bandaTox: p.banda || '',
      eiq: p.eiq === null ? null : Number(p.eiq), activos, creados
    });
  } catch (err) {
    console.error('/api/padron-fitosanitarios preparar error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.get('/api/maestros/:coleccion', async (req, res) => {
  const cfg = COLECCIONES[req.params.coleccion];
  if (!cfg) return res.status(404).json({ error: 'Colección desconocida' });

  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });

    if (cfg.porEmpresa) {
      const empresaId = req.query.empresaId;
      if (!empresaId) return res.status(400).json({ error: 'Falta empresaId en query' });

      const permiso = await obtenerPermiso(req, empresaId);
      if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });

      const campoIds = permiso.campoIds || [];
      const filtraCampos = campoIds.length > 0;

      let rows;
      if (cfg.tabla === 'lotes') {
        const r = await pool.query(
          filtraCampos
            ? `SELECT jsonb_build_object('id',id,'campoId',campo_id,'empresaId',empresa_id,'nombre',nombre,'ha',ha,
                                         'ambiente',ambiente,'explotable',explotable,'activo',activo,'tipoOverride',tipo_override,'geo',geo) AS datos
                 FROM lotes WHERE empresa_id = $1 AND campo_id = ANY($2::text[]) ORDER BY nombre`
            : `SELECT jsonb_build_object('id',id,'campoId',campo_id,'empresaId',empresa_id,'nombre',nombre,'ha',ha,
                                         'ambiente',ambiente,'explotable',explotable,'activo',activo,'tipoOverride',tipo_override,'geo',geo) AS datos
                 FROM lotes WHERE empresa_id = $1 ORDER BY nombre`,
          filtraCampos ? [empresaId, campoIds] : [empresaId]
        );
        rows = r.rows.map(r => r.datos);
      } else if (cfg.tabla === 'actividades') {
        const r = await pool.query(
          filtraCampos
            ? `SELECT jsonb_build_object('id',a.id,'empresaId',a.empresa_id,'loteId',a.lote_id,'campaniaId',a.campania_id,
                                         'tipoActividadId',a.tipo_actividad_id,'ha',a.ha,'esSegunda',a.es_segunda,'tenenciaId',a.tenencia_id) AS datos
                 FROM actividades a
                 JOIN lotes l ON l.id = a.lote_id
                WHERE a.empresa_id = $1 AND l.campo_id = ANY($2::text[])`
            : `SELECT jsonb_build_object('id',id,'empresaId',empresa_id,'loteId',lote_id,'campaniaId',campania_id,
                                         'tipoActividadId',tipo_actividad_id,'ha',ha,'esSegunda',es_segunda,'tenenciaId',tenencia_id) AS datos
                 FROM actividades WHERE empresa_id = $1`,
          filtraCampos ? [empresaId, campoIds] : [empresaId]
        );
        rows = r.rows.map(r => r.datos);
      } else if (cfg.tabla === 'depositos') {
        // Los depósitos sin campo (generales de la empresa) se ven siempre;
        // los atados a un campo puntual solo si el usuario tiene acceso a ese campo.
        const r = await pool.query(
          filtraCampos
            ? `SELECT ${SQL_DEPOSITO_DATOS} AS datos FROM depositos WHERE empresa_id = $1
                 AND (campo_id IS NULL OR campo_id = ANY($2::text[]))`
            : `SELECT ${SQL_DEPOSITO_DATOS} AS datos FROM depositos WHERE empresa_id = $1`,
          filtraCampos ? [empresaId, campoIds] : [empresaId]
        );
        rows = r.rows.map(r => r.datos);
      } else {
        const r = await pool.query(
          `SELECT ${cfg.tabla === 'insumos' ? SQL_INSUMO_DATOS : 'datos'} FROM ${cfg.tabla} WHERE empresa_id = $1`,
          [empresaId]
        );
        rows = r.rows.map(r => r.datos);
      }
      return res.json(rows);
    }

    // Colecciones globales
    let q;
    if (cfg.tabla === 'labores') {
      q = pool.query('SELECT id, nombre, unidad_labor AS "unidadLabor", precio_ref AS "precioRef", activo FROM labores WHERE activo = true ORDER BY nombre');
    } else if (cfg.tabla === 'especies') {
      q = pool.query('SELECT id, nombre, sigla, activo FROM especies WHERE activo = true ORDER BY nombre');
    } else if (cfg.tabla === 'unidades') {
      q = pool.query('SELECT id, sigla, nombre, activo FROM unidades WHERE activo = true ORDER BY sigla');
    } else if (cfg.tabla === 'modos_accion') {
      q = pool.query('SELECT id, sistema, codigo, descripcion, activo FROM modos_accion WHERE activo = true ORDER BY sistema, codigo');
    } else if (cfg.tabla === 'tipos_proveedor') {
      q = pool.query('SELECT id, nombre FROM tipos_proveedor ORDER BY nombre');
    } else if (cfg.tabla === 'campanias') {
      q = pool.query('SELECT id, nombre, orden, activa FROM campanias ORDER BY orden');
    } else if (cfg.tabla === 'categorias_insumo') {
      q = pool.query('SELECT id, codigo, label, base, fito, subcat, activo FROM categorias_insumo WHERE activo = true ORDER BY label');
    } else if (cfg.tabla === 'usos_actividad') {
      q = pool.query('SELECT id, codigo, label, color, activo FROM usos_actividad WHERE activo = true ORDER BY label');
    } else if (cfg.tabla === 'tenencias') {
      q = pool.query('SELECT id, nombre, activo FROM tenencias WHERE activo = true ORDER BY nombre');
    } else if (cfg.tabla === 'formulaciones') {
      q = pool.query('SELECT id, codigo, descripcion, orden, activo FROM formulaciones WHERE activo = true ORDER BY orden');
    } else if (cfg.tabla === 'principios_activos') {
      q = pool.query('SELECT id, nombre, eiq, uso, activo FROM principios_activos WHERE activo = true ORDER BY nombre');
    } else if (cfg.tabla === 'cultivos_default') {
      q = pool.query(
        `SELECT id, sigla, nombre, es_cultivo AS "esCultivo", actividad,
                especie_id AS "especieId", graminea, default2da, activo
           FROM cultivos_default WHERE activo = true ORDER BY nombre`
      );
    } else {
      return res.status(500).json({ error: 'Tabla global sin query definida' });
    }
    res.json((await q).rows);
  } catch (err) {
    console.error(`GET /api/maestros/${req.params.coleccion}:`, err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/maestros/:coleccion', async (req, res) => {
  const cfg = COLECCIONES[req.params.coleccion];
  if (!cfg) return res.status(404).json({ error: 'Colección desconocida' });

  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });

    const obj = req.body;
    if (!obj.id) return res.status(400).json({ error: 'Falta id en el registro' });

    if (!cfg.porEmpresa && !esAdminGeneral(sesion)) {
      return res.status(403).json({ error: 'Sin permiso' });
    }

    if (cfg.porEmpresa) {
      if (!obj.empresaId) return res.status(400).json({ error: 'Falta empresaId' });
      const permiso = await obtenerPermiso(req, obj.empresaId);
      if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
      if (!puedeEscribirMaestroEmpresa(sesion, permiso)) return res.status(403).json({ error: 'Sin permiso' });
      if (cfg.tabla === 'depositos' && !depositoAccesibleParaEscritura(permiso, obj.campoId || null)) {
        return res.status(403).json({ error: 'Solo podés cargar depósitos en tus campos habilitados' });
      }
      if (cfg.tabla === 'depositos' && !claseDeposito(obj.clase)) return res.status(400).json({ error: ERR_CLASE_DEPOSITO });
      if (cfg.tabla === 'insumos') {
        const errTipo = await errorTipoInsumo(pool, obj, true);
        if (errTipo) return res.status(400).json({ error: errTipo });
      }
      if (cfg.tabla === 'lotes') {
        await pool.query(
          `INSERT INTO lotes (id, campo_id, empresa_id, nombre, ha, ambiente, explotable, activo, tipo_override)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO UPDATE
             SET campo_id=$2, nombre=$4, ha=$5, ambiente=$6, explotable=$7, activo=$8, tipo_override=$9`,
          [obj.id, obj.campoId || null, obj.empresaId, obj.nombre || null, obj.ha != null ? obj.ha : null,
           obj.ambiente || null, obj.explotable != null ? obj.explotable : null, obj.activo !== false, obj.tipoOverride || null]
        );
      } else if (cfg.tabla === 'actividades') {
        await pool.query(
          `INSERT INTO actividades (id, empresa_id, lote_id, campania_id, tipo_actividad_id, ha, es_segunda, tenencia_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id, empresa_id) DO UPDATE
             SET lote_id=$3, campania_id=$4, tipo_actividad_id=$5, ha=$6, es_segunda=$7, tenencia_id=$8`,
          [obj.id, obj.empresaId, obj.loteId || null, obj.campaniaId || null,
           obj.tipoActividadId || null, obj.ha != null ? obj.ha : null, obj.esSegunda || false, obj.tenenciaId || null]
        );
      } else if (cfg.tabla === 'depositos') {
        await guardarDeposito(pool, obj);
      } else {
        // Validación de duplicados para insumos: empresa + nombre (case-insensitive) + tipo
        if (cfg.tabla === 'insumos') {
          delete obj.pctMS; // vive en la columna insumos.pct_ms
          const dup = await pool.query(
            `SELECT id FROM insumos
              WHERE empresa_id = $1
                AND lower(datos->>'nombre') = lower($2)
                AND datos->>'tipo' = $3
                AND id != $4`,
            [obj.empresaId, obj.nombre || '', obj.tipo || '', obj.id]
          );
          if (dup.rows.length) return res.status(409).json({ error: 'Ya existe un insumo con ese nombre y tipo para esta empresa' });
        }
        await pool.query(
          `INSERT INTO ${cfg.tabla} (id, empresa_id${cfg.tabla === 'choferes' ? ', tercero_id' : ''}, datos)
           VALUES ($1, $2${cfg.tabla === 'choferes' ? ', $3, $4' : ', $3'})
           ON CONFLICT (id, empresa_id) DO UPDATE SET datos = EXCLUDED.datos`,
          cfg.tabla === 'choferes'
            ? [obj.id, obj.empresaId, obj.terceroId || null, obj]
            : [obj.id, obj.empresaId, obj]
        );
      }
    } else {
      await _upsertGlobal(cfg.tabla, obj);
    }
    res.status(201).json(obj);
  } catch (err) {
    console.error(`POST /api/maestros/${req.params.coleccion}:`, err);
    const msg = uniqueViolation(err) || fkViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.put('/api/maestros/:coleccion/:id', async (req, res) => {
  const cfg = COLECCIONES[req.params.coleccion];
  if (!cfg) return res.status(404).json({ error: 'Colección desconocida' });

  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });

    const obj = { ...req.body, id: req.params.id };

    if (!cfg.porEmpresa && !esAdminGeneral(sesion)) {
      return res.status(403).json({ error: 'Sin permiso' });
    }

    if (cfg.porEmpresa) {
      if (!obj.empresaId) return res.status(400).json({ error: 'Falta empresaId' });
      const permiso = await obtenerPermiso(req, obj.empresaId);
      if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
      if (!puedeEscribirMaestroEmpresa(sesion, permiso)) return res.status(403).json({ error: 'Sin permiso' });
      if (cfg.tabla === 'depositos' && (permiso.campoIds || []).length > 0) {
        const actual = await pool.query(
          `SELECT campo_id AS "campoId" FROM depositos WHERE id = $1 AND empresa_id = $2`,
          [obj.id, obj.empresaId]
        );
        const campoIdActual = actual.rows[0] ? actual.rows[0].campoId : null;
        if (!depositoAccesibleParaEscritura(permiso, campoIdActual) ||
            !depositoAccesibleParaEscritura(permiso, obj.campoId || null)) {
          return res.status(403).json({ error: 'Solo podés modificar depósitos en tus campos habilitados' });
        }
      }
    }
    const bloqueo = await verificarLockPropio(req.params.coleccion, req.params.id, sesion);
    if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });

    if (cfg.tabla === 'depositos' && !claseDeposito(obj.clase)) return res.status(400).json({ error: ERR_CLASE_DEPOSITO });
    if (cfg.tabla === 'insumos') {
      const errTipo = await errorTipoInsumo(pool, obj, false);
      if (errTipo) return res.status(400).json({ error: errTipo });
    }

    if (cfg.porEmpresa) {
      if (cfg.tabla === 'lotes') {
        await pool.query(
          `UPDATE lotes SET campo_id=$2, nombre=$3, ha=$4, ambiente=$5, explotable=$6, activo=$7, tipo_override=$8 WHERE id=$1`,
          [obj.id, obj.campoId || null, obj.nombre || null, obj.ha != null ? obj.ha : null,
           obj.ambiente || null, obj.explotable != null ? obj.explotable : null, obj.activo !== false, obj.tipoOverride || null]
        );
      } else if (cfg.tabla === 'actividades') {
        await pool.query(
          `UPDATE actividades SET lote_id=$3, campania_id=$4, tipo_actividad_id=$5, ha=$6, es_segunda=$7, tenencia_id=$8
            WHERE id=$1 AND empresa_id=$2`,
          [obj.id, obj.empresaId, obj.loteId || null, obj.campaniaId || null,
           obj.tipoActividadId || null, obj.ha != null ? obj.ha : null, obj.esSegunda || false, obj.tenenciaId || null]
        );
      } else if (cfg.tabla === 'depositos') {
        await pool.query(
          `UPDATE depositos SET nombre=$3, clase=$4, campo_id=$5, especie_id=$6, activo=$7
            WHERE id=$1 AND empresa_id=$2`,
          [obj.id, obj.empresaId, String(obj.nombre || '').trim(), claseDeposito(obj.clase),
           obj.campoId || null, obj.especieId || null, obj.activo !== false]
        );
      } else {
        // Validación de duplicados para insumos en actualización
        if (cfg.tabla === 'insumos') {
          delete obj.pctMS; // vive en la columna insumos.pct_ms
          const dup = await pool.query(
            `SELECT id FROM insumos
              WHERE empresa_id = $1
                AND lower(datos->>'nombre') = lower($2)
                AND datos->>'tipo' = $3
                AND id != $4`,
            [obj.empresaId, obj.nombre || '', obj.tipo || '', obj.id]
          );
          if (dup.rows.length) return res.status(409).json({ error: 'Ya existe un insumo con ese nombre y tipo para esta empresa' });
        }
        // insumos: merge en vez de reemplazar — tablero_insumos_ot.html guarda ahí
        // campos operativos (stockMin/precioUnitario/moneda/deposito) que no debe
        // perder cuando se edita la identidad (nombre/tipo/etc.) desde Maestros, y
        // viceversa.
        await pool.query(
          cfg.tabla === 'insumos'
            ? `UPDATE insumos SET datos = datos || $3::jsonb WHERE id = $1 AND empresa_id = $2`
            : `UPDATE ${cfg.tabla} SET datos = $3${cfg.tabla === 'choferes' ? ', tercero_id = $4' : ''}
                WHERE id = $1 AND empresa_id = $2`,
          cfg.tabla === 'choferes'
            ? [obj.id, obj.empresaId, obj, obj.terceroId || null]
            : [obj.id, obj.empresaId, obj]
        );
      }
    } else {
      await _upsertGlobal(cfg.tabla, obj);
    }
    res.json(obj);
  } catch (err) {
    console.error(`PUT /api/maestros/${req.params.coleccion}/${req.params.id}:`, err);
    const msg = uniqueViolation(err) || fkViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/maestros/:coleccion/:id', async (req, res) => {
  const cfg = COLECCIONES[req.params.coleccion];
  if (!cfg) return res.status(404).json({ error: 'Colección desconocida' });

  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });

    if (!cfg.porEmpresa && !esAdminGeneral(sesion)) {
      return res.status(403).json({ error: 'Sin permiso' });
    }

    const empresaId = req.query.empresaId;
    if (cfg.porEmpresa && !empresaId) return res.status(400).json({ error: 'Falta empresaId en query' });
    if (cfg.porEmpresa) {
      const permiso = await obtenerPermiso(req, empresaId);
      if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
      if (!puedeEscribirMaestroEmpresa(sesion, permiso)) return res.status(403).json({ error: 'Sin permiso' });
      if (cfg.tabla === 'depositos' && (permiso.campoIds || []).length > 0) {
        const actual = await pool.query(
          `SELECT campo_id AS "campoId" FROM depositos WHERE id = $1 AND empresa_id = $2`,
          [req.params.id, empresaId]
        );
        const campoIdActual = actual.rows[0] ? actual.rows[0].campoId : null;
        if (!depositoAccesibleParaEscritura(permiso, campoIdActual)) {
          return res.status(403).json({ error: 'Solo podés borrar depósitos en tus campos habilitados' });
        }
      }
    }
    const bloqueo = await verificarLockPropio(req.params.coleccion, req.params.id, sesion);
    if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });

    if (cfg.tabla === 'lotes') {
      await pool.query('DELETE FROM lotes WHERE id = $1', [req.params.id]);
    } else if (cfg.porEmpresa) {
      await pool.query(`DELETE FROM ${cfg.tabla} WHERE id = $1 AND empresa_id = $2`, [req.params.id, empresaId]);
    } else {
      await _deleteGlobal(cfg.tabla, req.params.id);
    }
    res.json({ status: 'ok' });
  } catch (err) {
    console.error(`DELETE /api/maestros/${req.params.coleccion}/${req.params.id}:`, err);
    const msg = fkViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST   /api/locks/:tabla/:id   — tomar (o renovar) el lock de un registro
// DELETE /api/locks/:tabla/:id   — liberar el lock (solo el dueño; idempotente)
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/locks/:tabla/:id', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const { tabla, id } = req.params;
    const empresaId = (req.body && req.body.empresaId) || null;
    if (empresaId) {
      const permiso = await obtenerPermiso(req, empresaId);
      if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    }
    const r = await pool.query(
      `INSERT INTO registro_locks (tabla, registro_id, empresa_id, usuario_id, bloqueado_en)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (tabla, registro_id) DO UPDATE
         SET usuario_id = $4, empresa_id = $3, bloqueado_en = NOW()
         WHERE registro_locks.usuario_id = $4
            OR registro_locks.bloqueado_en < NOW() - ($5 || ' minutes')::interval
       RETURNING usuario_id`,
      [tabla, id, empresaId, sesion.id, String(LOCK_TIMEOUT_MINUTES)]
    );
    if (r.rows.length) return res.json({ status: 'ok' });
    // No se pudo tomar: está en manos de otro usuario y sigue vigente.
    const info = await pool.query(
      `SELECT u.nombre AS "nombre", rl.bloqueado_en AS "desde"
         FROM registro_locks rl JOIN usuarios u ON u.id = rl.usuario_id
        WHERE rl.tabla = $1 AND rl.registro_id = $2`,
      [tabla, id]
    );
    const b = info.rows[0] || {};
    res.status(409).json({ error: 'Lo está editando ' + (b.nombre || 'otro usuario'), bloqueadoPor: b });
  } catch (err) {
    console.error('/api/locks POST error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/locks/:tabla/:id', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    await pool.query(
      'DELETE FROM registro_locks WHERE tabla = $1 AND registro_id = $2 AND usuario_id = $3',
      [req.params.tabla, req.params.id, sesion.id]
    );
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/locks DELETE error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET  /api/usuarios         — lista (admin_general: todos; admin_cliente: su cliente)
// POST /api/usuarios         — crear usuario
// PUT  /api/usuarios/:id     — actualizar usuario
// DELETE /api/usuarios/:id   — eliminar usuario + sus permisos en cascada
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/usuarios', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  try {
    if (sesion.rol === 'admin_general') {
      const r = await pool.query(`SELECT ${SQL_USUARIO_COLS} FROM usuarios u ORDER BY u.nombre`);
      return res.json(r.rows.map(function (u) { u.gestionable = true; return u; }));
    }
    // Administrador de cliente o de empresa: ve a toda persona que trabaja con
    // alguno de los clientes que gestiona (sus usuarios, personal de Puntal y
    // usuarios de otros clientes con acceso a sus empresas). Los que no puede
    // gestionar vienen con gestionable=false (solo lectura). De los clientes
    // ajenos no se informa nada: las listas se recortan a los que gestiona.
    const gestiona = await clientesQueGestiona(sesion);
    if (!gestiona.length) return res.status(403).json({ error: 'Sin permiso' });
    const r = await pool.query(
      `SELECT ${SQL_USUARIO_COLS} FROM usuarios u
        WHERE u.rol <> 'admin_general'
          AND (u.cliente_id = ANY($1::text[])
               OR EXISTS (SELECT 1 FROM usuario_clientes uc WHERE uc.usuario_id = u.id AND uc.cliente_id = ANY($1::text[]))
               OR EXISTS (SELECT 1 FROM permisos p JOIN empresas e ON e.id = p.empresa_id
                           WHERE p.usuario_id = u.id AND e.cliente_id = ANY($1::text[])))
        ORDER BY u.nombre`,
      [gestiona]
    );
    res.json(r.rows.map(function (u) {
      u.gestionable = cuentaGestionable(sesion, u, gestiona);
      u.otrosClientes = clientesDeCuenta(u).some(function (c) { return gestiona.indexOf(c) < 0; });
      if (u.clienteId && gestiona.indexOf(u.clienteId) < 0) u.clienteId = null;
      u.clientesAdmin = u.clientesAdmin.filter(function (c) { return gestiona.indexOf(c) >= 0; });
      u.clientesPermisos = u.clientesPermisos.filter(function (c) { return gestiona.indexOf(c) >= 0; });
      return u;
    }));
  } catch (err) {
    console.error('GET /api/usuarios error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/usuarios', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  const gestiona = sesion.rol === 'admin_general' ? null : await clientesQueGestiona(sesion);
  if (gestiona && !gestiona.length) return res.status(403).json({ error: 'Sin permiso' });
  const { id, nombre, password, activo } = req.body || {};
  // Un 'usuario' administrador de empresa solo puede crear más 'usuario'
  // (nunca admin_cliente/admin_general — no delega su propio nivel).
  const rol = sesion.rol === 'usuario' ? 'usuario' : ((req.body || {}).rol || 'usuario');
  const email = (req.body && req.body.email) ? req.body.email.trim().toLowerCase() : req.body.email;
  if (!id || !nombre || !email) return res.status(400).json({ error: 'Faltan campos obligatorios (id, nombre, email)' });
  if (!password) return res.status(400).json({ error: 'La contraseña es obligatoria al crear un usuario' });
  if (!puedeAsignarRol(sesion, rol)) return res.status(403).json({ error: 'No podés crear un usuario con ese rol' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'El email no tiene un formato válido' });
  // Herramientas Puntal / Usuario interno: solo admin_general los otorga, igual que al editar.
  // Herramientas Puntal requiere ser Usuario interno: nunca puede quedar en
  // true si usuarioInterno no lo está (se valida acá, no solo en la UI).
  const usuarioInterno = sesion.rol === 'admin_general' && !!(req.body || {}).usuarioInterno;
  const herramientasInternas = sesion.rol === 'admin_general' && !!(req.body || {}).herramientasInternas && usuarioInterno;
  // Cliente al que pertenece la cuenta. Un administrador de cliente o de empresa
  // solo da de alta cuentas de un cliente que gestiona (si gestiona uno solo, ese).
  let clienteId = (req.body || {}).clienteId || null;
  if (gestiona) {
    if (!clienteId && gestiona.length === 1) clienteId = gestiona[0];
    if (!clienteId) return res.status(400).json({ error: 'Elegí a qué cliente pertenece el usuario' });
    if (gestiona.indexOf(clienteId) < 0) return res.status(403).json({ error: 'No podés crear usuarios de ese cliente' });
  }
  // Clientes que administra (solo admin_general los asigna; obligatorio para admin_cliente).
  let clientesAdminIds = [];
  if (rol === 'admin_cliente') {
    const v = await validarClientesAdmin((req.body || {}).clientesAdmin || (clienteId ? [clienteId] : []));
    if (v.error) return res.status(400).json({ error: v.error });
    if (!v.ids.length) return res.status(400).json({ error: 'Elegí al menos un cliente que administre' });
    clientesAdminIds = v.ids;
  }
  if (rol === 'usuario' && !clienteId && !usuarioInterno) {
    return res.status(400).json({ error: 'Elegí a qué cliente pertenece el usuario (o marcalo como usuario interno de Puntal)' });
  }
  const client = await pool.connect();
  try {
    const hash = password ? await hashearPassword(password) : null;
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO usuarios (id, nombre, email, rol, cliente_id, activo, password_hash, herramientas_internas, usuario_interno)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, nombre, email, rol, clienteId, activo !== false, hash, herramientasInternas, usuarioInterno]
    );
    for (const c of clientesAdminIds) {
      await client.query('INSERT INTO usuario_clientes (usuario_id, cliente_id) VALUES ($1, $2)', [id, c]);
    }
    await client.query('COMMIT');
    res.status(201).json({ ...req.body, rol, clienteId, email, herramientasInternas, usuarioInterno, clientesAdmin: clientesAdminIds });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const msg = uniqueViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    if (err && err.code === '23505') return res.status(409).json({ error: 'Ya existe un usuario con ese id' });
    console.error('POST /api/usuarios error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

// Cualquier usuario logueado, sin importar el rol, cambia SU PROPIA
// contraseña — siempre actúa sobre sesion.id, nunca sobre un :id de la URL,
// así que no hace falta ningún chequeo de permiso adicional (no se puede
// apuntar a otra cuenta). A diferencia del admin reseteándole la contraseña
// a otro usuario, acá SÍ se exige la contraseña actual (es autoservicio, no
// una acción de un admin de confianza) — debe ir antes de /api/usuarios/:id
// en el archivo: si no, Express interpretaría "me" como el :id.
app.put('/api/usuarios/me/password', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const { passwordActual, password } = req.body || {};
    if (!passwordActual) return res.status(400).json({ error: 'Ingresá tu contraseña actual' });
    if (!password) return res.status(400).json({ error: 'Ingresá la nueva contraseña' });
    const r = await pool.query('SELECT password_hash FROM usuarios WHERE id = $1', [sesion.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Usuario no encontrado' });
    const ok = await verificarPassword(passwordActual, r.rows[0].password_hash);
    if (!ok) return res.status(400).json({ error: 'La contraseña actual no es correcta' });
    const hash = await hashearPassword(password);
    await pool.query('UPDATE usuarios SET password_hash = $2 WHERE id = $1', [sesion.id, hash]);
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('PUT /api/usuarios/me/password error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.put('/api/usuarios/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  // Un 'usuario' administrador de empresa SÍ puede tocar su propia cuenta desde
  // este endpoint, pero SOLO para cambiar su contraseña — nombre, email, rol,
  // activo y clienteId quedan forzados a como ya estaban, sin importar el body
  // (ver más abajo). admin_cliente/admin_general no llegan a esta excepción
  // (puedeSobreUsuario sigue rechazando admin_cliente sobre sí mismo;
  // admin_general no la necesita, ya tiene acceso total). Para que cualquier
  // rol pueda cambiar SU PROPIA contraseña sin tocar el resto de su perfil,
  // ver PUT /api/usuarios/me/password — un endpoint aparte, para no mezclar
  // ese caso con este (acá un body "solo password" de admin_general pisaría
  // su rol por el default de abajo).
  const esAutoedicionDeUsuario = req.params.id === sesion.id && sesion.rol === 'usuario';
  if (!esAutoedicionDeUsuario && !(await puedeSobreUsuario(sesion, req.params.id))) {
    return res.status(403).json({ error: 'No podés modificar este usuario' });
  }

  if (esAutoedicionDeUsuario) {
    const { password } = req.body || {};
    if (!password) return res.status(400).json({ error: 'Ingresá la nueva contraseña' });
    const bloqueo = await verificarLockPropio('usuarios', req.params.id, sesion);
    if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
    try {
      const hash = await hashearPassword(password);
      await pool.query('UPDATE usuarios SET password_hash = $2 WHERE id = $1', [req.params.id, hash]);
      return res.json({ id: req.params.id, status: 'ok' });
    } catch (err) {
      return res.status(500).json({ error: 'Error interno del servidor' });
    }
  }

  const rol = (req.body || {}).rol || 'usuario';
  if (!puedeAsignarRol(sesion, rol)) return res.status(403).json({ error: 'No podés asignar ese rol' });
  const email = (req.body && req.body.email) ? req.body.email.trim().toLowerCase() : req.body.email;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'El email no tiene un formato válido' });
  const bloqueo = await verificarLockPropio('usuarios', req.params.id, sesion);
  if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
  const { nombre, password, activo } = req.body || {};
  const actual = await datosCuenta(req.params.id);
  if (!actual) return res.status(404).json({ error: 'Usuario no encontrado' });
  // Solo admin_general cambia el cliente al que pertenece la cuenta.
  const clienteId = sesion.rol === 'admin_general'
    ? (Object.prototype.hasOwnProperty.call(req.body || {}, 'clienteId') ? (req.body.clienteId || null) : actual.clienteId)
    : actual.clienteId;
  // Clientes que administra: solo admin_general. Si pasa a otro rol, se vacía.
  let clientesAdminIds = null; // null = no cambia
  if (rol !== 'admin_cliente') clientesAdminIds = [];
  else if (sesion.rol === 'admin_general' && Array.isArray((req.body || {}).clientesAdmin)) {
    const v = await validarClientesAdmin(req.body.clientesAdmin);
    if (v.error) return res.status(400).json({ error: v.error });
    clientesAdminIds = v.ids;
  }
  if (rol === 'admin_cliente' && !(clientesAdminIds || actual.clientesAdmin).length) {
    return res.status(400).json({ error: 'Elegí al menos un cliente que administre' });
  }
  // Herramientas Puntal: solo admin_general lo otorga, y solo si el frontend
  // mandó el campo (el formulario lo omite si quien edita no es admin_general
  // o si ni se mostró el control) — si no vino, la fila CASE deja el valor
  // actual sin tocar, en vez de asumir "false" y desactivarlo por accidente.
  const herramientasInternas = (sesion.rol === 'admin_general' && typeof (req.body || {}).herramientasInternas === 'boolean')
    ? req.body.herramientasInternas
    : null;
  const usuarioInterno = (sesion.rol === 'admin_general' && typeof (req.body || {}).usuarioInterno === 'boolean')
    ? req.body.usuarioInterno
    : null;
  const usuarioInternoFinal = usuarioInterno === null ? actual.usuarioInterno : usuarioInterno;
  if (rol === 'usuario' && !clienteId && !usuarioInternoFinal) {
    return res.status(400).json({ error: 'Elegí a qué cliente pertenece el usuario (o marcalo como usuario interno de Puntal)' });
  }
  const client = await pool.connect();
  try {
    const hash = password ? await hashearPassword(password) : null;
    await client.query('BEGIN');
    await client.query(
      // Herramientas Puntal requiere Usuario interno: el valor final de
      // herramientas_internas se combina con el valor final (nuevo o
      // existente) de usuario_interno, nunca puede quedar en true solo.
      `UPDATE usuarios SET nombre=$2, email=$3, rol=$4, cliente_id=$5, activo=$6,
         password_hash = CASE WHEN $7::text IS NULL THEN password_hash ELSE $7::text END,
         herramientas_internas = (CASE WHEN $8::boolean IS NULL THEN herramientas_internas ELSE $8::boolean END)
                                  AND (CASE WHEN $9::boolean IS NULL THEN usuario_interno ELSE $9::boolean END),
         usuario_interno = CASE WHEN $9::boolean IS NULL THEN usuario_interno ELSE $9::boolean END
       WHERE id=$1`,
      [req.params.id, nombre, email, rol, clienteId, activo !== false, hash, herramientasInternas, usuarioInterno]
    );
    if (clientesAdminIds) {
      await client.query('DELETE FROM usuario_clientes WHERE usuario_id = $1', [req.params.id]);
      for (const c of clientesAdminIds) {
        await client.query('INSERT INTO usuario_clientes (usuario_id, cliente_id) VALUES ($1, $2)', [req.params.id, c]);
      }
    }
    await client.query('COMMIT');
    res.json({ ...req.body, id: req.params.id, rol, clienteId, email,
               clientesAdmin: clientesAdminIds || actual.clientesAdmin });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const msg = uniqueViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    console.error('/api/usuarios PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

app.delete('/api/usuarios/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (req.params.id === sesion.id) return res.status(403).json({ error: 'No podés borrarte a vos mismo' });
  if (!(await puedeSobreUsuario(sesion, req.params.id))) {
    return res.status(403).json({ error: 'No podés borrar este usuario' });
  }
  const bloqueo = await verificarLockPropio('usuarios', req.params.id, sesion);
  if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
  try {
    await pool.query('DELETE FROM permisos WHERE usuario_id = $1', [req.params.id]);
    await pool.query('DELETE FROM usuarios WHERE id = $1', [req.params.id]);
    res.json({ status: 'ok' });
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET  /api/permisos                          — lista (filtrado por rol)
// POST /api/permisos                          — upsert permiso {usuarioId, empresaId, …}
// DELETE /api/permisos/:usuarioId/:empresaId  — eliminar permiso
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/permisos', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  try {
    if (sesion.rol === 'admin_general') {
      return res.json((await pool.query(
        'SELECT usuario_id AS "usuarioId", empresa_id AS "empresaId", campo_ids AS "campoIds", herramientas, nivel FROM permisos'
      )).rows);
    }
    // Los demás: permisos sobre empresas de los clientes que administra y sobre
    // las empresas donde tiene nivel 'administrar'. Nunca los de otros clientes.
    const empresas = await empresasQueAdministraUsuario(sesion.id);
    if (!clientesAdmin(sesion).length && !empresas.length) return res.status(403).json({ error: 'Sin permiso' });
    const r = await pool.query(
      `SELECT p.usuario_id AS "usuarioId", p.empresa_id AS "empresaId", p.campo_ids AS "campoIds", p.herramientas, p.nivel
         FROM permisos p JOIN empresas e ON e.id = p.empresa_id
        WHERE e.cliente_id = ANY($1::text[]) OR p.empresa_id = ANY($2::text[])`,
      [clientesAdmin(sesion), empresas]
    );
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.post('/api/permisos', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  const { usuarioId, empresaId, campoIds, herramientas, nivel } = req.body || {};
  if (!usuarioId || !empresaId) return res.status(400).json({ error: 'Faltan usuarioId o empresaId' });

  if (!(await puedeSobreUsuario(sesion, usuarioId))) {
    return res.status(403).json({ error: 'No podés asignar permisos a este usuario' });
  }
  // admin_general ya tiene acceso pleno. Un admin_cliente sí puede tener permisos
  // por empresa, pero solo en clientes que NO administra (en los suyos ya tiene todo).
  const destino = await datosCuenta(usuarioId);
  if (!destino) return res.status(404).json({ error: 'Usuario no encontrado' });
  if (destino.rol === 'admin_general') {
    return res.status(400).json({ error: 'Este usuario ya tiene acceso a todo; no necesita un permiso por empresa' });
  }
  if (destino.rol === 'admin_cliente' && destino.clientesAdmin.indexOf(await clienteDeEmpresa(empresaId)) >= 0) {
    return res.status(400).json({ error: 'Este usuario ya administra el cliente de esa empresa; no necesita un permiso por empresa' });
  }
  if (!(await puedeAdministrarEmpresa(sesion, empresaId))) {
    return res.status(403).json({ error: 'No podés asignar permisos sobre esta empresa' });
  }
  const nivelFinal = nivel || 'ver';
  // Un 'usuario' administrador de empresa puede delegar nivel='administrar' a
  // otro 'usuario' de la misma empresa que administra (co-administradores) —
  // puedeAdministrarEmpresa() ya validó arriba que esta empresa es una de las
  // que administra; no hace falta ningún techo adicional de nivel acá.
  // nivel='administrar' implica acceso a TODOS los campos y herramientas de la
  // empresa (docs/Roles y permisos.txt) — se ignoran restricciones parciales.
  const campoIdsFinal = nivelFinal === 'administrar' ? [] : (campoIds || []);
  // Solo herramientas que el cliente de la empresa tiene contratadas (025).
  const contratadas = await herramientasDeCliente(await clienteDeEmpresa(empresaId));
  const herramientasFinal = nivelFinal === 'administrar' ? []
    : (herramientas || []).filter(function (h) { return contratadas.indexOf(h) !== -1; });

  const bloqueo = await verificarLockPropio('permisos', usuarioId + '_' + empresaId, sesion);
  if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
  try {
    await pool.query(
      `INSERT INTO permisos (usuario_id, empresa_id, campo_ids, herramientas, nivel)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (usuario_id, empresa_id) DO UPDATE
         SET campo_ids=$3, herramientas=$4, nivel=$5`,
      [usuarioId, empresaId, campoIdsFinal, herramientasFinal, nivelFinal]
    );
    res.status(201).json({ usuarioId, empresaId, campoIds: campoIdsFinal, herramientas: herramientasFinal, nivel: nivelFinal });
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.delete('/api/permisos/:usuarioId/:empresaId', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (!(await puedeSobreUsuario(sesion, req.params.usuarioId))) {
    return res.status(403).json({ error: 'No podés modificar los permisos de este usuario' });
  }
  if (!(await puedeAdministrarEmpresa(sesion, req.params.empresaId))) {
    return res.status(403).json({ error: 'No podés modificar permisos sobre esta empresa' });
  }
  const bloqueo = await verificarLockPropio('permisos', req.params.usuarioId + '_' + req.params.empresaId, sesion);
  if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
  try {
    await pool.query(
      'DELETE FROM permisos WHERE usuario_id = $1 AND empresa_id = $2',
      [req.params.usuarioId, req.params.empresaId]
    );
    res.json({ status: 'ok' });
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers para tablas globales (columnas propias, no JSONB)
// ─────────────────────────────────────────────────────────────────────────────
async function _upsertGlobal(tabla, obj) {
  if (tabla === 'labores') {
    await pool.query(
      `INSERT INTO labores (id, nombre, unidad_labor, precio_ref, activo)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET nombre = $2, unidad_labor = $3, precio_ref = $4, activo = $5`,
      [obj.id, obj.nombre, obj.unidadLabor || null, obj.precioRef || 0, obj.activo !== false]
    );
  } else if (tabla === 'especies') {
    await pool.query(
      `INSERT INTO especies (id, nombre, sigla, activo)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET nombre = $2, sigla = $3, activo = $4`,
      [obj.id, obj.nombre, obj.sigla || null, obj.activo !== false]
    );
  } else if (tabla === 'unidades') {
    await pool.query(
      `INSERT INTO unidades (id, sigla, nombre, activo)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET sigla = $2, nombre = $3, activo = $4`,
      [obj.id, obj.sigla, obj.nombre || null, obj.activo !== false]
    );
  } else if (tabla === 'modos_accion') {
    await pool.query(
      `INSERT INTO modos_accion (id, sistema, codigo, descripcion, activo)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET sistema = $2, codigo = $3, descripcion = $4, activo = $5`,
      [obj.id, obj.sistema, obj.codigo, obj.descripcion || null, obj.activo !== false]
    );
  } else if (tabla === 'tipos_proveedor') {
    await pool.query(
      `INSERT INTO tipos_proveedor (id, nombre)
       VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET nombre = $2`,
      [obj.id, obj.nombre]
    );
  } else if (tabla === 'campanias') {
    await pool.query(
      `INSERT INTO campanias (id, nombre, orden, activa)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET nombre=$2, orden=$3, activa=$4`,
      [obj.id, obj.nombre, obj.orden || 0, obj.activa || false]
    );
  } else if (tabla === 'categorias_insumo') {
    await pool.query(
      `INSERT INTO categorias_insumo (id, codigo, label, base, fito, subcat, activo)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET codigo=$2, label=$3, base=$4, fito=$5, subcat=$6, activo=$7`,
      [obj.id, obj.codigo, obj.label, obj.base || false, obj.fito || false, obj.subcat || false, obj.activo !== false]
    );
  } else if (tabla === 'usos_actividad') {
    await pool.query(
      `INSERT INTO usos_actividad (id, codigo, label, color, activo)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET codigo=$2, label=$3, color=$4, activo=$5`,
      [obj.id, obj.codigo, obj.label, obj.color || null, obj.activo !== false]
    );
  } else if (tabla === 'tenencias') {
    await pool.query(
      `INSERT INTO tenencias (id, nombre, activo)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET nombre=$2, activo=$3`,
      [obj.id, obj.nombre, obj.activo !== false]
    );
  } else if (tabla === 'formulaciones') {
    await pool.query(
      `INSERT INTO formulaciones (id, codigo, descripcion, orden, activo)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET codigo=$2, descripcion=$3, orden=$4, activo=$5`,
      [obj.id, obj.codigo || null, obj.descripcion, obj.orden || 0, obj.activo !== false]
    );
  } else if (tabla === 'principios_activos') {
    await pool.query(
      `INSERT INTO principios_activos (id, nombre, eiq, uso, activo)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET nombre=$2, eiq=$3, uso=$4, activo=$5`,
      [obj.id, obj.nombre, obj.eiq != null ? obj.eiq : null, obj.uso || null, obj.activo !== false]
    );
  } else if (tabla === 'cultivos_default') {
    await pool.query(
      `INSERT INTO cultivos_default (id, sigla, nombre, es_cultivo, actividad, especie_id, graminea, default2da, activo)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE
         SET sigla=$2, nombre=$3, es_cultivo=$4, actividad=$5, especie_id=$6, graminea=$7, default2da=$8, activo=$9`,
      [obj.id, obj.sigla, obj.nombre, obj.esCultivo !== false, obj.actividad || null,
       obj.especieId || null, obj.graminea == null ? null : !!obj.graminea, !!obj.default2da, obj.activo !== false]
    );
  }
}

async function _deleteGlobal(tabla, id) {
  const tablas = ['labores','especies','unidades','modos_accion','tipos_proveedor','campanias',
                  'categorias_insumo','usos_actividad','tenencias','formulaciones','principios_activos',
                  'cultivos_default'];
  if (tablas.indexOf(tabla) < 0) throw new Error('Tabla no permitida: ' + tabla);
  await pool.query(`DELETE FROM ${tabla} WHERE id = $1`, [id]);
}

// ─────────────────────────────────────────────────────────────────────────────
// CRUD: /api/clientes  /api/empresas  /api/campos
// ─────────────────────────────────────────────────────────────────────────────

function cuitSoloDigitos(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }

// CUIT argentino: 11 dígitos + dígito verificador módulo 11.
function cuitValido(digitos) {
  if (!/^\d{11}$/.test(digitos)) return false;
  const mult = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let suma = 0;
  for (let i = 0; i < 10; i++) suma += parseInt(digitos.charAt(i), 10) * mult[i];
  let dv = 11 - (suma % 11);
  if (dv === 11) dv = 0; else if (dv === 10) dv = 9;
  return dv === parseInt(digitos.charAt(10), 10);
}

// Valida el CUIT nuevo solo si vino y cambió respecto al guardado — así no se
// bloquea la edición de un registro con un CUIT de seed/legacy inválido.
function errorCuitSiCambio(cuitNuevo, cuitOriginal) {
  if (!cuitNuevo) return null;
  const nuevo = cuitSoloDigitos(cuitNuevo);
  if (cuitOriginal && cuitSoloDigitos(cuitOriginal) === nuevo) return null;
  if (nuevo.length !== 11) return 'El CUIT debe tener 11 dígitos';
  if (!cuitValido(nuevo)) return 'El dígito verificador del CUIT no es válido';
  return null;
}

function emailValido(email) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email); }

// Devuelve el cliente_id de una empresa (para validar pertenencia).
async function clienteDeEmpresa(empresaId) {
  const r = await pool.query('SELECT cliente_id FROM empresas WHERE id = $1', [empresaId]);
  return r.rows.length ? r.rows[0].cliente_id : null;
}
// Devuelve el cliente_id de un campo (vía su empresa).
async function clienteDeCampo(campoId) {
  const r = await pool.query(
    'SELECT e.cliente_id FROM campos c JOIN empresas e ON e.id = c.empresa_id WHERE c.id = $1',
    [campoId]
  );
  return r.rows.length ? r.rows[0].cliente_id : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// DELEGACIÓN DE PERMISOS (ver docs/Roles y permisos.txt — fuente de verdad)
// - admin_general: sin techo, sobre cualquier cliente/empresa/usuario.
// - admin_cliente: acceso administrar sobre TODAS las empresas de su propio
//   cliente (sin necesidad de una fila propia en `permisos` — ver obtenerPermiso());
//   puede crear/gestionar 'usuario' y 'admin_cliente', nunca 'admin_general';
//   nunca toca un usuario admin_general; no ve ni asigna permisos fuera de su cliente.
// - usuario con nivel='administrar' en una empresa ("administrador de esa
//   Empresa"): puede crear/gestionar MÁS usuarios 'usuario' (nunca admin_cliente
//   ni admin_general) para esa empresa puntual, y solo asignarles nivel ver o
//   cargar (nunca administrar). Un 'usuario' sin ninguna fila nivel='administrar'
//   sigue sin acceso a esta pantalla ni a /api/usuarios ni a /api/permisos.
// ─────────────────────────────────────────────────────────────────────────────

// Empresas donde este usuario (rol 'usuario') tiene nivel='administrar' — lo
// habilita a delegar ver/cargar en esa empresa puntual (docs/Roles y permisos.txt).
async function empresasQueAdministraUsuario(usuarioId) {
  const r = await pool.query(
    `SELECT empresa_id AS "empresaId" FROM permisos WHERE usuario_id = $1 AND nivel = 'administrar'`,
    [usuarioId]
  );
  return r.rows.map(function (row) { return row.empresaId; });
}

// ¿Puede 'sesion' administrar permisos sobre esta empresa puntual?
// admin_general: siempre. Quien administra el cliente de la empresa: sí.
// Cualquiera con nivel='administrar' en esa empresa específica: sí.
async function puedeAdministrarEmpresa(sesion, empresaId) {
  if (sesion.rol === 'admin_general') return true;
  if (administraCliente(sesion, await clienteDeEmpresa(empresaId))) return true;
  return (await empresasQueAdministraUsuario(sesion.id)).indexOf(empresaId) >= 0;
}

// Solo admin_general crea/asigna admin_cliente o admin_general. Los demás
// (administrador de cliente o de empresa) solo crean/reasignan 'usuario'.
function puedeAsignarRol(sesion, rolDestino) {
  if (sesion.rol === 'admin_general') return true;
  return rolDestino === 'usuario';
}

// Clientes sobre los que esta sesión gestiona usuarios: los que administra
// (usuario_clientes) + los de las empresas donde tiene nivel 'administrar'.
async function clientesQueGestiona(sesion) {
  const out = clientesAdmin(sesion).slice();
  const r = await pool.query(
    `SELECT DISTINCT e.cliente_id FROM permisos p JOIN empresas e ON e.id = p.empresa_id
      WHERE p.usuario_id = $1 AND p.nivel = 'administrar'`,
    [sesion.id]
  );
  r.rows.forEach(function (x) { if (x.cliente_id && out.indexOf(x.cliente_id) < 0) out.push(x.cliente_id); });
  return out;
}

const SQL_USUARIO_COLS = `u.id, u.nombre, u.email, u.rol, u.cliente_id AS "clienteId", u.activo,
       u.herramientas_internas AS "herramientasInternas", u.usuario_interno AS "usuarioInterno",
       ARRAY(SELECT uc.cliente_id FROM usuario_clientes uc WHERE uc.usuario_id = u.id ORDER BY 1) AS "clientesAdmin",
       ARRAY(SELECT DISTINCT e.cliente_id FROM permisos p JOIN empresas e ON e.id = p.empresa_id
              WHERE p.usuario_id = u.id ORDER BY 1) AS "clientesPermisos"`;

// Clientes con los que trabaja una cuenta: el de la cuenta, los que administra
// y los de las empresas donde tiene permiso.
function clientesDeCuenta(u) {
  const out = [];
  [u.clienteId].concat(u.clientesAdmin || [], u.clientesPermisos || []).forEach(function (c) {
    if (c && out.indexOf(c) < 0) out.push(c);
  });
  return out;
}

// ¿Puede esta sesión gestionar la CUENTA (datos, rol, activo, borrado y sus
// permisos)? admin_general: siempre. Los demás: solo cuentas 'usuario' que no
// son personal de Puntal y que trabajan SOLO con clientes que gestiona. Una
// cuenta que trabaja con un cliente ajeno (o con varios, si no los gestiona a
// todos) queda en manos del admin_general — así un cliente no puede afectar el
// acceso que esa persona tiene en otro (decisión 2026-11-24). Nunca a sí mismo.
function cuentaGestionable(sesion, u, gestiona) {
  if (sesion.rol === 'admin_general') return true;
  if (!u || u.id === sesion.id) return false;
  if (u.rol !== 'usuario' || u.usuarioInterno) return false;
  const cs = clientesDeCuenta(u);
  return cs.length > 0 && cs.every(function (c) { return gestiona.indexOf(c) >= 0; });
}

async function datosCuenta(usuarioId) {
  const r = await pool.query(`SELECT ${SQL_USUARIO_COLS} FROM usuarios u WHERE u.id = $1`, [usuarioId]);
  return r.rows[0] || null;
}

async function puedeSobreUsuario(sesion, usuarioId) {
  if (sesion.rol === 'admin_general') return true;
  return cuentaGestionable(sesion, await datosCuenta(usuarioId), await clientesQueGestiona(sesion));
}

// Valida y normaliza la lista de clientes que administra una cuenta (solo la
// manda admin_general). Devuelve { ids } o { error }.
async function validarClientesAdmin(lista) {
  if (!Array.isArray(lista)) return { error: 'clientesAdmin tiene que ser una lista' };
  const ids = lista.map(String).filter(function (x, i, a) { return x && a.indexOf(x) === i; });
  if (!ids.length) return { ids };
  const r = await pool.query('SELECT id FROM clientes WHERE id = ANY($1::text[])', [ids]);
  if (r.rows.length !== ids.length) return { error: 'Alguno de los clientes no existe' };
  return { ids };
}

// Herramientas contratadas por el cliente (migración 025), como array.
const SQL_HERRAMIENTAS_CLIENTE =
  `ARRAY(SELECT ch.herramienta_id FROM cliente_herramientas ch WHERE ch.cliente_id = clientes.id ORDER BY 1) AS herramientas`;
// Valida la lista de herramientas contratadas que manda admin_general: solo
// herramientas propias asignables. Devuelve { ids } o { error }.
async function validarHerramientasCliente(lista) {
  if (!Array.isArray(lista)) return { error: 'herramientas tiene que ser una lista' };
  const ids = Array.from(new Set(lista.filter(function (x) { return typeof x === 'string' && x; })));
  if (!ids.length) return { ids: ids };
  const r = await pool.query(
    "SELECT id FROM herramientas WHERE id = ANY($1::text[]) AND tipo = 'propia' AND asignable = true", [ids]
  );
  if (r.rows.length !== ids.length) return { error: 'Alguna de las herramientas no existe o no se puede contratar' };
  return { ids: ids };
}
async function guardarHerramientasCliente(db, clienteId, ids) {
  await db.query('DELETE FROM cliente_herramientas WHERE cliente_id = $1', [clienteId]);
  if (ids.length) {
    await db.query(
      'INSERT INTO cliente_herramientas (cliente_id, herramienta_id) SELECT $1, unnest($2::text[])', [clienteId, ids]
    );
  }
}

app.get('/api/clientes', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol === 'usuario') return res.status(403).json({ error: 'Sin permiso' });
  try {
    // Acá solo llegan admin_general o admin_cliente ('usuario' está bloqueado
    // arriba). admin_cliente ve su propio cliente completo, sin depender de
    // ninguna fila en `permisos` (no la necesita, ver obtenerPermiso()).
    const q = sesion.rol === 'admin_general'
      ? pool.query(`SELECT id, nombre, email, telefono, nombre_contacto AS "nombreContacto",
                           razon_social AS "razonSocial", cuit, direccion,
                           factura_centralizada AS "facturaCentralizada",
                           activo, fecha_alta AS "fechaAlta", ${SQL_HERRAMIENTAS_CLIENTE} FROM clientes ORDER BY nombre`)
      : pool.query(
          `SELECT id, nombre, email, telefono, nombre_contacto AS "nombreContacto",
                  razon_social AS "razonSocial", cuit, direccion,
                  factura_centralizada AS "facturaCentralizada",
                  activo, fecha_alta AS "fechaAlta", ${SQL_HERRAMIENTAS_CLIENTE}
             FROM clientes WHERE id = ANY($1::text[]) ORDER BY nombre`,
          [clientesAdmin(sesion)]
        );
    res.json((await q).rows);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.post('/api/clientes', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  // Solo admin_general puede crear clientes nuevos
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });
  const c = req.body;
  if (!c.id || !c.nombre) return res.status(400).json({ error: 'Faltan id o nombre' });
  const errCuit = errorCuitSiCambio(c.cuit, null);
  if (errCuit) return res.status(400).json({ error: errCuit });
  if (c.email && !emailValido(c.email)) return res.status(400).json({ error: 'El email no tiene un formato válido' });
  // Herramientas contratadas (migración 025). Si no viene la lista, el cliente
  // queda sin herramientas (o conserva las que tenía, si ya existía).
  let herrCli = null;
  if (c.herramientas !== undefined) {
    herrCli = await validarHerramientasCliente(c.herramientas);
    if (herrCli.error) return res.status(400).json({ error: herrCli.error });
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(
      `INSERT INTO clientes (id, nombre, email, telefono, nombre_contacto, razon_social, cuit,
                             direccion, factura_centralizada, activo, fecha_alta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE
         SET nombre=$2, email=$3, telefono=$4, nombre_contacto=$5, razon_social=$6,
             cuit=$7, direccion=$8, factura_centralizada=$9, activo=$10`,
      [c.id, c.nombre, c.email||null, c.telefono||null, c.nombreContacto||null,
       c.razonSocial||null, c.cuit||null, c.direccion||null,
       c.facturaCentralizada !== false, c.activo !== false,
       c.fechaAlta || new Date().toISOString().slice(0,10)]
    );
    if (herrCli) await guardarHerramientasCliente(db, c.id, herrCli.ids);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    db.release();
    const msg = uniqueViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    return res.status(500).json({ error: 'Error interno del servidor' });
  }
  db.release();
  res.status(201).json(Object.assign({}, c, { herramientas: herrCli ? herrCli.ids : await herramientasDeCliente(c.id) }));
});

app.put('/api/clientes/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol === 'usuario') return res.status(403).json({ error: 'Sin permiso' });
  // admin_cliente solo edita los clientes que administra
  if (!administraCliente(sesion, req.params.id))
    return res.status(403).json({ error: 'Sin permiso sobre este cliente' });
  const bloqueoC = await verificarLockPropio('clientes', req.params.id, sesion);
  if (bloqueoC) return res.status(409).json({ error: 'Lo está editando ' + bloqueoC.usuarioNombre });
  const c = { ...req.body, id: req.params.id };
  if (c.email && !emailValido(c.email)) return res.status(400).json({ error: 'El email no tiene un formato válido' });
  try {
    const actual = await pool.query('SELECT cuit FROM clientes WHERE id = $1', [req.params.id]);
    const errCuit = errorCuitSiCambio(c.cuit, actual.rows[0] ? actual.rows[0].cuit : null);
    if (errCuit) return res.status(400).json({ error: errCuit });
    // Herramientas contratadas: solo las cambia admin_general (es lo que Puntal
    // le vende al cliente). Si las manda un admin_cliente, se ignoran.
    let herrCli = null;
    if (sesion.rol === 'admin_general' && c.herramientas !== undefined) {
      herrCli = await validarHerramientasCliente(c.herramientas);
      if (herrCli.error) return res.status(400).json({ error: herrCli.error });
    }
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await db.query(
        `UPDATE clientes SET nombre=$2, email=$3, telefono=$4, nombre_contacto=$5,
            razon_social=$6, cuit=$7, direccion=$8, factura_centralizada=$9, activo=$10
         WHERE id=$1`,
        [c.id, c.nombre, c.email||null, c.telefono||null, c.nombreContacto||null,
         c.razonSocial||null, c.cuit||null, c.direccion||null,
         c.facturaCentralizada !== false, c.activo !== false]
      );
      if (herrCli) await guardarHerramientasCliente(db, c.id, herrCli.ids);
      await db.query('COMMIT');
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { db.release(); }
    res.json(Object.assign({}, c, { herramientas: await herramientasDeCliente(c.id) }));
  } catch (err) {
    const msg = uniqueViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/clientes/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });
  const bloqueo = await verificarLockPropio('clientes', req.params.id, sesion);
  if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
  try {
    await pool.query('DELETE FROM clientes WHERE id=$1', [req.params.id]);
    res.json({ status: 'ok' });
  } catch (err) {
    const msg = fkViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    console.error('DELETE /api/clientes/:id error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Herramientas contratadas por el cliente de la empresa (migración 025): las
// únicas que se pueden asignar en un permiso de esa empresa.
const SQL_HERRAMIENTAS_EMPRESA =
  `ARRAY(SELECT ch.herramienta_id FROM cliente_herramientas ch WHERE ch.cliente_id = e.cliente_id ORDER BY 1) AS "herramientasCliente"`;
app.get('/api/empresas', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  try {
    // admin_general: todas. admin_cliente: todas las de su propio cliente (no
    // depende de ninguna fila en `permisos`). usuario: solo donde tiene permiso.
    const q = sesion.rol === 'admin_general'
      ? pool.query(`SELECT e.id, e.cliente_id AS "clienteId", e.razon_social AS "razonSocial", e.cuit,
                           e.condicion_iva AS "condicionIVA", e.direccion, e.activo,
                           ${SQL_HERRAMIENTAS_EMPRESA} FROM empresas e ORDER BY e.razon_social`)
      : pool.query(
          // Las de los clientes que administra + las que tiene por permiso propio.
          `SELECT e.id, e.cliente_id AS "clienteId", e.razon_social AS "razonSocial", e.cuit,
                  e.condicion_iva AS "condicionIVA", e.direccion, e.activo,
                  ${SQL_HERRAMIENTAS_EMPRESA}
             FROM empresas e
            WHERE e.cliente_id = ANY($2::text[])
               OR EXISTS (SELECT 1 FROM permisos p WHERE p.empresa_id = e.id AND p.usuario_id = $1)
            ORDER BY e.razon_social`,
          [sesion.id, clientesAdmin(sesion)]
        );
    res.json((await q).rows);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Siembra el catálogo default de cultivos/usos del suelo (tabla global
// cultivos_default, editable en Maestros por admin_general) para una empresa
// recién creada — no rompe el alta si falla (empresa igual queda creada).
async function sembrarCultivosDefault(empresaId) {
  const r = await pool.query(
    `SELECT id, sigla, nombre, es_cultivo AS "esCultivo", actividad,
            especie_id AS "especieId", graminea, default2da
       FROM cultivos_default WHERE activo = true`
  );
  for (const c of r.rows) {
    const datos = {
      id: 'ta_' + empresaId + '_' + c.id, empresaId, nombre: c.nombre, sigla: c.sigla,
      esCultivo: c.esCultivo, actividad: c.actividad, especieId: c.especieId,
      graminea: c.graminea, default2da: c.default2da, activo: true,
    };
    await pool.query(
      `INSERT INTO tipos_actividad (id, empresa_id, datos) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (id, empresa_id) DO NOTHING`,
      [datos.id, empresaId, JSON.stringify(datos)]
    );
  }
}

app.post('/api/empresas', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol === 'usuario') return res.status(403).json({ error: 'Sin permiso' });
  const e = req.body;
  if (!e.id || !e.razonSocial || !e.clienteId) return res.status(400).json({ error: 'Faltan campos obligatorios' });
  if (!administraCliente(sesion, e.clienteId))
    return res.status(403).json({ error: 'Sin permiso sobre ese cliente' });
  const errCuit = errorCuitSiCambio(e.cuit, null);
  if (errCuit) return res.status(400).json({ error: errCuit });
  try {
    await pool.query(
      `INSERT INTO empresas (id, cliente_id, razon_social, cuit, condicion_iva, direccion, activo)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE
         SET cliente_id=$2, razon_social=$3, cuit=$4, condicion_iva=$5, direccion=$6, activo=$7`,
      [e.id, e.clienteId, e.razonSocial, e.cuit||null, e.condicionIVA||null,
       e.direccion||null, e.activo !== false]
    );
    try {
      await sembrarCultivosDefault(e.id);
    } catch (errSeed) {
      console.error('Error sembrando cultivos default para empresa nueva:', errSeed);
    }
    res.status(201).json(e);
  } catch (err) {
    const msg = uniqueViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.put('/api/empresas/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol === 'usuario') return res.status(403).json({ error: 'Sin permiso' });
  const e = { ...req.body, id: req.params.id };
  try {
    if (!administraCliente(sesion, await clienteDeEmpresa(req.params.id))) {
      return res.status(403).json({ error: 'Sin permiso sobre esa empresa' });
    }
    const bloqueo = await verificarLockPropio('empresas', req.params.id, sesion);
    if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
    const actual = await pool.query('SELECT cuit FROM empresas WHERE id = $1', [req.params.id]);
    const errCuit = errorCuitSiCambio(e.cuit, actual.rows[0] ? actual.rows[0].cuit : null);
    if (errCuit) return res.status(400).json({ error: errCuit });
    await pool.query(
      `UPDATE empresas SET razon_social=$2, cuit=$3, condicion_iva=$4, direccion=$5, activo=$6
       WHERE id=$1`,
      [e.id, e.razonSocial, e.cuit||null, e.condicionIVA||null, e.direccion||null, e.activo !== false]
    );
    res.json(e);
  } catch (err) {
    const msg = uniqueViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/empresas/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol === 'usuario') return res.status(403).json({ error: 'Sin permiso' });
  try {
    if (!administraCliente(sesion, await clienteDeEmpresa(req.params.id))) {
      return res.status(403).json({ error: 'Sin permiso sobre esa empresa' });
    }
    const bloqueo = await verificarLockPropio('empresas', req.params.id, sesion);
    if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
    await pool.query('DELETE FROM empresas WHERE id=$1', [req.params.id]);
    res.json({ status: 'ok' });
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// MAPA DE LOTES (KML/KMZ cargado en el Plan de Uso del Suelo)
// Reemplaza el mapa de UN campo entero: los lotes del campo que no vienen en el
// pedido quedan sin mapa. lote.geo = [{id, nombre, ha, ring:[[lat,lng],…]}]; un
// polígono puede estar en varios lotes (mismo id) y un lote tener varios.
// Mismo permiso que editar lotes en el Plan de Uso, más el campo habilitado.
// ─────────────────────────────────────────────────────────────────────────────
function normalizarGeoLote(geo) {
  if (geo == null) return null;
  if (!Array.isArray(geo)) throw new Error('geo inválido');
  const out = [];
  for (const g of geo) {
    if (!g || !Array.isArray(g.ring) || g.ring.length < 3) throw new Error('polígono inválido');
    const ring = g.ring.map(p => {
      const lat = Number(p && p[0]), lng = Number(p && p[1]);
      if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new Error('coordenada inválida');
      return [lat, lng];
    });
    out.push({ id: String(g.id || '').slice(0, 120), nombre: String(g.nombre || '').slice(0, 200),
               ha: isFinite(Number(g.ha)) ? Number(g.ha) : null, ring });
  }
  return out.length ? out : null;
}

app.put('/api/lotes-geo', async (req, res) => {
  const b = req.body || {};
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!b.empresaId || !b.campoId) return res.status(400).json({ error: 'Falta empresaId o campoId' });
    if (!Array.isArray(b.lotes)) return res.status(400).json({ error: 'Falta la lista de lotes' });
    const permiso = await obtenerPermiso(req, b.empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEscribirMaestroEmpresa(sesion, permiso)) return res.status(403).json({ error: 'Tu usuario es de solo lectura: no puede cargar mapas' });
    const campoIds = permiso.campoIds || [];
    if (campoIds.length && campoIds.indexOf(b.campoId) === -1) return res.status(403).json({ error: 'No tenés habilitado ese campo' });
    const campo = await client.query('SELECT 1 FROM campos WHERE id=$1 AND empresa_id=$2', [b.campoId, b.empresaId]);
    if (!campo.rows.length) return res.status(400).json({ error: 'El campo no es de esta empresa' });

    const lotes = [];
    try {
      for (const l of b.lotes) lotes.push({ id: String(l && l.id || ''), geo: normalizarGeoLote(l && l.geo) });
    } catch (e) {
      return res.status(400).json({ error: 'El mapa tiene un polígono inválido' });
    }

    await client.query('BEGIN');
    await client.query('UPDATE lotes SET geo=NULL WHERE empresa_id=$1 AND campo_id=$2', [b.empresaId, b.campoId]);
    let conMapa = 0;
    for (const l of lotes) {
      if (!l.geo) continue;
      const r = await client.query('UPDATE lotes SET geo=$3 WHERE id=$1 AND empresa_id=$2 AND campo_id=$4',
        [l.id, b.empresaId, JSON.stringify(l.geo), b.campoId]);
      if (r.rowCount !== 1) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Un lote del mapa no pertenece a ese campo. Recargá la página y probá de nuevo.' });
      }
      conMapa++;
    }
    await client.query('COMMIT');
    res.json({ status: 'ok', lotesConMapa: conMapa });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) {}
    console.error('PUT /api/lotes-geo error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

app.get('/api/campos', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  try {
    const empresaId = req.query.empresaId;
    let q;
    if (empresaId) {
      const permiso = await obtenerPermiso(req, empresaId);
      if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
      const campoIds = permiso.campoIds || [];
      q = campoIds.length > 0
        ? pool.query(
            `SELECT id, empresa_id AS "empresaId", nombre, localidad, partido, provincia,
                    ha_totales AS "haTotales" FROM campos WHERE empresa_id = $1 AND id = ANY($2::text[]) ORDER BY nombre`,
            [empresaId, campoIds]
          )
        : pool.query(
            `SELECT id, empresa_id AS "empresaId", nombre, localidad, partido, provincia,
                    ha_totales AS "haTotales" FROM campos WHERE empresa_id = $1 ORDER BY nombre`,
            [empresaId]
          );
    } else if (sesion.rol === 'admin_general') {
      q = pool.query(`SELECT id, empresa_id AS "empresaId", nombre, localidad, partido, provincia,
                             ha_totales AS "haTotales" FROM campos ORDER BY nombre`);
    } else if (sesion.rol === 'admin_cliente') {
      // Todos los campos de los clientes que administra (sin depender de
      // `permisos`) + los habilitados por permiso en empresas de otros clientes.
      q = pool.query(
        `SELECT DISTINCT c.id, c.empresa_id AS "empresaId", c.nombre, c.localidad,
                c.partido, c.provincia, c.ha_totales AS "haTotales"
           FROM campos c
           JOIN empresas e ON e.id = c.empresa_id
          WHERE e.cliente_id = ANY($1::text[])
             OR EXISTS (SELECT 1 FROM permisos p WHERE p.empresa_id = c.empresa_id AND p.usuario_id = $2
                          AND (p.campo_ids = '{}' OR c.id = ANY(p.campo_ids)))
          ORDER BY c.nombre`,
        [clientesAdmin(sesion), sesion.id]
      );
    } else {
      q = pool.query(
        `SELECT DISTINCT c.id, c.empresa_id AS "empresaId", c.nombre, c.localidad,
                c.partido, c.provincia, c.ha_totales AS "haTotales"
           FROM campos c
           JOIN permisos p ON p.empresa_id = c.empresa_id
          WHERE p.usuario_id = $1 ORDER BY c.nombre`,
        [sesion.id]
      );
    }
    res.json((await q).rows);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.post('/api/campos', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol === 'usuario') return res.status(403).json({ error: 'Sin permiso' });
  const k = req.body;
  if (!k.id || !k.nombre || !k.empresaId) return res.status(400).json({ error: 'Faltan campos obligatorios' });
  if (k.haTotales != null && Number(k.haTotales) < 0) return res.status(400).json({ error: 'Las hectáreas totales no pueden ser negativas' });
  try {
    if (!administraCliente(sesion, await clienteDeEmpresa(k.empresaId))) {
      return res.status(403).json({ error: 'Sin permiso sobre esa empresa' });
    }
    await pool.query(
      `INSERT INTO campos (id, empresa_id, nombre, localidad, partido, provincia, ha_totales)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE
         SET nombre=$3, localidad=$4, partido=$5, provincia=$6, ha_totales=$7`,
      [k.id, k.empresaId, k.nombre, k.localidad||null, k.partido||null,
       k.provincia||null, k.haTotales != null ? k.haTotales : null]
    );
    res.status(201).json(k);
  } catch (err) {
    const msg = uniqueViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.put('/api/campos/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol === 'usuario') return res.status(403).json({ error: 'Sin permiso' });
  const k = { ...req.body, id: req.params.id };
  if (k.haTotales != null && Number(k.haTotales) < 0) return res.status(400).json({ error: 'Las hectáreas totales no pueden ser negativas' });
  try {
    if (!administraCliente(sesion, await clienteDeCampo(req.params.id))) {
      return res.status(403).json({ error: 'Sin permiso sobre ese campo' });
    }
    const bloqueo = await verificarLockPropio('campos', req.params.id, sesion);
    if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
    await pool.query(
      `UPDATE campos SET nombre=$2, localidad=$3, partido=$4, provincia=$5, ha_totales=$6
       WHERE id=$1`,
      [k.id, k.nombre, k.localidad||null, k.partido||null, k.provincia||null, k.haTotales != null ? k.haTotales : null]
    );
    res.json(k);
  } catch (err) {
    const msg = uniqueViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/campos/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol === 'usuario') return res.status(403).json({ error: 'Sin permiso' });
  try {
    if (!administraCliente(sesion, await clienteDeCampo(req.params.id))) {
      return res.status(403).json({ error: 'Sin permiso sobre ese campo' });
    }
    const bloqueo = await verificarLockPropio('campos', req.params.id, sesion);
    if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
    await pool.query('DELETE FROM campos WHERE id=$1', [req.params.id]);
    res.json({ status: 'ok' });
  } catch (err) {
    const msg = fkViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// cargar_datos.html — Carga masiva desde Excel (Fase 1: Plan de Uso del Suelo).
// Reemplazo TOTAL de lotes y actividades de la empresa (fidelidad al
// comportamiento original del cliente: no es incremental). Solo
// admin_general/admin_cliente, sin chequear nivel de permiso (decisión del
// cliente). Transaccional: si falla cualquier paso, no queda nada a medio
// reemplazar. Queda auditado en cargas_excel.
// ─────────────────────────────────────────────────────────────────────────────
// '25-26', '25/26', '2025/2026', ' 25 / 26 ' -> '25/26'. Lo que no tenga esa
// forma se compara tal cual (minúsculas, sin espacios en los bordes).
function normalizarNombreCampania(s) {
  const t = String(s || '').trim().toLowerCase();
  const m = t.match(/^(?:camp_)?(\d{2}|\d{4})\s*[-\/_ ]?\s*(\d{2}|\d{4})$/);
  return m ? m[1].slice(-2) + '/' + m[2].slice(-2) : t;
}

// ─────────────────────────────────────────────────────────────────────────────
// Carga del Plan de Uso: lotes que dejan de existir.
// La carga borra y recrea todos los lotes de la empresa. Un lote del Excel con
// el mismo campo y nombre que uno existente CONSERVA SU ID, así sus OT y
// pastoreos siguen enganchados. Los lotes existentes que no siguen (renombrados
// o que no están en el plan nuevo) y tienen OT o pastoreos se muestran en la
// Revisión y quien carga decide, caso por caso, qué hacer (decisión del
// cliente, 2026-11-12). Sin decisión para todos, la carga no se hace.
// ─────────────────────────────────────────────────────────────────────────────
function _nomLote(s) { return String(s || '').trim().toLowerCase(); }
function _dedupNombresLotes(lotes) {
  const vistos = {};
  for (const l of lotes) {
    const k = _nomLote(l.nombre);
    if (!k) continue;
    vistos[k] = (vistos[k] || 0) + 1;
    if (vistos[k] > 1) l.nombre = String(l.nombre || '').trim() + ' (' + vistos[k] + ')';
  }
}
async function _resolverLotesPlan(db, empresaId, campos, lotes) {
  const exC = await db.query('SELECT id, lower(trim(nombre)) AS nom FROM campos WHERE empresa_id=$1', [empresaId]);
  const campoPorNom = {};
  for (const r of exC.rows) campoPorNom[r.nom] = r.id;
  const campoIdMap = {};
  for (const c of campos) campoIdMap[c.id] = campoPorNom[_nomLote(c.nombre || c.id)] || c.id;
  const exL = await db.query(
    `SELECT l.id, l.campo_id, l.nombre, c.nombre AS campo
       FROM lotes l LEFT JOIN campos c ON c.id = l.campo_id WHERE l.empresa_id = $1`, [empresaId]);
  const porId = {}, porNom = {};
  for (const r of exL.rows) { porId[r.id] = r; porNom[(r.campo_id || '') + '|' + _nomLote(r.nombre)] = r; }
  const loteIdMap = {}, quedan = new Set();
  for (const l of lotes) if (porId[l.id]) quedan.add(l.id);
  for (const l of lotes) {
    if (porId[l.id]) continue;
    const campoReal = (l.campoId && campoIdMap[l.campoId]) || l.campoId || '';
    const ex = porNom[campoReal + '|' + _nomLote(l.nombre)];
    if (ex && !quedan.has(ex.id)) { loteIdMap[l.id] = ex.id; quedan.add(ex.id); }
  }
  return { campoIdMap, loteIdMap, salen: exL.rows.filter(r => !quedan.has(r.id)) };
}
function _fechaAr(d) {
  if (!d) return '';
  const s = d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
  return s.slice(8, 10) + '/' + s.slice(5, 7) + '/' + s.slice(0, 4);
}
// conRegistro: la misma carga trae Labores e Insumos, que reemplaza todas las
// OT; ahí las OT no se preguntan.
async function _casosPlan(db, empresaId, salen, conRegistro) {
  const ids = salen.map(r => r.id);
  const casos = [], info = [];
  if (!ids.length) return { casos, info };
  const nomLote = {};
  for (const r of salen) nomLote[r.id] = (r.campo ? r.campo + ' · ' : '') + r.nombre;

  if (!conRegistro) {
    const cierre = (await db.query('SELECT max(fecha) AS f FROM cierres_stock WHERE empresa_id=$1', [empresaId])).rows[0].f;
    const ds = await db.query(
      `SELECT d.trabajo_id, d.id, d.lote_id, d.estado_lote, d.fecha_aplic_real, o.id AS ot_id, o.num, lb.nombre AS labor,
              (SELECT count(*)::int FROM ot_destinos d2 JOIN ot_trabajos t2 ON t2.id = d2.trabajo_id AND t2.empresa_id = d2.empresa_id
                WHERE t2.ot_id = o.id AND t2.empresa_id = o.empresa_id AND (d2.lote_id IS NULL OR NOT (d2.lote_id = ANY($2::text[])))) AS otros,
              EXISTS (SELECT 1 FROM comprobantes c JOIN ot_trabajos t3 ON t3.id = c.ref_ot_trabajo AND t3.empresa_id = c.empresa_id
                       WHERE t3.ot_id = o.id AND c.empresa_id = o.empresa_id) AS ot_con_consumos,
              (SELECT count(*)::int FROM movimientos m WHERE m.empresa_id = d.empresa_id AND m.ref_destino_id = d.id) AS n_cons,
              (SELECT max(c.fecha) FROM movimientos m JOIN comprobantes c ON c.id = m.comprobante_id AND c.empresa_id = m.empresa_id
                WHERE m.empresa_id = d.empresa_id AND m.ref_destino_id = d.id) AS f_cons
         FROM ot_destinos d
         JOIN ot_trabajos t ON t.id = d.trabajo_id AND t.empresa_id = d.empresa_id
         JOIN ordenes_trabajo o ON o.id = t.ot_id AND o.empresa_id = t.empresa_id
         LEFT JOIN labores lb ON lb.id = t.labor_id
        WHERE d.empresa_id = $1 AND d.lote_id = ANY($2::text[])
        ORDER BY o.num, t.orden, d.orden`, [empresaId, ids]);
    for (const d of ds.rows) {
      const base = { id: 'otd:' + d.trabajo_id + ':' + d.id, loteId: d.lote_id, lote: nomLote[d.lote_id],
                     otId: d.ot_id, trabajoId: d.trabajo_id, destinoId: d.id };
      const desc = 'OT ' + Number(d.num) + (d.labor ? ' · ' + d.labor : '');
      if (d.estado_lote === 'Aplicado' && d.n_cons > 0) {
        const bloqueado = cierre && d.f_cons && new Date(d.f_cons) <= new Date(cierre);
        casos.push(Object.assign(base, {
          tipo: 'ot_aplicado', detalle: desc + ' · aplicada' + (d.fecha_aplic_real ? ' el ' + _fechaAr(d.fecha_aplic_real) : '') + ' · ' + d.n_cons + ' consumo(s) de stock',
          opciones: [
            { v: 'borrar_con_consumos', t: 'Borrar el lote y sus consumos (el stock vuelve atrás)',
              disabled: !!bloqueado, motivo: bloqueado ? 'tiene consumos anteriores al cierre de stock del ' + _fechaAr(cierre) : '' },
            { v: 'borrar_sin_consumos', t: 'Borrar el lote y dejar los consumos (el stock no cambia; el consumo queda sin OT)' },
          ] }));
      } else {
        const sinOtros = d.otros === 0;
        const opciones = [{ v: 'sacar', t: sinOtros ? 'Borrar la OT (no le quedan otros lotes)' : 'Sacar solo este lote de la OT' }];
        if (!sinOtros) opciones.push({ v: 'borrar_ot', t: 'Borrar la OT entera', disabled: d.ot_con_consumos,
          motivo: d.ot_con_consumos ? 'la OT tiene aplicaciones con consumos de stock' : '' });
        casos.push(Object.assign(base, {
          tipo: 'ot_pendiente',
          detalle: desc + (d.estado_lote === 'Aplicado' ? ' · aplicada, sin consumos registrados' : ' · pendiente'),
          opciones }));
      }
    }
  }

  const ps = await db.query(
    `SELECT p.id, p.num, p.lote_id, p.lote_ids, cp.nombre AS campania,
            (SELECT min(m.fecha) FROM pastoreo_movimientos m WHERE m.pastoreo_id = p.id AND m.empresa_id = p.empresa_id) AS inicio
       FROM pastoreos p LEFT JOIN campanias cp ON cp.id = p.campania_id
      WHERE p.empresa_id = $1 AND (p.lote_id = ANY($2::text[]) OR p.lote_ids && $2::text[])
      ORDER BY p.lote_id, p.num`, [empresaId, ids]);
  const saleSet = new Set(ids);
  for (const p of ps.rows) {
    const todos = (p.lote_ids && p.lote_ids.length) ? p.lote_ids : [p.lote_id];
    const quedan = todos.filter(x => !saleSet.has(x));
    const afectados = todos.filter(x => saleSet.has(x));
    const detalle = 'Pastoreo ' + (p.num != null ? 'N.º ' + p.num : '') + (p.campania ? ' · campaña ' + p.campania : '') +
      (p.inicio ? ' · desde el ' + _fechaAr(p.inicio) : '') + (todos.length > 1 ? ' · grupo de ' + todos.length + ' lotes' : '');
    const opciones = quedan.length
      ? [{ v: 'sacar', t: 'Sacar ' + (afectados.length > 1 ? 'estos lotes' : 'este lote') + ' del grupo' }, { v: 'borrar', t: 'Borrar el pastoreo entero' }]
      : [{ v: 'borrar', t: 'Borrar el pastoreo' }];
    casos.push({ id: 'past:' + p.id, tipo: quedan.length ? 'past_grupo' : 'past_solo', pastoreoId: p.id,
      loteId: afectados[0], lote: afectados.map(x => nomLote[x]).join(', '), detalle, opciones, quedan });
  }

  const sup = await db.query('SELECT count(*)::int AS n FROM pastoreo_superficie WHERE empresa_id=$1 AND lote_id = ANY($2::text[])', [empresaId, ids]);
  const rec = await db.query('SELECT count(*)::int AS n FROM pastoreo_recurso WHERE empresa_id=$1 AND lote_id = ANY($2::text[])', [empresaId, ids]);
  if (sup.rows[0].n) info.push('Se borran ' + sup.rows[0].n + ' corrección(es) de superficie ganadera de lotes que no siguen.');
  if (rec.rows[0].n) info.push('Se borran ' + rec.rows[0].n + ' corrección(es) de recurso forrajero de lotes que no siguen.');
  return { casos, info };
}
function _decisionesFaltantes(casos, decisiones) {
  return casos.filter(c => {
    const op = c.opciones.find(o => o.v === (decisiones || {})[c.id]);
    return !op || op.disabled;
  });
}
async function _aplicarDecisionesPlan(db, empresaId, casos, decisiones, salenIds) {
  const dec = c => decisiones[c.id];
  const otsBorrar = new Set(casos.filter(c => c.tipo.indexOf('ot_') === 0 && dec(c) === 'borrar_ot').map(c => c.otId));
  for (const otId of otsBorrar) {
    await db.query('DELETE FROM ordenes_trabajo WHERE id=$1 AND empresa_id=$2', [otId, empresaId]);
  }
  const trabajos = new Set(), ots = new Set();
  for (const c of casos) {
    if (c.tipo.indexOf('ot_') !== 0 || otsBorrar.has(c.otId)) continue;
    if (dec(c) === 'borrar_con_consumos') {
      const m = await db.query('DELETE FROM movimientos WHERE empresa_id=$1 AND ref_destino_id=$2 RETURNING comprobante_id', [empresaId, c.destinoId]);
      const comps = Array.from(new Set(m.rows.map(r => r.comprobante_id)));
      if (comps.length) {
        await db.query(
          `DELETE FROM comprobantes c WHERE c.empresa_id=$1 AND c.id = ANY($2::text[])
              AND NOT EXISTS (SELECT 1 FROM movimientos m WHERE m.comprobante_id = c.id AND m.empresa_id = c.empresa_id)`,
          [empresaId, comps]);
      }
    } else if (dec(c) === 'borrar_sin_consumos') {
      await db.query('UPDATE movimientos SET ref_destino_id = NULL WHERE empresa_id=$1 AND ref_destino_id=$2', [empresaId, c.destinoId]);
    }
    await db.query('DELETE FROM ot_destinos WHERE trabajo_id=$1 AND empresa_id=$2 AND id=$3', [c.trabajoId, empresaId, c.destinoId]);
    trabajos.add(c.trabajoId); ots.add(c.otId);
  }
  // Labores que quedaron sin lotes: se borran (sus consumos, si quedaron, pasan a "sin OT").
  for (const trId of trabajos) {
    const n = await db.query('SELECT 1 FROM ot_destinos WHERE trabajo_id=$1 AND empresa_id=$2 LIMIT 1', [trId, empresaId]);
    if (n.rows.length) continue;
    await db.query('UPDATE comprobantes SET ref_ot_trabajo = NULL, ref_ot_num = NULL WHERE empresa_id=$1 AND ref_ot_trabajo=$2', [empresaId, trId]);
    await db.query('DELETE FROM ot_trabajos WHERE id=$1 AND empresa_id=$2', [trId, empresaId]);
  }
  // OT sin labores: se borran; las demás recalculan el estado (misma regla que el tablero).
  for (const otId of ots) {
    const r = await db.query(
      `SELECT count(DISTINCT t.id)::int AS ntr, count(d.id)::int AS nd,
              count(d.id) FILTER (WHERE d.estado_lote = 'Aplicado')::int AS apl
         FROM ot_trabajos t LEFT JOIN ot_destinos d ON d.trabajo_id = t.id AND d.empresa_id = t.empresa_id
        WHERE t.ot_id=$1 AND t.empresa_id=$2`, [otId, empresaId]);
    const x = r.rows[0];
    if (!x.ntr) { await db.query('DELETE FROM ordenes_trabajo WHERE id=$1 AND empresa_id=$2', [otId, empresaId]); continue; }
    const estado = x.apl === 0 ? 'Pendiente' : x.apl === x.nd ? 'Aplicada' : 'Parcial';
    await db.query(`UPDATE ordenes_trabajo SET estado=$3 WHERE id=$1 AND empresa_id=$2 AND estado <> 'Cancelada'`, [otId, empresaId, estado]);
  }
  for (const c of casos) {
    if (c.tipo.indexOf('past_') !== 0) continue;
    if (dec(c) === 'borrar') {
      await db.query('DELETE FROM pastoreos WHERE id=$1 AND empresa_id=$2', [c.pastoreoId, empresaId]);
    } else {
      const principal = c.quedan[0];
      const campo = (await db.query('SELECT campo_id FROM lotes WHERE id=$1', [principal])).rows[0];
      await db.query(
        `UPDATE pastoreos SET lote_id = CASE WHEN lote_id = ANY($3::text[]) THEN lote_id ELSE $4 END,
                lote_ids = $5, campo_id = CASE WHEN lote_id = ANY($3::text[]) THEN campo_id ELSE $6 END, actualizado = now()
          WHERE id=$1 AND empresa_id=$2`,
        [c.pastoreoId, empresaId, c.quedan, principal, c.quedan.length > 1 ? c.quedan : null, campo ? campo.campo_id : null]);
    }
  }
  await db.query('DELETE FROM pastoreo_superficie WHERE empresa_id=$1 AND lote_id = ANY($2::text[])', [empresaId, salenIds]);
  await db.query('DELETE FROM pastoreo_recurso    WHERE empresa_id=$1 AND lote_id = ANY($2::text[])', [empresaId, salenIds]);
}

// Vista previa para la Revisión: qué lotes con historia no siguen y qué se puede hacer.
app.post('/api/carga-excel/plan/impacto', async (req, res) => {
  try {
    const b = req.body || {};
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (sesion.rol !== 'admin_general' && sesion.rol !== 'admin_cliente') {
      return res.status(403).json({ error: 'La carga masiva desde Excel la hace un administrador' });
    }
    if (!b.empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    if (!(await obtenerPermiso(req, b.empresaId))) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    const lotes = (b.lotes || []).map(l => ({ ...l }));
    _dedupNombresLotes(lotes);
    const r = await _resolverLotesPlan(pool, b.empresaId, b.campos || [], lotes);
    const { casos, info } = await _casosPlan(pool, b.empresaId, r.salen, !!b.conRegistro);
    const avisoFito = await fitoAvisoPlan(pool, b.empresaId, r.salen.map(x => x.id));
    if (avisoFito) info.push(avisoFito);
    res.json({ casos, info, conservados: Object.keys(r.loteIdMap).length });
  } catch (err) {
    console.error('/api/carga-excel/plan/impacto POST error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/carga-excel/plan', async (req, res) => {
  const b = req.body || {};
  const empresaId = b.empresaId;
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) { return res.status(401).json({ error: 'No autenticado' }); }
    if (!empresaId) { return res.status(400).json({ error: 'Falta empresaId' }); }
    // La hace quien administra el cliente de ESA empresa (no alcanza con ser
    // admin_cliente de otro cliente, ni con nivel 'administrar' en la empresa).
    if (!administraCliente(sesion, await clienteDeEmpresa(empresaId))) {
      return res.status(403).json({ error: 'La carga masiva desde Excel la hace un administrador del cliente' });
    }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) { return res.status(403).json({ error: 'Sin acceso a esta empresa' }); }

    const campos = b.campos || [];
    const lotes = b.lotes || [];
    const actividades = b.actividades || [];
    const tiposNuevos = b.tiposNuevos || [];
    const campanias = (b.campanias || []).slice().sort();
    const informe = b.informe || {};

    await client.query('BEGIN');

    // Lotes con OT o pastoreos que no siguen: tiene que haber una decisión para
    // cada caso (las toma quien carga, en la Revisión). Los lotes con el mismo
    // campo + nombre que uno existente conservan su id.
    _dedupNombresLotes(lotes);
    const resol = await _resolverLotesPlan(client, empresaId, campos, lotes);
    const { casos } = await _casosPlan(client, empresaId, resol.salen, !!b.conRegistro);
    const decisiones = b.decisiones || {};
    if (_decisionesFaltantes(casos, decisiones).length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Hay lotes con órdenes de trabajo o pastoreos que no siguen en el plan nuevo: decidí qué hacer con cada uno en la Revisión.', casos });
    }
    for (const l of lotes) if (resol.loteIdMap[l.id]) l.id = resol.loteIdMap[l.id];
    for (const a of actividades) if (a.loteId && resol.loteIdMap[a.loteId]) a.loteId = resol.loteIdMap[a.loteId];
    await _aplicarDecisionesPlan(client, empresaId, casos, decisiones, resol.salen.map(r => r.id));

    // Campañas (catálogo global): el Excel las trae como texto ('25-26'). Se
    // reconocen contra las existentes por nombre normalizado (25-26 = 25/26 =
    // 2025/2026) para no duplicar; solo se agregan las que de verdad faltan.
    const campaniaIdMap = {};
    if (campanias.length) {
      const exRes = await client.query('SELECT id, nombre FROM campanias');
      const porNombre = {};
      for (const r of exRes.rows) {
        porNombre[normalizarNombreCampania(r.id)] = porNombre[normalizarNombreCampania(r.id)] || r.id;
        porNombre[normalizarNombreCampania(r.nombre)] = r.id;
      }
      const maxRes = await client.query('SELECT COALESCE(MAX(orden),0) AS m FROM campanias');
      let maxO = Number(maxRes.rows[0].m) || 0;
      for (const cid of campanias) {
        const clave = normalizarNombreCampania(cid);
        if (porNombre[clave]) { campaniaIdMap[cid] = porNombre[clave]; continue; }
        maxO += 1;
        await client.query(
          'INSERT INTO campanias (id, nombre, orden, activa) VALUES ($1,$2,$3,false) ON CONFLICT (id) DO NOTHING',
          [cid, cid, maxO]
        );
        porNombre[clave] = cid;
        campaniaIdMap[cid] = cid;
      }
    }

    // Tipos de actividad nuevos (por empresa): solo agrega, nunca pisa existentes.
    // Se chequea por nombre (no solo por id): la tabla exige nombre único por
    // empresa, y el Excel puede traer un tipo cuyo nombre ya exista con otro
    // id/sigla (o dos tipos nuevos del mismo Excel con el mismo nombre) —
    // insertarlo igual rompería esa restricción. Cuando se saltea uno por
    // nombre repetido, las actividades que iban a usar SU id tienen que usar
    // el id real del tipo existente — si no, queda una referencia rota.
    const tipoIdMap = {};
    for (const t of tiposNuevos) {
      const ex = await client.query(
        `SELECT id FROM tipos_actividad WHERE empresa_id=$1 AND trim(lower(datos->>'nombre'))=trim(lower($2))`,
        [empresaId, t.nombre || '']
      );
      if (ex.rows.length) {
        tipoIdMap[t.id] = ex.rows[0].id;
        continue;
      }
      await client.query(
        `INSERT INTO tipos_actividad (id, empresa_id, datos) VALUES ($1,$2,$3::jsonb)
         ON CONFLICT (id, empresa_id) DO NOTHING`,
        [t.id, empresaId, JSON.stringify(t)]
      );
    }

    // Campos: actualiza ha_totales de los existentes; da de alta los que falten
    // (el resto de sus datos, localidad/partido/provincia, quedan vacíos — el
    // Excel de Plan de Uso no los trae). Se busca por nombre (no solo por id):
    // la tabla exige nombre único por empresa, y el id que arma el Excel es
    // orientativo — si ya existe un campo con ese nombre (con otro id), hay
    // que actualizar ESE y no intentar crear uno nuevo. Los lotes del mismo
    // paquete referencian el id "orientativo", así que se resuelve con un mapa.
    const campoIdMap = {};
    for (const c of campos) {
      const ex = await client.query(
        `SELECT id FROM campos WHERE empresa_id=$1 AND trim(lower(nombre))=trim(lower($2))`,
        [empresaId, c.nombre || c.id]
      );
      if (ex.rows.length) {
        const idReal = ex.rows[0].id;
        campoIdMap[c.id] = idReal;
        await client.query(
          'UPDATE campos SET ha_totales=$3 WHERE id=$1 AND empresa_id=$2',
          [idReal, empresaId, c.haTotales != null ? c.haTotales : null]
        );
      } else {
        await client.query(
          `INSERT INTO campos (id, empresa_id, nombre, localidad, partido, provincia, ha_totales)
           VALUES ($1,$2,$3,'','','',$4)`,
          [c.id, empresaId, c.nombre || c.id, c.haTotales != null ? c.haTotales : null]
        );
      }
    }

    // Lotes + actividades: reemplazo total (borra TODO lo anterior de la empresa).
    // Los nombres repetidos del Excel ya llevan sufijo " (2)", " (3)"... (ver
    // _dedupNombresLotes al principio): la base exige nombre único por empresa.
    // El Excel no trae el mapa (KML): se conserva el de cada lote que sigue
    // existiendo, por id o por campo + nombre.
    const geoPrev = await client.query(
      'SELECT id, campo_id, lower(trim(nombre)) AS nom, geo FROM lotes WHERE empresa_id=$1 AND geo IS NOT NULL', [empresaId]);
    const geoPorId = {}, geoPorNombre = {};
    for (const g of geoPrev.rows) { geoPorId[g.id] = g.geo; geoPorNombre[g.campo_id + '|' + g.nom] = g.geo; }
    await client.query('DELETE FROM actividades WHERE empresa_id=$1', [empresaId]);
    await client.query('DELETE FROM lotes WHERE empresa_id=$1', [empresaId]);
    for (const l of lotes) {
      const campoIdReal = (l.campoId && campoIdMap[l.campoId]) || l.campoId;
      await client.query(
        `INSERT INTO lotes (id, campo_id, empresa_id, nombre, ha, ambiente, explotable, activo, tipo_override, geo)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [l.id, campoIdReal || null, empresaId, l.nombre || null, l.ha != null ? l.ha : null,
         l.ambiente || null, l.explotable != null ? l.explotable : null, l.activo !== false, l.tipoOverride || null,
         (function () {
           const g = geoPorId[l.id] || geoPorNombre[(campoIdReal || null) + '|' + String(l.nombre || '').trim().toLowerCase()];
           return g ? JSON.stringify(g) : null;
         })()]
      );
    }
    for (const a of actividades) {
      const tipoIdReal = (a.tipoActividadId && tipoIdMap[a.tipoActividadId]) || a.tipoActividadId;
      await client.query(
        `INSERT INTO actividades (id, empresa_id, lote_id, campania_id, tipo_actividad_id, ha, es_segunda, tenencia_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [a.id, empresaId, a.loteId || null, (a.campaniaId && campaniaIdMap[a.campaniaId]) || a.campaniaId || null,
         tipoIdReal || null, a.ha != null ? a.ha : null, a.esSegunda || false, a.tenenciaId || null]
      );
    }
    const fito = await fitoRevincularPlan(client, empresaId);

    await client.query(
      `INSERT INTO cargas_excel (id, empresa_id, usuario_id, partes, resumen, avisos)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb)`,
      ['carga_' + Date.now(), empresaId, sesion.id,
       JSON.stringify({ plan: true, reg: false, decisiones: casos.map(c => ({ caso: c.detalle, lote: c.lote, decision: decisiones[c.id] })) }),
       JSON.stringify(informe.resumen || []),
       JSON.stringify(informe.avisos || [])]
    );

    await client.query('COMMIT');
    res.json({ status: 'ok', lotes: lotes.length, actividades: actividades.length, loteIdMap: resol.loteIdMap, fito });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/carga-excel/plan POST error:', err);
    const msg = uniqueViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CRUD: /api/grupos-herramientas
// "Carpetas" para herramientas, un solo nivel (no contienen otros grupos).
// Por ahora solo las usa Herramientas Puntal (tipo='interna'), por eso el
// permiso de lectura exige herramientas_internas — si en el futuro también
// se usan para tipo='externa' (público), este chequeo hay que repensarlo.
// admin_general siempre puede leer/escribir.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/grupos-herramientas', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  const puedeInternas = sesion.rol === 'admin_general' || sesion.herramientas_internas === true;
  if (!puedeInternas) return res.json([]);
  try {
    const r = await pool.query('SELECT id, nombre, descripcion, orden, activo FROM grupos_herramientas ORDER BY orden, nombre');
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.post('/api/grupos-herramientas', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });
  const g = req.body || {};
  if (!g.id || !g.nombre) return res.status(400).json({ error: 'Faltan id o nombre' });
  try {
    await pool.query(
      `INSERT INTO grupos_herramientas (id, nombre, descripcion, orden, activo)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO UPDATE SET nombre=$2, descripcion=$3, orden=$4, activo=$5`,
      [g.id, g.nombre, g.descripcion || null, g.orden || 0, g.activo !== false]
    );
    res.status(201).json(g);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.put('/api/grupos-herramientas/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });
  const g = { ...req.body, id: req.params.id };
  try {
    await pool.query(
      'UPDATE grupos_herramientas SET nombre=$2, descripcion=$3, orden=$4, activo=$5 WHERE id=$1',
      [g.id, g.nombre, g.descripcion || null, g.orden || 0, g.activo !== false]
    );
    res.json(g);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.delete('/api/grupos-herramientas/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });
  try {
    // ON DELETE SET NULL en herramientas.grupo_id: las herramientas de este
    // grupo no se borran, quedan sin grupo (vuelven a verse sueltas).
    await pool.query('DELETE FROM grupos_herramientas WHERE id=$1', [req.params.id]);
    res.json({ status: 'ok' });
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// CRUD: /api/herramientas
// Lista de herramientas disponibles en el sistema (propias y externas).
// admin_general puede crear/editar/eliminar; los demás solo leer.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/herramientas', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  try {
    // tipo='interna' (Herramientas Puntal) solo se lista si el usuario tiene el
    // permiso — admin_general siempre lo tiene, es quien las administra.
    const puedeInternas = sesion.rol === 'admin_general' || sesion.herramientas_internas === true;
    const r = await pool.query(
      `SELECT id, nombre, descripcion, tipo, url, dominio, fuente,
              vigencia_desde AS "vigenciaDesde", vigencia_hasta AS "vigenciaHasta",
              orden, activa, asignable, archivo_nombre AS "archivoNombre", grupo_id AS "grupoId"
         FROM herramientas
        WHERE tipo <> 'interna' OR $1
        ORDER BY orden, nombre`,
      [puedeInternas]
    );
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.post('/api/herramientas', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });
  const h = req.body;
  if (!h.id || !h.nombre) return res.status(400).json({ error: 'Faltan id o nombre' });
  try {
    await pool.query(
      `INSERT INTO herramientas (id, nombre, descripcion, tipo, url, dominio, fuente, vigencia_desde, vigencia_hasta, orden, activa, asignable, archivo_nombre, grupo_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO UPDATE
         SET nombre=$2, descripcion=$3, tipo=$4, url=$5, dominio=$6, fuente=$7,
             vigencia_desde=$8, vigencia_hasta=$9, orden=$10, activa=$11, asignable=$12, archivo_nombre=$13, grupo_id=$14`,
      [h.id, h.nombre, h.descripcion||null, h.tipo||'propia', h.url||null, h.dominio||null,
       h.fuente||null, h.vigenciaDesde||null, h.vigenciaHasta||null, h.orden||0,
       h.activa !== false, h.asignable !== false, h.archivoNombre||null, h.grupoId||null]
    );
    res.status(201).json(h);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.put('/api/herramientas/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });
  const h = { ...req.body, id: req.params.id };
  try {
    await pool.query(
      `UPDATE herramientas SET nombre=$2, descripcion=$3, tipo=$4, url=$5, dominio=$6, fuente=$7,
              vigencia_desde=$8, vigencia_hasta=$9, orden=$10, activa=$11, asignable=$12, archivo_nombre=$13, grupo_id=$14
       WHERE id=$1`,
      [h.id, h.nombre, h.descripcion||null, h.tipo||'propia', h.url||null, h.dominio||null,
       h.fuente||null, h.vigenciaDesde||null, h.vigenciaHasta||null, h.orden||0,
       h.activa !== false, h.asignable !== false, h.archivoNombre||null, h.grupoId||null]
    );
    res.json(h);
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

app.delete('/api/herramientas/:id', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });
  try {
    const actual = await pool.query('SELECT url FROM herramientas WHERE id=$1', [req.params.id]);
    await pool.query('DELETE FROM herramientas WHERE id=$1', [req.params.id]);
    if (actual.rows.length) {
      borrarPdfHerramientaSiPropio(actual.rows[0].url);
      borrarArchivoInternoSiPropio(actual.rows[0].url);
    }
    res.json({ status: 'ok' });
  } catch (err) { res.status(500).json({ error: 'Error interno del servidor' }); }
});

// Subida de PDF para una herramienta externa existente: reemplaza `url` por la
// ruta del archivo servido de forma estática, y borra el PDF anterior si
// también era uno subido por este mismo endpoint (no si era un link externo).
app.post('/api/herramientas/:id/pdf', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });

  uploadPdfHerramienta(req, res, async function (err) {
    if (err) return res.status(400).json({ error: err.message || 'Error al subir el archivo' });
    if (!req.file) return res.status(400).json({ error: 'Falta el archivo PDF' });
    try {
      const actual = await pool.query('SELECT url FROM herramientas WHERE id = $1', [req.params.id]);
      if (!actual.rows.length) {
        fs.unlink(req.file.path, function () {});
        return res.status(404).json({ error: 'Herramienta no encontrada' });
      }
      const nuevaUrl = 'uploads/herramientas/' + req.file.filename;
      await pool.query('UPDATE herramientas SET url = $2 WHERE id = $1', [req.params.id, nuevaUrl]);
      borrarPdfHerramientaSiPropio(actual.rows[0].url);
      res.json({ id: req.params.id, url: nuevaUrl });
    } catch (e) {
      console.error('POST /api/herramientas/:id/pdf error:', e);
      res.status(500).json({ error: 'Error interno del servidor' });
    }
  });
});

// Subida de archivo para una herramienta interna (tipo='interna', "Herramientas
// Puntal"). A diferencia de /pdf, el archivo NO queda en una ruta pública: se
// guarda fuera de frontend/ y `url` pasa a valer 'interno:<archivo_en_disco>',
// que no es servible directo por express.static. Solo admin_general sube.
app.post('/api/herramientas/:id/archivo', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Sin permiso' });

  uploadArchivoInterno(req, res, async function (err) {
    if (err) return res.status(400).json({ error: err.message || 'Error al subir el archivo' });
    if (!req.file) return res.status(400).json({ error: 'Falta el archivo' });
    try {
      const actual = await pool.query('SELECT url FROM herramientas WHERE id = $1', [req.params.id]);
      if (!actual.rows.length) {
        fs.unlink(req.file.path, function () {});
        return res.status(404).json({ error: 'Herramienta no encontrada' });
      }
      const nuevaUrl = 'interno:' + req.file.filename;
      await pool.query(
        'UPDATE herramientas SET url = $2, archivo_nombre = $3 WHERE id = $1',
        [req.params.id, nuevaUrl, req.file.originalname || req.file.filename]
      );
      borrarArchivoInternoSiPropio(actual.rows[0].url);
      res.json({ id: req.params.id, url: nuevaUrl, archivoNombre: req.file.originalname || req.file.filename });
    } catch (e) {
      console.error('POST /api/herramientas/:id/archivo error:', e);
      res.status(500).json({ error: 'Error interno del servidor' });
    }
  });
});

// Paso 1 para ver/descargar un archivo interno: valida sesión + permiso
// herramientas_internas (o admin_general) y devuelve un link de un solo uso, de
// vida corta, para no tener que mandar el archivo real con el Authorization
// header (un <a>/window.open no lo manda).
app.get('/api/herramientas/:id/archivo-url', async (req, res) => {
  const sesion = await obtenerSesion(req);
  if (!sesion) return res.status(401).json({ error: 'No autenticado' });
  const puedeInternas = sesion.rol === 'admin_general' || sesion.herramientas_internas === true;
  if (!puedeInternas) return res.status(403).json({ error: 'Sin permiso' });
  try {
    const r = await pool.query("SELECT url FROM herramientas WHERE id = $1 AND tipo = 'interna'", [req.params.id]);
    if (!r.rows.length || !r.rows[0].url || r.rows[0].url.indexOf('interno:') !== 0) {
      return res.status(404).json({ error: 'Archivo no encontrado' });
    }
    const token = mintTokenArchivoInterno(req.params.id);
    res.json({ url: '/api/herramientas/' + encodeURIComponent(req.params.id) + '/archivo?t=' + token });
  } catch (e) {
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Paso 2: entrega el archivo real, solo con un token recién emitido por el
// endpoint de arriba (de un solo uso, vence a los 30s). Sin sesión: el token
// ya implica que el permiso se chequeó al pedirlo.
app.get('/api/herramientas/:id/archivo', async (req, res) => {
  const token = String(req.query.t || '');
  if (!consumirTokenArchivoInterno(token, req.params.id)) {
    return res.status(403).json({ error: 'Link vencido, volvé a intentarlo' });
  }
  try {
    const r = await pool.query(
      "SELECT url, archivo_nombre AS \"archivoNombre\" FROM herramientas WHERE id = $1 AND tipo = 'interna'",
      [req.params.id]
    );
    if (!r.rows.length || !r.rows[0].url || r.rows[0].url.indexOf('interno:') !== 0) {
      return res.status(404).json({ error: 'Archivo no encontrado' });
    }
    const archivo = path.basename(r.rows[0].url.slice('interno:'.length));
    const rutaAbs = path.join(HERRAMIENTAS_INTERNAS_DIR, archivo);
    res.download(rutaAbs, r.rows[0].archivoNombre || archivo, function (err) {
      if (err && !res.headersSent) res.status(404).json({ error: 'Archivo no encontrado' });
    });
  } catch (e) {
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ÓRDENES DE TRABAJO (tablero_insumos_ot)
// El número de OT se asigna de forma atómica vía contadores_ot, dentro de la
// misma transacción del INSERT — evita la carrera de asignarlo en el cliente.
// ─────────────────────────────────────────────────────────────────────────────
// Reemplaza TODOS los trabajos (labores) de una OT: borra e inserta de
// nuevo, igual que _guardarLineasComprobante hace con las líneas de un
// comprobante. El frontend manda siempre el conjunto completo de trabajos.
// Upsert por id, no "borrar todo y reinsertar": el flujo real de edición de
// una OT reenvía TAMBIÉN los trabajos ya aplicados (los que generaron un
// comprobante) junto con los nuevos/editados — y esos tienen
// comprobantes.ref_ot_trabajo con ON DELETE RESTRICT. Un DELETE sobre esos
// ids rompería la edición. Por eso: UPDATE si el id ya existe, INSERT si es
// nuevo, y DELETE solo de los que NO vienen en el array nuevo (el usuario
// los sacó del formulario) — si alguno de esos tiene comprobantes, el
// RESTRICT lo frena con un error claro en vez de un borrado silencioso.
async function _guardarTrabajosOt(client, otId, empresaId, trabajos) {
  const incoming = trabajos || [];
  const incomingIds = incoming.filter(t => t.id).map(t => t.id);
  if (incomingIds.length) {
    await client.query(
      `DELETE FROM ot_trabajos WHERE ot_id=$1 AND empresa_id=$2 AND id <> ALL($3::text[])`,
      [otId, empresaId, incomingIds]
    );
  } else {
    await client.query('DELETE FROM ot_trabajos WHERE ot_id=$1 AND empresa_id=$2', [otId, empresaId]);
  }
  const out = [];
  let orden = 0;
  for (const t of incoming) {
    orden++;
    const id = t.id || (otId + '_tr' + orden);
    await client.query(
      `INSERT INTO ot_trabajos (id, empresa_id, ot_id, labor_tipo, labor_id, subactividad, tercero_id,
                                tarifa, tarifa_moneda, monto_facturado, estado_fact, estado_pago, monto_pagado,
                                es_resiembra, orden)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (id, empresa_id) DO UPDATE SET
         ot_id=$3, labor_tipo=$4, labor_id=$5, subactividad=$6, tercero_id=$7,
         tarifa=$8, tarifa_moneda=$9, monto_facturado=$10, estado_fact=$11, estado_pago=$12, monto_pagado=$13,
         es_resiembra=$14, orden=$15`,
      [id, empresaId, otId, t.laborTipo || null, t.laborId || null, t.subactividad || null,
       t.contratistaId || null, t.tarifa || null, t.tarifaMoneda || 'ARS', t.montoFacturado || 0,
       t.estadoFact || 'Sin facturar', t.estadoPago || 'No', t.montoPagado || 0, t.esResiembra || false, orden]
    );
    await _guardarDestinosTrabajo(client, id, empresaId, t);
    out.push({ ...t, id, otId, empresaId, orden });
  }
  return out;
}

// Destinos (lotes), líneas de insumo, cambios de cultivo y plantilla de un
// trabajo: se borran y se vuelven a escribir enteros (nada apunta a ellos con
// FK; movimientos.ref_destino_id es solo texto). jsonb_to_recordset se usa
// para mandar todas las filas de una tabla en un solo INSERT.
function _otNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}
// Superficies de los lotes de una OT (ha y haReal): número >= 0 si vienen.
// Cero se acepta (lote agregado con la superficie todavía sin cargar). Se
// valida antes de escribir nada. No se validan dosis ni cantidades.
function errorSuperficiesOt(trabajos) {
  for (const t of (trabajos || [])) {
    for (const d of ((t && t.destinos) || [])) {
      if (!d || typeof d !== 'object') continue;
      for (const k of ['ha', 'haReal']) {
        const v = d[k];
        if (v === null || v === undefined || v === '') continue;
        const n = Number(v);
        if (!isFinite(n)) return 'La superficie del lote ' + (d.loteId || '') + ' no es un número válido';
        if (n < 0) return 'La superficie del lote ' + (d.loteId || '') + ' no puede ser negativa';
      }
    }
  }
  return null;
}
function _otFecha(v) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v || ''));
  return m ? m[1] : null;
}
function _otTxt(v) { return v === null || v === undefined ? null : String(v); }
async function _guardarDestinosTrabajo(client, trabajoId, empresaId, t) {
  await client.query('DELETE FROM ot_destinos  WHERE trabajo_id=$1 AND empresa_id=$2', [trabajoId, empresaId]);
  await client.query('DELETE FROM ot_plantilla WHERE trabajo_id=$1 AND empresa_id=$2', [trabajoId, empresaId]);
  const dests = [], lineas = [], cambios = [], plantilla = [];
  const vistos = {};
  (t.destinos || []).forEach((d, i) => {
    if (!d || typeof d !== 'object') return;
    const id = String(d.id || (trabajoId + '_d' + (i + 1)));
    if (vistos[id]) return; // id repetido dentro del mismo trabajo: queda el primero
    vistos[id] = true;
    dests.push({
      id, orden: i + 1, lote_id: _otTxt(d.loteId), campo_id: d.campoId || null, cultivo: _otTxt(d.cultivo),
      ha: _otNum(d.ha), ha_real: _otNum(d.haReal), obs: _otTxt(d.obs),
      estado_lote: d.estadoLote === 'Aplicado' ? 'Aplicado' : 'Pendiente',
      fecha_aplic_real: _otFecha(d.fechaAplicReal), tanda_id: _otTxt(d.tandaId),
      cultivo_mantenido: _otTxt(d.cultivoMantenido), cultivo_mantenido_fecha: _otFecha(d.cultivoMantenidoFecha),
      cultivo_mantenido_ahora: _otTxt(d.cultivoMantenidoAhora),
      geo_ot: d.geoOt && typeof d.geoOt === 'object' ? d.geoOt : null,
    });
    (d.lineas || []).forEach((l, j) => {
      if (!l || typeof l !== 'object') return;
      lineas.push({
        destino_id: id, orden: j + 1, insumo_id: l.insumoId || null, deposito_id: l.depositoId || null,
        dosis: _otNum(l.dosis), dosis_real: _otNum(l.dosisReal), entregada: _otNum(l.entregada),
        usado: _otNum(l.usado), dev_stock: _otNum(l.devStock), dev_baja: _otNum(l.devBaja),
      });
    });
    (d.cambiosCultivo || []).forEach((c, j) => {
      if (!c || typeof c !== 'object') return;
      cambios.push({ destino_id: id, orden: j + 1, cultivo_de: _otTxt(c.de), cultivo_a: _otTxt(c.a), fecha: _otFecha(c.fecha) });
    });
  });
  (t.plantilla || []).forEach((p, i) => {
    if (!p || typeof p !== 'object') return;
    plantilla.push({ orden: i + 1, insumo_id: p.insumoId || null, dosis: _otNum(p.dosis), deposito_id: p.depositoId || null });
  });
  if (dests.length) {
    await client.query(
      `INSERT INTO ot_destinos (id, empresa_id, trabajo_id, orden, lote_id, campo_id, cultivo, ha, ha_real, obs,
                                estado_lote, fecha_aplic_real, tanda_id, cultivo_mantenido, cultivo_mantenido_fecha,
                                cultivo_mantenido_ahora, geo_ot)
       SELECT x.id, $1, $2, x.orden, x.lote_id, x.campo_id, x.cultivo, x.ha, x.ha_real, x.obs,
              x.estado_lote, x.fecha_aplic_real, x.tanda_id, x.cultivo_mantenido, x.cultivo_mantenido_fecha,
              x.cultivo_mantenido_ahora, x.geo_ot
         FROM jsonb_to_recordset($3::jsonb) AS x(id text, orden int, lote_id text, campo_id text, cultivo text,
              ha numeric, ha_real numeric, obs text, estado_lote text, fecha_aplic_real date, tanda_id text,
              cultivo_mantenido text, cultivo_mantenido_fecha date, cultivo_mantenido_ahora text, geo_ot jsonb)`,
      [empresaId, trabajoId, JSON.stringify(dests)]
    );
  }
  if (lineas.length) {
    await client.query(
      `INSERT INTO ot_destino_lineas (empresa_id, trabajo_id, destino_id, orden, insumo_id, deposito_id,
                                      dosis, dosis_real, entregada, usado, dev_stock, dev_baja)
       SELECT $1, $2, x.destino_id, x.orden, x.insumo_id, x.deposito_id,
              x.dosis, x.dosis_real, x.entregada, x.usado, x.dev_stock, x.dev_baja
         FROM jsonb_to_recordset($3::jsonb) AS x(destino_id text, orden int, insumo_id text, deposito_id text,
              dosis numeric, dosis_real numeric, entregada numeric, usado numeric, dev_stock numeric, dev_baja numeric)`,
      [empresaId, trabajoId, JSON.stringify(lineas)]
    );
  }
  if (cambios.length) {
    await client.query(
      `INSERT INTO ot_destino_cambios_cultivo (empresa_id, trabajo_id, destino_id, orden, cultivo_de, cultivo_a, fecha)
       SELECT $1, $2, x.destino_id, x.orden, x.cultivo_de, x.cultivo_a, x.fecha
         FROM jsonb_to_recordset($3::jsonb) AS x(destino_id text, orden int, cultivo_de text, cultivo_a text, fecha date)`,
      [empresaId, trabajoId, JSON.stringify(cambios)]
    );
  }
  if (plantilla.length) {
    await client.query(
      `INSERT INTO ot_plantilla (empresa_id, trabajo_id, orden, insumo_id, dosis, deposito_id)
       SELECT $1, $2, x.orden, x.insumo_id, x.dosis, x.deposito_id
         FROM jsonb_to_recordset($3::jsonb) AS x(orden int, insumo_id text, dosis numeric, deposito_id text)`,
      [empresaId, trabajoId, JSON.stringify(plantilla)]
    );
  }
}

// Lee los trabajos de la empresa (o de una OT) con sus destinos y plantilla
// armados como los guardaba el tablero. Un campo opcional del destino solo
// aparece si tiene valor, igual que en el documento original.
function _numDb(v) { return v === null || v === undefined ? null : Number(v); }
async function leerTrabajosOt(db, empresaId, otId) {
  const pTr = otId ? [empresaId, otId] : [empresaId];
  const filtroTr = otId ? ' AND t.ot_id = $2' : '';
  const [trs, dests, lins, ccs, plas] = await Promise.all([
    db.query(`SELECT t.* FROM ot_trabajos t WHERE t.empresa_id = $1${filtroTr} ORDER BY t.ot_id, t.orden`, pTr),
    db.query(`SELECT d.*, to_char(d.fecha_aplic_real, 'YYYY-MM-DD') AS f_aplic,
                     to_char(d.cultivo_mantenido_fecha, 'YYYY-MM-DD') AS f_mant
                FROM ot_destinos d JOIN ot_trabajos t ON t.id = d.trabajo_id AND t.empresa_id = d.empresa_id
               WHERE d.empresa_id = $1${filtroTr} ORDER BY d.trabajo_id, d.orden`, pTr),
    db.query(`SELECT l.* FROM ot_destino_lineas l JOIN ot_trabajos t ON t.id = l.trabajo_id AND t.empresa_id = l.empresa_id
               WHERE l.empresa_id = $1${filtroTr} ORDER BY l.trabajo_id, l.destino_id, l.orden`, pTr),
    db.query(`SELECT c.*, to_char(c.fecha, 'YYYY-MM-DD') AS f
                FROM ot_destino_cambios_cultivo c JOIN ot_trabajos t ON t.id = c.trabajo_id AND t.empresa_id = c.empresa_id
               WHERE c.empresa_id = $1${filtroTr} ORDER BY c.trabajo_id, c.destino_id, c.orden`, pTr),
    db.query(`SELECT p.* FROM ot_plantilla p JOIN ot_trabajos t ON t.id = p.trabajo_id AND t.empresa_id = p.empresa_id
               WHERE p.empresa_id = $1${filtroTr} ORDER BY p.trabajo_id, p.orden`, pTr),
  ]);
  const k = (a, b) => a + '\u0000' + b;
  const linPorDest = {}, ccPorDest = {}, destPorTr = {}, plaPorTr = {};
  for (const l of lins.rows) {
    const o = { insumoId: l.insumo_id || '', depositoId: l.deposito_id || '' };
    if (l.dosis !== null) o.dosis = _numDb(l.dosis);
    if (l.entregada !== null) o.entregada = _numDb(l.entregada);
    if (l.usado !== null) o.usado = _numDb(l.usado);
    if (l.dev_stock !== null) o.devStock = _numDb(l.dev_stock);
    if (l.dev_baja !== null) o.devBaja = _numDb(l.dev_baja);
    if (l.dosis_real !== null) o.dosisReal = _numDb(l.dosis_real);
    (linPorDest[k(l.trabajo_id, l.destino_id)] = linPorDest[k(l.trabajo_id, l.destino_id)] || []).push(o);
  }
  for (const c of ccs.rows) {
    (ccPorDest[k(c.trabajo_id, c.destino_id)] = ccPorDest[k(c.trabajo_id, c.destino_id)] || [])
      .push({ de: c.cultivo_de, a: c.cultivo_a, fecha: c.f || '' });
  }
  for (const d of dests.rows) {
    const o = {
      id: d.id, campoId: d.campo_id, loteId: d.lote_id, cultivo: d.cultivo, ha: _numDb(d.ha), obs: d.obs,
      estadoLote: d.estado_lote, fechaAplicReal: d.f_aplic || '',
      lineas: linPorDest[k(d.trabajo_id, d.id)] || [],
    };
    if (d.ha_real !== null) o.haReal = _numDb(d.ha_real);
    if (d.tanda_id !== null) o.tandaId = d.tanda_id;
    if (ccPorDest[k(d.trabajo_id, d.id)]) o.cambiosCultivo = ccPorDest[k(d.trabajo_id, d.id)];
    if (d.cultivo_mantenido !== null) o.cultivoMantenido = d.cultivo_mantenido;
    if (d.f_mant !== null) o.cultivoMantenidoFecha = d.f_mant;
    if (d.cultivo_mantenido_ahora !== null) o.cultivoMantenidoAhora = d.cultivo_mantenido_ahora;
    if (d.geo_ot !== null) o.geoOt = d.geo_ot;
    (destPorTr[d.trabajo_id] = destPorTr[d.trabajo_id] || []).push(o);
  }
  for (const p of plas.rows) {
    const o = { insumoId: p.insumo_id || '', depositoId: p.deposito_id || '' };
    if (p.dosis !== null) o.dosis = _numDb(p.dosis);
    (plaPorTr[p.trabajo_id] = plaPorTr[p.trabajo_id] || []).push(o);
  }
  return trs.rows.map(r => ({
    id: r.id, otId: r.ot_id, laborTipo: r.labor_tipo, laborId: r.labor_id, subactividad: r.subactividad,
    contratistaId: r.tercero_id, tarifa: r.tarifa, tarifaMoneda: r.tarifa_moneda,
    montoFacturado: r.monto_facturado, estadoFact: r.estado_fact,
    estadoPago: r.estado_pago, montoPagado: r.monto_pagado, esResiembra: r.es_resiembra,
    plantilla: plaPorTr[r.id] || [], destinos: destPorTr[r.id] || [], orden: r.orden,
  }));
}

app.get('/api/ordenes-trabajo', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'ver')) return res.status(403).json({ error: 'Tu usuario no tiene acceso a Registro de Labores e Insumos' });

    const params = [empresaId];
    let sql = `SELECT id, num, campania_id AS "campaniaId", fecha, obs, estado, ultimo_registro AS "ultimoRegistro", impresa, rapida
                 FROM ordenes_trabajo WHERE empresa_id = $1`;
    if (req.query.campaniaId) { params.push(req.query.campaniaId); sql += ` AND campania_id = $${params.length}`; }
    sql += ' ORDER BY num DESC';
    const r = await pool.query(sql, params);
    const porOt = {};
    for (const tr of await leerTrabajosOt(pool, empresaId)) { (porOt[tr.otId] = porOt[tr.otId] || []).push(tr); }
    // Usuario con campos restringidos: no recibe las OT que son solo de otros campos.
    res.json(r.rows.map(ot => ({ ...ot, trabajos: porOt[ot.id] || [] }))
      .filter(ot => otVisibleParaPermiso(permiso, ot.trabajos)));
  } catch (err) {
    console.error('/api/ordenes-trabajo GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Stock comprometido por OT de campos que el usuario no tiene habilitados (opción
// acordada con el cliente): para que su comprometido y disponible coincidan con los
// del administrador en los depósitos que sí ve (generales o de sus campos), se
// mandan solo los totales por insumo y depósito, sin número de OT ni lotes. Misma
// cuenta que comprometido() del tablero: lotes no aplicados de OT no canceladas,
// dosis × ha (o la dosis sola si el destino es una unidad de negocio).
// Respuesta: { lineas: [{insumoId, depositoId, cant}], nOts } — nOts es cuántas de
// esas OT tienen pendientes (en cualquier depósito), para el indicador "OT con
// pendientes": propias + otros campos = el total del administrador.
app.get('/api/ordenes-trabajo/comprometido-otros-campos', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'ver')) return res.status(403).json({ error: 'Tu usuario no tiene acceso a Registro de Labores e Insumos' });
    const ajenos = await depositosAjenos(pool, permiso, empresaId);
    if (!ajenos) return res.json({ lineas: [], nOts: 0 }); // sin restricción de campos: ya recibe todas las OT

    // OT no canceladas que el usuario no recibe: tienen lotes y ninguno es de un
    // campo habilitado (ni sin campo). De esas, las líneas de lotes no aplicados.
    const r = await pool.query(
      `SELECT t.ot_id, d.lote_id, d.ha, l.insumo_id, l.deposito_id, l.dosis
         FROM ordenes_trabajo o
         JOIN ot_trabajos t       ON t.ot_id = o.id AND t.empresa_id = o.empresa_id
         JOIN ot_destinos d       ON d.trabajo_id = t.id AND d.empresa_id = t.empresa_id
         JOIN ot_destino_lineas l ON l.trabajo_id = d.trabajo_id AND l.empresa_id = d.empresa_id AND l.destino_id = d.id
        WHERE o.empresa_id = $1 AND o.estado <> 'Cancelada'
          AND d.estado_lote <> 'Aplicado' AND l.insumo_id IS NOT NULL
          AND NOT EXISTS (
                SELECT 1 FROM ot_trabajos t2
                  JOIN ot_destinos d2 ON d2.trabajo_id = t2.id AND d2.empresa_id = t2.empresa_id
                 WHERE t2.ot_id = o.id AND t2.empresa_id = o.empresa_id
                   AND (d2.campo_id IS NULL OR d2.campo_id = ANY($2::text[])))
        ORDER BY o.num, t.orden, d.orden, l.orden`,
      [empresaId, permiso.campoIds]);
    const tot = {};
    const conPendientes = new Set();
    for (const x of r.rows) {
      const esUN = String(x.lote_id || '').indexOf('UN:') === 0;
      const cant = esUN ? (Number(x.dosis) || 0) : (Number(x.dosis) || 0) * (Number(x.ha) || 0);
      if (!(cant > 0)) continue;
      conPendientes.add(x.ot_id);
      const dep = x.deposito_id || '__sin__';
      if (ajenos.has(dep)) continue; // depósito de otro campo: el usuario no lo ve
      const k = x.insumo_id + '|' + dep;
      tot[k] = (tot[k] || 0) + cant;
    }
    const nOts = conPendientes.size;
    res.json({
      lineas: Object.keys(tot).map(k => {
        const i = k.indexOf('|');
        return { insumoId: k.slice(0, i), depositoId: k.slice(i + 1), cant: tot[k] };
      }),
      nOts: nOts
    });
  } catch (err) {
    console.error('/api/ordenes-trabajo/comprometido-otros-campos GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/ordenes-trabajo', async (req, res) => {
  const o = req.body || {};
  const empresaId = o.empresaId;
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) { return res.status(401).json({ error: 'No autenticado' }); }
    if (!empresaId) { return res.status(400).json({ error: 'Falta empresaId' }); }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) { return res.status(403).json({ error: 'Sin acceso a esta empresa' }); }
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'cargar')) { return res.status(403).json({ error: 'Tu usuario tiene permiso solo de consulta en esta herramienta.' }); }
    if (destinosAjenos(permiso, o.trabajos).length) { return res.status(403).json({ error: 'La OT tiene lotes de campos que tu usuario no tiene habilitados' }); }
    const errSup = errorSuperficiesOt(o.trabajos);
    if (errSup) { return res.status(400).json({ error: errSup }); }

    await client.query('BEGIN');
    await client.query(
      `INSERT INTO contadores_ot (empresa_id, siguiente) VALUES ($1, 1) ON CONFLICT (empresa_id) DO NOTHING`,
      [empresaId]
    );
    // GREATEST con el máximo existente: si el contador quedó atrasado (restore,
    // limpieza a mano), se corrige solo en vez de chocar con un número ya usado.
    const numRes = await client.query(
      `UPDATE contadores_ot
          SET siguiente = GREATEST(siguiente,
                (SELECT COALESCE(FLOOR(MAX(num)), 0) + 1 FROM ordenes_trabajo WHERE empresa_id = $1)) + 1
        WHERE empresa_id = $1
        RETURNING siguiente - 1 AS num`,
      [empresaId]
    );
    const num = numRes.rows[0].num;
    const id = o.id || ('ot_' + Date.now());
    await client.query(
      `INSERT INTO ordenes_trabajo (id, empresa_id, num, campania_id, fecha, obs, estado, ultimo_registro, impresa, rapida)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, empresaId, num, o.campaniaId || null, o.fecha || null, o.obs || null, o.estado || 'Pendiente',
       o.ultimoRegistro ? JSON.stringify(o.ultimoRegistro) : null, !!o.impresa, !!o.rapida]
    );
    const trabajos = await _guardarTrabajosOt(client, id, empresaId, o.trabajos);
    await client.query('COMMIT');
    res.status(201).json({ id, num, empresaId, campaniaId: o.campaniaId || null, fecha: o.fecha || null,
      obs: o.obs || null, estado: o.estado || 'Pendiente', impresa: !!o.impresa, rapida: !!o.rapida, trabajos });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/ordenes-trabajo POST error:', err);
    const msg = fkViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

app.put('/api/ordenes-trabajo/:id', async (req, res) => {
  const o = req.body || {};
  const empresaId = o.empresaId;
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) { return res.status(401).json({ error: 'No autenticado' }); }
    if (!empresaId) { return res.status(400).json({ error: 'Falta empresaId' }); }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) { return res.status(403).json({ error: 'Sin acceso a esta empresa' }); }
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'cargar')) { return res.status(403).json({ error: 'Tu usuario tiene permiso solo de consulta en esta herramienta.' }); }
    const bloqueo = await verificarLockPropio('ordenes_trabajo', req.params.id, sesion);
    if (bloqueo) { return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre }); }
    if ((permiso.campoIds || []).length) {
      // Los lotes de campos ajenos de una OT mixta tienen que llegar los mismos que estaban.
      const previos = await trabajosGuardadosDeOt(client, req.params.id, empresaId);
      if (!otVisibleParaPermiso(permiso, previos) ||
          destinosAjenos(permiso, previos).join(',') !== destinosAjenos(permiso, o.trabajos).join(',')) {
        return res.status(403).json({ error: 'La OT tiene lotes de campos que tu usuario no tiene habilitados' });
      }
    }

    const errSup = errorSuperficiesOt(o.trabajos);
    if (errSup) { return res.status(400).json({ error: errSup }); }

    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE ordenes_trabajo SET campania_id=$3, fecha=$4, obs=$5, estado=$6, ultimo_registro=$7, impresa=$8
        WHERE id=$1 AND empresa_id=$2`,
      [req.params.id, empresaId, o.campaniaId || null, o.fecha || null, o.obs || null, o.estado || 'Pendiente',
       o.ultimoRegistro ? JSON.stringify(o.ultimoRegistro) : null, !!o.impresa]
    );
    if (!upd.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'La orden de trabajo no existe' });
    }
    const trabajos = await _guardarTrabajosOt(client, req.params.id, empresaId, o.trabajos);
    await client.query('COMMIT');
    res.json({ id: req.params.id, num: o.num, empresaId, campaniaId: o.campaniaId || null,
      fecha: o.fecha || null, obs: o.obs || null, estado: o.estado || 'Pendiente', trabajos });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/ordenes-trabajo PUT error:', err);
    const msg = fkViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

app.delete('/api/ordenes-trabajo/:id', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'cargar')) { return res.status(403).json({ error: 'Tu usuario tiene permiso solo de consulta en esta herramienta.' }); }
    const bloqueo = await verificarLockPropio('ordenes_trabajo', req.params.id, sesion);
    if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });
    if ((permiso.campoIds || []).length &&
        destinosAjenos(permiso, await trabajosGuardadosDeOt(pool, req.params.id, empresaId)).length) {
      return res.status(403).json({ error: 'La OT tiene lotes de campos que tu usuario no tiene habilitados' });
    }

    // ot_trabajos se borra solo (ON DELETE CASCADE). Si alguno de sus trabajos
    // ya generó un comprobante (consumo real de stock), el borrado se
    // rechaza (RESTRICT) — no se puede borrar una orden que ya tuvo
    // movimientos reales.
    await pool.query('DELETE FROM ordenes_trabajo WHERE id=$1 AND empresa_id=$2', [req.params.id, empresaId]);
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/ordenes-trabajo DELETE error:', err);
    const msg = fkViolation(err);
    if (msg) return res.status(409).json({ error: msg });
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// COMPROBANTES + MOVIMIENTOS (líneas embebidas)
// Un comprobante siempre viaja con sus líneas — se crean/actualizan juntos
// en una transacción. GET devuelve cada comprobante con sus líneas anidadas
// en `lineas`, para reconstruir state.comprobantes/state.movtos en un viaje.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/comprobantes', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'ver')) return res.status(403).json({ error: 'Tu usuario no tiene acceso a Registro de Labores e Insumos' });

    const params = [empresaId];
    let sql = `SELECT id, fecha, tipo, comp_tipo AS "compTipo", comp_nro AS "compNro",
                      proveedor_id AS "proveedorId", campania_id AS "campaniaId", obs,
                      ref_ot_trabajo AS "refOtTrabajo", ref_ot_num AS "refOtNum", ref_tanda AS "refTanda"
                 FROM comprobantes WHERE empresa_id = $1`;
    if (req.query.campaniaId) { params.push(req.query.campaniaId); sql += ` AND campania_id = $${params.length}`; }
    const comps = await pool.query(sql, params);

    const movs = await pool.query(
      `SELECT id, comprobante_id AS "comprobanteId", insumo_id AS "insumoId", cantidad AS "cant",
              origen_deposito_id AS "origenId", destino_deposito_id AS "destinoId", ref_destino_id AS "refDest",
              precio, moneda
         FROM movimientos WHERE empresa_id = $1`,
      [empresaId]
    );
    const lineasPorComp = {};
    for (const m of movs.rows) {
      (lineasPorComp[m.comprobanteId] = lineasPorComp[m.comprobanteId] || []).push(m);
    }
    // Usuario con campos restringidos: los comprobantes cuyos movimientos son todos de
    // depósitos de otros campos viajan sin proveedor, número ni observaciones. Las líneas
    // (insumo, cantidad, precio, fecha) hacen falta igual: el precio promedio de cada
    // insumo es de toda la empresa. La pantalla no muestra esos movimientos.
    const ajenos = await depositosAjenos(pool, permiso, empresaId);
    res.json(comps.rows.map(c => {
      const lineas = lineasPorComp[c.id] || [];
      const oculto = ajenos && lineas.length && lineas.every(l => lineaAjena(ajenos, l.origenId, l.destinoId));
      return oculto ? { ...c, proveedorId: null, compNro: null, obs: null, lineas } : { ...c, lineas };
    }));
  } catch (err) {
    console.error('/api/comprobantes GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Fecha (YYYY-MM-DD) del último cierre de stock de la empresa, o null. Todo lo
// fechado hasta ese día queda cerrado (como bloqueoFecha() del cliente).
async function fechaCierreStock(db, empresaId) {
  const r = await db.query(
    `SELECT to_char(MAX(fecha), 'YYYY-MM-DD') AS f FROM cierres_stock WHERE empresa_id = $1`, [empresaId]);
  return r.rows[0].f || null;
}
function msgCierre(fc) {
  const p = fc.split('-');
  return 'El stock está cerrado al ' + p[2] + '/' + p[1] + '/' + p[0].slice(2) +
    ': no se pueden cargar, editar ni borrar movimientos con fecha anterior o igual.';
}

async function _guardarLineasComprobante(client, compId, empresaId, lineas) {
  await client.query('DELETE FROM movimientos WHERE comprobante_id=$1 AND empresa_id=$2', [compId, empresaId]);
  for (const ln of (lineas || [])) {
    const lnId = ln.id || (compId + '_' + Math.random().toString(36).slice(2, 8));
    await client.query(
      `INSERT INTO movimientos (id, empresa_id, comprobante_id, insumo_id, cantidad, origen_deposito_id, destino_deposito_id, ref_destino_id, precio, moneda)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [lnId, empresaId, compId, ln.insumoId, ln.cant || 0, ln.origenId || null, ln.destinoId || null, ln.refDest || null,
       Number(ln.precio) > 0 ? Number(ln.precio) : null, Number(ln.precio) > 0 ? (ln.moneda === 'USD' ? 'USD' : 'ARS') : null]
    );
  }
}

app.post('/api/comprobantes', async (req, res) => {
  const c = req.body || {};
  const empresaId = c.empresaId;
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) { return res.status(401).json({ error: 'No autenticado' }); }
    if (!empresaId) { return res.status(400).json({ error: 'Falta empresaId' }); }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) { return res.status(403).json({ error: 'Sin acceso a esta empresa' }); }
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'cargar')) { return res.status(403).json({ error: 'Tu usuario tiene permiso solo de consulta en esta herramienta.' }); }

    const ajenosPost = await depositosAjenos(client, permiso, empresaId);
    if ((c.lineas || []).some(l => lineaAjena(ajenosPost, l.origenId, l.destinoId))) { return res.status(403).json({ error: MSG_COMP_AJENO }); }

    const fcPost = await fechaCierreStock(client, empresaId);
    if (fcPost && c.fecha && String(c.fecha).slice(0, 10) <= fcPost) { return res.status(409).json({ error: msgCierre(fcPost) }); }

    const id = c.id || ('comp_' + Date.now());
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO comprobantes (id, empresa_id, fecha, tipo, comp_tipo, comp_nro, proveedor_id, campania_id, obs, ref_ot_trabajo, ref_ot_num, ref_tanda)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, empresaId, c.fecha || null, c.tipo || null, c.compTipo || null, c.compNro || null,
       c.proveedorId || null, c.campaniaId || null, c.obs || null, c.refOtTrabajo || null, c.refOtNum || null, c.refTanda || null]
    );
    await _guardarLineasComprobante(client, id, empresaId, c.lineas);
    await client.query('COMMIT');
    res.status(201).json({ ...c, id, empresaId });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/comprobantes POST error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

app.put('/api/comprobantes/:id', async (req, res) => {
  const c = req.body || {};
  const empresaId = c.empresaId;
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) { return res.status(401).json({ error: 'No autenticado' }); }
    if (!empresaId) { return res.status(400).json({ error: 'Falta empresaId' }); }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) { return res.status(403).json({ error: 'Sin acceso a esta empresa' }); }
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'cargar')) { return res.status(403).json({ error: 'Tu usuario tiene permiso solo de consulta en esta herramienta.' }); }
    const bloqueo = await verificarLockPropio('comprobantes', req.params.id, sesion);
    if (bloqueo) { return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre }); }
    // Un comprobante con movimientos de otros campos le llega sin proveedor/número/obs:
    // guardarlo los borraría. Tampoco se pueden agregar movimientos a esos depósitos.
    const ajenosPut = await depositosAjenos(client, permiso, empresaId);
    if ((c.lineas || []).some(l => lineaAjena(ajenosPut, l.origenId, l.destinoId)) ||
        await comprobanteTieneAjenos(client, ajenosPut, req.params.id, empresaId)) {
      return res.status(403).json({ error: MSG_COMP_AJENO });
    }
    const fcPut = await fechaCierreStock(client, empresaId);
    if (fcPut) {
      const ant = await client.query(`SELECT to_char(fecha,'YYYY-MM-DD') AS f FROM comprobantes WHERE id=$1 AND empresa_id=$2`, [req.params.id, empresaId]);
      const fAnt = ant.rows[0] ? ant.rows[0].f : null;
      if ((fAnt && fAnt <= fcPut) || (c.fecha && String(c.fecha).slice(0, 10) <= fcPut)) { return res.status(409).json({ error: msgCierre(fcPut) }); }
    }

    await client.query('BEGIN');
    await client.query(
      `UPDATE comprobantes
          SET fecha=$3, tipo=$4, comp_tipo=$5, comp_nro=$6, proveedor_id=$7, campania_id=$8, obs=$9, ref_ot_trabajo=$10, ref_ot_num=$11, ref_tanda=$12
        WHERE id=$1 AND empresa_id=$2`,
      [req.params.id, empresaId, c.fecha || null, c.tipo || null, c.compTipo || null, c.compNro || null,
       c.proveedorId || null, c.campaniaId || null, c.obs || null, c.refOtTrabajo || null, c.refOtNum || null, c.refTanda || null]
    );
    await _guardarLineasComprobante(client, req.params.id, empresaId, c.lineas);
    await client.query('COMMIT');
    res.json({ ...c, id: req.params.id, empresaId });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/comprobantes PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

app.delete('/api/comprobantes/:id', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'cargar')) { return res.status(403).json({ error: 'Tu usuario tiene permiso solo de consulta en esta herramienta.' }); }
    const bloqueo = await verificarLockPropio('comprobantes', req.params.id, sesion);
    if (bloqueo) return res.status(409).json({ error: 'Lo está editando ' + bloqueo.usuarioNombre });

    if (await comprobanteTieneAjenos(pool, await depositosAjenos(pool, permiso, empresaId), req.params.id, empresaId)) {
      return res.status(403).json({ error: MSG_COMP_AJENO });
    }
    const fcDel = await fechaCierreStock(pool, empresaId);
    if (fcDel) {
      const ant = await pool.query(`SELECT to_char(fecha,'YYYY-MM-DD') AS f FROM comprobantes WHERE id=$1 AND empresa_id=$2`, [req.params.id, empresaId]);
      if (ant.rows[0] && ant.rows[0].f && ant.rows[0].f <= fcDel) return res.status(409).json({ error: msgCierre(fcDel) });
    }
    // ON DELETE CASCADE en movimientos se encarga de las líneas.
    await pool.query('DELETE FROM comprobantes WHERE id=$1 AND empresa_id=$2', [req.params.id, empresaId]);
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/comprobantes DELETE error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// DATOS OPERATIVOS DE LABORES E INSUMOS DE UNA EMPRESA
// Lo que borra el Reset del tablero (client-src/2026-10-30: movimientos, OT,
// cierres, TC mensual, tarifas de referencia y precios para costos; los
// catálogos no se tocan) y
// lo que reemplaza la carga desde Excel antes de escribir lo nuevo.
// ─────────────────────────────────────────────────────────────────────────────
async function borrarOperativoInsumosOt(client, empresaId) {
  const n = {};
  // comprobantes antes que OT: ref_ot_trabajo es ON DELETE RESTRICT.
  n.movimientos = (await client.query('SELECT COUNT(*)::int AS c FROM movimientos WHERE empresa_id=$1', [empresaId])).rows[0].c;
  await client.query('DELETE FROM comprobantes WHERE empresa_id=$1', [empresaId]);
  n.OT = (await client.query('DELETE FROM ordenes_trabajo WHERE empresa_id=$1', [empresaId])).rowCount;
  await client.query('DELETE FROM cierres_stock WHERE empresa_id=$1', [empresaId]);
  await client.query('DELETE FROM tipo_cambio_mensual WHERE empresa_id=$1', [empresaId]);
  await client.query('DELETE FROM tarifas_referencia_labor WHERE empresa_id=$1', [empresaId]);
  await client.query('DELETE FROM precios_costo WHERE empresa_id=$1', [empresaId]);
  await client.query('DELETE FROM contadores_ot WHERE empresa_id=$1', [empresaId]);
  return n;
}

app.delete('/api/insumos-ot/datos', async (req, res) => {
  const empresaId = req.query.empresaId;
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) { return res.status(401).json({ error: 'No autenticado' }); }
    if (!empresaId) { return res.status(400).json({ error: 'Falta empresaId' }); }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) { return res.status(403).json({ error: 'Sin acceso a esta empresa' }); }
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'administrar')) { return res.status(403).json({ error: 'Esta acción requiere permiso de administrar.' }); }
    await client.query('BEGIN');
    const n = await borrarOperativoInsumosOt(client, empresaId);
    await client.query('COMMIT');
    res.json({ status: 'ok', borrados: n });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/insumos-ot/datos DELETE error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/carga-excel/registro — carga desde Excel de Labores e Insumos.
// Portado de IMP.aplicar() de client-src/2026-10-30/cargar_datos.html (parte
// "reg"): agrega labores y unidades que falten (globales), REEMPLAZA los
// insumos, depósitos y terceros de la empresa y todo su operativo (OT,
// movimientos, cierres, TC, tarifas). La lectura del Excel sigue en el
// navegador; acá se escribe todo en una transacción.
// ─────────────────────────────────────────────────────────────────────────────
app.post('/api/carga-excel/registro', async (req, res) => {
  const b = req.body || {};
  const empresaId = b.empresaId;
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) { return res.status(401).json({ error: 'No autenticado' }); }
    if (!empresaId) { return res.status(400).json({ error: 'Falta empresaId' }); }
    // La hace quien administra el cliente de ESA empresa (no alcanza con ser
    // admin_cliente de otro cliente, ni con nivel 'administrar' en la empresa).
    if (!administraCliente(sesion, await clienteDeEmpresa(empresaId))) {
      return res.status(403).json({ error: 'La carga masiva desde Excel la hace un administrador del cliente' });
    }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) { return res.status(403).json({ error: 'Sin acceso a esta empresa' }); }

    const arr = x => (Array.isArray(x) ? x : []);
    const labores = arr(b.labores), unidades = arr(b.unidades), insumos = arr(b.insumos);
    const depositos = arr(b.depositos), terceros = arr(b.terceros), ots = arr(b.ots), comps = arr(b.comprobantes);
    const opIns = {}; for (const o of arr(b.insumosOperativos)) if (o && o.id) opIns[o.id] = o;

    await client.query('BEGIN');

    // Campaña del Excel ('26-27') -> la del catálogo ('26/27', camp_2627).
    const campRes = await client.query('SELECT id, nombre FROM campanias');
    const campPorNombre = {};
    for (const r of campRes.rows) {
      campPorNombre[normalizarNombreCampania(r.id)] = campPorNombre[normalizarNombreCampania(r.id)] || r.id;
      campPorNombre[normalizarNombreCampania(r.nombre)] = r.id;
    }
    async function campaniaReal(c) {
      if (!c) return null;
      const k = normalizarNombreCampania(c);
      if (campPorNombre[k]) return campPorNombre[k];
      const mx = await client.query('SELECT COALESCE(MAX(orden),0)+1 AS o FROM campanias');
      await client.query('INSERT INTO campanias (id, nombre, orden, activa) VALUES ($1,$1,$2,false) ON CONFLICT (id) DO NOTHING', [c, mx.rows[0].o]);
      campPorNombre[k] = c;
      return c;
    }
    const campReg = await campaniaReal(b.campania);

    // Labores y unidades (globales): solo se agregan; si ya hay una con ese nombre/sigla se usa esa.
    const laborIdMap = {};
    for (const l of labores) {
      if (!l || !l.nombre) continue;
      const ex = await client.query('SELECT id FROM labores WHERE trim(lower(nombre)) = trim(lower($1))', [l.nombre]);
      if (ex.rows.length) { laborIdMap[l.id] = ex.rows[0].id; continue; }
      await client.query('INSERT INTO labores (id, nombre, unidad_labor, precio_ref, activo) VALUES ($1,$2,$3,$4,true) ON CONFLICT (id) DO NOTHING',
        [l.id, l.nombre, l.unidadLabor || null, Number(l.precioRef) || 0]);
      laborIdMap[l.id] = l.id;
    }
    const unidadIdMap = {};
    for (const u of unidades) {
      if (!u || !u.sigla) continue;
      const ex = await client.query('SELECT id FROM unidades WHERE trim(lower(sigla)) = trim(lower($1))', [u.sigla]);
      if (ex.rows.length) { unidadIdMap[u.id] = ex.rows[0].id; continue; }
      await client.query('INSERT INTO unidades (id, sigla, nombre, activo) VALUES ($1,$2,$3,true) ON CONFLICT (id) DO NOTHING',
        [u.id, u.sigla, u.nombre || u.sigla]);
      unidadIdMap[u.id] = u.id;
    }

    // Borrar lo de la empresa (operativo primero: movimientos/OT apuntan a los catálogos).
    // % MS (Registro de Pastoreos): el Excel no lo trae; se conserva por id o por nombre + tipo.
    const msPrev = await client.query(
      `SELECT id, lower(trim(datos->>'nombre')) || '|' || coalesce(datos->>'tipo','') AS k, pct_ms FROM insumos WHERE empresa_id=$1 AND pct_ms IS NOT NULL`, [empresaId]);
    const msPorId = {}, msPorNombre = {};
    for (const r of msPrev.rows) { msPorId[r.id] = r.pct_ms; msPorNombre[r.k] = r.pct_ms; }
    const borrados = await borrarOperativoInsumosOt(client, empresaId);
    borrados['insumos'] = (await client.query('DELETE FROM insumos WHERE empresa_id=$1', [empresaId])).rowCount;
    borrados['depósitos'] = (await client.query('DELETE FROM depositos WHERE empresa_id=$1', [empresaId])).rowCount;
    await client.query('DELETE FROM choferes WHERE empresa_id=$1', [empresaId]);
    borrados['terceros'] = (await client.query('DELETE FROM terceros WHERE empresa_id=$1', [empresaId])).rowCount;

    // Como /api/maestros: datos lleva el objeto entero, con su id y empresaId.
    const sinIdEmp = o => ({ ...o, id: o.id, empresaId });
    for (const x of insumos) {
      const d = sinIdEmp(x);
      if (d.unidadId && unidadIdMap[d.unidadId]) d.unidadId = unidadIdMap[d.unidadId];
      const op = opIns[x.id];
      if (op) { if (op.depositoId) d.depositoId = op.depositoId; d.stockMin = Number(op.stockMin) || 0; d.moneda = op.moneda === 'USD' ? 'USD' : 'ARS'; }
      delete d.pctMS;
      const ms = msPorId[x.id] != null ? msPorId[x.id] : msPorNombre[String(d.nombre || '').trim().toLowerCase() + '|' + (d.tipo || '')];
      await client.query('INSERT INTO insumos (id, empresa_id, datos, pct_ms) VALUES ($1,$2,$3,$4)', [x.id, empresaId, d, ms != null ? ms : null]);
    }
    for (const x of depositos) await guardarDeposito(client, sinIdEmp(x));
    for (const x of terceros) await client.query('INSERT INTO terceros (id, empresa_id, datos) VALUES ($1,$2,$3)', [x.id, empresaId, sinIdEmp(x)]);

    // OT con su número del Excel
    let maxNum = 0;
    for (const o of ots) {
      const num = Number(o.num) || 0; if (num > maxNum) maxNum = num;
      await client.query(
        `INSERT INTO ordenes_trabajo (id, empresa_id, num, campania_id, fecha, obs, estado, ultimo_registro, impresa, rapida)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,false,false)`,
        [o.id, empresaId, num, await campaniaReal(o.campaniaId), o.fecha || null, o.obs || null, o.estado || 'Pendiente']
      );
      const trs = arr(o.trabajos).map(t => ({ ...t, laborId: (t.laborId && laborIdMap[t.laborId]) || t.laborId || null }));
      await _guardarTrabajosOt(client, o.id, empresaId, trs);
    }
    await client.query(
      `INSERT INTO contadores_ot (empresa_id, siguiente) VALUES ($1,$2)
       ON CONFLICT (empresa_id) DO UPDATE SET siguiente = EXCLUDED.siguiente`,
      [empresaId, Math.max(Number(b.nextOt) || 0, maxNum + 1)]
    );

    // Comprobantes y movimientos
    let nLineas = 0;
    for (const c of comps) {
      await client.query(
        `INSERT INTO comprobantes (id, empresa_id, fecha, tipo, comp_tipo, comp_nro, proveedor_id, campania_id, obs, ref_ot_trabajo, ref_ot_num, ref_tanda)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [c.id, empresaId, c.fecha || null, c.tipo || null, c.compTipo || null, c.compNro || null, c.proveedorId || null,
         await campaniaReal(c.campaniaId), c.obs || null, c.refOtTrabajo || null, c.refOtNum || null, c.refTanda || null]
      );
      await _guardarLineasComprobante(client, c.id, empresaId, c.lineas);
      nLineas += arr(c.lineas).length;
    }

    // La campaña del Excel pasa a ser la activa (como IMP.aplicar del cliente).
    if (campReg) await client.query('UPDATE campanias SET activa = (id = $1)', [campReg]);

    const informe = b.informe || {};
    await client.query(
      `INSERT INTO cargas_excel (id, empresa_id, usuario_id, partes, resumen, avisos)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb)`,
      ['carga_' + Date.now(), empresaId, sesion.id, JSON.stringify({ plan: false, reg: true }),
       JSON.stringify(informe.resumen || []), JSON.stringify(informe.avisos || [])]
    );
    await client.query('COMMIT');
    res.json({ status: 'ok', borrados,
      escritos: { insumos: insumos.length, 'depósitos': depositos.length, terceros: terceros.length, OT: ots.length, movimientos: nLineas } });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/carga-excel/registro POST error:', err);
    const msgFk = fkViolation(err);
    if (msgFk) return res.status(409).json({ error: msgFk });
    res.status(500).json({ error: 'Error interno del servidor' + (err && err.code === '23505' ? ': hay nombres repetidos en el Excel' : '') });
  } finally {
    client.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CIERRES DE STOCK (portado de client-src/2026-10-30: openCierreStock /
// confirmarCierreStock / anularUltimoCierre). El cierre y sus comprobantes de
// ajuste se graban en una sola transacción; anular solo se puede con el último.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/cierres-stock', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'ver')) return res.status(403).json({ error: 'Tu usuario no tiene acceso a Registro de Labores e Insumos' });
    const r = await pool.query(
      `SELECT id, to_char(fecha,'YYYY-MM-DD') AS fecha, precios, comp_ids AS "compIds",
              to_char(creado_el,'YYYY-MM-DD') AS el, creado_por AS por
         FROM cierres_stock WHERE empresa_id = $1 ORDER BY fecha`, [empresaId]);
    res.json(r.rows);
  } catch (err) {
    console.error('/api/cierres-stock GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/cierres-stock', async (req, res) => {
  const b = req.body || {};
  const empresaId = b.empresaId;
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) { return res.status(401).json({ error: 'No autenticado' }); }
    if (!empresaId) { return res.status(400).json({ error: 'Falta empresaId' }); }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) { return res.status(403).json({ error: 'Sin acceso a esta empresa' }); }
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'administrar')) { return res.status(403).json({ error: 'Esta acción requiere permiso de administrar.' }); }
    const fecha = String(b.fecha || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) { return res.status(400).json({ error: 'Falta la fecha del cierre' }); }

    await client.query('BEGIN');
    // Serializa cierres concurrentes de la misma empresa.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['cierre_stock:' + empresaId]);
    const fc = await fechaCierreStock(client, empresaId);
    if (fc && fecha <= fc) {
      await client.query('ROLLBACK'); return res.status(409).json({ error: 'La fecha tiene que ser posterior al último cierre (' + fc + ').' });
    }
    const comps = Array.isArray(b.comprobantes) ? b.comprobantes : [];
    const compIds = [];
    for (const c of comps) {
      const cid = c.id || ('comp_' + Date.now() + '_' + compIds.length);
      await client.query(
        `INSERT INTO comprobantes (id, empresa_id, fecha, tipo, comp_tipo, comp_nro, proveedor_id, campania_id, obs, ref_ot_trabajo, ref_ot_num, ref_tanda)
         VALUES ($1,$2,$3,$4,$5,$6,NULL,NULL,$7,NULL,NULL,NULL)`,
        [cid, empresaId, fecha, c.tipo || null, c.compTipo || 'Cierre', c.compNro || null, c.obs || null]
      );
      await _guardarLineasComprobante(client, cid, empresaId, c.lineas);
      compIds.push(cid);
    }
    const id = b.id || ('cierre_' + Date.now());
    const precios = (b.precios && typeof b.precios === 'object') ? b.precios : {};
    await client.query(
      `INSERT INTO cierres_stock (id, empresa_id, fecha, precios, comp_ids, creado_el, creado_por)
       VALUES ($1,$2,$3,$4::jsonb,$5,CURRENT_DATE,$6)`,
      [id, empresaId, fecha, JSON.stringify(precios), compIds, sesion.nombre || null]
    );
    await client.query('COMMIT');
    res.status(201).json({ id, fecha, precios, compIds, por: sesion.nombre || null });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/cierres-stock POST error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

app.delete('/api/cierres-stock/:id', async (req, res) => {
  const empresaId = req.query.empresaId;
  const client = await pool.connect();
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) { return res.status(401).json({ error: 'No autenticado' }); }
    if (!empresaId) { return res.status(400).json({ error: 'Falta empresaId' }); }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) { return res.status(403).json({ error: 'Sin acceso a esta empresa' }); }
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'administrar')) { return res.status(403).json({ error: 'Esta acción requiere permiso de administrar.' }); }

    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['cierre_stock:' + empresaId]);
    const ult = await client.query(
      `SELECT id, comp_ids FROM cierres_stock WHERE empresa_id=$1 ORDER BY fecha DESC LIMIT 1`, [empresaId]);
    if (!ult.rows.length || ult.rows[0].id !== req.params.id) {
      await client.query('ROLLBACK'); return res.status(409).json({ error: 'Solo se puede anular el último cierre de stock.' });
    }
    const ids = ult.rows[0].comp_ids || [];
    if (ids.length) await client.query('DELETE FROM comprobantes WHERE empresa_id=$1 AND id = ANY($2)', [empresaId, ids]);
    await client.query('DELETE FROM cierres_stock WHERE id=$1 AND empresa_id=$2', [req.params.id, empresaId]);
    await client.query('COMMIT');
    res.json({ status: 'ok' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/cierres-stock DELETE error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    client.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// TARIFAS DE REFERENCIA DE LABOR (por empresa, labor y campaña)
// Es solo una sugerencia para autocompletar al emitir una OT — el valor
// real queda en ot_trabajos.tarifa de cada OT ya emitida, editable ahí.
// GET devuelve { 'laborId||campaniaId': {v, m} }, listo para asignar
// directo a state.tarifasLP en el frontend.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/tarifas-referencia-labor', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'ver')) return res.status(403).json({ error: 'Tu usuario no tiene acceso a Registro de Labores e Insumos' });

    const r = await pool.query(
      'SELECT labor_id AS "laborId", campania_id AS "campaniaId", valor, moneda FROM tarifas_referencia_labor WHERE empresa_id = $1',
      [empresaId]
    );
    const out = {};
    r.rows.forEach(row => { out[row.laborId + '||' + row.campaniaId] = { v: Number(row.valor), m: row.moneda }; });
    res.json(out);
  } catch (err) {
    console.error('/api/tarifas-referencia-labor GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.put('/api/tarifas-referencia-labor', async (req, res) => {
  const c = req.body || {};
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!c.empresaId || !c.laborId || !c.campaniaId) return res.status(400).json({ error: 'Faltan datos' });
    const permiso = await obtenerPermiso(req, c.empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (permiso.nivel !== 'administrar') return res.status(403).json({ error: 'Sin permiso' });

    await pool.query(
      `INSERT INTO tarifas_referencia_labor (empresa_id, labor_id, campania_id, valor, moneda)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (empresa_id, labor_id, campania_id) DO UPDATE SET valor=$4, moneda=$5`,
      [c.empresaId, c.laborId, c.campaniaId, c.valor || 0, c.moneda || 'ARS']
    );
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/tarifas-referencia-labor PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PRECIOS PARA COSTOS (tablero_insumos_ot, BUILD 32 del cliente, migración 027)
// Solo para la solapa Costos, por empresa y campaña. Mismo formato que el
// state.preciosCosto del cliente: {campaniaId:{ins:{insumoId:{p,m}}, lab:{'LP|id':{p,m}}}}.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/precios-costo', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'ver')) return res.status(403).json({ error: 'Tu usuario no tiene acceso a Registro de Labores e Insumos' });
    const r = await pool.query(
      'SELECT campania_id AS "campaniaId", tipo, clave, precio, moneda FROM precios_costo WHERE empresa_id = $1', [empresaId]);
    const out = {};
    r.rows.forEach(row => {
      const c = out[row.campaniaId] = out[row.campaniaId] || { ins: {}, lab: {} };
      c[row.tipo][row.clave] = { p: Number(row.precio), m: row.moneda };
    });
    res.json(out);
  } catch (err) {
    console.error('/api/precios-costo GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Guarda los precios de una campaña: solo las claves que vienen en "cambios"
// (las filas que el usuario tenía a la vista); p vacío o 0 = se borra (vuelve al de stock).
// Body: {empresaId, campaniaId, cambios:[{tipo:'ins'|'lab', clave, p, m}]}
app.put('/api/precios-costo', async (req, res) => {
  const b = req.body || {};
  let client = null;
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!b.empresaId || !b.campaniaId || !Array.isArray(b.cambios)) return res.status(400).json({ error: 'Faltan datos' });
    const permiso = await obtenerPermiso(req, b.empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'cargar')) return res.status(403).json({ error: 'Tu usuario tiene permiso solo de consulta en esta herramienta.' });
    const camp = await pool.query('SELECT 1 FROM campanias WHERE id = $1', [b.campaniaId]);
    if (!camp.rows.length) return res.status(400).json({ error: 'La campaña no existe' });
    for (const c of b.cambios) {
      if (!c || (c.tipo !== 'ins' && c.tipo !== 'lab') || !c.clave) return res.status(400).json({ error: 'Precio inválido' });
      const p = (c.p === null || c.p === undefined || c.p === '') ? null : Number(c.p);
      if (p !== null && (!isFinite(p) || p < 0)) return res.status(400).json({ error: 'Precio inválido' });
    }
    client = await pool.connect();
    await client.query('BEGIN');
    for (const c of b.cambios) {
      const p = Number(c.p) || 0;
      if (p > 0) {
        await client.query(
          `INSERT INTO precios_costo (empresa_id, campania_id, tipo, clave, precio, moneda) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (empresa_id, campania_id, tipo, clave) DO UPDATE SET precio = EXCLUDED.precio, moneda = EXCLUDED.moneda`,
          [b.empresaId, b.campaniaId, c.tipo, String(c.clave), p, c.m === 'USD' ? 'USD' : 'ARS']);
      } else {
        await client.query('DELETE FROM precios_costo WHERE empresa_id=$1 AND campania_id=$2 AND tipo=$3 AND clave=$4',
          [b.empresaId, b.campaniaId, c.tipo, String(c.clave)]);
      }
    }
    await client.query('COMMIT');
    res.json({ status: 'ok' });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (e) {} }
    console.error('/api/precios-costo PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    if (client) client.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG OPERATIVA (tipo de cambio por empresa, tablero_insumos_ot)
// tc_usd/tc_apertura/tc_cierre: 3 escalares, un solo "dueño" por empresa —
// bajo riesgo de pisado, sin lock. El tipo de cambio MENSUAL vive aparte, en
// tipo_cambio_mensual (una fila por empresa+mes): antes era un único JSONB
// que se reescribía entero en cada guardado, y con varios usuarios cargando
// meses distintos en simultáneo, guardar pisaba en silencio lo que acababa
// de cargar otro. Guardar un mes ahora es un UPDATE de esa fila puntual.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/api/config-operativa', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'ver')) return res.status(403).json({ error: 'Tu usuario no tiene acceso a Registro de Labores e Insumos' });

    const [rConfig, rMensual] = await Promise.all([
      pool.query(
        `SELECT tc_usd AS "tcUSD", tc_apertura AS "tcApertura", tc_cierre AS "tcCierre"
           FROM config_operativa WHERE empresa_id = $1`,
        [empresaId]
      ),
      pool.query(
        `SELECT anio_mes AS "anioMes", valor FROM tipo_cambio_mensual WHERE empresa_id = $1`,
        [empresaId]
      ),
    ]);
    const base = rConfig.rows[0] || { tcUSD: 1000, tcApertura: 0, tcCierre: 0 };
    const tcMensual = {};
    rMensual.rows.forEach(r => { tcMensual[r.anioMes] = Number(r.valor); });
    res.json({ ...base, tcMensual });
  } catch (err) {
    console.error('/api/config-operativa GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.put('/api/config-operativa', async (req, res) => {
  const c = req.body || {};
  const empresaId = c.empresaId;
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'administrar')) { return res.status(403).json({ error: 'Esta acción requiere permiso de administrar.' }); }

    await pool.query(
      `INSERT INTO config_operativa (empresa_id, tc_usd, tc_apertura, tc_cierre)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (empresa_id) DO UPDATE SET tc_usd=$2, tc_apertura=$3, tc_cierre=$4`,
      [empresaId, c.tcUSD || 1000, c.tcApertura || 0, c.tcCierre || 0]
    );
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/config-operativa PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Alta/edición del TC de UN mes puntual — nunca toca los demás meses.
app.put('/api/config-operativa/tc-mensual/:anioMes', async (req, res) => {
  const empresaId = (req.body || {}).empresaId;
  const valor = (req.body || {}).valor;
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    if (valor == null || isNaN(Number(valor)) || Number(valor) <= 0) {
      return res.status(400).json({ error: 'Falta un valor numérico positivo' });
    }
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'administrar')) { return res.status(403).json({ error: 'Esta acción requiere permiso de administrar.' }); }

    await pool.query(
      `INSERT INTO tipo_cambio_mensual (empresa_id, anio_mes, valor)
       VALUES ($1,$2,$3)
       ON CONFLICT (empresa_id, anio_mes) DO UPDATE SET valor = $3`,
      [empresaId, req.params.anioMes, Number(valor)]
    );
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/config-operativa/tc-mensual PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/config-operativa/tc-mensual/:anioMes', async (req, res) => {
  const empresaId = req.query.empresaId;
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });
    if (!puedeEnHerramienta(permiso, 'tablero_insumos_ot', 'administrar')) { return res.status(403).json({ error: 'Esta acción requiere permiso de administrar.' }); }

    await pool.query(
      'DELETE FROM tipo_cambio_mensual WHERE empresa_id = $1 AND anio_mes = $2',
      [empresaId, req.params.anioMes]
    );
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/config-operativa/tc-mensual DELETE error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// calendario_actividades.html — antes guardaba todo en localStorage (roles y
// actividades elegidas por empresa, tareas marcadas "hecha" por mes); ahora
// persiste en la base para no perderse y compartirse entre usuarios/dispositivos.
app.get('/api/calendario-actividades/config', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });

    const r = await pool.query(
      `SELECT roles_elegidos AS "rolesElegidos", actividades_elegidas AS "actividadesElegidas"
         FROM calendario_actividades_config WHERE empresa_id = $1`,
      [empresaId]
    );
    res.json(r.rows[0] || { rolesElegidos: [], actividadesElegidas: [] });
  } catch (err) {
    console.error('/api/calendario-actividades/config GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.put('/api/calendario-actividades/config', async (req, res) => {
  const c = req.body || {};
  const empresaId = c.empresaId;
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });

    await pool.query(
      `INSERT INTO calendario_actividades_config (empresa_id, roles_elegidos, actividades_elegidas)
       VALUES ($1, $2::jsonb, $3::jsonb)
       ON CONFLICT (empresa_id) DO UPDATE SET roles_elegidos = $2::jsonb, actividades_elegidas = $3::jsonb`,
      [empresaId, JSON.stringify(c.rolesElegidos || []), JSON.stringify(c.actividadesElegidas || [])]
    );
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/calendario-actividades/config PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Devuelve TODAS las tareas marcadas "hecha" de la empresa, agrupadas por mes
// ({ 'YYYY-MM': ['tareaId', ...] }) — el calendario necesita poder mostrar
// cualquier mes/año sin ida y vuelta al servidor por cada click.
app.get('/api/calendario-actividades/hechas', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const empresaId = req.query.empresaId;
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });

    const r = await pool.query(
      'SELECT anio_mes AS "anioMes", tarea_id AS "tareaId" FROM calendario_actividades_hechas WHERE empresa_id = $1',
      [empresaId]
    );
    const out = {};
    r.rows.forEach(row => { (out[row.anioMes] = out[row.anioMes] || []).push(row.tareaId); });
    res.json(out);
  } catch (err) {
    console.error('/api/calendario-actividades/hechas GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.put('/api/calendario-actividades/hechas', async (req, res) => {
  const c = req.body || {};
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!c.empresaId || !c.anioMes || !c.tareaId) return res.status(400).json({ error: 'Faltan datos' });
    const permiso = await obtenerPermiso(req, c.empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });

    await pool.query(
      `INSERT INTO calendario_actividades_hechas (empresa_id, anio_mes, tarea_id)
       VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [c.empresaId, c.anioMes, c.tareaId]
    );
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/calendario-actividades/hechas PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/calendario-actividades/hechas/:anioMes/:tareaId', async (req, res) => {
  const empresaId = req.query.empresaId;
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (!empresaId) return res.status(400).json({ error: 'Falta empresaId' });
    const permiso = await obtenerPermiso(req, empresaId);
    if (!permiso) return res.status(403).json({ error: 'Sin acceso a esta empresa' });

    await pool.query(
      'DELETE FROM calendario_actividades_hechas WHERE empresa_id = $1 AND anio_mes = $2 AND tarea_id = $3',
      [empresaId, req.params.anioMes, req.params.tareaId]
    );
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('/api/calendario-actividades/hechas DELETE error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// REGISTRO DE PASTOREOS (registro_pastoreos.html)
// ─────────────────────────────────────────────────────────────────────────────
// El tablero trabaja con los mismos objetos que guardaba en localStorage (claves
// gan_*). El servidor los arma desde tablas en columnas al leer y los desarma al
// guardar: el pastoreo viaja como documento (con sus movimientos y entregas de
// suplemento) y se guarda entero en una transacción.
//
// Permisos (mismo criterio que el tablero): ver para leer, cargar para guardar,
// administrar para borrar y restaurar respaldo; categorías de hacienda solo
// admin_general. Campos: un usuario con campos restringidos ve solo los
// pastoreos de sus campos y no puede guardar nada sobre lotes de otros campos
// (incluye los pases: decisión del cliente, 2026-11-11).
const TOOL_PAST = 'registro_pastoreos';
const MSG_PAST_VER = 'Tu usuario no tiene acceso al Registro de Pastoreos';
const MSG_PAST_CARGAR = 'Tu usuario tiene permiso solo de consulta en el Registro de Pastoreos';
const MSG_PAST_ADM = 'Esta acción requiere permiso de administrar en el Registro de Pastoreos';

// fecha 'YYYY-MM-DD' válida -> [fecha, null]; cualquier otra cosa se conserva como texto
function pastFecha(s) {
  if (s == null || s === '') return [null, null];
  const t = String(s);
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) {
    const d = new Date(t + 'T00:00:00Z');
    if (!isNaN(d) && d.toISOString().slice(0, 10) === t) return [t, null];
  }
  return [null, t];
}
function pastNum(x) {
  if (x == null || x === '') return null;
  const n = Number(x);
  return isFinite(n) ? n : null;
}
function pastTxt(x) { return x == null ? '' : String(x); }
function pastFechaOut(fecha, txt) {
  if (fecha) return (fecha instanceof Date) ? fecha.toISOString().slice(0, 10) : String(fecha).slice(0, 10);
  return txt || '';
}
function pastIso(t) { return t ? new Date(t).toISOString() : undefined; }

// Contexto común: sesión, permiso y nivel requerido. Devuelve null si ya respondió.
async function pastContexto(req, res, empresaId, nivel) {
  const sesion = await obtenerSesion(req);
  if (!sesion) { res.status(401).json({ error: 'No autenticado' }); return null; }
  if (!empresaId) { res.status(400).json({ error: 'Falta empresaId' }); return null; }
  const permiso = await obtenerPermiso(req, empresaId);
  if (!permiso) { res.status(403).json({ error: 'Sin acceso a esta empresa' }); return null; }
  if (!puedeEnHerramienta(permiso, TOOL_PAST, 'ver')) { res.status(403).json({ error: MSG_PAST_VER }); return null; }
  if (nivel === 'cargar' && !puedeEnHerramienta(permiso, TOOL_PAST, 'cargar')) { res.status(403).json({ error: MSG_PAST_CARGAR }); return null; }
  if (nivel === 'administrar' && !puedeEnHerramienta(permiso, TOOL_PAST, 'administrar')) { res.status(403).json({ error: MSG_PAST_ADM }); return null; }
  return { sesion, permiso };
}

// Lotes de campos que el usuario no tiene habilitados, entre los indicados.
// Devuelve [] si no tiene restricción de campos.
async function pastLotesAjenos(db, permiso, empresaId, loteIds) {
  if (!(permiso.campoIds || []).length) return [];
  const ids = (loteIds || []).filter(Boolean);
  if (!ids.length) return [];
  const r = await db.query(
    `SELECT l.id, l.nombre, l.campo_id, c.nombre AS campo FROM lotes l LEFT JOIN campos c ON c.id = l.campo_id
      WHERE l.empresa_id = $1 AND l.id = ANY($2::text[])
     UNION ALL
     SELECT k.id, k.nombre, k.campo_id, c.nombre AS campo FROM pastoreo_corrales k LEFT JOIN campos c ON c.id = k.campo_id
      WHERE k.empresa_id = $1 AND k.id = ANY($2::text[])`, [empresaId, ids]);
  return r.rows.filter(x => !campoHabilitado(permiso, x.campo_id));
}
function pastMsgAjenos(ajenos) {
  const campos = [...new Set(ajenos.map(x => x.campo || x.campo_id))].join(', ');
  return 'No tenés permiso sobre el campo ' + campos + ' (lote ' + ajenos.map(x => x.nombre).join(', ') +
    '). Pedile al administrador acceso a todos los campos que manejás.';
}
function lotesDeDoc(d) {
  const ls = (d && Array.isArray(d.loteIds) && d.loteIds.length) ? d.loteIds : [d && d.loteId];
  return ls.filter(Boolean);
}

// ── Lectura: arma los "documentos" gan_* que espera el tablero ───────────────
async function pastLeerPastoreos(db, empresaId, permiso) {
  const ps = await db.query(
    `SELECT id, campania_id, campo_id, lote_id, lote_ids, corral_id, num, tipo_actividad_id, origen, importado, creado
       FROM pastoreos WHERE empresa_id = $1 ORDER BY lote_id, num`, [empresaId]);
  const visibles = ps.rows.filter(p => campoHabilitado(permiso, p.campo_id));
  if (!visibles.length) return [];
  const ids = visibles.map(p => p.id);
  const [mv, sp, sc] = await Promise.all([
    db.query(`SELECT * FROM pastoreo_movimientos WHERE empresa_id = $1 AND pastoreo_id = ANY($2::text[]) ORDER BY pastoreo_id, orden`, [empresaId, ids]),
    db.query(`SELECT * FROM pastoreo_suplementos WHERE empresa_id = $1 AND pastoreo_id = ANY($2::text[]) ORDER BY pastoreo_id, orden`, [empresaId, ids]),
    db.query(`SELECT * FROM pastoreo_suplemento_componentes WHERE empresa_id = $1 AND pastoreo_id = ANY($2::text[]) ORDER BY pastoreo_id, suplemento_id, orden`, [empresaId, ids]),
  ]);
  const comps = {};
  for (const c of sc.rows) {
    const k = c.pastoreo_id + '|' + c.suplemento_id;
    (comps[k] = comps[k] || []).push({ insumoId: c.insumo_id, pctIncl: pastNum(c.pct_incl), pctMS: pastNum(c.pct_ms) });
  }
  const docs = {};
  for (const p of visibles) {
    const d = {
      id: p.id, empresaId, campaniaId: p.campania_id, campoId: p.campo_id, loteId: p.lote_id,
      loteIds: (p.lote_ids && p.lote_ids.length) ? p.lote_ids : null, num: p.num,
      tipoActividadId: p.tipo_actividad_id, movs: [], supl: [],
    };
    if (p.corral_id) d.corralId = p.corral_id;
    if (p.origen) d.origen = p.origen;
    if (p.importado) d.importado = true;
    if (p.creado) d.creado = pastIso(p.creado);
    docs[p.id] = d;
  }
  for (const m of mv.rows) {
    const d = docs[m.pastoreo_id]; if (!d) continue;
    const o = { id: m.id, fecha: pastFechaOut(m.fecha, m.fecha_txt), tipo: m.tipo, categoriaId: m.categoria_id,
      cab: pastNum(m.cab), kg: pastNum(m.kg), obs: m.obs };
    if (m.rodeo_id) o.rodeoId = m.rodeo_id;
    if (m.cambio_id) o.cambioId = m.cambio_id;
    if (m.cierra) o.cierra = true;
    if (m.kg_origen != null) o.kgOrigen = pastNum(m.kg_origen);
    if (m.kg_destino != null) o.kgDestino = pastNum(m.kg_destino);
    if (m.destino_lote_id) o.destinoLoteId = m.destino_lote_id;
    if (m.destino_rodeo_id) o.destinoRodeoId = m.destino_rodeo_id;
    if (m.a_term) o.aTerm = true;
    d.movs.push(o);
  }
  for (const s of sp.rows) {
    const d = docs[s.pastoreo_id]; if (!d) continue;
    const o = { id: s.id, fecha: pastFechaOut(s.fecha, s.fecha_txt), kgTC: pastNum(s.kg_tc), obs: s.obs };
    if (s.insumo_id) o.insumoId = s.insumo_id;
    if (s.racion_id) { o.racionId = s.racion_id; o.comp = comps[s.pastoreo_id + '|' + s.id] || []; }
    if (s.racion_nombre != null) o.racionNombre = s.racion_nombre;
    if (s.pct_ms != null) o.pctMS = pastNum(s.pct_ms);
    if (s.humedad != null) o.humedad = pastNum(s.humedad);
    if (s.remito != null) o.remito = s.remito;
    d.supl.push(o);
  }
  return Object.values(docs);
}

async function pastLeerTodo(db, empresaId, permiso) {
  const filtra = (permiso.campoIds || []).length > 0;
  const lotesOk = filtra
    ? (await db.query('SELECT id FROM lotes WHERE empresa_id = $1 AND (campo_id IS NULL OR campo_id = ANY($2::text[]))', [empresaId, permiso.campoIds])).rows.map(r => r.id)
    : null;
  const loteVisible = id => !lotesOk || lotesOk.indexOf(id) !== -1;
  const [pastoreos, cats, negs, rods, racs, rcomp, ms, sup, rec, tas, cfg, pend, cors, ress, pes, pesf] = await Promise.all([
    pastLeerPastoreos(db, empresaId, permiso),
    db.query('SELECT id, nombre, orden, activo FROM categorias_hacienda ORDER BY orden, nombre'),
    db.query('SELECT id, nombre, activo, tenencia, socio, ambito FROM negocios_ganaderos WHERE empresa_id = $1 ORDER BY nombre', [empresaId]),
    db.query('SELECT * FROM rodeos WHERE empresa_id = $1 ORDER BY nombre', [empresaId]),
    db.query('SELECT * FROM raciones WHERE empresa_id = $1 ORDER BY nombre', [empresaId]),
    db.query('SELECT racion_id, insumo_id, pct_incl FROM racion_componentes WHERE empresa_id = $1 ORDER BY racion_id, orden', [empresaId]),
    db.query('SELECT id, pct_ms FROM insumos WHERE empresa_id = $1 AND pct_ms IS NOT NULL', [empresaId]),
    db.query('SELECT campania_id, lote_id, ganadera FROM pastoreo_superficie WHERE empresa_id = $1', [empresaId]),
    db.query('SELECT campania_id, lote_id, tipo_actividad_id FROM pastoreo_recurso WHERE empresa_id = $1', [empresaId]),
    db.query('SELECT tipo_actividad_id, tcb, fecha FROM pastoreo_tasas WHERE empresa_id = $1', [empresaId]),
    db.query('SELECT datos FROM pastoreo_config WHERE empresa_id = $1', [empresaId]),
    db.query('SELECT items FROM pastoreo_pendientes WHERE empresa_id = $1', [empresaId]),
    db.query('SELECT * FROM pastoreo_corrales WHERE empresa_id = $1 ORDER BY nombre', [empresaId]),
    db.query('SELECT * FROM pastoreo_reservas WHERE empresa_id = $1 ORDER BY fecha', [empresaId]),
    db.query('SELECT * FROM pastoreo_pesadas WHERE empresa_id = $1 ORDER BY campania_id, trimestre', [empresaId]),
    db.query('SELECT * FROM pastoreo_pesada_filas WHERE empresa_id = $1 ORDER BY pesada_id, orden', [empresaId]),
  ]);
  const corralVisible = {};
  for (const k of cors.rows) corralVisible[k.id] = campoHabilitado(permiso, k.campo_id);
  const lugarVisible = id => (Object.prototype.hasOwnProperty.call(corralVisible, id) ? corralVisible[id] : loteVisible(id));
  const filasPes = {};
  for (const f of pesf.rows) {
    if (!lugarVisible(f.corral_id || f.lote_id)) continue;
    const o = { pastoreoId: f.pastoreo_id, loteId: f.lote_id, campoId: f.campo_id || '', categoriaId: f.categoria_id, cab: pastNum(f.cab), kg: pastNum(f.kg) };
    if (f.rodeo_id) o.rodeoId = f.rodeo_id;
    if (f.corral_id) o.corralId = f.corral_id;
    (filasPes[f.pesada_id] = filasPes[f.pesada_id] || []).push(o);
  }
  const compsPorRac = {};
  for (const c of rcomp.rows) (compsPorRac[c.racion_id] = compsPorRac[c.racion_id] || []).push({ insumoId: c.insumo_id, pctIncl: pastNum(c.pct_incl) });
  return {
    gan_pastoreos: pastoreos,
    gan_categorias: cats.rows.map(c => ({ id: c.id, nombre: c.nombre, orden: c.orden, activo: c.activo })),
    gan_negocios: negs.rows.map(n => ({ id: n.id, empresaId, nombre: n.nombre, activo: n.activo, tenencia: n.tenencia, socio: n.socio, ambito: n.ambito })),
    gan_rodeos: rods.rows.map(r => ({ id: r.id, empresaId, negocioId: r.negocio_id || '', nombre: r.nombre, activo: r.activo, obs: r.obs,
      creado: pastIso(r.creado), actualizado: pastIso(r.actualizado) })),
    gan_raciones: racs.rows.map(r => ({ id: r.id, empresaId, nombre: r.nombre, componentes: compsPorRac[r.id] || [], activa: r.activa,
      obs: r.obs, creado: pastIso(r.creado), actualizado: pastIso(r.actualizado) })),
    gan_insumos_ms: ms.rows.map(r => ({ empresaId, insumoId: r.id, pctMS: pastNum(r.pct_ms) })),
    gan_superficie: sup.rows.filter(r => loteVisible(r.lote_id)).map(r => ({ empresaId, campaniaId: r.campania_id, loteId: r.lote_id, ganadera: r.ganadera })),
    gan_recurso: rec.rows.filter(r => loteVisible(r.lote_id)).map(r => ({ empresaId, campaniaId: r.campania_id, loteId: r.lote_id, tipoActividadId: r.tipo_actividad_id })),
    gan_tasas: tas.rows.map(r => ({ empresaId, tipoActividadId: r.tipo_actividad_id, tcb: pastNum(r.tcb), fecha: pastFechaOut(r.fecha, null) })),
    gan_cfg: cfg.rows.length ? [Object.assign({}, cfg.rows[0].datos, { empresaId })] : [],
    gan_pendientes: pend.rows.length ? [{ empresaId, items: pend.rows[0].items || [] }] : [],
    gan_corrales: cors.rows.filter(k => corralVisible[k.id]).map(k => {
      const o = { id: k.id, empresaId, campoId: k.campo_id, nombre: k.nombre, tipo: k.tipo, activo: k.activo, obs: k.obs,
        creado: pastIso(k.creado), actualizado: pastIso(k.actualizado) };
      if (k.capacidad != null) o.capacidad = k.capacidad;
      return o;
    }),
    gan_reservas: ress.rows.filter(r => loteVisible(r.lote_id)).map(r => ({ id: r.id, empresaId, campaniaId: r.campania_id, loteId: r.lote_id,
      campoId: r.campo_id || '', tipoActividadId: r.tipo_actividad_id, fecha: pastFechaOut(r.fecha, null), tipo: r.tipo, cant: r.cant,
      kgUnidad: pastNum(r.kg_unidad), pctMS: pastNum(r.pct_ms), ha: pastNum(r.ha), obs: r.obs, creado: pastIso(r.creado), actualizado: pastIso(r.actualizado) })),
    gan_pesadas: pes.rows.map(x => ({ id: x.id, empresaId, campaniaId: x.campania_id, trimestre: x.trimestre, fechaRef: pastFechaOut(x.fecha_ref, null),
      filas: filasPes[x.id] || [], creado: pastIso(x.creado), actualizado: pastIso(x.actualizado) })),
  };
}

app.get('/api/pastoreos/datos', async (req, res) => {
  try {
    const empresaId = req.query.empresaId;
    const c = await pastContexto(req, res, empresaId, 'ver'); if (!c) return;
    res.json(await pastLeerTodo(pool, empresaId, c.permiso));
  } catch (err) {
    console.error('/api/pastoreos/datos GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ── Escritura de un pastoreo (documento completo) ────────────────────────────
async function pastEscribir(db, empresaId, d) {
  const lotes = lotesDeDoc(d);
  if (!d.id) throw Object.assign(new Error('pastoreo sin id'), { http: 400, msg: 'Pastoreo sin identificador' });
  if (!lotes.length) throw Object.assign(new Error('pastoreo sin lote'), { http: 400, msg: 'El pastoreo no tiene lote' });
  const lr = await db.query(`SELECT campo_id FROM lotes WHERE id = $1 AND empresa_id = $2
                             UNION ALL SELECT campo_id FROM pastoreo_corrales WHERE id = $1 AND empresa_id = $2`, [d.loteId || lotes[0], empresaId]);
  const campoId = lr.rows.length ? lr.rows[0].campo_id : (d.campoId || null);
  await db.query(
    `INSERT INTO pastoreos (id, empresa_id, campania_id, campo_id, lote_id, lote_ids, num, tipo_actividad_id, origen, importado, creado, actualizado, corral_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$11,$10, now(), $12)
     ON CONFLICT (id, empresa_id) DO UPDATE SET campania_id=$3, campo_id=$4, lote_id=$5, lote_ids=$6, num=$7,
       tipo_actividad_id=$8, origen=$9, importado=$11, creado=COALESCE(pastoreos.creado, $10), actualizado=now(), corral_id=$12`,
    [d.id, empresaId, d.campaniaId || null, campoId, d.loteId || lotes[0],
     (Array.isArray(d.loteIds) && d.loteIds.length) ? d.loteIds : null,
     pastNum(d.num) != null ? Math.round(pastNum(d.num)) : null, d.tipoActividadId || null, pastTxt(d.origen),
     d.creado || null, d.importado === true, d.corralId || null]);
  // hijos: se reemplazan enteros (el documento es la verdad)
  await db.query('DELETE FROM pastoreo_movimientos WHERE pastoreo_id = $1 AND empresa_id = $2', [d.id, empresaId]);
  await db.query('DELETE FROM pastoreo_suplementos WHERE pastoreo_id = $1 AND empresa_id = $2', [d.id, empresaId]);
  const movs = Array.isArray(d.movs) ? d.movs : [];
  for (let i = 0; i < movs.length; i++) {
    const m = movs[i] || {};
    const f = pastFecha(m.fecha);
    await db.query(
      `INSERT INTO pastoreo_movimientos (pastoreo_id, empresa_id, id, orden, fecha, fecha_txt, tipo, categoria_id, rodeo_id, cab, kg, obs, cambio_id, cierra,
                                         kg_origen, kg_destino, destino_lote_id, destino_rodeo_id, a_term)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [d.id, empresaId, m.id || ('m' + i), i, f[0], f[1], pastTxt(m.tipo), m.categoriaId || null, m.rodeoId || null,
       pastNum(m.cab), pastNum(m.kg), pastTxt(m.obs), m.cambioId || null, m.cierra === true,
       pastNum(m.kgOrigen), pastNum(m.kgDestino), m.destinoLoteId || null, m.destinoRodeoId || null, m.aTerm === true]);
  }
  const supl = Array.isArray(d.supl) ? d.supl : [];
  for (let i = 0; i < supl.length; i++) {
    const s = supl[i] || {};
    const f = pastFecha(s.fecha), sid = s.id || ('s' + i);
    await db.query(
      `INSERT INTO pastoreo_suplementos (pastoreo_id, empresa_id, id, orden, fecha, fecha_txt, insumo_id, racion_id, racion_nombre, kg_tc, pct_ms, humedad, remito, obs)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [d.id, empresaId, sid, i, f[0], f[1], s.insumoId || null, s.racionId || null,
       s.racionNombre != null ? String(s.racionNombre) : null, pastNum(s.kgTC), pastNum(s.pctMS), pastNum(s.humedad),
       s.remito != null ? String(s.remito) : null, pastTxt(s.obs)]);
    const comp = Array.isArray(s.comp) ? s.comp : [];
    for (let j = 0; j < comp.length; j++) {
      const c = comp[j] || {};
      if (!c.insumoId) continue;
      await db.query(
        `INSERT INTO pastoreo_suplemento_componentes (pastoreo_id, empresa_id, suplemento_id, orden, insumo_id, pct_incl, pct_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [d.id, empresaId, sid, j, c.insumoId, pastNum(c.pctIncl), pastNum(c.pctMS)]);
    }
  }
}

function pastError(res, err, donde) {
  if (err && err.http) return res.status(err.http).json({ error: err.msg });
  const u = uniqueViolation(err); if (u) return res.status(409).json({ error: u });
  if (err && err.code === '23503') {
    const c = String(err.constraint || '');
    const msg = /categoria/.test(c) ? 'Hay movimientos con una categoría de hacienda que no existe en el sistema'
      : /rodeo/.test(c) ? 'Hay movimientos con un rodeo que no existe o que no se puede borrar porque tiene movimientos'
      : /negocio/.test(c) ? 'La unidad de negocio tiene rodeos: dala de baja en lugar de eliminarla'
      : /campania/.test(c) ? 'La campaña no existe en el sistema'
      : (fkViolation(err) || 'Hay datos asociados que lo impiden');
    return res.status(409).json({ error: msg });
  }
  if (err && (err.code === '22P02' || err.code === '22003' || err.code === '23514' || err.code === '22007' || err.code === '22008'))
    return res.status(400).json({ error: 'Hay un dato con formato inválido' });
  console.error(donde + ' error:', err);
  return res.status(500).json({ error: 'Error interno del servidor' });
}

// Guarda uno o varios pastoreos en una transacción (un pase escribe el origen y
// el destino juntos). importacion=true: carga única del histórico, solo
// admin_general y solo si la empresa todavía no tiene pastoreos.
app.post('/api/pastoreos/guardar', async (req, res) => {
  const b = req.body || {}, empresaId = b.empresaId;
  const c = await pastContexto(req, res, empresaId, 'cargar').catch(err => { pastError(res, err, '/api/pastoreos/guardar'); return null; });
  if (!c) return;
  const docs = Array.isArray(b.docs) ? b.docs : [];
  if (!docs.length) return res.status(400).json({ error: 'No hay pastoreos para guardar' });
  const client = await pool.connect();
  try {
    if (b.importacion) {
      if (c.sesion.rol !== 'admin_general') return res.status(403).json({ error: 'La carga del histórico la hace el equipo Puntal' });
      const ya = await client.query('SELECT 1 FROM pastoreos WHERE empresa_id = $1 LIMIT 1', [empresaId]);
      if (ya.rows.length) return res.status(409).json({ error: 'Esta empresa ya tiene pastoreos: el histórico se importa una sola vez' });
    }
    // campos: los lotes nuevos y los que ya tenía cada pastoreo tienen que ser de campos habilitados
    const ids = docs.map(d => d && d.id).filter(Boolean);
    const prev = ids.length ? await client.query('SELECT lote_id, lote_ids FROM pastoreos WHERE empresa_id = $1 AND id = ANY($2::text[])', [empresaId, ids]) : { rows: [] };
    let lotes = [];
    const recursos = Array.isArray(b.recursos) ? b.recursos.filter(x => x && x.loteId && x.campaniaId) : [];
    for (const d of docs) lotes = lotes.concat(lotesDeDoc(d));
    for (const x of recursos) lotes.push(x.loteId);
    for (const p of prev.rows) lotes = lotes.concat(p.lote_ids && p.lote_ids.length ? p.lote_ids : [p.lote_id]);
    const ajenos = await pastLotesAjenos(client, c.permiso, empresaId, [...new Set(lotes)]);
    if (ajenos.length) return res.status(403).json({ error: pastMsgAjenos(ajenos) });

    await client.query('BEGIN');
    for (const d of docs) await pastEscribir(client, empresaId, d);
    // recurso actual de los lotes (BUILD 61): se guarda junto con el pastoreo
    for (const x of recursos) {
      if (x.tipoActividadId) await PAST_COLS.recurso.guardar(client, empresaId, x);
      else await PAST_COLS.recurso.borrar(client, empresaId, x);
    }
    if (b.importacion && b.pendientes) {
      await client.query(
        `INSERT INTO pastoreo_pendientes (empresa_id, items) VALUES ($1, $2::jsonb)
         ON CONFLICT (empresa_id) DO UPDATE SET items = $2::jsonb`, [empresaId, JSON.stringify(b.pendientes.items || [])]);
    }
    if (b.importacion && Array.isArray(b.insumosMs)) {
      for (const x of b.insumosMs) {
        if (!x || !x.insumoId || pastNum(x.pctMS) == null) continue;
        await client.query('UPDATE insumos SET pct_ms = $3 WHERE id = $1 AND empresa_id = $2 AND pct_ms IS NULL', [x.insumoId, empresaId, pastNum(x.pctMS)]);
      }
    }
    await client.query('COMMIT');
    res.json({ status: 'ok', guardados: docs.length });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    pastError(res, err, '/api/pastoreos/guardar');
  } finally {
    client.release();
  }
});

app.delete('/api/pastoreos/:id', async (req, res) => {
  const empresaId = req.query.empresaId;
  try {
    const c = await pastContexto(req, res, empresaId, 'administrar'); if (!c) return;
    const p = await pool.query('SELECT lote_id, lote_ids FROM pastoreos WHERE id = $1 AND empresa_id = $2', [req.params.id, empresaId]);
    if (!p.rows.length) return res.status(404).json({ error: 'El pastoreo no existe' });
    const ajenos = await pastLotesAjenos(pool, c.permiso, empresaId, p.rows[0].lote_ids && p.rows[0].lote_ids.length ? p.rows[0].lote_ids : [p.rows[0].lote_id]);
    if (ajenos.length) return res.status(403).json({ error: pastMsgAjenos(ajenos) });
    await pool.query('DELETE FROM pastoreos WHERE id = $1 AND empresa_id = $2', [req.params.id, empresaId]);
    res.json({ status: 'ok' });
  } catch (err) { pastError(res, err, '/api/pastoreos DELETE'); }
});

// ── Catálogos y correcciones (una fila por llamada) ──────────────────────────
// POST /api/pastoreos/:col          { empresaId, rec }     alta o modificación
// DELETE /api/pastoreos/:col/borrar { empresaId, ... }     baja (POST, la clave puede ser compuesta)
const PAST_COLS = {
  categorias: {
    nivel: 'cargar', soloAdminGeneral: true,
    async guardar(db, emp, r) {
      if (!r.id || !String(r.nombre || '').trim()) throw Object.assign(new Error(), { http: 400, msg: 'Escribí un nombre.' });
      await db.query(`INSERT INTO categorias_hacienda (id, nombre, orden, activo) VALUES ($1,$2,$3,$4)
                      ON CONFLICT (id) DO UPDATE SET nombre=$2, orden=$3, activo=$4`,
        [r.id, String(r.nombre).trim(), Math.round(pastNum(r.orden) || 0), r.activo !== false]);
    },
    async borrar(db, emp, k) {
      const u = await db.query('SELECT 1 FROM pastoreo_movimientos WHERE categoria_id = $1 LIMIT 1', [k.id]);
      if (u.rows.length) throw Object.assign(new Error(), { http: 409, msg: 'La categoría tiene movimientos en alguna empresa: dala de baja en lugar de eliminarla.' });
      await db.query('DELETE FROM categorias_hacienda WHERE id = $1', [k.id]);
    },
  },
  // BUILD 77/87: id = UN de Maestros; se guardan tenencia, socio y ámbito (nombre solo en el catálogo local)
  negocios: {
    nivel: 'cargar',
    async guardar(db, emp, r) {
      if (!r.id) throw Object.assign(new Error(), { http: 400, msg: 'Falta la unidad de negocio.' });
      if (r.tenencia === 'capitalizada' && !String(r.socio || '').trim()) throw Object.assign(new Error(), { http: 400, msg: 'Con tenencia capitalizada, el socio es obligatorio.' });
      await db.query(`INSERT INTO negocios_ganaderos (id, empresa_id, nombre, activo, tenencia, socio, ambito) VALUES ($1,$2,$3,$4,$5,$6,$7)
                      ON CONFLICT (id, empresa_id) DO UPDATE SET nombre=$3, activo=$4, tenencia=$5, socio=$6, ambito=$7`,
        [r.id, emp, pastTxt(r.nombre).trim(), r.activo !== false, pastTxt(r.tenencia), pastTxt(r.socio).trim(), pastTxt(r.ambito)]);
    },
    async borrar(db, emp, k) { await db.query('DELETE FROM negocios_ganaderos WHERE id = $1 AND empresa_id = $2', [k.id, emp]); },
  },
  rodeos: {
    nivel: 'cargar',
    async guardar(db, emp, r) {
      if (!r.id || !String(r.nombre || '').trim()) throw Object.assign(new Error(), { http: 400, msg: 'Escribí un nombre.' });
      await db.query(`INSERT INTO rodeos (id, empresa_id, negocio_id, nombre, activo, obs, creado, actualizado) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                      ON CONFLICT (id, empresa_id) DO UPDATE SET negocio_id=$3, nombre=$4, activo=$5, obs=$6, actualizado=$8`,
        [r.id, emp, r.negocioId || null, String(r.nombre).trim(), r.activo !== false, pastTxt(r.obs), r.creado || new Date().toISOString(), r.actualizado || new Date().toISOString()]);
    },
    async borrar(db, emp, k) { await db.query('DELETE FROM rodeos WHERE id = $1 AND empresa_id = $2', [k.id, emp]); },
  },
  raciones: {
    nivel: 'cargar',
    async guardar(db, emp, r) {
      if (!r.id || !String(r.nombre || '').trim()) throw Object.assign(new Error(), { http: 400, msg: 'Escribí un nombre.' });
      await db.query(`INSERT INTO raciones (id, empresa_id, nombre, activa, obs, creado, actualizado) VALUES ($1,$2,$3,$4,$5,$6,$7)
                      ON CONFLICT (id, empresa_id) DO UPDATE SET nombre=$3, activa=$4, obs=$5, actualizado=$7`,
        [r.id, emp, String(r.nombre).trim(), r.activa !== false, pastTxt(r.obs), r.creado || new Date().toISOString(), r.actualizado || new Date().toISOString()]);
      await db.query('DELETE FROM racion_componentes WHERE racion_id = $1 AND empresa_id = $2', [r.id, emp]);
      const cs = Array.isArray(r.componentes) ? r.componentes : [];
      for (let i = 0; i < cs.length; i++) {
        if (!cs[i] || !cs[i].insumoId) continue;
        await db.query('INSERT INTO racion_componentes (racion_id, empresa_id, orden, insumo_id, pct_incl) VALUES ($1,$2,$3,$4,$5)',
          [r.id, emp, i, cs[i].insumoId, pastNum(cs[i].pctIncl)]);
      }
    },
    async borrar(db, emp, k) {
      const u = await db.query('SELECT 1 FROM pastoreo_suplementos WHERE racion_id = $1 AND empresa_id = $2 LIMIT 1', [k.id, emp]);
      if (u.rows.length) throw Object.assign(new Error(), { http: 409, msg: 'Tiene entregas: dala de baja en lugar de eliminarla.' });
      await db.query('DELETE FROM raciones WHERE id = $1 AND empresa_id = $2', [k.id, emp]);
    },
  },
  // % MS: dato del insumo; lo carga cualquiera con "cargar" en la herramienta (decisión del cliente)
  'insumos-ms': {
    nivel: 'cargar', borrarNivel: 'cargar',
    async guardar(db, emp, r) {
      const pm = pastNum(r.pctMS);
      if (pm == null || pm <= 0 || pm > 100) throw Object.assign(new Error(), { http: 400, msg: 'El % MS tiene que estar entre 1 y 100.' });
      const u = await db.query('UPDATE insumos SET pct_ms = $3 WHERE id = $1 AND empresa_id = $2', [r.insumoId, emp, pm]);
      if (!u.rowCount) throw Object.assign(new Error(), { http: 404, msg: 'El insumo no existe' });
    },
    async borrar(db, emp, k) { await db.query('UPDATE insumos SET pct_ms = NULL WHERE id = $1 AND empresa_id = $2', [k.insumoId, emp]); },
  },
  superficie: {
    nivel: 'cargar', borrarNivel: 'cargar', porLote: true,
    async guardar(db, emp, r) {
      await db.query(`INSERT INTO pastoreo_superficie (empresa_id, campania_id, lote_id, ganadera) VALUES ($1,$2,$3,$4)
                      ON CONFLICT (empresa_id, campania_id, lote_id) DO UPDATE SET ganadera=$4`, [emp, r.campaniaId, r.loteId, r.ganadera === true]);
    },
    async borrar(db, emp, k) { await db.query('DELETE FROM pastoreo_superficie WHERE empresa_id=$1 AND campania_id=$2 AND lote_id=$3', [emp, k.campaniaId, k.loteId]); },
  },
  recurso: {
    nivel: 'cargar', borrarNivel: 'cargar', porLote: true,
    async guardar(db, emp, r) {
      if (!r.tipoActividadId) throw Object.assign(new Error(), { http: 400, msg: 'Elegí el recurso.' });
      await db.query(`INSERT INTO pastoreo_recurso (empresa_id, campania_id, lote_id, tipo_actividad_id) VALUES ($1,$2,$3,$4)
                      ON CONFLICT (empresa_id, campania_id, lote_id) DO UPDATE SET tipo_actividad_id=$4`, [emp, r.campaniaId, r.loteId, r.tipoActividadId]);
    },
    async borrar(db, emp, k) { await db.query('DELETE FROM pastoreo_recurso WHERE empresa_id=$1 AND campania_id=$2 AND lote_id=$3', [emp, k.campaniaId, k.loteId]); },
  },
  tasas: {
    nivel: 'cargar', borrarNivel: 'cargar',
    async guardar(db, emp, r) {
      const v = pastNum(r.tcb);
      if (v == null || v < 0 || v > 300) throw Object.assign(new Error(), { http: 400, msg: 'La tasa de crecimiento tiene que estar entre 0 y 300 kg MS/ha/día.' });
      await db.query(`INSERT INTO pastoreo_tasas (empresa_id, tipo_actividad_id, tcb, fecha) VALUES ($1,$2,$3,$4)
                      ON CONFLICT (empresa_id, tipo_actividad_id) DO UPDATE SET tcb=$3, fecha=$4`, [emp, r.tipoActividadId, v, pastFecha(r.fecha)[0]]);
    },
    async borrar(db, emp, k) { await db.query('DELETE FROM pastoreo_tasas WHERE empresa_id=$1 AND tipo_actividad_id=$2', [emp, k.tipoActividadId]); },
  },
  config: {
    nivel: 'cargar',
    async guardar(db, emp, r) {
      const d = Object.assign({}, r); delete d.empresaId;
      await db.query(`INSERT INTO pastoreo_config (empresa_id, datos) VALUES ($1,$2::jsonb)
                      ON CONFLICT (empresa_id) DO UPDATE SET datos=$2::jsonb`, [emp, JSON.stringify(d)]);
    },
  },
  corrales: {
    nivel: 'cargar', porCampo: true,
    async guardar(db, emp, r) {
      if (!r.id || !String(r.nombre || '').trim()) throw Object.assign(new Error(), { http: 400, msg: 'Escribí un nombre.' });
      if (['inicio', 'recria', 'terminacion'].indexOf(r.tipo) < 0) throw Object.assign(new Error(), { http: 400, msg: 'Elegí el tipo (Inicio, Recría o Terminación).' });
      const c = await db.query('SELECT 1 FROM campos WHERE id = $1 AND empresa_id = $2', [r.campoId, emp]);
      if (!c.rows.length) throw Object.assign(new Error(), { http: 400, msg: 'Elegí el campo.' });
      const l = await db.query('SELECT 1 FROM lotes WHERE empresa_id = $1 AND trim(lower(nombre)) = trim(lower($2))', [emp, String(r.nombre)]);
      if (l.rows.length) throw Object.assign(new Error(), { http: 409, msg: '“' + String(r.nombre).trim() + '” es el nombre de un lote: elegí otro para no confundirlos.' });
      const ex = await db.query('SELECT campo_id FROM pastoreo_corrales WHERE id = $1 AND empresa_id = $2', [r.id, emp]);
      if (ex.rows.length && ex.rows[0].campo_id !== r.campoId) {
        const u = await db.query('SELECT 1 FROM pastoreos WHERE empresa_id = $1 AND (corral_id = $2 OR lote_id = $2) LIMIT 1', [emp, r.id]);
        if (u.rows.length) throw Object.assign(new Error(), { http: 409, msg: 'El corral tiene pastoreos: no se puede cambiar de campo.' });
      }
      const cap = pastNum(r.capacidad);
      await db.query(`INSERT INTO pastoreo_corrales (id, empresa_id, campo_id, nombre, tipo, capacidad, activo, obs, creado, actualizado)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
                      ON CONFLICT (id, empresa_id) DO UPDATE SET campo_id=$3, nombre=$4, tipo=$5, capacidad=$6, activo=$7, obs=$8, actualizado=$10`,
        [r.id, emp, r.campoId, String(r.nombre).trim(), r.tipo, cap != null ? Math.round(cap) : null, r.activo !== false, pastTxt(r.obs),
         r.creado || new Date().toISOString(), r.actualizado || new Date().toISOString()]);
    },
    async borrar(db, emp, k) {
      const u = await db.query('SELECT 1 FROM pastoreos WHERE empresa_id = $1 AND (corral_id = $2 OR lote_id = $2) LIMIT 1', [emp, k.id]);
      if (u.rows.length) throw Object.assign(new Error(), { http: 409, msg: 'Tiene pastoreos: dalo de baja en lugar de eliminarlo.' });
      await db.query('DELETE FROM pastoreo_corrales WHERE id = $1 AND empresa_id = $2', [k.id, emp]);
    },
  },
  reservas: {
    nivel: 'cargar', porLote: true,
    async guardar(db, emp, r) {
      const f = pastFecha(r.fecha)[0];
      if (!r.id || !r.loteId || !f) throw Object.assign(new Error(), { http: 400, msg: 'Faltan el lote o la fecha de la reserva.' });
      if (['rollo', 'fardo'].indexOf(r.tipo) < 0) throw Object.assign(new Error(), { http: 400, msg: 'Elegí el tipo.' });
      const cant = pastNum(r.cant), kg = pastNum(r.kgUnidad), pct = pastNum(r.pctMS), ha = pastNum(r.ha);
      if (cant == null || cant <= 0 || Math.round(cant) !== cant) throw Object.assign(new Error(), { http: 400, msg: 'La cantidad tiene que ser un número entero mayor que cero.' });
      if (kg == null || kg <= 0 || kg > 2000) throw Object.assign(new Error(), { http: 400, msg: 'Cargá los kg por unidad (entre 1 y 2.000).' });
      if (pct == null || pct <= 0 || pct > 100) throw Object.assign(new Error(), { http: 400, msg: 'Cargá el % MS (mayor que 0 y hasta 100).' });
      if (ha == null || ha <= 0) throw Object.assign(new Error(), { http: 400, msg: 'Cargá la superficie destinada a la reserva (mayor que cero).' });
      const l = await db.query('SELECT campo_id FROM lotes WHERE id = $1 AND empresa_id = $2', [r.loteId, emp]);
      if (!l.rows.length) throw Object.assign(new Error(), { http: 400, msg: 'El lote no es de esta empresa.' });
      await db.query(`INSERT INTO pastoreo_reservas (id, empresa_id, campania_id, lote_id, campo_id, tipo_actividad_id, fecha, tipo, cant, kg_unidad, pct_ms, ha, obs, creado, actualizado)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
                      ON CONFLICT (id, empresa_id) DO UPDATE SET campania_id=$3, lote_id=$4, campo_id=$5, tipo_actividad_id=$6, fecha=$7, tipo=$8,
                        cant=$9, kg_unidad=$10, pct_ms=$11, ha=$12, obs=$13, actualizado=$15`,
        [r.id, emp, r.campaniaId || null, r.loteId, l.rows[0].campo_id, r.tipoActividadId || null, f, r.tipo, cant, kg, pct, ha, pastTxt(r.obs),
         r.creado || new Date().toISOString(), r.actualizado || new Date().toISOString()]);
    },
    async borrar(db, emp, k) { await db.query('DELETE FROM pastoreo_reservas WHERE id = $1 AND empresa_id = $2', [k.id, emp]); },
  },
  pesadas: {
    nivel: 'cargar',
    async guardar(db, emp, r) {
      const f = pastFecha(r.fechaRef)[0];
      if (!r.id || !r.campaniaId || ['JAS', 'OND', 'EFM', 'AMJ'].indexOf(r.trimestre) < 0 || !f) throw Object.assign(new Error(), { http: 400, msg: 'Faltan la campaña, el trimestre o la fecha de referencia.' });
      const filas = Array.isArray(r.filas) ? r.filas : [];
      for (const x of filas) {
        const kg = pastNum(x && x.kg);
        if (kg == null || kg <= 0 || kg > 1200) throw Object.assign(new Error(), { http: 400, msg: 'El kg/cab tiene que estar entre 1 y 1.200.' });
      }
      await db.query(`INSERT INTO pastoreo_pesadas (id, empresa_id, campania_id, trimestre, fecha_ref, creado, actualizado) VALUES ($1,$2,$3,$4,$5,$6,$7)
                      ON CONFLICT (id, empresa_id) DO UPDATE SET campania_id=$3, trimestre=$4, fecha_ref=$5, actualizado=$7`,
        [r.id, emp, r.campaniaId, r.trimestre, f, r.creado || new Date().toISOString(), r.actualizado || new Date().toISOString()]);
      await db.query('DELETE FROM pastoreo_pesada_filas WHERE pesada_id = $1 AND empresa_id = $2', [r.id, emp]);
      for (let i = 0; i < filas.length; i++) {
        const x = filas[i];
        await db.query(`INSERT INTO pastoreo_pesada_filas (pesada_id, empresa_id, orden, pastoreo_id, lote_id, campo_id, corral_id, rodeo_id, categoria_id, cab, kg)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [r.id, emp, i, x.pastoreoId || null, x.loteId || null, x.campoId || null, x.corralId || null, x.rodeoId || null, x.categoriaId || null, pastNum(x.cab), pastNum(x.kg)]);
      }
    },
    async borrar(db, emp, k) { await db.query('DELETE FROM pastoreo_pesadas WHERE id = $1 AND empresa_id = $2', [k.id, emp]); },
  },
  pendientes: {
    nivel: 'cargar',
    async guardar(db, emp, r) {
      await db.query(`INSERT INTO pastoreo_pendientes (empresa_id, items) VALUES ($1,$2::jsonb)
                      ON CONFLICT (empresa_id) DO UPDATE SET items=$2::jsonb`, [emp, JSON.stringify(Array.isArray(r.items) ? r.items : [])]);
    },
  },
};

app.post('/api/pastoreos/catalogo/:col', async (req, res) => {
  const b = req.body || {}, empresaId = b.empresaId, cfg = PAST_COLS[req.params.col];
  try {
    if (!cfg) return res.status(404).json({ error: 'Colección desconocida' });
    const c = await pastContexto(req, res, empresaId, cfg.nivel); if (!c) return;
    if (cfg.soloAdminGeneral && c.sesion.rol !== 'admin_general')
      return res.status(403).json({ error: 'Las categorías de hacienda son generales: solo el equipo Puntal las crea o modifica.' });
    const r = b.rec || {};
    if (req.params.col === 'pesadas' && (c.permiso.campoIds || []).length) {
      const ajenos = await pastLotesAjenos(pool, c.permiso, empresaId, (Array.isArray(r.filas) ? r.filas : []).map(x => x && (x.corralId || x.loteId)));
      if (ajenos.length) return res.status(403).json({ error: pastMsgAjenos(ajenos) });
    }
    if (cfg.porCampo && !campoHabilitado(c.permiso, r.campoId)) return res.status(403).json({ error: 'Tu usuario no tiene habilitado ese campo.' });
    if (cfg.porLote) {
      const ajenos = await pastLotesAjenos(pool, c.permiso, empresaId, [r.loteId]);
      if (ajenos.length) return res.status(403).json({ error: pastMsgAjenos(ajenos) });
    }
    await cfg.guardar(pool, empresaId, r);
    res.json({ status: 'ok' });
  } catch (err) { pastError(res, err, '/api/pastoreos/catalogo/' + req.params.col); }
});

app.post('/api/pastoreos/catalogo/:col/borrar', async (req, res) => {
  const b = req.body || {}, empresaId = b.empresaId, cfg = PAST_COLS[req.params.col];
  try {
    if (!cfg || !cfg.borrar) return res.status(404).json({ error: 'Colección desconocida' });
    const c = await pastContexto(req, res, empresaId, cfg.borrarNivel || 'administrar'); if (!c) return;
    if (cfg.soloAdminGeneral && c.sesion.rol !== 'admin_general')
      return res.status(403).json({ error: 'Las categorías de hacienda son generales: solo el equipo Puntal las crea o modifica.' });
    const k = b.clave || {};
    if (cfg.porLote) {
      const ajenos = await pastLotesAjenos(pool, c.permiso, empresaId, [k.loteId]);
      if (ajenos.length) return res.status(403).json({ error: pastMsgAjenos(ajenos) });
    }
    await cfg.borrar(pool, empresaId, k);
    res.json({ status: 'ok' });
  } catch (err) { pastError(res, err, '/api/pastoreos/catalogo/' + req.params.col + '/borrar'); }
});

// Categorías de hacienda desde Maestros (cliente BUILD 13): catálogo general,
// lo ve cualquier usuario logueado y lo edita solo admin_general.
app.get('/api/categorias-hacienda', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    const r = await pool.query(
      `SELECT c.id, c.nombre, c.orden, c.activo, (SELECT count(*) FROM pastoreo_movimientos m WHERE m.categoria_id = c.id)::int AS movimientos
         FROM categorias_hacienda c ORDER BY c.orden, c.nombre`);
    res.json(r.rows);
  } catch (err) { pastError(res, err, '/api/categorias-hacienda GET'); }
});
app.put('/api/categorias-hacienda/:id', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Las categorías de hacienda son generales: solo el equipo Puntal las crea o modifica.' });
    const b = req.body || {};
    const orden = pastNum(b.orden);
    if (orden == null || orden < 1 || Math.round(orden) !== orden) return res.status(400).json({ error: 'El orden tiene que ser un número entero mayor que cero.' });
    if (String(b.nombre || '').trim().length > 40) return res.status(400).json({ error: 'El nombre puede tener hasta 40 caracteres.' });
    await PAST_COLS.categorias.guardar(pool, null, { id: req.params.id, nombre: b.nombre, orden, activo: b.activo });
    res.json({ status: 'ok' });
  } catch (err) { pastError(res, err, '/api/categorias-hacienda PUT'); }
});
app.delete('/api/categorias-hacienda/:id', async (req, res) => {
  try {
    const sesion = await obtenerSesion(req);
    if (!sesion) return res.status(401).json({ error: 'No autenticado' });
    if (sesion.rol !== 'admin_general') return res.status(403).json({ error: 'Las categorías de hacienda son generales: solo el equipo Puntal las crea o modifica.' });
    await PAST_COLS.categorias.borrar(pool, null, { id: req.params.id });
    res.json({ status: 'ok' });
  } catch (err) { pastError(res, err, '/api/categorias-hacienda DELETE'); }
});

// Restaurar un respaldo descargado desde el tablero: reemplaza los datos propios
// de la empresa en una transacción. Las categorías solo las agrega o modifica
// admin_general. Para usuarios con campos restringidos no se permite (pisaría
// pastoreos de campos que no ve).
app.post('/api/pastoreos/restaurar', async (req, res) => {
  const b = req.body || {}, empresaId = b.empresaId, d = b.datos || {};
  const c = await pastContexto(req, res, empresaId, 'administrar').catch(err => { pastError(res, err, '/api/pastoreos/restaurar'); return null; });
  if (!c) return;
  if ((c.permiso.campoIds || []).length) return res.status(403).json({ error: 'Para restaurar un respaldo necesitás acceso a todos los campos de la empresa.' });
  const arr = k => (Array.isArray(d[k]) ? d[k] : []).filter(x => x && x.empresaId === empresaId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (c.sesion.rol === 'admin_general' && Array.isArray(d.gan_categorias)) {
      for (const x of d.gan_categorias) if (x && x.id && x.nombre) await PAST_COLS.categorias.guardar(client, empresaId, x);
    }
    for (const t of ['pastoreos', 'raciones', 'rodeos', 'negocios_ganaderos', 'pastoreo_superficie', 'pastoreo_recurso',
                     'pastoreo_tasas', 'pastoreo_config', 'pastoreo_pendientes', 'pastoreo_reservas', 'pastoreo_pesadas', 'pastoreo_corrales'])
      await client.query('DELETE FROM ' + t + ' WHERE empresa_id = $1', [empresaId]);
    await client.query('UPDATE insumos SET pct_ms = NULL WHERE empresa_id = $1', [empresaId]);
    for (const x of arr('gan_negocios')) await PAST_COLS.negocios.guardar(client, empresaId, x);
    for (const x of arr('gan_rodeos')) await PAST_COLS.rodeos.guardar(client, empresaId, x);
    for (const x of arr('gan_raciones')) await PAST_COLS.raciones.guardar(client, empresaId, x);
    for (const x of arr('gan_insumos_ms')) {
      const pm = pastNum(x.pctMS != null ? x.pctMS : (typeof x.humedad === 'number' ? Math.round((1 - x.humedad) * 10000) / 100 : null));
      if (pm != null && pm > 0 && pm <= 100) await client.query('UPDATE insumos SET pct_ms = $3 WHERE id = $1 AND empresa_id = $2', [x.insumoId, empresaId, pm]);
    }
    for (const x of arr('gan_superficie')) await PAST_COLS.superficie.guardar(client, empresaId, x);
    for (const x of arr('gan_recurso')) if (x.tipoActividadId) await PAST_COLS.recurso.guardar(client, empresaId, x);
    for (const x of arr('gan_tasas')) if (pastNum(x.tcb) != null) await PAST_COLS.tasas.guardar(client, empresaId, x);
    const cf = arr('gan_cfg'); if (cf.length) await PAST_COLS.config.guardar(client, empresaId, cf[0]);
    const pe = arr('gan_pendientes'); if (pe.length) await PAST_COLS.pendientes.guardar(client, empresaId, pe[0]);
    for (const x of arr('gan_corrales')) await PAST_COLS.corrales.guardar(client, empresaId, x);
    for (const x of arr('gan_reservas')) await PAST_COLS.reservas.guardar(client, empresaId, x);
    for (const x of arr('gan_pesadas')) await PAST_COLS.pesadas.guardar(client, empresaId, x);
    for (const x of arr('gan_pastoreos')) await pastEscribir(client, empresaId, x);
    await client.query('COMMIT');
    res.json({ status: 'ok', pastoreos: arr('gan_pastoreos').length });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    pastError(res, err, '/api/pastoreos/restaurar');
  } finally {
    client.release();
  }
});

const PORT = process.env.PORT || 8080;
// ─────────────────────────────────────────────────────────────────────────────
// REGISTRO DE LLUVIAS Y NAPA (lluvias_napa.html, migración 026)
// Niveles (los mismos guards del tablero): ver lee; cargar registra lluvias/napa,
// crea y edita pluviómetros (también los de la empresa, sin campo) y períodos
// fuera de servicio; administrar borra pluviómetros y períodos. Un pluviómetro
// sin campo lo ve toda la empresa; con campo, solo quien tiene ese campo.
// ─────────────────────────────────────────────────────────────────────────────
const LLUV_HERR = 'lluvias_napa';
const LLUV_MM_MAX = 400, LLUV_NAPA_MAX = 4;
const LLUV_SQL_PUNTO = `SELECT id, empresa_id AS "empresaId", campo_id AS "campoId", nombre, localidad, ref, napa,
       lat, lng, to_char(desde,'YYYY-MM-DD') AS desde, umbral::float AS umbral, obs, activo
  FROM pluviometros`;

async function permisoLluvias(req, res, empresaId, nivel) {
  const sesion = await obtenerSesion(req);
  if (!sesion) { res.status(401).json({ error: 'No autenticado' }); return null; }
  if (!empresaId) { res.status(400).json({ error: 'Falta empresaId' }); return null; }
  const permiso = await permisoDeSesion(sesion, empresaId);
  if (!permiso) { res.status(403).json({ error: 'Sin acceso a esta empresa' }); return null; }
  if (!puedeEnHerramienta(permiso, LLUV_HERR, 'ver')) { res.status(403).json({ error: 'Tu usuario no tiene acceso al Registro de Lluvias y Napa' }); return null; }
  if (!puedeEnHerramienta(permiso, LLUV_HERR, nivel)) {
    res.status(403).json({ error: nivel === 'administrar' ? 'Esta acción requiere permiso de administrar.' : 'Tu usuario tiene permiso solo de consulta.' });
    return null;
  }
  return permiso;
}
function lluvFecha(f) { return typeof f === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f) && !isNaN(Date.parse(f)); }
function lluvNum(v) { if (v === null || v === undefined || v === '') return null; const n = Number(v); return isFinite(n) ? n : NaN; }
// Pluviómetros de la empresa que el usuario puede tocar, por id.
async function lluvPuntosDe(db, permiso, empresaId, ids) {
  const r = await db.query('SELECT id, campo_id FROM pluviometros WHERE empresa_id = $1 AND id = ANY($2)', [empresaId, ids]);
  const out = {};
  for (const p of r.rows) if (campoHabilitado(permiso, p.campo_id)) out[p.id] = p;
  return out;
}

app.get('/api/lluvias', async (req, res) => {
  try {
    const empresaId = req.query.empresaId;
    const permiso = await permisoLluvias(req, res, empresaId, 'ver');
    if (!permiso) return;
    const ps = (await pool.query(LLUV_SQL_PUNTO + ' WHERE empresa_id = $1 ORDER BY id', [empresaId])).rows
      .filter(p => campoHabilitado(permiso, p.campoId));
    const ids = ps.map(p => p.id);
    const regs = ids.length ? (await pool.query(
      `SELECT pluviometro_id AS "puntoId", to_char(fecha,'YYYY-MM-DD') AS fecha, mm::float AS mm, napa::float AS napa, obs, adversidades
         FROM lluvia_registros WHERE pluviometro_id = ANY($1) ORDER BY pluviometro_id, fecha`, [ids])).rows : [];
    const fs = ids.length ? (await pool.query(
      `SELECT id, pluviometro_id AS "puntoId", to_char(desde,'YYYY-MM-DD') AS desde, to_char(hasta,'YYYY-MM-DD') AS hasta, motivo
         FROM pluviometros_fuera_servicio WHERE pluviometro_id = ANY($1) ORDER BY desde`, [ids])).rows : [];
    res.json({
      puntos: ps,
      registros: regs,
      fueraServicio: fs.map(x => Object.assign(x, { empresaId }))
    });
  } catch (err) {
    console.error('/api/lluvias GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Alta o edición (upsert por id) de un pluviómetro.
app.put('/api/lluvias/pluviometros', async (req, res) => {
  try {
    const p = req.body || {};
    const empresaId = p.empresaId;
    const permiso = await permisoLluvias(req, res, empresaId, 'cargar');
    if (!permiso) return;
    const nombre = String(p.nombre || '').trim();
    if (!nombre) return res.status(400).json({ error: 'El nombre del pluviómetro es obligatorio.' });
    const campoId = p.campoId || null;
    if (campoId) {
      const c = await pool.query('SELECT 1 FROM campos WHERE id = $1 AND empresa_id = $2', [campoId, empresaId]);
      if (!c.rows.length) return res.status(400).json({ error: 'El campo no es de esta empresa.' });
      if (!campoHabilitado(permiso, campoId)) return res.status(403).json({ error: 'Tu usuario no tiene habilitado ese campo.' });
    }
    const lat = lluvNum(p.lat), lng = lluvNum(p.lng), umbral = lluvNum(p.umbral);
    if (Number.isNaN(lat) || Number.isNaN(lng) || Number.isNaN(umbral)) return res.status(400).json({ error: 'Coordenadas o umbral inválidos.' });
    if ((lat === null) !== (lng === null)) return res.status(400).json({ error: 'Faltan la latitud o la longitud.' });
    if (umbral !== null && (umbral < 0 || umbral > LLUV_NAPA_MAX)) return res.status(400).json({ error: 'El umbral de napa tiene que estar entre 0 y ' + LLUV_NAPA_MAX + ' m.' });
    if (p.desde && !lluvFecha(p.desde)) return res.status(400).json({ error: 'Fecha de inicio inválida.' });
    const id = p.id || ('plu_' + crypto.randomBytes(6).toString('hex'));
    let ref = typeof p.ref === 'string' ? p.ref : '';
    if (ref === 'pv:' + id) ref = '';   // un pluviómetro no puede ser su propia referencia

    if (p.id) {
      const ex = await pool.query('SELECT empresa_id, campo_id FROM pluviometros WHERE id = $1', [p.id]);
      if (ex.rows.length) {
        if (ex.rows[0].empresa_id !== empresaId) return res.status(404).json({ error: 'Pluviómetro no encontrado' });
        if (!campoHabilitado(permiso, ex.rows[0].campo_id)) return res.status(403).json({ error: 'Tu usuario no tiene habilitado el campo de este pluviómetro.' });
      }
    }
    await pool.query(
      `INSERT INTO pluviometros (id, empresa_id, campo_id, nombre, localidad, ref, napa, lat, lng, desde, umbral, obs, activo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (id) DO UPDATE SET campo_id=EXCLUDED.campo_id, nombre=EXCLUDED.nombre, localidad=EXCLUDED.localidad,
         ref=EXCLUDED.ref, napa=EXCLUDED.napa, lat=EXCLUDED.lat, lng=EXCLUDED.lng, desde=EXCLUDED.desde,
         umbral=EXCLUDED.umbral, obs=EXCLUDED.obs, activo=EXCLUDED.activo`,
      [id, empresaId, campoId, nombre, String(p.localidad || '').trim(), ref, !!p.napa, lat, lng,
       p.desde || null, umbral, String(p.obs || ''), p.activo !== false]
    );
    const r = await pool.query(LLUV_SQL_PUNTO + ' WHERE id = $1', [id]);
    res.json(r.rows[0]);
  } catch (err) {
    console.error('/api/lluvias/pluviometros PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/lluvias/pluviometros/:id', async (req, res) => {
  try {
    const empresaId = req.query.empresaId;
    const permiso = await permisoLluvias(req, res, empresaId, 'administrar');
    if (!permiso) return;
    const ok = await lluvPuntosDe(pool, permiso, empresaId, [req.params.id]);
    if (!ok[req.params.id]) return res.status(404).json({ error: 'Pluviómetro no encontrado' });
    await pool.query('DELETE FROM pluviometros WHERE id = $1', [req.params.id]);  // registros y FS caen en cascada
    res.json({ ok: true });
  } catch (err) {
    console.error('/api/lluvias/pluviometros DELETE error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Guardado en tanda (planilla del mes, carga del día, importación de Excel), en una
// transacción: o se guarda todo o nada. cambios = [{puntoId, fecha, mm, napa, obs,
// adversidades} | {puntoId, fecha, borrar:true}].
app.post('/api/lluvias/registros', async (req, res) => {
  const b = req.body || {};
  const empresaId = b.empresaId;
  const cambios = Array.isArray(b.cambios) ? b.cambios : null;
  let client = null;
  try {
    const permiso = await permisoLluvias(req, res, empresaId, 'cargar');
    if (!permiso) return;
    if (!cambios || !cambios.length) return res.status(400).json({ error: 'No hay cambios para guardar.' });
    if (cambios.length > 50000) return res.status(400).json({ error: 'Demasiados registros en una sola carga.' });
    const hoy = new Date().toISOString().slice(0, 10);
    const ids = Array.from(new Set(cambios.map(c => c && c.puntoId)));
    const ok = await lluvPuntosDe(pool, permiso, empresaId, ids);
    for (const c of cambios) {
      if (!c || !ok[c.puntoId]) return res.status(403).json({ error: 'Hay registros de pluviómetros que no son de esta empresa o de tus campos.' });
      if (!lluvFecha(c.fecha)) return res.status(400).json({ error: 'Fecha inválida: ' + c.fecha });
      if (c.borrar) continue;
      if (c.fecha > hoy) return res.status(400).json({ error: 'No se pueden cargar fechas futuras (' + c.fecha + ').' });
      c.mm = lluvNum(c.mm); c.napa = lluvNum(c.napa);
      if (Number.isNaN(c.mm) || (c.mm !== null && (c.mm < 0 || c.mm > LLUV_MM_MAX))) return res.status(400).json({ error: 'Lluvia fuera de rango el ' + c.fecha + ' (0 a ' + LLUV_MM_MAX + ' mm).' });
      if (Number.isNaN(c.napa) || (c.napa !== null && (c.napa < 0 || c.napa > LLUV_NAPA_MAX))) return res.status(400).json({ error: 'Napa fuera de rango el ' + c.fecha + ' (0 a ' + LLUV_NAPA_MAX + ' m).' });
      if (c.adversidades !== undefined && !Array.isArray(c.adversidades)) return res.status(400).json({ error: 'Adversidades inválidas.' });
    }
    client = await pool.connect();
    await client.query('BEGIN');
    // Si el mismo día viene repetido en la tanda, vale el último.
    const ultimo = {};
    for (const c of cambios) ultimo[c.puntoId + '|' + c.fecha] = c;
    const borrar = [], poner = [];
    for (const k in ultimo) {
      const c = ultimo[k];
      if (c.borrar) borrar.push({ p: c.puntoId, f: c.fecha });
      else poner.push({ p: c.puntoId, f: c.fecha, mm: c.mm, napa: c.napa, obs: String(c.obs || ''), adv: (c.adversidades || []).map(String) });
    }
    if (borrar.length) await client.query(
      `DELETE FROM lluvia_registros r USING jsonb_to_recordset($1::jsonb) AS x(p text, f date)
        WHERE r.pluviometro_id = x.p AND r.fecha = x.f`, [JSON.stringify(borrar)]);
    if (poner.length) await client.query(
      `INSERT INTO lluvia_registros (pluviometro_id, fecha, mm, napa, obs, adversidades)
       SELECT x.p, x.f, x.mm, x.napa, x.obs, ARRAY(SELECT jsonb_array_elements_text(x.adv))
         FROM jsonb_to_recordset($1::jsonb) AS x(p text, f date, mm numeric, napa numeric, obs text, adv jsonb)
       ON CONFLICT (pluviometro_id, fecha) DO UPDATE SET mm=EXCLUDED.mm, napa=EXCLUDED.napa, obs=EXCLUDED.obs, adversidades=EXCLUDED.adversidades`,
      [JSON.stringify(poner)]);
    await client.query('COMMIT');
    res.json({ ok: true, n: cambios.length });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (e) {} }
    console.error('/api/lluvias/registros POST error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    if (client) client.release();
  }
});

// Alta o edición (upsert por id) de un período fuera de servicio.
app.put('/api/lluvias/fuera-servicio', async (req, res) => {
  try {
    const x = req.body || {};
    const empresaId = x.empresaId;
    const permiso = await permisoLluvias(req, res, empresaId, 'cargar');
    if (!permiso) return;
    const ok = await lluvPuntosDe(pool, permiso, empresaId, [x.puntoId]);
    if (!ok[x.puntoId]) return res.status(404).json({ error: 'Pluviómetro no encontrado' });
    if (!lluvFecha(x.desde)) return res.status(400).json({ error: 'La fecha desde es obligatoria.' });
    if (x.hasta && !lluvFecha(x.hasta)) return res.status(400).json({ error: 'Fecha hasta inválida.' });
    if (x.hasta && x.hasta < x.desde) return res.status(400).json({ error: 'La fecha hasta no puede ser anterior a la fecha desde.' });
    const id = x.id || ('fs_' + crypto.randomBytes(6).toString('hex'));
    if (x.id) {
      const ex = await pool.query('SELECT pluviometro_id FROM pluviometros_fuera_servicio WHERE id = $1', [x.id]);
      if (ex.rows.length && ex.rows[0].pluviometro_id !== x.puntoId) return res.status(400).json({ error: 'El período es de otro pluviómetro.' });
    }
    await pool.query(
      `INSERT INTO pluviometros_fuera_servicio (id, pluviometro_id, desde, hasta, motivo) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO UPDATE SET desde=EXCLUDED.desde, hasta=EXCLUDED.hasta, motivo=EXCLUDED.motivo`,
      [id, x.puntoId, x.desde, x.hasta || null, String(x.motivo || '')]
    );
    res.json({ id, empresaId, puntoId: x.puntoId, desde: x.desde, hasta: x.hasta || null, motivo: String(x.motivo || '') });
  } catch (err) {
    console.error('/api/lluvias/fuera-servicio PUT error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.delete('/api/lluvias/fuera-servicio/:id', async (req, res) => {
  try {
    const empresaId = req.query.empresaId;
    const permiso = await permisoLluvias(req, res, empresaId, 'administrar');
    if (!permiso) return;
    const ex = await pool.query('SELECT pluviometro_id FROM pluviometros_fuera_servicio WHERE id = $1', [req.params.id]);
    const ok = ex.rows.length ? await lluvPuntosDe(pool, permiso, empresaId, [ex.rows[0].pluviometro_id]) : {};
    if (!ex.rows.length || !ok[ex.rows[0].pluviometro_id]) return res.status(404).json({ error: 'Período no encontrado' });
    await pool.query('DELETE FROM pluviometros_fuera_servicio WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('/api/lluvias/fuera-servicio DELETE error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PROGRAMA DE SIEMBRA Y FERTILIZACIÓN (programa_siembra_fertilizacion.html, migración 032)
// Todo es por empresa. ver lee; cargar crea, edita y borra (el tablero del
// cliente no distingue niveles para borrar). La programación de siembra y la
// fertilización de un lote solo las ve y toca quien tiene habilitado su campo.
// El tablero guarda por diferencias: cada guardado manda los registros que
// cambiaron y los ids que se borraron, en una transacción (o todo o nada);
// así dos usuarios editando lotes distintos no se pisan.
// ─────────────────────────────────────────────────────────────────────────────
const PSF_HERR = 'ProgramaSiembra';   // el cliente conserva el id de la versión vieja
const PSF_COL = {   // colección del tablero → tabla, y qué columnas extra lleva
  partidas:    { tabla: 'psf_partidas',       campania: false, lote: false },
  fertProd:    { tabla: 'psf_fert_productos', campania: false, lote: false },
  sembradoras: { tabla: 'psf_sembradoras',    campania: true,  lote: false },
  rangos:      { tabla: 'psf_rangos',         campania: true,  lote: false },
  siembra:     { tabla: 'psf_siembra',        campania: true,  lote: true },
  fert:        { tabla: 'psf_fert',           campania: true,  lote: true }
};

async function permisoPsf(req, res, empresaId, nivel) {
  const sesion = await obtenerSesion(req);
  if (!sesion) { res.status(401).json({ error: 'No autenticado' }); return null; }
  if (!empresaId) { res.status(400).json({ error: 'Falta empresaId' }); return null; }
  const permiso = await permisoDeSesion(sesion, empresaId);
  if (!permiso) { res.status(403).json({ error: 'Sin acceso a esta empresa' }); return null; }
  if (!puedeEnHerramienta(permiso, PSF_HERR, 'ver')) { res.status(403).json({ error: 'Tu usuario no tiene acceso al Programa de Siembra y Fertilización' }); return null; }
  if (!puedeEnHerramienta(permiso, PSF_HERR, nivel)) { res.status(403).json({ error: 'Tu usuario tiene permiso solo de consulta.' }); return null; }
  return permiso;
}
// lote_id → campo_id de los lotes de la empresa
async function psfLotes(db, empresaId) {
  const r = await db.query('SELECT id, campo_id FROM lotes WHERE empresa_id = $1', [empresaId]);
  const out = {};
  for (const l of r.rows) out[l.id] = l.campo_id;
  return out;
}

app.get('/api/psf', async (req, res) => {
  try {
    const empresaId = req.query.empresaId;
    const permiso = await permisoPsf(req, res, empresaId, 'ver');
    if (!permiso) return;
    const lotes = await psfLotes(pool, empresaId);
    const out = {};
    for (const k of Object.keys(PSF_COL)) {
      const c = PSF_COL[k];
      const r = await pool.query(`SELECT datos${c.lote ? ', lote_id' : ''} FROM ${c.tabla} WHERE empresa_id = $1 ORDER BY id`, [empresaId]);
      out[k] = r.rows.filter(x => !c.lote || !x.lote_id || campoHabilitado(permiso, lotes[x.lote_id])).map(x => x.datos);
    }
    const cfg = await pool.query('SELECT datos FROM psf_config WHERE empresa_id = $1', [empresaId]);
    out.cfg = cfg.rows.length ? cfg.rows[0].datos : null;
    res.json(out);
  } catch (err) {
    console.error('/api/psf GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Guardado en tanda. body: { empresaId, cambios: { <colección>: { upsert:[registro], borrar:[id] } }, cfg? }
app.post('/api/psf/guardar', async (req, res) => {
  const b = req.body || {};
  const empresaId = b.empresaId;
  const cambios = (b.cambios && typeof b.cambios === 'object') ? b.cambios : {};
  let client = null;
  try {
    const permiso = await permisoPsf(req, res, empresaId, 'cargar');
    if (!permiso) return;
    const cols = Object.keys(cambios);
    for (const k of cols) if (!PSF_COL[k]) return res.status(400).json({ error: 'Colección desconocida: ' + k });
    if (!cols.length && b.cfg === undefined) return res.status(400).json({ error: 'No hay cambios para guardar.' });
    let total = 0;
    for (const k of cols) {
      const ch = cambios[k] || {};
      if ((ch.upsert && !Array.isArray(ch.upsert)) || (ch.borrar && !Array.isArray(ch.borrar))) return res.status(400).json({ error: 'Formato de cambios inválido.' });
      for (const x of ch.upsert || []) {
        if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !x.id) return res.status(400).json({ error: 'Hay un registro sin id.' });
      }
      total += (ch.upsert || []).length + (ch.borrar || []).length;
    }
    if (total > 20000) return res.status(400).json({ error: 'Demasiados registros en un solo guardado.' });
    if (b.cfg !== undefined && (b.cfg === null || typeof b.cfg !== 'object' || Array.isArray(b.cfg))) return res.status(400).json({ error: 'Configuración inválida.' });

    const lotes = await psfLotes(pool, empresaId);
    const loteOk = id => !id || (Object.prototype.hasOwnProperty.call(lotes, id) && campoHabilitado(permiso, lotes[id]));

    client = await pool.connect();
    await client.query('BEGIN');
    for (const k of cols) {
      const c = PSF_COL[k], ch = cambios[k] || {};
      const borrar = (ch.borrar || []).map(String);
      if (borrar.length) {
        if (c.lote) {
          const ex = await client.query(`SELECT lote_id FROM ${c.tabla} WHERE empresa_id = $1 AND id = ANY($2)`, [empresaId, borrar]);
          if (ex.rows.some(x => !loteOk(x.lote_id))) { await client.query('ROLLBACK'); return res.status(403).json({ error: 'Tu usuario no tiene habilitado el campo de alguno de esos lotes.' }); }
        }
        await client.query(`DELETE FROM ${c.tabla} WHERE empresa_id = $1 AND id = ANY($2)`, [empresaId, borrar]);
      }
      for (const x of ch.upsert || []) {
        const loteId = c.lote ? (x.loteId || null) : null;
        if (c.lote) {
          if (!loteOk(loteId)) { await client.query('ROLLBACK'); return res.status(403).json({ error: 'El lote ' + (x.lote || loteId) + ' no es de esta empresa o tu usuario no tiene habilitado su campo.' }); }
          const ex = await client.query(`SELECT lote_id FROM ${c.tabla} WHERE empresa_id = $1 AND id = $2`, [empresaId, x.id]);
          if (ex.rows.length && !loteOk(ex.rows[0].lote_id)) { await client.query('ROLLBACK'); return res.status(403).json({ error: 'Tu usuario no tiene habilitado el campo de ese lote.' }); }
        }
        const colsSql = ['id', 'empresa_id', 'datos'], vals = [x.id, empresaId, JSON.stringify(x)];
        if (c.campania) { colsSql.push('campania'); vals.push(String(x.campania || '')); }
        if (c.lote) { colsSql.push('lote_id'); vals.push(loteId); }
        const ph = vals.map((_, i) => '$' + (i + 1)).join(',');
        const upd = colsSql.slice(2).map(n => `${n}=EXCLUDED.${n}`).join(', ');
        await client.query(`INSERT INTO ${c.tabla} (${colsSql.join(',')}) VALUES (${ph}) ON CONFLICT (id, empresa_id) DO UPDATE SET ${upd}`, vals);
      }
    }
    if (b.cfg !== undefined) {
      const cfg = Object.assign({}, b.cfg);
      delete cfg.cerradas;   // preferencia visual: queda en el navegador de cada usuario
      await client.query(
        `INSERT INTO psf_config (empresa_id, datos) VALUES ($1, $2)
         ON CONFLICT (empresa_id) DO UPDATE SET datos = EXCLUDED.datos`, [empresaId, JSON.stringify(cfg)]);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (e) {} }
    console.error('/api/psf/guardar POST error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    if (client) client.release();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// REQUERIMIENTO DE FITOSANITARIOS (Fitosanitarios.html, migración 035)
// ─────────────────────────────────────────────────────────────────────────────
// Recetas, programaciones, precios de planificación y stock corregido: por empresa
// (recetas y programaciones además por campaña). Etapas y recetas genéricas: globales,
// las edita admin_general. Cada receta/programación/genérica lleva `version`: el
// guardado manda la que leyó y, si otro usuario la cambió en el medio, se rechaza
// todo el guardado con 409 y la lista de lo que choca.
const FITO_HERR = 'Fitosanitarios';
async function permisoFito(req, res, empresaId, nivel) {
  const sesion = await obtenerSesion(req);
  if (!sesion) { res.status(401).json({ error: 'No autenticado' }); return null; }
  if (!empresaId) { res.status(400).json({ error: 'Falta empresaId' }); return null; }
  const permiso = await permisoDeSesion(sesion, empresaId);
  if (!permiso) { res.status(403).json({ error: 'Sin acceso a esta empresa' }); return null; }
  if (!puedeEnHerramienta(permiso, FITO_HERR, 'ver')) { res.status(403).json({ error: 'Tu usuario no tiene acceso a Requerimiento de Fitosanitarios' }); return null; }
  if (!puedeEnHerramienta(permiso, FITO_HERR, nivel)) { res.status(403).json({ error: 'Tu usuario tiene permiso solo de consulta.' }); return null; }
  permiso.esAdminGeneral = sesion.rol === 'admin_general';
  return permiso;
}
const _fitoNum = v => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? null : Number(v);

// Stock real por insumo (todos los depósitos de la empresa que el usuario ve): lo que
// entra (destino) menos lo que sale (origen); un traslado entre depósitos visibles
// no cambia el total. Disponible = real − lo comprometido en OT no canceladas, en
// lotes todavía no aplicados (misma cuenta que comprometido() del Registro).
async function fitoStock(db, permiso, empresaId) {
  const ajenos = await depositosAjenos(db, permiso, empresaId);
  const real = {}, comp = {};
  const m = await db.query(
    'SELECT insumo_id, origen_deposito_id AS o, destino_deposito_id AS d, cantidad FROM movimientos WHERE empresa_id = $1',
    [empresaId]);
  for (const x of m.rows) {
    const c = Number(x.cantidad) || 0;
    if (x.d && !(ajenos && ajenos.has(x.d))) real[x.insumo_id] = (real[x.insumo_id] || 0) + c;
    if (x.o && !(ajenos && ajenos.has(x.o))) real[x.insumo_id] = (real[x.insumo_id] || 0) - c;
  }
  const r = await db.query(
    `SELECT d.lote_id, d.ha, l.insumo_id, l.deposito_id, l.dosis
       FROM ordenes_trabajo o
       JOIN ot_trabajos t       ON t.ot_id = o.id AND t.empresa_id = o.empresa_id
       JOIN ot_destinos d       ON d.trabajo_id = t.id AND d.empresa_id = t.empresa_id
       JOIN ot_destino_lineas l ON l.trabajo_id = d.trabajo_id AND l.empresa_id = d.empresa_id AND l.destino_id = d.id
      WHERE o.empresa_id = $1 AND o.estado <> 'Cancelada'
        AND d.estado_lote <> 'Aplicado' AND l.insumo_id IS NOT NULL`, [empresaId]);
  for (const x of r.rows) {
    if (x.deposito_id && ajenos && ajenos.has(x.deposito_id)) continue;
    const esUN = String(x.lote_id || '').indexOf('UN:') === 0;
    const cant = esUN ? (Number(x.dosis) || 0) : (Number(x.dosis) || 0) * (Number(x.ha) || 0);
    if (cant > 0) comp[x.insumo_id] = (comp[x.insumo_id] || 0) + cant;
  }
  const redondeo = v => Math.round(v * 1e6) / 1e6;
  const out = { real: {}, disp: {} };
  const ids = new Set(Object.keys(real).concat(Object.keys(comp)));
  for (const id of ids) { out.real[id] = redondeo(real[id] || 0); out.disp[id] = redondeo((real[id] || 0) - (comp[id] || 0)); }
  return out;
}

// actividad_id → campo_id de las actividades de la empresa (para el filtro de campos)
async function fitoCampoDeActividad(db, empresaId) {
  const r = await db.query(
    'SELECT a.id, l.campo_id FROM actividades a LEFT JOIN lotes l ON l.id = a.lote_id WHERE a.empresa_id = $1', [empresaId]);
  const out = {};
  for (const x of r.rows) out[x.id] = x.campo_id;
  return out;
}
// Para lotes que ya no están en el Plan (actividad borrada): el campo sale del lote guardado.
async function fitoCampoDeLote(db, empresaId) {
  const r = await db.query('SELECT id, campo_id FROM lotes WHERE empresa_id = $1', [empresaId]);
  const out = {};
  for (const x of r.rows) out[x.id] = x.campo_id;
  return out;
}
function fitoLoteVisible(permiso, campoAct, campoLote, row) {
  const campo = campoAct[row.actividad_id] !== undefined ? campoAct[row.actividad_id] : campoLote[row.lote_id];
  return campoHabilitado(permiso, campo);
}

app.get('/api/fito', async (req, res) => {
  try {
    const empresaId = req.query.empresaId;
    const permiso = await permisoFito(req, res, empresaId, 'ver');
    if (!permiso) return;
    const q = (sql, p) => pool.query(sql, p || []);
    const et = await q(
      `SELECT e.id, e.nombre, e.orden, e.activo,
              (SELECT count(*)::int FROM fito_recetas r WHERE r.etapa_id = e.id) +
              (SELECT count(*)::int FROM fito_recetas_genericas g WHERE g.etapa_id = e.id) AS uso
         FROM fito_etapas e ORDER BY e.orden, e.nombre`);
    const gen = await q('SELECT id, nombre, etapa_id, obs, version FROM fito_recetas_genericas ORDER BY nombre');
    const genL = await q('SELECT generica_id, insumo_id, insumo_nombre, dosis FROM fito_generica_lineas ORDER BY generica_id, orden');
    const genC = await q('SELECT generica_id, tipo_actividad_id, nombre FROM fito_generica_cultivos ORDER BY generica_id, orden');
    const genericas = gen.rows.map(g => ({
      id: g.id, nombre: g.nombre, etapaId: g.etapa_id, obs: g.obs, version: g.version,
      lineas: genL.rows.filter(l => l.generica_id === g.id).map(l => ({ insumoId: l.insumo_id, nombre: l.insumo_nombre, dosis: _fitoNum(l.dosis) })),
      cultivos: genC.rows.filter(c => c.generica_id === g.id).map(c => ({ id: c.tipo_actividad_id, nombre: c.nombre }))
    }));
    const rec = await q('SELECT id, campania_id, nombre, etapa_id, obs, generica_id, version FROM fito_recetas WHERE empresa_id = $1 ORDER BY nombre', [empresaId]);
    const recL = await q('SELECT receta_id, insumo_id, dosis FROM fito_receta_lineas WHERE empresa_id = $1 ORDER BY receta_id, orden', [empresaId]);
    const recC = await q('SELECT receta_id, tipo_actividad_id FROM fito_receta_cultivos WHERE empresa_id = $1', [empresaId]);
    const recetas = rec.rows.map(r => ({
      id: r.id, campaniaId: r.campania_id, nombre: r.nombre, etapaId: r.etapa_id, obs: r.obs, version: r.version,
      genericaId: r.generica_id || undefined,
      lineas: recL.rows.filter(l => l.receta_id === r.id).map(l => ({ insumoId: l.insumo_id, dosis: _fitoNum(l.dosis) })),
      cultivoIds: recC.rows.filter(c => c.receta_id === r.id).map(c => c.tipo_actividad_id)
    }));
    const pr = await q('SELECT * FROM fito_programaciones WHERE empresa_id = $1 ORDER BY campania_id, nombre, id', [empresaId]);
    const prL = await q('SELECT prog_id, actividad_id, lote_id, ha_manual FROM fito_prog_lotes WHERE empresa_id = $1', [empresaId]);
    const prE = await q('SELECT prog_id, etapa_id, receta_id FROM fito_prog_etapas WHERE empresa_id = $1', [empresaId]);
    const campoAct = await fitoCampoDeActividad(pool, empresaId), campoLote = await fitoCampoDeLote(pool, empresaId);
    const programaciones = pr.rows.map(p => {
      const ls = prL.rows.filter(l => l.prog_id === p.id);
      const vis = ls.filter(l => fitoLoteVisible(permiso, campoAct, campoLote, l));
      const haLotes = {};
      for (const l of vis) if (l.ha_manual !== null) haLotes[l.actividad_id] = Number(l.ha_manual);
      const etapas = {};
      for (const e of prE.rows) if (e.prog_id === p.id) etapas[e.etapa_id] = e.receta_id;
      return {
        id: p.id, campaniaId: p.campania_id, nombre: p.nombre, taId: p.tipo_actividad_id,
        actIds: vis.map(l => l.actividad_id), haLotes, ha: _fitoNum(p.ha), haPlanRef: _fitoNum(p.ha_plan_ref),
        etapas, eventual: p.eventual, sumar: p.sumar, version: p.version, lotesOcultos: ls.length - vis.length
      };
    });
    const pre = await q('SELECT insumo_id, precio FROM fito_precios WHERE empresa_id = $1', [empresaId]);
    const stk = await q('SELECT insumo_id, stock FROM fito_stock WHERE empresa_id = $1', [empresaId]);
    const precios = {}, stock = {};
    for (const x of pre.rows) precios[x.insumo_id] = Number(x.precio);
    for (const x of stk.rows) stock[x.insumo_id] = Number(x.stock);
    const st = await fitoStock(pool, permiso, empresaId);
    res.json({
      etapas: et.rows.map(e => ({ id: e.id, nombre: e.nombre, orden: e.orden, activo: e.activo, uso: e.uso })),
      genericas, recetas, programaciones, precios, stock, stockReal: st.real, stockDisp: st.disp
    });
  } catch (err) {
    console.error('/api/fito GET error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

// Guardado en tanda, todo o nada.
// body: { empresaId,
//   recetas:        { upsert:[receta], borrar:[{id, version}] },
//   programaciones: { upsert:[prog],   borrar:[{id, version}] },
//   precios: { insumoId: precio|null },  stock: { insumoId: stock|null },
//   etapas:    { upsert:[etapa],    borrar:[id] }             (solo admin_general)
//   genericas: { upsert:[generica], borrar:[{id, version}] }  (solo admin_general) }
// Respuesta: { ok, versiones: { recetas:{id:v}, programaciones:{id:v}, genericas:{id:v} } }
app.post('/api/fito/guardar', async (req, res) => {
  const b = req.body || {};
  const empresaId = b.empresaId;
  let client = null;
  try {
    const permiso = await permisoFito(req, res, empresaId, 'cargar');
    if (!permiso) return;
    const vacio = x => !x || (!(x.upsert || []).length && !(x.borrar || []).length);
    // Borrar recetas y programaciones: nivel administrar (como en el tablero del cliente).
    const borra = ((b.recetas || {}).borrar || []).length + ((b.programaciones || {}).borrar || []).length;
    if (borra && !puedeEnHerramienta(permiso, FITO_HERR, 'administrar')) {
      return res.status(403).json({ error: 'Borrar recetas o programaciones requiere nivel administrar.' });
    }
    if ((!vacio(b.etapas) || !vacio(b.genericas)) && !permiso.esAdminGeneral) {
      return res.status(403).json({ error: 'Las etapas y las recetas genéricas las edita el administrador de Puntal.' });
    }
    client = await pool.connect();
    await client.query('BEGIN');
    const conflictos = [];
    const versiones = { recetas: {}, programaciones: {}, genericas: {} };
    // Chequeo de versión: null = registro nuevo; si existe y no coincide, choca.
    async function chequear(tipo, tabla, id, version, nombre, conEmpresa) {
      const r = await client.query(
        `SELECT version, nombre FROM ${tabla} WHERE id = $1${conEmpresa ? ' AND empresa_id = $2' : ''} FOR UPDATE`,
        conEmpresa ? [id, empresaId] : [id]);
      if (!r.rows.length) {
        if (version != null) conflictos.push({ tipo, id, nombre: nombre || '', motivo: 'la borró otro usuario' });
        return 0;
      }
      if (Number(version) !== r.rows[0].version) {
        conflictos.push({ tipo, id, nombre: r.rows[0].nombre || nombre || '', motivo: 'la modificó otro usuario' });
        return -1;
      }
      return r.rows[0].version;
    }

    // ── Etapas (globales) ──
    const et = b.etapas || {};
    for (const e of et.upsert || []) {
      const nombre = String(e.nombre || '').trim();
      if (!e.id || !nombre) throw Object.assign(new Error('etapa'), { http: 400, msg: 'Falta el nombre de la etapa' });
      await client.query(
        `INSERT INTO fito_etapas (id, nombre, orden, activo) VALUES ($1,$2,$3,$4)
         ON CONFLICT (id) DO UPDATE SET nombre = $2, orden = $3, activo = $4`,
        [e.id, nombre, Number(e.orden) || 0, e.activo !== false]);
    }
    for (const id of et.borrar || []) await client.query('DELETE FROM fito_etapas WHERE id = $1', [id]);

    // ── Recetas genéricas (globales) ──
    const ge = b.genericas || {};
    for (const x of ge.borrar || []) {
      if ((await chequear('genérica', 'fito_recetas_genericas', x.id, x.version, '', false)) > 0) {
        await client.query('DELETE FROM fito_recetas_genericas WHERE id = $1', [x.id]);
      }
    }
    for (const g of ge.upsert || []) {
      const v = await chequear('genérica', 'fito_recetas_genericas', g.id, g.version, g.nombre, false);
      if (v < 0) continue;
      const nueva = v + 1;
      await client.query(
        `INSERT INTO fito_recetas_genericas (id, nombre, etapa_id, obs, version) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET nombre = $2, etapa_id = $3, obs = $4, version = $5`,
        [g.id, String(g.nombre || '').trim(), g.etapaId, g.obs || '', nueva]);
      await client.query('DELETE FROM fito_generica_lineas WHERE generica_id = $1', [g.id]);
      await client.query('DELETE FROM fito_generica_cultivos WHERE generica_id = $1', [g.id]);
      let i = 0;
      for (const l of g.lineas || []) {
        await client.query('INSERT INTO fito_generica_lineas (generica_id, orden, insumo_id, insumo_nombre, dosis) VALUES ($1,$2,$3,$4,$5)',
          [g.id, i++, l.insumoId || null, l.nombre || '', _fitoNum(l.dosis)]);
      }
      i = 0;
      for (const c of g.cultivos || []) {
        await client.query('INSERT INTO fito_generica_cultivos (generica_id, orden, tipo_actividad_id, nombre) VALUES ($1,$2,$3,$4)',
          [g.id, i++, c.id || null, c.nombre || '']);
      }
      versiones.genericas[g.id] = nueva;
    }

    // ── Recetas (empresa + campaña) ──
    const re = b.recetas || {};
    for (const r of re.upsert || []) {
      const v = await chequear('receta', 'fito_recetas', r.id, r.version, r.nombre, true);
      if (v < 0) continue;
      const nueva = v + 1;
      await client.query(
        `INSERT INTO fito_recetas (id, empresa_id, campania_id, nombre, etapa_id, obs, generica_id, version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (id, empresa_id) DO UPDATE SET campania_id = $3, nombre = $4, etapa_id = $5, obs = $6, generica_id = $7, version = $8`,
        [r.id, empresaId, r.campaniaId, String(r.nombre || '').trim(), r.etapaId, r.obs || '', r.genericaId || null, nueva]);
      await client.query('DELETE FROM fito_receta_lineas WHERE receta_id = $1 AND empresa_id = $2', [r.id, empresaId]);
      await client.query('DELETE FROM fito_receta_cultivos WHERE receta_id = $1 AND empresa_id = $2', [r.id, empresaId]);
      let i = 0;
      for (const l of r.lineas || []) {
        if (!l.insumoId) continue;
        await client.query('INSERT INTO fito_receta_lineas (receta_id, empresa_id, orden, insumo_id, dosis) VALUES ($1,$2,$3,$4,$5)',
          [r.id, empresaId, i++, l.insumoId, _fitoNum(l.dosis)]);
      }
      for (const c of Array.from(new Set(r.cultivoIds || []))) {
        await client.query('INSERT INTO fito_receta_cultivos (receta_id, empresa_id, tipo_actividad_id) VALUES ($1,$2,$3)', [r.id, empresaId, c]);
      }
      versiones.recetas[r.id] = nueva;
    }

    // ── Programaciones (empresa + campaña) ──
    const pg = b.programaciones || {};
    const campoAct = await fitoCampoDeActividad(client, empresaId), campoLote = await fitoCampoDeLote(client, empresaId);
    for (const p of pg.upsert || []) {
      const v = await chequear('programación', 'fito_programaciones', p.id, p.version, p.nombre, true);
      if (v < 0) continue;
      const nueva = v + 1;
      await client.query(
        `INSERT INTO fito_programaciones (id, empresa_id, campania_id, nombre, tipo_actividad_id, ha, ha_plan_ref, eventual, sumar, version)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (id, empresa_id) DO UPDATE SET campania_id = $3, nombre = $4, tipo_actividad_id = $5, ha = $6,
                ha_plan_ref = $7, eventual = $8, sumar = $9, version = $10`,
        [p.id, empresaId, p.campaniaId, p.nombre || '', p.taId || null, _fitoNum(p.ha), _fitoNum(p.haPlanRef),
         !!p.eventual, p.sumar !== false, nueva]);
      // Lotes: los de campos que el usuario no ve se conservan tal cual.
      const prev = (await client.query('SELECT * FROM fito_prog_lotes WHERE prog_id = $1 AND empresa_id = $2', [p.id, empresaId])).rows;
      const prevPorAct = {};
      for (const l of prev) prevPorAct[l.actividad_id] = l;
      await client.query(
        'DELETE FROM fito_prog_lotes WHERE prog_id = $1 AND empresa_id = $2 AND actividad_id <> ALL($3::text[])',
        [p.id, empresaId, prev.filter(l => !fitoLoteVisible(permiso, campoAct, campoLote, l)).map(l => l.actividad_id)]);
      const haLotes = p.haLotes || {};
      for (const actId of Array.from(new Set(p.actIds || []))) {
        const anterior = prevPorAct[actId];
        if (anterior && !fitoLoteVisible(permiso, campoAct, campoLote, anterior)) continue;
        const a = (await client.query('SELECT lote_id, tipo_actividad_id, es_segunda FROM actividades WHERE id = $1 AND empresa_id = $2', [actId, empresaId])).rows[0];
        const lote = a ? a.lote_id : (anterior ? anterior.lote_id : null);
        if (a && !campoHabilitado(permiso, campoLote[a.lote_id])) continue; // lote de un campo sin permiso
        await client.query(
          `INSERT INTO fito_prog_lotes (prog_id, empresa_id, actividad_id, lote_id, tipo_actividad_id, es_segunda, ha_manual)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [p.id, empresaId, actId, lote, a ? a.tipo_actividad_id : (anterior ? anterior.tipo_actividad_id : null),
           a ? a.es_segunda : (anterior ? anterior.es_segunda : false), _fitoNum(haLotes[actId])]);
      }
      await client.query('DELETE FROM fito_prog_etapas WHERE prog_id = $1 AND empresa_id = $2', [p.id, empresaId]);
      const etp = p.etapas || {};
      for (const k of Object.keys(etp)) {
        if (!etp[k]) continue;
        await client.query('INSERT INTO fito_prog_etapas (prog_id, empresa_id, etapa_id, receta_id) VALUES ($1,$2,$3,$4)', [p.id, empresaId, k, etp[k]]);
      }
      versiones.programaciones[p.id] = nueva;
    }
    for (const x of pg.borrar || []) {
      if ((await chequear('programación', 'fito_programaciones', x.id, x.version, '', true)) > 0) {
        const ocultos = (await client.query('SELECT * FROM fito_prog_lotes WHERE prog_id = $1 AND empresa_id = $2', [x.id, empresaId])).rows
          .filter(l => !fitoLoteVisible(permiso, campoAct, campoLote, l));
        if (ocultos.length) throw Object.assign(new Error('ocultos'), { http: 403, msg: 'No podés borrar la programación: tiene lotes de campos que tu usuario no tiene habilitados.' });
        await client.query('DELETE FROM fito_programaciones WHERE id = $1 AND empresa_id = $2', [x.id, empresaId]);
      }
    }
    // Recetas borradas al final: sus asignaciones en las programaciones se van en cascada.
    for (const x of re.borrar || []) {
      if ((await chequear('receta', 'fito_recetas', x.id, x.version, '', true)) > 0) {
        await client.query('DELETE FROM fito_recetas WHERE id = $1 AND empresa_id = $2', [x.id, empresaId]);
      }
    }

    // ── Precios de planificación y stock corregido (null = sacar) ──
    for (const [ins, val] of Object.entries(b.precios || {})) {
      const n = _fitoNum(val);
      if (n === null) await client.query('DELETE FROM fito_precios WHERE empresa_id = $1 AND insumo_id = $2', [empresaId, ins]);
      else {
        if (n < 0) throw Object.assign(new Error('precio'), { http: 400, msg: 'El precio no puede ser negativo' });
        await client.query(`INSERT INTO fito_precios (empresa_id, insumo_id, precio) VALUES ($1,$2,$3)
                            ON CONFLICT (empresa_id, insumo_id) DO UPDATE SET precio = $3`, [empresaId, ins, n]);
      }
    }
    for (const [ins, val] of Object.entries(b.stock || {})) {
      const n = _fitoNum(val);
      if (n === null) await client.query('DELETE FROM fito_stock WHERE empresa_id = $1 AND insumo_id = $2', [empresaId, ins]);
      else await client.query(`INSERT INTO fito_stock (empresa_id, insumo_id, stock) VALUES ($1,$2,$3)
                               ON CONFLICT (empresa_id, insumo_id) DO UPDATE SET stock = $3`, [empresaId, ins, n]);
    }

    if (conflictos.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'Otro usuario modificó lo mismo mientras editabas: ' +
          conflictos.map(c => c.tipo + (c.nombre ? ' «' + c.nombre + '»' : '') + ' (' + c.motivo + ')').join(', ') +
          '. No se guardó nada.',
        conflictos
      });
    }
    await client.query('COMMIT');
    res.json({ ok: true, versiones });
  } catch (err) {
    if (client) { try { await client.query('ROLLBACK'); } catch (e) {} }
    if (err.http) return res.status(err.http).json({ error: err.msg });
    const fk = fkViolation(err); if (fk) return res.status(409).json({ error: fk });
    const uq = uniqueViolation(err); if (uq) return res.status(409).json({ error: uq });
    console.error('/api/fito/guardar POST error:', err);
    res.status(500).json({ error: 'Error interno del servidor' });
  } finally {
    if (client) client.release();
  }
});

// Carga del Plan de Uso desde Excel: las actividades se borran y se vuelven a crear,
// así que las programaciones de Fitosanitarios se re-vinculan solas por lote + cultivo
// + 1ra/2da en la misma campaña. Devuelve { relinkeados, sinVinculo }.
async function fitoRevincularPlan(db, empresaId) {
  const u = await db.query(
    `UPDATE fito_prog_lotes pl SET actividad_id = x.act_id
       FROM (SELECT DISTINCT ON (pl2.prog_id, pl2.actividad_id) pl2.prog_id, pl2.actividad_id AS viejo, a.id AS act_id
               FROM fito_prog_lotes pl2
               JOIN fito_programaciones p ON p.id = pl2.prog_id AND p.empresa_id = pl2.empresa_id
               JOIN actividades a ON a.empresa_id = pl2.empresa_id AND a.lote_id = pl2.lote_id
                                 AND a.tipo_actividad_id = pl2.tipo_actividad_id AND a.campania_id = p.campania_id
                                 AND a.es_segunda = pl2.es_segunda
              WHERE pl2.empresa_id = $1
                AND NOT EXISTS (SELECT 1 FROM actividades a2 WHERE a2.id = pl2.actividad_id AND a2.empresa_id = pl2.empresa_id)
                AND NOT EXISTS (SELECT 1 FROM fito_prog_lotes pl3 WHERE pl3.prog_id = pl2.prog_id AND pl3.empresa_id = pl2.empresa_id AND pl3.actividad_id = a.id)
              ORDER BY pl2.prog_id, pl2.actividad_id, a.id) x
      WHERE pl.empresa_id = $1 AND pl.prog_id = x.prog_id AND pl.actividad_id = x.viejo`, [empresaId]);
  const s = await db.query(
    `SELECT count(*)::int AS n FROM fito_prog_lotes pl
      WHERE pl.empresa_id = $1 AND NOT EXISTS (SELECT 1 FROM actividades a WHERE a.id = pl.actividad_id AND a.empresa_id = pl.empresa_id)`, [empresaId]);
  return { relinkeados: u.rowCount, sinVinculo: s.rows[0].n };
}
// Aviso para la Revisión de la carga del Plan: cuántas programaciones hay vinculadas
// y cuántos de sus lotes no siguen en el plan nuevo.
async function fitoAvisoPlan(db, empresaId, salenIds) {
  const r = await db.query(
    `SELECT count(DISTINCT pl.prog_id)::int AS progs, count(*)::int AS lotes,
            count(*) FILTER (WHERE pl.lote_id = ANY($2::text[]))::int AS salen
       FROM fito_prog_lotes pl WHERE pl.empresa_id = $1`, [empresaId, salenIds]);
  const x = r.rows[0];
  if (!x.progs) return null;
  return 'Requerimiento de Fitosanitarios: ' + x.progs + ' programación(es) toman la superficie de ' + x.lotes +
    ' lote(s) del Plan de Uso. Al importar se vuelven a vincular solas con el mismo lote y cultivo del plan nuevo' +
    (x.salen ? '; ' + x.salen + ' de esos lotes no siguen en el plan nuevo y van a quedar como «faltantes» (hay que revisarlas en la solapa Programación).' :
      '; si en el plan nuevo un lote cambia de cultivo, en la programación va a quedar como «faltante» y hay que revisarla.');
}

app.listen(PORT, () => console.log(`PA API lista en puerto ${PORT}`));
