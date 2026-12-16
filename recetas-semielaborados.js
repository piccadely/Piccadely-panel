// Semielaborados a preparar (Productos necesarios). INFORMATIVO: no toca el cálculo de insumos.
// Recorre las recetas como explotarReceta (mismo límite de profundidad y de ciclos) y cuenta las UNIDADES de cada
// receta tipo "semielaborado", a cualquier nivel (adentro de cajas, productos, combos o de otro semielaborado),
// más las que se venden sueltas (producto del pedido vinculado directo al semielaborado).
//   demanda:        { nombre normalizado → cantidad }  (la MISMA que recibe explotarDemandaInsumos)
//   recetaPorClave: { clave de vínculo → receta_id }   (el MISMO mapa que usa explotarDemandaInsumos)
//   recetasById:    índice de cargarRecetasIndex
//   claveProducto:  la función de clave de server.js
// Devuelve [{ receta_id, nombre, cantidad, desglose: [{ origen, suelta, cantidad }] }], por nombre.
// origen = nombre de la receta del pedido (caja/producto/combo) o "Venta suelta".
export const ORIGEN_VENTA_SUELTA = "Venta suelta";

export function semielaboradosDeDemanda(demanda, recetaPorClave, recetasById, claveProducto) {
  const porSemi = {};   // receta_id -> { receta_id, nombre, cantidad, desglose: { origen -> { origen, suelta, cantidad } } }
  const sumar = (semi, origen, suelta, cant) => {
    const s = (porSemi[semi.id] ||= { receta_id: semi.id, nombre: semi.nombre, cantidad: 0, desglose: {} });
    s.cantidad += cant;
    const d = (s.desglose[origen] ||= { origen, suelta, cantidad: 0 });
    d.cantidad += cant;
  };
  const recorrer = (recetaId, mult, origen, suelta, depth, seen) => {
    const r = recetasById[recetaId];
    if (!r || depth > 5 || seen.has(recetaId)) return;   // explotarReceta ya avisa de estos casos
    if (r.tipo === "semielaborado") sumar(r, origen, suelta, mult);
    const seen2 = new Set(seen); seen2.add(recetaId);
    for (const l of r.lineas || []) {
      if (!l.subreceta_id) continue;
      recorrer(l.subreceta_id, mult * (Number(l.cantidad) || 0), origen, suelta, depth + 1, seen2);
    }
  };
  for (const [nombre, qty] of Object.entries(demanda)) {
    const recetaId = recetaPorClave[claveProducto(nombre)];
    const r = recetaId && recetasById[recetaId];
    if (!r) continue;
    const suelta = r.tipo === "semielaborado";
    recorrer(recetaId, Number(qty) || 0, suelta ? ORIGEN_VENTA_SUELTA : r.nombre, suelta, 0, new Set());
  }
  return Object.values(porSemi)
    .filter((s) => s.cantidad > 0)
    .map((s) => ({
      ...s,
      desglose: Object.values(s.desglose).filter((d) => d.cantidad > 0)
        .sort((a, b) => (a.suelta - b.suelta) || (b.cantidad - a.cantidad) || a.origen.localeCompare(b.origen)),
    }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre));
}
