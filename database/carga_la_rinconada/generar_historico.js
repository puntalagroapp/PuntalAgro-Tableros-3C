// Genera el histórico de pastoreos de La Rinconada listo para importar desde
// el Registro de Pastoreos, a partir del archivo del cliente:
//
//   node database/carga_la_rinconada/generar_historico.js \
//        docs/historico_pastoreos_la_rinconada.json \
//        database/carga_la_rinconada/historico_pastoreos_la_rinconada_migracion.json
//
// Qué cambia respecto del original (el formato es el mismo, el importador del
// tablero no se toca):
//  - Los nombres de lote del Excel de pastoreos se reemplazan por los del Plan de
//    Uso (PlanUsoSueloRP-Ene2023.xlsx), así el importador los encuentra solos.
//  - Los lotes que no tienen un lote claro en el Plan NO se migran (decisión del
//    cliente, 2026-11-17): se sacan sus pastoreos. Las entregas sin hoja que iban
//    a esos lotes quedan como pendientes de asignar (el importador ya hace eso
//    cuando no encuentra el lote).
'use strict';
const fs = require('fs');

// Nombre en el histórico → nombre en el Plan de Uso. Los que ya coinciden
// (ignorando mayúsculas y espacios) no hace falta listarlos.
const EQUIVALENCIAS = {
  'LR 12 Gan A': 'LR 12 A Gan',
  'LR 12 Gan B': 'LR 12 B Gan',
  'LR 12 Gand C': 'LR 12 C Gan',
  'LR13 Agr': 'LR 13 agr',
  'LR 14Agr': 'LR 14 agr',
  'LR 15Agr': 'LR 15 agr',
  'LR16Agr': 'LR 16 agr',
  'Lr 17Agr': 'LR 17 agr',
  'Lr2 Agr': 'LR 2 agr',
  'LR4Agr': 'LR 4 agr',
  'LR5Agr': 'LR 5 agr',
  'LR6 Agr': 'LR 6 agr',
  'LR8 Agr': 'LR 8 agr',
  'LR9Agr': 'LR 9 agr',
  'LR 22': 'LR 22 A',              // 41 ha en el histórico; LR 22 A tiene 41,9 y LR 22 B no tiene superficie
  'LR24Gand': 'LR 24 gan',
  'LR 26 NORTE GAN': 'LR 26 N gan',
  'LR 26 SUR GAN': 'LR 26 S gan',
  'Lr 27Agr': 'LR 27 agr',
  'LR 28': 'LR 28 agr',            // el Plan trae dos filas "LR 28 agr": la segunda se carga como "LR 28 agr (2)"
  'LR 29N': 'LR 29 N agr',
  'LR29 Sur': 'LR 29 S agr',
  'PSA 8/4': 'PSA 8/4 agr',
  'PSA 15 PISTA': 'PSA 15 Pista agr',
  'PSA 32 Gan A': 'PSA 32 A Gan',
  'PSA 32 Gan B': 'PSA 32 B Gan',
  'PSA 33 Gan A': 'PSA 33 A Gan',
  'PSA 33 Gan B': 'PSA 33 B Gan',
  'PSA 34 GanA': 'PSA 34 A Gan',
  'PSA 34 Gan B': 'PSA 34 B Gan',
  'PSA34Gand C': 'PSA 34 C Gan',
  'PSA 47 Gan A': 'PSA 47 A Gan',
  'PSA 47 Gan B': 'PSA 47 B Gan',
  'PSA 50 Gan A': 'PSA 50 A Gan',
  'PSA 50Gan B': 'PSA 50 B Gan',
};

// Sin un lote claro en el Plan: no se migran.
const EXCLUIDOS = [
  'LR 7 Gan', 'LR 7 Gan Chico',                              // no hay "LR 7 Gan" en el Plan
  'Lr 11 Agr A', 'Lr 11 Agr B',                              // el Plan tiene un solo LR 11 agr
  'PSA 45 A Gand', 'PSA 45 Gan Agropiro', 'PSA 45 Gan B Agropiro', 'PSA 45 Gan CN', // PSA 45: no se sabe cuál es cuál
  'LR 10 Gan Natural', 'LR 10 Gand Laguna',                  // el Plan tiene un solo LR 10 Gan
  'PSA 51 Gan CN',                                           // sin pastoreos y sin lote en el Plan
];

const [, , origen, destino] = process.argv;
if (!origen || !destino) { console.error('Uso: node generar_historico.js <origen.json> <destino.json>'); process.exit(1); }
const J = JSON.parse(fs.readFileSync(origen, 'utf8'));
if (J.herramienta !== 'registro_pastoreos' || J.tipo !== 'historico') throw new Error('No es un histórico del Registro de Pastoreos');

const excl = new Set(EXCLUIDOS);
const nuevo = n => EQUIVALENCIAS[n] || n;
const H = J.hist;

// grupos (potreros que el Excel pastorea juntos)
const grupos = {};
for (const g in J.grupos) {
  if (J.grupos[g].some(n => excl.has(n))) throw new Error('Grupo con un lote excluido: ' + g);
  grupos[g] = J.grupos[g].map(nuevo);
}
const lotesDe = n => (J.grupos[n] || [n]);

// pastoreos
const p = [], fuera = {};
for (const x of H.p) {
  if (lotesDe(x[0]).some(n => excl.has(n))) { fuera[x[0]] = (fuera[x[0]] || 0) + 1; continue; }
  p.push([J.grupos[x[0]] ? x[0] : nuevo(x[0])].concat(x.slice(1)));
}

// superficie por lote (solo informativa en la pantalla de importación)
const lotes = {};
for (const n in H.lotes) {
  if (J.grupos[n]) { lotes[n] = H.lotes[n]; continue; }
  if (excl.has(n)) continue;
  lotes[nuevo(n)] = H.lotes[n];
}
for (const x of p) if (!lotes.hasOwnProperty(x[0]) && !grupos[x[0]]) lotes[x[0]] = null;

// equivalencias de las entregas sin hoja
const pendEq = {};
for (const n in J.pendEq) if (!excl.has(J.pendEq[n])) pendEq[n] = nuevo(J.pendEq[n]);

const out = Object.assign({}, J, {
  fuente: J.fuente + ' · nombres de lote del Plan de Uso PlanUsoSueloRP-Ene2023.xlsx',
  nota: J.nota + ' Generado para la migración: lotes renombrados al Plan de Uso; no se migran ' +
        Object.keys(fuera).sort().join(', ') + ' (sin lote claro en el Plan, decisión del cliente 2026-11-17).',
  hist: Object.assign({}, H, { p, lotes }),
  pendEq,
  grupos,
});
fs.writeFileSync(destino, JSON.stringify(out, null, 1) + '\n');

const nf = Object.values(fuera).reduce((a, b) => a + b, 0);
console.log('Pastoreos: ' + H.p.length + ' en el original, ' + p.length + ' migrados, ' + nf + ' fuera:');
for (const n of Object.keys(fuera).sort()) console.log('  ' + n + ': ' + fuera[n]);
const pendFuera = H.pend.filter(q => J.pendEq[q[4]] && excl.has(J.pendEq[q[4]])).length;
console.log('Entregas sin hoja: ' + H.pend.length + ' (' + pendFuera + ' iban a lotes excluidos: quedan pendientes de asignar)');
