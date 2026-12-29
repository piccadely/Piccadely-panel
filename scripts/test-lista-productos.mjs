// Pruebas de listaProductos (productos-normalizacion.js): la lista "Nombre xN" de un pedido.
//   node scripts/test-lista-productos.mjs
import assert from "node:assert/strict";
import { listaProductos, normalizarProducto, esExcluidoProduccion } from "../productos-normalizacion.js";

const pruebas = [];
const prueba = (nombre, fn) => pruebas.push([nombre, fn]);
const RE = /^(.+) x(\d+)$/;
// Igual que producción / cocina / Productos necesarios: nombre normalizado → unidades.
const reporte = (items) => {
  const o = {};
  for (const it of items) { const m = it.match(RE); if (!m) continue; const raw = m[1].trim(); if (esExcluidoProduccion(raw)) continue; const n = normalizarProducto(raw); o[n] = (o[n] || 0) + Number(m[2]); }
  return o;
};
const viejo = (t) => String(t).split(", ");

prueba("PiccaCuadraditos (x 24 Unidades, Combinado) ×1 → UNA fila con el nombre completo", () => {
  const items = listaProductos("PiccaCuadraditos (x 24 Unidades, Combinado) x1");
  assert.deepEqual(items, ["PiccaCuadraditos (x 24 Unidades, Combinado) x1"]);
  assert.deepEqual(reporte(items), { [normalizarProducto("PiccaCuadraditos (x 24 Unidades, Combinado)")]: 1 });
  assert.equal(Object.keys(reporte(items)).some((n) => n === "Combinado)"), false);
});
prueba("el caso del reporte: #9397 + #9171 ya no dan 'Combinado)' ×3", () => {
  const t9397 = "Anita de Baires (XL - Comen 6 - Piccan 12) x1, PiccaCuadraditos (x 24 Unidades, Combinado) x1";
  const t9171 = "La Gourmet (XL - Comen 6 - Piccan 12) x1, PiccaChips (x 6 Unidades, Combinado) x1, PiccaChips (x 12 Unidades, Combinado) x1";
  const items = [...listaProductos(t9397), ...listaProductos(t9171)];
  assert.equal(items.length, 5);
  assert.equal(reporte(viejo(t9397).concat(viejo(t9171)))["Combinado)"], 3, "así fallaba antes");
  assert.equal(reporte(items)["Combinado)"], undefined);
});
prueba("dos productos normales → dos filas (igual que antes)", () => {
  const t = "Suttile (Chica - Come 1 - Piccan 3) x2, Amistad XL x1";
  assert.deepEqual(listaProductos(t), ["Suttile (Chica - Come 1 - Piccan 3) x2", "Amistad XL x1"]);
  assert.deepEqual(listaProductos(t), viejo(t));
});
prueba("pedidos sin comas en los nombres: lista y totales del reporte idénticos a antes", () => {
  const casos = [
    "", "Picada Grande x2, Tabla Chica x1, Envío x1", "Envío CABA x1", "Agregado de Pan (400Gr) x3, Coca Cola 500ml x2",
    "PiccaDT (4/4/2) (Comen 12 - Piccan 24) x1, HD (Hiper Divina) (XL - Comen 6 - Piccan 12) x2",
    "PiccaSandwich CYQ (Crudo y Queso) x4 x1, PiccaCuadraditos x24 x2, Caja Sandwichs Premium x 30 x1",
    "Suttile Chica x1, Descuento 10% Retiro x1, Producto sin cantidad", "a, , b", "Algo x1, ",
  ];
  for (const t of casos) {
    assert.deepEqual(listaProductos(t), viejo(t), t);
    assert.deepEqual(reporte(listaProductos(t)), reporte(viejo(t)), t);
  }
});
prueba("paréntesis en el nombre y ' xN' dentro del nombre: la cantidad es la del final", () => {
  const [a, b] = listaProductos("PiccaSandwich CYQ (Crudo y Queso) x4 x2, HD (Hiper Divina) (XL - Comen 6 - Piccan 12) x1");
  assert.deepEqual(a.match(RE).slice(1), ["PiccaSandwich CYQ (Crudo y Queso) x4", "2"]);
  assert.deepEqual(b.match(RE).slice(1), ["HD (Hiper Divina) (XL - Comen 6 - Piccan 12)", "1"]);
});
prueba("paréntesis que no cierran → corta como antes (no se traga el resto)", () => {
  for (const t of ["Algo (raro x1, Otro x2", "Combinado) x1, Otro x2", "A (b, c x1, D x1"]) assert.deepEqual(listaProductos(t), viejo(t), t);
});
prueba("pedido de Tienda Nube (products): una línea = un ítem, sin pasar por texto", () => {
  const products = [{ name: "Anita de Baires (XL - Comen 6 - Piccan 12)", quantity: 1 }, { name: "PiccaChips (x 6 Unidades, Combinado)", quantity: 2 }];
  assert.deepEqual(listaProductos(products), ["Anita de Baires (XL - Comen 6 - Piccan 12) x1", "PiccaChips (x 6 Unidades, Combinado) x2"]);
  assert.deepEqual(listaProductos([]), []);
});
prueba("null / undefined → como un texto vacío", () => {
  assert.deepEqual(listaProductos(null), [""]);
  assert.deepEqual(listaProductos(undefined), [""]);
});

let fallas = 0;
for (const [nombre, fn] of pruebas) {
  try { await fn(); console.log(`✓ ${nombre}`); }
  catch (e) { fallas++; console.log(`✗ ${nombre}\n   ${e.message}`); }
}
console.log(`\n${pruebas.length - fallas}/${pruebas.length} OK`);
process.exit(fallas ? 1 : 0);
