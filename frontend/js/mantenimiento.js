/* =============================================================================
   mantenimiento.js — Puntal Agro: banner de mantenimiento programado (ES5)
   =============================================================================
   Lo carga guardia-sesion.js en todas las páginas con sesión, y login.html
   directo. Consulta GET /api/mantenimiento al abrir y cada minuto (cada 15 s
   en los minutos de aviso) y muestra arriba de todo:

   - programado: banner informativo ("Mantenimiento programado el ... de 13:00 a
     13:30 hs"). Se puede cerrar con ×; vuelve a aparecer en el aviso.
   - aviso:      banner rojo con cuenta regresiva. No se puede cerrar.
   - activo:     un usuario común vuelve al login (el servidor ya le cerró la
     sesión); el admin general ve un banner de "modo mantenimiento" y sigue.

   En login.html no redirige: deja el estado en window.paMantenimiento y avisa
   con window.paOnMantenimiento(estado) para que el login lo muestre.
   ============================================================================= */
(function (global) {
  var doc = global.document;
  var esLogin = /login\.html/.test(global.location.pathname);
  var estado = null, desfase = 0, timerPoll = null, timerSeg = null, cerradoKey = null;

  function rol() {
    try { var s = JSON.parse(localStorage.getItem('pa_sesion_activa') || 'null'); return s && s.rol; } catch (e) { return null; }
  }
  function token() {
    try { var s = JSON.parse(localStorage.getItem('pa_sesion_activa') || 'null'); return s && s.token; } catch (e) { return null; }
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function hora(iso) { var d = new Date(iso); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function fecha(iso) {
    var d = new Date(iso), hoy = new Date(Date.now() + desfase), man = new Date(hoy.getTime() + 86400000);
    function igual(a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }
    if (igual(d, hoy)) return 'hoy';
    if (igual(d, man)) return 'mañana';
    var dias = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    return 'el ' + dias[d.getDay()] + ' ' + pad(d.getDate()) + '/' + pad(d.getMonth() + 1);
  }
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function rango(e) { return fecha(e.desde) + ' de ' + hora(e.desde) + ' a ' + hora(e.hasta) + ' hs'; }

  function css() {
    if (doc.getElementById('pa-mant-css')) return;
    var st = doc.createElement('style');
    st.id = 'pa-mant-css';
    st.textContent =
      '#pa-mant{position:sticky;top:0;z-index:9999;display:flex;align-items:center;gap:10px;justify-content:center;' +
      'padding:8px 40px 8px 16px;font-family:"DM Sans",system-ui,sans-serif;font-size:13px;line-height:1.4;text-align:center;' +
      'border-bottom:1px solid rgba(0,0,0,.08)}' +
      '#pa-mant.prog{background:#FFF4DC;color:#6B4A0E}' +
      '#pa-mant.aviso{background:#C8452D;color:#fff;font-weight:600}' +
      '#pa-mant.activo{background:#2F4220;color:#fff}' +
      '#pa-mant b{font-weight:700}' +
      '#pa-mant .pa-mant-x{position:absolute;right:10px;top:50%;transform:translateY(-50%);background:none;border:none;' +
      'color:inherit;font-size:18px;line-height:1;cursor:pointer;opacity:.7;padding:2px 6px}' +
      '#pa-mant .pa-mant-x:hover{opacity:1}';
    (doc.head || doc.documentElement).appendChild(st);
  }

  function quitar() { var b = doc.getElementById('pa-mant'); if (b) b.parentNode.removeChild(b); }

  function pintar() {
    if (esLogin || !doc.body) return;   // el login lo muestra a su manera
    var e = estado;
    if (!e || !e.estado) { quitar(); return; }
    if (e.estado === 'programado' && cerradoKey === e.desde) { quitar(); return; }
    css();
    var b = doc.getElementById('pa-mant');
    if (!b) { b = doc.createElement('div'); b.id = 'pa-mant'; b.setAttribute('role', 'status'); doc.body.insertBefore(b, doc.body.firstChild); }
    var extra = e.mensaje ? ' · ' + esc(e.mensaje) : '';
    if (e.estado === 'programado') {
      b.className = 'prog';
      b.innerHTML = '<span>Mantenimiento programado <b>' + esc(rango(e)) + '</b>. En ese horario la aplicación no va a estar disponible' + extra + '.</span>' +
        '<button type="button" class="pa-mant-x" aria-label="Cerrar aviso" title="Cerrar aviso">×</button>';
      b.querySelector('.pa-mant-x').onclick = function () {
        cerradoKey = e.desde;
        try { sessionStorage.setItem('pa_mant_cerrado', e.desde); } catch (x) {}
        quitar();
      };
    } else if (e.estado === 'aviso') {
      var falta = Math.max(0, new Date(e.desde).getTime() - (Date.now() + desfase));
      var min = Math.floor(falta / 60000), seg = Math.floor((falta % 60000) / 1000);
      b.className = 'aviso';
      b.innerHTML = '<span>La aplicación entra en mantenimiento en <b>' + (min ? min + ' min ' : '') + pad(seg) + ' s</b> (' + hora(e.desde) + ' a ' + hora(e.hasta) +
        ' hs). Guardá lo que estés cargando: a esa hora se va a cerrar la sesión' + extra + '.</span>';
    } else {
      b.className = 'activo';
      b.innerHTML = '<span><b>Modo mantenimiento</b> hasta las ' + hora(e.hasta) + ' hs: solo el administrador general puede usar la aplicación' + extra + '.</span>';
    }
  }

  function aplicar(e) {
    estado = e;
    global.paMantenimiento = e;
    if (e && e.ahora) desfase = new Date(e.ahora).getTime() - Date.now();
    if (e && e.estado === 'activo' && !esLogin && rol() !== 'admin_general') {
      try { localStorage.removeItem('pa_sesion_activa'); } catch (x) {}
      global.location.replace('login.html?mantenimiento=1');
      return;
    }
    if (typeof global.paOnMantenimiento === 'function') { try { global.paOnMantenimiento(e); } catch (x) {} }
    pintar();
    clearInterval(timerSeg); timerSeg = null;
    if (e && e.estado === 'aviso') timerSeg = setInterval(function () {
      if (new Date(e.desde).getTime() <= Date.now() + desfase) { consultar(); return; }
      pintar();
    }, 1000);
    programar(e && e.estado === 'aviso' ? 15000 : 60000);
  }

  function programar(ms) { clearTimeout(timerPoll); timerPoll = setTimeout(consultar, ms); }

  function consultar() {
    var req = new XMLHttpRequest();
    req.open('GET', '/api/mantenimiento', true);
    var t = token();
    if (t && !esLogin) req.setRequestHeader('Authorization', 'Bearer ' + t);
    req.onreadystatechange = function () {
      if (req.readyState !== 4) return;
      var j = null;
      try { j = JSON.parse(req.responseText); } catch (x) {}
      if (req.status === 200 && j) aplicar(j);
      else programar(60000);   // servidor caído (por ejemplo, en pleno pase): reintenta
    };
    req.send();
  }

  try { cerradoKey = sessionStorage.getItem('pa_mant_cerrado'); } catch (x) {}
  global.paMantenimientoConsultar = consultar;
  consultar();
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', pintar);
})(window);
