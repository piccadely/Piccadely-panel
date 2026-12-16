// Importación de seeds estrictos de recetas (compartido por server.js y los tests).
import { normalizarProducto, claveProducto } from "./productos-normalizacion.js";

export const nombreInsumoComparable = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim().toLowerCase();

// Seed estricto: devuelve { conflictos, aCrear }. Con algún conflicto no se escribe nada.
//  - insumo "existente": el código tiene que estar en el maestro, activo, con ese nombre y unidad.
//  - insumo nuevo: si el código ya existe tiene que ser el mismo (nombre y unidad); si no existe, el nombre
//    no puede estar usado por otro código. Se crea sin precio.
//  - cada línea de receta usa un código declarado en "insumos" y el modo va con la unidad (gramos ↔ g, unidades ↔ unidad).
//    Las líneas con "receta" (componente) no se miran acá.
export function validarSeedEstricto(seed, insumosMaestro) {
  const conflictos = [], aCrear = [];
  const porCodigo = {}; for (const i of insumosMaestro) if (i.codigo != null) porCodigo[i.codigo] = i;
  const porNombre = {}; for (const i of insumosMaestro) (porNombre[nombreInsumoComparable(i.nombre)] ||= []).push(i);
  const declarados = {};
  for (const s of (seed.insumos || [])) {
    declarados[s.codigo] = s;
    const m = porCodigo[s.codigo];
    if (m) {
      if (nombreInsumoComparable(m.nombre) !== nombreInsumoComparable(s.nombre)) conflictos.push(`Código ${s.codigo}: en el maestro es «${m.nombre}», el seed espera «${s.nombre}».`);
      else if (m.unidad !== s.unidad) conflictos.push(`Código ${s.codigo} («${m.nombre}»): en el maestro es por ${m.unidad === "g" ? "peso" : "unidad"}, el seed espera ${s.unidad === "g" ? "peso" : "unidad"}.`);
      else if (m.activo === false) conflictos.push(`Código ${s.codigo} («${m.nombre}») está dado de baja en el maestro.`);
    } else if (s.existente) {
      conflictos.push(`Código ${s.codigo} («${s.nombre}») no existe en el maestro.`);
    } else {
      const otro = (porNombre[nombreInsumoComparable(s.nombre)] || [])[0];
      if (otro) conflictos.push(`«${s.nombre}» ya existe en el maestro con el código ${otro.codigo ?? "(sin código)"}; el seed lo crea con el ${s.codigo}.`);
      else aCrear.push(s);
    }
  }
  for (const rc of (seed.recetas || [])) for (const ln of (rc.lineas || [])) {
    if (ln.receta !== undefined) continue;
    const d = declarados[ln.codigo];
    if (!d) { conflictos.push(`Código ${ln.codigo} (en "${rc.nombre}") no está en la lista de insumos del seed.`); continue; }
    if ((ln.modo === "gramos") !== (d.unidad === "g")) conflictos.push(`Código ${ln.codigo} (en "${rc.nombre}"): modo ${ln.modo} no va con un insumo por ${d.unidad === "g" ? "peso" : "unidad"}.`);
  }
  return { conflictos: [...new Set(conflictos)], aCrear };
}

const claveNombre = (s) => String(s || "").trim().toLowerCase();
export const claveVinculo = (nombre) => claveProducto(normalizarProducto(String(nombre || "").trim()));
const TIPO_LABEL = { producto: "producto", modulo: "módulo", combo: "combo", semielaborado: "semielaborado" };

// Seed de cajas (semielaborados + cajas + reemplazo de líneas de recetas existentes + vínculos explícitos).
// Corre dentro de la transacción del llamador (no hace BEGIN/COMMIT). Devuelve:
//   { ok: true, resumen }  ó  { ok: false, status, error, conflictos? }  (con ok:false no escribió nada).
//
// Seed: { insumos, semielaborados: [{nombre, lineas, vinculo?}], recetas: [{nombre, lineas, vinculo?}], reemplazar: [{nombre, lineas}] }
// Línea: { codigo, modo: "gramos"|"unidades", cantidad, desperdicio_pct? }  ó  { receta, cantidad }  (componente, en unidades).
export async function importarSeedCajas(client, seed, { avisoReemplazar = "" } = {}) {
  const semis = seed.semielaborados || [], cajas = seed.recetas || [], reemp = seed.reemplazar || [];
  const recR = await client.query("SELECT id, nombre, tipo, activo FROM recetas");
  const recByNombre = {}; for (const r of recR.rows) recByNombre[claveNombre(r.nombre)] = r;

  // 1) Las recetas a reemplazar tienen que existir (si no, no se hace nada).
  const faltan = reemp.filter(rc => !recByNombre[claveNombre(rc.nombre)]).map(rc => rc.nombre);
  if (faltan.length) return { ok: false, status: 409, error: `No se importó nada: no existen ${faltan.length === 1 ? "la receta" : "las recetas"} ${faltan.map(n => `"${n}"`).join(", ")}.${avisoReemplazar ? " " + avisoReemplazar : ""}`, conflictos: [] };

  // 2) Validación completa antes de escribir.
  const todas = [
    ...semis.map(x => ({ ...x, _tipo: "semielaborado" })),
    ...cajas.map(x => ({ ...x, _tipo: "producto" })),
    ...reemp.map(x => ({ ...x, _tipo: null })),
  ];
  const maestro = await client.query("SELECT id, codigo, nombre, unidad, activo FROM insumos");
  const { conflictos, aCrear } = validarSeedEstricto({ insumos: seed.insumos, recetas: todas }, maestro.rows);
  const nombresSeed = new Set();
  for (const rc of [...semis, ...cajas]) {
    const k = claveNombre(rc.nombre);
    if (nombresSeed.has(k)) conflictos.push(`"${rc.nombre}" está dos veces en el seed.`);
    nombresSeed.add(k);
  }
  for (const rc of todas) {
    if (!rc.nombre || !String(rc.nombre).trim()) { conflictos.push("Hay una receta sin nombre en el seed."); continue; }
    if (!(rc.lineas || []).length) conflictos.push(`"${rc.nombre}" no tiene líneas.`);
    const ex = recByNombre[claveNombre(rc.nombre)];
    if (rc._tipo && ex && ex.tipo !== rc._tipo) conflictos.push(`Ya existe "${ex.nombre}" como ${TIPO_LABEL[ex.tipo] || ex.tipo}; el seed la carga como ${TIPO_LABEL[rc._tipo]}.`);
    if (ex && ex.activo === false) conflictos.push(`"${ex.nombre}" está dada de baja.`);
    for (const ln of (rc.lineas || [])) {
      if (!(Number(ln.cantidad) > 0)) conflictos.push(`Cantidad inválida en "${rc.nombre}" (${ln.receta ?? ln.codigo}).`);
      if (ln.receta === undefined) continue;
      if (rc._tipo === "semielaborado") { conflictos.push(`El semielaborado "${rc.nombre}" no puede tener componentes ("${ln.receta}").`); continue; }
      const k = claveNombre(ln.receta);
      const enSeed = semis.some(s => claveNombre(s.nombre) === k);
      const ex2 = recByNombre[k];
      if (!enSeed && !ex2) conflictos.push(`Componente "${ln.receta}" (en "${rc.nombre}") no existe ni está en el seed.`);
      else if (!enSeed && ex2.activo === false) conflictos.push(`Componente "${ln.receta}" (en "${rc.nombre}") está dado de baja.`);
      if (k === claveNombre(rc.nombre)) conflictos.push(`"${rc.nombre}" se incluye a sí misma.`);
    }
  }
  const conf = [...new Set(conflictos)];
  if (conf.length) return { ok: false, status: 409, error: "No se importó nada: el seed no coincide con el maestro.", conflictos: conf };

  // 3) Escritura.
  const resumen = { insumos_creados: [], semielaborados_creados: 0, recetas_creadas: 0, salteadas: 0, salteadas_nombres: [], reemplazadas: [], sin_cambios: [], vinculadas: 0, vinculos_ya_estaban: 0, vinculos_conflicto: [] };
  for (const s of aCrear) {
    await client.query("INSERT INTO insumos (codigo, nombre, categoria, unidad) VALUES ($1,$2,$3,$4)", [s.codigo, s.nombre, s.categoria || null, s.unidad]);
    resumen.insumos_creados.push(`${s.codigo} ${s.nombre}`);
  }
  const insR = await client.query("SELECT id, codigo, nombre FROM insumos WHERE codigo IS NOT NULL");
  const insByCodigo = {}, insById = {}; for (const i of insR.rows) { insByCodigo[i.codigo] = i.id; insById[i.id] = i; }
  const recIdByNombre = {}; for (const r of recR.rows) recIdByNombre[claveNombre(r.nombre)] = r.id;

  const insertarLineas = async (recetaId, lineas) => {
    let orden = 0;
    for (const ln of lineas) {
      if (ln.receta !== undefined) {
        await client.query("INSERT INTO receta_lineas (receta_id, orden, subreceta_id, modo, cantidad, desperdicio_pct) VALUES ($1,$2,$3,'unidades',$4,0)",
          [recetaId, orden++, recIdByNombre[claveNombre(ln.receta)], ln.cantidad]);
      } else {
        await client.query("INSERT INTO receta_lineas (receta_id, orden, insumo_id, modo, cantidad, peso_g, desperdicio_pct) VALUES ($1,$2,$3,$4,$5,$6,$7)",
          [recetaId, orden++, insByCodigo[ln.codigo], ln.modo === "gramos" ? "gramos" : "unidades", ln.cantidad, ln.peso_g ?? null, ln.desperdicio_pct ?? 0]);
      }
    }
  };
  const crear = async (rc, tipo) => {
    const k = claveNombre(rc.nombre);
    if (recIdByNombre[k]) { resumen.salteadas++; resumen.salteadas_nombres.push(rc.nombre); return; }
    const r = await client.query("INSERT INTO recetas (nombre, tipo) VALUES ($1,$2) RETURNING id", [String(rc.nombre).trim(), tipo]);
    recIdByNombre[k] = r.rows[0].id;
    await insertarLineas(r.rows[0].id, rc.lineas);
    if (tipo === "semielaborado") resumen.semielaborados_creados++; else resumen.recetas_creadas++;
  };
  for (const s of semis) await crear(s, "semielaborado");
  for (const c of cajas) await crear(c, "producto");

  // Reemplazo de líneas (conserva id y vínculos). Sin cambios → no toca nada.
  const nombreRec = {}; for (const r of (await client.query("SELECT id, nombre FROM recetas")).rows) nombreRec[r.id] = r.nombre;
  const describir = (l) => l.subreceta_id
    ? `${nombreRec[l.subreceta_id] || "#" + l.subreceta_id} × ${Number(l.cantidad)}`
    : `${insById[l.insumo_id]?.codigo ?? "?"} ${insById[l.insumo_id]?.nombre || "#" + l.insumo_id} ${Number(l.cantidad)}${l.modo === "gramos" ? " g" : " u"}${Number(l.desperdicio_pct) ? ` (+${Number(l.desperdicio_pct)}%)` : ""}`;
  const firma = (l) => [l.subreceta_id || "", l.insumo_id || "", l.modo, Number(l.cantidad), l.peso_g == null ? "" : Number(l.peso_g), Number(l.desperdicio_pct)].join("|");
  for (const rc of reemp) {
    const id = recIdByNombre[claveNombre(rc.nombre)];
    const antes = (await client.query("SELECT * FROM receta_lineas WHERE receta_id = $1 ORDER BY orden, id", [id])).rows;
    const nuevas = rc.lineas.map(ln => ln.receta !== undefined
      ? { subreceta_id: recIdByNombre[claveNombre(ln.receta)], insumo_id: null, modo: "unidades", cantidad: ln.cantidad, peso_g: null, desperdicio_pct: 0 }
      : { subreceta_id: null, insumo_id: insByCodigo[ln.codigo], modo: ln.modo === "gramos" ? "gramos" : "unidades", cantidad: ln.cantidad, peso_g: ln.peso_g ?? null, desperdicio_pct: ln.desperdicio_pct ?? 0 });
    if (antes.map(firma).join("\n") === nuevas.map(firma).join("\n")) { resumen.sin_cambios.push(rc.nombre); continue; }
    await client.query("DELETE FROM receta_lineas WHERE receta_id = $1", [id]);
    await insertarLineas(id, rc.lineas);
    resumen.reemplazadas.push({ nombre: rc.nombre, antes: antes.map(describir), despues: nuevas.map(describir) });
  }

  // Vínculos explícitos. Ya vinculado a la misma receta → salteado; a otra → conflicto (no se pisa).
  const vR = await client.query("SELECT rp.id, rp.receta_id, rp.producto_nombre, rp.producto_clave, r.nombre AS receta, r.activo FROM receta_productos rp JOIN recetas r ON r.id = rp.receta_id ORDER BY rp.id");
  const idx = new Map();
  for (const x of vR.rows) { const k = claveVinculo(x.producto_nombre); if (!idx.has(k)) idx.set(k, x); }
  for (const x of vR.rows) idx.set(x.producto_clave, x);
  for (const rc of [...semis, ...cajas]) {
    if (!rc.vinculo) continue;
    const id = recIdByNombre[claveNombre(rc.nombre)];
    const producto = String(rc.vinculo).trim(), clave = claveVinculo(producto);
    const ex = idx.get(clave);
    if (ex && ex.receta_id === id) { resumen.vinculos_ya_estaban++; continue; }
    if (ex) { resumen.vinculos_conflicto.push({ producto, receta: rc.nombre, vinculado_a: ex.receta, receta_activa: !!ex.activo }); continue; }
    const ins = await client.query("INSERT INTO receta_productos (receta_id, producto_nombre, producto_clave) VALUES ($1,$2,$3) RETURNING id", [id, producto, clave]);
    idx.set(clave, { id: ins.rows[0].id, receta_id: id, producto_nombre: producto, producto_clave: clave, receta: rc.nombre, activo: true });
    resumen.vinculadas++;
  }
  return { ok: true, resumen };
}
