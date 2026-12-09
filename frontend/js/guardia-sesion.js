/* =============================================================================
   guardia-sesion.js — Puntal Agro: chequeo de sesión antes de pintar (ES5)
   =============================================================================
   Va en el <head>, antes que cualquier otro script, como script normal (no
   async/defer) para que corra antes de que el navegador dibuje el <body>.

   1. Sin token en localStorage → al login, sin mostrar nada (como antes).
   2. Con token → la página queda invisible hasta que el servidor confirma que
      la sesión sigue vigente (respuesta OK de /api/context). Así, con un token
      vencido, se pasa al login sin el "pestañeo" de la página vacía.

   Lo revelan js/api.js y pa-core.js al recibir la respuesta de /api/context
   (window.paSesionValidada). Si la página nunca la pide, o algo falla, se
   muestra igual a los 8 segundos para no dejarla en blanco.
   ============================================================================= */
(function (global) {
  var token = null;
  try {
    var s = JSON.parse(localStorage.getItem('pa_sesion_activa') || 'null');
    token = s && s.token;
  } catch (e) {}
  if (!token) { location.replace('login.html'); return; }
  // Banner de mantenimiento programado (todas las páginas con sesión).
  document.write('<script src="js/mantenimiento.js"><\/script>');

  var root = document.documentElement;
  root.className += ' pa-validando';
  document.write('<style id="pa-validando-css">html.pa-validando body{visibility:hidden}</style>');

  var hecho = false;
  global.paSesionValidada = function () {
    if (hecho) return;
    hecho = true;
    root.className = root.className.replace(/\s*pa-validando/g, '');
  };
  setTimeout(global.paSesionValidada, 8000);
})(window);
