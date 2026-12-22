// Ticket de "Repartidores en tránsito": un ticket por repartidor con sus pedidos En camino.
// Mismo mecanismo que las comandas: ESC/POS crudo por QZ Tray (imprimirRawQZ en App.jsx, misma impresora,
// codepage IBM858 y ancho de 32 columnas) y, si QZ no está, la misma ventana HTML de 80 mm con window.print().
// Recibe la tarjeta tal como se ve en pantalla (grupos por tanda y "Sin tanda", en el mismo orden).
// Sin montos, sin cliente y sin teléfono.

export const ANCHO_TICKET = 32;   // mismo ancho que las comandas (las líneas "----" de 32)

const ESC_INIT = "\x1B\x40";
const ESC_CP858 = "\x1B\x74\x12";
const IZQ = "\x1B\x61\x00";
const CENTRO = "\x1B\x61\x01";
const NORMAL = "\x1B\x21\x00";
const NEGRITA = "\x1B\x21\x08";
const NEGRITA_ALTO = "\x1B\x21\x18";     // negrita + doble alto (mismo modo que "NOTA DEL CLIENTE" en la comanda)
const GRANDE = "\x1B\x21\x30";           // doble alto + doble ancho (mismo modo que "COBRAR EN ENTREGA")
const CORTE = "\x1D\x56\x00";
const LINEA = "-".repeat(ANCHO_TICKET) + "\n";

// La térmica imprime en IBM858: guiones largos y el punto medio se pasan a "-".
const limpiar = (t) => String(t ?? "").replace(/[–—·•]/g, "-").replace(/\s+/g, " ").trim();

// Corta en palabras sin pasarse del ancho; una palabra más larga que el ancho se parte (nunca se pierde texto).
export function partirTexto(texto, ancho) {
  const palabras = limpiar(texto).split(" ").filter(Boolean);
  const lineas = [];
  let actual = "";
  for (let w of palabras) {
    while (w.length > ancho) {
      if (actual) { lineas.push(actual); actual = ""; }
      lineas.push(w.slice(0, ancho));
      w = w.slice(ancho);
    }
    if (!w) continue;
    if (!actual) actual = w;
    else if (actual.length + 1 + w.length <= ancho) actual += " " + w;
    else { lineas.push(actual); actual = w; }
  }
  if (actual) lineas.push(actual);
  return lineas;
}

const textoPedidos = (n) => `${n} ${n === 1 ? "pedido" : "pedidos"}`;

// tarjeta: { repartidor, total, efectivo, tandas: [{ clave, sinTanda, nombre, id, createdAt, pendientes: [pedido] }] }
// opts: { local, fechaHora, esEfectivo(p), tituloGrupo(t) }
export function ticketTransitoESCPOS(tarjeta, { local, fechaHora, esEfectivo, tituloGrupo }) {
  const out = [ESC_INIT, ESC_CP858, CENTRO];
  // Nombre grande (doble ancho: entran 16 caracteres por renglón).
  out.push(GRANDE, ...partirTexto(tarjeta.repartidor, ANCHO_TICKET / 2).map(l => l + "\n"), NORMAL);
  out.push(NEGRITA_ALTO, textoPedidos(tarjeta.total) + "\n", NORMAL);
  out.push(...partirTexto(`${local} - ${fechaHora}`, ANCHO_TICKET).map(l => l + "\n"));
  out.push(IZQ);
  for (const g of tarjeta.tandas) {
    out.push(LINEA, NEGRITA, ...partirTexto(`${tituloGrupo(g)} (${g.pendientes.length})`, ANCHO_TICKET).map(l => l + "\n"), NORMAL, LINEA);
    g.pendientes.forEach((p, i) => {
      if (i > 0) out.push("\n");
      const numero = limpiar(p.numero);
      const sangria = " ".repeat(numero.length + 1);
      const ancho = ANCHO_TICKET - sangria.length;
      const dir = partirTexto(p.direccion || "Sin direccion", ancho);
      // Número en negrita y la dirección a su lado; si es larga, sigue en los renglones de abajo con sangría.
      out.push(NEGRITA, numero, NORMAL, " ", dir[0] || "", "\n");
      dir.slice(1).forEach(l => out.push(sangria, l, "\n"));
      if (p.barrio) partirTexto(p.barrio, ancho).forEach(l => out.push(sangria, l, "\n"));
      if (esEfectivo(p)) out.push(sangria, NEGRITA_ALTO, "EN EFECTIVO", NORMAL, "\n");
    });
  }
  out.push(LINEA);
  if (tarjeta.efectivo > 0) out.push(NEGRITA_ALTO, `Pedidos en efectivo: ${tarjeta.efectivo}\n`, NORMAL, LINEA);
  out.push("\n\n\n", CORTE);
  return out.join("");
}

const esc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Fallback sin QZ: un documento HTML de 80 mm, un ticket por página (mismo esquema que el lote de comandas).
export function ticketsTransitoHTML(tarjetas, { local, fechaHora, esEfectivo, tituloGrupo }) {
  const bloques = tarjetas.map(r => `<div class="ticket">
    <div class="centro"><div class="nombre">${esc(r.repartidor)}</div><div class="cant">${esc(textoPedidos(r.total))}</div><div class="chico">${esc(local)} - ${esc(fechaHora)}</div></div>
    ${r.tandas.map(g => `<div class="linea"></div><div class="grupo">${esc(tituloGrupo(g))} (${g.pendientes.length})</div><div class="linea"></div>
      ${g.pendientes.map(p => `<div class="pedido"><b class="num">${esc(p.numero)}</b><div class="dir"><div>${esc(p.direccion || "Sin dirección")}</div>${p.barrio ? `<div>${esc(p.barrio)}</div>` : ""}${esEfectivo(p) ? `<div class="efectivo">EN EFECTIVO</div>` : ""}</div></div>`).join("")}`).join("")}
    <div class="linea"></div>
    ${r.efectivo > 0 ? `<div class="total-ef">Pedidos en efectivo: ${r.efectivo}</div><div class="linea"></div>` : ""}
  </div>`).join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Repartidores en tránsito (${tarjetas.length})</title>
    <style>* { margin:0; padding:0; box-sizing:border-box; } body { font-family:'Courier New',monospace; font-size:12px; color:#000; } .ticket { width:80mm; padding:4mm; } .ticket:not(:last-child) { break-after:page; page-break-after:always; } .centro { text-align:center; } .nombre { font-size:22px; font-weight:bold; overflow-wrap:anywhere; } .cant { font-size:15px; font-weight:bold; margin-top:2px; } .chico { font-size:10px; margin-top:2px; } .linea { border-top:1px dashed #000; margin:6px 0; } .grupo { font-weight:bold; } .pedido { display:flex; gap:6px; margin:6px 0; } .num { flex-shrink:0; } .dir { min-width:0; overflow-wrap:anywhere; } .efectivo { display:inline-block; background:#000; color:#fff; font-weight:bold; font-size:13px; padding:1px 4px; margin-top:2px; -webkit-print-color-adjust:exact; print-color-adjust:exact; } .total-ef { font-size:14px; font-weight:bold; } @media print { @page { margin:0; size:80mm auto; } }</style></head><body>
    ${bloques}
    <script>window.onload=function(){window.print();}<\/script></body></html>`;
}
