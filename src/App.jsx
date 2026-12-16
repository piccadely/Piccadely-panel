import { Fragment, useState, useEffect, useRef, useMemo, useSyncExternalStore } from "react";
    import axios from "axios";
    import * as XLSX from "xlsx";
    import jsPDF from "jspdf";
    import autoTable from "jspdf-autotable";
    import Login from "./Login";
    import Usuarios from "./Usuarios";
    import { getUsuarioGuardado, validarSesion, cerrarSesion, ROL_LABELS, guardarVistaActual, tomarVistaPrevia } from "./auth-utils";
    import { normalizarProducto, esExcluidoProduccion, esBasuraVenta, claveProducto, SUFIJOS_TAMANO, calcularEnvioTN, tabReglaLocalTN } from "../productos-normalizacion.js";
    import { linkWhatsAppAR } from "../Routes/telefonoAR.js";   // link wa.me con la misma normalización de teléfonos que el backend
    import { ZONAS_ENVIO, renglonesDeCarrito, reconstruirRenglones, resumenRenglones, sanitizarRenglones } from "../facturacion-renglones.js";   // renglones con precio del pedido (alta, edición y facturación), compartidos con el backend

    const API = import.meta.env.VITE_API_URL || "https://piccadely-panel-production.up.railway.app";

    function parsearFranja(ownerNote) {
      if (!ownerNote) return { fecha: null, franja: null };
      const match = ownerNote.match(/(\d+\/\d+\/\d+), entre las (\d+:\d+) y las (\d+:\d+)/);
      if (!match) return { fecha: null, franja: null };
      const [, fecha, inicio, fin] = match;
      const [dia, mes, anio] = fecha.split("/");
      return {
        fecha: `${anio}-${mes.padStart(2,"0")}-${dia.padStart(2,"0")}`,
        franja: `${inicio} – ${fin}`
      };
    }

    // Orden canónico de turnos (para mostrar/ordenar/desglosar).
    const TURNOS_ORDEN = ["Mañana", "Mediodía", "Tarde", "Fuera de horario", "Sin horario"];
    // Turno según la hora de INICIO de la franja. Reusa el mismo parseo que el panel
    // (primer HH:MM de franjaDisplay). Sin HH:MM -> "Sin horario".
    function turnoDe(franjaDisplay) {
      const m = String(franjaDisplay || "").match(/(\d{1,2}):(\d{2})/);
      if (!m) return "Sin horario";
      const min = Number(m[1]) * 60 + Number(m[2]);
      if (min < 360 || min >= 1380) return "Fuera de horario"; // <06:00 o >=23:00
      if (min < 720) return "Mañana";                          // 06:00–11:59
      if (min < 1020) return "Mediodía";                       // 12:00–16:59
      return "Tarde";                                          // 17:00–22:59
    }

    function nextEstado(e) {
      const seq = ["Por empaquetar", "Listo", "En camino", "Entregado"];
      const i = seq.indexOf(e);
      return i < seq.length - 1 ? seq[i + 1] : e;
    }

    const ESTADO_COLORS = {
      "Por empaquetar": { bg: "#f0f0e8", text: "#555" },
      "Listo":          { bg: "#faeeda", text: "#633806" },
      "En camino":      { bg: "#e6f1fb", text: "#0c447c" },
      "Entregado":      { bg: "#eaf3de", text: "#27500a" },
    };

    const REPARTIDORES_DEFAULT = ["Sin asignar"];
    const MEDIOS_PAGO = ["Mercado Pago", "Efectivo", "Transferencia", "Rappi", "MP Delivery", "Pedidos Ya", "Pedidos Ya Efectivo", "Otro"];
    // Medios que entran FÍSICAMENTE como efectivo a la caja → suman al efectivo/saldo esperado.
    // (El desglose "ventas por medio de pago" sigue mostrando cada uno por separado.)
    const EFECTIVO_CAJA = ["Efectivo", "Pedidos Ya Efectivo"];

    const TABS = [
      { id: "retiro-at",    label: "🏪 Retiro A. Thomas" },
      { id: "retiro-fr",   label: "🏪 Retiro French" },
      { id: "delivery-at", label: "🚚 Delivery A. Thomas" },
      { id: "delivery-fr", label: "🚚 Delivery French" },
      { id: "nuevo",       label: "➕ Nuevo pedido" },
    ];

    // Zonas de envío para el alta manual (ZONAS_ENVIO): viven en facturacion-renglones.js, porque la
    // facturación las usa para reconstruir el precio del envío de pedidos viejos.

    const TN_CODE_FRENCH = "01KQ7S2Z0799JKAT5A1VTH12EQ";
    const TN_CODE_AT = "01KQ7TFQPTTZQ7CFFKCKVWEZQV";

    function clasificarPedido(p) {
      const regla = tabReglaLocalTN(p);   // creados desde REGLA_LOCAL_TN_DESDE: envío → delivery-at; retiro → su local
      if (regla) return regla;
      const ff = p.fulfillments?.[0];
      const tipo = ff?.shipping?.type || "";
      const optionName = (ff?.shipping?.option?.name || "").toLowerCase();
      const optionCode = ff?.shipping?.option?.code || "";
      const esPickup = tipo === "pickup" || optionName.includes("retiro") || optionName.includes("pickup") || optionName.includes("local");
      let esFrench;
      if (optionCode === TN_CODE_FRENCH) esFrench = true;
      else if (optionCode === TN_CODE_AT) esFrench = false;
      else esFrench = optionName.includes("recoleta");
      if (esPickup) return esFrench ? "retiro-fr" : "retiro-at";
      return esFrench ? "delivery-fr" : "delivery-at";
    }

    function medioPagoLabel(gateway) {
      if (!gateway) return "Otro";
      if (gateway.includes("mercado-pago")) return "Mercado Pago";
      if (gateway.includes("offline") || gateway.includes("efectivo")) return "Efectivo";
      if (gateway.includes("transfer")) return "Transferencia";
      if (gateway === "not-provided") return "Efectivo";
      return "Otro";
    }

    function localLabel(tabActual) {
      if (tabActual === "retiro-at" || tabActual === "delivery-at") return "A. Thomas";
      if (tabActual === "retiro-fr" || tabActual === "delivery-fr") return "French";
      return "—";
    }

    const FORM_INICIAL = {
      cliente: "", telefono: "", email: "", direccion: "", entreCalles: "", barrio: "", zona: "",
      fecha: fechaArgentina(), franjaInicio: "", franjaFin: "", nota: "", medioPago: "Efectivo",
      seccion: "delivery-at", cobrar: true, esCorporativo: false,
    };

    // Polling que se adapta a la pestaña: visible → cada `ms`; oculta → cada `msOculta` (más lento, para que sigan
    // saliendo los avisos de beep y título) o FRENADO del todo si no se pasa `msOculta`. Al volver a la pestaña
    // refresca enseguida y retoma el ritmo normal. Devuelve la función de limpieza para el useEffect.
    function intervaloVisible(fn, ms, msOculta = null) {
      let t = null;
      const parar = () => { if (t !== null) { clearInterval(t); t = null; } };
      const programar = () => {
        parar();
        const oculta = document.visibilityState === "hidden";
        if (!oculta) t = setInterval(fn, ms);
        else if (msOculta) t = setInterval(fn, msOculta);
      };
      const alCambiar = () => { if (document.visibilityState !== "hidden") fn(); programar(); };
      programar();
      document.addEventListener("visibilitychange", alCambiar);
      return () => { parar(); document.removeEventListener("visibilitychange", alCambiar); };
    }

    function fechaArgentina(d = new Date()) {
      return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
    }

    const HOY = fechaArgentina();
    // Piso de fecha por defecto para reportes sin rango elegido (el endpoint
    // exige desde/hasta; este valor sólo aplica cuando el usuario no filtró).
    const REPORTE_FECHA_MIN = "2024-01-01";
    function restarDias(f, n) {
      const [y, m, d] = f.split("-").map(Number);
      const dt = new Date(y, m - 1, d);
      dt.setDate(dt.getDate() - n);
      return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    }
    function diasEntre(desde, hasta) {
      return Math.round((new Date(hasta + "T12:00:00") - new Date(desde + "T12:00:00")) / 86400000);
    }
    // Lunes (inicio de semana ISO) de la semana a la que pertenece "f" (YYYY-MM-DD).
    // getDay(): 0=domingo..6=sábado; (dia+6)%7 = cuántos días retroceder hasta el lunes.
    function lunesDeLaSemana(f) {
      const [y, m, d] = f.split("-").map(Number);
      const dia = new Date(y, m - 1, d).getDay();
      return restarDias(f, (dia + 6) % 7);
    }
    // Rango del período anterior para comparar contra el actual.
    // "semana": mismo tramo de la semana pasada, alineado por día (lunes→hoy vs lunes→mismo día).
    // "custom": misma duración inmediatamente anterior a dashDesde.
    function rangoAnterior(dashModo, dashDesde, dashHasta) {
      if (dashModo === "semana") {
        return { prevDesde: restarDias(dashDesde, 7), prevHasta: restarDias(dashHasta, 7) };
      }
      return { prevDesde: restarDias(dashDesde, diasEntre(dashDesde, dashHasta) + 1), prevHasta: restarDias(dashDesde, 1) };
    }
    // Default de los reportes al entrar: últimos 7 días (hoy−6 → hoy). Si el usuario borra las
    // fechas se sigue viendo toda la historia (REPORTE_FECHA_MIN), pero nunca al entrar.
    const DESDE_7_DIAS = restarDias(HOY, 6);
    // Atajos de rango para los filtros de fecha. Devuelve { desde, hasta } (YYYY-MM-DD).
    function rangoAtajo(clave) {
      const iniMes = HOY.slice(0, 8) + "01";
      if (clave === "semana") return { desde: lunesDeLaSemana(HOY), hasta: HOY };
      if (clave === "7dias") return { desde: DESDE_7_DIAS, hasta: HOY };
      if (clave === "mes") return { desde: iniMes, hasta: HOY };
      const finMesPasado = restarDias(iniMes, 1);   // mes pasado completo
      return { desde: finMesPasado.slice(0, 8) + "01", hasta: finMesPasado };
    }
    const ATAJOS_FECHA = [["semana", "Esta semana"], ["7dias", "Últimos 7 días"], ["mes", "Este mes"], ["mesPasado", "Mes pasado"]];
    function AtajosFecha({ desde, hasta, setDesde, setHasta }) {
      return (
        <span style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>
          {ATAJOS_FECHA.map(([clave, texto]) => {
            const r = rangoAtajo(clave);
            const activo = r.desde === desde && r.hasta === hasta;
            return (
              <button key={clave} type="button" onClick={() => { setDesde(r.desde); setHasta(r.hasta); }}
                style={{ fontSize: 11, padding: "5px 9px", borderRadius: 6, cursor: "pointer", whiteSpace: "nowrap", background: activo ? "#FFF3E8" : "#fff", border: `1px solid ${activo ? "#F68B32" : "#ddd"}`, color: activo ? "#F68B32" : "#555", fontWeight: activo ? 600 : 400 }}>
                {texto}
              </button>
            );
          })}
        </span>
      );
    }
    function guardarEstadoDB(id, estado, usuario) {
    axios.post(`${API}/api/estados/${id}`, { ...estado, usuario }).catch(console.error);
  }

    function fmt(n) { return `$${Number(n).toLocaleString("es-AR")}`; }
    // Movimiento de caja ANULADO (p. ej. la salida de un sobre duplicado): monto 0 y el original en monto_anulado.
    // Ya no suma en ningún saldo; en las listas se muestra tachado con el monto original y el motivo.
    const movAnulado = (m) => m && m.monto_anulado !== null && m.monto_anulado !== undefined;
    function MotivoAnulacionMov({ m }) {
      return <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>Anulado{m.anulado_por ? ` por ${m.anulado_por}` : ""}{m.anulado_at ? ` el ${new Date(m.anulado_at).toLocaleDateString("es-AR")}` : ""}: {m.anulado_motivo || "sin motivo"}</div>;
    }
    function sumar(arr) { return arr.reduce((a, p) => a + p.totalNum, 0); }

    function fechaTagArchivo(desde, hasta) {
      if (desde && hasta) return `${desde}_a_${hasta}`;
      if (desde) return `desde_${desde}`;
      if (hasta) return `hasta_${hasta}`;
      return new Date().toISOString().split("T")[0];
    }

    // ─── COMANDA: ESC/POS + impresión por QZ Tray ────────────────────────
    // Compartido entre la impresión individual (imprimirComanda) y el lote
    // (imprimirComandasLote). El formato/template y la config de QZ son los
    // mismos; el lote sólo concatena varias comandas (con su corte de papel).
    function comandaLineasESCPOS(p, estadoActual, repartidorActual, cobrar) {
      return [
          "\x1B\x40",
          "\x1B\x74\x12",
          "\x1B\x61\x01",
          "\x1B\x21\x30",
          "PICCADELY\n",
          "\x1B\x21\x00",
          "comanda de pedido\n",
          "--------------------------------\n",
          "\x1B\x61\x00",
          "\x1B\x21\x10",
          `${p.numero}  ${p.fechaDisplay ? new Date(p.fechaDisplay+"T12:00:00").toLocaleDateString("es-AR",{day:"numeric",month:"long"}) : "-"}\n`,
          `${(p.franjaDisplay || "").replace(/[–—]/g, "a")}  ${p.zona || ""}\n`,
          "\x1B\x21\x00",
          // Aviso destacado (la térmica no imprime emoji): pedido sin fecha de entrega.
          !p.fechaDisplay ? "\x1B\x21\x30SIN FECHA: cargala\n\x1B\x21\x00" : "",
          "--------------------------------\n",
          "\x1B\x21\x08",
          "CLIENTE\n",
          "\x1B\x21\x00",
          `${p.cliente}\n`,
          `${p.telefono}\n`,
          "\x1B\x21\x08",
          "DIRECCION\n",
          "\x1B\x21\x00",
          `${p.direccion}${p.barrio ? ", " + p.barrio : ""}\n`,
          p.entreCalles ? `${p.entreCalles}\n` : "",
          "--------------------------------\n",
          "\x1B\x21\x08",
          "PRODUCTOS\n",
          "\x1B\x21\x00",
          ...p.productos.split(", ").map(pr => {
            const m = pr.match(/^(.+) x(\d+)$/);
            if (!m) return `- ${pr}\n`;
            // Cantidad DESTACADA (doble alto, mismo mecanismo que las cabeceras) + nombre normal.
            return `\x1B\x21\x10x${Number(m[2])}\x1B\x21\x00 ${m[1].trim()}\n`;
          }),
          p.nota ? "--------------------------------\n" : "",
          p.nota ? (!p.fechaDisplay ? `\x1B\x21\x08NOTA DEL CLIENTE\n\x1B\x21\x18${p.nota}\x1B\x21\x00\n` : `\x1B\x21\x08NOTA\n\x1B\x21\x00${p.nota}\n`) : "",
          "--------------------------------\n",
          `Medio de pago: ${p.medioPago}\n`,
          "\x1B\x21\x10",
          `TOTAL: ${p.total}\n`,
          "\x1B\x21\x00",
          cobrar ? "\x1B\x21\x30** COBRAR EN ENTREGA **\n\x1B\x21\x00" : "",
          "--------------------------------\n",
          `Repartidor: ${repartidorActual}\n`,
          `Estado: ${estadoActual}\n`,
          "--------------------------------\n",
          "\x1B\x61\x01",
          "Piccadely - juntadely\n",
          "\x1B\x61\x00",
          "\n\n\n",
          "\x1D\x56\x00",
        ].filter(Boolean);
    }

    const QZ_CERT = `-----BEGIN CERTIFICATE-----
    MIIDxjCCAq6gAwIBAgIULtqv2WPbBo0q7Q6bEWuASwCee9swDQYJKoZIhvcNAQEL
    BQAwdDELMAkGA1UEBhMCQVIxFTATBgNVBAgMDEJ1ZW5vcyBBaXJlczEVMBMGA1UE
    BwwMQnVlbm9zIEFpcmVzMRIwEAYDVQQKDAlQaWNjYWRlbHkxIzAhBgNVBAMMGnBp
    Y2NhZGVseS1wYW5lbC52ZXJjZWwuYXBwMB4XDTI2MDUyNjEyMzEyNVoXDTM2MDUy
    MzEyMzEyNVowdDELMAkGA1UEBhMCQVIxFTATBgNVBAgMDEJ1ZW5vcyBBaXJlczEV
    MBMGA1UEBwwMQnVlbm9zIEFpcmVzMRIwEAYDVQQKDAlQaWNjYWRlbHkxIzAhBgNV
    BAMMGnBpY2NhZGVseS1wYW5lbC52ZXJjZWwuYXBwMIIBIjANBgkqhkiG9w0BAQEF
    AAOCAQ8AMIIBCgKCAQEAmqmVNJBdUV9Sl2oFON2XsgePgsQtRrinz89gvk2f+BxR
    1Lv0iH1TPbmlpHO90XCzz1Uj1AEup/V2X1oCHZFypvWqnaZv/aCSFCZ4q4ZMvgeZ
    nVcKAdGkSn6QPc9yme1AeB5IgQdd31GYoZrUERZklzsvxZqHTIHZ4t6d8d/G980D
    VHMMUkgE4bC7VIcahdwpzeX9oFjWyM5wSCYiRff1JWAb3LZqK6KnxQEJUJYx75K2
    sauEncJlz9K3VTJA9UH4ORQMbmwg8IfF4U2Dr+yQNXCj925jGEG/iowwO3Ay3sCu
    EdhZ/8+dTg0Zublpuhh/UWLxQ1e9zQ7a/2qL/bSkSQIDAQABo1AwTjAdBgNVHQ4E
    FgQUl59WmV6sRU+YOdD/INdS7fnpfGYwHwYDVR0jBBgwFoAUl59WmV6sRU+YOdD/
    INdS7fnpfGYwDAYDVR0TBAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAESMHJGp9
    ztKSMkTPqLYiBkvR787KIqBCYLmKxFtNK3XVHWb8NXj8miEv6p+Hpa9FbYOw3n2r
    Ck/zs1a9VLHec+5a0h6MK54r7QKahznu/sGD6mqBBhjjXWNMny7Oz9Iqts5wxnRY
    VPFp9eEg/mNHYhUaOWQu5umRBcXeBOE3AMgwwQHYtvmxbDreI1AN/+9d+erY/8hX
    1D3lN91XK4Z/A1aSi4EKPGIzqR9hq3BiVPlBWUGl8SG/qy1jJPFKlOJlff6V+fAN
    YS60+SQ0STaXRIWey1dmndFFpI0ryGRdX+LXhT1YoipwlLFzMCI4WRiz2rIB7nfg
    63hs+bW8Ny9XiA==
    -----END CERTIFICATE-----`;

    const QZ_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
    MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCaqZU0kF1RX1KX
    agU43ZeyB4+CxC1GuKfPz2C+TZ/4HFHUu/SIfVM9uaWkc73RcLPPVSPUAS6n9XZf
    WgIdkXKm9aqdpm/9oJIUJnirhky+B5mdVwoB0aRKfpA9z3KZ7UB4HkiBB13fUZih
    mtQRFmSXOy/FmodMgdni3p3x38b3zQNUcwxSSAThsLtUhxqF3CnN5f2gWNbIznBI
    JiJF9/UlYBvctmoroqfFAQlQljHvkraxq4SdwmXP0rdVMkD1Qfg5FAxubCDwh8Xh
    TYOv7JA1cKP3bmMYQb+KjDA7cDLewK4R2Fn/z51ODRm5uWm6GH9RYvFDV73NDtr/
    aov9tKRJAgMBAAECggEAApZj4bio6Feu/vZTXDTwLivhtayYsaZHtRqRUgW5midG
    eDJlICkb7NGvs31gjNc07uWhVJE+KamvNLUBtDhuzFvE97UP379MClcYGDiGN/yn
    utc4r+NFEMj8Gp30mx4kwLhdpVOio/3juY+991jiTxm6o3SXHwt3bMv6z6Uwg+Ht
    EQa7W3dhDkqwXYX28jOk+liowVAlThaS5xLySNWrKRZAGaYSuzivm4uWbk2i8Ej7
    9P/uaVZ6RVg4NyHK/QgnlR+a+ifdzIpZ5RHc2CY0h/0emOENL+nlETd24dAQhLhf
    OaOo72ilrmeFSPgvup1JBU7O4UfeaeZs2Qx8C9mXbQKBgQDX1JpwvvjKIauLGyyz
    OadLq7Giluqqzt/HYWQcKU3lBAWbifo+DcWzKfUESqsI8RTpV0yOy5j2mnzA18kb
    IO8XY+4+6QCbTYz+TevAAM3xbKfylg6RthZkMmP15LLnakqlDFTyOVONmGUXKZbP
    Y8tSMizr+QzZK82zkSJPdX9KVQKBgQC3cpWauz0082iFLvuxQUoNv3IvzyPRNi5T
    hu1KhEQbluCJuaStKqp2+V6QKx/uJ22dkc+8dM/iyZVXPzQoJZVCZ48fC3WInavv
    JqIXRRrDtTuqZUAgO5D8o5X2reuzcjrH7yUPEqQLarzEApICElpqI0dVLkE8W8pj
    EtU9rgVOJQKBgQCbfqCF+hBkED32ym058p+E9P3VlcUbqk+u5YuqfleQV4VyucWA
    T4vPuLq9jM4McyQNuMd/WU+q20Jl7REGaoPW5jgPOu8k9IpP7POcMPgup4mYTGPS
    ts0LAwLhdRMvhnSg1HGe0Y5QxSqPtXbhk5Q4c83JdHS9QcHBTR7bAFvkwQKBgEOl
    nmNjnmtzQtyx+aBgqhUtvsbAhL22VBj7DW/IHHFsDrra2U3+CMQ8qtFRBcJFidds
    GIWvMaW4njiBFxOi4EqPc6iICjxpoChdP7KDCh6XKzxnf+Ei9hEjpb5EXkFa4zAt
    EKZhQlrvblJ9fCgFao/vGHPhza6bTqOAI2BOVqh9AoGAV8i88hyPMoQw8u66HR7h
    vMkAdO1s9xnxHIEBWZYIOdmdWA5ZU0BnGfkZbkTx2/Y0nF1fvWsGxViXvrZLoh8A
    N9jZK5dYdBuAelL0yCIViH1A8FVTZXAqVMUUJmsS+WKOQKZr07QHM6gaX/cUBj4u
    yNvfREM3VsoSbEMGnHUweT0=
    -----END PRIVATE KEY-----`;

    async function imprimirRawQZ(data, fallbackFn) {
      try {
          if (typeof qz === "undefined") { fallbackFn(); return; }

          qz.security.setCertificatePromise(resolve => resolve(QZ_CERT));
          qz.security.setSignaturePromise(toSign => async (resolve, reject) => {
            try {
              const pemContents = QZ_PRIVATE_KEY
                .replace("-----BEGIN PRIVATE KEY-----", "")
                .replace("-----END PRIVATE KEY-----", "")
                .replace(/\s/g, "");
              const binaryDer = atob(pemContents);
              const binaryArray = new Uint8Array(binaryDer.length);
              for (let i = 0; i < binaryDer.length; i++) binaryArray[i] = binaryDer.charCodeAt(i);
              const key = await window.crypto.subtle.importKey(
                "pkcs8", binaryArray.buffer,
                { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" },
                false, ["sign"]
              );
              const signature = await window.crypto.subtle.sign(
                "RSASSA-PKCS1-v1_5", key,
                new TextEncoder().encode(toSign)
              );
              resolve(btoa(String.fromCharCode(...new Uint8Array(signature))));
            } catch (e) { reject(e); }
          });

          if (!qz.websocket.isActive()) await qz.websocket.connect();
          const printers = await qz.printers.find();
          const nombreImpresora = 
      printers.find(pr => pr.includes("GP-80160")) ||
      printers.find(pr => pr.includes("POS-80") || pr.includes("POS-90") || pr.includes("Thermal") || pr.includes("Receipt")) ||
      printers.find(pr => pr.includes("POS Printer") || pr.includes("203DPI")) ||
      printers[0];
          const config = qz.configs.create(nombreImpresora, { encoding: "IBM858" });
          await qz.print(config, [{ type: "raw", format: "command", data }]);
        } catch (err) {
          console.error("Error QZ Tray:", err);
          fallbackFn();
        }
    }

    function exportarExcel(filename, hojas) {
      const wb = XLSX.utils.book_new();
      hojas.forEach(({ name, data }) => {
        const ws = XLSX.utils.json_to_sheet(data);
        XLSX.utils.book_append_sheet(wb, ws, name.substring(0, 31));
      });
      XLSX.writeFile(wb, filename);
    }

    function exportarPDF(filename, titulo, columnas, filas, totalLinea = null, subtitulo = null) {
      const doc = new jsPDF();
      doc.setFontSize(14);
      doc.setTextColor(42, 122, 75);
      doc.text("Piccadely — " + titulo, 14, 15);
      doc.setFontSize(9);
      doc.setTextColor(120, 120, 120);
      let y = 22;
      if (subtitulo) { doc.text(subtitulo, 14, y); y += 5; }
      doc.text(`Generado: ${new Date().toLocaleString("es-AR")}`, 14, y);
      y += 5;
      autoTable(doc, {
        startY: y + 2,
        head: [columnas],
        body: filas,
        styles: { fontSize: 8, cellPadding: 2 },
        headStyles: { fillColor: [42, 122, 75], textColor: 255, fontStyle: "bold" },
        alternateRowStyles: { fillColor: [249, 249, 247] },
      });
      if (totalLinea) {
        const finalY = doc.lastAutoTable.finalY + 8;
        doc.setFontSize(11);
        doc.setTextColor(42, 122, 75);
        doc.setFont(undefined, "bold");
        doc.text(totalLinea, 14, finalY);
      }
      doc.save(filename);
    }

    const btnExportar = (color) => ({
      fontSize: 12, padding: "6px 12px", borderRadius: 6,
      border: `1px solid ${color}`, background: "#fff", color,
      cursor: "pointer", fontWeight: 500,
    });

    function reproducirBeep() {
      try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        [0, 0.25].forEach(delay => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.type = "sine";
          osc.frequency.value = 880;
          gain.gain.setValueAtTime(0.3, ctx.currentTime + delay);
          gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + delay + 0.2);
          osc.start(ctx.currentTime + delay);
          osc.stop(ctx.currentTime + delay + 0.2);
        });
      } catch (e) { console.warn("No se pudo reproducir el beep:", e); }
    }

    function InputBlur({ initialValue, onCommit, style, placeholder, type = "text", ...rest }) {
      const [value, setValue] = useState(initialValue ?? "");
      const [focused, setFocused] = useState(false);
      useEffect(() => { if (!focused) setValue(initialValue ?? ""); }, [initialValue, focused]);
      return (
        <input
          type={type} style={style} placeholder={placeholder} value={value}
          onFocus={() => setFocused(true)}
          onChange={e => setValue(e.target.value)}
          onBlur={() => { setFocused(false); if (value !== (initialValue ?? "")) onCommit(value); }}
          {...rest}
        />
      );
    }

    // ─── LISTA DE PRODUCTOS CON CHIP DE CANTIDAD ─────────────────────────
    // Muestra cada producto como [chip cantidad] + nombre, para que el "xN" no se
    // confunda con el nombre (el repartidor cargaba mal el auto). Chip fijo a la
    // izquierda, alineado en columna; el nombre puede partirse en varias líneas sin
    // mover el chip. ×1 sutil (gris); ×>1 fuerte (naranja de marca). Si una línea no
    // termina en " xN", se muestra tal cual (sin chip, no se inventa cantidad).
    function ProductosChips({ productos }) {
      const lineas = String(productos || "").split(", ");
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          {lineas.map((item, i) => {
            const m = item.match(/^(.+) x(\d+)$/);
            if (!m) return <div key={i} style={{ fontSize: 13, color: "#333" }}>{item}</div>;
            const cant = Number(m[2]);
            const fuerte = cant > 1;
            return (
              <div key={i} style={{ display: "flex", alignItems: "flex-start", gap: 6 }}>
                <span style={{ flex: "0 0 auto", minWidth: 32, textAlign: "center", fontWeight: 700, fontSize: 14, lineHeight: "18px", padding: "1px 6px", borderRadius: 6, background: fuerte ? "#F68B32" : "#f3f4f6", color: fuerte ? "#fff" : "#374151" }}>×{cant}</span>
                <span style={{ fontSize: 13, color: "#333", lineHeight: "18px" }}>{m[1].trim()}</span>
              </div>
            );
          })}
        </div>
      );
    }

    // ─── TEXTAREA CON COMMIT ON BLUR ─────────────────────────────────────
    function TextareaBlur({ initialValue, onCommit, style, placeholder }) {
      const [value, setValue] = useState(initialValue ?? "");
      const [focused, setFocused] = useState(false);
      useEffect(() => { if (!focused) setValue(initialValue ?? ""); }, [initialValue, focused]);
      return (
        <textarea
          style={style} placeholder={placeholder} value={value}
          onFocus={() => setFocused(true)}
          onChange={e => setValue(e.target.value)}
          onBlur={() => { setFocused(false); if (value !== (initialValue ?? "")) onCommit(value); }}
        />
      );
    }

    // ─── BTN FACTURAR ────────────────────────────────────────────────────
    function BtnFacturar({ p, version, onAbrir }) {
      const [tieneFactura, setTieneFactura] = useState(null);
      const [pdfUrl, setPdfUrl] = useState(null);
const [facturaLabel, setFacturaLabel] = useState(null);
      useEffect(() => {
        axios.get(`${API}/api/facturas/${p.id}`)
          .then(res => {
            const activas = res.data.filter(f => !f.tipo.includes("NOTA DE CREDITO"));
            const ncs = res.data.filter(f => f.tipo.includes("NOTA DE CREDITO"));
            const hayFactura = activas.length > ncs.length;
            setTieneFactura(hayFactura);
            setPdfUrl(hayFactura ? (activas[activas.length - 1]?.pdf_url || null) : null);
            setFacturaLabel(hayFactura ? `${activas[activas.length - 1]?.tipo || ""} Nº ${activas[activas.length - 1]?.numero || ""}` : null);
          })
          .catch(() => setTieneFactura(false));
      }, [p.id, version]);

      if (tieneFactura === null) return null;
      const btnBase = { marginTop: 0, padding: "7px 14px", fontSize: 12, borderRadius: 6, cursor: "pointer" };

      return (
        <div style={{ display: "flex", gap: 6, marginLeft: 8 }}>
          {tieneFactura ? (
            <>
             {facturaLabel && (
                <span style={{ fontSize: 11, color: "#F68B32", fontWeight: 600, padding: "7px 0", whiteSpace: "nowrap" }}>
                  🧾 {facturaLabel}
                </span>
              )}
              <button style={{ ...btnBase, border: "1px solid #c0392b", color: "#c0392b", background: "#fdecea" }}
                onClick={e => { e.stopPropagation(); onAbrir(p); }}>
                🗑 Anular factura
              </button>
            </>
          ) : (
            <button style={{ ...btnBase, border: "1px solid #F68B32", color: "#F68B32", background: "#f0faf4", fontWeight: 600 }}
              onClick={e => { e.stopPropagation(); onAbrir(p); }}>
              🧾 Facturar
            </button>
          )}
        </div>
      );
    }

    // ─── BTN MERCADO PAGO ────────────────────────────────────────────────
    function BtnPagoMP({ p, onEmailRequerido }) {
      const [loading, setLoading] = useState(false);
      const [linkGenerado, setLinkGenerado] = useState(null);
      const [copiado, setCopiado] = useState(false);

      async function generarLink() {
        if (!p.email || !p.email.trim()) {
          onEmailRequerido(p);
          return;
        }
        setLoading(true);
        try {
          const res = await axios.post(`${API}/api/mp/create-preference`, { pedidoId: p.id });
          if (res.data.init_point) {
            setLinkGenerado(res.data.init_point);
          } else {
            alert("Error al generar el link de pago");
          }
        } catch (err) {
          alert("Error al conectar con Mercado Pago");
          console.error(err);
        }
        setLoading(false);
      }

      async function copiarLink() {
        if (!linkGenerado) return;
        await navigator.clipboard.writeText(linkGenerado);
        setCopiado(true);
        setTimeout(() => setCopiado(false), 2000);
      }

      if (linkGenerado) {
        return (
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <a
              href={linkGenerado}
              target="_blank"
              rel="noreferrer"
              style={{ fontSize: 12, padding: "7px 12px", borderRadius: 6, border: "1px solid #009ee3", background: "#e8f7fc", color: "#009ee3", textDecoration: "none", fontWeight: 600 }}
              onClick={e => e.stopPropagation()}
            >
              🔗 Abrir link MP
            </a>
            <button
              style={{ fontSize: 12, padding: "7px 12px", borderRadius: 6, border: "1px solid #009ee3", background: copiado ? "#009ee3" : "#fff", color: copiado ? "#fff" : "#009ee3", cursor: "pointer", fontWeight: 600 }}
              onClick={e => { e.stopPropagation(); copiarLink(); }}
            >
              {copiado ? "✅ Copiado" : "📋 Copiar link"}
            </button>
          </div>
        );
      }

      return (
        <button
          style={{ fontSize: 12, padding: "7px 14px", borderRadius: 6, border: "1px solid #009ee3", background: "#fff", color: "#009ee3", cursor: loading ? "default" : "pointer", fontWeight: 600, opacity: loading ? 0.6 : 1 }}
          onClick={e => { e.stopPropagation(); generarLink(); }}
          disabled={loading}
        >
          {loading ? "Generando..." : "💳 Enviar link de pago"}
        </button>
      );
    }

    // ─── AGENTE IA FLOTANTE ──────────────────────────────────────────────
    function AgenteIA() {
      const [abierto, setAbierto] = useState(false);
      const [messages, setMessages] = useState([
        { role: "assistant", content: "¡Hola! Soy el asistente de Piccadely 🧀 ¿En qué te puedo ayudar?" }
      ]);
      const [input, setInput] = useState("");
      const [cargando, setCargando] = useState(false);
      const bottomRef = useRef(null);

      useEffect(() => {
        bottomRef.current?.scrollIntoView({ behavior: "smooth" });
      }, [messages, abierto]);

      async function enviar() {
        const texto = input.trim();
        if (!texto || cargando) return;
        const nuevos = [...messages, { role: "user", content: texto }];
        setMessages(nuevos);
        setInput("");
        setCargando(true);
        try {
          const res = await axios.post(`${API}/api/agente`, {
            messages: nuevos.filter(m => m.role !== "assistant" || nuevos.indexOf(m) > 0)
              .map(m => ({ role: m.role, content: m.content }))
          });
          setMessages([...nuevos, { role: "assistant", content: res.data.reply }]);
        } catch {
          setMessages([...nuevos, { role: "assistant", content: "Tuve un problema para responder. Intentá de nuevo." }]);
        }
        setCargando(false);
      }

      return (
        <>
          {/* Botón flotante */}
          <button
            onClick={() => setAbierto(a => !a)}
            style={{
              position: "fixed", bottom: 24, right: 24, zIndex: 2000,
              width: 52, height: 52, borderRadius: "50%",
              background: NARANJA_AGENT, border: "none", cursor: "pointer",
              boxShadow: "0 4px 16px rgba(246,139,50,0.4)",
              fontSize: 22, display: "flex", alignItems: "center", justifyContent: "center",
              transition: "transform 0.2s",
            }}
            title="Asistente Piccadely"
          >
            {abierto ? "✕" : "💬"}
          </button>

          {/* Ventana de chat */}
          {abierto && (
            <div style={{
              position: "fixed", bottom: 88, right: 24, zIndex: 2000,
              width: 340, height: 480, background: "#fff",
              borderRadius: 14, boxShadow: "0 8px 40px rgba(0,0,0,0.18)",
              display: "flex", flexDirection: "column", overflow: "hidden",
              border: "1px solid #eee",
            }}>
              {/* Header */}
              <div style={{ background: NARANJA_AGENT, padding: "12px 16px", display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 20 }}>🧀</span>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 700, color: "#fff" }}>Asistente Piccadely</div>
                  <div style={{ fontSize: 10, color: "rgba(255,255,255,0.8)" }}>Preguntame lo que quieras sobre el panel</div>
                </div>
              </div>

              {/* Mensajes */}
              <div style={{ flex: 1, overflowY: "auto", padding: "12px 14px", display: "flex", flexDirection: "column", gap: 8 }}>
                {messages.map((m, i) => (
                  <div key={i} style={{
                    display: "flex", justifyContent: m.role === "user" ? "flex-end" : "flex-start",
                  }}>
                    <div style={{
                      maxWidth: "82%", padding: "8px 12px", borderRadius: m.role === "user" ? "12px 12px 2px 12px" : "12px 12px 12px 2px",
                      background: m.role === "user" ? NARANJA_AGENT : "#f0f0ee",
                      color: m.role === "user" ? "#fff" : "#333",
                      fontSize: 12, lineHeight: 1.5,
                    }}>
                      {m.content}
                    </div>
                  </div>
                ))}
                {cargando && (
                  <div style={{ display: "flex", justifyContent: "flex-start" }}>
                    <div style={{ background: "#f0f0ee", borderRadius: "12px 12px 12px 2px", padding: "8px 14px", fontSize: 18, color: "#aaa" }}>
                      ···
                    </div>
                  </div>
                )}
                <div ref={bottomRef} />
              </div>

              {/* Input */}
              <div style={{ padding: "10px 12px", borderTop: "1px solid #eee", display: "flex", gap: 8 }}>
                <input
                  style={{ flex: 1, fontSize: 12, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", outline: "none" }}
                  placeholder="Escribí tu pregunta..."
                  value={input}
                  onChange={e => setInput(e.target.value)}
                  onKeyDown={e => e.key === "Enter" && enviar()}
                  disabled={cargando}
                />
                <button
                  style={{ padding: "8px 12px", borderRadius: 8, border: "none", background: cargando ? "#ddd" : NARANJA_AGENT, color: "#fff", cursor: cargando ? "default" : "pointer", fontSize: 14 }}
                  onClick={enviar}
                  disabled={cargando}
                >
                  ➤
                </button>
              </div>
            </div>
          )}
        </>
      );
    }
    const NARANJA_AGENT = "#F68B32";

    // ─── MODAL PEDIR EMAIL PARA MP ───────────────────────────────────────
    function ModalEmailMP({ pedido, onConfirmar, onCerrar }) {
      const [email, setEmail] = useState("");
      const [guardando, setGuardando] = useState(false);

      async function confirmar() {
        if (!email.trim()) return;
        setGuardando(true);
        try {
          await axios.patch(`${API}/api/pedidos-manuales/${pedido.id}/email`, { email });
        } catch (e) {
          console.error(e);
        }
        setGuardando(false);
        onConfirmar(email);
      }

      return (
        <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.5)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div style={{ background: "#fff", borderRadius: 12, padding: 28, width: 400, boxShadow: "0 8px 40px rgba(0,0,0,0.2)" }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: "#333", marginBottom: 8 }}>💳 Link de pago MP</div>
            <div style={{ fontSize: 13, color: "#666", marginBottom: 20 }}>
              El pedido <strong>{pedido.numero}</strong> no tiene email cargado.<br />
              Ingresalo para generar el link de pago.
            </div>
            <input
              type="email"
              autoFocus
              style={{ fontSize: 13, padding: "8px 12px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 16 }}
              placeholder="cliente@ejemplo.com"
              value={email}
              onChange={e => setEmail(e.target.value)}
              onKeyDown={e => e.key === "Enter" && confirmar()}
            />
            <div style={{ display: "flex", gap: 10 }}>
              <button
                style={{ flex: 1, padding: 10, borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#009ee3", color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer" }}
                onClick={confirmar}
                disabled={guardando || !email.trim()}
              >
                {guardando ? "Guardando..." : "Guardar y generar link"}
              </button>
              <button
                style={{ padding: "10px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", fontSize: 13, cursor: "pointer", color: "#555" }}
                onClick={onCerrar}
              >
                Cancelar
              </button>
            </div>
          </div>
        </div>
      );
    }

    // ─── COTIZACIÓN (PDF desde Nuevo pedido) ─────────────────────────────
    // Diseño del PDF de propuestas (public/pdf-propuesta.js, el MISMO que la propuesta de regalos que va por mail):
    // se carga la primera vez que se usa. No hay ruta en el servidor: la cotización no guarda nada.
    let cargaPDFPropuesta = null;
    function cargarPDFPropuesta() {
      if (window.PDFPropuesta) return Promise.resolve(window.PDFPropuesta);
      if (!cargaPDFPropuesta) cargaPDFPropuesta = new Promise((ok, mal) => {
        const s = document.createElement("script");
        s.src = "/pdf-propuesta.js";
        s.onload = () => (window.PDFPropuesta ? ok(window.PDFPropuesta) : mal(new Error("no cargó el diseño del PDF")));
        s.onerror = () => { cargaPDFPropuesta = null; mal(new Error("no se pudo cargar el diseño del PDF")); };
        document.head.appendChild(s);
      });
      return cargaPDFPropuesta;
    }
    // Logo de los cotizadores (PNG, fondo transparente) → { dataUrl, ancho, alto } para el encabezado del PDF.
    // Si no carga, el PDF sale con "Piccadely" escrito (como la propuesta de regalos).
    let cargaLogoPDF = null;
    function cargarLogoPDF() {
      if (!cargaLogoPDF) cargaLogoPDF = new Promise((ok) => {
        const img = new Image();
        img.onload = () => {
          try {
            const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
            c.getContext("2d").drawImage(img, 0, 0);
            ok({ dataUrl: c.toDataURL("image/png"), ancho: img.naturalWidth, alto: img.naturalHeight });
          } catch (_) { ok(null); }
        };
        img.onerror = () => { cargaLogoPDF = null; ok(null); };
        img.src = "/Piccadely_Logotipo_Izquierda_Negro.png";
      });
      return cargaLogoPDF;
    }
    const ddmmaaaa = (f) => { const [y, m, d] = String(f || "").split("-"); return d ? `${d}/${m}/${y}` : ""; };
    const fechaLarga = (f) => new Date(f + "T12:00:00").toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" });
    const archivoCotizacion = (cliente, fecha) => `Cotizacion-Piccadely-${String(cliente).normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "cliente"}-${fecha}.pdf`;
    const LOCALES_RETIRO = { "retiro-at": "Alvarez Thomas 1558, Villa Ortúzar", "retiro-fr": "French 2615, Recoleta" };

    // renglones = los mismos renglones con precio que se guardan para facturar (renglonesDeCarrito): productos en el
    // detalle; envío y descuentos (10% retiro, producto variable negativo) como filas propias antes del total.
    function armarPDFCotizacion(P, { form, empresa, renglones, total, emitida, validaHasta, logo }) {
      const { doc, W, header } = P.nuevo(jsPDF, "Cotización", [`Emitida el ${ddmmaaaa(emitida)}`, `Válida hasta el ${ddmmaaaa(validaHasta)}`], logo ? { logo } : {});
      let y = 44;
      const espacio = (h) => { if (y + h > 270) { doc.addPage(); header(); y = 44; } };
      const titulo = (t) => { espacio(14); doc.setTextColor(...P.TEXTO); doc.setFont("helvetica", "bold"); doc.setFontSize(13); doc.text(t, 15, y); y += 7; };
      const linea = (t) => { doc.setFont("helvetica", "normal"); doc.setFontSize(10); const l = doc.splitTextToSize(t, W - 30); espacio(l.length * 5); doc.text(l, 15, y); y += l.length * 5; };

      // Cliente y entrega
      titulo("Cliente");
      doc.setFont("helvetica", "bold"); doc.setFontSize(11); doc.text(form.cliente.trim(), 15, y); y += 6;
      const retiro = LOCALES_RETIRO[form.seccion];
      const calle = [form.direccion, form.entreCalles && `(${form.entreCalles})`].filter(x => String(x || "").trim()).join(" ").trim();
      const direccion = [calle, String(form.barrio || "").trim()].filter(Boolean).join(", ");
      [String(empresa || "").trim() && `Empresa: ${String(empresa).trim()}`, form.telefono && `Teléfono: ${form.telefono}`, form.email && `Email: ${form.email}`, !retiro && direccion && `Dirección: ${direccion}`].filter(Boolean).forEach(linea);
      const franja = form.franjaInicio && form.franjaFin ? `${form.franjaInicio} – ${form.franjaFin}` : "";
      if (form.fecha || franja) linea(`${retiro ? "Retiro" : "Entrega"}: ${[form.fecha && fechaLarga(form.fecha), franja && `de ${franja}`].filter(Boolean).join(", ")}${retiro ? ` en ${retiro}` : ""}`);
      y += 6;

      // Detalle: producto, cantidad, precio unitario y subtotal
      titulo("Detalle");
      doc.setFont("helvetica", "normal"); doc.setFontSize(9); doc.setTextColor(...P.GRIS);
      doc.text("Cantidad y producto", 15, y); doc.text("Precio unitario", 160, y, { align: "right" }); doc.text("Subtotal", W - 15, y, { align: "right" }); y += 7;
      doc.setFontSize(10); doc.setTextColor(...P.TEXTO);
      for (const r of renglones.filter(r => r.tipo === "producto")) {
        const texto = `${r.cantidad} x ${r.nombre}`;
        const alto = Math.max(9, doc.splitTextToSize(texto, 125).length * 5 + 4);
        espacio(alto);
        P.renglon(doc, y, { texto, unitario: `${fmt(r.precio)} c/u`, subtotal: fmt(r.precio * r.cantidad) });
        y += alto;
      }
      P.separador(doc, y - 3); y += 4;
      const fila = (txt, monto, negrita) => { espacio(9); y = P.filaTotal(doc, y, txt, monto, negrita); };
      const subtotalProductos = renglones.filter(r => r.tipo === "producto").reduce((a, r) => a + r.precio * r.cantidad, 0);
      fila("Productos", fmt(subtotalProductos));
      for (const r of renglones.filter(r => r.tipo === "envio")) fila(r.cantidad > 1 ? `${r.cantidad} x ${r.nombre}` : r.nombre, fmt(r.precio * r.cantidad));
      for (const r of renglones.filter(r => r.tipo === "descuento")) fila(r.nombre, `-${fmt(-r.precio * r.cantidad)}`);
      fila("Total", fmt(total), true);
      y += 4;
      doc.setFont("helvetica", "bold"); doc.setFontSize(11); doc.setTextColor(217, 112, 28);
      espacio(8); doc.text("Si hay piccada, que sea Piccadely.", 15, y);

      doc.setFont("helvetica", "normal");
      P.pie(doc, [
        `Precios válidos hasta el ${ddmmaaaa(validaHasta)}. Te confirmamos disponibilidad, fecha y horario antes de cobrar.`,
        "Piccadely · WhatsApp 11 6239-3600 · info@piccadely.com · Alvarez Thomas 1558 · French 2615",
      ]);
      return { doc, archivo: archivoCotizacion(form.cliente.trim(), emitida) };
    }

    // ─── MODAL FACTURACIÓN ───────────────────────────────────────────────
    function ModalFacturacion({ p, onCerrar }) {
      const docRaw = p.identificacion || "";
      const docSinFormato = docRaw.replace(/[-\s]/g, "");
    const esCuit = p.esFacturaA || docSinFormato.length > 8;
      const [tipo, setTipo] = useState(esCuit ? "FACTURA A" : "FACTURA B");
      const [docTipo, setDocTipo] = useState(esCuit ? "CUIT" : "DNI");
      const [docNro, setDocNro] = useState(docSinFormato);
      const [razonSocial, setRazonSocial] = useState(p.razonSocialFactura || p.cliente || "");
      const [email, setEmail] = useState(p.email || "");
      const [domicilio, setDomicilio] = useState(p.direccion || "");
      const [emitiendo, setEmitiendo] = useState(false);
      const [resultado, setResultado] = useState(null);
      const [facturas, setFacturas] = useState([]);
      const [loadingFacturas, setLoadingFacturas] = useState(true);
      const requiereDoc = tipo === "FACTURA A" || tipo === "FACTURA B EXENTO";

      // Vista previa del servidor: un renglón por producto y por el envío (unitario CON IVA), los descuentos
      // aparte, contra el total del pedido. Si no cierra (pedido viejo sin precios), se editan los unitarios acá.
      const [preview, setPreview] = useState(null);      // respuesta de /api/facturar/:id/preview, o { ok: false, error }
      const [renglones, setRenglones] = useState([]);    // copia editable de preview.renglones
      const [editandoPrecios, setEditandoPrecios] = useState(false);
      const [preciosEditados, setPreciosEditados] = useState(false);

      useEffect(() => { cargarFacturas(); cargarPreview(); }, []);

      async function cargarFacturas() {
        setLoadingFacturas(true);
        try {
          const res = await axios.get(`${API}/api/facturas/${p.id}`);
          setFacturas(res.data);
        } catch(e) {}
        setLoadingFacturas(false);
      }

      async function cargarPreview() {
        try {
          const res = await axios.get(`${API}/api/facturar/${encodeURIComponent(p.id)}/preview`);
          setPreview(res.data); setRenglones(res.data.renglones || []);
          setEditandoPrecios(!res.data.cierra); setPreciosEditados(false);
        } catch (e) { setPreview({ ok: false, error: e.response?.data?.error || e.message }); }
      }

      const resumen = preview?.ok ? resumenRenglones(renglones, preview.total) : null;
      const AVISO_ORIGEN = { catalogo: "precio de hoy del catálogo", zona: "precio de hoy de la zona de envío", calculado: "10% de los productos", diferencia: "sale de la diferencia con el total", editado: "editado a mano", falta: "sin precio: cargalo" };

      function cambiarPrecio(i, valor) {
        const n = valor === "" ? null : Number(valor);
        setRenglones(prev => prev.map((r, j) => j !== i ? r : { ...r, precio: n, origen: "editado", tipo: n !== null && n < 0 ? "descuento" : (r.tipo === "descuento" ? "producto" : r.tipo) }));
        setPreciosEditados(true);
      }

      // modo "unico" = último recurso: un solo renglón por el total (con las cantidades en la descripción).
      async function emitir(modo) {
        if (requiereDoc && !docNro.trim()) { alert("Para Factura A es obligatorio el CUIT"); return; }
        if (modo !== "unico" && !resumen?.cierra) { alert("Los renglones no suman el total del pedido: revisá los precios"); return; }
        if (modo === "unico" && !window.confirm("Se va a facturar en UN solo renglón por el total, con las cantidades en la descripción. ¿Seguís?")) return;
        setEmitiendo(true); setResultado(null);
        try {
          const res = await axios.post(`${API}/api/facturar`, {
            pedidoId: p.id, tipo, cliente: p.cliente, documentoTipo: docTipo,
            documentoNro: docNro.trim(), razonSocial, domicilio, email, local: p.local,
            ...(modo === "unico" ? { modo: "unico" } : preciosEditados ? { renglones: renglones.map(({ nombre, cantidad, precio, tipo, codigo }) => ({ nombre, cantidad, precio, tipo, codigo })) } : {}),
          });
          setResultado(res.data);
          if (res.data.ok) await cargarFacturas();
        } catch (e) { setResultado({ ok: false, error: e.message }); }
        setEmitiendo(false);
      }

      async function emitirNC(facturaId) {
        if (!window.confirm("¿Anular este comprobante con nota de crédito?")) return;
        setEmitiendo(true);
        try {
          const res = await axios.post(`${API}/api/nota-credito`, { facturaId, pedidoId: p.id });
          if (res.data.ok) { await cargarFacturas(); setResultado({ ok: true, data: res.data.data, esNC: true }); }
          else setResultado({ ok: false, error: res.data.error });
        } catch (e) { setResultado({ ok: false, error: e.message }); }
        setEmitiendo(false);
      }

      const facturasActivas = facturas.filter(f => !f.tipo.includes("NOTA DE CREDITO"));
      const notasCredito = facturas.filter(f => f.tipo.includes("NOTA DE CREDITO"));
      const tieneFacturaActiva = facturasActivas.length > notasCredito.length;
      const facturaActiva = facturasActivas[facturasActivas.length - 1];

      return (
        <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.5)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: 540, maxWidth: "100%", boxSizing: "border-box", maxHeight: "92vh", overflowY: "auto", boxShadow: "0 8px 40px rgba(0,0,0,0.25)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
              <div>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#333" }}>🧾 Facturación</div>
                <div style={{ fontSize: 12, color: "#888" }}>{p.numero} — {p.cliente} — {p.total}</div>
              </div>
              <button style={{ border: "none", background: "none", fontSize: 20, cursor: "pointer", color: "#aaa" }} onClick={onCerrar}>✕</button>
            </div>
            {esCuit && !tieneFacturaActiva && (
              <div style={{ background: "#fef9e7", border: "1px solid #f39c12", borderRadius: 8, padding: "10px 14px", marginBottom: 14, fontSize: 12, color: "#856404" }}>
                ⚠️ Este cliente tiene <strong>CUIT</strong> — se sugiere <strong>Factura A</strong>
              </div>
            )}
            {!loadingFacturas && tieneFacturaActiva && facturaActiva && (
              <div style={{ background: "#eaf3de", border: "2px solid #F68B32", borderRadius: 10, padding: 16, marginBottom: 16 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: "#F68B32", marginBottom: 8 }}>✅ Pedido facturado</div>
                <div style={{ fontSize: 13, color: "#333", marginBottom: 4 }}>{facturaActiva.tipo} Nº {facturaActiva.numero}</div>
                <div style={{ fontSize: 11, color: "#888", marginBottom: 12 }}>{facturaActiva.fecha} · CAE: {facturaActiva.cae} · {fmt(facturaActiva.total)}</div>
                <div style={{ display: "flex", gap: 10 }}>
                  {facturaActiva.pdf_url && (
                    <a href={facturaActiva.pdf_url} target="_blank" rel="noreferrer"
                      style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: "1px solid #F68B32", color: "#F68B32", textDecoration: "none", background: "#fff", fontWeight: 600, fontSize: 13, textAlign: "center" }}>
                      📄 Descargar PDF
                    </a>
                  )}
                  <button onClick={() => emitirNC(facturaActiva.id)} disabled={emitiendo}
                    style={{ flex: 1, padding: "9px 0", borderRadius: 8, border: "none", background: "#c0392b", color: "#fff", cursor: "pointer", fontWeight: 600, fontSize: 13 }}>
                    {emitiendo ? "Anulando..." : "🗑 Anular factura"}
                  </button>
                </div>
              </div>
            )}
            {!loadingFacturas && facturas.some(f => f.tipo.includes("NOTA DE CREDITO")) && (
              <div style={{ background: "#f9f9f7", borderRadius: 8, padding: 14, marginBottom: 16 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 8 }}>Historial</div>
                {facturas.map(f => {
                  const esNC = f.tipo.includes("NOTA DE CREDITO");
                  return (
                    <div key={f.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 0", borderBottom: "1px solid #eee" }}>
                      <div>
                        <div style={{ fontSize: 12, fontWeight: 600, color: esNC ? "#c0392b" : "#F68B32" }}>{esNC ? "✖ " : "✔ "}{f.tipo} Nº {f.numero}</div>
                        <div style={{ fontSize: 11, color: "#aaa" }}>{f.fecha} · CAE: {f.cae}</div>
                      </div>
                      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <span style={{ fontSize: 12, fontWeight: 600, color: esNC ? "#c0392b" : "#F68B32" }}>{esNC ? "-" : ""}{fmt(Math.abs(f.total))}</span>
                        {f.pdf_url && <a href={f.pdf_url} target="_blank" rel="noreferrer" style={{ fontSize: 11, padding: "3px 8px", borderRadius: 4, border: "1px solid #F68B32", color: "#F68B32", textDecoration: "none", background: "#eaf3de" }}>PDF</a>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {resultado && (
              <div style={{ borderRadius: 8, padding: "10px 14px", marginBottom: 14, background: resultado.ok ? "#eaf3de" : "#fdecea", border: `1px solid ${resultado.ok ? "#F68B32" : "#c0392b"}` }}>
                {resultado.ok ? (
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600, color: "#F68B32" }}>✅ {resultado.esNC ? "Comprobante anulado — ya podés volver a facturar" : "Comprobante emitido"}</div>
                    <div style={{ fontSize: 12, color: "#555", marginTop: 2 }}>Nº {resultado.data?.comprobante_nro} — CAE: {resultado.data?.cae}</div>
                    {resultado.data?.comprobante_pdf_url && <a href={resultado.data.comprobante_pdf_url} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: "#F68B32", textDecoration: "underline", display: "block", marginTop: 4 }}>📄 Descargar PDF</a>}
                  </div>
                ) : (
                  <div style={{ fontSize: 12, color: "#c0392b" }}>❌ Error: {typeof resultado.error === "string" ? resultado.error : JSON.stringify(resultado.error)}</div>
                )}
              </div>
            )}
            {!loadingFacturas && !tieneFacturaActiva && (
              <div>
                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>Tipo de comprobante</div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {["FACTURA B", "FACTURA A", "FACTURA B EXENTO", "TICKET X"].map(t => (
                      <button key={t} onClick={() => { setTipo(t); if (t === "FACTURA A") setDocTipo("CUIT"); else { setDocTipo("DNI"); setDocNro(""); } }}
                        style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid", cursor: "pointer",
                          borderColor: tipo === t ? "#F68B32" : "#ddd", background: tipo === t ? "#eaf3de" : "#fff",
                          color: tipo === t ? "#F68B32" : "#555", fontWeight: tipo === t ? 600 : 400 }}>{t}</button>
                    ))}
                  </div>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 12 }}>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>
                      Documento {!requiereDoc && <span style={{ fontWeight: 400, color: "#aaa" }}>(opcional)</span>}
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <select style={{ fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", width: 72 }} value={docTipo} onChange={e => setDocTipo(e.target.value)}>
                        <option value="DNI">DNI</option><option value="CUIT">CUIT</option>
                      </select>
                      <input style={{ fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", flex: 1 }} value={docNro} onChange={e => setDocNro(e.target.value)} placeholder={requiereDoc ? "Obligatorio" : "Opcional"} />
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>Nombre / Razón social</div>
                    <input style={{ fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box" }} value={razonSocial} onChange={e => setRazonSocial(e.target.value)} />
                  </div>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>Email (opcional)</div>
                    <input style={{ fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box" }} value={email} onChange={e => setEmail(e.target.value)} placeholder="cliente@email.com" />
                  </div>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>Domicilio</div>
                    <input style={{ fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box" }} value={domicilio} onChange={e => setDomicilio(e.target.value)} />
                  </div>
                </div>
                <div style={{ background: "#f9f9f7", borderRadius: 8, padding: "10px 14px", marginBottom: 14 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                    <span style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase" }}>Detalle de la factura</span>
                    {preview?.ok && !editandoPrecios && <button onClick={() => setEditandoPrecios(true)} style={{ fontSize: 11, border: "none", background: "none", color: "#F68B32", cursor: "pointer", textDecoration: "underline" }}>Editar precios</button>}
                    {preciosEditados && <button onClick={cargarPreview} style={{ fontSize: 11, border: "none", background: "none", color: "#888", cursor: "pointer", textDecoration: "underline" }}>Volver a los precios del pedido</button>}
                  </div>
                  {!preview && <div style={{ fontSize: 12, color: "#aaa" }}>Armando el detalle…</div>}
                  {preview && !preview.ok && <div style={{ fontSize: 12, color: "#c0392b" }}>❌ {preview.error || "No se pudo armar el detalle"}</div>}
                  {preview?.ok && resumen && (
                    <>
                      <table style={{ width: "100%", fontSize: 12, borderCollapse: "collapse" }}>
                        <thead>
                          <tr style={{ color: "#888", fontSize: 11 }}>
                            <th style={{ textAlign: "left", fontWeight: 600, padding: "2px 4px" }}>Producto</th>
                            <th style={{ textAlign: "right", fontWeight: 600, padding: "2px 4px" }}>Cant.</th>
                            <th style={{ textAlign: "right", fontWeight: 600, padding: "2px 4px" }}>Unitario</th>
                            <th style={{ textAlign: "right", fontWeight: 600, padding: "2px 4px" }}>Subtotal</th>
                          </tr>
                        </thead>
                        <tbody>
                          {renglones.map((r, i) => (
                            <tr key={i} style={{ borderTop: "1px solid #eee", color: r.tipo === "descuento" ? "#c0392b" : "#333" }}>
                              <td style={{ padding: "5px 4px" }}>
                                {r.nombre}
                                {AVISO_ORIGEN[r.origen] && <div style={{ fontSize: 10, color: r.origen === "falta" ? "#c0392b" : "#b45309" }}>{AVISO_ORIGEN[r.origen]}</div>}
                              </td>
                              <td style={{ padding: "5px 4px", textAlign: "right" }}>{r.cantidad}</td>
                              <td style={{ padding: "5px 4px", textAlign: "right" }}>
                                {editandoPrecios
                                  ? <input type="number" value={r.precio ?? ""} onChange={e => cambiarPrecio(i, e.target.value)} placeholder="Precio" style={{ width: 90, fontSize: 12, padding: "3px 6px", borderRadius: 4, border: `1px solid ${r.precio === null ? "#c0392b" : "#ddd"}`, textAlign: "right" }} />
                                  : (r.precio === null ? "—" : r.precio < 0 ? `−${fmt(-r.precio)}` : fmt(r.precio))}
                              </td>
                              <td style={{ padding: "5px 4px", textAlign: "right" }}>{r.precio === null ? "—" : r.precio < 0 ? `−${fmt(-r.precio * r.cantidad)}` : fmt(r.precio * r.cantidad)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <div style={{ borderTop: "1px solid #ddd", marginTop: 6, paddingTop: 6, fontSize: 12, color: "#555" }}>
                        <div style={{ display: "flex", justifyContent: "space-between" }}><span>Subtotal</span><span>{fmt(resumen.subtotal)}</span></div>
                        {resumen.descuento > 0 && <div style={{ display: "flex", justifyContent: "space-between", color: "#c0392b" }}><span>Descuentos (van como bonificación)</span><span>−{fmt(resumen.descuento)}</span></div>}
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 4 }}>
                          <span style={{ fontSize: 13, color: "#666" }}>Total a facturar</span>
                          <span style={{ fontSize: 16, fontWeight: 700, color: "#F68B32" }}>{fmt(resumen.total)}</span>
                        </div>
                        {resumen.cierra
                          ? <div style={{ fontSize: 11, color: "#2e7d32", marginTop: 4 }}>✓ Coincide con el total del pedido ({fmt(preview.total)})</div>
                          : <div style={{ fontSize: 11, color: "#c0392b", marginTop: 4 }}>⚠️ {resumen.faltan ? `Faltan ${resumen.faltan} precio(s). ` : ""}El pedido suma {fmt(preview.total)}: {resumen.diferencia > 0 ? `faltan ${fmt(resumen.diferencia)}` : resumen.diferencia < 0 ? `sobran ${fmt(-resumen.diferencia)}` : "completá los precios"}. Ajustá los unitarios para poder emitir.</div>}
                      </div>
                    </>
                  )}
                </div>
                <button style={{ width: "100%", padding: 11, borderRadius: 8, border: "none", background: (emitiendo || !resumen?.cierra) ? "#ccc" : "#F68B32", color: "#fff", fontSize: 13, fontWeight: 600, cursor: (emitiendo || !resumen?.cierra) ? "default" : "pointer" }}
                  onClick={() => emitir()} disabled={emitiendo || !resumen?.cierra}>{emitiendo ? "Emitiendo..." : `Emitir ${tipo}`}</button>
                {preview?.ok && !resumen?.cierra && (
                  <button onClick={() => emitir("unico")} disabled={emitiendo}
                    style={{ width: "100%", marginTop: 8, padding: 8, borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: "#888", fontSize: 12, cursor: "pointer" }}>
                    Facturar en un renglón (sin detalle, por {fmt(preview.total)})
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      );
    }

    // ─── MODAL EDITAR PRODUCTOS ──────────────────────────────────────────
    function ModalEditarProductos({ p, productos, categorias, onGuardar, onCerrar }) {
      const [carrito, setCarrito] = useState(() => {
        // Líneas crudas de TN (precio real por ítem). Manuales/TN sin campo -> []. Todo defensivo.
        const rawTN = Array.isArray(p?.productosRaw) ? p.productosRaw : [];
        const catalogo = Array.isArray(productos) ? productos : [];
        // 1) Renglones con precio guardados (alta o edición anterior): precios exactos, con descuentos y envío.
        const guardadas = sanitizarRenglones(p?.lineas);
        if (guardadas) return guardadas.map(r => ({ id: r.nombre, variantId: r.nombre, nombre: r.nombre, precio: r.precio, cantidad: r.cantidad, tipo: r.tipo, codigo: r.codigo, esEnvio: r.tipo === "envio" }));
        // 2) Pedido viejo: la misma reconstrucción que la factura. Precio en ORDEN: a) línea real de TN por
        // nombre; b) zona de envío; c) catálogo por nombre; d) si falta UNO solo, sale de la diferencia con el
        // total; si no, $0 (editable a mano en el input). No se inventa; el usuario puede ajustarlo y guardar igual.
        // Solo los ítems "nombre xN", como antes: el texto que se guarda al editar tiene que salir igual que siempre.
        const items = String(p?.productos || "").split(", ").filter(item => /^(.+) x(\d+)$/.test(item)).join(", ");
        const { renglones } = reconstruirRenglones({ productos: items, total: p?.totalNum, lineasTN: rawTN, catalogo });
        return renglones.map(r => ({ id: r.nombre, variantId: r.nombre, nombre: r.nombre, precio: r.precio ?? 0, cantidad: r.cantidad, tipo: r.precio === null ? undefined : r.tipo, codigo: r.codigo, esEnvio: r.tipo === "envio", esVariable: r.precio === null }));
      });
      const [busqueda, setBusqueda] = useState("");
      const [categoriaFiltro, setCategoriaFiltro] = useState("");
      const [varNombre, setVarNombre] = useState("");
      const [varPrecio, setVarPrecio] = useState("");
      const [varCantidad, setVarCantidad] = useState("1");
      const [guardando, setGuardando] = useState(false);

      const total = carrito.reduce((a, i) => a + i.precio * i.cantidad, 0);

      const productosFiltrados = productos.filter(pr => {
        const nombre = pr.name?.es?.toLowerCase() || "";
        return (!busqueda || nombre.includes(busqueda.toLowerCase())) &&
          (!categoriaFiltro || pr.categories?.some(c => c.id === Number(categoriaFiltro) || c.parent === Number(categoriaFiltro)));
      });

      function agregar(prod) {
        const precio = Number(prod.variants[0].price);
        const variantId = String(prod.variants[0].id);
        const nombre = prod.name?.es;
        setCarrito(prev => {
          const existe = prev.find(i => i.variantId === variantId);
          if (existe) return prev.map(i => i.variantId === variantId ? { ...i, cantidad: i.cantidad + 1 } : i);
          return [...prev, { id: variantId, variantId, nombre, precio, cantidad: 1 }];
        });
      }

      async function guardar() {
        setGuardando(true);
        const productosStr = carrito.map(i => `${i.nombre} x${i.cantidad}`).join(", ");
        const lineas = renglonesDeCarrito(carrito);   // renglones con precio para la factura
        await axios.post(`${API}/api/pedidos/productos/${p.id}`, { productos: productosStr, totalNum: total, lineas });
        onGuardar(p.id, productosStr, total, lineas);
        setGuardando(false);
        onCerrar();
      }

      return (
        <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.5)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: 720, maxHeight: "92vh", overflowY: "auto", boxShadow: "0 8px 40px rgba(0,0,0,0.25)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
              <div>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#333" }}>✏️ Editar productos</div>
                <div style={{ fontSize: 12, color: "#888" }}>{p.numero} — {p.cliente}</div>
              </div>
              <button style={{ border: "none", background: "none", fontSize: 20, cursor: "pointer", color: "#aaa" }} onClick={onCerrar}>✕</button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, color: "#555", marginBottom: 8 }}>Catálogo</div>
                <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                  <input style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", flex: 1 }} placeholder="Buscar..." value={busqueda} onChange={e => setBusqueda(e.target.value)} />
                  <select style={{ fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd" }} value={categoriaFiltro} onChange={e => setCategoriaFiltro(e.target.value)}>
                    <option value="">Todas</option>
                    {categorias.map(c => <option key={c.id} value={c.id}>{c.name?.es}</option>)}
                  </select>
                </div>
                <div style={{ maxHeight: 280, overflowY: "auto", border: "1px solid #eee", borderRadius: 8, marginBottom: 12 }}>
                  {productosFiltrados.slice(0, 50).map(prod => (
                    <div key={prod.id} style={{ display: "flex", alignItems: "center", padding: "7px 10px", borderBottom: "1px solid #f5f5f5" }}>
                      <div style={{ flex: 1, fontSize: 12 }}>{prod.name?.es}</div>
                      <span style={{ fontSize: 12, fontWeight: 600, marginRight: 8, color: "#555" }}>${Number(prod.variants[0].price).toLocaleString("es-AR")}</span>
                      <button style={{ fontSize: 11, padding: "3px 8px", borderRadius: 5, border: "1px solid #F68B32", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={() => agregar(prod)}>+ Agregar</button>
                    </div>
                  ))}
                </div>
                <div style={{ background: "#f9f9f7", borderRadius: 8, padding: 10 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>Producto variable</div>
                  <input style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 6 }} placeholder="Nombre" value={varNombre} onChange={e => setVarNombre(e.target.value)} />
                  <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
                    <input type="number" style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", flex: 1 }} placeholder="Precio" value={varPrecio} onChange={e => setVarPrecio(e.target.value)} />
                    <input type="number" style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", width: 60 }} placeholder="Cant" value={varCantidad} onChange={e => setVarCantidad(e.target.value)} />
                  </div>
                  <button style={{ width: "100%", padding: "6px", fontSize: 12, borderRadius: 6, border: "1px solid #F68B32", background: "#F68B32", color: "#fff", cursor: "pointer" }}
                    onClick={() => {
                      if (!varNombre || !varPrecio) return;
                      const variantId = `var-${Date.now()}`;
                      setCarrito(prev => [...prev, { id: variantId, variantId, nombre: varNombre, precio: Number(varPrecio), cantidad: Number(varCantidad) || 1, esVariable: true }]);
                      setVarNombre(""); setVarPrecio(""); setVarCantidad("1");
                    }}>
                    + Agregar variable
                  </button>
                </div>
              </div>
              <div>
                <div style={{ fontSize: 12, fontWeight: 600, color: "#555", marginBottom: 8 }}>Productos del pedido</div>
                {carrito.length === 0 && <div style={{ fontSize: 12, color: "#aaa", padding: "16px 0" }}>Sin productos</div>}
                {carrito.map((item, i) => (
                  <div key={item.variantId} style={{ display: "flex", alignItems: "center", padding: "6px 0", borderBottom: "1px solid #f5f5f5", gap: 6 }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 12, color: "#333" }}>{item.nombre}</div>
                      <div style={{ fontSize: 11, color: item.precio === 0 ? "#c0392b" : "#888" }}>
                        {item.precio === 0 ? "⚠️ Sin precio — editá manualmente" : `$${item.precio.toLocaleString("es-AR")} c/u`}
                      </div>
                      {item.precio === 0 && (
                        <input type="number" style={{ fontSize: 11, padding: "3px 6px", borderRadius: 4, border: "1px solid #ddd", width: 100, marginTop: 2 }}
                          placeholder="Precio" onChange={e => setCarrito(prev => prev.map((x, j) => j === i ? { ...x, precio: Number(e.target.value) } : x))} />
                      )}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <button style={{ fontSize: 12, width: 22, height: 22, borderRadius: 4, border: "1px solid #ddd", background: "#f9f9f7", cursor: "pointer" }}
                        onClick={() => setCarrito(prev => prev.map((x, j) => j === i ? { ...x, cantidad: Math.max(1, x.cantidad - 1) } : x))}>−</button>
                      <span style={{ fontSize: 12, minWidth: 20, textAlign: "center" }}>{item.cantidad}</span>
                      <button style={{ fontSize: 12, width: 22, height: 22, borderRadius: 4, border: "1px solid #ddd", background: "#f9f9f7", cursor: "pointer" }}
                        onClick={() => setCarrito(prev => prev.map((x, j) => j === i ? { ...x, cantidad: x.cantidad + 1 } : x))}>+</button>
                      <button style={{ fontSize: 12, width: 22, height: 22, borderRadius: 4, border: "1px solid #c0392b", background: "#fdecea", cursor: "pointer", color: "#c0392b" }}
                        onClick={() => setCarrito(prev => prev.filter((_, j) => j !== i))}>✕</button>
                    </div>
                    <span style={{ fontSize: 12, fontWeight: 600, minWidth: 70, textAlign: "right" }}>${(item.precio * item.cantidad).toLocaleString("es-AR")}</span>
                  </div>
                ))}
                <div style={{ borderTop: "2px solid #eee", marginTop: 8, paddingTop: 8, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>Total</span>
                  <span style={{ fontSize: 16, fontWeight: 700, color: "#F68B32" }}>${total.toLocaleString("es-AR")}</span>
                </div>
                <button style={{ width: "100%", marginTop: 12, padding: 10, borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer" }}
                  onClick={guardar} disabled={guardando || carrito.length === 0}>
                  {guardando ? "Guardando..." : "✅ Guardar cambios"}
                </button>
              </div>
            </div>
          </div>
        </div>
      );
    }
    // ─── AUDITORIA INLINE ────────────────────────────────────────────────
  function AuditoriaInline({ pedidoId }) {
    const [registros, setRegistros] = useState([]);
    const [abierto, setAbierto] = useState(false);
    const [cargado, setCargado] = useState(false);

    function cargar() {
      if (cargado) { setAbierto(a => !a); return; }
      axios.get(`${API}/api/auditoria/${pedidoId}`)
        .then(res => { setRegistros(res.data); setCargado(true); setAbierto(true); })
        .catch(() => setCargado(true));
    }

   const ACCION_LABEL = {
      cambio_estado: "Cambió estado",
      anulacion: "Anuló pedido",
      creacion_manual: "Creó pedido",
      edicion_datos: "Editó datos",
      facturacion: "Facturó",
      nota_credito: "Nota de crédito",
      cambio_fecha: "Cambió fecha",
      cambio_franja: "Cambió horario",
      impresion_comanda: "Imprimió comanda",
    };

    function detalleTexto(r) {
      const d = typeof r.detalle === "string" ? JSON.parse(r.detalle) : (r.detalle || {});
      if (r.accion === "cambio_estado") return `${d.anterior || "—"} → ${d.nuevo || "—"}`;
      if (r.accion === "cambio_fecha") return `${d.anterior || "sin fecha"} → ${d.nuevo || "—"}`;
      if (r.accion === "cambio_franja") return `${d.anterior || "sin franja"} → ${d.nuevo || "—"}`;
      if (r.accion === "facturacion") return `${d.tipo} Nº ${d.numero} · $${d.total}`;
      if (r.accion === "nota_credito") return `Anuló ${d.factura_numero}`;
      if (r.accion === "creacion_manual") return `${d.numero} — ${d.cliente}`;
      if (r.accion === "edicion_datos") {
        const campos = Object.entries(d).filter(([k, v]) => v && k !== "esManual").map(([k]) => k);
        return campos.length > 0 ? `Campos: ${campos.join(", ")}` : "";
      }
      return "";
    }

    return (
      <div style={{ marginTop: 10, borderTop: "1px solid #eee", paddingTop: 8 }}>
        <button onClick={e => { e.stopPropagation(); cargar(); }}
          style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #ddd", background: registros.length > 0 ? "#f9f9f7" : "#fff", cursor: "pointer", color: "#888" }}>
          📜 Historial {cargado && `(${registros.length})`} {abierto ? "▲" : "▼"}
        </button>
        {abierto && (
          <div style={{ marginTop: 8, maxHeight: 200, overflowY: "auto" }}>
            {registros.length === 0 && <div style={{ fontSize: 11, color: "#aaa", padding: "4px 0" }}>Sin registros</div>}
            {registros.map(r => (
              <div key={r.id} style={{ display: "flex", gap: 8, padding: "5px 0", borderBottom: "1px solid #f5f5f5", fontSize: 11, alignItems: "flex-start" }}>
                <span style={{ color: "#aaa", minWidth: 110, flexShrink: 0 }}>{new Date(r.created_at).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</span>
                            <span style={{ color: "#F68B32", fontWeight: 600, minWidth: 80, flexShrink: 0 }}>{r.usuario}</span>
                <span style={{ color: "#555" }}><strong>{ACCION_LABEL[r.accion] || r.accion}</strong>{detalleTexto(r) ? ` — ${detalleTexto(r)}` : ""}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }
    // ─── MAPA DE PEDIDOS ─────────────────────────────────────────────────
    function VistaImportar({ usuario, onVolver }) {
      const [filas, setFilas] = useState([]);
      const [nombreArchivo, setNombreArchivo] = useState("");
      const [importando, setImportando] = useState(false);
      const [progreso, setProgreso] = useState(0);
      const [resultado, setResultado] = useState(null);
 
      const SECCIONES = { "Delivery A. Thomas": "delivery-at", "Delivery French": "delivery-fr" };
      const localDe = (sec) => sec === "delivery-at" ? "A. Thomas" : sec === "delivery-fr" ? "French" : "—";
      const fmtImp = (n) => "$" + Number(n || 0).toLocaleString("es-AR");

      // Excel guarda las celdas con formato fecha como número serial (ej. 46249 = 2026-08-10).
      // Si viene número lo convertimos a YYYY-MM-DD con el parser de SheetJS; si ya vino como
      // string (el usuario tipeó la fecha como texto) lo dejamos tal cual para validarlo abajo.
      const excelToYMD = (v) => {
        if (typeof v === "number") {
          const d = XLSX.SSF.parse_date_code(v);
          if (d && d.y) return `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
          return "";
        }
        return String(v || "").trim();
      };
      // Valida que sea un YYYY-MM-DD real (formato correcto + fecha existente, ej. rechaza 2026-13-40).
      const esFechaValida = (s) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
        const [y, m, d] = s.split("-").map(Number);
        const dt = new Date(y, m - 1, d);
        return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
      };
 
      function leerArchivo(e) {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        setNombreArchivo(file.name);
        setResultado(null);
        const reader = new FileReader();
        reader.onload = (ev) => {
          try {
            const wb = XLSX.read(new Uint8Array(ev.target.result), { type: "array" });
            const hoja = wb.Sheets["Pedidos"] || wb.Sheets[wb.SheetNames[0]];
            const rows = XLSX.utils.sheet_to_json(hoja, { defval: "" });
            const parsed = rows.map((r, idx) => {
              const sucursal = String(r["Sucursal"] || "").trim();
              const seccion = SECCIONES[sucursal] || "";
              const precioProd = Number(r["Precio producto"]) || 0;
              const envioPrecio = Number(r["Envío (precio)"]) || 0;
              const fecha = excelToYMD(r["Fecha"]);   // serial de Excel → YYYY-MM-DD (o string tal cual)
              const errores = [];
              if (!String(r["Cliente"] || "").trim()) errores.push("falta cliente");
              if (!seccion) errores.push("sucursal inválida");
              if (!String(r["Producto"] || "").trim()) errores.push("falta producto");
              if (precioProd <= 0) errores.push("precio inválido");
              if (!fecha) errores.push("falta fecha");
              else if (!esFechaValida(fecha)) errores.push(`fecha inválida (${fecha})`);
              // Área (opcional): entero 1-10 o vacío. Inválida = aviso NO bloqueante -> la fila
              // igual se importa, pero sin área (areaManual = null).
              const avisos = [];
              const areaRaw = String(r["Área"] || "").trim();
              let areaManual = null;
              if (areaRaw !== "") {
                const nArea = Number(areaRaw);
                if (Number.isInteger(nArea) && nArea >= 1 && nArea <= 10) areaManual = nArea;
                else avisos.push(`área inválida (${areaRaw}) — se importa sin área`);
              }
              return {
                idx: idx + 1,
                cliente: String(r["Cliente"] || "").trim(),
                telefono: String(r["Teléfono"] || "").trim(),
                direccion: String(r["Dirección"] || "").trim(),
                entreCalles: String(r["Entre calles"] || "").trim(),
                barrio: String(r["Barrio / Localidad"] || "").trim(),
                sucursal, seccion,
                producto: String(r["Producto"] || "").trim(),
                precioProd,
                envioNombre: String(r["Envío (nombre)"] || "Envío").trim() || "Envío",
                envioPrecio,
                medioPago: String(r["Medio de pago"] || "Efectivo").trim() || "Efectivo",
                fecha,
                franja: String(r["Horario"] || "").trim(),
                nota: String(r["Nota adicional"] || "").trim(),
                total: precioProd + envioPrecio,
                areaManual, avisos,
                errores,
              };
            });
            setFilas(parsed);
          } catch (err) {
            alert("No pude leer el archivo. Usá la plantilla y la solapa «Pedidos». (" + err.message + ")");
          }
        };
        reader.readAsArrayBuffer(file);
      }
 
      const validas = filas.filter(f => f.errores.length === 0);
      const conError = filas.filter(f => f.errores.length > 0);
 
      async function confirmarImportacion() {
        if (!validas.length) return;
        if (!window.confirm(`Vas a crear ${validas.length} pedido(s) reales en el sistema. ¿Confirmás?`)) return;
        setImportando(true); setProgreso(0);
        let ok = 0; const fallaron = [];
        for (let i = 0; i < validas.length; i++) {
          const f = validas[i];
          try {
            const id = `manual-${Date.now()}-${i}`;
            const items = [`${f.producto} x1`];
            if (f.envioPrecio > 0) items.push(`${f.envioNombre} x1`);
            const productosStr = items.join(", ");
            const lineas = renglonesDeCarrito([{ nombre: f.producto, precio: f.precioProd, cantidad: 1 }, ...(f.envioPrecio > 0 ? [{ nombre: f.envioNombre, precio: f.envioPrecio, cantidad: 1, esEnvio: true }] : [])]);
            const esEfectivo = ["Efectivo", "Pedidos Ya Efectivo"].includes(f.medioPago);
            const pago = ["Efectivo", "Pedidos Ya Efectivo", "Mercado Pago", "Rappi", "MP Delivery", "Pedidos Ya"].includes(f.medioPago) ? "Pendiente" : "Pagado";
            const nuevoPedido = {
              id, numero: "", cliente: f.cliente, telefono: f.telefono, email: "",
              direccion: f.direccion, barrio: f.barrio, entreCalles: f.entreCalles,
              zona: "Sin zona", fecha: f.fecha, franja: f.franja,
              fechaDisplay: f.fecha, franjaDisplay: f.franja || "Sin franja",
              productos: productosStr, lineas, totalNum: f.total, total: fmtImp(f.total),
              pago, medioPago: f.medioPago, cobrar: esEfectivo,
              tabActual: f.seccion, local: localDe(f.seccion),
              nota: f.nota, esManual: true, estado: "Por empaquetar", repartidor: "Sin asignar",
              areaManual: f.areaManual,   // override de área del reporte de zonas (o null = sin asignar)
            };
            const estadoInicial = { estado: "Por empaquetar", repartidor: "Sin asignar", tabManual: null, fechaManual: f.fecha, franjaManual: f.franja, cobrar: esEfectivo };
            // El alta guarda pedido + estado inicial en una sola transacción: cuenta como creado SOLO si volvió ok con número.
            const resp = await axios.post(`${API}/api/pedidos-manuales`, { ...nuevoPedido, estadoInicial, usuario: usuario.nombre_completo });
            if (!resp.data?.ok || !resp.data?.numero) throw new Error("el servidor no devolvió el número del pedido");
            ok++;
            // Igual que antes (redundante con el estado inicial del alta): si falla, el pedido YA está creado.
            await axios.post(`${API}/api/estados/${id}`, estadoInicial).catch(console.error);
          } catch (err) {
            fallaron.push(`${f.cliente}: ${err.response?.data?.error || err.message}`);
          }
          setProgreso(Math.round(((i + 1) / validas.length) * 100));
        }
        setImportando(false);
        setResultado({ ok, fallaron });
        setFilas([]); setNombreArchivo("");
      }
 
      return (
        <div style={{ fontFamily: "system-ui, sans-serif", minHeight: "100vh", background: "#f7f7f5" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 24px", background: "#fff", borderBottom: "1px solid #eee" }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📥 Importar pedidos</div>
            <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
          </div>
 
          <div style={{ padding: 24, maxWidth: 1100, margin: "0 auto" }}>
            {resultado ? (
              <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 24 }}>
                <div style={{ fontSize: 17, fontWeight: 700, color: "#2a7a4b", marginBottom: 8 }}>✅ Importación terminada</div>
                <div style={{ fontSize: 14, color: "#333" }}>Se crearon <b>{resultado.ok}</b> pedido(s) correctamente.</div>
                {resultado.fallaron.length > 0 && (
                  <div style={{ marginTop: 14 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: "#c0392b", marginBottom: 6 }}>No se pudieron crear {resultado.fallaron.length}:</div>
                    {resultado.fallaron.map((m, i) => <div key={i} style={{ fontSize: 12, color: "#c0392b" }}>• {m}</div>)}
                  </div>
                )}
                <div style={{ fontSize: 12, color: "#888", marginTop: 16 }}>Los pedidos ya están en el panel (pueden tardar unos segundos en aparecer por el refresco automático).</div>
                <button style={{ marginTop: 16, fontSize: 13, padding: "9px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", fontWeight: 600, cursor: "pointer" }} onClick={() => setResultado(null)}>Importar otro archivo</button>
              </div>
            ) : importando ? (
              <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 30, textAlign: "center" }}>
                <div style={{ fontSize: 15, fontWeight: 600, color: "#333", marginBottom: 14 }}>Creando pedidos… {progreso}%</div>
                <div style={{ height: 12, background: "#eee", borderRadius: 6, overflow: "hidden" }}>
                  <div style={{ height: "100%", width: `${progreso}%`, background: "#F68B32", transition: "width .2s" }} />
                </div>
                <div style={{ fontSize: 12, color: "#888", marginTop: 12 }}>No cierres esta pantalla hasta que termine.</div>
              </div>
            ) : (
              <>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20, marginBottom: 20 }}>
                  <div style={{ fontSize: 13, color: "#555", marginBottom: 14, lineHeight: 1.5 }}>
                    Subí la <b>plantilla de importación</b> de Piccadely (la solapa «Pedidos»). Vas a ver una vista previa para revisar antes de crear nada.
                  </div>
                  <input type="file" accept=".xlsx" onChange={leerArchivo} style={{ fontSize: 13 }} />
                  {nombreArchivo && <span style={{ fontSize: 12, color: "#888", marginLeft: 10 }}>· {nombreArchivo}</span>}
                </div>
 
                {filas.length > 0 && (
                  <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14, flexWrap: "wrap", gap: 10 }}>
                      <div style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>
                        Vista previa: {validas.length} pedido(s) listo(s)
                        {conError.length > 0 && <span style={{ color: "#c0392b" }}> · {conError.length} con problemas (no se importan)</span>}
                      </div>
                      <button onClick={confirmarImportacion} disabled={!validas.length}
                        style={{ fontSize: 14, padding: "10px 20px", borderRadius: 8, border: "none", background: validas.length ? "#2a7a4b" : "#ccc", color: "#fff", fontWeight: 700, cursor: validas.length ? "pointer" : "not-allowed" }}>
                        ✓ Confirmar e importar {validas.length}
                      </button>
                    </div>
                    <div style={{ overflowX: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                        <thead>
                          <tr style={{ background: "#faf6f0", color: "#8a7a6b", textAlign: "left" }}>
                            <th style={{ padding: "8px 6px" }}>#</th>
                            <th style={{ padding: "8px 6px" }}>Cliente</th>
                            <th style={{ padding: "8px 6px" }}>Sucursal</th>
                            <th style={{ padding: "8px 6px" }}>Dirección</th>
                            <th style={{ padding: "8px 6px" }}>Producto</th>
                            <th style={{ padding: "8px 6px", textAlign: "right" }}>Total</th>
                            <th style={{ padding: "8px 6px" }}>Fecha</th>
                            <th style={{ padding: "8px 6px" }}>Área</th>
                            <th style={{ padding: "8px 6px" }}>Estado</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filas.map((f) => (
                            <tr key={f.idx} style={{ borderBottom: "1px solid #f3f3f3", background: f.errores.length ? "#fdecea" : "#fff" }}>
                              <td style={{ padding: "8px 6px", color: "#aaa" }}>{f.idx}</td>
                              <td style={{ padding: "8px 6px", fontWeight: 600, color: "#333" }}>{f.cliente || "—"}</td>
                              <td style={{ padding: "8px 6px" }}>{f.sucursal || "—"}</td>
                              <td style={{ padding: "8px 6px", color: "#555" }}>{f.direccion}{f.barrio ? <span style={{ color: "#aaa" }}> · {f.barrio}</span> : ""}</td>
                              <td style={{ padding: "8px 6px", color: "#555" }}>{f.producto}{f.envioPrecio > 0 ? ` + ${f.envioNombre}` : ""}</td>
                              <td style={{ padding: "8px 6px", textAlign: "right", fontWeight: 600, color: "#333" }}>{fmtImp(f.total)}</td>
                              <td style={{ padding: "8px 6px", color: "#555" }}>{f.fecha}</td>
                              <td style={{ padding: "8px 6px", color: f.areaManual != null ? "#333" : "#bbb", fontWeight: f.areaManual != null ? 600 : 400 }}>{f.areaManual != null ? `Área ${f.areaManual}` : "—"}</td>
                              <td style={{ padding: "8px 6px" }}>
                                {f.errores.length ? <span style={{ color: "#c0392b", fontWeight: 600 }}>⚠ {f.errores.join(", ")}</span> : <span style={{ color: "#2a7a4b", fontWeight: 600 }}>✓ ok</span>}
                                {f.avisos.length > 0 && <div style={{ color: "#8a5a00", fontWeight: 600, marginTop: 2 }}>⚠ {f.avisos.join(", ")}</div>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      );
    }
 
    function VistaMapa({ onVolver, repartidores = [], onCrearTanda }) {
      const [fecha, setFecha] = useState(HOY);
      const [pedidos, setPedidos] = useState([]);
      const [loading, setLoading] = useState(false);
      const [filtroFranja, setFiltroFranja] = useState("");
      const [filtroLocal, setFiltroLocal] = useState(""); // "" = ambas; armar tanda exige una sucursal
      const [mapLoaded, setMapLoaded] = useState(false);
      // Armado de tanda desde el mapa (Fase 2)
      const [seleccion, setSeleccion] = useState([]);      // ids de pedidos seleccionados (pins)
      const [confirmando, setConfirmando] = useState(false); // modal abierto
      const [repartidor, setRepartidor] = useState("");
      const [nombre, setNombre] = useState("");
      const [tandaError, setTandaError] = useState("");
      const mapRef = useRef(null);
      const mapInstanceRef = useRef(null);
      const markersRef = useRef([]);
      const localMarkersRef = useRef([]); // marcadores fijos de nuestros locales (referencia, persistentes)
      const infoRef = useRef(null);
      const toggleSeleccion = (id) => setSeleccion(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);

      useEffect(() => {
        if (window.google && window.google.maps) { setMapLoaded(true); return; }
        const existing = document.getElementById("google-maps-script");
        if (existing) { existing.addEventListener("load", () => setMapLoaded(true)); return; }
        const script = document.createElement("script");
        script.id = "google-maps-script";
        script.src = `https://maps.googleapis.com/maps/api/js?key=AIzaSyCCI2iY5HLqq65lQe49dzKhrOONrMRa6Ak&language=es&region=AR`;
        script.async = true;
        script.onload = () => setMapLoaded(true);
        document.head.appendChild(script);
      }, []);

      useEffect(() => {
        if (!mapLoaded || !mapRef.current || mapInstanceRef.current) return;
        mapInstanceRef.current = new window.google.maps.Map(mapRef.current, {
          center: { lat: -34.6037, lng: -58.3816 },
          zoom: 12,
          styles: [
            { featureType: "poi", stylers: [{ visibility: "off" }] },
            { featureType: "transit", stylers: [{ visibility: "simplified" }] },
          ],
        });
        infoRef.current = new window.google.maps.InfoWindow();
      }, [mapLoaded]);

      useEffect(() => {
        if (!fecha) return;
        setLoading(true);
        axios.get(`${API}/api/mapa/pedidos/${fecha}`)
          .then(res => { setPedidos(res.data); setLoading(false); })
          .catch(() => { setPedidos([]); setLoading(false); });
      }, [fecha]);

      useEffect(() => {
        if (!mapInstanceRef.current || !mapLoaded) return;
        markersRef.current.forEach(m => m.setMap(null));
        markersRef.current = [];
        if (pedidosFiltrados.length === 0) return;

        const bounds = new window.google.maps.LatLngBounds();
        const ESTADO_PIN = { "Por empaquetar": "#888", "Listo": "#F68B32", "En camino": "#0c447c" };

        pedidosFiltrados.forEach(p => {
          const pos = { lat: p.lat, lng: p.lng };
          bounds.extend(pos);
          const color = ESTADO_PIN[p.estado] || "#888";
          const enTanda = p.tandaId != null;
          // Seleccionable sólo si hay una sucursal filtrada, el pedido es de esa sucursal y no está en tanda.
          const seleccionable = !!filtroLocal && p.local === filtroLocal && !enTanda;
          const seleccionado = seleccion.includes(p.id);
          const marker = new window.google.maps.Marker({
            position: pos,
            map: mapInstanceRef.current,
            title: `${p.numero} — ${p.franjaDisplay}${enTanda ? ` · Tanda #${p.tandaId}` : ""}`,
            icon: {
              path: window.google.maps.SymbolPath.CIRCLE,
              scale: seleccionado ? 18 : 14,
              fillColor: enTanda ? "#7c3aed" : color,
              fillOpacity: 0.9,
              strokeColor: seleccionado ? "#7c3aed" : "#fff",
              strokeWeight: seleccionado ? 5 : 2,
            },
            label: { text: enTanda ? `T${p.tandaId}` : p.numero.replace("#", ""), color: "#fff", fontSize: "9px", fontWeight: "bold" },
            zIndex: seleccionado ? 999 : undefined,
          });
          marker.addListener("click", () => {
            if (seleccionable) { toggleSeleccion(p.id); return; }
            infoRef.current.setContent(`
              <div style="font-family:system-ui;min-width:200px;max-width:280px;">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                  <span style="font-weight:700;color:#F68B32;font-size:14px;">${p.numero}</span>
                  <span style="font-size:11px;background:${color};color:#fff;padding:2px 8px;border-radius:4px;">${p.estado}</span>
                </div>
                <div style="font-size:13px;font-weight:600;color:#333;margin-bottom:4px;">${p.cliente}</div>
                <div style="font-size:12px;color:#555;margin-bottom:2px;">📍 ${p.direccion}${p.barrio ? ", " + p.barrio : ""}</div>
                <div style="font-size:12px;color:#555;margin-bottom:2px;">🕐 ${p.franjaDisplay}</div>
                <div style="font-size:12px;color:#555;margin-bottom:2px;">📦 ${p.productos.length > 60 ? p.productos.substring(0, 60) + "..." : p.productos}</div>
                <div style="font-size:12px;color:#555;margin-bottom:2px;">💰 $${Number(p.total).toLocaleString("es-AR")}${p.cobrar ? ' <span style="color:#c0392b;font-weight:700;">⚠ COBRAR</span>' : ""}</div>
                <div style="font-size:11px;color:#888;margin-top:4px;">🚚 ${p.repartidor} · ${p.local}</div>
                ${enTanda ? `<div style="font-size:12px;color:#7c3aed;font-weight:700;margin-top:4px;">📦 En tanda #${p.tandaId}</div>` : ""}
              </div>
            `);
            infoRef.current.open(mapInstanceRef.current, marker);
          });
          markersRef.current.push(marker);
        });
        mapInstanceRef.current.fitBounds(bounds, 60);
      }, [pedidos, mapLoaded, filtroFranja, filtroLocal, seleccion]);

      // Marcadores FIJOS de nuestros locales: siempre visibles, coords hardcodeadas
      // (sin geocoding), no clickeables (solo referencia). En su propio ref para que
      // el efecto de pins de pedidos no los borre. Se crean una sola vez al cargar el mapa.
      useEffect(() => {
        if (!mapInstanceRef.current || !mapLoaded || localMarkersRef.current.length) return;
        const LOCALES = [
          { nombre: "A. Thomas", lat: -34.5786992, lng: -58.4640355 },
          { nombre: "French", lat: -34.5896025, lng: -58.4010694 },
        ];
        // Estrella (forma claramente distinta de los círculos de pedido/tanda) en naranja de marca.
        const ESTRELLA = "M 0,-22 L 5.4,-7 L 22,-7 L 8.5,3 L 13.5,18 L 0,8.5 L -13.5,18 L -8.5,3 L -22,-7 L -5.4,-7 Z";
        localMarkersRef.current = LOCALES.map(loc => new window.google.maps.Marker({
          position: { lat: loc.lat, lng: loc.lng },
          map: mapInstanceRef.current,
          title: `Local Piccadely — ${loc.nombre}`,
          clickable: false, // referencia: no seleccionable, no entra en tandas
          zIndex: 1000,     // siempre por encima de los pins de pedido
          icon: {
            path: ESTRELLA,
            fillColor: "#F68B32",
            fillOpacity: 1,
            strokeColor: "#fff",
            strokeWeight: 2.5,
            scale: 1.1,
            anchor: new window.google.maps.Point(0, 0),
            labelOrigin: new window.google.maps.Point(0, 34),
          },
          label: { text: loc.nombre, color: "#5a3a00", fontSize: "12px", fontWeight: "bold" },
        }));
      }, [mapLoaded]);

      const franjasDisponibles = [...new Set(pedidos.map(p => p.franjaDisplay).filter(Boolean))].sort();
    const pedidosFiltrados = pedidos.filter(p => (!filtroFranja || p.franjaDisplay === filtroFranja) && (!filtroLocal || p.local === filtroLocal));
    const porEstado = { "Por empaquetar": 0, "Listo": 0, "En camino": 0 };
    pedidosFiltrados.forEach(p => { if (porEstado[p.estado] !== undefined) porEstado[p.estado]++; });

      const avisoTandaMapa = (msg) => { setTandaError(msg); setTimeout(() => setTandaError(""), 3500); };
      const cambiarFiltroLocal = (loc) => { setFiltroLocal(loc); setSeleccion([]); }; // cambiar de sucursal limpia la selección
      async function confirmarTandaMapa() {
        if (!repartidor) { avisoTandaMapa("Elegí un repartidor."); return; }
        if (seleccion.length === 0 || !filtroLocal) return;
        const ids = seleccion;
        try {
          const tanda = await onCrearTanda({ pedidoIds: ids, local: filtroLocal, repartidor, nombre });
          // optimista: los pins seleccionados pasan a mostrar su T{n} y dejan de ser seleccionables
          setPedidos(prev => prev.map(p => ids.includes(p.id) ? { ...p, tandaId: tanda.id } : p));
          setSeleccion([]); setConfirmando(false); setRepartidor(""); setNombre("");
        } catch (err) {
          avisoTandaMapa("No se pudo crear la tanda. Reintentá.");
        }
      }

      return (
        <div style={{ fontFamily: "system-ui, sans-serif", minHeight: "100vh", background: "#f7f7f5" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 24px", background: "#fff", borderBottom: "1px solid #eee" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <button style={{ fontSize: 12, padding: "6px 12px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer", color: "#555" }} onClick={onVolver}>← Volver</button>
              <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>🗺️ Mapa de pedidos</h2>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <input type="date" style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}
                value={fecha} onChange={e => setFecha(e.target.value)} />
              <select style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}
              value={filtroFranja} onChange={e => setFiltroFranja(e.target.value)}>
              <option value="">Todas las franjas</option>
              {franjasDisponibles.map(f => <option key={f} value={f}>{f}</option>)}
            </select>
              <select style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}
                value={filtroLocal} onChange={e => cambiarFiltroLocal(e.target.value)}>
                <option value="">Ambas sucursales</option>
                <option value="A. Thomas">A. Thomas</option>
                <option value="French">French</option>
              </select>
              <div style={{ display: "flex", gap: 8 }}>
                {[["Por empaquetar", "#888"], ["Listo", "#F68B32"], ["En camino", "#0c447c"]].map(([est, col]) => (
                  <span key={est} style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4 }}>
                    <span style={{ width: 10, height: 10, borderRadius: "50%", background: col, display: "inline-block" }} />
                    {est} ({porEstado[est]})
                  </span>
                ))}
              </div>
  <span style={{ fontSize: 13, fontWeight: 600, color: "#F68B32" }}>{pedidosFiltrados.length} pedidos</span>
            </div>
          </div>
          {loading && <div style={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%,-50%)", zIndex: 10, background: "#fff", padding: "12px 24px", borderRadius: 8, boxShadow: "0 4px 16px rgba(0,0,0,0.15)", fontSize: 13, color: "#555" }}>Cargando pedidos...</div>}
          {!loading && pedidos.length === 0 && fecha && mapLoaded && (
            <div style={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%,-50%)", zIndex: 10, background: "#fff", padding: "16px 28px", borderRadius: 10, boxShadow: "0 4px 16px rgba(0,0,0,0.12)", fontSize: 13, color: "#888", textAlign: "center" }}>
              No hay pedidos delivery para esta fecha.
            </div>
          )}
          <div ref={mapRef} style={{ width: "100%", height: "calc(100vh - 120px)" }} />

          {/* Hint cuando hay sucursal filtrada y todavía no seleccionó nada */}
          {filtroLocal && seleccion.length === 0 && mapLoaded && pedidosFiltrados.length > 0 && (
            <div style={{ position: "fixed", bottom: 24, left: "50%", transform: "translateX(-50%)", zIndex: 40, background: "#2b2b2b", color: "#fff", padding: "8px 16px", borderRadius: 99, fontSize: 12, boxShadow: "0 4px 16px rgba(0,0,0,0.25)" }}>
              Tocá los pins de {filtroLocal} (sin tanda) para armar una tanda
            </div>
          )}

          {/* Botón flotante "Armar tanda (N)" */}
          {filtroLocal && seleccion.length > 0 && (
            <button onClick={() => { setRepartidor(""); setNombre(""); setConfirmando(true); }}
              style={{ position: "fixed", bottom: 24, left: "50%", transform: "translateX(-50%)", zIndex: 50, fontSize: 14, fontWeight: 700, padding: "12px 24px", borderRadius: 99, border: "none", cursor: "pointer", background: "#7c3aed", color: "#fff", boxShadow: "0 4px 16px rgba(124,58,237,0.4)" }}>
              📦 Armar tanda ({seleccion.length}) — {filtroLocal}
            </button>
          )}

          {/* Modal: repartidor (obligatorio) + nombre (opcional) — mismo de la Fase 1 */}
          {confirmando && (
            <div onClick={() => setConfirmando(false)} style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.5)", zIndex: 400, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
              <div onClick={e => e.stopPropagation()} style={{ background: "#fff", borderRadius: 12, padding: 24, width: 380, boxShadow: "0 8px 40px rgba(0,0,0,0.25)" }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#333", marginBottom: 4 }}>📦 Nueva tanda — {filtroLocal}</div>
                <div style={{ fontSize: 12, color: "#888", marginBottom: 16 }}>{seleccion.length} pedido{seleccion.length > 1 ? "s" : ""}</div>
                <div style={{ marginBottom: 12 }}>
                  <label style={{ ...s.formLabel, display: "block", marginBottom: 4 }}>Repartidor *</label>
                  <select style={{ ...s.formInput, width: "100%" }} value={repartidor} onChange={e => setRepartidor(e.target.value)}>
                    <option value="">Elegí un repartidor…</option>
                    {repartidores.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                </div>
                <div style={{ marginBottom: 20 }}>
                  <label style={{ ...s.formLabel, display: "block", marginBottom: 4 }}>Nombre (opcional)</label>
                  <input style={{ ...s.formInput, width: "100%", boxSizing: "border-box" }} value={nombre} onChange={e => setNombre(e.target.value)} placeholder="ej: Recorrido centro" />
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button onClick={() => setConfirmando(false)} style={{ fontSize: 13, padding: "8px 14px", borderRadius: 6, border: "1px solid #ddd", cursor: "pointer", background: "#fff", color: "#555" }}>Cancelar</button>
                  <button onClick={confirmarTandaMapa} disabled={!repartidor}
                    style={{ fontSize: 13, fontWeight: 700, padding: "8px 18px", borderRadius: 6, border: "none", cursor: repartidor ? "pointer" : "not-allowed", background: repartidor ? "#7c3aed" : "#ccc", color: "#fff" }}>
                    Crear tanda
                  </button>
                </div>
              </div>
            </div>
          )}

          {tandaError && (
            <div style={{ position: "fixed", bottom: 80, left: "50%", transform: "translateX(-50%)", background: "#fdecea", color: "#c0392b", border: "1px solid #f5b7b1", borderRadius: 8, padding: "8px 16px", fontSize: 13, fontWeight: 500, boxShadow: "0 4px 16px rgba(0,0,0,0.12)", zIndex: 500 }}>
              {tandaError}
            </div>
          )}
        </div>
      );
    }
    // ─── LEADS DE REGALOS EMPRESARIALES (public/regalos.html → origen 'regalos') ───
    // Detalle de regalos (lo usa DetalleCotizacion, más abajo). `opciones` = { tipo: "regalos", lineas, entrega, ... }.
    const REGALOS_BADGE = { bg: "#e0f2f1", color: "#0f766e" };   // verde azulado (manual = violeta, formulario = naranja)
    const esLeadRegalos = (c) => c?.origen === "regalos" || (c?.opciones && !Array.isArray(c.opciones) && ["regalos", "calendario"].includes(c.opciones.tipo));
    // Calendario anual (opciones.tipo === "calendario"): varias fechas con precio congelado al día de la propuesta.
    const esCalendarioRegalos = (c) => !!(c?.opciones && !Array.isArray(c.opciones) && c.opciones.tipo === "calendario");
    const etiquetaRegalos = (c) => (esCalendarioRegalos(c) ? "Regalos · Calendario anual" : "Regalos");
    function DetalleCalendario({ c, o }) {
      const pesos = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("es-AR");
      const fecha = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "sin fecha");
      const fechas = [...(o.fechas || [])].sort((a, b) => String(a.fecha || "").localeCompare(String(b.fecha || "")));
      const entrega = (e = {}) => (e.modo === "varios" ? `cada uno a su casa (${e.nCaba ?? 0} CABA + ${e.nGba ?? 0} GBA)` : `todos a ${e.zona || "—"}${e.direccion ? " · " + e.direccion : ""}`);
      return (
        <div style={{ fontSize: 13, color: "#444", background: "#f3faf9", borderRadius: 8, padding: "10px 12px" }}>
          <div style={{ marginBottom: 6 }}>📅 <b>{o.cantidadFechas ?? fechas.length}</b> fechas · <b>{o.regalos ?? c.personas}</b> regalos en el año</div>
          {fechas.map((f, k) => (
            <div key={k} style={{ borderTop: k ? "1px dashed #cfe5e2" : "none", padding: "6px 0" }}>
              <div style={{ fontWeight: 600 }}>{fecha(f.fecha)} · {f.ocasionTexto || f.ocasion}{f.fechaOcasion ? ` (el día es el ${fecha(f.fechaOcasion)}; entrega adelantada por fin de semana)` : ""} · {f.aQuien} <span style={{ fontWeight: 400, color: "#666" }}>— {f.regalos} regalos · {pesos(f.subtotal)}</span></div>
              <ul style={{ margin: "2px 0", paddingLeft: 18, color: "#555" }}>
                {(f.lineas || []).map((l, j) => <li key={j} style={{ fontSize: 12 }}>{l.cantidad}× {l.opcion && !l.digital && l.opcion !== l.nombre ? `${l.opcion} · ` : ""}{l.nombre}{l.variante ? ` (${l.variante})` : ""}{l.enCajaRegalo ? " · 🎁 en caja de regalo" : ""}{l.extra ? " · bebida" : ""} · {pesos(l.precio)} c/u congelado{l.sinProductoTN ? <span style={{ color: "#b45309" }}> · sin producto en TN</span> : null}</li>)}
              </ul>
              <div style={{ fontSize: 12, color: "#666" }}>🚚 {entrega(f.envioDetalle)}</div>
              {f.cumpleaneros?.length > 0 && <div style={{ fontSize: 12, color: "#666" }}>🎂 {f.cumpleaneros.map((x) => `${x.nombre}${x.cumple ? ` (${x.cumple})` : ""}`).join(", ")}</div>}
            </div>
          ))}
          <div style={{ fontSize: 12, color: "#555", marginTop: 4 }}>
            Regalos {pesos(o.subtotalRegalos)}{o.subtotalBebidas ? ` · Bebidas ${pesos(o.subtotalBebidas)}` : ""}{o.descuento ? ` · Descuento anual ${o.tramo?.pct ?? ""}% −${pesos(o.descuento)}` : ""} · Envío no incluido
          </div>
          <div style={{ fontWeight: 700, color: REGALOS_BADGE.color, margin: "4px 0" }}>Total anual sin envío {pesos(o.total ?? c.total_elegido)}{o.porRegalo ? ` · ${pesos(o.porRegalo)} por regalo` : ""}</div>
          <div style={{ fontSize: 12, color: "#555" }}>🔒 Precio congelado al {fecha(o.fechaPropuesta)}{o.condicion ? ` · ${o.condicion}` : ""} · Válida hasta el {fecha(o.validaHasta)}</div>
          <div style={{ fontSize: 12, color: "#555" }}>
            💌 {o.tarjeta?.conMensaje ? `Tarjeta con mensaje${o.tarjeta.mensaje ? `: “${o.tarjeta.mensaje}”` : ""}` : "Sin tarjeta con mensaje"}{o.tarjetaPropia ? " · Tarjeta personal: imprimir diseño del cliente" : ""}
          </div>
          {(o.cuit || o.facturaA) && <div style={{ fontSize: 12, color: "#555" }}>🧾 {o.cuit ? `CUIT ${o.cuit}` : ""}{o.cuit && o.facturaA ? " · " : ""}{o.facturaA ? "Factura A" : ""}</div>}
        </div>
      );
    }
    function DetalleRegalos({ c }) {
      const o = c?.opciones && !Array.isArray(c.opciones) ? c.opciones : null;
      const pesos = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("es-AR");
      if (!o) return <div style={{ fontSize: 12, color: "#999" }}>Sin detalle guardado.</div>;
      if (o.tipo === "calendario") return <DetalleCalendario c={c} o={o} />;
      const ent = o.entrega || {};
      const entregaTxt = ent.modo === "varios"
        ? `Cada uno a su casa · ${ent.nCaba ?? 0} en CABA + ${ent.nGba ?? 0} en GBA${o.incluyeEnvio === false ? "" : " (envío estimado)"}`
        : ent.zona ? `Todos a un mismo lugar · ${ent.zona}${ent.direccion ? " · " + ent.direccion : ""}${ent.viajes ? ` · ${ent.viajes} viaje(s)` : ""}` : "Sin envío (solo giftcards)";
      return (
        <div style={{ fontSize: 13, color: "#444", background: "#f3faf9", borderRadius: 8, padding: "10px 12px" }}>
          <div style={{ marginBottom: 6 }}>🎁 <b>{o.regalos ?? c.personas}</b> regalos{o.cantidadRegalos && o.cantidadRegalos !== o.regalos ? ` (pidió ${o.cantidadRegalos})` : ""}{c.fecha_evento ? " · 📅 " + c.fecha_evento : ""}</div>
          <ul style={{ margin: "0 0 6px", paddingLeft: 18, color: "#555" }}>
            {(o.lineas || []).map((l, k) => <li key={k} style={{ fontSize: 12 }}>{l.cantidad}× {l.opcion && !l.digital && l.opcion !== l.nombre ? `${l.opcion} · ` : ""}{l.nombre}{l.variante ? ` (${l.variante})` : ""}{l.enCajaRegalo ? " · 🎁 en caja de regalo" : ""}{l.extra ? " · bebida" : ""} · {pesos(l.subtotal)}{l.sinProductoTN ? <span style={{ color: "#b45309" }}> · sin producto en TN</span> : null}</li>)}
          </ul>
          <div style={{ fontSize: 12, color: "#555" }}>
            Regalos {pesos(o.subtotalRegalos)}{o.subtotalBebidas ? ` · Bebidas ${pesos(o.subtotalBebidas)}` : ""}{o.descuento ? ` · Descuento ${o.tramo?.pct ?? ""}% −${pesos(o.descuento)}` : ""}
            {o.incluyeEnvio === false ? " · Envío no incluido (se calcula según el área de entrega)" : ` · Envío ${pesos(o.envio)}${o.envioEstimado ? " (estimado)" : ""}`}
          </div>
          <div style={{ fontWeight: 700, color: REGALOS_BADGE.color, margin: "4px 0" }}>Total{o.incluyeEnvio === false ? " sin envío" : ""} {pesos(o.total ?? c.total_elegido)}{o.porRegalo ? ` · ${pesos(o.porRegalo)} por regalo` : ""}</div>
          <div style={{ fontSize: 12, color: "#555" }}>🚚 {entregaTxt}</div>
          <div style={{ fontSize: 12, color: "#555" }}>
            💌 {o.tarjeta?.conMensaje ? `Tarjeta con mensaje${o.tarjeta.mensaje ? `: “${o.tarjeta.mensaje}”` : ""}` : "Sin tarjeta con mensaje"}{o.tarjetaPropia ? " · Tarjeta personal: imprimir diseño del cliente" : ""}
          </div>
          {(o.cuit || o.facturaA) && <div style={{ fontSize: 12, color: "#555" }}>🧾 {o.cuit ? `CUIT ${o.cuit}` : ""}{o.cuit && o.facturaA ? " · " : ""}{o.facturaA ? "Factura A" : ""}</div>}
        </div>
      );
    }

    // ─── DETALLE DE UNA COTIZACIÓN / OPORTUNIDAD (Ventas a realizar) ───
    // Componente ÚNICO para los tres orígenes: eventos (formulario), regalos (y calendario) y manual.
    // Eventos: las filas nuevas guardan { tipo, vegetarianos, porciones, bebidas, opciones: [...] }; las viejas, solo la LISTA.
    const MIX_LABEL = { solo_piccadas: "Solo piccadas", mas_piccada: "Más piccada", equilibrado: "Equilibrado", mas_sandwich: "Más sándwich" };
    const CANAL_LABEL = { whatsapp: "📲 Cerró por WhatsApp", solicitar: "📞 Pidió que lo contacten", manual: "✍️ Carga manual" };
    function detalleEventoDe(c) {
      const o = c?.opciones;
      if (Array.isArray(o)) return { formatoViejo: true, tipo: null, vegetarianos: null, porciones: null, opciones: o };
      if (o && Array.isArray(o.opciones)) return { formatoViejo: false, ...o };
      return null;
    }
    function TablaOpcionEvento({ op, personas, destacada }) {
      const pesos = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("es-AR");
      const grupos = [["Piccadas", op.piccadas], ["Sándwiches", op.sandwiches], ["Para vegetarianos", op.vegetarianas]].filter(([, xs]) => (xs || []).length);
      const celda = { padding: "4px 6px", fontSize: 12, borderBottom: "1px solid #f0f0f0" };
      return (
        <div style={{ border: `1px solid ${destacada ? "#F68B32" : "#eee"}`, background: destacada ? "#fffaf5" : "#fff", borderRadius: 8, padding: "8px 10px", marginTop: 6 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 13, marginBottom: 4 }}>
            <b style={{ color: destacada ? "#d9701c" : "#555" }}>{destacada ? "✅ Elegida: " : ""}{op.etiqueta || op.nivel}</b>
            <span><b>{pesos(op.total)}</b>{op.porPersona ? <span style={{ color: "#888" }}> · {pesos(op.porPersona)} por persona{personas ? ` (${personas})` : ""}</span> : null}</span>
          </div>
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 420 }}>
              <thead><tr style={{ color: "#999", fontSize: 10, textTransform: "uppercase", textAlign: "left" }}>
                <th style={celda}>Producto</th><th style={celda}>Tamaño</th><th style={{ ...celda, textAlign: "right" }}>Cant.</th><th style={{ ...celda, textAlign: "right" }}>Precio unit.</th><th style={{ ...celda, textAlign: "right" }}>Subtotal</th>
              </tr></thead>
              <tbody>
                {grupos.map(([titulo, xs]) => [
                  <tr key={titulo}><td colSpan={5} style={{ ...celda, fontSize: 11, fontWeight: 700, color: "#888", background: "#fafafa" }}>{titulo}</td></tr>,
                  ...xs.map((i, k) => (
                    <tr key={titulo + k}>
                      <td style={celda}>{i.nombre}</td><td style={{ ...celda, color: "#777" }}>{i.tamano || "—"}</td>
                      <td style={{ ...celda, textAlign: "right" }}>{i.cantidad}</td>
                      <td style={{ ...celda, textAlign: "right" }}>{pesos(i.precioUnitario)}</td>
                      <td style={{ ...celda, textAlign: "right", fontWeight: 600 }}>{pesos(i.subtotal ?? (i.precioUnitario || 0) * (i.cantidad || 0))}</td>
                    </tr>
                  )),
                ])}
              </tbody>
            </table>
          </div>
        </div>
      );
    }
    function DetalleEvento({ c }) {
      const [verOtras, setVerOtras] = useState(false);
      const d = detalleEventoDe(c);
      const pesos = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("es-AR");
      if (!d) return <div style={{ fontSize: 12, color: "#999" }}>Sin detalle guardado.</div>;
      const elegida = d.opciones.find((o) => o.nivel === c.nivel_elegido);
      const otras = d.opciones.filter((o) => o !== elegida);
      const tipo = d.tipo === "desayuno" ? "☕ Desayuno / merienda" : d.tipo === "evento" ? "🎉 Evento" : null;
      const dato = (k, v) => (v === null || v === undefined || v === "" ? null : <span key={k} style={{ whiteSpace: "nowrap" }}><span style={{ color: "#999" }}>{k}:</span> <b style={{ fontWeight: 600 }}>{v}</b></span>);
      const datos = [
        tipo && dato("Tipo", tipo),
        dato("Personas", c.personas),
        d.tipo !== "desayuno" && dato("Vegetarianos", d.vegetarianos),
        dato("Modo", c.modo === "comer" ? "Comen" : c.modo === "piccar" ? "Piccan" : c.modo),
        d.tipo !== "desayuno" && dato("Combinación", MIX_LABEL[c.mix] || c.mix),
        d.porciones && (d.porciones.piccada || d.porciones.sandwich) ? dato("Porciones", `${d.porciones.piccada ?? 0} de piccada · ${d.porciones.sandwich ?? 0} de sándwich`) : null,
        dato("Fecha", c.fecha_evento), dato("Zona", c.zona),
        dato("Bebidas", c.con_bebidas ? "Sí, las coordina un asesor" : "No"),
        dato("Canal", CANAL_LABEL[c.canal] || c.canal),
      ].filter(Boolean);
      return (
        <div style={{ fontSize: 13, color: "#444", background: "#fafaf8", borderRadius: 8, padding: "10px 12px" }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", fontSize: 12 }}>{datos}</div>
          {d.formatoViejo && <div style={{ fontSize: 11, color: "#aaa", marginTop: 4 }}>Cotización anterior a la Entrega 2a: no guardó tipo ni vegetarianos.</div>}
          {elegida ? <TablaOpcionEvento op={elegida} personas={c.personas} destacada />
            : <div style={{ fontSize: 12, color: "#999", marginTop: 6 }}>No se guardó la opción elegida. Total: {pesos(c.total_elegido)}</div>}
          {otras.length > 0 && (
            <button type="button" onClick={() => setVerOtras((x) => !x)} style={{ marginTop: 8, fontSize: 12, padding: "4px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }}>
              {verOtras ? "▾ Ocultar" : "▸ Ver"} las otras opciones ({otras.length})
            </button>
          )}
          {verOtras && otras.map((op, k) => <TablaOpcionEvento key={k} op={op} personas={c.personas} />)}
        </div>
      );
    }
    function DetalleManual({ c }) {
      const pesos = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("es-AR");
      const fila = (k, v) => <div style={{ display: "flex", gap: 8, fontSize: 12 }}><span style={{ color: "#999", minWidth: 90 }}>{k}</span><span>{v || "—"}</span></div>;
      return (
        <div style={{ fontSize: 13, color: "#444", background: "#f7f5ff", borderRadius: 8, padding: "10px 12px", display: "grid", gap: 3 }}>
          {fila("Personas", c.personas)}{fila("Fecha", c.fecha_evento)}{fila("Zona", c.zona)}
          {fila("Total", c.total_elegido ? pesos(c.total_elegido) : null)}
          {fila("Cargada", c.creada_en ? new Date(c.creada_en).toLocaleDateString("es-AR") : null)}
          <div style={{ fontSize: 12, marginTop: 4 }}><span style={{ color: "#999" }}>Notas</span><div style={{ whiteSpace: "pre-wrap", marginTop: 2 }}>{c.notas || "—"}</div></div>
        </div>
      );
    }
    // Mail AL CLIENTE con su propuesta (Routes/mailCliente.js): resultado guardado en opciones.mailCliente.
    function EstadoMailCliente({ c }) {
      const m = c?.opciones && !Array.isArray(c.opciones) ? c.opciones.mailCliente : null;
      if (!m) return null;
      const cuando = m.fecha ? new Date(m.fecha).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
      return m.enviado
        ? <div style={{ fontSize: 12, color: "#1d8a4e", marginTop: 6 }}>✉️ Propuesta enviada al cliente ({m.email}){cuando ? " · " + cuando : ""}{m.adjunto ? " · con PDF" : " · sin PDF"}{m.sinAdjunto ? ` (${m.sinAdjunto})` : ""}</div>
        : <div style={{ fontSize: 12, color: "#c0392b", marginTop: 6 }}>⚠️ No se pudo mandar el mail al cliente ({m.email}){cuando ? " · " + cuando : ""}{m.error ? `: ${m.error}` : ""}</div>;
    }
    function DetalleCotizacion({ c }) {
      const detalle = esLeadRegalos(c) ? <DetalleRegalos c={c} /> : c?.origen === "manual" ? <DetalleManual c={c} /> : <DetalleEvento c={c} />;
      return <>{detalle}<EstadoMailCliente c={c} /></>;
    }
    // ─── COMPONENTE CAJA ─────────────────────────────────────────────────
    function VistaCaja({ pedidosActivos, onVolver, usuario }) {
            const HOY_CAJA = fechaArgentina();
      const localesPermitidos = usuario.rol === "superadmin"
        ? ["A. Thomas", "French", "Administración", "Fondo Fijo A. Thomas", "Fondo Fijo French", "Sobres"]   // solo superadmin: caja Administración + bandeja Sobres
        : ["admin", "encargado", "solo_lectura"].includes(usuario.rol)
          ? ["A. Thomas", "French", "Fondo Fijo A. Thomas", "Fondo Fijo French"]                   // sin Administración
          : usuario.rol === "a_thomas" ? ["A. Thomas", "Fondo Fijo A. Thomas"] : ["French", "Fondo Fijo French"];
      const [localSeleccionado, setLocalSeleccionado] = useState(localesPermitidos[0]);
      const esCajaPersistente = localSeleccionado.startsWith("Fondo Fijo") || localSeleccionado === "Administración";
      const esBandejaSobres = localSeleccionado === "Sobres";
      const noEsCajaDiaria = esCajaPersistente || esBandejaSobres;   // no computa ventas del día ni estado diario
      const [sobresPend, setSobresPend] = useState({ total: 0, sobres: [] });
      const [anulacionSobre, setAnulacionSobre] = useState(null);   // { s, preview, motivo, error, cargando } del modal "Anular (duplicado)"
      const [loadingSobres, setLoadingSobres] = useState(false);
      const [seleccionSobres, setSeleccionSobres] = useState([]);      // ids marcados para recepción en lote
      const [cajaDestinoLote, setCajaDestinoLote] = useState("");
      const [sobreAjuste, setSobreAjuste] = useState(null);            // id del sobre en recepción individual
      const [ajusteDestino, setAjusteDestino] = useState("");
      const [ajusteMonto, setAjusteMonto] = useState("");
      const [estadoCaja, setEstadoCaja] = useState(null);
      const [loadingCaja, setLoadingCaja] = useState(false);
      const [montoApertura, setMontoApertura] = useState("");
      const [ajuste, setAjuste] = useState({ tipo: "entrada", concepto: "", monto: "" });
      const [montoCierre, setMontoCierre] = useState("");
      const [mostrarAjuste, setMostrarAjuste] = useState(false);
       const [mostrarSobre, setMostrarSobre] = useState(false);
      const [sobre, setSobre] = useState({ monto: "", concepto: "" });
      const [guardando, setGuardando] = useState(false);
      const [historial, setHistorial] = useState([]);
      const [loadingHistorial, setLoadingHistorial] = useState(false);
      const [diaExpandido, setDiaExpandido] = useState(null);
      const [filtroHistorial, setFiltroHistorial] = useState("");
      const [fondo, setFondo] = useState(null);
      const [loadingFondo, setLoadingFondo] = useState(false);
      const [fondoMov, setFondoMov] = useState({ tipo: "salida", concepto: "", monto: "" });
      const puedeTransferir = ["admin", "superadmin"].includes(usuario.rol);   // solo admin/superadmin transfieren
      const [mostrarTransferir, setMostrarTransferir] = useState(false);
      // Filtros de movimientos (fecha/palabra) + edición de concepto — compartidos por todas las cajas.
      const [movDesde, setMovDesde] = useState(DESDE_7_DIAS);   // default últimos 7 días; "✕ Limpiar" muestra todo
      const [movHasta, setMovHasta] = useState(HOY);
      const [movBuscar, setMovBuscar] = useState("");
      const [editMovId, setEditMovId] = useState(null);
      const [editMovTexto, setEditMovTexto] = useState("");
      const [transf, setTransf] = useState({ origen: "", destino: "", monto: "", concepto: "" });
      // Finalizados del rango [min(historial), HOY_CAJA] traídos por /api/reportes/pedidos
      // (NO de la ventana de 7 días). Fuente de ventas del día y del saldo del historial.
      const [cajaFinalizados, setCajaFinalizados] = useState([]);

      async function cargarEstado() {
        setLoadingCaja(true);
        try {
const res = await axios.get(`${API}/api/caja/estado/${encodeURIComponent(localSeleccionado)}/${HOY_CAJA}`);          setEstadoCaja(res.data);
        } catch (e) { console.error(e); }
        setLoadingCaja(false);
      }

      async function cargarHistorial() {
        setLoadingHistorial(true);
        try {
          const res = await axios.get(`${API}/api/caja/historial/${encodeURIComponent(localSeleccionado)}`);
          setHistorial(res.data.filter(h => h.apertura.fecha !== HOY_CAJA));
        } catch(e) { console.error(e); }
        setLoadingHistorial(false);
      }

      // Trae los finalizados por rango (HOY_CAJA + días del historial) desde el
      // endpoint histórico, así la caja del día y el saldo del historial no dependen
      // de la ventana de 7 días de /api/orders (pedidos cargados con anticipación).
      async function cargarFinalizadosCaja() {
        if (noEsCajaDiaria) { setCajaFinalizados([]); return; }
        const fechas = historial.map(h => h.apertura?.fecha).filter(Boolean);
        const desde = fechas.length ? fechas.reduce((m, f) => (f < m ? f : m), HOY_CAJA) : HOY_CAJA;
        try {
          const res = await axios.get(`${API}/api/reportes/pedidos`, { params: { desde, hasta: HOY_CAJA } });
          setCajaFinalizados(res.data);
        } catch (e) { console.error("Caja: error trayendo finalizados por rango:", e.message); }
      }

      // Refetch "en vivo": SOLO el día de caja (1 día, barato). Reemplaza la porción
      // de HOY dentro de cajaFinalizados y deja intactos los días del historial (estáticos).
      async function cargarFinalizadosHoy() {
        if (noEsCajaDiaria) return;
        try {
          const res = await axios.get(`${API}/api/reportes/pedidos`, { params: { desde: HOY_CAJA, hasta: HOY_CAJA } });
          setCajaFinalizados(prev => [...prev.filter(p => p.fechaDisplay !== HOY_CAJA), ...res.data]);
        } catch (e) { console.error("Caja: error refrescando ventas de hoy:", e.message); }
      }

      // Administración pasa a ser PERSISTENTE (como el Fondo Fijo): se carga con cargarFondo,
      // no con el estado diario, y ya NO se auto-abre en 0 cada día.
      useEffect(() => { if (esCajaPersistente) { cargarFondo(); } else if (esBandejaSobres) { cargarSobres(); } else { cargarEstado(); cargarHistorial(); } }, [localSeleccionado]);
      // Rango completo (HOY + días del historial): SOLO al entrar/cambiar de local
      // o cuando cambia el historial (que es estático salvo reapertura). Acá está el
      // costo grande, pero no se repite cada 30s.
      useEffect(() => {
        if (noEsCajaDiaria) { setCajaFinalizados([]); return; }
        cargarFinalizadosCaja();
      }, [localSeleccionado, historial]);
      // "En vivo": interval corto SOLO mientras la caja está montada (se limpia al
      // salir) que refetchea únicamente HOY (1 día). El historial no se re-trae. No
      // toca el poll global de 30s.
      useEffect(() => {
        if (noEsCajaDiaria) return;
        return intervaloVisible(cargarFinalizadosHoy, 30000);
      }, [localSeleccionado]);
  function generarPDFCierre(local, fecha, montoIni, ventasPorMedioData, ajustesList, saldoEsp, montoCierreVal) {
        const doc = new jsPDF();
        const fechaLabel = new Date(fecha + "T12:00:00").toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
        doc.setFontSize(16); doc.setTextColor(246, 139, 50);
        doc.text("Piccadely — Cierre Z", 14, 18);
        doc.setFontSize(11); doc.setTextColor(80, 80, 80);
        doc.text(`${local} · ${fechaLabel}`, 14, 26);
        doc.text(`Generado: ${new Date().toLocaleString("es-AR")}`, 14, 32);
        const filas = [["Monto inicial", `$${Number(montoIni).toLocaleString("es-AR")}`]];
        let totalVentasPDF = 0;
        MEDIOS_PAGO.forEach(medio => {
          const monto = ventasPorMedioData[medio] || 0;
          if (monto > 0) { filas.push([`Ventas ${medio}`, `$${monto.toLocaleString("es-AR")}`]); totalVentasPDF += monto; }
        });
        filas.push(["Total ventas", `$${totalVentasPDF.toLocaleString("es-AR")}`]);
        ajustesList.forEach(a => {
          if (movAnulado(a)) { filas.push([`${Number(a.monto_anulado) >= 0 ? "↑" : "↓"} ${a.concepto} (ANULADO: era $${Math.abs(Number(a.monto_anulado)).toLocaleString("es-AR")})`, "$0"]); return; }
          filas.push([`${Number(a.monto) >= 0 ? "↑" : "↓"} ${a.concepto}`, `$${Math.abs(Number(a.monto)).toLocaleString("es-AR")}`]);
        });
        filas.push(["Saldo esperado (efectivo)", `$${Number(saldoEsp).toLocaleString("es-AR")}`]);
        filas.push(["Efectivo contado al cierre", `$${Number(montoCierreVal).toLocaleString("es-AR")}`]);
        const diff = Number(montoCierreVal) - Number(saldoEsp);
        filas.push(["Diferencia", `$${diff.toLocaleString("es-AR")}`]);
        autoTable(doc, {
          startY: 38, body: filas,
          styles: { fontSize: 11, cellPadding: 4 },
          columnStyles: { 0: { fontStyle: "bold", textColor: [80, 80, 80] }, 1: { halign: "right" } },
          alternateRowStyles: { fillColor: [249, 249, 247] },
          didParseCell: (data) => {
            if (data.row.index === filas.length - 3) { data.cell.styles.fillColor = [246, 139, 50]; data.cell.styles.textColor = 255; data.cell.styles.fontStyle = "bold"; }
            if (data.row.index === filas.length - 1) { data.cell.styles.textColor = diff >= 0 ? [42, 122, 75] : [192, 57, 43]; data.cell.styles.fontStyle = "bold"; }
          },
        });
        doc.save(`cierre_z_${local.replace(/[\s.]/g, "_")}_${fecha}.pdf`);
      }
      async function abrirCaja() {
        if (!montoApertura) return;
        setGuardando(true);
        await axios.post(`${API}/api/caja/apertura`, { local: localSeleccionado, fecha: HOY_CAJA, montoInicial: Number(montoApertura) });
        setMontoApertura(""); await cargarEstado(); setGuardando(false);
      }
async function registrarSobre() {
        if (!sobre.monto) return;
        setGuardando(true);
        try {
          await axios.post(`${API}/api/caja/sobre`, { localOrigen: localSeleccionado, fecha: HOY_CAJA,
            monto: Number(sobre.monto), concepto: sobre.concepto,
            usuario: usuario.nombre_completo
          });
          setSobre({ monto: "", concepto: "" });
          setMostrarSobre(false);
          await cargarEstado();
        } catch (err) { alert("Error registrando sobre: " + err.message); }
        setGuardando(false);
      }
      async function registrarAjuste() {
        if (!ajuste.concepto || !ajuste.monto) return;
        setGuardando(true);
        const monto = ajuste.tipo === "salida" ? -Math.abs(Number(ajuste.monto)) : Math.abs(Number(ajuste.monto));
await axios.post(`${API}/api/caja/ajuste`, { local: localSeleccionado, fecha: HOY_CAJA, tipo: ajuste.tipo, concepto: ajuste.concepto, monto });        setAjuste({ tipo: "entrada", concepto: "", monto: "" }); setMostrarAjuste(false); await cargarEstado(); setGuardando(false);
      }

       async function cerrarCaja() {
      if (!montoCierre) return;
      const activosLocal = (pedidosActivos || []).filter(p => p.local === localSeleccionado && p.fechaDisplay && p.fechaDisplay <= HOY_CAJA);
      if (activosLocal.length > 0) {
        const lista = activosLocal.map(p => `${p.numero} (${p.fechaDisplay})`).join("\n");
        alert(`No se puede cerrar la caja todavía.\n\nTenés ${activosLocal.length} pedido(s) activo(s) en ${localSeleccionado} sin finalizar (de hoy o de días anteriores):\n\n${lista}\n\nFinalizalos (marcalos como Entregado) o pasalos a otra fecha, y después cerramos la caja.`);
        return;
      }
      setGuardando(true);
await axios.post(`${API}/api/caja/cierre`, { local: localSeleccionado, fecha: HOY_CAJA, montoCierre: Number(montoCierre), usuario: usuario.nombre_completo });      const ventasPorMedioPDF = {};
      MEDIOS_PAGO.forEach(m => { ventasPorMedioPDF[m] = sumar(ventasPorMedio[m] || []); });
generarPDFCierre(localSeleccionado, HOY_CAJA, montoInicial, ventasPorMedioPDF, ajustes, saldoEsperado, Number(montoCierre));      setMontoCierre(""); await cargarEstado(); await cargarHistorial(); setGuardando(false);
    }
const ventasLocal = cajaFinalizados.filter(p => p.local === localSeleccionado && p.estado !== "Anulado" && p.fechaDisplay === HOY_CAJA);
      const ventasPorMedio = MEDIOS_PAGO.reduce((acc, m) => { acc[m] = ventasLocal.filter(p => p.medioPago === m); return acc; }, {});
      const totalVentas = sumar(ventasLocal);
    const totalEfectivo = EFECTIVO_CAJA.reduce((acc, m) => acc + sumar(ventasPorMedio[m] || []), 0);
      const montoInicial = estadoCaja?.apertura?.monto_inicial || 0;
      const ajustes = estadoCaja?.movimientos?.filter(m => m.tipo === "entrada" || m.tipo === "salida") || [];
      const totalAjustes = ajustes.reduce((a, m) => a + Number(m.monto), 0);
      const saldoEsperado = Number(montoInicial) + totalEfectivo + totalAjustes;
      const cerrada = estadoCaja?.apertura?.cerrada;

      async function cargarSobres() {
        setLoadingSobres(true);
        try { const res = await axios.get(`${API}/api/sobres/pendientes`); setSobresPend(res.data || { total: 0, sobres: [] }); }
        catch (e) { console.error(e); }
        setLoadingSobres(false);
      }
      function toggleSelSobre(id) { setSeleccionSobres(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]); }
      function abrirAjusteSobre(s) { setSobreAjuste(sobreAjuste === s.id ? null : s.id); setAjusteDestino(""); setAjusteMonto(String(s.monto_declarado)); }
      async function recibirMultipleSobres() {
        const total = (sobresPend.sobres || []).filter(s => seleccionSobres.includes(s.id)).reduce((a, s) => a + Number(s.monto_declarado), 0);
        if (!seleccionSobres.length || !cajaDestinoLote) return;
        if (!window.confirm(`Vas a recibir ${seleccionSobres.length} sobre(s) por ${fmt(total)} en ${cajaDestinoLote}. ¿Confirmás?`)) return;
        setGuardando(true);
        try {
          await axios.post(`${API}/api/sobres/recibir-multiple`, { sobreIds: seleccionSobres, cajaDestino: cajaDestinoLote, usuario: usuario.nombre_completo });
          setSeleccionSobres([]); setCajaDestinoLote("");
          await cargarSobres();
        } catch (err) { alert("Error recibiendo sobres: " + (err.response?.data?.error || err.message)); }
        setGuardando(false);
      }
      async function recibirIndividualSobre(s) {
        const X = Number(s.monto_declarado), Y = Number(ajusteMonto);
        if (!ajusteDestino || !Number.isFinite(Y) || Y < 0) return;
        const dif = X - Y;
        const ajusteMsg = dif > 0 ? ` Se le devolverán ${fmt(dif)} al local ${s.local_origen}.`
          : dif < 0 ? ` Se le descontarán ${fmt(Math.abs(dif))} al local ${s.local_origen}.` : "";
        if (!window.confirm(`Recibir ${fmt(Y)} en ${ajusteDestino} (declarado ${fmt(X)}).${ajusteMsg} ¿Confirmás?`)) return;
        setGuardando(true);
        try {
          await axios.post(`${API}/api/sobres/${s.id}/recibir`, { cajaDestino: ajusteDestino, montoReal: Y, usuario: usuario.nombre_completo });
          setSobreAjuste(null); setAjusteDestino(""); setAjusteMonto("");
          await cargarSobres();
        } catch (err) { alert("Error recibiendo el sobre: " + (err.response?.data?.error || err.message)); }
        setGuardando(false);
      }
      // Anular un sobre DUPLICADO: deja sin efecto su salida original en la caja del local (sin movimientos nuevos).
      async function abrirAnulacionSobre(s) {
        setAnulacionSobre({ s, preview: null, motivo: "", error: "", cargando: true });
        try {
          const res = await axios.get(`${API}/api/sobres/${s.id}/anulacion`);
          setAnulacionSobre(a => a && { ...a, preview: res.data, cargando: false });
        } catch (err) { setAnulacionSobre(a => a && { ...a, cargando: false, error: err.response?.data?.error || err.message }); }
      }
      async function confirmarAnulacionSobre() {
        const a = anulacionSobre;
        if (!a?.motivo.trim()) { setAnulacionSobre({ ...a, error: "El motivo es obligatorio." }); return; }
        setAnulacionSobre({ ...a, cargando: true, error: "" });
        try {
          await axios.post(`${API}/api/sobres/${a.s.id}/anular`, { motivo: a.motivo.trim() });
          setAnulacionSobre(null);
          setSeleccionSobres(prev => prev.filter(x => x !== a.s.id));
          await cargarSobres();
        } catch (err) { setAnulacionSobre({ ...a, cargando: false, error: err.response?.data?.error || err.message }); }
      }
      async function rechazarSobre(s) {
        if (!window.confirm(`El sobre de ${fmt(Number(s.monto_declarado))} volverá a ${s.local_origen}. ¿Confirmás el rechazo?`)) return;
        setGuardando(true);
        try {
          await axios.post(`${API}/api/sobres/${s.id}/rechazar`, { usuario: usuario.nombre_completo });
          await cargarSobres();
        } catch (err) { alert("Error rechazando el sobre: " + (err.response?.data?.error || err.message)); }
        setGuardando(false);
      }
      async function cargarFondo() {
        setLoadingFondo(true);
        try {
          const url = localSeleccionado === "Administración"
            ? `${API}/api/caja/administracion`                                   // caja persistente (saldo acumulado)
            : `${API}/api/fondo-fijo/${encodeURIComponent(localSeleccionado)}`;
          const res = await axios.get(url);
          setFondo(res.data);
        } catch (e) { console.error(e); }
        setLoadingFondo(false);
      }
      async function registrarMovimientoFondo() {
        if (!fondoMov.concepto || !fondoMov.monto) return;
        setGuardando(true);
        try {
          if (localSeleccionado === "Administración") {
            // Caja Administración (persistente): el movimiento se guarda como entrada/salida con
            // monto FIRMADO (salida negativa), igual que el saldo acumulado los suma.
            const montoFirmado = fondoMov.tipo === "salida" ? -Math.abs(Number(fondoMov.monto)) : Math.abs(Number(fondoMov.monto));
            await axios.post(`${API}/api/caja/ajuste`, {
              local: "Administración", fecha: HOY_CAJA, tipo: fondoMov.tipo,
              concepto: fondoMov.concepto, monto: montoFirmado, usuario: usuario.nombre_completo
            });
          } else {
            await axios.post(`${API}/api/fondo-fijo/movimiento`, {
              local: localSeleccionado,
              tipo: fondoMov.tipo, concepto: fondoMov.concepto, monto: Number(fondoMov.monto),
              fecha: HOY_CAJA, usuario: usuario.nombre_completo
            });
          }
          setFondoMov({ tipo: "salida", concepto: "", monto: "" });
          await cargarFondo();
        } catch (err) { alert("Error registrando movimiento: " + err.message); }
        setGuardando(false);
      }
      async function registrarTransferencia() {
        const montoNum = Number(transf.monto);
        if (!transf.origen || !transf.destino || transf.origen === transf.destino || !montoNum || montoNum <= 0 || !transf.concepto.trim()) return;
        if (!window.confirm(`Vas a transferir ${fmt(montoNum)} de ${transf.origen} a ${transf.destino}. ¿Confirmás?`)) return;
        setGuardando(true);
        try {
          await axios.post(`${API}/api/caja/transferencia`, {
            origen: transf.origen, destino: transf.destino, monto: montoNum,
            concepto: transf.concepto.trim(), usuario: usuario.nombre_completo
          });
          setTransf({ origen: "", destino: "", monto: "", concepto: "" });
          setMostrarTransferir(false);
          alert("Transferencia realizada.");
          // Refrescar el saldo de la caja que se está viendo.
          if (esCajaPersistente) await cargarFondo();
          else if (esBandejaSobres) await cargarSobres();
          else { await cargarEstado(); await cargarHistorial(); }
        } catch (err) {
          alert("Error en la transferencia: " + (err.response?.data?.error || err.message));
        }
        setGuardando(false);
      }
      function renderBandejaSobres() {
        const lista = sobresPend.sobres || [];
        const cajasDestino = localesPermitidos.filter(l => l !== "Sobres");   // 5 cajas reales (superadmin)
        const totalSel = lista.filter(s => seleccionSobres.includes(s.id)).reduce((a, s) => a + Number(s.monto_declarado), 0);
        const selStyle = { fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff" };
        const an = anulacionSobre, pv = an?.preview;
        const ddmm = (f) => { const [, m, d] = String(f || "").split("-"); return d ? `${d}/${m}` : f; };
        return (
          <div style={{ maxWidth: 760 }}>
            {an && (
              <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.5)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
                onClick={() => !an.cargando && setAnulacionSobre(null)}>
                <div style={{ background: "#fff", borderRadius: 12, padding: 22, width: 420, maxWidth: "100%", boxSizing: "border-box", boxShadow: "0 8px 40px rgba(0,0,0,0.25)" }} onClick={e => e.stopPropagation()}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: "#333" }}>Anular sobre (duplicado)</div>
                  <div style={{ fontSize: 12, color: "#888", marginTop: 2, marginBottom: 12 }}>Deja sin efecto la salida original de este sobre en la caja del local. No crea movimientos nuevos.</div>
                  <div style={{ background: "#f9f9f7", borderRadius: 8, padding: "10px 12px", fontSize: 13, color: "#333", lineHeight: 1.6, marginBottom: 12 }}>
                    <div><b>Local:</b> {an.s.local_origen}</div>
                    <div><b>Monto:</b> {fmt(Number(an.s.monto_declarado))}</div>
                    <div><b>Fecha:</b> {an.s.fecha_creacion}</div>
                    <div><b>Cargado por:</b> {an.s.usuario_crea || "—"}</div>
                    {an.s.concepto && <div><b>Concepto:</b> {an.s.concepto}</div>}
                    {pv?.salida && <div style={{ fontSize: 11, color: "#888", marginTop: 4 }}>Salida que se anula: «{pv.salida.concepto}» del {pv.salida.fecha} por {fmt(Math.abs(pv.salida.monto))}</div>}
                  </div>
                  {an.cargando && !pv && <div style={{ fontSize: 12, color: "#aaa", marginBottom: 10 }}>Buscando la salida del sobre…</div>}
                  {pv?.problema && <div style={{ fontSize: 12, color: "#c0392b", background: "#fdecea", borderRadius: 6, padding: "8px 10px", marginBottom: 10 }}>⚠️ {pv.problema} No se puede anular.</div>}
                  {pv?.salida && pv.diaCerrado && (
                    <div style={{ fontSize: 12, color: "#856404", background: "#fef9e7", border: "1px solid #f39c12", borderRadius: 6, padding: "8px 10px", marginBottom: 10 }}>
                      ⚠️ <b>El cierre del {ddmm(pv.salida.fecha)} va a cambiar:</b> ese día ya está cerrado. Al anular, su saldo esperado sube {fmt(Math.abs(pv.salida.monto))} y la diferencia del cierre baja lo mismo{pv.montoCierre !== null ? ` (el efectivo contado, ${fmt(pv.montoCierre)}, no cambia)` : ""}. Queda registrado en la auditoría.
                    </div>
                  )}
                  {pv?.salida && (
                    <>
                      <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>Motivo (obligatorio)</div>
                      <textarea rows={2} style={{ width: "100%", boxSizing: "border-box", fontSize: 13, padding: "8px 10px", borderRadius: 6, border: "1px solid #ddd", fontFamily: "inherit" }}
                        placeholder="Ej.: el local cargó el mismo sobre dos veces" value={an.motivo} onChange={e => setAnulacionSobre({ ...an, motivo: e.target.value, error: "" })} />
                    </>
                  )}
                  {an.error && <div style={{ fontSize: 12, color: "#c0392b", marginTop: 8 }}>⚠️ {an.error}</div>}
                  <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
                    <button onClick={confirmarAnulacionSobre} disabled={an.cargando || !pv?.salida || !an.motivo.trim()}
                      style={{ flex: 1, padding: 10, borderRadius: 8, border: "none", fontSize: 13, fontWeight: 600, color: "#fff", cursor: "pointer", background: (an.cargando || !pv?.salida || !an.motivo.trim()) ? "#ccc" : "#c0392b" }}>
                      {an.cargando && pv ? "Anulando…" : "Anular sobre"}
                    </button>
                    <button onClick={() => setAnulacionSobre(null)} disabled={an.cargando && !!pv}
                      style={{ padding: "10px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", fontSize: 13, color: "#555", cursor: "pointer" }}>Cancelar</button>
                  </div>
                </div>
              </div>
            )}
            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 24, marginBottom: 20 }}>
              <div style={{ fontSize: 12, color: "#888", marginBottom: 6, letterSpacing: 0.5 }}>EN TRÁNSITO · SOBRES PENDIENTES</div>
              <div style={{ fontSize: 34, fontWeight: 700, color: "#7c3aed" }}>{loadingSobres ? "..." : fmt(sobresPend.total || 0)}</div>
              <div style={{ fontSize: 12, color: "#aaa", marginTop: 4 }}>Plata que salió de los locales y todavía no se recibió en ninguna caja</div>
            </div>

            {lista.length > 0 && (
              <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 14, marginBottom: 20, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: "#555" }}>Recibir seleccionados en:</span>
                <select style={selStyle} value={cajaDestinoLote} onChange={e => setCajaDestinoLote(e.target.value)}>
                  <option value="">Caja destino…</option>
                  {cajasDestino.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
                <button onClick={recibirMultipleSobres} disabled={guardando || !seleccionSobres.length || !cajaDestinoLote}
                  style={{ fontSize: 12, fontWeight: 600, padding: "6px 14px", borderRadius: 6, border: "none", background: (guardando || !seleccionSobres.length || !cajaDestinoLote) ? "#ccc" : "#2a7a4b", color: "#fff", cursor: (guardando || !seleccionSobres.length || !cajaDestinoLote) ? "default" : "pointer" }}>
                  Recibir {seleccionSobres.length ? `${seleccionSobres.length} · ${fmt(totalSel)}` : "seleccionados"}
                </button>
              </div>
            )}

            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: "#333", marginBottom: 14 }}>📥 Sobres pendientes</div>
              {loadingSobres ? <div style={{ color: "#aaa", fontSize: 13 }}>Cargando...</div>
                : lista.length === 0 ? <div style={{ color: "#aaa", fontSize: 13 }}>No hay sobres pendientes.</div>
                : lista.map(s => {
                  const X = Number(s.monto_declarado);
                  const Y = Number(ajusteMonto);
                  const dif = (sobreAjuste === s.id && Number.isFinite(Y)) ? X - Y : 0;
                  return (
                    <div key={s.id} style={{ padding: "10px 0", borderBottom: "1px solid #f5f5f5" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                        <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                          <input type="checkbox" checked={seleccionSobres.includes(s.id)} onChange={() => toggleSelSobre(s.id)} />
                          <span>
                            <span style={{ fontSize: 13, color: "#333", fontWeight: 600 }}>{s.local_origen} · {fmt(X)}</span>
                            <span style={{ display: "block", fontSize: 11, color: "#888" }}>{s.concepto || "Sin concepto"} · {s.fecha_creacion}{s.usuario_crea ? ` · ${s.usuario_crea}` : ""}</span>
                          </span>
                        </label>
                        <div style={{ display: "flex", gap: 6, whiteSpace: "nowrap" }}>
                          <button onClick={() => abrirAjusteSobre(s)} disabled={guardando}
                            style={{ fontSize: 11, padding: "5px 10px", borderRadius: 5, border: "1px solid #7c3aed", background: sobreAjuste === s.id ? "#7c3aed" : "#fff", color: sobreAjuste === s.id ? "#fff" : "#7c3aed", cursor: "pointer" }}>Recibir (ajustar)</button>
                          <button onClick={() => rechazarSobre(s)} disabled={guardando}
                            style={{ fontSize: 11, padding: "5px 10px", borderRadius: 5, border: "1px solid #c0392b", background: "#fff", color: "#c0392b", cursor: "pointer" }}>Rechazar</button>
                          <button onClick={() => abrirAnulacionSobre(s)} disabled={guardando}
                            title="Para un sobre cargado por duplicado: deja sin efecto su salida original en la caja del local, sin crear movimientos nuevos"
                            style={{ fontSize: 11, padding: "5px 10px", borderRadius: 5, border: "1px solid #888", background: "#fff", color: "#555", cursor: "pointer" }}>Anular (duplicado)</button>
                        </div>
                      </div>
                      {sobreAjuste === s.id && (
                        <div style={{ background: "#f5f3ff", border: "1px solid #7c3aed", borderRadius: 8, padding: 12, marginTop: 8 }}>
                          <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>Caja destino</div>
                          <select style={{ ...selStyle, width: "100%", boxSizing: "border-box", marginBottom: 8 }} value={ajusteDestino} onChange={e => setAjusteDestino(e.target.value)}>
                            <option value="">Elegí caja destino…</option>
                            {cajasDestino.map(c => <option key={c} value={c}>{c}</option>)}
                          </select>
                          <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>Monto real (declarado: {fmt(X)})</div>
                          <input type="number" min="0" style={{ ...selStyle, width: "100%", boxSizing: "border-box", marginBottom: 6 }} value={ajusteMonto} onChange={e => setAjusteMonto(e.target.value)} />
                          {dif !== 0 && Number.isFinite(Y) && (
                            <div style={{ fontSize: 12, color: dif > 0 ? "#2a7a4b" : "#c0392b", marginBottom: 8 }}>
                              {dif > 0 ? `Se le devolverán ${fmt(dif)} a ${s.local_origen}` : `Se le descontarán ${fmt(Math.abs(dif))} a ${s.local_origen}`}
                            </div>
                          )}
                          <button onClick={() => recibirIndividualSobre(s)} disabled={guardando || !ajusteDestino || !(Number(ajusteMonto) >= 0) || ajusteMonto === ""}
                            style={{ width: "100%", padding: "8px", borderRadius: 6, border: "none", background: (guardando || !ajusteDestino || ajusteMonto === "") ? "#ccc" : "#2a7a4b", color: "#fff", fontSize: 12, fontWeight: 600, cursor: (guardando || !ajusteDestino || ajusteMonto === "") ? "default" : "pointer" }}>
                            Confirmar recepción
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          </div>
        );
      }
      // Conceptos autogenerados (MISMA lista que el backend) → no editables.
      const CONCEPTOS_AUTO_PREFIJOS = ["transferencia a", "transferencia desde", "pago factura", "sobre a bandeja", "sobre recibido", "sobre rechazado", "ajuste sobre", "apertura", "reapertura", "cierre", "gasto:", "anulación gasto", "adelanto sueldo:", "anulación adelanto", "pago sueldo:", "anulación pago sueldo", "pago a cuenta #", "anulación pago a cuenta #", "depósito a cuenta #", "anulación depósito a cuenta #", "retiro de cuenta #", "anulación retiro de cuenta #", "anulación pago factura #", "pago adicional #", "anulación pago adicional #"];
      const sinTildesConcepto = (c) => String(c || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();   // sin tildes, como el backend
      const esConceptoAuto = (c) => { const s = sinTildesConcepto(c); return CONCEPTOS_AUTO_PREFIJOS.some(p => s.startsWith(sinTildesConcepto(p))); };

      // Filtra movimientos por rango de fecha + palabra en el concepto (sobre la lista ya traída).
      function filtrarMovs(movs) {
        const q = movBuscar.trim().toLowerCase();
        return (movs || []).filter(m => {
          if (movDesde && (m.fecha || "") < movDesde) return false;
          if (movHasta && (m.fecha || "") > movHasta) return false;
          if (q && !String(m.concepto || "").toLowerCase().includes(q)) return false;
          return true;
        });
      }
      async function guardarConceptoMov(m, reload) {
        const nuevo = editMovTexto.trim();
        if (!nuevo) { alert("El concepto no puede estar vacío"); return; }
        try {
          await axios.patch(`${API}/api/caja/movimiento/${m.id}/concepto`, { concepto: nuevo, usuario: usuario.nombre_completo });
          setEditMovId(null); setEditMovTexto("");
          await reload();
        } catch (err) { alert("Error: " + (err.response?.data?.error || err.message)); }
      }
      // Saldo acumulado sobre TODOS los movimientos de la caja (de viejo a nuevo) y recién después se
      // filtra: la primera fila del rango arranca del saldo real, no de cero. Mismo criterio que Tesorería.
      function exportarMovimientos(movsRaw, movs, nombre) {
        // Orden por created_at (algunas cajas vienen DESC y otras ASC); a igual hora, por id.
        const asc = [...(movsRaw || [])].sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")) || (Number(a.id) || 0) - (Number(b.id) || 0));
        const saldoDe = new Map();
        let acum = 0;
        asc.forEach(m => { acum += Number(m.monto) || 0; saldoDe.set(m, Math.round(acum * 100) / 100); });
        const visibles = new Set(movs);
        const filas = asc.filter(m => visibles.has(m)).map(m => (
          { "Fecha": m.fecha || "", "Concepto": movAnulado(m) ? `${m.concepto || ""} (ANULADO: era ${Number(m.monto_anulado)}; ${m.anulado_motivo || ""})` : (m.concepto || ""), "Tipo": m.tipo || "", "Monto": Number(m.monto) || 0, "Saldo acumulado": saldoDe.get(m) }
        ));
        if (movBuscar.trim()) filas.push({ "Fecha": "", "Concepto": `Nota: filtrado por "${movBuscar.trim()}". El saldo acumulado es el de la caja completa (incluye movimientos que no se listan).`, "Tipo": "", "Monto": "", "Saldo acumulado": "" });
        exportarExcel(`movimientos_${nombre}.xlsx`, [{ name: "Movimientos", data: filas }]);
      }
      // Bloque compartido por TODAS las cajas: filtros (fecha/palabra) + export + lista con editar (solo manuales).
      function renderMovimientos(movsRaw, reload) {
        const movs = filtrarMovs(movsRaw);
        const inp = { fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", background: "#fff" };
        return (
          <>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
              <span style={{ fontSize: 11, color: "#888" }}>Desde</span>
              <input type="date" style={inp} value={movDesde} onChange={e => setMovDesde(e.target.value)} />
              <span style={{ fontSize: 11, color: "#888" }}>Hasta</span>
              <input type="date" style={inp} value={movHasta} onChange={e => setMovHasta(e.target.value)} />
              <AtajosFecha desde={movDesde} hasta={movHasta} setDesde={setMovDesde} setHasta={setMovHasta} />
              <input style={{ ...inp, flex: 1, minWidth: 140 }} placeholder="Buscar en el concepto…" value={movBuscar} onChange={e => setMovBuscar(e.target.value)} />
              {(movDesde || movHasta || movBuscar) && <button style={{ ...inp, cursor: "pointer", color: "#c0392b", borderColor: "#c0392b" }} onClick={() => { setMovDesde(""); setMovHasta(""); setMovBuscar(""); }}>✕ Limpiar</button>}
              {movs.length > 0 && <button style={{ ...inp, cursor: "pointer", background: "#2a7a4b", color: "#fff", border: "none", fontWeight: 600 }} onClick={() => exportarMovimientos(movsRaw, movs, localSeleccionado.toLowerCase().replace(/[.\s]/g, ""))}>📊 Excel</button>}
            </div>
            {movs.length === 0 ? <div style={{ color: "#aaa", fontSize: 13 }}>No hay movimientos para el filtro.</div>
              : movs.map(m => {
                const monto = Number(m.monto);
                const auto = esConceptoAuto(m.concepto);
                const editando = editMovId === m.id;
                return (
                  <div key={m.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "9px 0", borderBottom: "1px solid #f5f5f5", gap: 8 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      {editando ? (
                        <div style={{ display: "flex", gap: 6 }}>
                          <input style={{ ...inp, flex: 1 }} value={editMovTexto} onChange={e => setEditMovTexto(e.target.value)} onKeyDown={e => { if (e.key === "Enter") guardarConceptoMov(m, reload); if (e.key === "Escape") setEditMovId(null); }} autoFocus />
                          <button style={{ ...inp, cursor: "pointer", background: "#2a7a4b", color: "#fff", border: "none" }} onClick={() => guardarConceptoMov(m, reload)}>✓</button>
                          <button style={{ ...inp, cursor: "pointer" }} onClick={() => setEditMovId(null)}>✕</button>
                        </div>
                      ) : (
                        <div style={{ fontSize: 13, color: "#333", fontWeight: 500, display: "flex", alignItems: "center", gap: 6 }}>
                          {m.concepto || (monto >= 0 ? "Reposición" : "Gasto")}
                          {auto
                            ? <span title="Movimiento automático, no editable" style={{ fontSize: 11, color: "#ccc" }}>🔒</span>
                            : <span title="Editar concepto" style={{ fontSize: 12, color: "#7c3aed", cursor: "pointer" }} onClick={() => { setEditMovId(m.id); setEditMovTexto(m.concepto || ""); }}>✎</span>}
                        </div>
                      )}
                      <div style={{ fontSize: 11, color: "#aaa" }}>{m.fecha}</div>
                      {movAnulado(m) && <MotivoAnulacionMov m={m} />}
                    </div>
                    {movAnulado(m)
                      ? <span style={{ fontSize: 14, color: "#999", textDecoration: "line-through", whiteSpace: "nowrap" }}>{Number(m.monto_anulado) >= 0 ? "+" : "−"}{fmt(Math.abs(m.monto_anulado))}</span>
                      : <span style={{ fontSize: 14, fontWeight: 600, color: monto >= 0 ? "#2a7a4b" : "#c0392b", whiteSpace: "nowrap" }}>{monto >= 0 ? "+" : "−"}{fmt(Math.abs(monto))}</span>}
                  </div>
                );
              })}
          </>
        );
      }

      function renderFondoFijo() {
        const saldo = fondo?.saldo || 0;
        const movs = fondo?.movimientos || [];
        return (
          <div style={{ maxWidth: 720 }}>
            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 24, marginBottom: 20 }}>
             <div style={{ fontSize: 12, color: "#888", marginBottom: 6, letterSpacing: 0.5 }}>SALDO ACTUAL · {localSeleccionado.toUpperCase()}</div>
              <div style={{ fontSize: 34, fontWeight: 700, color: saldo < 0 ? "#c0392b" : "#F68B32" }}>{loadingFondo ? "..." : fmt(saldo)}</div>
              <div style={{ fontSize: 12, color: "#aaa", marginTop: 4 }}>El saldo se mantiene día a día · {localSeleccionado === "Administración" ? "caja Administración (persistente)" : "fondo fijo del local"}</div>
            </div>

            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20, marginBottom: 20 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: "#333", marginBottom: 14 }}>➕ Registrar movimiento</div>
              <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
                {["salida", "entrada"].map(t => (
                  <button key={t} onClick={() => setFondoMov(f => ({ ...f, tipo: t }))}
                    style={{ flex: 1, padding: 9, borderRadius: 8, border: "1px solid", cursor: "pointer", fontSize: 13, fontWeight: 600,
                      borderColor: fondoMov.tipo === t ? (t === "salida" ? "#c0392b" : "#2a7a4b") : "#ddd",
                      background: fondoMov.tipo === t ? (t === "salida" ? "#fdecea" : "#eaf6ef") : "#fff",
                      color: fondoMov.tipo === t ? (t === "salida" ? "#c0392b" : "#2a7a4b") : "#777" }}>
                    {t === "salida" ? "↓ Gasto / salida" : "↑ Reposición / entrada"}
                  </button>
                ))}
              </div>
              <input type="text" placeholder="Concepto (ej: compra de servilletas)" value={fondoMov.concepto}
                onChange={e => setFondoMov(f => ({ ...f, concepto: e.target.value }))}
                style={{ fontSize: 14, padding: "9px 12px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 10 }} />
              <input type="number" placeholder="$0" value={fondoMov.monto}
                onChange={e => setFondoMov(f => ({ ...f, monto: e.target.value }))}
                style={{ fontSize: 14, padding: "9px 12px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 12 }} />
              <button onClick={registrarMovimientoFondo} disabled={guardando || !fondoMov.concepto || !fondoMov.monto}
                style={{ width: "100%", padding: 10, borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer", opacity: (guardando || !fondoMov.concepto || !fondoMov.monto) ? 0.5 : 1 }}>
                {guardando ? "Guardando..." : "Registrar movimiento"}
              </button>
            </div>

            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: "#333", marginBottom: 14 }}>📒 Movimientos</div>
              {loadingFondo ? <div style={{ color: "#aaa", fontSize: 13 }}>Cargando...</div>
                : renderMovimientos(movs, cargarFondo)}
            </div>
          </div>
        );
      }

      return (
        <div style={{ fontFamily: "system-ui, sans-serif", minHeight: "100vh", background: "#f7f7f5" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 24px", background: "#fff", borderBottom: "1px solid #eee" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <button style={{ fontSize: 12, padding: "6px 12px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer", color: "#555" }} onClick={onVolver}>← Volver</button>
              <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>💰 Caja</h2>
              {puedeTransferir && (
                <button onClick={() => setMostrarTransferir(m => !m)}
                  style={{ fontSize: 12, fontWeight: 600, padding: "6px 12px", borderRadius: 6, border: "1px solid #7c3aed", cursor: "pointer", background: mostrarTransferir ? "#7c3aed" : "#fff", color: mostrarTransferir ? "#fff" : "#7c3aed" }}>
                  🔄 Transferir
                </button>
              )}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              {localesPermitidos.length > 1 && localesPermitidos.map(l => (
                <button key={l} onClick={() => setLocalSeleccionado(l)}
                  style={{ fontSize: 12, padding: "6px 14px", borderRadius: 6, border: "1px solid", cursor: "pointer",
                    borderColor: localSeleccionado === l ? "#F68B32" : "#ddd", background: localSeleccionado === l ? "#F68B32" : "#fff",
                    color: localSeleccionado === l ? "#fff" : "#555", fontWeight: localSeleccionado === l ? 600 : 400 }}>
                    📍 {l}
                  </button>
                ))}
              </div>
            </div>
            <div style={{ padding: 24 }}>
              {puedeTransferir && mostrarTransferir && (() => {
                const cajasTransf = localesPermitidos;   // admin: sin Administración; superadmin: todas
                const puedeConfirmar = transf.origen && transf.destino && transf.origen !== transf.destino && Number(transf.monto) > 0 && transf.concepto.trim();
                const selStyle = { fontSize: 13, padding: "8px 12px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", background: "#fff" };
                return (
                  <div style={{ background: "#fff", border: "1px solid #7c3aed", borderRadius: 10, padding: 20, marginBottom: 20, maxWidth: 480 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: "#7c3aed", marginBottom: 14 }}>🔄 Transferir entre cajas</div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>Desde</div>
                    <select style={{ ...selStyle, marginBottom: 10 }} value={transf.origen} onChange={e => setTransf(t => ({ ...t, origen: e.target.value }))}>
                      <option value="">Elegí caja origen…</option>
                      {cajasTransf.map(l => <option key={l} value={l}>{l}</option>)}
                    </select>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>Hacia</div>
                    <select style={{ ...selStyle, marginBottom: 10 }} value={transf.destino} onChange={e => setTransf(t => ({ ...t, destino: e.target.value }))}>
                      <option value="">Elegí caja destino…</option>
                      {cajasTransf.filter(l => l !== transf.origen).map(l => <option key={l} value={l}>{l}</option>)}
                    </select>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>Monto</div>
                    <input type="number" min="0" placeholder="$0" style={{ ...selStyle, marginBottom: 10 }} value={transf.monto} onChange={e => setTransf(t => ({ ...t, monto: e.target.value }))} />
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 4 }}>Concepto (obligatorio)</div>
                    <input type="text" placeholder="ej: reposición de fondo" style={{ ...selStyle, marginBottom: 6 }} value={transf.concepto} onChange={e => setTransf(t => ({ ...t, concepto: e.target.value }))} />
                    {puedeConfirmar && <div style={{ fontSize: 12, color: "#555", margin: "6px 0 12px" }}>Vas a transferir <b>{fmt(Number(transf.monto))}</b> de <b>{transf.origen}</b> a <b>{transf.destino}</b>.</div>}
                    <button onClick={registrarTransferencia} disabled={guardando || !puedeConfirmar}
                      style={{ width: "100%", padding: 10, borderRadius: 8, border: "none", background: (guardando || !puedeConfirmar) ? "#ccc" : "#7c3aed", color: "#fff", fontSize: 13, fontWeight: 600, cursor: (guardando || !puedeConfirmar) ? "default" : "pointer", marginTop: 6 }}>
                      {guardando ? "Transfiriendo…" : "Transferir"}
                    </button>
                  </div>
                );
              })()}
              {esBandejaSobres ? renderBandejaSobres() : esCajaPersistente ? renderFondoFijo() : loadingCaja ? <div style={{ color: "#aaa", fontSize: 13 }}>Cargando caja...</div>
              : !estadoCaja?.apertura ? (
                <div style={{ maxWidth: 400 }}>
                  <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 24 }}>
                    <div style={{ fontSize: 15, fontWeight: 600, color: "#333", marginBottom: 16 }}>🔓 Apertura de caja — {localSeleccionado}</div>
                    <div style={{ fontSize: 12, color: "#888", marginBottom: 8 }}>EFECTIVO INICIAL EN CAJA</div>
                  <input type="number" style={{ fontSize: 14, padding: "8px 12px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 12 }}
                    placeholder="$0" value={montoApertura} onChange={e => setMontoApertura(e.target.value)} />
                  <button style={{ width: "100%", padding: 10, borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer" }}
                    onClick={abrirCaja} disabled={guardando}>{guardando ? "Abriendo..." : "Abrir caja"}</button>
                </div>
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 }}>
                  <div style={{ fontSize: 14, fontWeight: 600, color: "#333", marginBottom: 14 }}>📊 Ventas del día — {localSeleccionado}</div>
                  {MEDIOS_PAGO.map(medio => {
                    const pedidos = ventasPorMedio[medio] || [];
                    if (pedidos.length === 0) return null;
                    return (
                      <div key={medio} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "8px 0", borderBottom: "1px solid #f5f5f5" }}>
                        <div><div style={{ fontSize: 13, color: "#333", fontWeight: 500 }}>{medio}</div><div style={{ fontSize: 11, color: "#aaa" }}>{pedidos.length} pedido{pedidos.length > 1 ? "s" : ""}</div></div>
                        <span style={{ fontSize: 14, fontWeight: 600, color: "#F68B32" }}>{fmt(sumar(pedidos))}</span>
                      </div>
                    );
                  })}
                  {localSeleccionado === "Administración" ? <div style={{ fontSize: 12, color: "#888", padding: "12px 0", fontStyle: "italic" }}>Esta caja solo registra movimientos manuales.</div> : ventasLocal.length === 0 && <div style={{ fontSize: 12, color: "#aaa" }}>Sin ventas registradas</div>}
                  <div style={{ borderTop: "2px solid #eee", marginTop: 10, paddingTop: 10, display: "flex", justifyContent: "space-between" }}>
                    <span style={{ fontSize: 14, fontWeight: 600 }}>Total ventas</span>
                    <span style={{ fontSize: 16, fontWeight: 700, color: "#F68B32" }}>{fmt(totalVentas)}</span>
                  </div>
                </div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 }}>
                  <div style={{ fontSize: 14, fontWeight: 600, color: "#333", marginBottom: 14 }}>
                    🏦 Estado de caja {cerrada && <span style={{ fontSize: 11, background: "#c0392b", color: "#fff", padding: "2px 8px", borderRadius: 4, marginLeft: 8 }}>CERRADA</span>}
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid #f5f5f5" }}><span style={{ fontSize: 13, color: "#666" }}>Monto inicial</span><span style={{ fontSize: 13, fontWeight: 500 }}>{fmt(montoInicial)}</span></div>
                  {localSeleccionado !== "Administración" && <div style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid #f5f5f5" }}><span style={{ fontSize: 13, color: "#666" }}>Ventas efectivo</span><span style={{ fontSize: 13, fontWeight: 500 }}>{fmt(totalEfectivo)}</span></div>}
                  {ajustes.map((a, i) => movAnulado(a) ? (
                    <div key={i} style={{ padding: "6px 0", borderBottom: "1px solid #f5f5f5" }}>
                      <div style={{ display: "flex", justifyContent: "space-between" }}>
                        <span style={{ fontSize: 12, color: "#999", textDecoration: "line-through" }}>{Number(a.monto_anulado) >= 0 ? "↑" : "↓"} {a.concepto}</span>
                        <span style={{ fontSize: 12, color: "#999", textDecoration: "line-through" }}>{fmt(Math.abs(a.monto_anulado))}</span>
                      </div>
                      <MotivoAnulacionMov m={a} />
                    </div>
                  ) : (
                    <div key={i} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", borderBottom: "1px solid #f5f5f5" }}>
                      <span style={{ fontSize: 12, color: Number(a.monto) >= 0 ? "#F68B32" : "#c0392b" }}>{Number(a.monto) >= 0 ? "↑" : "↓"} {a.concepto}</span>
                      <span style={{ fontSize: 12, fontWeight: 500, color: Number(a.monto) >= 0 ? "#F68B32" : "#c0392b" }}>{fmt(Math.abs(a.monto))}</span>
                    </div>
                  ))}
                  <div style={{ display: "flex", justifyContent: "space-between", padding: "10px 0 6px", borderTop: "2px solid #eee", marginTop: 4 }}>
                    <span style={{ fontSize: 14, fontWeight: 600 }}>Saldo esperado</span>
                    <span style={{ fontSize: 16, fontWeight: 700, color: "#F68B32" }}>{fmt(saldoEsperado)}</span>
                  </div>
                 {cerrada && estadoCaja.apertura.monto_cierre !== null && (
                    <div style={{ background: "#f9f9f7", borderRadius: 8, padding: 12, marginTop: 10 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}><span style={{ fontSize: 13, color: "#666" }}>Efectivo contado al cierre</span><span style={{ fontSize: 13, fontWeight: 600 }}>{fmt(estadoCaja.apertura.monto_cierre)}</span></div>
                      <div style={{ display: "flex", justifyContent: "space-between" }}><span style={{ fontSize: 13, color: "#666" }}>Diferencia</span><span style={{ fontSize: 13, fontWeight: 600, color: (estadoCaja.apertura.monto_cierre - saldoEsperado) >= 0 ? "#F68B32" : "#c0392b" }}>{fmt(estadoCaja.apertura.monto_cierre - saldoEsperado)}</span></div>
                    </div>
                  )}
                  {cerrada && (
                    <div style={{ marginTop: 14, padding: "12px 0", borderTop: "1px solid #eee" }}>
                      <div style={{ fontSize: 12, color: "#888", marginBottom: 8 }}>¿Necesitás abrir la caja de nuevo hoy?</div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <input type="number" style={{ fontSize: 13, padding: "7px 10px", borderRadius: 6, border: "1px solid #ddd", flex: 1 }} placeholder="Monto inicial $0" value={montoApertura} onChange={e => setMontoApertura(e.target.value)} />
                        <button style={{ padding: "7px 14px", borderRadius: 6, border: "none", background: "#F68B32", color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer" }}
                          onClick={async () => {
                            setGuardando(true);
                            try {
                              await axios.post(`${API}/api/caja/reabrir`, { local: localSeleccionado, fecha: HOY_CAJA, montoInicial: Number(montoApertura) || 0, usuario: usuario.nombre_completo });
                              setMontoApertura("");
                              await cargarEstado();
                            } catch (err) { alert("Error al reabrir la caja: " + err.message); }
                            setGuardando(false);
                          }}
                          disabled={guardando}>
                          🔓 Abrir nuevo día
                        </button>
                      </div>
                    </div>
                  )}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>📋 Movimientos del día</div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {!cerrada && <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #F68B32", background: "none", color: "#F68B32", cursor: "pointer" }} onClick={() => setMostrarAjuste(m => !m)}>+ Ajuste</button>}
                      {!cerrada && localSeleccionado !== "Administración" && <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #7c3aed", background: "none", color: "#7c3aed", cursor: "pointer" }} onClick={() => setMostrarSobre(m => !m)}>💼 Sobre</button>}
                    </div>
                  </div>
                  {mostrarSobre && !cerrada && localSeleccionado !== "Administración" && (
                    <div style={{ background: "#f5f3ff", border: "1px solid #7c3aed", borderRadius: 8, padding: 12, marginBottom: 12 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: "#7c3aed", marginBottom: 8 }}>💼 Enviar sobre a la bandeja</div>
                      <input style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 6 }} placeholder="Concepto (opcional)" value={sobre.concepto} onChange={e => setSobre(s => ({...s, concepto: e.target.value}))} />
                      <input type="number" style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 8 }} placeholder="Monto" value={sobre.monto} onChange={e => setSobre(s => ({...s, monto: e.target.value}))} />
                      <button style={{ width: "100%", padding: "7px", borderRadius: 6, border: "none", background: "#7c3aed", color: "#fff", fontSize: 12, cursor: "pointer" }} onClick={registrarSobre} disabled={guardando}>Registrar sobre</button>
                    </div>
                  )}
                  {mostrarAjuste && !cerrada && (
                    <div style={{ background: "#f9f9f7", borderRadius: 8, padding: 12, marginBottom: 12 }}>
                      <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                        <button onClick={() => setAjuste(a => ({...a, tipo: "entrada"}))} style={{ flex: 1, padding: "6px", borderRadius: 6, border: "1px solid", cursor: "pointer", fontSize: 12, borderColor: ajuste.tipo === "entrada" ? "#F68B32" : "#ddd", background: ajuste.tipo === "entrada" ? "#eaf3de" : "#fff", color: ajuste.tipo === "entrada" ? "#F68B32" : "#555" }}>↑ Entrada</button>
                        <button onClick={() => setAjuste(a => ({...a, tipo: "salida"}))} style={{ flex: 1, padding: "6px", borderRadius: 6, border: "1px solid", cursor: "pointer", fontSize: 12, borderColor: ajuste.tipo === "salida" ? "#c0392b" : "#ddd", background: ajuste.tipo === "salida" ? "#fdecea" : "#fff", color: ajuste.tipo === "salida" ? "#c0392b" : "#555" }}>↓ Salida</button>
                      </div>
                      <input style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 6 }} placeholder="Concepto" value={ajuste.concepto} onChange={e => setAjuste(a => ({...a, concepto: e.target.value}))} />
                      <input type="number" style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 8 }} placeholder="Monto" value={ajuste.monto} onChange={e => setAjuste(a => ({...a, monto: e.target.value}))} />
                      <button style={{ width: "100%", padding: "7px", borderRadius: 6, border: "none", background: "#333", color: "#fff", fontSize: 12, cursor: "pointer" }} onClick={registrarAjuste} disabled={guardando}>Registrar ajuste</button>
                    </div>
                  )}
                  {renderMovimientos(estadoCaja?.movimientos || [], cargarEstado)}
                </div>
                 {!cerrada && localSeleccionado !== "Administración" && (
                  <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: "#333", marginBottom: 14 }}>🔒 Cerrar caja</div>
                    <div style={{ fontSize: 12, color: "#888", marginBottom: 6 }}>Saldo esperado: <strong>{fmt(saldoEsperado)}</strong></div>
                    <div style={{ fontSize: 12, color: "#888", marginBottom: 8 }}>EFECTIVO CONTADO AL CIERRE</div>
                    <input type="number" style={{ fontSize: 14, padding: "8px 12px", borderRadius: 6, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginBottom: 10 }} placeholder="$0" value={montoCierre} onChange={e => setMontoCierre(e.target.value)} />
                    {montoCierre && <div style={{ background: "#f9f9f7", borderRadius: 6, padding: "8px 12px", marginBottom: 10, fontSize: 12 }}>Diferencia: <strong style={{ color: (Number(montoCierre) - saldoEsperado) >= 0 ? "#F68B32" : "#c0392b" }}>{fmt(Number(montoCierre) - saldoEsperado)}</strong></div>}
                    <button style={{ width: "100%", padding: 10, borderRadius: 8, border: "none", background: "#c0392b", color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer" }} onClick={cerrarCaja} disabled={guardando || !montoCierre}>{guardando ? "Cerrando..." : "Cerrar caja y emitir informe de ventas"}</button>
                  </div>
                )}
                <div style={{ gridColumn: "span 2", marginTop: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12, flexWrap: "wrap" }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>📅 Historial de cierres</div>
                    <input type="date" style={{ fontSize: 12, padding: "5px 8px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}
                      value={filtroHistorial} onChange={e => setFiltroHistorial(e.target.value)} />
                    {filtroHistorial && <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer", color: "#888" }} onClick={() => setFiltroHistorial("")}>✕ Limpiar</button>}
                    {historial.length > 0 && (
                      <div style={{ display: "flex", gap: 8, marginLeft: "auto" }}>
                        <button style={btnExportar("#F68B32")} onClick={() => {
                          const histFiltrado = historial.filter(h => !filtroHistorial || h.apertura.fecha === filtroHistorial);
                          const resumen = histFiltrado.map(h => {
                            const a = h.apertura;
                            const ajustesH = h.movimientos.filter(m => m.tipo === "entrada" || m.tipo === "salida");
                            const totalAjustesH = ajustesH.reduce((acc, m) => acc + Number(m.monto), 0);
                            const saldoEsperadoH = Number(a.monto_inicial) + cajaFinalizados.filter(p => p.local === localSeleccionado && p.estado !== "Anulado" && p.fechaDisplay === a.fecha && EFECTIVO_CAJA.includes(p.medioPago)).reduce((acc, p) => acc + p.totalNum, 0) + totalAjustesH;
                            const diferencia = a.monto_cierre !== null ? Number(a.monto_cierre) - saldoEsperadoH : null;
                            return { "Fecha": a.fecha, "Monto inicial": Number(a.monto_inicial), "Total ajustes": totalAjustesH, "Saldo esperado": saldoEsperadoH, "Monto cierre": a.monto_cierre !== null ? Number(a.monto_cierre) : "", "Diferencia": diferencia !== null ? diferencia : "", "Estado": a.cerrada ? "Cerrada" : "Sin cerrar" };
                          });
                          const movimientosDetalle = [];
                          histFiltrado.forEach(h => { h.movimientos.forEach(m => { movimientosDetalle.push({ "Fecha": h.apertura.fecha, "Hora": new Date(m.created_at).toLocaleTimeString("es-AR"), "Tipo": m.tipo, "Concepto": movAnulado(m) ? `${m.concepto} (ANULADO: era ${Number(m.monto_anulado)}; ${m.anulado_motivo || ""})` : m.concepto, "Monto": Number(m.monto) }); }); });
                          exportarExcel(`caja_${localSeleccionado}_${filtroHistorial || "todas"}.xlsx`, [{ name: "Resumen por día", data: resumen }, { name: "Movimientos detalle", data: movimientosDetalle }]);
                        }}>📊 Excel</button>
                        <button style={btnExportar("#c0392b")} onClick={() => {
                          const histFiltrado = historial.filter(h => !filtroHistorial || h.apertura.fecha === filtroHistorial);
                          const filas = histFiltrado.map(h => {
                            const a = h.apertura;
                            const ajustesH = h.movimientos.filter(m => m.tipo === "entrada" || m.tipo === "salida");
                            const totalAjustesH = ajustesH.reduce((acc, m) => acc + Number(m.monto), 0);
                            const saldoEsperadoH = Number(a.monto_inicial) + cajaFinalizados.filter(p => p.local === localSeleccionado && p.estado !== "Anulado" && p.fechaDisplay === a.fecha && EFECTIVO_CAJA.includes(p.medioPago)).reduce((acc, p) => acc + p.totalNum, 0) + totalAjustesH;
                            const diferencia = a.monto_cierre !== null ? Number(a.monto_cierre) - saldoEsperadoH : null;
                            return [a.fecha, fmt(a.monto_inicial), fmt(totalAjustesH), fmt(saldoEsperadoH), a.monto_cierre !== null ? fmt(a.monto_cierre) : "—", diferencia !== null ? fmt(diferencia) : "—", a.cerrada ? "Cerrada" : "Sin cerrar"];
                          });
                          exportarPDF(`caja_${localSeleccionado}_${filtroHistorial || "todas"}.pdf`, `Historial de Caja — ${localSeleccionado}`, ["Fecha", "Inicial", "Ajustes", "Esperado", "Contado", "Diferencia", "Estado"], filas, null, filtroHistorial ? `Fecha: ${filtroHistorial}` : "Todas las fechas");
                        }}>📄 PDF</button>
                      </div>
                    )}
                  </div>
                  {loadingHistorial ? <div style={{ fontSize: 12, color: "#aaa" }}>Cargando historial...</div>
                  : historial.length === 0 ? <div style={{ fontSize: 12, color: "#aaa" }}>Sin cierres anteriores</div>
                  : historial.filter(h => !filtroHistorial || h.apertura.fecha === filtroHistorial).map(h => {
                    const a = h.apertura;
                    const movs = h.movimientos;
                    const ajustesH = movs.filter(m => m.tipo === "entrada" || m.tipo === "salida");
                    const totalAjustesH = ajustesH.reduce((acc, m) => acc + Number(m.monto), 0);
                    const saldoEsperadoH = Number(a.monto_inicial) + cajaFinalizados.filter(p => p.local === localSeleccionado && p.estado !== "Anulado" && p.fechaDisplay === a.fecha && EFECTIVO_CAJA.includes(p.medioPago)).reduce((acc, p) => acc + p.totalNum, 0) + totalAjustesH;
                    const diferencia = a.monto_cierre !== null ? Number(a.monto_cierre) - saldoEsperadoH : null;
                    const abierto = diaExpandido === a.id;
                    const fechaLabel = new Date(a.fecha + "T12:00:00").toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" });
                    return (
                      <div key={a.id} style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, marginBottom: 8, overflow: "hidden" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", cursor: "pointer", background: abierto ? "#f9f9f7" : "#fff" }}
                          onClick={() => setDiaExpandido(abierto ? null : a.id)}>
                          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
                            <span style={{ fontSize: 13, fontWeight: 600, color: "#333", textTransform: "capitalize" }}>{fechaLabel}</span>
                            {a.cerrada ? <span style={{ fontSize: 11, background: "#eaf3de", color: "#F68B32", padding: "2px 8px", borderRadius: 4, fontWeight: 600 }}>✓ Cerrada</span>
                              : <span style={{ fontSize: 11, background: "#fef9e7", color: "#856404", padding: "2px 8px", borderRadius: 4, fontWeight: 600 }}>Sin cerrar</span>}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
                            {diferencia !== null && <span style={{ fontSize: 12, color: diferencia >= 0 ? "#F68B32" : "#c0392b", fontWeight: 600 }}>{diferencia >= 0 ? "+" : ""}{fmt(diferencia)} diferencia</span>}
                            <span style={{ fontSize: 14, fontWeight: 700, color: "#F68B32" }}>{fmt(a.monto_cierre || saldoEsperadoH)}</span>
                            <span style={{ fontSize: 11, color: "#aaa" }}>{abierto ? "▲" : "▼"}</span>
                          </div>
                        </div>
                        {abierto && (
                          <div style={{ padding: "12px 16px", borderTop: "1px solid #eee", background: "#fafaf8" }}>
                            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 12, marginBottom: 14 }}>
                              <div><div style={{ fontSize: 10, color: "#aaa", textTransform: "uppercase", fontWeight: 600, marginBottom: 2 }}>Monto inicial</div><div style={{ fontSize: 13, fontWeight: 600 }}>{fmt(a.monto_inicial)}</div></div>
                              <div><div style={{ fontSize: 10, color: "#aaa", textTransform: "uppercase", fontWeight: 600, marginBottom: 2 }}>Saldo esperado</div><div style={{ fontSize: 13, fontWeight: 600 }}>{fmt(saldoEsperadoH)}</div></div>
                              {a.monto_cierre !== null && <>
                                <div><div style={{ fontSize: 10, color: "#aaa", textTransform: "uppercase", fontWeight: 600, marginBottom: 2 }}>Efectivo contado</div><div style={{ fontSize: 13, fontWeight: 600 }}>{fmt(a.monto_cierre)}</div></div>
                                <div><div style={{ fontSize: 10, color: "#aaa", textTransform: "uppercase", fontWeight: 600, marginBottom: 2 }}>Diferencia</div><div style={{ fontSize: 13, fontWeight: 600, color: diferencia >= 0 ? "#F68B32" : "#c0392b" }}>{diferencia >= 0 ? "+" : ""}{fmt(diferencia)}</div></div>
                              </>}
                            </div>
                            {movs.length > 0 && (
                              <div>
                                {!a.cerrada && (
                              <div style={{ marginBottom: 12, background: "#fef9e7", border: "1px solid #f39c12", borderRadius: 8, padding: 12 }}>
                                <div style={{ fontSize: 12, color: "#856404", marginBottom: 8 }}>⚠️ Este día quedó sin cerrar. Podés cerrarlo ahora.</div>
                                <button style={{ fontSize: 12, padding: "6px 14px", borderRadius: 6, border: "none", background: "#f39c12", color: "#fff", cursor: "pointer", fontWeight: 600 }}
                                  onClick={async () => {
                                    if (!window.confirm(`¿Cerrar la caja del ${a.fecha}?`)) return;
                                    await axios.post(`${API}/api/caja/cerrar-historico`, { local: localSeleccionado, fecha: a.fecha, usuario: usuario.nombre_completo });
                                    await cargarHistorial();
                                  }}>
                                  🔒 Cerrar este día
                                </button>
                              </div>
                            )}
                                {a.cerrada && (
                              <button style={{ marginTop: 12, fontSize: 12, padding: "7px 14px", borderRadius: 6, border: "1px solid #c0392b", background: "#fff", color: "#c0392b", cursor: "pointer", fontWeight: 500 }}
                                onClick={() => {
                                  const ventasDelDia = cajaFinalizados.filter(p => p.local === localSeleccionado && p.estado !== "Anulado" && p.fechaDisplay === a.fecha);
                                  const ventasPorMedioPDF = {};
                                  MEDIOS_PAGO.forEach(m => { ventasPorMedioPDF[m] = ventasDelDia.filter(p => p.medioPago === m).reduce((acc, p) => acc + p.totalNum, 0); });
                                  generarPDFCierre(localSeleccionado, a.fecha, a.monto_inicial, ventasPorMedioPDF, ajustesH, saldoEsperadoH, a.monto_cierre);
                                }}>
                                📄 Descargar PDF Cierre Z
      
                            
                              </button>
                            )}
                                <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>Movimientos</div>
                                {movs.map((m, i) => movAnulado(m) ? (
                                  <div key={i} style={{ padding: "5px 0", borderBottom: "1px solid #f0f0ee", fontSize: 12 }}>
                                    <div style={{ display: "flex", justifyContent: "space-between" }}>
                                      <div><span style={{ color: "#999", textDecoration: "line-through" }}>{m.concepto}</span><span style={{ fontSize: 11, color: "#aaa", marginLeft: 8 }}>{new Date(m.created_at).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" })}</span></div>
                                      <span style={{ color: "#999", textDecoration: "line-through" }}>{m.tipo === "salida" ? "-" : "+"}{fmt(Math.abs(m.monto_anulado))}</span>
                                    </div>
                                    <MotivoAnulacionMov m={m} />
                                  </div>
                                ) : (
                                  <div key={i} style={{ display: "flex", justifyContent: "space-between", padding: "5px 0", borderBottom: "1px solid #f0f0ee", fontSize: 12 }}>
                                    <div><span style={{ color: "#555" }}>{m.concepto}</span><span style={{ fontSize: 11, color: "#aaa", marginLeft: 8 }}>{new Date(m.created_at).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" })}</span></div>
                                    <span style={{ fontWeight: 600, color: m.tipo === "salida" ? "#c0392b" : "#F68B32" }}>{m.tipo === "salida" ? "-" : "+"}{fmt(Math.abs(m.monto))}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      );
    }

    // ─── COMPRAS — ABM PROVEEDORES ───────────────────────────────────────
    // Admin + superadmin. Estilo Usuarios.jsx: lista + modal crear/editar. Soft delete.
    const CONDICIONES_IVA_OPCIONES = [
      { value: "RI", label: "Responsable Inscripto" },
      { value: "Monotributo", label: "Monotributo" },
      { value: "Exento", label: "Exento" },
      { value: "CF", label: "Consumidor Final" },
    ];
    const labelCondicionIva = (v) => CONDICIONES_IVA_OPCIONES.find(o => o.value === v)?.label || v || "—";
    const PROVEEDOR_FORM_VACIO = { razon_social: "", cuit: "", condicion_iva: "", email: "", telefono: "" };

    function VistaProveedores({ onVolver }) {
      const [proveedores, setProveedores] = useState([]);
      const [loading, setLoading] = useState(true);
      const [modal, setModal] = useState(null);          // null | "nuevo" | "editar"
      const [editandoId, setEditandoId] = useState(null);
      const [form, setForm] = useState(PROVEEDOR_FORM_VACIO);
      const [guardando, setGuardando] = useState(false);
      const [mensaje, setMensaje] = useState(null);
      const [q, setQ] = useState("");
      const [filtroCondicion, setFiltroCondicion] = useState("");   // "" | valor | "__sin__"
      const [filtroEstado, setFiltroEstado] = useState("activos");  // activos | inactivos | todos

      async function cargar() {
        setLoading(true);
        try { const res = await axios.get(`${API}/api/compras/proveedores`, { params: { incluirInactivos: "1" } }); setProveedores(res.data); }
        catch (err) { setMensaje({ texto: err.response?.data?.error || "Error cargando proveedores", tipo: "error" }); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, []);

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3000); }
      function abrirNuevo() { setForm(PROVEEDOR_FORM_VACIO); setEditandoId(null); setModal("nuevo"); }
      function abrirEditar(p) {
        setForm({ razon_social: p.razon_social || "", cuit: p.cuit || "", condicion_iva: p.condicion_iva || "", email: p.email || "", telefono: p.telefono || "" });
        setEditandoId(p.id); setModal("editar");
      }
      const setCampo = (k, v) => setForm(f => ({ ...f, [k]: v }));

      async function guardar() {
        if (!form.razon_social.trim()) { mostrarMensaje("La razón social es obligatoria", "error"); return; }
        setGuardando(true);
        const enviar = async (confirmar) => {
          const body = { ...form, ...(confirmar ? { confirmar: true } : {}) };
          if (modal === "editar") await axios.patch(`${API}/api/compras/proveedores/${editandoId}`, body);
          else await axios.post(`${API}/api/compras/proveedores`, body);
        };
        try {
          try {
            await enviar(false);
          } catch (err) {
            // Aviso de razón social duplicada (sin CUIT): confirmar y reintentar. El CUIT duplicado NO se puede confirmar (bloqueo).
            if (err.response?.status === 409 && err.response?.data?.requiereConfirmacion && window.confirm(err.response.data.error)) {
              await enviar(true);
            } else { throw err; }
          }
          await cargar();
          setModal(null); setForm(PROVEEDOR_FORM_VACIO); setEditandoId(null);
          mostrarMensaje(modal === "editar" ? "Proveedor actualizado" : "Proveedor creado");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando", "error"); }
        setGuardando(false);
      }

      async function eliminar(p) {
        if (!window.confirm(`¿Eliminar el proveedor "${p.razon_social}"?`)) return;
        try { await axios.delete(`${API}/api/compras/proveedores/${p.id}`); await cargar(); mostrarMensaje("Proveedor eliminado"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error eliminando", "error"); }
      }

      const inputStyle = { width: "100%", boxSizing: "border-box", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", marginTop: 4 };
      const lbl = { fontSize: 12, color: "#555", fontWeight: 600, display: "block", marginBottom: 10 };

      // Filtros en el front. Búsqueda abierta en razón social / CUIT / email / teléfono.
      const qs = q.trim().toLowerCase();
      const qDigits = q.replace(/\D/g, "");
      const filtrados = proveedores.filter(p => {
        if (filtroEstado === "activos" && !p.activo) return false;
        if (filtroEstado === "inactivos" && p.activo) return false;
        if (filtroCondicion === "__sin__") { if (p.condicion_iva) return false; }
        else if (filtroCondicion && p.condicion_iva !== filtroCondicion) return false;
        if (qs) {
          const enTexto = [p.razon_social, p.email, p.telefono].some(v => String(v || "").toLowerCase().includes(qs));
          const enCuit = qDigits && String(p.cuit || "").replace(/\D/g, "").includes(qDigits);
          if (!enTexto && !enCuit) return false;
        }
        return true;
      });
      function exportar() {
        const datos = filtrados.map(p => ({ "Razón social": p.razon_social, "CUIT": p.cuit || "", "Condición IVA": labelCondicionIva(p.condicion_iva), "Email": p.email || "", "Teléfono": p.telefono || "", "Estado": p.activo ? "Activo" : "Inactivo" }));
        exportarExcel(`proveedores_${new Date().toISOString().slice(0, 10)}.xlsx`, [{ name: "Proveedores", data: datos }]);
      }

      return (
        <div style={{ padding: 24, maxWidth: 820, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🏭 Proveedores</div>
            <div style={{ display: "flex", gap: 8 }}>
              {filtrados.length > 0 && <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={exportar}>📊 Excel</button>}
              <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={abrirNuevo}>+ Nuevo proveedor</button>
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
            </div>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
            <input style={{ fontSize: 13, padding: "7px 10px", borderRadius: 8, border: "1px solid #ddd", flex: "1 1 240px" }} placeholder="Buscar por razón social, CUIT, email o teléfono…" value={q} onChange={e => setQ(e.target.value)} />
            <select style={{ fontSize: 13, padding: "7px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={filtroCondicion} onChange={e => setFiltroCondicion(e.target.value)}>
              <option value="">Toda condición IVA</option>
              {CONDICIONES_IVA_OPCIONES.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              <option value="__sin__">Sin condición IVA</option>
            </select>
            <select style={{ fontSize: 13, padding: "7px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={filtroEstado} onChange={e => setFiltroEstado(e.target.value)}>
              <option value="activos">Activos</option>
              <option value="inactivos">Inactivos</option>
              <option value="todos">Todos</option>
            </select>
            {(q || filtroCondicion || filtroEstado !== "activos") && <button style={{ fontSize: 12, padding: "6px 12px", borderRadius: 8, border: "1px solid #c0392b", background: "#fff", color: "#c0392b", cursor: "pointer" }} onClick={() => { setQ(""); setFiltroCondicion(""); setFiltroEstado("activos"); }}>✕ Limpiar</button>}
          </div>
          <div style={{ fontSize: 12, color: "#888", marginBottom: 8 }}>{filtrados.length} proveedor{filtrados.length === 1 ? "" : "es"}</div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 8 }}>
            {loading ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>Cargando…</div>
              : filtrados.length === 0 ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>No hay proveedores para los filtros elegidos.</div>
              : filtrados.map(p => (
                <div key={p.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 12px", borderBottom: "1px solid #f5f5f5", gap: 12, opacity: p.activo ? 1 : 0.55 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>{p.razon_social}{!p.activo && <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 600, color: "#888", background: "#eee", borderRadius: 4, padding: "1px 5px" }}>INACTIVO</span>}</div>
                    <div style={{ fontSize: 12, color: "#888" }}>
                      {p.cuit ? `CUIT ${p.cuit}` : "Sin CUIT"} · {labelCondicionIva(p.condicion_iva)}
                      {p.email ? ` · ${p.email}` : ""}{p.telefono ? ` · ${p.telefono}` : ""}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 6, whiteSpace: "nowrap" }}>
                    <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #7c3aed", background: "#fff", color: "#7c3aed", cursor: "pointer" }} onClick={() => abrirEditar(p)}>✎ Editar</button>
                    {p.activo && <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => eliminar(p)}>✕ Eliminar</button>}
                  </div>
                </div>
              ))}
          </div>

          {modal && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 16 }} onClick={() => setModal(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: 420, maxWidth: "100%", maxHeight: "90vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 16 }}>{modal === "editar" ? "Editar proveedor" : "Nuevo proveedor"}</div>
                <label style={lbl}>Razón social *
                  <input style={inputStyle} value={form.razon_social} onChange={e => setCampo("razon_social", e.target.value)} placeholder="Nombre / razón social" />
                </label>
                <label style={lbl}>CUIT
                  <input style={inputStyle} value={form.cuit} onChange={e => setCampo("cuit", e.target.value)} placeholder="11 dígitos (opcional)" />
                </label>
                <label style={lbl}>Condición frente al IVA
                  <select style={inputStyle} value={form.condicion_iva} onChange={e => setCampo("condicion_iva", e.target.value)}>
                    <option value="">— Sin especificar —</option>
                    {CONDICIONES_IVA_OPCIONES.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </label>
                <label style={lbl}>Email
                  <input style={inputStyle} value={form.email} onChange={e => setCampo("email", e.target.value)} placeholder="Opcional" />
                </label>
                <label style={lbl}>Teléfono
                  <input style={inputStyle} value={form.telefono} onChange={e => setCampo("telefono", e.target.value)} placeholder="Opcional" />
                </label>
                <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                  <button style={{ flex: 1, padding: 10, borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", fontSize: 13, fontWeight: 600, cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardar}>{guardando ? "Guardando…" : "Guardar"}</button>
                  <button style={{ padding: "10px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", fontSize: 13, cursor: "pointer" }} onClick={() => setModal(null)}>Cancelar</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ─── COMPRAS — ABM CATEGORÍAS DE GASTO ────────────────────────────────
    // Admin + superadmin. ABM inline estilo repartidores (1 campo + soft delete).
    function VistaCategoriasGasto({ onVolver }) {
      const [categorias, setCategorias] = useState([]);
      const [loading, setLoading] = useState(true);
      const [nombre, setNombre] = useState("");
      const [guardando, setGuardando] = useState(false);
      const [mensaje, setMensaje] = useState(null);

      async function cargar() {
        setLoading(true);
        try { const res = await axios.get(`${API}/api/compras/categorias`); setCategorias(res.data); }
        catch (err) { setMensaje({ texto: err.response?.data?.error || "Error cargando categorías", tipo: "error" }); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, []);
      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3000); }

      async function agregar() {
        if (!nombre.trim()) return;
        setGuardando(true);
        try { await axios.post(`${API}/api/compras/categorias`, { nombre: nombre.trim() }); setNombre(""); await cargar(); mostrarMensaje("Categoría creada"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error creando categoría", "error"); }
        setGuardando(false);
      }
      async function eliminar(c) {
        if (!window.confirm(`¿Eliminar la categoría "${c.nombre}"?`)) return;
        try { await axios.delete(`${API}/api/compras/categorias/${c.id}`); await cargar(); mostrarMensaje("Categoría eliminada"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error eliminando", "error"); }
      }

      return (
        <div style={{ padding: 24, maxWidth: 520, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🏷️ Categorías de gasto</div>
            <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 }}>
            <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
              <input style={{ flex: 1, fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd" }} placeholder="Nueva categoría (ej. Mercadería, Insumos, Servicios)" value={nombre}
                onChange={e => setNombre(e.target.value)} onKeyDown={e => { if (e.key === "Enter") agregar(); }} />
              <button style={{ fontSize: 12, fontWeight: 600, padding: "7px 14px", borderRadius: 6, border: "none", background: (guardando || !nombre.trim()) ? "#ccc" : "#F68B32", color: "#fff", cursor: (guardando || !nombre.trim()) ? "default" : "pointer" }} disabled={guardando || !nombre.trim()} onClick={agregar}>+ Agregar</button>
            </div>
            {loading ? <div style={{ color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : categorias.length === 0 ? <div style={{ color: "#aaa", fontSize: 13 }}>No hay categorías cargadas.</div>
              : categorias.map(c => (
                <div key={c.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 0", borderBottom: "1px solid #f5f5f5" }}>
                  <span style={{ fontSize: 13, color: "#333", fontWeight: 500 }}>{c.nombre}</span>
                  <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => eliminar(c)}>✕ Eliminar</button>
                </div>
              ))}
          </div>
        </div>
      );
    }

    // ─── GASTOS COMUNES — CATEGORÍAS (ABM con "Es retiro") ─────────────────
    // Separado de las categorías de Compras. "Es retiro" = retiro de socios/gerencia (se totaliza aparte).
    function VistaCategoriasGastoComun({ onVolver }) {
      const [categorias, setCategorias] = useState([]);
      const [loading, setLoading] = useState(true);
      const [nombre, setNombre] = useState("");
      const [esRetiro, setEsRetiro] = useState(false);
      const [guardando, setGuardando] = useState(false);
      const [mensaje, setMensaje] = useState(null);

      async function cargar() {
        setLoading(true);
        try { const res = await axios.get(`${API}/api/gastos-comunes/categorias`); setCategorias(res.data); }
        catch (err) { setMensaje({ texto: err.response?.data?.error || "Error cargando categorías", tipo: "error" }); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, []);
      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3000); }

      async function agregar() {
        if (!nombre.trim()) return;
        setGuardando(true);
        try { await axios.post(`${API}/api/gastos-comunes/categorias`, { nombre: nombre.trim(), es_retiro: esRetiro }); setNombre(""); setEsRetiro(false); await cargar(); mostrarMensaje("Categoría creada"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error creando categoría", "error"); }
        setGuardando(false);
      }
      async function eliminar(c) {
        if (!window.confirm(`¿Eliminar la categoría "${c.nombre}"?`)) return;
        try { await axios.delete(`${API}/api/gastos-comunes/categorias/${c.id}`); await cargar(); mostrarMensaje("Categoría eliminada"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error eliminando", "error"); }
      }

      return (
        <div style={{ padding: 24, maxWidth: 560, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🏷️ Categorías de gastos comunes</div>
            <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 }}>
            <div style={{ display: "flex", gap: 8, marginBottom: 10, alignItems: "center" }}>
              <input style={{ flex: 1, fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd" }} placeholder="Nueva categoría (ej. Librería, Limpieza, Viáticos)" value={nombre}
                onChange={e => setNombre(e.target.value)} onKeyDown={e => { if (e.key === "Enter") agregar(); }} />
              <button style={{ fontSize: 12, fontWeight: 600, padding: "7px 14px", borderRadius: 6, border: "none", background: (guardando || !nombre.trim()) ? "#ccc" : "#F68B32", color: "#fff", cursor: (guardando || !nombre.trim()) ? "default" : "pointer" }} disabled={guardando || !nombre.trim()} onClick={agregar}>+ Agregar</button>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#666", marginBottom: 16, cursor: "pointer" }}>
              <input type="checkbox" checked={esRetiro} onChange={e => setEsRetiro(e.target.checked)} />
              Es retiro (retiro de socios/gerencia — se totaliza aparte)
            </label>
            {loading ? <div style={{ color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : categorias.length === 0 ? <div style={{ color: "#aaa", fontSize: 13 }}>No hay categorías cargadas.</div>
              : categorias.map(c => (
                <div key={c.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 0", borderBottom: "1px solid #f5f5f5" }}>
                  <span style={{ fontSize: 13, color: "#333", fontWeight: 500 }}>
                    {c.nombre}
                    {c.es_retiro && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 600, color: "#8e44ad", background: "#f3e8fb", borderRadius: 4, padding: "2px 6px" }}>RETIRO</span>}
                  </span>
                  <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => eliminar(c)}>✕ Eliminar</button>
                </div>
              ))}
          </div>
        </div>
      );
    }

    // ─── GASTOS COMUNES — REGISTRO Y LISTADO ──────────────────────────────
    // Gastos sin factura de proveedor. Externo (no toca caja), "sale de caja" (salida atómica en caja_movimientos) o
    // "sale de una cuenta" (egreso en Tesorería con la fecha del gasto). Administración solo superadmin (mismo criterio
    // que Compras/pago). Anular repone en caja si salió de caja, o anula el egreso de la cuenta.
    function VistaGastosComunes({ usuario, onVolver }) {
      const hoyStr = (() => { const h = new Date(); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}-${String(h.getDate()).padStart(2, "0")}`; })();
      const money = (n) => "$" + Number(n || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const CAJAS_GASTO = ["A. Thomas", "French", "Administración", "Fondo Fijo A. Thomas", "Fondo Fijo French"]
        .filter(c => c !== "Administración" || usuario.rol === "superadmin");

      const [data, setData] = useState({ gastos: [], totalGastos: 0, totalRetiros: 0, porCategoria: {} });
      const [categorias, setCategorias] = useState([]);
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      // Filtros
      const [fDesde, setFDesde] = useState(DESDE_7_DIAS);   // default últimos 7 días; vacío = toda la historia
      const [fHasta, setFHasta] = useState(HOY);
      const [fCategoria, setFCategoria] = useState("");
      const [fOrigen, setFOrigen] = useState("");
      const [incluirAnulados, setIncluirAnulados] = useState(false);
      // Alta
      const [modal, setModal] = useState(false);
      const [form, setForm] = useState({ fecha: hoyStr, descripcion: "", monto: "", categoria_id: "", origen: "externo", cajaOrigen: "", cuentaId: "" });
      const [guardando, setGuardando] = useState(false);
      const [cuentas, setCuentas] = useState([]);   // cuentas de tesorería activas (id, nombre, tipo)

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3500); }
      const origenGasto = (g) => g.caja_origen || g.cuenta_nombre || "Externo";
      const setCampo = (k, v) => setForm(f => ({ ...f, [k]: v }));

      async function cargar() {
        setLoading(true);
        try {
          const params = {};
          if (fDesde) params.desde = fDesde;
          if (fHasta) params.hasta = fHasta;
          if (fCategoria) params.categoria = fCategoria;
          if (fOrigen) params.origen = fOrigen;
          if (incluirAnulados) params.incluirAnulados = "1";
          const res = await axios.get(`${API}/api/gastos-comunes`, { params });
          setData(res.data);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando gastos", "error"); }
        setLoading(false);
      }
      async function cargarCategorias() {
        try { const res = await axios.get(`${API}/api/gastos-comunes/categorias`); setCategorias(res.data); }
        catch (err) { /* el form lo avisa */ }
      }
      useEffect(() => { cargarCategorias(); }, []);
      useEffect(() => { axios.get(`${API}/api/tesoreria/cuentas-activas`).then(r => setCuentas(r.data)).catch(() => {}); }, []);
      useEffect(() => { cargar(); }, [fDesde, fHasta, fCategoria, fOrigen, incluirAnulados]);

      function abrirNuevo() { setForm({ fecha: hoyStr, descripcion: "", monto: "", categoria_id: "", origen: "externo", cajaOrigen: "", cuentaId: "" }); setModal(true); }

      async function guardar() {
        if (!form.descripcion.trim()) { mostrarMensaje("La descripción es obligatoria", "error"); return; }
        if (!(Number(form.monto) > 0)) { mostrarMensaje("El monto debe ser mayor a 0", "error"); return; }
        if (!form.categoria_id) { mostrarMensaje("Elegí una categoría", "error"); return; }
        if (form.origen === "caja" && !form.cajaOrigen) { mostrarMensaje("Elegí de qué caja sale", "error"); return; }
        if (form.origen === "cuenta" && !form.cuentaId) { mostrarMensaje("Elegí de qué cuenta sale", "error"); return; }
        setGuardando(true);
        try {
          await axios.post(`${API}/api/gastos-comunes`, {
            fecha: form.fecha,
            descripcion: form.descripcion.trim(),
            monto: Number(form.monto),
            categoria_id: Number(form.categoria_id),
            cajaOrigen: form.origen === "caja" ? form.cajaOrigen : "",
            cuentaId: form.origen === "cuenta" ? Number(form.cuentaId) : null,
          });
          setModal(false); await cargar(); mostrarMensaje("Gasto registrado");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error registrando el gasto", "error"); }
        setGuardando(false);
      }

      async function anular(g) {
        const motivo = window.prompt(`Anular gasto "${g.descripcion}" (${money(g.monto)}).${g.cuenta_nombre ? `\nSe anula el egreso en la cuenta ${g.cuenta_nombre}.` : ""}\nMotivo de anulación:`);
        if (motivo === null) return;
        if (!motivo.trim()) { mostrarMensaje("El motivo es obligatorio", "error"); return; }
        try {
          await axios.post(`${API}/api/gastos-comunes/${g.id}/anular`, { motivo: motivo.trim() });
          await cargar(); mostrarMensaje("Gasto anulado" + (g.caja_origen ? " (repuesto en caja)" : g.cuenta_nombre ? " (anulado también en la cuenta)" : ""));
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error anulando", "error"); }
      }

      function exportar() {
        const datos = data.gastos.map(g => ({
          "Fecha": g.fecha, "Descripción": g.descripcion, "Categoría": g.categoria_nombre,
          "Tipo": g.es_retiro ? "Retiro" : "Gasto", "Monto": Number(g.monto),
          "Origen": origenGasto(g), "Usuario": g.usuario || "", "Estado": g.estado,
          "Motivo anulación": g.motivo_anulacion || "",
        }));
        const tag = (fDesde || fHasta) ? `${fDesde || "inicio"}_${fHasta || "hoy"}` : "todos";
        exportarExcel(`gastos_comunes_${tag}.xlsx`, [{ name: "Gastos comunes", data: datos }]);
      }

      const hayFiltros = fDesde || fHasta || fCategoria || fOrigen || incluirAnulados;
      const porCat = Object.entries(data.porCategoria || {}).sort((a, b) => b[1] - a[1]);

      return (
        <div style={{ padding: 24, maxWidth: 1050, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🧾 Gastos comunes</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={abrirNuevo}>+ Nuevo gasto</button>
              {data.gastos.length > 0 && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={exportar}>📊 Excel</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          {/* Totales separados */}
          <div style={{ display: "flex", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
            <div style={{ flex: "1 1 200px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "14px 18px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Gastos</div>
              <div style={{ fontSize: 22, fontWeight: 700, color: "#c0392b" }}>{money(data.totalGastos)}</div>
            </div>
            <div style={{ flex: "1 1 200px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "14px 18px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Retiros</div>
              <div style={{ fontSize: 22, fontWeight: 700, color: "#8e44ad" }}>{money(data.totalRetiros)}</div>
            </div>
            {porCat.length > 0 && (
              <div style={{ flex: "2 1 320px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "12px 18px" }}>
                <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>Por categoría</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 16px" }}>
                  {porCat.map(([cat, monto]) => (
                    <span key={cat} style={{ fontSize: 12, color: "#555" }}>{cat}: <b style={{ color: "#333" }}>{money(monto)}</b></span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Filtros */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
            <input type="date" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fDesde} onChange={e => setFDesde(e.target.value)} />
            <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
            <input type="date" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fHasta} onChange={e => setFHasta(e.target.value)} />
            <AtajosFecha desde={fDesde} hasta={fHasta} setDesde={setFDesde} setHasta={setFHasta} />
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fCategoria} onChange={e => setFCategoria(e.target.value)}>
              <option value="">Todas las categorías</option>
              {categorias.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
            </select>
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fOrigen} onChange={e => setFOrigen(e.target.value)}>
              <option value="">Todos los orígenes</option>
              <option value="externo">Externo</option>
              <option value="caja">Sale de caja</option>
              <option value="cuenta">Sale de una cuenta</option>
            </select>
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#666", cursor: "pointer" }}>
              <input type="checkbox" checked={incluirAnulados} onChange={e => setIncluirAnulados(e.target.checked)} /> Incluir anulados
            </label>
            {hayFiltros && <button style={{ fontSize: 12, padding: "6px 12px", borderRadius: 8, border: "1px solid #c0392b", background: "#fff", color: "#c0392b", cursor: "pointer" }} onClick={() => { setFDesde(""); setFHasta(""); setFCategoria(""); setFOrigen(""); setIncluirAnulados(false); }}>✕ Limpiar</button>}
          </div>

          {/* Listado */}
          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "grid", gridTemplateColumns: "100px 1fr 140px 120px 150px 130px 90px", gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
              <div>Fecha</div><div>Descripción</div><div>Categoría</div><div style={{ textAlign: "right" }}>Monto</div><div>Origen</div><div>Usuario</div><div></div>
            </div>
            {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : data.gastos.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay gastos para los filtros elegidos.</div>
              : data.gastos.map(g => {
                const anulado = g.estado === "anulado";
                return (
                  <div key={g.id} style={{ display: "grid", gridTemplateColumns: "100px 1fr 140px 120px 150px 130px 90px", gap: 8, padding: "10px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center", opacity: anulado ? 0.55 : 1 }}>
                    <div style={{ color: "#666" }}>{g.fecha}</div>
                    <div style={{ color: "#333", textDecoration: anulado ? "line-through" : "none" }}>
                      {g.descripcion}
                      {anulado && g.motivo_anulacion && <div style={{ fontSize: 11, color: "#c0392b", textDecoration: "none" }}>Anulado: {g.motivo_anulacion}</div>}
                    </div>
                    <div style={{ color: "#555" }}>
                      {g.categoria_nombre}
                      {g.es_retiro && <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 600, color: "#8e44ad", background: "#f3e8fb", borderRadius: 4, padding: "1px 5px" }}>RETIRO</span>}
                    </div>
                    <div style={{ textAlign: "right", fontWeight: 600, color: g.es_retiro ? "#8e44ad" : "#c0392b" }}>{money(g.monto)}</div>
                    <div style={{ color: "#666", fontSize: 12 }}>{origenGasto(g)}</div>
                    <div style={{ color: "#999", fontSize: 12 }}>{g.usuario || "—"}</div>
                    <div style={{ textAlign: "right" }}>
                      {!anulado && <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => anular(g)}>Anular</button>}
                    </div>
                  </div>
                );
              })}
          </div>

          {/* Modal nuevo gasto */}
          {modal && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => !guardando && setModal(false)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 460 }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 16 }}>Nuevo gasto</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div>
                    <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Fecha</label>
                    <input type="date" style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={form.fecha} onChange={e => setCampo("fecha", e.target.value)} />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Descripción</label>
                    <input style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} placeholder="Ej. Resma de papel, artículos de limpieza…" value={form.descripcion} onChange={e => setCampo("descripcion", e.target.value)} />
                  </div>
                  <div style={{ display: "flex", gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Monto</label>
                      <input type="number" min="0" step="0.01" style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} placeholder="0.00" value={form.monto} onChange={e => setCampo("monto", e.target.value)} />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Categoría</label>
                      <select style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={form.categoria_id} onChange={e => setCampo("categoria_id", e.target.value)}>
                        <option value="">Elegir…</option>
                        {categorias.map(c => <option key={c.id} value={c.id}>{c.nombre}{c.es_retiro ? " (retiro)" : ""}</option>)}
                      </select>
                    </div>
                  </div>
                  <div>
                    <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Origen del dinero</label>
                    <select style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={form.origen} onChange={e => setCampo("origen", e.target.value)}>
                      <option value="externo">Externo (no toca caja ni cuenta)</option>
                      <option value="caja">Sale de caja</option>
                      <option value="cuenta">Sale de una cuenta (banco / billetera)</option>
                    </select>
                  </div>
                  {form.origen === "cuenta" && (
                    <div>
                      <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Cuenta</label>
                      <select style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={form.cuentaId} onChange={e => setCampo("cuentaId", e.target.value)}>
                        <option value="">Elegir cuenta…</option>
                        {cuentas.map(c => <option key={c.id} value={c.id}>{c.tipo === "banco" ? "🏦" : "📱"} {c.nombre}</option>)}
                      </select>
                      <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>{cuentas.length ? "Registra un egreso en la cuenta con la fecha del gasto." : "No hay cuentas activas: se cargan en Administración → Tesorería."}</div>
                    </div>
                  )}
                  {form.origen === "caja" && (
                    <div>
                      <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Caja</label>
                      <select style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={form.cajaOrigen} onChange={e => setCampo("cajaOrigen", e.target.value)}>
                        <option value="">Elegir caja…</option>
                        {CAJAS_GASTO.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                      <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>Registra una salida en la caja con fecha de hoy.</div>
                    </div>
                  )}
                  {Number(form.monto) > 0 && (
                    <div style={{ background: "#fafaf8", border: "1px solid #eee", borderRadius: 8, padding: "10px 12px", fontSize: 12, color: "#555" }}>
                      Se registrará un gasto de <b>{money(form.monto)}</b>{form.origen === "caja" && form.cajaOrigen ? <> con salida de <b>{form.cajaOrigen}</b></> : form.origen === "cuenta" && form.cuentaId ? <> con egreso en <b>{(cuentas.find(c => String(c.id) === String(form.cuentaId)) || {}).nombre}</b></> : form.origen === "externo" ? <> (externo, sin afectar caja ni cuenta)</> : null}.
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={guardando} onClick={() => setModal(false)}>Cancelar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardar}>{guardando ? "Guardando…" : "Registrar gasto"}</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ─── TESORERÍA — Entrega A (cuentas bancarias / billeteras, movimientos, conciliación) ─────
    // SOLO superadmin (gate en el menú + VISTAS_SOLO_SUPERADMIN + backend). Saldos calculados en el backend.
    // Un movimiento conciliado no se edita ni se anula (primero se desconcilia). Los que vienen de pagos
    // (Entrega B) se ven acá pero se anulan desde su pago.
    function VistaTesoreria({ onVolver }) {
      const hoyStr = (() => { const h = new Date(); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}-${String(h.getDate()).padStart(2, "0")}`; })();
      const money = (n) => (Number(n) < 0 ? "−$" : "$") + Math.abs(Number(n || 0)).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const CAJAS_TES = ["A. Thomas", "French", "Administración", "Fondo Fijo A. Thomas", "Fondo Fijo French"];
      const ORIGEN_LABEL = { manual: "Manual", transferencia: "Transferencia", pago_factura: "Pago de factura", pago_a_cuenta: "Pago a cuenta", pago_sueldo: "Pago de sueldo", adelanto: "Adelanto", adicional: "Adicional", gasto_comun: "Gasto común" };
      const inputSt = { width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" };
      const labelSt = { fontSize: 12, color: "#888", display: "block", marginBottom: 4 };
      const btnSt = (color, bg) => ({ fontSize: 12, fontWeight: 600, padding: "7px 12px", borderRadius: 8, border: `1px solid ${color}`, background: bg, color, cursor: "pointer" });
      const miniBtn = (color, bg) => ({ fontSize: 11, padding: "3px 8px", borderRadius: 6, border: `1px solid ${color}`, background: bg, color, cursor: "pointer" });

      const [cuentas, setCuentas] = useState([]);
      const [verInactivas, setVerInactivas] = useState(false);
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      const [sel, setSel] = useState(null);
      const [det, setDet] = useState({ cuenta: null, movimientos: [] });
      const [loadingDet, setLoadingDet] = useState(false);
      const [fDesde, setFDesde] = useState(DESDE_7_DIAS);   // default últimos 7 días; vacío = toda la historia
      const [fHasta, setFHasta] = useState(HOY);
      const [soloSin, setSoloSin] = useState(false);
      const [incluirAnulados, setIncluirAnulados] = useState(false);
      const [marcados, setMarcados] = useState([]);
      const [extracto, setExtracto] = useState("");
      const [modalCuenta, setModalCuenta] = useState(null);
      const [modalMov, setModalMov] = useState(null);
      const [modalTransf, setModalTransf] = useState(null);
      const [guardando, setGuardando] = useState(false);

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 4000); }
      const errorDe = (err, def) => err.response?.data?.error || def;

      async function cargarCuentas() {
        setLoading(true);
        try {
          const res = await axios.get(`${API}/api/tesoreria/cuentas`, { params: verInactivas ? { incluirInactivas: "1" } : {} });
          setCuentas(res.data);
          setSel(s => (s && res.data.some(c => c.id === s) ? s : (res.data.find(c => c.activa) || res.data[0] || {}).id || null));
        } catch (err) { mostrarMensaje(errorDe(err, "Error cargando las cuentas"), "error"); }
        setLoading(false);
      }
      async function cargarDetalle() {
        if (!sel) { setDet({ cuenta: null, movimientos: [] }); return; }
        setLoadingDet(true);
        try {
          const params = {};
          if (fDesde) params.desde = fDesde;
          if (fHasta) params.hasta = fHasta;
          if (soloSin) params.soloSinConciliar = "1";
          if (incluirAnulados) params.incluirAnulados = "1";
          const res = await axios.get(`${API}/api/tesoreria/cuentas/${sel}/movimientos`, { params });
          setDet(res.data);
        } catch (err) { mostrarMensaje(errorDe(err, "Error cargando los movimientos"), "error"); }
        setMarcados([]);
        setLoadingDet(false);
      }
      useEffect(() => { cargarCuentas(); }, [verInactivas]);
      useEffect(() => { cargarDetalle(); }, [sel, fDesde, fHasta, soloSin, incluirAnulados]);
      useEffect(() => { setExtracto(""); }, [sel]);
      const refrescar = () => Promise.all([cargarCuentas(), cargarDetalle()]);

      // ── Cuentas ──
      function abrirNuevaCuenta() { setModalCuenta({ nombre: "", tipo: "banco", saldo_inicial: "0", fecha_saldo_inicial: hoyStr, notas: "" }); }
      function abrirEditarCuenta(c) {
        setModalCuenta({ id: c.id, nombre: c.nombre, tipo: c.tipo, saldo_inicial: String(c.saldo_inicial), fecha_saldo_inicial: c.fecha_saldo_inicial, notas: c.notas || "", bloqueaSaldo: c.conciliados > 0 });
      }
      async function guardarCuenta() {
        const f = modalCuenta;
        if (!f.nombre.trim()) { mostrarMensaje("El nombre es obligatorio", "error"); return; }
        if (!f.fecha_saldo_inicial) { mostrarMensaje("Indicá la fecha del saldo inicial", "error"); return; }
        if (!Number.isFinite(Number(f.saldo_inicial))) { mostrarMensaje("Saldo inicial inválido", "error"); return; }
        setGuardando(true);
        try {
          const body = { nombre: f.nombre.trim(), notas: f.notas.trim(), ...(f.bloqueaSaldo ? {} : { saldo_inicial: Number(f.saldo_inicial), fecha_saldo_inicial: f.fecha_saldo_inicial }) };
          if (f.id) await axios.patch(`${API}/api/tesoreria/cuentas/${f.id}`, body);
          else { const r = await axios.post(`${API}/api/tesoreria/cuentas`, { ...body, tipo: f.tipo }); setSel(r.data.id); }
          setModalCuenta(null); await refrescar(); mostrarMensaje(f.id ? "Cuenta actualizada" : "Cuenta creada");
        } catch (err) { mostrarMensaje(errorDe(err, "Error guardando la cuenta"), "error"); }
        setGuardando(false);
      }
      async function desactivar(c) {
        if (!window.confirm(`¿Desactivar la cuenta ${c.nombre}? No se borra: deja de aparecer para cargar movimientos.`)) return;
        try { await axios.post(`${API}/api/tesoreria/cuentas/${c.id}/desactivar`); await refrescar(); mostrarMensaje("Cuenta desactivada"); }
        catch (err) { mostrarMensaje(errorDe(err, "Error desactivando la cuenta"), "error"); }
      }
      async function activar(c) {
        try { await axios.post(`${API}/api/tesoreria/cuentas/${c.id}/activar`); await refrescar(); mostrarMensaje("Cuenta activada"); }
        catch (err) { mostrarMensaje(errorDe(err, "Error activando la cuenta"), "error"); }
      }

      // ── Movimientos manuales ──
      function abrirNuevoMov(tipo) { setModalMov({ tipo, fecha: hoyStr, monto: "", concepto: "" }); }
      function abrirEditarMov(m) { setModalMov({ id: m.id, tipo: m.tipo, fecha: m.fecha, monto: String(m.monto), concepto: m.concepto }); }
      async function guardarMov() {
        const f = modalMov;
        if (!f.fecha) { mostrarMensaje("Indicá la fecha", "error"); return; }
        if (!(Number(f.monto) > 0)) { mostrarMensaje("El monto debe ser mayor a 0", "error"); return; }
        if (!f.concepto.trim()) { mostrarMensaje("El concepto es obligatorio", "error"); return; }
        setGuardando(true);
        try {
          const body = { tipo: f.tipo, fecha: f.fecha, monto: Number(f.monto), concepto: f.concepto.trim() };
          if (f.id) await axios.patch(`${API}/api/tesoreria/movimientos/${f.id}`, body);
          else await axios.post(`${API}/api/tesoreria/movimientos`, { ...body, cuenta_id: sel });
          setModalMov(null); await refrescar(); mostrarMensaje(f.id ? "Movimiento actualizado" : (f.tipo === "ingreso" ? "Ingreso registrado" : "Egreso registrado"));
        } catch (err) { mostrarMensaje(errorDe(err, "Error guardando el movimiento"), "error"); }
        setGuardando(false);
      }
      async function anularMov(m) {
        const motivo = window.prompt(`Anular "${m.concepto}" (${money(m.monto)}).\nMotivo de anulación:`);
        if (motivo === null) return;
        if (!motivo.trim()) { mostrarMensaje("El motivo es obligatorio", "error"); return; }
        try { await axios.post(`${API}/api/tesoreria/movimientos/${m.id}/anular`, { motivo: motivo.trim() }); await refrescar(); mostrarMensaje("Movimiento anulado"); }
        catch (err) { mostrarMensaje(errorDe(err, "Error anulando el movimiento"), "error"); }
      }

      // ── Transferencias ──
      function abrirTransf() {
        const otra = cuentas.find(c => c.activa && c.id !== sel);
        setModalTransf({ modo: "cuentas", cuenta_origen_id: sel || "", cuenta_destino_id: otra ? otra.id : "", cuenta_id: sel || "", caja: "", fecha: hoyStr, monto: "", concepto: "" });
      }
      async function guardarTransf() {
        const f = modalTransf;
        if (!(Number(f.monto) > 0)) { mostrarMensaje("El monto debe ser mayor a 0", "error"); return; }
        if (!f.fecha) { mostrarMensaje("Indicá la fecha", "error"); return; }
        if (f.modo === "cuentas" && (!f.cuenta_origen_id || !f.cuenta_destino_id)) { mostrarMensaje("Elegí la cuenta de origen y la de destino", "error"); return; }
        if (f.modo === "cuentas" && Number(f.cuenta_origen_id) === Number(f.cuenta_destino_id)) { mostrarMensaje("El origen y el destino no pueden ser la misma cuenta", "error"); return; }
        if (f.modo !== "cuentas" && (!f.cuenta_id || !f.caja)) { mostrarMensaje("Elegí la cuenta y la caja", "error"); return; }
        setGuardando(true);
        try {
          await axios.post(`${API}/api/tesoreria/transferencias`, {
            modo: f.modo, fecha: f.fecha, monto: Number(f.monto), concepto: f.concepto.trim(),
            ...(f.modo === "cuentas" ? { cuenta_origen_id: Number(f.cuenta_origen_id), cuenta_destino_id: Number(f.cuenta_destino_id) } : { cuenta_id: Number(f.cuenta_id), caja: f.caja }),
          });
          setModalTransf(null); await refrescar(); mostrarMensaje("Transferencia registrada");
        } catch (err) { mostrarMensaje(errorDe(err, "Error registrando la transferencia"), "error"); }
        setGuardando(false);
      }
      async function anularTransf(m) {
        const motivo = window.prompt(`Anular la transferencia #${m.transferencia_id} (${money(m.monto)}).\nSe anulan las dos patas${m.contraparte_tipo === "caja" ? ` y se repone la caja ${m.contraparte}` : ""}.\nMotivo de anulación:`);
        if (motivo === null) return;
        if (!motivo.trim()) { mostrarMensaje("El motivo es obligatorio", "error"); return; }
        try { await axios.post(`${API}/api/tesoreria/transferencias/${m.transferencia_id}/anular`, { motivo: motivo.trim() }); await refrescar(); mostrarMensaje("Transferencia anulada"); }
        catch (err) { mostrarMensaje(errorDe(err, "Error anulando la transferencia"), "error"); }
      }

      // ── Conciliación ──
      async function conciliar(ids, valor) {
        if (!ids.length) return;
        try {
          const r = await axios.post(`${API}/api/tesoreria/conciliar`, { ids, conciliado: valor });
          await refrescar();
          mostrarMensaje(`${r.data.actualizados} ${r.data.actualizados === 1 ? "movimiento" : "movimientos"} ${valor ? "conciliado" : "desconciliado"}${r.data.actualizados === 1 ? "" : "s"}`);
        } catch (err) { mostrarMensaje(errorDe(err, "Error actualizando la conciliación"), "error"); }
      }
      const toggleMarcado = (id) => setMarcados(ms => (ms.includes(id) ? ms.filter(x => x !== id) : [...ms, id]));

      function exportar() {
        const c = det.cuenta; if (!c) return;
        const datos = det.movimientos.map(m => ({
          "Fecha": m.fecha, "Concepto": m.concepto, "Origen": ORIGEN_LABEL[m.origen_tipo] || m.origen_tipo, "Contraparte": m.contraparte || "",
          "Ingreso": m.tipo === "ingreso" ? m.monto : "", "Egreso": m.tipo === "egreso" ? m.monto : "", "Saldo": m.saldo_acumulado ?? "",
          "Conciliado": m.conciliado ? "Sí" : "No", "Conciliado por": m.conciliado_por || "", "Estado": m.estado, "Motivo anulación": m.motivo_anulacion || "", "Usuario": m.usuario || "",
        }));
        const tag = (fDesde || fHasta) ? `${fDesde || "inicio"}_${fHasta || "hoy"}` : "todos";
        const hoja = c.nombre.replace(/[[\]:*?/\\]/g, " ").slice(0, 31) || "Movimientos";
        exportarExcel(`tesoreria_${c.nombre.replace(/[^\w-]+/g, "_")}_${tag}.xlsx`, [{ name: hoja, data: datos }]);
      }

      const c = det.cuenta;
      const visiblesMarcables = det.movimientos.filter(m => m.estado === "activo").map(m => m.id);
      const todosMarcados = visiblesMarcables.length > 0 && visiblesMarcables.every(id => marcados.includes(id));
      const diferencia = extracto !== "" && Number.isFinite(Number(extracto)) && c ? Number(extracto) - c.saldo_conciliado : null;
      const activas = cuentas.filter(x => x.activa);
      const cols = "28px 92px minmax(220px,1fr) 115px 115px 120px 105px 150px";

      return (
        <div style={{ padding: 24, maxWidth: 1150, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🏦 Tesorería</div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#666", cursor: "pointer" }}>
                <input type="checkbox" checked={verInactivas} onChange={e => setVerInactivas(e.target.checked)} /> Ver inactivas
              </label>
              <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={abrirNuevaCuenta}>+ Nueva cuenta</button>
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          {/* Tarjetas por cuenta */}
          {loading && cuentas.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
            : cuentas.length === 0 ? (
              <div style={{ background: "#fff", border: "1px dashed #ddd", borderRadius: 10, padding: 24, color: "#888", fontSize: 13, textAlign: "center" }}>
                Todavía no hay cuentas. Cargá tus bancos y billeteras (Mercado Pago, etc.) con su saldo inicial para empezar.
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 12, marginBottom: 20 }}>
                {cuentas.map(x => (
                  <div key={x.id} onClick={() => setSel(x.id)} style={{ background: "#fff", border: `${x.id === sel ? 2 : 1}px solid ${x.id === sel ? "#F68B32" : "#eee"}`, borderRadius: 10, padding: "14px 16px", cursor: "pointer", opacity: x.activa ? 1 : 0.6 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <div style={{ fontSize: 14, fontWeight: 700, color: "#333", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{x.tipo === "banco" ? "🏦" : "📱"} {x.nombre}</div>
                      {!x.activa && <span style={{ fontSize: 9, fontWeight: 600, color: "#888", background: "#f0f0f0", borderRadius: 4, padding: "1px 5px" }}>INACTIVA</span>}
                    </div>
                    <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5, marginTop: 8 }}>Saldo según sistema</div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span style={{ fontSize: 20, fontWeight: 700, color: x.descubierto ? "#c0392b" : "#333" }}>{money(x.saldo_sistema)}</span>
                      {x.descubierto && <span style={{ fontSize: 9, fontWeight: 700, color: "#c0392b", background: "#fdecea", borderRadius: 4, padding: "2px 6px" }}>DESCUBIERTO</span>}
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#666", marginTop: 6 }}>
                      <span>Conciliado</span><b style={{ color: "#1d8a4e" }}>{money(x.saldo_conciliado)}</b>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: "#666", marginTop: 2 }}>
                      <span>Sin conciliar ({x.sin_conciliar})</span><b style={{ color: x.sin_conciliar ? "#b45309" : "#999" }}>{money(x.monto_sin_conciliar)}</b>
                    </div>
                  </div>
                ))}
              </div>
            )}

          {/* Detalle de la cuenta elegida */}
          {c && (
            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
                <div>
                  <div style={{ fontSize: 16, fontWeight: 700, color: "#333" }}>{c.tipo === "banco" ? "🏦" : "📱"} {c.nombre}</div>
                  <div style={{ fontSize: 12, color: "#888" }}>{c.tipo === "banco" ? "Banco" : "Billetera"} · saldo inicial {money(c.saldo_inicial)} al {c.fecha_saldo_inicial}{c.notas ? ` · ${c.notas}` : ""}</div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {c.activa && <button style={btnSt("#1d8a4e", "#eafaf1")} onClick={() => abrirNuevoMov("ingreso")}>+ Nuevo ingreso</button>}
                  {c.activa && <button style={btnSt("#c0392b", "#fdecea")} onClick={() => abrirNuevoMov("egreso")}>− Nuevo egreso</button>}
                  {c.activa && <button style={btnSt("#2563eb", "#eff6ff")} onClick={abrirTransf}>⇄ Transferencia</button>}
                  <button style={btnSt("#555", "#fff")} onClick={() => abrirEditarCuenta(c)}>✏️ Editar cuenta</button>
                  {c.activa ? <button style={btnSt("#888", "#fff")} onClick={() => desactivar(c)}>Desactivar</button> : <button style={btnSt("#1d8a4e", "#fff")} onClick={() => activar(c)}>Activar</button>}
                  {det.movimientos.length > 0 && <button style={btnSt("#1d8a4e", "#eafaf1")} onClick={exportar}>📊 Excel</button>}
                </div>
              </div>

              {/* Conciliación contra el extracto */}
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", background: "#fafaf8", border: "1px solid #eee", borderRadius: 8, padding: "10px 12px", marginBottom: 12, fontSize: 13 }}>
                <span>Saldo conciliado: <b style={{ color: "#1d8a4e" }}>{money(c.saldo_conciliado)}</b></span>
                <label style={{ display: "flex", alignItems: "center", gap: 6, color: "#666" }}>
                  Saldo según extracto
                  <input type="number" step="0.01" style={{ width: 140, fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={extracto} onChange={e => setExtracto(e.target.value)} placeholder="0.00" />
                </label>
                {diferencia !== null && (Math.abs(diferencia) < 0.01
                  ? <span style={{ color: "#1d8a4e", fontWeight: 700 }}>✓ Cuadra con el extracto</span>
                  : <span style={{ color: "#c0392b", fontWeight: 700 }}>Diferencia: {money(diferencia)}</span>)}
              </div>

              {/* Filtros */}
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
                <input type="date" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fDesde} onChange={e => setFDesde(e.target.value)} />
                <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
                <input type="date" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fHasta} onChange={e => setFHasta(e.target.value)} />
                <AtajosFecha desde={fDesde} hasta={fHasta} setDesde={setFDesde} setHasta={setFHasta} />
                <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#666", cursor: "pointer" }}>
                  <input type="checkbox" checked={soloSin} onChange={e => setSoloSin(e.target.checked)} /> Solo sin conciliar
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#666", cursor: "pointer" }}>
                  <input type="checkbox" checked={incluirAnulados} onChange={e => setIncluirAnulados(e.target.checked)} /> Incluir anulados
                </label>
                {(fDesde || fHasta || soloSin || incluirAnulados) && <button style={miniBtn("#c0392b", "#fff")} onClick={() => { setFDesde(""); setFHasta(""); setSoloSin(false); setIncluirAnulados(false); }}>✕ Limpiar</button>}
              </div>

              {marcados.length > 0 && (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 10, fontSize: 12, color: "#555" }}>
                  <b>{marcados.length} {marcados.length === 1 ? "elegido" : "elegidos"}</b>
                  <button style={btnSt("#1d8a4e", "#eafaf1")} onClick={() => conciliar(marcados, true)}>✓ Conciliar</button>
                  <button style={btnSt("#b45309", "#fff7ed")} onClick={() => conciliar(marcados, false)}>Desconciliar</button>
                  <button style={btnSt("#888", "#fff")} onClick={() => setMarcados([])}>Limpiar selección</button>
                </div>
              )}

              {/* Movimientos */}
              <div style={{ overflowX: "auto", border: "1px solid #eee", borderRadius: 8 }}>
                <div style={{ minWidth: 960 }}>
                  <div style={{ display: "grid", gridTemplateColumns: cols, gap: 8, padding: "9px 12px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase", alignItems: "center" }}>
                    <input type="checkbox" aria-label="Elegir todos" checked={todosMarcados} onChange={e => setMarcados(e.target.checked ? visiblesMarcables : [])} />
                    <div>Fecha</div><div>Concepto</div><div style={{ textAlign: "right" }}>Ingreso</div><div style={{ textAlign: "right" }}>Egreso</div><div style={{ textAlign: "right" }}>Saldo</div><div>Conciliado</div><div></div>
                  </div>
                  {loadingDet ? <div style={{ padding: 16, color: "#aaa", fontSize: 13 }}>Cargando…</div>
                    : det.movimientos.length === 0 ? <div style={{ padding: 16, color: "#aaa", fontSize: 13 }}>No hay movimientos para los filtros elegidos.</div>
                    : det.movimientos.map(m => {
                      const anulado = m.estado === "anulado";
                      return (
                        <div key={m.id} style={{ display: "grid", gridTemplateColumns: cols, gap: 8, padding: "9px 12px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center", opacity: anulado ? 0.55 : 1, background: marcados.includes(m.id) ? "#fff8f1" : "transparent" }}>
                          <input type="checkbox" aria-label={`Elegir ${m.concepto}`} disabled={anulado} checked={marcados.includes(m.id)} onChange={() => toggleMarcado(m.id)} />
                          <div style={{ color: "#666" }}>{m.fecha}</div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ color: "#333", textDecoration: anulado ? "line-through" : "none" }}>{m.concepto}</div>
                            <div style={{ fontSize: 11, color: "#999" }}>
                              {ORIGEN_LABEL[m.origen_tipo] || m.origen_tipo}{m.transferencia_id ? ` #${m.transferencia_id}` : ""}{m.contraparte ? ` · ${m.contraparte_tipo === "caja" ? "caja " : ""}${m.contraparte}` : ""}{m.usuario ? ` · ${m.usuario}` : ""}
                            </div>
                            {anulado && <div style={{ fontSize: 11, color: "#c0392b" }}>Anulado{m.motivo_anulacion ? `: ${m.motivo_anulacion}` : ""}</div>}
                          </div>
                          <div style={{ textAlign: "right", fontWeight: 600, color: "#1d8a4e" }}>{m.tipo === "ingreso" ? money(m.monto) : ""}</div>
                          <div style={{ textAlign: "right", fontWeight: 600, color: "#c0392b" }}>{m.tipo === "egreso" ? money(m.monto) : ""}</div>
                          <div style={{ textAlign: "right", color: m.saldo_acumulado < 0 ? "#c0392b" : "#333" }}>{m.saldo_acumulado === null ? "—" : money(m.saldo_acumulado)}</div>
                          <div>
                            {!anulado && (m.conciliado
                              ? <button style={miniBtn("#1d8a4e", "#eafaf1")} title={`${m.conciliado_por || ""} · ${m.conciliado_at ? new Date(m.conciliado_at).toLocaleString("es-AR") : ""} — clic para desconciliar`} onClick={() => conciliar([m.id], false)}>✓ Conciliado</button>
                              : <button style={miniBtn("#999", "#fff")} title="Clic para conciliar" onClick={() => conciliar([m.id], true)}>Pendiente</button>)}
                          </div>
                          <div style={{ display: "flex", gap: 4, justifyContent: "flex-end", flexWrap: "wrap" }}>
                            {m.editable && <button style={miniBtn("#555", "#fff")} onClick={() => abrirEditarMov(m)}>Editar</button>}
                            {m.editable && <button style={miniBtn("#c0392b", "#fdecea")} onClick={() => anularMov(m)}>Anular</button>}
                            {m.origen_tipo === "transferencia" && !anulado && !m.conciliado && <button style={miniBtn("#c0392b", "#fdecea")} onClick={() => anularTransf(m)}>Anular transf.</button>}
                          </div>
                        </div>
                      );
                    })}
                </div>
              </div>
            </div>
          )}

          {/* Modal cuenta */}
          {modalCuenta && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => !guardando && setModalCuenta(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 460 }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 16 }}>{modalCuenta.id ? "Editar cuenta" : "Nueva cuenta"}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div>
                    <label style={labelSt}>Nombre</label>
                    <input style={inputSt} placeholder="Ej. Galicia CC, Mercado Pago" value={modalCuenta.nombre} onChange={e => setModalCuenta(f => ({ ...f, nombre: e.target.value }))} />
                  </div>
                  <div>
                    <label style={labelSt}>Tipo</label>
                    <select style={inputSt} value={modalCuenta.tipo} disabled={!!modalCuenta.id} onChange={e => setModalCuenta(f => ({ ...f, tipo: e.target.value }))}>
                      <option value="banco">Banco</option>
                      <option value="billetera">Billetera</option>
                    </select>
                  </div>
                  <div style={{ display: "flex", gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <label style={labelSt}>Saldo inicial</label>
                      <input type="number" step="0.01" style={inputSt} disabled={modalCuenta.bloqueaSaldo} value={modalCuenta.saldo_inicial} onChange={e => setModalCuenta(f => ({ ...f, saldo_inicial: e.target.value }))} />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label style={labelSt}>Al día</label>
                      <input type="date" style={inputSt} disabled={modalCuenta.bloqueaSaldo} value={modalCuenta.fecha_saldo_inicial} onChange={e => setModalCuenta(f => ({ ...f, fecha_saldo_inicial: e.target.value }))} />
                    </div>
                  </div>
                  {modalCuenta.bloqueaSaldo && <div style={{ fontSize: 11, color: "#999", marginTop: -6 }}>La cuenta tiene movimientos conciliados: el saldo inicial y su fecha ya no se cambian.</div>}
                  <div>
                    <label style={labelSt}>Notas (opcional)</label>
                    <input style={inputSt} placeholder="CBU, alias, titular…" value={modalCuenta.notas} onChange={e => setModalCuenta(f => ({ ...f, notas: e.target.value }))} />
                  </div>
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={guardando} onClick={() => setModalCuenta(null)}>Cancelar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardarCuenta}>{guardando ? "Guardando…" : "Guardar"}</button>
                </div>
              </div>
            </div>
          )}

          {/* Modal movimiento manual */}
          {modalMov && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => !guardando && setModalMov(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 460 }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 4 }}>{modalMov.id ? "Editar movimiento" : modalMov.tipo === "ingreso" ? "Nuevo ingreso" : "Nuevo egreso"}</div>
                <div style={{ fontSize: 12, color: "#888", marginBottom: 16 }}>{c ? c.nombre : ""}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  {modalMov.id && (
                    <div>
                      <label style={labelSt}>Tipo</label>
                      <select style={inputSt} value={modalMov.tipo} onChange={e => setModalMov(f => ({ ...f, tipo: e.target.value }))}>
                        <option value="ingreso">Ingreso</option>
                        <option value="egreso">Egreso</option>
                      </select>
                    </div>
                  )}
                  <div style={{ display: "flex", gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <label style={labelSt}>Fecha (la del banco)</label>
                      <input type="date" style={inputSt} value={modalMov.fecha} onChange={e => setModalMov(f => ({ ...f, fecha: e.target.value }))} />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label style={labelSt}>Monto</label>
                      <input type="number" min="0" step="0.01" style={inputSt} placeholder="0.00" value={modalMov.monto} onChange={e => setModalMov(f => ({ ...f, monto: e.target.value }))} />
                    </div>
                  </div>
                  <div>
                    <label style={labelSt}>Concepto</label>
                    <input style={inputSt} placeholder={modalMov.tipo === "ingreso" ? "Ej. Liquidación Mercado Pago, cobro corporativo…" : "Ej. Comisión bancaria, impuesto débitos y créditos…"} value={modalMov.concepto} onChange={e => setModalMov(f => ({ ...f, concepto: e.target.value }))} />
                  </div>
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={guardando} onClick={() => setModalMov(null)}>Cancelar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardarMov}>{guardando ? "Guardando…" : "Guardar"}</button>
                </div>
              </div>
            </div>
          )}

          {/* Modal transferencia */}
          {modalTransf && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => !guardando && setModalTransf(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 480 }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 16 }}>Transferencia</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div>
                    <label style={labelSt}>Tipo</label>
                    <select style={inputSt} value={modalTransf.modo} onChange={e => setModalTransf(f => ({ ...f, modo: e.target.value }))}>
                      <option value="cuentas">Entre cuentas</option>
                      <option value="deposito">Depositar efectivo de una caja en la cuenta</option>
                      <option value="retiro">Retirar de la cuenta a una caja</option>
                    </select>
                  </div>
                  {modalTransf.modo === "cuentas" ? (
                    <div style={{ display: "flex", gap: 12 }}>
                      <div style={{ flex: 1 }}>
                        <label style={labelSt}>Desde la cuenta</label>
                        <select style={inputSt} value={modalTransf.cuenta_origen_id} onChange={e => setModalTransf(f => ({ ...f, cuenta_origen_id: e.target.value }))}>
                          <option value="">Elegir…</option>
                          {activas.map(x => <option key={x.id} value={x.id}>{x.nombre}</option>)}
                        </select>
                      </div>
                      <div style={{ flex: 1 }}>
                        <label style={labelSt}>A la cuenta</label>
                        <select style={inputSt} value={modalTransf.cuenta_destino_id} onChange={e => setModalTransf(f => ({ ...f, cuenta_destino_id: e.target.value }))}>
                          <option value="">Elegir…</option>
                          {activas.map(x => <option key={x.id} value={x.id}>{x.nombre}</option>)}
                        </select>
                      </div>
                    </div>
                  ) : (
                    <div style={{ display: "flex", gap: 12 }}>
                      <div style={{ flex: 1 }}>
                        <label style={labelSt}>{modalTransf.modo === "deposito" ? "Desde la caja" : "A la caja"}</label>
                        <select style={inputSt} value={modalTransf.caja} onChange={e => setModalTransf(f => ({ ...f, caja: e.target.value }))}>
                          <option value="">Elegir caja…</option>
                          {CAJAS_TES.map(x => <option key={x} value={x}>{x}</option>)}
                        </select>
                      </div>
                      <div style={{ flex: 1 }}>
                        <label style={labelSt}>{modalTransf.modo === "deposito" ? "A la cuenta" : "Desde la cuenta"}</label>
                        <select style={inputSt} value={modalTransf.cuenta_id} onChange={e => setModalTransf(f => ({ ...f, cuenta_id: e.target.value }))}>
                          <option value="">Elegir…</option>
                          {activas.map(x => <option key={x.id} value={x.id}>{x.nombre}</option>)}
                        </select>
                      </div>
                    </div>
                  )}
                  <div style={{ display: "flex", gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <label style={labelSt}>Fecha en la cuenta</label>
                      <input type="date" style={inputSt} value={modalTransf.fecha} onChange={e => setModalTransf(f => ({ ...f, fecha: e.target.value }))} />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label style={labelSt}>Monto</label>
                      <input type="number" min="0" step="0.01" style={inputSt} placeholder="0.00" value={modalTransf.monto} onChange={e => setModalTransf(f => ({ ...f, monto: e.target.value }))} />
                    </div>
                  </div>
                  <div>
                    <label style={labelSt}>Concepto (opcional)</label>
                    <input style={inputSt} placeholder="Ej. Depósito recaudación del fin de semana" value={modalTransf.concepto} onChange={e => setModalTransf(f => ({ ...f, concepto: e.target.value }))} />
                  </div>
                  {modalTransf.modo !== "cuentas" && <div style={{ fontSize: 11, color: "#999" }}>En la caja se registra con fecha de hoy (cae en el día abierto); en la cuenta, con la fecha elegida.</div>}
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={guardando} onClick={() => setModalTransf(null)}>Cancelar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardarTransf}>{guardando ? "Guardando…" : "Registrar transferencia"}</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ─── RRHH — Fase 1 (empleados, liquidaciones, novedades, reporte) ─────
    // SOLO superadmin (gate en el menú + guard VISTAS_SOLO_SUPERADMIN + backend). No calcula sueldos.
    const RRHH_LOCALES = ["A. Thomas", "French", "Administración"];
    const RRHH_TIPO_LABEL = { adelanto: "Adelanto", hora_extra: "Hora extra", bono: "Bono", descuento: "Descuento", otro: "Otro" };
    // Con pago (origen + medio): adelanto y adicionales fuera del recibo. El descuento es solo registro.
    const RRHH_TIPOS_CON_PAGO = ["adelanto", "hora_extra", "bono", "otro"];
    // Origen de una novedad: los registros viejos sin origen se ven como "Externo"; el descuento no tiene.
    const rrhhOrigenNovedad = (n) => (RRHH_TIPOS_CON_PAGO.includes(n.tipo) ? (n.caja_origen || n.cuenta_nombre || "Externo") : "Solo registro");
    const rrhhMoney = (n) => "$" + Number(n || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const rrhhMesActual = (() => { const h = new Date(); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}`; })();
    const rrhhHoy = (() => { const h = new Date(); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}-${String(h.getDate()).padStart(2, "0")}`; })();
    const EMPLEADO_FORM_VACIO = {
      nombre: "", dni: "", cuil: "", fecha_nacimiento: "", domicilio: "", telefono: "", email: "",
      contacto_emergencia: "", local: "", puesto: "", categoria_convenio: "", jornada: "",
      fecha_ingreso: "", cbu_alias: "",
    };

    function RrhhMensaje({ mensaje }) {
      if (!mensaje) return null;
      return <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>;
    }

    // ── Empleados (fichas) ──
    function VistaEmpleados({ usuario, onVolver }) {
      const [empleados, setEmpleados] = useState([]);
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      const [incluirInactivos, setIncluirInactivos] = useState(false);
      const [filtroLocal, setFiltroLocal] = useState("");
      const [modal, setModal] = useState(null);        // null | "nuevo" | "editar"
      const [editandoId, setEditandoId] = useState(null);
      const [form, setForm] = useState(EMPLEADO_FORM_VACIO);
      const [guardando, setGuardando] = useState(false);

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3500); }
      const setCampo = (k, v) => setForm(f => ({ ...f, [k]: v }));

      async function cargar() {
        setLoading(true);
        try {
          const res = await axios.get(`${API}/api/rrhh/empleados`, { params: incluirInactivos ? { incluirInactivos: "1" } : {} });
          setEmpleados(res.data);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando empleados", "error"); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, [incluirInactivos]);

      function abrirNuevo() { setForm(EMPLEADO_FORM_VACIO); setEditandoId(null); setModal("nuevo"); }
      function abrirEditar(e) {
        const f = { ...EMPLEADO_FORM_VACIO };
        for (const k of Object.keys(EMPLEADO_FORM_VACIO)) f[k] = e[k] || "";
        setForm(f); setEditandoId(e.id); setModal("editar");
      }

      async function guardar() {
        if (!form.nombre.trim()) { mostrarMensaje("El nombre es obligatorio", "error"); return; }
        if (form.cuil && !/^\d{11}$/.test(form.cuil.replace(/\D/g, ""))) { mostrarMensaje("El CUIL debe tener 11 dígitos", "error"); return; }
        setGuardando(true);
        const payload = { ...form, usuario: usuario.nombre_completo };
        try {
          if (modal === "editar") await axios.patch(`${API}/api/rrhh/empleados/${editandoId}`, payload);
          else await axios.post(`${API}/api/rrhh/empleados`, payload);
          setModal(null); await cargar(); mostrarMensaje("Empleado guardado");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando", "error"); }
        setGuardando(false);
      }
      async function darBaja(e) {
        const fecha = window.prompt(`Dar de baja a ${e.nombre}.\nFecha de egreso (YYYY-MM-DD, vacío = solo inactivar):`, rrhhHoy);
        if (fecha === null) return;
        if (fecha.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(fecha.trim())) { mostrarMensaje("Fecha inválida", "error"); return; }
        try {
          await axios.post(`${API}/api/rrhh/empleados/${e.id}/baja`, { fecha_egreso: fecha.trim() || undefined, usuario: usuario.nombre_completo });
          await cargar(); mostrarMensaje("Empleado dado de baja");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error dando de baja", "error"); }
      }
      async function reactivar(e) {
        try { await axios.patch(`${API}/api/rrhh/empleados/${e.id}`, { activo: true, usuario: usuario.nombre_completo }); await cargar(); mostrarMensaje("Empleado reactivado"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error reactivando", "error"); }
      }

      const lista = empleados.filter(e => !filtroLocal || e.local === filtroLocal);
      const inp = { width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" };
      const lbl = { fontSize: 12, color: "#888", display: "block", marginBottom: 4 };
      const campoF = (k, label, tipo = "text") => (
        <div><label style={lbl}>{label}</label><input type={tipo} style={inp} value={form[k]} onChange={ev => setCampo(k, ev.target.value)} /></div>
      );

      return (
        <div style={{ padding: 24, maxWidth: 1000, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🧑‍🍳 Empleados</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={abrirNuevo}>+ Nuevo empleado</button>
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          <RrhhMensaje mensaje={mensaje} />

          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={filtroLocal} onChange={e => setFiltroLocal(e.target.value)}>
              <option value="">Todos los locales</option>
              {RRHH_LOCALES.map(l => <option key={l} value={l}>{l}</option>)}
            </select>
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#666", cursor: "pointer" }}>
              <input type="checkbox" checked={incluirInactivos} onChange={e => setIncluirInactivos(e.target.checked)} /> Incluir inactivos
            </label>
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 130px 130px 140px 120px", gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
              <div>Nombre</div><div>Local</div><div>Puesto</div><div>Ingreso</div><div></div>
            </div>
            {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : lista.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay empleados.</div>
              : lista.map(e => (
                <div key={e.id} style={{ display: "grid", gridTemplateColumns: "1fr 130px 130px 140px 120px", gap: 8, padding: "10px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center", opacity: e.activo ? 1 : 0.55 }}>
                  <div style={{ color: "#333", fontWeight: 500, cursor: "pointer" }} onClick={() => abrirEditar(e)}>
                    {e.nombre}
                    {!e.activo && <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 600, color: "#888", background: "#eee", borderRadius: 4, padding: "1px 5px" }}>INACTIVO</span>}
                  </div>
                  <div style={{ color: "#666" }}>{e.local || "—"}</div>
                  <div style={{ color: "#666" }}>{e.puesto || "—"}</div>
                  <div style={{ color: "#999", fontSize: 12 }}>{e.fecha_ingreso || "—"}</div>
                  <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                    <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} onClick={() => abrirEditar(e)}>Ver</button>
                    {e.activo
                      ? <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => darBaja(e)}>Baja</button>
                      : <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={() => reactivar(e)}>Reactivar</button>}
                  </div>
                </div>
              ))}
          </div>

          {modal && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }} onClick={() => !guardando && setModal(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 620, margin: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 16 }}>{modal === "editar" ? "Ficha del empleado" : "Nuevo empleado"}</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                  <div style={{ gridColumn: "1 / -1" }}>{campoF("nombre", "Nombre completo *")}</div>
                  {campoF("dni", "DNI")}
                  {campoF("cuil", "CUIL (11 dígitos)")}
                  {campoF("fecha_nacimiento", "Fecha de nacimiento", "date")}
                  {campoF("telefono", "Teléfono")}
                  <div style={{ gridColumn: "1 / -1" }}>{campoF("domicilio", "Domicilio")}</div>
                  {campoF("email", "Email")}
                  {campoF("contacto_emergencia", "Contacto de emergencia")}
                  <div>
                    <label style={lbl}>Local</label>
                    <select style={inp} value={form.local} onChange={ev => setCampo("local", ev.target.value)}>
                      <option value="">—</option>
                      {RRHH_LOCALES.map(l => <option key={l} value={l}>{l}</option>)}
                    </select>
                  </div>
                  {campoF("puesto", "Puesto")}
                  {campoF("categoria_convenio", "Categoría de convenio")}
                  {campoF("jornada", "Jornada")}
                  {campoF("fecha_ingreso", "Fecha de ingreso", "date")}
                  <div style={{ gridColumn: "1 / -1" }}>{campoF("cbu_alias", "CBU / Alias")}</div>
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={guardando} onClick={() => setModal(null)}>Cancelar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardar}>{guardando ? "Guardando…" : "Guardar"}</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ── Liquidaciones (grilla mensual: una por empleado y mes) ──
    const RRHH_ESTADO_PAGO = {
      pendiente: { label: "Pendiente", bg: "#fef3c7", color: "#b45309" },
      parcial:   { label: "Pago parcial", bg: "#dbeafe", color: "#1d4ed8" },
      pagada:    { label: "Pagada", bg: "#eafaf1", color: "#1d8a4e" },
    };
    const MEDIOS_PAGO_SUELDO = ["Efectivo", "Transferencia", "Mercado Pago", "Otro"];
    // Tesorería B2: origen de la plata (caja / cuenta / externo) y medio sugerido según la cuenta (editable).
    const rrhhOrigenTxt = (p) => p.caja_origen || p.cuenta_nombre || "Externo";
    const rrhhMedioDeCuenta = (cuentas, id) => ((cuentas.find(c => String(c.id) === String(id)) || {}).tipo === "billetera" ? "Mercado Pago" : "Transferencia");
    const RRHH_FORMA = { banco: { label: "Banco", color: "#2563eb", bg: "#eff6ff" }, efectivo: { label: "Efectivo", color: "#1d8a4e", bg: "#eafaf1" } };
    const rrhhLbl = { fontSize: 12, color: "#888", display: "block", marginBottom: 4 };
    const rrhhInp = { width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" };
    function VistaLiquidaciones({ usuario, onVolver }) {
      const [periodo, setPeriodo] = useState(rrhhMesActual);
      const [empleados, setEmpleados] = useState([]);
      const [liquid, setLiquid] = useState({});        // empleado_id -> liquidacion existente (con pagos/pagado/saldo/estado_pago)
      const [edits, setEdits] = useState({});          // empleado_id -> {bruto,no_remunerativo,deducciones,neto,contribuciones}
      const [loading, setLoading] = useState(true);
      const [savingId, setSavingId] = useState(null);
      const [mensaje, setMensaje] = useState(null);
      const [expandedId, setExpandedId] = useState(null);   // empleado_id con historial de pagos abierto
      // Modal de pago: simple o dividido (Banco + Efectivo en una sola transacción)
      const [pagoLiq, setPagoLiq] = useState(null);        // liquidacion en pago | null
      const pagoVacio = (saldo) => ({
        fecha: rrhhHoy, dividido: false, monto: saldo, medioPago: "Efectivo", origen: "externo", cajaOrigen: "", cuentaId: "",
        banco: { monto: "", origen: "externo", cuentaId: "", medioPago: "Transferencia" },
        efectivo: { monto: "", origen: "externo", cajaOrigen: "", medioPago: "Efectivo" },
      });
      const [pagoForm, setPagoForm] = useState(pagoVacio(""));
      const [pagoGuardando, setPagoGuardando] = useState(false);
      const [cuentas, setCuentas] = useState([]);           // cuentas de tesorería activas (id, nombre, tipo)

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 4000); }
      const vacio = { bruto: "", no_remunerativo: "", deducciones: "", neto: "", contribuciones: "" };

      async function cargar() {
        setLoading(true);
        try {
          const [re, rl] = await Promise.all([
            axios.get(`${API}/api/rrhh/empleados`),
            axios.get(`${API}/api/rrhh/liquidaciones`, { params: { periodo } }),
          ]);
          setEmpleados(re.data);
          const map = {}, ed = {};
          for (const l of rl.data) {
            map[l.empleado_id] = l;
            ed[l.empleado_id] = { bruto: String(l.bruto), no_remunerativo: String(l.no_remunerativo), deducciones: String(l.deducciones), neto: String(l.neto), contribuciones: String(l.contribuciones) };
          }
          setLiquid(map); setEdits(ed);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando liquidaciones", "error"); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, [periodo]);
      useEffect(() => { axios.get(`${API}/api/tesoreria/cuentas-activas`).then(r => setCuentas(r.data)).catch(() => {}); }, []);

      const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
      const getRow = (id) => edits[id] || vacio;
      const setRow = (id, k, v) => setEdits(e => ({ ...e, [id]: { ...(e[id] || vacio), [k]: v } }));
      const costoRow = (r) => num(r.bruto) + num(r.no_remunerativo) + num(r.contribuciones);
      const netoNoCierra = (r) => Math.abs(num(r.neto) - (num(r.bruto) + num(r.no_remunerativo) - num(r.deducciones))) > 1;

      async function guardarRow(emp) {
        const r = getRow(emp.id);
        setSavingId(emp.id);
        const payload = {
          empleado_id: emp.id, periodo,
          bruto: num(r.bruto), no_remunerativo: num(r.no_remunerativo), deducciones: num(r.deducciones),
          neto: num(r.neto), contribuciones: num(r.contribuciones), usuario: usuario.nombre_completo,
        };
        try {
          const existe = liquid[emp.id];
          const res = existe
            ? await axios.patch(`${API}/api/rrhh/liquidaciones/${existe.id}`, payload)
            : await axios.post(`${API}/api/rrhh/liquidaciones`, payload);
          await cargar();
          mostrarMensaje(res.data?.aviso ? `Guardado. ⚠️ ${res.data.aviso}` : "Liquidación guardada", res.data?.aviso ? "error" : "ok");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando", "error"); }
        setSavingId(null);
      }

      const CAJAS_PAGO = ["A. Thomas", "French", "Administración", "Fondo Fijo A. Thomas", "Fondo Fijo French"]
        .filter(c => c !== "Administración" || usuario.rol === "superadmin");
      // El origen arranca SIEMPRE en "Externo". Caja → medio "Efectivo"; Cuenta → "Transferencia" ("Mercado Pago" si es
      // billetera). El medio queda editable.
      function abrirPago(liq) {
        setPagoForm(pagoVacio(String(Number(liq.saldo).toFixed(2))));
        setPagoLiq(liq);
      }
      const setPago = (k, v) => setPagoForm(f => ({ ...f, [k]: v }));
      const setParte = (parte, cambios) => setPagoForm(f => ({ ...f, [parte]: { ...f[parte], ...cambios } }));
      function cambiarOrigenSimple(o) {
        setPagoForm(f => ({ ...f, origen: o, ...(o === "caja" ? { medioPago: "Efectivo" } : o === "cuenta" ? { medioPago: rrhhMedioDeCuenta(cuentas, f.cuentaId) } : {}) }));
      }
      const parteBody = (p) => ({
        monto: Number(p.monto), medioPago: p.medioPago,
        cajaOrigen: p.origen === "caja" ? p.cajaOrigen : "", cuentaId: p.origen === "cuenta" ? Number(p.cuentaId) : null,
      });
      async function registrarPago() {
        const f = pagoForm;
        const faltaOrigen = (p, nombre) => (p.origen === "caja" && !p.cajaOrigen ? `Elegí de qué caja sale${nombre}` : p.origen === "cuenta" && !p.cuentaId ? `Elegí de qué cuenta sale${nombre}` : "");
        let body;
        if (f.dividido) {
          if (!(Number(f.banco.monto) > 0) || !(Number(f.efectivo.monto) > 0)) { mostrarMensaje("En el pago dividido, las dos partes tienen que tener monto", "error"); return; }
          const falta = faltaOrigen(f.banco, " la parte de banco") || faltaOrigen(f.efectivo, " la parte de efectivo");
          if (falta) { mostrarMensaje(falta, "error"); return; }
          if (Number(f.banco.monto) + Number(f.efectivo.monto) > Number(pagoLiq.saldo) + 1) { mostrarMensaje(`Las dos partes superan el saldo (${rrhhMoney(pagoLiq.saldo)})`, "error"); return; }
          body = { fecha: f.fecha, partes: [parteBody(f.banco), parteBody(f.efectivo)] };
        } else {
          if (!(Number(f.monto) > 0)) { mostrarMensaje("El monto debe ser mayor a 0", "error"); return; }
          const falta = faltaOrigen(f, "");
          if (falta) { mostrarMensaje(falta, "error"); return; }
          body = { fecha: f.fecha, ...parteBody(f) };
        }
        setPagoGuardando(true);
        try {
          await axios.post(`${API}/api/rrhh/liquidaciones/${pagoLiq.id}/pagos`, body);
          setPagoLiq(null); await cargar(); mostrarMensaje(f.dividido ? "Pago dividido registrado (banco + efectivo)" : "Pago registrado");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error registrando el pago", "error"); }
        setPagoGuardando(false);
      }
      async function anularPago(p, empNombre) {
        const efecto = p.caja_origen ? `\nSe repone ${rrhhMoney(p.monto)} en la caja ${p.caja_origen}.` : p.cuenta_nombre ? `\nSe anula el egreso en la cuenta ${p.cuenta_nombre}.` : "";
        const motivo = window.prompt(`Anular pago de ${rrhhMoney(p.monto)} (${empNombre}).${efecto}\nMotivo:`);
        if (motivo === null) return;
        if (!motivo.trim()) { mostrarMensaje("El motivo es obligatorio", "error"); return; }
        try {
          await axios.post(`${API}/api/rrhh/pagos/${p.id}/anular`, { motivo: motivo.trim() });
          await cargar(); mostrarMensaje("Pago anulado" + (p.caja_origen ? " (repuesto en caja)" : p.cuenta_nombre ? " (anulado también en la cuenta)" : ""));
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error anulando", "error"); }
      }
      // Excel de las liquidaciones del período, con el desglose banco / efectivo de lo pagado (informativo).
      function exportar() {
        const datos = empleados.map(e => liquid[e.id]).filter(Boolean).map(l => ({
          "Empleado": l.empleado_nombre, "Local": l.empleado_local || "", "Período": l.periodo,
          "Bruto": Number(l.bruto), "No remunerativo": Number(l.no_remunerativo), "Deducciones": Number(l.deducciones), "Neto": Number(l.neto),
          "Contribuciones": Number(l.contribuciones), "Costo": Number(l.bruto) + Number(l.no_remunerativo) + Number(l.contribuciones),
          "Pagado": Number(l.pagado), "Banco": Number(l.pagado_banco || 0), "Efectivo": Number(l.pagado_efectivo || 0), "Saldo": Number(l.saldo),
          "Adicionales del período (informativo)": Number(l.adicionales_periodo || 0),
          "Estado": (RRHH_ESTADO_PAGO[l.estado_pago] || {}).label || l.estado_pago,
        }));
        exportarExcel(`liquidaciones_${periodo}.xlsx`, [{ name: "Liquidaciones", data: datos }]);
      }

      const totalMes = empleados.reduce((a, e) => a + costoRow(getRow(e.id)), 0);
      // A pagar / pagado / pendiente sobre las liquidaciones ya cargadas del mes.
      const liqsMes = empleados.map(e => liquid[e.id]).filter(Boolean);
      const totalAPagar = liqsMes.reduce((a, l) => a + Number(l.neto), 0);
      const totalPagado = liqsMes.reduce((a, l) => a + Number(l.pagado || 0), 0);
      const totalPendiente = totalAPagar - totalPagado;
      const totalBanco = liqsMes.reduce((a, l) => a + Number(l.pagado_banco || 0), 0);
      const totalEfectivo = liqsMes.reduce((a, l) => a + Number(l.pagado_efectivo || 0), 0);
      const inpN ={ width: "100%", fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", boxSizing: "border-box", textAlign: "right" };
      const GRID = "150px repeat(5, 84px) 92px 92px 92px 100px 150px";

      return (
        <div style={{ padding: 24, maxWidth: 1250, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🧾 Liquidaciones</div>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ fontSize: 12, color: "#888" }}>Período</span>
              <input type="month" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={periodo} onChange={e => setPeriodo(e.target.value)} />
              {liqsMes.length > 0 && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={exportar}>📊 Excel</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          <RrhhMensaje mensaje={mensaje} />

          <div style={{ display: "flex", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
            <div style={{ flex: "1 1 180px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "12px 16px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Costo total del mes</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: "#c0392b" }}>{rrhhMoney(totalMes)}</div>
              <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>bruto + no rem. + contrib.</div>
            </div>
            <div style={{ flex: "1 1 180px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "12px 16px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>A pagar (neto)</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: "#333" }}>{rrhhMoney(totalAPagar)}</div>
            </div>
            <div style={{ flex: "1 1 180px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "12px 16px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Pagado</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: "#1d8a4e" }}>{rrhhMoney(totalPagado)}</div>
              {totalPagado > 0 && <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>Banco {rrhhMoney(totalBanco)} · Efectivo {rrhhMoney(totalEfectivo)}</div>}
            </div>
            <div style={{ flex: "1 1 180px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "12px 16px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Pendiente</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: "#b45309" }}>{rrhhMoney(totalPendiente)}</div>
            </div>
          </div>

          <div style={{ fontSize: 12, color: "#888", marginBottom: 8 }}>Cargá la liquidación de cada empleado para <b style={{ color: "#333" }}>{periodo}</b>. Lo que queda por pagar = neto − pagos (los adelantos no se restan).</div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ overflowX: "auto" }}>
              <div style={{ minWidth: 1120 }}>
                <div style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
                  <div>Empleado</div><div style={{ textAlign: "right" }}>Bruto</div><div style={{ textAlign: "right" }}>No rem.</div><div style={{ textAlign: "right" }}>Deduc.</div><div style={{ textAlign: "right" }}>Neto</div><div style={{ textAlign: "right" }}>Contrib.</div><div style={{ textAlign: "right" }}>Costo</div><div style={{ textAlign: "right" }}>Pagado</div><div style={{ textAlign: "right" }}>Saldo</div><div>Estado</div><div></div>
                </div>
                {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
                  : empleados.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay empleados activos.</div>
                  : empleados.map(e => {
                    const r = getRow(e.id);
                    const cierra = !netoNoCierra(r);
                    const liq = liquid[e.id];
                    const est = liq ? RRHH_ESTADO_PAGO[liq.estado_pago] : null;
                    const abierto = expandedId === e.id;
                    return (
                      <div key={e.id}>
                        <div style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, padding: "8px 16px", borderBottom: abierto ? "none" : "1px solid #f5f5f5", fontSize: 13, alignItems: "center" }}>
                          <div style={{ color: "#333", fontWeight: 500, fontSize: 12 }}>
                            {e.nombre}
                            {!cierra && <div style={{ fontSize: 10, color: "#c0392b" }}>⚠️ neto no cierra</div>}
                            {liq && Number(liq.pagado) > 0 && <div style={{ fontSize: 10, color: "#888", fontWeight: 400 }}>Banco {rrhhMoney(liq.pagado_banco)} · Efectivo {rrhhMoney(liq.pagado_efectivo)}</div>}
                            {liq && Number(liq.adicionales_periodo) > 0 && <div style={{ fontSize: 10, color: "#8e44ad", fontWeight: 400 }} title="Hora extra, bono y otros fuera del recibo. No cambian el neto ni el saldo.">Adicionales del período {rrhhMoney(liq.adicionales_periodo)}</div>}
                          </div>
                          <input type="number" step="0.01" style={inpN} value={r.bruto} onChange={ev => setRow(e.id, "bruto", ev.target.value)} />
                          <input type="number" step="0.01" style={inpN} value={r.no_remunerativo} onChange={ev => setRow(e.id, "no_remunerativo", ev.target.value)} />
                          <input type="number" step="0.01" style={inpN} value={r.deducciones} onChange={ev => setRow(e.id, "deducciones", ev.target.value)} />
                          <input type="number" step="0.01" style={{ ...inpN, borderColor: cierra ? "#ddd" : "#e6a23c" }} value={r.neto} onChange={ev => setRow(e.id, "neto", ev.target.value)} />
                          <input type="number" step="0.01" style={inpN} value={r.contribuciones} onChange={ev => setRow(e.id, "contribuciones", ev.target.value)} />
                          <div style={{ textAlign: "right", fontWeight: 600, color: "#333", fontSize: 12 }}>{rrhhMoney(costoRow(r))}</div>
                          <div style={{ textAlign: "right", color: "#1d8a4e", fontSize: 12 }}>{liq ? rrhhMoney(liq.pagado) : "—"}</div>
                          <div style={{ textAlign: "right", fontWeight: 600, color: liq && liq.saldo > 1 ? "#b45309" : "#333", fontSize: 12 }}>{liq ? rrhhMoney(liq.saldo) : "—"}</div>
                          <div>
                            {est
                              ? <span style={{ fontSize: 9, fontWeight: 600, color: est.color, background: est.bg, borderRadius: 4, padding: "2px 6px" }}>{est.label}</span>
                              : <span style={{ fontSize: 9, color: "#bbb" }}>sin cargar</span>}
                          </div>
                          <div style={{ display: "flex", gap: 4, justifyContent: "flex-end", flexWrap: "wrap" }}>
                            <button style={{ fontSize: 10, fontWeight: 600, padding: "5px 8px", borderRadius: 6, border: "none", background: savingId === e.id ? "#ccc" : "#F68B32", color: "#fff", cursor: savingId === e.id ? "default" : "pointer" }} disabled={savingId === e.id} onClick={() => guardarRow(e)}>{savingId === e.id ? "…" : "Guardar"}</button>
                            {liq && liq.saldo > 1 && <button style={{ fontSize: 10, fontWeight: 600, padding: "5px 8px", borderRadius: 6, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={() => abrirPago(liq)}>💵 Pago</button>}
                            {liq && (liq.pagos || []).length > 0 && <button style={{ fontSize: 10, padding: "5px 8px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} onClick={() => setExpandedId(abierto ? null : e.id)}>{abierto ? "▾" : `▸ ${(liq.pagos || []).length}`}</button>}
                          </div>
                        </div>
                        {abierto && liq && (
                          <div style={{ padding: "8px 16px 12px 24px", borderBottom: "1px solid #f5f5f5", background: "#fcfcfb" }}>
                            <div style={{ fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>
                              Pagos de esta liquidación <span style={{ textTransform: "none", fontWeight: 600, color: "#555", marginLeft: 6 }}>Banco {rrhhMoney(liq.pagado_banco)} · Efectivo {rrhhMoney(liq.pagado_efectivo)}</span>
                            </div>
                            {(liq.pagos || []).map(p => {
                              const anulado = p.estado === "anulado";
                              const fm = RRHH_FORMA[p.forma] || RRHH_FORMA.banco;
                              return (
                                <div key={p.id} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, padding: "4px 0", opacity: anulado ? 0.55 : 1 }}>
                                  <span style={{ color: "#666", width: 90 }}>{p.fecha}</span>
                                  <span style={{ fontWeight: 600, color: "#333", width: 110, textAlign: "right", textDecoration: anulado ? "line-through" : "none" }}>{rrhhMoney(p.monto)}</span>
                                  <span style={{ width: 64 }}><span style={{ fontSize: 9, fontWeight: 700, color: fm.color, background: fm.bg, borderRadius: 4, padding: "2px 6px" }}>{fm.label}</span></span>
                                  <span style={{ color: "#555", width: 110 }}>{p.medio_pago}</span>
                                  <span style={{ color: "#666", flex: 1 }}>{rrhhOrigenTxt(p)}</span>
                                  {anulado
                                    ? <span style={{ fontSize: 10, color: "#c0392b" }}>Anulado{p.motivo_anulacion ? `: ${p.motivo_anulacion}` : ""}</span>
                                    : <button style={{ fontSize: 10, padding: "3px 8px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => anularPago(p, e.nombre)}>Anular</button>}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
              </div>
            </div>
          </div>

          {/* Modal registrar pago */}
          {pagoLiq && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => !pagoGuardando && setPagoLiq(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 460 }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 4 }}>Registrar pago</div>
                <div style={{ fontSize: 12, color: "#888", marginBottom: 16 }}>{pagoLiq.empleado_nombre} · {pagoLiq.periodo} · queda por pagar <b style={{ color: "#b45309" }}>{rrhhMoney(pagoLiq.saldo)}</b></div>
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div style={{ display: "flex", gap: 6 }}>
                    {[[false, "Pago simple"], [true, "Pago dividido (banco + efectivo)"]].map(([v, t]) => (
                      <button key={t} type="button" style={{ flex: 1, fontSize: 12, fontWeight: 600, padding: "7px 8px", borderRadius: 8, cursor: "pointer", border: `1px solid ${pagoForm.dividido === v ? "#1d8a4e" : "#ddd"}`, background: pagoForm.dividido === v ? "#eafaf1" : "#fff", color: pagoForm.dividido === v ? "#1d8a4e" : "#555" }} onClick={() => setPago("dividido", v)}>{t}</button>
                    ))}
                  </div>
                  <div style={{ display: "flex", gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <label style={rrhhLbl}>Fecha</label>
                      <input type="date" style={rrhhInp} value={pagoForm.fecha} onChange={e => setPago("fecha", e.target.value)} />
                    </div>
                    {!pagoForm.dividido && (
                      <div style={{ flex: 1 }}>
                        <label style={rrhhLbl}>Monto</label>
                        <input type="number" min="0" step="0.01" style={rrhhInp} value={pagoForm.monto} onChange={e => setPago("monto", e.target.value)} />
                      </div>
                    )}
                  </div>
                  {!pagoForm.dividido ? (
                    <>
                      <div>
                        <label style={rrhhLbl}>Origen del dinero</label>
                        <select style={rrhhInp} value={pagoForm.origen} onChange={e => cambiarOrigenSimple(e.target.value)}>
                          <option value="externo">Externo (no toca caja ni cuenta)</option>
                          <option value="caja">Sale de caja</option>
                          <option value="cuenta">Sale de una cuenta (banco / billetera)</option>
                        </select>
                      </div>
                      {pagoForm.origen === "caja" && (
                        <div>
                          <label style={rrhhLbl}>Caja</label>
                          <select style={rrhhInp} value={pagoForm.cajaOrigen} onChange={e => setPago("cajaOrigen", e.target.value)}>
                            <option value="">Elegir caja…</option>
                            {CAJAS_PAGO.map(c => <option key={c} value={c}>{c}</option>)}
                          </select>
                          <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>Registra una salida en la caja con fecha de hoy.</div>
                        </div>
                      )}
                      {pagoForm.origen === "cuenta" && (
                        <div>
                          <label style={rrhhLbl}>Cuenta</label>
                          <select style={rrhhInp} value={pagoForm.cuentaId} onChange={e => { const id = e.target.value; setPagoForm(f => ({ ...f, cuentaId: id, medioPago: rrhhMedioDeCuenta(cuentas, id) })); }}>
                            <option value="">Elegir cuenta…</option>
                            {cuentas.map(c => <option key={c.id} value={c.id}>{c.tipo === "banco" ? "🏦" : "📱"} {c.nombre}</option>)}
                          </select>
                          <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>{cuentas.length ? "Registra un egreso en la cuenta con la fecha del pago." : "No hay cuentas activas: se cargan en Administración → Tesorería."}</div>
                        </div>
                      )}
                      <div>
                        <label style={rrhhLbl}>Medio de pago</label>
                        <select style={rrhhInp} value={pagoForm.medioPago} onChange={e => setPago("medioPago", e.target.value)}>
                          {MEDIOS_PAGO_SUELDO.map(m => <option key={m} value={m}>{m}</option>)}
                        </select>
                      </div>
                      {Number(pagoForm.monto) > 0 && (
                        <div style={{ background: "#fafaf8", border: "1px solid #eee", borderRadius: 8, padding: "10px 12px", fontSize: 12, color: "#555" }}>
                          Se registra un pago de <b>{rrhhMoney(pagoForm.monto)}</b> a <b>{pagoLiq.empleado_nombre}</b>{pagoForm.origen === "caja" && pagoForm.cajaOrigen ? <> con salida de <b>{pagoForm.cajaOrigen}</b></> : pagoForm.origen === "cuenta" && pagoForm.cuentaId ? <> desde <b>{(cuentas.find(c => String(c.id) === String(pagoForm.cuentaId)) || {}).nombre}</b></> : pagoForm.origen === "externo" ? <> (externo)</> : null}. Quedaría por pagar <b>{rrhhMoney(Number(pagoLiq.saldo) - Number(pagoForm.monto))}</b>.
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      {/* Renglón Banco: monto + cuenta o externo */}
                      <div style={{ border: "1px solid #dbeafe", background: "#f8fbff", borderRadius: 8, padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                        <div style={{ fontSize: 12, fontWeight: 700, color: "#2563eb" }}>🏦 Banco</div>
                        <div style={{ display: "flex", gap: 8 }}>
                          <input type="number" min="0" step="0.01" placeholder="Monto" style={{ ...rrhhInp, flex: 1 }} value={pagoForm.banco.monto} onChange={e => setParte("banco", { monto: e.target.value })} />
                          <select style={{ ...rrhhInp, flex: 1 }} value={pagoForm.banco.origen} onChange={e => setParte("banco", { origen: e.target.value })}>
                            <option value="externo">Externo</option>
                            <option value="cuenta">Sale de una cuenta</option>
                          </select>
                        </div>
                        {pagoForm.banco.origen === "cuenta" && (
                          <select style={rrhhInp} value={pagoForm.banco.cuentaId} onChange={e => setParte("banco", { cuentaId: e.target.value, medioPago: rrhhMedioDeCuenta(cuentas, e.target.value) })}>
                            <option value="">Elegir cuenta…</option>
                            {cuentas.map(c => <option key={c.id} value={c.id}>{c.tipo === "banco" ? "🏦" : "📱"} {c.nombre}</option>)}
                          </select>
                        )}
                        <select style={rrhhInp} value={pagoForm.banco.medioPago} onChange={e => setParte("banco", { medioPago: e.target.value })}>
                          {MEDIOS_PAGO_SUELDO.filter(m => m !== "Efectivo").map(m => <option key={m} value={m}>{m}</option>)}
                        </select>
                      </div>
                      {/* Renglón Efectivo: monto + caja o externo */}
                      <div style={{ border: "1px solid #d1fae5", background: "#f7fdf9", borderRadius: 8, padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                        <div style={{ fontSize: 12, fontWeight: 700, color: "#1d8a4e" }}>💵 Efectivo</div>
                        <div style={{ display: "flex", gap: 8 }}>
                          <input type="number" min="0" step="0.01" placeholder="Monto" style={{ ...rrhhInp, flex: 1 }} value={pagoForm.efectivo.monto} onChange={e => setParte("efectivo", { monto: e.target.value })} />
                          <select style={{ ...rrhhInp, flex: 1 }} value={pagoForm.efectivo.origen} onChange={e => setParte("efectivo", { origen: e.target.value })}>
                            <option value="externo">Externo</option>
                            <option value="caja">Sale de caja</option>
                          </select>
                        </div>
                        {pagoForm.efectivo.origen === "caja" && (
                          <select style={rrhhInp} value={pagoForm.efectivo.cajaOrigen} onChange={e => setParte("efectivo", { cajaOrigen: e.target.value })}>
                            <option value="">Elegir caja…</option>
                            {CAJAS_PAGO.map(c => <option key={c} value={c}>{c}</option>)}
                          </select>
                        )}
                      </div>
                      {(Number(pagoForm.banco.monto) > 0 || Number(pagoForm.efectivo.monto) > 0) && (() => {
                        const suma = Number(pagoForm.banco.monto || 0) + Number(pagoForm.efectivo.monto || 0);
                        const pasa = suma > Number(pagoLiq.saldo) + 1;
                        return (
                          <div style={{ background: pasa ? "#fdecea" : "#fafaf8", border: `1px solid ${pasa ? "#f5c6cb" : "#eee"}`, borderRadius: 8, padding: "10px 12px", fontSize: 12, color: pasa ? "#c0392b" : "#555" }}>
                            Banco <b>{rrhhMoney(pagoForm.banco.monto || 0)}</b> + Efectivo <b>{rrhhMoney(pagoForm.efectivo.monto || 0)}</b> = <b>{rrhhMoney(suma)}</b>. {pasa ? <>Supera el saldo de {rrhhMoney(pagoLiq.saldo)}.</> : <>Quedaría por pagar <b>{rrhhMoney(Number(pagoLiq.saldo) - suma)}</b>. Se registran los dos pagos juntos (si uno falla, no se guarda ninguno).</>}
                          </div>
                        );
                      })()}
                    </>
                  )}
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={pagoGuardando} onClick={() => setPagoLiq(null)}>Cancelar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: pagoGuardando ? "#ccc" : "#1d8a4e", color: "#fff", cursor: pagoGuardando ? "default" : "pointer" }} disabled={pagoGuardando} onClick={registrarPago}>{pagoGuardando ? "Guardando…" : "Confirmar pago"}</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ── Novedades (adelantos/extras/bonos/descuentos) ──
    function VistaNovedadesRRHH({ usuario, onVolver }) {
      const [empleados, setEmpleados] = useState([]);
      const [empleadoSel, setEmpleadoSel] = useState("");
      const [periodo, setPeriodo] = useState(rrhhMesActual);
      const [novedades, setNovedades] = useState([]);
      const [incluirAnulados, setIncluirAnulados] = useState(false);
      const [fTipo, setFTipo] = useState("");
      const [fOrigen, setFOrigen] = useState("");
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      const [modal, setModal] = useState(false);
      const formVacio = () => ({ empleado_id: empleadoSel || "", tipo: "adelanto", fecha: rrhhHoy, monto: "", concepto: "", origen: "externo", cajaOrigen: "", cuentaId: "", medioPago: "Efectivo" });
      const [form, setForm] = useState(formVacio);
      const [guardando, setGuardando] = useState(false);
      const [cuentas, setCuentas] = useState([]);   // cuentas de tesorería activas (id, nombre, tipo)

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3500); }
      const setCampo = (k, v) => setForm(f => ({ ...f, [k]: v }));
      // Adelanto: arranca en "Externo". Caja → medio "Efectivo"; Cuenta → "Transferencia" ("Mercado Pago" si es billetera).
      const cambiarOrigen = (o) => setForm(f => ({ ...f, origen: o, ...(o === "caja" ? { medioPago: "Efectivo" } : o === "cuenta" ? { medioPago: rrhhMedioDeCuenta(cuentas, f.cuentaId) } : {}) }));

      async function cargarEmpleados() {
        try { const r = await axios.get(`${API}/api/rrhh/empleados`); setEmpleados(r.data); }
        catch (err) { /* el form lo avisa */ }
      }
      async function cargar() {
        setLoading(true);
        try {
          const params = {};
          if (empleadoSel) params.empleado = empleadoSel;
          if (periodo) params.periodo = periodo;
          if (incluirAnulados) params.incluirAnulados = "1";
          if (fTipo) params.tipo = fTipo;
          if (fOrigen) params.origen = fOrigen;
          const r = await axios.get(`${API}/api/rrhh/novedades`, { params });
          setNovedades(r.data);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando novedades", "error"); }
        setLoading(false);
      }
      useEffect(() => { cargarEmpleados(); }, []);
      useEffect(() => { axios.get(`${API}/api/tesoreria/cuentas-activas`).then(r => setCuentas(r.data)).catch(() => {}); }, []);
      useEffect(() => { cargar(); }, [empleadoSel, periodo, incluirAnulados, fTipo, fOrigen]);

      function abrirNueva() { setForm(formVacio()); setModal(true); }

      async function guardar() {
        if (!form.empleado_id) { mostrarMensaje("Elegí un empleado", "error"); return; }
        if (!(Number(form.monto) > 0)) { mostrarMensaje("El monto debe ser mayor a 0", "error"); return; }
        const conPago = RRHH_TIPOS_CON_PAGO.includes(form.tipo);
        if (conPago && form.origen === "caja" && !form.cajaOrigen) { mostrarMensaje("Elegí de qué caja sale", "error"); return; }
        if (conPago && form.origen === "cuenta" && !form.cuentaId) { mostrarMensaje("Elegí de qué cuenta sale", "error"); return; }
        setGuardando(true);
        try {
          await axios.post(`${API}/api/rrhh/novedades`, {
            empleado_id: Number(form.empleado_id), tipo: form.tipo, fecha: form.fecha,
            monto: Number(form.monto), concepto: form.concepto.trim() || null,
            cajaOrigen: (conPago && form.origen === "caja") ? form.cajaOrigen : "",
            cuentaId: (conPago && form.origen === "cuenta") ? Number(form.cuentaId) : null,
            medioPago: conPago ? form.medioPago : null,
          });
          setModal(false); await cargar(); mostrarMensaje("Novedad registrada");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error registrando", "error"); }
        setGuardando(false);
      }
      async function anular(n) {
        const efecto = n.caja_origen ? `\nSe repone ${rrhhMoney(n.monto)} en la caja ${n.caja_origen}.` : n.cuenta_nombre ? `\nSe anula el egreso en la cuenta ${n.cuenta_nombre}.` : "";
        const motivo = window.prompt(`Anular ${RRHH_TIPO_LABEL[n.tipo] || n.tipo} de ${n.empleado_nombre} (${rrhhMoney(n.monto)}).${efecto}\nMotivo:`);
        if (motivo === null) return;
        if (!motivo.trim()) { mostrarMensaje("El motivo es obligatorio", "error"); return; }
        try {
          await axios.post(`${API}/api/rrhh/novedades/${n.id}/anular`, { motivo: motivo.trim() });
          await cargar(); mostrarMensaje("Novedad anulada" + (n.caja_origen ? " (repuesta en caja)" : n.cuenta_nombre ? " (anulada también en la cuenta)" : ""));
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error anulando", "error"); }
      }

      function exportar() {
        const datos = novedades.map(n => ({
          "Fecha": n.fecha, "Empleado": n.empleado_nombre, "Tipo": RRHH_TIPO_LABEL[n.tipo] || n.tipo,
          "Monto": Number(n.monto), "Concepto": n.concepto || "", "Origen": rrhhOrigenNovedad(n), "Medio": n.medio_pago || "",
          "Estado": n.estado, "Usuario": n.usuario || "", "Motivo anulación": n.motivo_anulacion || "",
        }));
        exportarExcel(`novedades_rrhh_${periodo || "todos"}.xlsx`, [{ name: "Novedades", data: datos }]);
      }

      const CAJAS_ADEL = ["A. Thomas", "French", "Administración", "Fondo Fijo A. Thomas", "Fondo Fijo French"]
        .filter(c => c !== "Administración" || usuario.rol === "superadmin");
      const totalActivas = novedades.filter(n => n.estado === "activo").reduce((a, n) => a + Number(n.monto), 0);

      return (
        <div style={{ padding: 24, maxWidth: 1050, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>➕ Novedades</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={abrirNueva}>+ Novedad</button>
              {novedades.length > 0 && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={exportar}>📊 Excel</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          <RrhhMensaje mensaje={mensaje} />

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={empleadoSel} onChange={e => setEmpleadoSel(e.target.value)}>
              <option value="">Todos los empleados</option>
              {empleados.map(e => <option key={e.id} value={e.id}>{e.nombre}</option>)}
            </select>
            <span style={{ fontSize: 12, color: "#888" }}>Período</span>
            <input type="month" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={periodo} onChange={e => setPeriodo(e.target.value)} />
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#666", cursor: "pointer" }}>
              <input type="checkbox" checked={incluirAnulados} onChange={e => setIncluirAnulados(e.target.checked)} /> Incluir anuladas
            </label>
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fTipo} onChange={e => setFTipo(e.target.value)}>
              <option value="">Todos los tipos</option>
              {Object.entries(RRHH_TIPO_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fOrigen} onChange={e => setFOrigen(e.target.value)}>
              <option value="">Todos los orígenes</option>
              <option value="externo">Externo</option>
              <option value="caja">Sale de caja</option>
              <option value="cuenta">Sale de una cuenta</option>
            </select>
            <div style={{ marginLeft: "auto", fontSize: 13, color: "#555" }}>Total activas del período: <b style={{ color: "#333" }}>{rrhhMoney(totalActivas)}</b></div>
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "grid", gridTemplateColumns: "100px 1fr 120px 120px 1fr 140px 80px", gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
              <div>Fecha</div><div>Empleado</div><div>Tipo</div><div style={{ textAlign: "right" }}>Monto</div><div>Concepto</div><div>Origen</div><div></div>
            </div>
            {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : novedades.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay novedades para los filtros elegidos.</div>
              : novedades.map(n => {
                const anulado = n.estado === "anulado";
                return (
                  <div key={n.id} style={{ display: "grid", gridTemplateColumns: "100px 1fr 120px 120px 1fr 140px 80px", gap: 8, padding: "10px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center", opacity: anulado ? 0.55 : 1 }}>
                    <div style={{ color: "#666" }}>{n.fecha}</div>
                    <div style={{ color: "#333", textDecoration: anulado ? "line-through" : "none" }}>
                      {n.empleado_nombre}
                      {anulado && n.motivo_anulacion && <div style={{ fontSize: 11, color: "#c0392b", textDecoration: "none" }}>Anulada: {n.motivo_anulacion}</div>}
                    </div>
                    <div style={{ color: "#555" }}>{RRHH_TIPO_LABEL[n.tipo] || n.tipo}</div>
                    <div style={{ textAlign: "right", fontWeight: 600, color: "#333" }}>{rrhhMoney(n.monto)}</div>
                    <div style={{ color: "#666", fontSize: 12 }}>{n.concepto || "—"}</div>
                    <div style={{ color: "#666", fontSize: 12 }}>{rrhhOrigenNovedad(n)}{n.medio_pago && <div style={{ fontSize: 11, color: "#999" }}>{n.medio_pago}</div>}</div>
                    <div style={{ textAlign: "right" }}>
                      {!anulado && <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => anular(n)}>Anular</button>}
                    </div>
                  </div>
                );
              })}
          </div>

          {modal && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => !guardando && setModal(false)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 460 }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 16 }}>Nueva novedad</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div>
                    <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Empleado</label>
                    <select style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={form.empleado_id} onChange={e => setCampo("empleado_id", e.target.value)}>
                      <option value="">Elegir…</option>
                      {empleados.map(e => <option key={e.id} value={e.id}>{e.nombre}</option>)}
                    </select>
                  </div>
                  <div style={{ display: "flex", gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Tipo</label>
                      <select style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={form.tipo} onChange={e => setCampo("tipo", e.target.value)}>
                        {Object.entries(RRHH_TIPO_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                      </select>
                    </div>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Fecha</label>
                      <input type="date" style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={form.fecha} onChange={e => setCampo("fecha", e.target.value)} />
                    </div>
                  </div>
                  <div>
                    <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Monto</label>
                    <input type="number" min="0" step="0.01" style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} placeholder="0.00" value={form.monto} onChange={e => setCampo("monto", e.target.value)} />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Concepto (opcional)</label>
                    <input style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={form.concepto} onChange={e => setCampo("concepto", e.target.value)} />
                  </div>
                  {form.tipo === "descuento" && <div style={{ fontSize: 11, color: "#999" }}>El descuento es solo registro: no mueve caja ni cuenta.</div>}
                  {RRHH_TIPOS_CON_PAGO.includes(form.tipo) && (
                    <div>
                      {form.tipo !== "adelanto" && <div style={{ fontSize: 11, color: "#999", marginBottom: 8 }}>Adicional fuera del recibo: se registra su pago; no cambia la liquidación del estudio y suma al costo de personal.</div>}
                      <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Origen del dinero</label>
                      <select style={rrhhInp} value={form.origen} onChange={e => cambiarOrigen(e.target.value)}>
                        <option value="externo">Externo (no toca caja ni cuenta)</option>
                        <option value="caja">Sale de caja</option>
                        <option value="cuenta">Sale de una cuenta (banco / billetera)</option>
                      </select>
                      {form.origen === "caja" && (
                        <div style={{ marginTop: 8 }}>
                          <select style={rrhhInp} value={form.cajaOrigen} onChange={e => setCampo("cajaOrigen", e.target.value)}>
                            <option value="">Elegir caja…</option>
                            {CAJAS_ADEL.map(c => <option key={c} value={c}>{c}</option>)}
                          </select>
                          <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>Registra una salida en la caja con fecha de hoy.</div>
                        </div>
                      )}
                      {form.origen === "cuenta" && (
                        <div style={{ marginTop: 8 }}>
                          <select style={rrhhInp} value={form.cuentaId} onChange={e => { const id = e.target.value; setForm(f => ({ ...f, cuentaId: id, medioPago: rrhhMedioDeCuenta(cuentas, id) })); }}>
                            <option value="">Elegir cuenta…</option>
                            {cuentas.map(c => <option key={c.id} value={c.id}>{c.tipo === "banco" ? "🏦" : "📱"} {c.nombre}</option>)}
                          </select>
                          <div style={{ fontSize: 11, color: "#999", marginTop: 4 }}>{cuentas.length ? "Registra un egreso en la cuenta con la fecha del adelanto." : "No hay cuentas activas: se cargan en Administración → Tesorería."}</div>
                        </div>
                      )}
                      <label style={{ ...rrhhLbl, marginTop: 10 }}>Medio de pago</label>
                      <select style={rrhhInp} value={form.medioPago} onChange={e => setCampo("medioPago", e.target.value)}>
                        {MEDIOS_PAGO_SUELDO.map(m => <option key={m} value={m}>{m}</option>)}
                      </select>
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={guardando} onClick={() => setModal(false)}>Cancelar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardar}>{guardando ? "Guardando…" : "Registrar"}</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ── Reporte de costo de personal ──
    function VistaReporteRRHH({ onVolver }) {
      const [desde, setDesde] = useState(rrhhMesActual);
      const [hasta, setHasta] = useState(rrhhMesActual);
      const [local, setLocal] = useState("");
      const [data, setData] = useState({ total: 0, totalAdelantos: 0, porMes: {}, porLocal: {}, porEmpleado: [], porMesPago: {}, totalNeto: 0, totalPagado: 0, totalPendiente: 0 });
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);

      async function cargar() {
        setLoading(true);
        try {
          const params = {};
          if (desde) params.desde = desde;
          if (hasta) params.hasta = hasta;
          if (local) params.local = local;
          const r = await axios.get(`${API}/api/rrhh/reporte`, { params });
          setData(r.data);
        } catch (err) { setMensaje({ texto: err.response?.data?.error || "Error cargando el reporte", tipo: "error" }); setTimeout(() => setMensaje(null), 3500); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, [desde, hasta, local]);

      function exportar() {
        const emp = data.porEmpleado.map(e => ({ "Empleado": e.empleado, "Local": e.local || "", "Costo liquidación": Number(e.costo), "Adicionales": Number(e.adicionales || 0), "Costo laboral": Number(e.costo) + Number(e.adicionales || 0), "Adelantos": Number(e.adelantos), "Sueldo pagado por banco": Number(e.banco || 0), "Sueldo pagado en efectivo": Number(e.efectivo || 0) }));
        const mes = Object.entries(data.porMes).sort().map(([m, v]) => ({ "Mes": m, "Costo laboral": Number(v), "Neto a pagar": Number(data.porMesPago?.[m]?.neto || 0), "Pagado": Number(data.porMesPago?.[m]?.pagado || 0), "Pendiente": Number(data.porMesPago?.[m]?.pendiente || 0) }));
        const loc = Object.entries(data.porLocal).map(([l, v]) => ({ "Local": l, "Costo laboral": Number(v) }));
        exportarExcel(`costo_personal_${desde}_${hasta}.xlsx`, [
          { name: "Por empleado", data: emp }, { name: "Por mes", data: mes }, { name: "Por local", data: loc },
        ]);
      }

      const meses = Object.entries(data.porMes).sort();
      const locs = Object.entries(data.porLocal).sort((a, b) => b[1] - a[1]);

      return (
        <div style={{ padding: 24, maxWidth: 1050, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📊 Costo de personal</div>
            <div style={{ display: "flex", gap: 8 }}>
              {data.porEmpleado.length > 0 && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={exportar}>📊 Excel</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          <RrhhMensaje mensaje={mensaje} />

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
            <input type="month" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={desde} onChange={e => setDesde(e.target.value)} />
            <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
            <input type="month" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={hasta} onChange={e => setHasta(e.target.value)} />
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={local} onChange={e => setLocal(e.target.value)}>
              <option value="">Todos los locales</option>
              {RRHH_LOCALES.map(l => <option key={l} value={l}>{l}</option>)}
            </select>
          </div>

          <div style={{ display: "flex", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
            <div style={{ flex: "1 1 220px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "14px 18px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Costo laboral total</div>
              <div style={{ fontSize: 22, fontWeight: 700, color: "#c0392b" }}>{rrhhMoney(data.total)}</div>
              <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>bruto + no remunerativo + contribuciones{Number(data.totalAdicionales) > 0 ? <> + adicionales {rrhhMoney(data.totalAdicionales)}</> : ""}</div>
            </div>
            <div style={{ flex: "1 1 220px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "14px 18px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Adelantos del período</div>
              <div style={{ fontSize: 22, fontWeight: 700, color: "#8e44ad" }}>{rrhhMoney(data.totalAdelantos)}</div>
            </div>
            <div style={{ flex: "1 1 220px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "14px 18px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Sueldos pagados</div>
              <div style={{ fontSize: 22, fontWeight: 700, color: "#1d8a4e" }}>{rrhhMoney(data.totalPagado)}</div>
              <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>de {rrhhMoney(data.totalNeto)} netos · Banco {rrhhMoney(data.totalBanco || 0)} · Efectivo {rrhhMoney(data.totalEfectivo || 0)}</div>
            </div>
            <div style={{ flex: "1 1 220px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "14px 18px" }}>
              <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5 }}>Pendiente de pago</div>
              <div style={{ fontSize: 22, fontWeight: 700, color: "#b45309" }}>{rrhhMoney(data.totalPendiente)}</div>
            </div>
          </div>

          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 16 }}>
            {meses.length > 0 && (
              <div style={{ flex: "1 1 340px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "12px 18px" }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 8, fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>
                  <div>Mes</div><div style={{ textAlign: "right" }}>Costo</div><div style={{ textAlign: "right" }}>Pagado</div><div style={{ textAlign: "right" }}>Pendiente</div>
                </div>
                {meses.map(([m, v]) => {
                  const pm = data.porMesPago?.[m] || { pagado: 0, pendiente: 0 };
                  return (
                    <div key={m} style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: 8, fontSize: 13, padding: "3px 0" }}>
                      <span style={{ color: "#555" }}>{m}</span>
                      <b style={{ color: "#333", textAlign: "right" }}>{rrhhMoney(v)}</b>
                      <span style={{ color: "#1d8a4e", textAlign: "right" }}>{rrhhMoney(pm.pagado)}</span>
                      <span style={{ color: pm.pendiente > 1 ? "#b45309" : "#999", textAlign: "right" }}>{rrhhMoney(pm.pendiente)}</span>
                    </div>
                  );
                })}
              </div>
            )}
            {locs.length > 0 && (
              <div style={{ flex: "1 1 260px", background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "12px 18px" }}>
                <div style={{ fontSize: 11, color: "#888", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8 }}>Por local</div>
                {locs.map(([l, v]) => <div key={l} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "3px 0" }}><span style={{ color: "#555" }}>{l}</span><b style={{ color: "#333" }}>{rrhhMoney(v)}</b></div>)}
              </div>
            )}
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ overflowX: "auto" }}>
              <div style={{ minWidth: 880 }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 120px 140px 120px 120px 120px 120px", gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
                  <div>Empleado</div><div>Local</div><div style={{ textAlign: "right" }}>Costo laboral</div><div style={{ textAlign: "right" }}>Adicionales</div><div style={{ textAlign: "right" }}>Adelantos</div><div style={{ textAlign: "right" }}>Banco</div><div style={{ textAlign: "right" }}>Efectivo</div>
                </div>
                {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
                  : data.porEmpleado.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay datos para el período elegido.</div>
                  : data.porEmpleado.map(e => (
                    <div key={e.empleado_id} style={{ display: "grid", gridTemplateColumns: "1fr 120px 140px 120px 120px 120px 120px", gap: 8, padding: "10px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center" }}>
                      <div style={{ color: "#333", fontWeight: 500 }}>{e.empleado}</div>
                      <div style={{ color: "#666" }}>{e.local || "—"}</div>
                      <div style={{ textAlign: "right", fontWeight: 600, color: "#333" }} title={e.adicionales ? `Liquidación ${rrhhMoney(e.costo)} + adicionales ${rrhhMoney(e.adicionales)}` : undefined}>{rrhhMoney(Number(e.costo) + Number(e.adicionales || 0))}</div>
                      <div style={{ textAlign: "right", color: "#c2410c" }}>{rrhhMoney(e.adicionales || 0)}</div>
                      <div style={{ textAlign: "right", color: "#8e44ad" }}>{rrhhMoney(e.adelantos)}</div>
                      <div style={{ textAlign: "right", color: "#2563eb" }}>{rrhhMoney(e.banco || 0)}</div>
                      <div style={{ textAlign: "right", color: "#1d8a4e" }}>{rrhhMoney(e.efectivo || 0)}</div>
                    </div>
                  ))}
              </div>
            </div>
          </div>
        </div>
      );
    }

    // ─── STOCK DE INSUMOS — Fase 1 ────────────────────────────────────────
    // Módulo NUEVO, separado del tablero de cocina. Stock = Σ movimientos por insumo+local (unidad base g/unidad).
    // El front muestra kg cuando la unidad base es 'g'. Endpoints namespaceados en /api/insumos.
    const STOCK_LOCALES = ["A. Thomas", "French"];
    const stockHoy = (() => { const h = new Date(); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}-${String(h.getDate()).padStart(2, "0")}`; })();
    const stockUnidadLabel = (u) => (u === "g" ? "kg" : "u");
    const stockAMostrar = (cantBase, u) => (u === "g" ? Number(cantBase) / 1000 : Number(cantBase));   // base → unidad mostrada
    const fmtStock = (cantBase, u) => {
      const v = stockAMostrar(cantBase, u);
      const s = v.toLocaleString("es-AR", { maximumFractionDigits: u === "g" ? 3 : 2 });
      return `${s} ${stockUnidadLabel(u)}`;
    };
    const STOCK_TIPO_LABEL = { ingreso: "Ingreso", ajuste: "Ajuste", consumo: "Consumo" };

    // ── Stock actual ──
    function VistaStockActual({ usuario, onVolver }) {
      const [filas, setFilas] = useState([]);
      const [categorias, setCategorias] = useState([]);
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      const [fLocal, setFLocal] = useState("");
      const [fCategoria, setFCategoria] = useState("");
      const [q, setQ] = useState("");
      const [hist, setHist] = useState(null);        // { insumo, movs, loading } | null

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3500); }

      async function cargar() {
        setLoading(true);
        try {
          const params = {};
          if (fLocal) params.local = fLocal;
          if (fCategoria) params.categoria = fCategoria;
          if (q) params.q = q;
          const r = await axios.get(`${API}/api/insumos/stock`, { params });
          setFilas(r.data);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando stock", "error"); }
        setLoading(false);
      }
      async function cargarCategorias() {
        try { const r = await axios.get(`${API}/api/insumos`); setCategorias([...new Set(r.data.map(i => i.categoria).filter(Boolean))].sort()); }
        catch (err) { /* opcional */ }
      }
      useEffect(() => { cargarCategorias(); }, []);
      useEffect(() => { cargar(); }, [fLocal, fCategoria, q]);

      async function abrirHistorial(ins, tipo = "") {
        setHist({ insumo: ins, movs: [], loading: true, tipo });
        try {
          const params = { insumo_id: ins.id };
          if (fLocal) params.local = fLocal;
          if (tipo) params.tipo = tipo;
          const r = await axios.get(`${API}/api/insumos/movimientos`, { params });
          setHist({ insumo: ins, movs: r.data, loading: false, tipo });
        } catch (err) { setHist({ insumo: ins, movs: [], loading: false, tipo }); mostrarMensaje("Error cargando el historial", "error"); }
      }

      function exportar() {
        const datos = filas.map(i => ({
          "Código": i.codigo ?? "", "Insumo": i.nombre, "Categoría": i.categoria || "", "Unidad": stockUnidadLabel(i.unidad),
          "A. Thomas": stockAMostrar(i.porLocal["A. Thomas"], i.unidad), "French": stockAMostrar(i.porLocal["French"], i.unidad),
          "Total": stockAMostrar(i.total, i.unidad), "Mínimo": stockAMostrar(i.stock_minimo, i.unidad), "Bajo mínimo": i.bajo_minimo ? "Sí" : "",
        }));
        exportarExcel(`stock_insumos_${stockHoy}.xlsx`, [{ name: "Stock", data: datos }]);
      }

      const bajos = filas.filter(i => i.bajo_minimo);
      const hayFiltros = fLocal || fCategoria || q;
      const GRID = "60px 1.6fr 1fr 120px 120px 120px 110px 70px";

      const filaRender = (i) => (
        <div key={i.id} style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, padding: "8px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center", background: i.bajo_minimo ? "#fef6f5" : "transparent" }}>
          <div style={{ color: "#999", fontSize: 12 }}>{i.codigo ?? "—"}</div>
          <div style={{ color: "#333", fontWeight: 500 }}>{i.nombre}{i.bajo_minimo && <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 600, color: "#c0392b", background: "#fdecea", borderRadius: 4, padding: "1px 5px" }}>BAJO MÍN.</span>}</div>
          <div style={{ color: "#666", fontSize: 12 }}>{i.categoria || "—"}</div>
          <div style={{ textAlign: "right", color: "#555" }}>{fmtStock(i.porLocal["A. Thomas"], i.unidad)}</div>
          <div style={{ textAlign: "right", color: "#555" }}>{fmtStock(i.porLocal["French"], i.unidad)}</div>
          <div style={{ textAlign: "right", fontWeight: 600, color: "#333" }}>{fmtStock(i.total, i.unidad)}</div>
          <div style={{ textAlign: "right", color: "#999", fontSize: 12 }}>{i.stock_minimo > 0 ? fmtStock(i.stock_minimo, i.unidad) : "—"}</div>
          <div style={{ textAlign: "right" }}><button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} onClick={() => abrirHistorial(i)}>📜</button></div>
        </div>
      );

      return (
        <div style={{ padding: 24, maxWidth: 1100, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📦 Stock actual</div>
            <div style={{ display: "flex", gap: 8 }}>
              {filas.length > 0 && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={exportar}>📊 Excel</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <input style={{ fontSize: 13, padding: "6px 10px", borderRadius: 8, border: "1px solid #ddd", flex: "1 1 220px" }} placeholder="Buscar insumo…" value={q} onChange={e => setQ(e.target.value)} />
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fCategoria} onChange={e => setFCategoria(e.target.value)}>
              <option value="">Todas las categorías</option>
              {categorias.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fLocal} onChange={e => setFLocal(e.target.value)}>
              <option value="">Mínimo sobre el total</option>
              {STOCK_LOCALES.map(l => <option key={l} value={l}>Mínimo en {l}</option>)}
            </select>
            {hayFiltros && <button style={{ fontSize: 12, padding: "6px 12px", borderRadius: 8, border: "1px solid #c0392b", background: "#fff", color: "#c0392b", cursor: "pointer" }} onClick={() => { setFLocal(""); setFCategoria(""); setQ(""); }}>✕ Limpiar</button>}
          </div>

          {bajos.length > 0 && (
            <div style={{ background: "#fff", border: "1px solid #f5c6cb", borderRadius: 10, overflow: "hidden", marginBottom: 16 }}>
              <div style={{ padding: "8px 16px", background: "#fdecea", color: "#c0392b", fontSize: 12, fontWeight: 700 }}>⚠️ {bajos.length} insumo(s) bajo el mínimo{fLocal ? ` en ${fLocal}` : ""}</div>
              <div style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, padding: "8px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
                <div>Cód.</div><div>Insumo</div><div>Categoría</div><div style={{ textAlign: "right" }}>A. Thomas</div><div style={{ textAlign: "right" }}>French</div><div style={{ textAlign: "right" }}>Total</div><div style={{ textAlign: "right" }}>Mínimo</div><div></div>
              </div>
              {bajos.map(filaRender)}
            </div>
          )}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
              <div>Cód.</div><div>Insumo</div><div>Categoría</div><div style={{ textAlign: "right" }}>A. Thomas</div><div style={{ textAlign: "right" }}>French</div><div style={{ textAlign: "right" }}>Total</div><div style={{ textAlign: "right" }}>Mínimo</div><div></div>
            </div>
            {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : filas.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay insumos para los filtros elegidos.</div>
              : filas.map(filaRender)}
          </div>

          {hist && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => setHist(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 640, maxHeight: "80vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: "#333" }}>Historial · {hist.insumo.nombre}{fLocal ? ` · ${fLocal}` : ""}</div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <select aria-label="Filtrar por tipo" style={{ fontSize: 12, padding: "5px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={hist.tipo || ""} onChange={e => abrirHistorial(hist.insumo, e.target.value)}>
                      <option value="">Todos los tipos</option>
                      {Object.entries(STOCK_TIPO_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </select>
                    <button style={{ fontSize: 12, padding: "6px 12px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={() => setHist(null)}>Cerrar</button>
                  </div>
                </div>
                {hist.loading ? <div style={{ color: "#aaa", fontSize: 13 }}>Cargando…</div>
                  : hist.movs.length === 0 ? <div style={{ color: "#aaa", fontSize: 13 }}>Sin movimientos{hist.tipo ? " de ese tipo" : ""}.</div>
                  : hist.movs.map(m => (
                    <div key={m.id} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, padding: "5px 0", borderBottom: "1px solid #f5f5f5" }}>
                      <span style={{ color: "#666", width: 90 }}>{m.fecha}</span>
                      <span style={{ width: 80, color: "#555" }}>{STOCK_TIPO_LABEL[m.tipo] || m.tipo}</span>
                      <span style={{ width: 70, color: "#888" }}>{m.local}</span>
                      <span style={{ width: 110, textAlign: "right", fontWeight: 600, color: Number(m.cantidad) < 0 ? "#c0392b" : "#1d8a4e" }}>{Number(m.cantidad) > 0 ? "+" : ""}{fmtStock(m.cantidad, m.unidad)}</span>
                      <span style={{ flex: 1, color: "#999" }}>{m.nota || ""}{m.tipo === "consumo" && m.pedido_ref && <span title="Id del pedido" style={{ marginLeft: 6, fontSize: 10, color: "#777", background: "#f3f3f3", borderRadius: 4, padding: "1px 5px" }}>pedido {m.pedido_ref}</span>}</span>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </div>
      );
    }

    // ── Ingreso de mercadería ──
    function VistaStockIngreso({ usuario, onVolver }) {
      const [insumos, setInsumos] = useState([]);
      const [busqueda, setBusqueda] = useState("");
      const [insumoId, setInsumoId] = useState("");
      const [local, setLocal] = useState("A. Thomas");
      const [cantidad, setCantidad] = useState("");
      const [unidadIngreso, setUnidadIngreso] = useState("kg");
      const [fecha, setFecha] = useState(stockHoy);
      const [nota, setNota] = useState("");
      const [guardando, setGuardando] = useState(false);
      const [mensaje, setMensaje] = useState(null);

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3500); }
      async function cargar() {
        try { const r = await axios.get(`${API}/api/insumos`); setInsumos(r.data); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando insumos", "error"); }
      }
      useEffect(() => { cargar(); }, []);

      const insumoSel = insumos.find(i => String(i.id) === String(insumoId)) || null;
      useEffect(() => {   // al cambiar de insumo, ajusto la unidad de ingreso por defecto
        if (!insumoSel) return;
        setUnidadIngreso(insumoSel.unidad === "g" ? "kg" : "unidad");
      }, [insumoId]);   // eslint-disable-line

      const filtrados = insumos.filter(i => {
        if (!busqueda) return true;
        const s = busqueda.toLowerCase();
        return i.nombre.toLowerCase().includes(s) || String(i.codigo ?? "").includes(s);
      });

      async function guardar() {
        if (!insumoId) { mostrarMensaje("Elegí un insumo", "error"); return; }
        if (!(Number(cantidad) > 0)) { mostrarMensaje("La cantidad debe ser mayor a 0", "error"); return; }
        setGuardando(true);
        try {
          await axios.post(`${API}/api/insumos/ingreso`, {
            insumo_id: Number(insumoId), local, cantidad: Number(cantidad),
            unidad_ingreso: unidadIngreso, fecha, nota: nota.trim() || null, usuario: usuario.nombre_completo,
          });
          setCantidad(""); setNota(""); mostrarMensaje("Ingreso registrado");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error registrando el ingreso", "error"); }
        setGuardando(false);
      }

      const inp = { width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" };
      const lbl = { fontSize: 12, color: "#888", display: "block", marginBottom: 4 };

      return (
        <div style={{ padding: 24, maxWidth: 560, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📥 Ingreso de mercadería</div>
            <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20, display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
              <label style={lbl}>Insumo</label>
              <input style={{ ...inp, marginBottom: 6 }} placeholder="Buscar por nombre o código…" value={busqueda} onChange={e => setBusqueda(e.target.value)} />
              <select style={inp} value={insumoId} onChange={e => setInsumoId(e.target.value)} size={busqueda ? Math.min(6, Math.max(2, filtrados.length)) : 1}>
                {!busqueda && <option value="">Elegir insumo…</option>}
                {filtrados.map(i => <option key={i.id} value={i.id}>{i.codigo ? `${i.codigo} · ` : ""}{i.nombre} ({stockUnidadLabel(i.unidad)})</option>)}
              </select>
            </div>
            <div>
              <label style={lbl}>Local</label>
              <select style={inp} value={local} onChange={e => setLocal(e.target.value)}>
                {STOCK_LOCALES.map(l => <option key={l} value={l}>{l}</option>)}
              </select>
            </div>
            <div style={{ display: "flex", gap: 12 }}>
              <div style={{ flex: 2 }}>
                <label style={lbl}>Cantidad</label>
                <input type="number" min="0" step="0.001" style={inp} placeholder="0" value={cantidad} onChange={e => setCantidad(e.target.value)} />
              </div>
              <div style={{ flex: 1 }}>
                <label style={lbl}>Unidad</label>
                {insumoSel && insumoSel.unidad === "g"
                  ? <select style={inp} value={unidadIngreso} onChange={e => setUnidadIngreso(e.target.value)}><option value="kg">kg</option><option value="g">g</option></select>
                  : <input style={{ ...inp, background: "#f7f7f5", color: "#888" }} value={insumoSel ? "unidad" : "—"} disabled />}
              </div>
            </div>
            <div>
              <label style={lbl}>Fecha</label>
              <input type="date" style={inp} value={fecha} onChange={e => setFecha(e.target.value)} />
            </div>
            <div>
              <label style={lbl}>Nota (opcional)</label>
              <input style={inp} value={nota} onChange={e => setNota(e.target.value)} placeholder="Proveedor, remito, etc." />
            </div>
            <button style={{ fontSize: 14, fontWeight: 600, padding: "10px 18px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer", marginTop: 4 }} disabled={guardando} onClick={guardar}>{guardando ? "Guardando…" : "Registrar ingreso"}</button>
          </div>
        </div>
      );
    }

    // ── Recuento (ajuste por diferencia) ──
    function VistaStockRecuento({ usuario, onVolver }) {
      const [local, setLocal] = useState("A. Thomas");
      const [categoria, setCategoria] = useState("");
      const [categorias, setCategorias] = useState([]);
      const [fecha, setFecha] = useState(stockHoy);
      const [filas, setFilas] = useState([]);
      const [contados, setContados] = useState({});   // insumo_id -> string (en unidad mostrada)
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      const [preview, setPreview] = useState(null);    // [{ins, sistema, contado, diff}] | null
      const [guardando, setGuardando] = useState(false);

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 4000); }
      async function cargar() {
        setLoading(true);
        try {
          const params = { local };
          if (categoria) params.categoria = categoria;
          const r = await axios.get(`${API}/api/insumos/stock`, { params });
          setFilas(r.data); setContados({});
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando stock", "error"); }
        setLoading(false);
      }
      async function cargarCategorias() {
        try { const r = await axios.get(`${API}/api/insumos`); setCategorias([...new Set(r.data.map(i => i.categoria).filter(Boolean))].sort()); }
        catch (err) { /* opcional */ }
      }
      useEffect(() => { cargarCategorias(); }, []);
      useEffect(() => { cargar(); }, [local, categoria]);

      const sistemaDe = (i) => stockAMostrar(i.porLocal[local] || 0, i.unidad);   // en unidad mostrada
      function revisar() {
        const difs = [];
        for (const i of filas) {
          const raw = contados[i.id];
          if (raw === undefined || raw === "" || !Number.isFinite(Number(raw))) continue;
          const contado = Number(raw);
          const sistema = sistemaDe(i);
          const diff = contado - sistema;
          if (Math.abs(diff) < (i.unidad === "g" ? 0.0005 : 0.001)) continue;
          difs.push({ ins: i, sistema, contado, diff });
        }
        if (difs.length === 0) { mostrarMensaje("No hay diferencias para ajustar", "error"); return; }
        setPreview(difs);
      }
      async function confirmar() {
        setGuardando(true);
        try {
          const items = filas
            .filter(i => contados[i.id] !== undefined && contados[i.id] !== "" && Number.isFinite(Number(contados[i.id])))
            .map(i => ({ insumo_id: i.id, contado: Number(contados[i.id]) }));
          const r = await axios.post(`${API}/api/insumos/recuento`, { local, fecha, items, usuario: usuario.nombre_completo });
          setPreview(null); await cargar(); mostrarMensaje(`Recuento guardado: ${r.data.ajustes} ajuste(s)`);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando el recuento", "error"); }
        setGuardando(false);
      }

      const inpN = { width: 120, fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", boxSizing: "border-box", textAlign: "right" };
      const GRID = "1.6fr 1fr 140px 140px";

      return (
        <div style={{ padding: 24, maxWidth: 820, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📋 Recuento de stock</div>
            <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={local} onChange={e => setLocal(e.target.value)}>
              {STOCK_LOCALES.map(l => <option key={l} value={l}>{l}</option>)}
            </select>
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={categoria} onChange={e => setCategoria(e.target.value)}>
              <option value="">Todas las categorías</option>
              {categorias.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <span style={{ fontSize: 12, color: "#888" }}>Fecha</span>
            <input type="date" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={fecha} onChange={e => setFecha(e.target.value)} />
            <button style={{ marginLeft: "auto", fontSize: 13, fontWeight: 600, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={revisar}>Revisar diferencias</button>
          </div>

          <div style={{ fontSize: 12, color: "#888", marginBottom: 8 }}>Dejá vacío lo que no contaste. Cargá el contado en <b>{local}</b> (kg para insumos por peso).</div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
              <div>Insumo</div><div>Categoría</div><div style={{ textAlign: "right" }}>Sistema</div><div style={{ textAlign: "right" }}>Contado</div>
            </div>
            {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : filas.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay insumos.</div>
              : filas.map(i => (
                <div key={i.id} style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, padding: "8px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center" }}>
                  <div style={{ color: "#333", fontWeight: 500 }}>{i.nombre}</div>
                  <div style={{ color: "#666", fontSize: 12 }}>{i.categoria || "—"}</div>
                  <div style={{ textAlign: "right", color: "#555" }}>{fmtStock(i.porLocal[local] || 0, i.unidad)}</div>
                  <div style={{ textAlign: "right", display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 4 }}>
                    <input type="number" min="0" step="0.001" style={inpN} placeholder="—" value={contados[i.id] ?? ""} onChange={e => setContados(c => ({ ...c, [i.id]: e.target.value }))} />
                    <span style={{ fontSize: 11, color: "#999", width: 18 }}>{stockUnidadLabel(i.unidad)}</span>
                  </div>
                </div>
              ))}
          </div>

          {preview && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => !guardando && setPreview(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 560, maxHeight: "80vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 4 }}>Confirmar recuento · {local}</div>
                <div style={{ fontSize: 12, color: "#888", marginBottom: 16 }}>Se van a registrar {preview.length} ajuste(s) con fecha {fecha}.</div>
                <div style={{ display: "grid", gridTemplateColumns: "1.5fr 1fr 1fr 1fr", gap: 8, fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>
                  <div>Insumo</div><div style={{ textAlign: "right" }}>Sistema</div><div style={{ textAlign: "right" }}>Contado</div><div style={{ textAlign: "right" }}>Ajuste</div>
                </div>
                {preview.map(d => (
                  <div key={d.ins.id} style={{ display: "grid", gridTemplateColumns: "1.5fr 1fr 1fr 1fr", gap: 8, fontSize: 13, padding: "4px 0", borderBottom: "1px solid #f5f5f5" }}>
                    <span style={{ color: "#333" }}>{d.ins.nombre}</span>
                    <span style={{ textAlign: "right", color: "#555" }}>{fmtStock(d.ins.unidad === "g" ? d.sistema * 1000 : d.sistema, d.ins.unidad)}</span>
                    <span style={{ textAlign: "right", color: "#555" }}>{fmtStock(d.ins.unidad === "g" ? d.contado * 1000 : d.contado, d.ins.unidad)}</span>
                    <span style={{ textAlign: "right", fontWeight: 600, color: d.diff < 0 ? "#c0392b" : "#1d8a4e" }}>{d.diff > 0 ? "+" : ""}{fmtStock(d.ins.unidad === "g" ? d.diff * 1000 : d.diff, d.ins.unidad)}</span>
                  </div>
                ))}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={guardando} onClick={() => setPreview(null)}>Volver a editar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#1d8a4e", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={confirmar}>{guardando ? "Guardando…" : "Confirmar ajustes"}</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ── Insumos (maestro ABM, solo admin/superadmin) ──
    const INSUMO_FORM_VACIO = { codigo: "", nombre: "", categoria: "", unidad: "g", peso_unidad_g: "", precio_sin_iva: "", precio_con_iva: "", stock_minimo: "" };
    function VistaInsumos({ usuario, onVolver }) {
      const [insumos, setInsumos] = useState([]);
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      const [q, setQ] = useState("");
      const [incluirInactivos, setIncluirInactivos] = useState(false);
      const [modal, setModal] = useState(null);       // null | "nuevo" | "editar"
      const [editandoId, setEditandoId] = useState(null);
      const [form, setForm] = useState(INSUMO_FORM_VACIO);
      const [guardando, setGuardando] = useState(false);
      const [configLocales, setConfigLocales] = useState(null);   // descuento automático por recetas (Fase 2b), por local
      const [cambiandoLocal, setCambiandoLocal] = useState(null);

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3500); }
      const setCampo = (k, v) => setForm(f => ({ ...f, [k]: v }));

      async function cargarConfigLocales() {
        try { const r = await axios.get(`${API}/api/insumos/config-local`); setConfigLocales(r.data); }
        catch (err) { setConfigLocales([]); mostrarMensaje(err.response?.data?.error || "Error cargando el descuento automático", "error"); }
      }
      useEffect(() => { cargarConfigLocales(); }, []);
      async function cambiarDescuento(c) {
        const activar = !c.descuento_activo;
        const pregunta = activar
          ? `¿Activar el descuento automático en ${c.local}?\n\nDesde ahora, cada pedido de ${c.local} que pase a En camino o Entregado descuenta sus insumos según la receta. Si se anula o se reabre, se devuelven.`
          : `¿Desactivar el descuento automático en ${c.local}?\n\nLos pedidos que salgan desde ahora no van a descontar insumos. Lo ya descontado queda como está.`;
        if (!window.confirm(pregunta)) return;
        setCambiandoLocal(c.local);
        try {
          await axios.put(`${API}/api/insumos/config-local`, { local: c.local, descuento_activo: activar, usuario: usuario.nombre_completo });
          await cargarConfigLocales();
          mostrarMensaje(activar ? `Descuento automático activado en ${c.local}` : `Descuento automático desactivado en ${c.local}`);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando", "error"); }
        setCambiandoLocal(null);
      }

      async function cargar() {
        setLoading(true);
        try {
          const params = {};
          if (incluirInactivos) params.incluirInactivos = "1";
          if (q) params.q = q;
          const r = await axios.get(`${API}/api/insumos`, { params });
          setInsumos(r.data);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando insumos", "error"); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, [incluirInactivos, q]);

      function abrirNuevo() { setForm(INSUMO_FORM_VACIO); setEditandoId(null); setModal("nuevo"); }
      function abrirEditar(i) {
        // stock_minimo se guarda en base (g); en el form se edita en kg para insumos por peso.
        const minInput = i.stock_minimo == null ? "" : (i.unidad === "g" ? Number(i.stock_minimo) / 1000 : Number(i.stock_minimo));
        setForm({
          codigo: i.codigo ?? "", nombre: i.nombre || "", categoria: i.categoria || "", unidad: i.unidad || "g",
          peso_unidad_g: i.peso_unidad_g ?? "", precio_sin_iva: i.precio_sin_iva ?? "", precio_con_iva: i.precio_con_iva ?? "", stock_minimo: minInput,
        });
        setEditandoId(i.id); setModal("editar");
      }
      async function guardar() {
        if (!form.nombre.trim()) { mostrarMensaje("El nombre es obligatorio", "error"); return; }
        setGuardando(true);
        // El mínimo se ingresa en la unidad mostrada (kg para 'g') → convierto a base.
        const minBase = form.stock_minimo === "" || form.stock_minimo === null ? "" : (form.unidad === "g" ? Number(form.stock_minimo) * 1000 : Number(form.stock_minimo));
        const payload = { ...form, stock_minimo: minBase, usuario: usuario.nombre_completo };
        try {
          if (modal === "editar") await axios.patch(`${API}/api/insumos/${editandoId}`, payload);
          else await axios.post(`${API}/api/insumos`, payload);
          setModal(null); await cargar(); mostrarMensaje("Insumo guardado");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando", "error"); }
        setGuardando(false);
      }
      async function darBaja(i) {
        if (!window.confirm(`¿Dar de baja el insumo "${i.nombre}"?`)) return;
        try { await axios.post(`${API}/api/insumos/${i.id}/baja`, { usuario: usuario.nombre_completo }); await cargar(); mostrarMensaje("Insumo dado de baja"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error dando de baja", "error"); }
      }
      async function reactivar(i) {
        try { await axios.patch(`${API}/api/insumos/${i.id}`, { activo: true, usuario: usuario.nombre_completo }); await cargar(); mostrarMensaje("Insumo reactivado"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error reactivando", "error"); }
      }

      const inp = { width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" };
      const lbl = { fontSize: 12, color: "#888", display: "block", marginBottom: 4 };
      const GRID = "60px 1.6fr 1fr 70px 120px 110px 120px";

      return (
        <div style={{ padding: 24, maxWidth: 1050, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🧾 Insumos</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={abrirNuevo}>+ Nuevo insumo</button>
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "14px 16px", marginBottom: 16 }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: "#333" }}>⚙️ Descuento automático</div>
            <div style={{ fontSize: 12, color: "#888", margin: "2px 0 10px" }}>Al pasar un pedido a En camino o Entregado se descuentan sus insumos según la receta. Si se anula o se reabre, se devuelven.</div>
            {configLocales === null ? <div style={{ fontSize: 13, color: "#aaa" }}>Cargando…</div>
              : configLocales.map(c => (
                <div key={c.local} style={{ display: "flex", alignItems: "center", gap: 12, padding: "8px 0", borderTop: "1px solid #f5f5f5", flexWrap: "wrap" }}>
                  <button type="button" role="switch" aria-checked={c.descuento_activo} aria-label={`Descuento automático en ${c.local}`} disabled={cambiandoLocal === c.local} onClick={() => cambiarDescuento(c)}
                    style={{ width: 40, height: 22, borderRadius: 999, border: "none", padding: 0, position: "relative", flex: "none", cursor: cambiandoLocal === c.local ? "default" : "pointer", background: c.descuento_activo ? "#1d8a4e" : "#ccc", opacity: cambiandoLocal === c.local ? 0.5 : 1, transition: "background .15s" }}>
                    <span style={{ position: "absolute", top: 3, left: c.descuento_activo ? 21 : 3, width: 16, height: 16, borderRadius: "50%", background: "#fff", transition: "left .15s" }} />
                  </button>
                  <div style={{ fontSize: 13, fontWeight: 600, color: "#333", minWidth: 80 }}>{c.local}</div>
                  <div style={{ fontSize: 12, color: c.descuento_activo ? "#1d8a4e" : "#999" }}>
                    {c.descuento_activo
                      ? `Activo desde ${c.activo_desde ? new Date(c.activo_desde).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—"}${c.actualizado_por ? ` · ${c.actualizado_por}` : ""}`
                      : "Apagado"}
                  </div>
                </div>
              ))}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <input style={{ fontSize: 13, padding: "6px 10px", borderRadius: 8, border: "1px solid #ddd", flex: "1 1 220px" }} placeholder="Buscar por nombre o código…" value={q} onChange={e => setQ(e.target.value)} />
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#666", cursor: "pointer" }}>
              <input type="checkbox" checked={incluirInactivos} onChange={e => setIncluirInactivos(e.target.checked)} /> Incluir inactivos
            </label>
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
              <div>Cód.</div><div>Nombre</div><div>Categoría</div><div>Unidad</div><div style={{ textAlign: "right" }}>Precio c/IVA</div><div style={{ textAlign: "right" }}>Mínimo</div><div></div>
            </div>
            {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : insumos.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay insumos.</div>
              : insumos.map(i => (
                <div key={i.id} style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, padding: "9px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center", opacity: i.activo ? 1 : 0.55 }}>
                  <div style={{ color: "#999", fontSize: 12 }}>{i.codigo ?? "—"}</div>
                  <div style={{ color: "#333", fontWeight: 500, cursor: "pointer" }} onClick={() => abrirEditar(i)}>{i.nombre}{!i.activo && <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 600, color: "#888", background: "#eee", borderRadius: 4, padding: "1px 5px" }}>INACTIVO</span>}</div>
                  <div style={{ color: "#666", fontSize: 12 }}>{i.categoria || "—"}</div>
                  <div style={{ color: "#666", fontSize: 12 }}>{stockUnidadLabel(i.unidad)}</div>
                  <div style={{ textAlign: "right", color: "#555" }}>{i.precio_con_iva != null ? "$" + Number(i.precio_con_iva).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—"}</div>
                  <div style={{ textAlign: "right", color: "#999", fontSize: 12 }}>{i.stock_minimo > 0 ? fmtStock(i.stock_minimo, i.unidad) : "—"}</div>
                  <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                    <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} onClick={() => abrirEditar(i)}>Editar</button>
                    {i.activo
                      ? <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => darBaja(i)}>Baja</button>
                      : <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={() => reactivar(i)}>Reactivar</button>}
                  </div>
                </div>
              ))}
          </div>

          {modal && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16, overflowY: "auto" }} onClick={() => !guardando && setModal(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 560, margin: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 16 }}>{modal === "editar" ? "Editar insumo" : "Nuevo insumo"}</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                  <div><label style={lbl}>Código</label><input type="number" style={inp} value={form.codigo} onChange={e => setCampo("codigo", e.target.value)} /></div>
                  <div><label style={lbl}>Unidad de control</label>
                    <select style={inp} value={form.unidad} onChange={e => setCampo("unidad", e.target.value)}>
                      <option value="g">Peso (gramos / kg)</option>
                      <option value="unidad">Unidad</option>
                    </select>
                  </div>
                  <div style={{ gridColumn: "1 / -1" }}><label style={lbl}>Nombre *</label><input style={inp} value={form.nombre} onChange={e => setCampo("nombre", e.target.value)} /></div>
                  <div><label style={lbl}>Categoría</label><input style={inp} value={form.categoria} onChange={e => setCampo("categoria", e.target.value)} placeholder="Fiambres, Quesos, Panadería…" /></div>
                  <div><label style={lbl}>Peso por feta/porción (g)</label><input type="number" step="0.01" style={inp} value={form.peso_unidad_g} onChange={e => setCampo("peso_unidad_g", e.target.value)} /></div>
                  <div><label style={lbl}>Precio sin IVA {form.unidad === "g" ? "(por kg)" : "(por unidad)"}</label><input type="number" step="0.01" style={inp} value={form.precio_sin_iva} onChange={e => setCampo("precio_sin_iva", e.target.value)} /></div>
                  <div><label style={lbl}>Precio con IVA {form.unidad === "g" ? "(por kg)" : "(por unidad)"}</label><input type="number" step="0.01" style={inp} value={form.precio_con_iva} onChange={e => setCampo("precio_con_iva", e.target.value)} /></div>
                  <div style={{ gridColumn: "1 / -1" }}><label style={lbl}>Stock mínimo ({stockUnidadLabel(form.unidad)})</label><input type="number" step="0.001" style={inp} value={form.stock_minimo} onChange={e => setCampo("stock_minimo", e.target.value)} /></div>
                </div>
                <div style={{ fontSize: 11, color: "#999", marginTop: 8 }}>El stock mínimo se guarda en la unidad base ({form.unidad === "g" ? "se convierte de kg a g" : "unidades"}).</div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={guardando} onClick={() => setModal(null)}>Cancelar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardar}>{guardando ? "Guardando…" : "Guardar"}</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ── Recetas (Fase 2a): editor con módulos anidados + costo estimado. Ver=gestión, escribir=admin. ──
    const RECETA_LINEA_VACIA = { tipoLinea: "insumo", insumo_id: "", subreceta_id: "", modo: "unidades", cantidad: "", peso_g: "", desperdicio_pct: "8" };
    const esPackaging = (cat) => /packaging|packing|pack\b/i.test(String(cat || ""));
    function VistaRecetas({ usuario, onVolver }) {
      const puedeEditar = usuario.rol === "admin" || usuario.rol === "superadmin";
      const [recetas, setRecetas] = useState([]);
      const [insumos, setInsumos] = useState([]);
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      const [q, setQ] = useState("");
      const [filtroTipo, setFiltroTipo] = useState("");
      const [editando, setEditando] = useState(null);   // { id?, nombre, tipo, notas, lineas:[], productos:[] } | null
      const [guardando, setGuardando] = useState(false);
      const [importando, setImportando] = useState(false);
      const [importResumen, setImportResumen] = useState(null);
      const [importandoNavidad, setImportandoNavidad] = useState(false);
      const [importandoCajas, setImportandoCajas] = useState(false);
      const [importandoCombos, setImportandoCombos] = useState(false);
      const [combosResumen, setCombosResumen] = useState(null);
      const [importandoVinculos, setImportandoVinculos] = useState(false);
      const [vinculosResumen, setVinculosResumen] = useState(null);
      const [nuevoProducto, setNuevoProducto] = useState("");

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 4000); }

      async function cargar() {
        setLoading(true);
        try {
          const [rr, ri] = await Promise.all([
            axios.get(`${API}/api/recetas`, { params: { incluirInactivas: "0" } }),
            axios.get(`${API}/api/insumos`),
          ]);
          setRecetas(rr.data); setInsumos(ri.data);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando recetas", "error"); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, []);

      const modulos = recetas.filter(r => r.tipo === "modulo");
      const insumoById = (id) => insumos.find(i => String(i.id) === String(id));
      const modById = (id) => recetas.find(r => String(r.id) === String(id));

      function costoLinea(l) {
        const cant = Number(l.cantidad) || 0;
        if (l.tipoLinea === "modulo") { const m = modById(l.subreceta_id); return (m?.costo_estimado || 0) * cant; }
        const ins = insumoById(l.insumo_id); if (!ins || ins.precio_sin_iva == null) return 0;
        const desp = 1 + (Number(l.desperdicio_pct) || 0) / 100;
        if (ins.unidad === "g") {
          if (l.modo === "unidades") { const peso = l.peso_g ? Number(l.peso_g) : (ins.peso_unidad_g != null ? Number(ins.peso_unidad_g) : null); if (peso == null) return 0; return (cant * peso * desp / 1000) * Number(ins.precio_sin_iva); }
          return (cant * desp / 1000) * Number(ins.precio_sin_iva);
        }
        return cant * desp * Number(ins.precio_sin_iva);
      }
      const costoTotal = (lineas) => (lineas || []).reduce((a, l) => a + costoLinea(l), 0);

      function abrirNuevo(tipo = "producto") { setEditando({ nombre: "", tipo, notas: "", lineas: [], productos: [] }); }
      function abrirEditar(r) {
        setEditando({
          id: r.id, nombre: r.nombre, tipo: r.tipo, notas: r.notas || "",
          productos: (r.productos || []).map(p => ({ id: p.id, nombre: p.producto_nombre })),
          lineas: (r.lineas || []).map(l => l.es_modulo
            ? { tipoLinea: "modulo", insumo_id: "", subreceta_id: String(l.subreceta_id), modo: "unidades", cantidad: String(l.cantidad), peso_g: "", desperdicio_pct: String(l.desperdicio_pct) }
            : { tipoLinea: "insumo", insumo_id: String(l.insumo_id), subreceta_id: "", modo: l.modo, cantidad: String(l.cantidad), peso_g: l.peso_g ?? "", desperdicio_pct: String(l.desperdicio_pct) }),
        });
      }
      const setEd = (k, v) => setEditando(e => ({ ...e, [k]: v }));
      const setLinea = (i, k, v) => setEditando(e => { const ls = [...e.lineas]; ls[i] = { ...ls[i], [k]: v }; return { ...e, lineas: ls }; });
      function agregarLineaInsumo() { setEditando(e => ({ ...e, lineas: [...e.lineas, { ...RECETA_LINEA_VACIA }] })); }
      function agregarLineaModulo() { setEditando(e => ({ ...e, lineas: [...e.lineas, { ...RECETA_LINEA_VACIA, tipoLinea: "modulo" }] })); }
      function quitarLinea(i) { setEditando(e => ({ ...e, lineas: e.lineas.filter((_, j) => j !== i) })); }
      // al elegir insumo, sugerir 0% si es packaging
      function elegirInsumo(i, insumoId) {
        const ins = insumoById(insumoId);
        setEditando(e => { const ls = [...e.lineas]; ls[i] = { ...ls[i], insumo_id: insumoId, desperdicio_pct: esPackaging(ins?.categoria) ? "0" : ls[i].desperdicio_pct, modo: ins?.unidad === "unidad" ? "unidades" : ls[i].modo }; return { ...e, lineas: ls }; });
      }

      function lineasPayload(ls) {
        return (ls || []).filter(l => (l.tipoLinea === "insumo" ? l.insumo_id : l.subreceta_id) && Number(l.cantidad) > 0)
          .map(l => l.tipoLinea === "modulo"
            ? { subreceta_id: Number(l.subreceta_id), modo: "unidades", cantidad: Number(l.cantidad), desperdicio_pct: 0 }
            : { insumo_id: Number(l.insumo_id), modo: l.modo, cantidad: Number(l.cantidad), peso_g: l.peso_g === "" ? null : Number(l.peso_g), desperdicio_pct: l.desperdicio_pct === "" ? 8 : Number(l.desperdicio_pct) });
      }

      async function guardar() {
        if (!editando.nombre.trim()) { mostrarMensaje("El nombre es obligatorio", "error"); return; }
        setGuardando(true);
        try {
          if (editando.id) {
            await axios.patch(`${API}/api/recetas/${editando.id}`, { nombre: editando.nombre.trim(), tipo: editando.tipo, notas: editando.notas, lineas: lineasPayload(editando.lineas), usuario: usuario.nombre_completo });
          } else {
            await axios.post(`${API}/api/recetas`, { nombre: editando.nombre.trim(), tipo: editando.tipo, notas: editando.notas, lineas: lineasPayload(editando.lineas), productos: editando.productos.map(p => ({ nombre: p.nombre })), usuario: usuario.nombre_completo });
          }
          setEditando(null); await cargar(); mostrarMensaje("Receta guardada");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando", "error"); }
        setGuardando(false);
      }
      async function agregarProducto() {
        const nombre = nuevoProducto.trim(); if (!nombre) return;
        if (editando.id) {
          try { const r = await axios.post(`${API}/api/recetas/${editando.id}/productos`, { nombre, usuario: usuario.nombre_completo }); setEditando(e => ({ ...e, productos: [...e.productos, { id: r.data.id, nombre }] })); setNuevoProducto(""); }
          catch (err) { mostrarMensaje(err.response?.data?.error || "Error vinculando", "error"); }
        } else { setEditando(e => ({ ...e, productos: [...e.productos, { nombre }] })); setNuevoProducto(""); }
      }
      async function quitarProducto(p, i) {
        if (editando.id && p.id) { try { await axios.delete(`${API}/api/recetas/${editando.id}/productos/${p.id}`); } catch (err) { mostrarMensaje("Error quitando", "error"); return; } }
        setEditando(e => ({ ...e, productos: e.productos.filter((_, j) => j !== i) }));
      }
      async function duplicar(r) {
        const nombre = window.prompt(`Duplicar "${r.nombre}" como:`, `${r.nombre} (copia)`);
        if (!nombre || !nombre.trim()) return;
        try { await axios.post(`${API}/api/recetas/${r.id}/duplicar`, { nombre: nombre.trim(), usuario: usuario.nombre_completo }); await cargar(); mostrarMensaje("Receta duplicada"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error duplicando", "error"); }
      }
      async function darBaja(r) {
        if (!window.confirm(`¿Dar de baja la receta "${r.nombre}"?`)) return;
        try { await axios.post(`${API}/api/recetas/${r.id}/baja`, { usuario: usuario.nombre_completo }); await cargar(); mostrarMensaje("Receta dada de baja"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error", "error"); }
      }
      async function importar() {
        if (!window.confirm("Importar las recetas iniciales desde el archivo semilla. Las que ya existan (por nombre) se saltean. ¿Continuar?")) return;
        setImportando(true);
        try { const r = await axios.post(`${API}/api/recetas/importar-inicial`, { usuario: usuario.nombre_completo }); setImportResumen(r.data.resumen); await cargar(); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error importando", "error"); }
        setImportando(false);
      }
      async function importarNavidad() {
        if (!window.confirm("Importar las 6 cajas navideñas 2026: crea los insumos nuevos (sin precio) y las recetas, cada una vinculada a su propio nombre. Si algún insumo no coincide con el maestro no se importa nada. Las recetas que ya existan (por nombre) no se tocan. ¿Continuar?")) return;
        setImportandoNavidad(true);
        try { const r = await axios.post(`${API}/api/recetas/importar-inicial`, { usuario: usuario.nombre_completo, seed: "navidad_2026" }); setImportResumen({ ...r.data.resumen, titulo: "Importación Navidad 2026" }); await cargar(); }
        catch (err) {
          const d = err.response?.data;
          if (d?.conflictos?.length) setImportResumen({ titulo: "Importación Navidad 2026", bloqueado: d.error, conflictos: d.conflictos });
          else mostrarMensaje(d?.error || "Error importando", "error");
        }
        setImportandoNavidad(false);
      }
      async function importarCajas() {
        if (!window.confirm("Importar cajas 2026: crea los semielaborados Marketdely, las 8 cajas y los insumos nuevos (sin precio), cambia las líneas de las 6 cajas de Navidad para que usen los semielaborados y vincula cada receta a su producto de la tienda. Si algún insumo o componente no coincide no se importa nada. Lo que ya existe (por nombre) no se toca. ¿Continuar?")) return;
        setImportandoCajas(true);
        try { const r = await axios.post(`${API}/api/recetas/importar-inicial`, { usuario: usuario.nombre_completo, seed: "cajas_2026" }); setImportResumen({ ...r.data.resumen, titulo: "Importación cajas 2026" }); await cargar(); }
        catch (err) {
          const d = err.response?.data;
          if (d?.error && Array.isArray(d.conflictos)) setImportResumen({ titulo: "Importación cajas 2026", bloqueado: d.error, conflictos: d.conflictos });
          else mostrarMensaje(d?.error || "Error importando", "error");
        }
        setImportandoCajas(false);
      }
      async function importarCombos() {
        if (!window.confirm("Importar los combos desde el archivo semilla. Los combos con recetas faltantes quedan pendientes; los que ya existan se saltean. ¿Continuar?")) return;
        setImportandoCombos(true);
        try { const r = await axios.post(`${API}/api/recetas/importar-combos`, { usuario: usuario.nombre_completo }); setCombosResumen(r.data.resumen); await cargar(); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error importando combos", "error"); }
        setImportandoCombos(false);
      }
      async function importarVinculos() {
        if (!window.confirm("Importar los vínculos producto → receta desde vinculos_seed.json. Los que ya existen se saltean y los que chocan con otra receta no se tocan (quedan como conflicto). ¿Continuar?")) return;
        setImportandoVinculos(true);
        try { const r = await axios.post(`${API}/api/recetas/importar-vinculos`, { usuario: usuario.nombre_completo }); setVinculosResumen(r.data.resumen); await cargar(); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error importando vínculos", "error"); }
        setImportandoVinculos(false);
      }

      const lista = recetas.filter(r => (!filtroTipo || r.tipo === filtroTipo) && (!q || r.nombre.toLowerCase().includes(q.toLowerCase())));
      const inp = { width: "100%", fontSize: 13, padding: "7px 9px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" };

      // ---- Editor ----
      if (editando) {
        const costoDetalle = editando.lineas.map((l, i) => ({ i, l, costo: costoLinea(l) }));
        const total = costoTotal(editando.lineas);
        return (
          <div style={{ padding: 24, maxWidth: 920, margin: "0 auto" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
              <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>{editando.id ? "Editar receta" : "Nueva receta"}</div>
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={() => setEditando(null)}>← Volver a la lista</button>
            </div>
            {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20, marginBottom: 16 }}>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                <div style={{ flex: "2 1 300px" }}><label style={{ fontSize: 12, color: "#888" }}>Nombre</label><input style={inp} value={editando.nombre} onChange={e => setEd("nombre", e.target.value)} disabled={!puedeEditar} /></div>
                <div style={{ flex: "1 1 140px" }}><label style={{ fontSize: 12, color: "#888" }}>Tipo</label>
                  <select style={inp} value={editando.tipo} onChange={e => setEd("tipo", e.target.value)} disabled={!puedeEditar}><option value="producto">Producto</option><option value="semielaborado">Semi elaborado</option><option value="modulo">Módulo</option><option value="combo">Combo</option></select>
                </div>
              </div>

              {editando.tipo !== "modulo" && (
                <div style={{ marginTop: 14 }}>
                  <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Productos de venta vinculados</label>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 6 }}>
                    {editando.productos.map((p, i) => (
                      <span key={p.id || i} style={{ fontSize: 12, background: "#f0f0e8", borderRadius: 6, padding: "3px 8px", display: "flex", alignItems: "center", gap: 6 }}>
                        {p.nombre}{puedeEditar && <button style={{ border: "none", background: "none", color: "#c0392b", cursor: "pointer", fontSize: 13 }} onClick={() => quitarProducto(p, i)}>✕</button>}
                      </span>
                    ))}
                    {editando.productos.length === 0 && <span style={{ fontSize: 12, color: "#aaa" }}>Sin productos vinculados.</span>}
                  </div>
                  {puedeEditar && <div style={{ display: "flex", gap: 6 }}>
                    <input style={{ ...inp, flex: 1 }} placeholder="Nombre exacto del producto de venta…" value={nuevoProducto} onChange={e => setNuevoProducto(e.target.value)} onKeyDown={e => { if (e.key === "Enter") agregarProducto(); }} />
                    <button style={{ fontSize: 12, padding: "7px 12px", borderRadius: 6, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={agregarProducto}>+ Vincular</button>
                  </div>}
                </div>
              )}
            </div>

            {/* Líneas */}
            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20, marginBottom: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                <div style={{ fontSize: 14, fontWeight: 700, color: "#333" }}>Composición</div>
                {puedeEditar && <div style={{ display: "flex", gap: 6 }}>
                  <button style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={agregarLineaInsumo}>+ Insumo</button>
                  <button style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={agregarLineaModulo}>+ Componente</button>
                </div>}
              </div>
              {editando.lineas.length === 0 && <div style={{ fontSize: 13, color: "#aaa" }}>Sin líneas todavía.</div>}
              {editando.lineas.map((l, i) => {
                const ins = insumoById(l.insumo_id);
                return (
                  <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", padding: "6px 0", borderBottom: "1px solid #f5f5f5", flexWrap: "wrap" }}>
                    {l.tipoLinea === "modulo" ? (
                      <>
                        <span style={{ fontSize: 10, fontWeight: 700, color: "#1d4ed8", background: "#dbeafe", borderRadius: 4, padding: "2px 6px" }}>RECETA</span>
                        <select style={{ ...inp, flex: "2 1 220px", width: "auto" }} value={l.subreceta_id} onChange={e => setLinea(i, "subreceta_id", e.target.value)} disabled={!puedeEditar}>
                          <option value="">Elegir componente…</option>
                          <optgroup label="Módulos">
                            {recetas.filter(r => r.tipo === "modulo" && r.id !== editando.id).map(r => <option key={r.id} value={r.id}>{r.nombre}</option>)}
                          </optgroup>
                          <optgroup label="Semi Elaborados">
                            {recetas.filter(r => r.tipo === "semielaborado" && r.id !== editando.id).map(r => <option key={r.id} value={r.id}>{r.nombre}</option>)}
                          </optgroup>
                          <optgroup label="Productos">
                            {recetas.filter(r => r.tipo === "producto" && r.id !== editando.id).map(r => <option key={r.id} value={r.id}>{r.nombre}</option>)}
                          </optgroup>
                          <optgroup label="Combos">
                            {recetas.filter(r => r.tipo === "combo" && r.id !== editando.id).map(r => <option key={r.id} value={r.id}>{r.nombre}</option>)}
                          </optgroup>
                        </select>
                        <input type="number" min="0" step="1" style={{ ...inp, width: 90 }} placeholder="cant." value={l.cantidad} onChange={e => setLinea(i, "cantidad", e.target.value)} disabled={!puedeEditar} />
                      </>
                    ) : (
                      <>
                        <select style={{ ...inp, flex: "2 1 220px", width: "auto" }} value={l.insumo_id} onChange={e => elegirInsumo(i, e.target.value)} disabled={!puedeEditar}>
                          <option value="">Elegir insumo…</option>
                          {insumos.map(ins2 => <option key={ins2.id} value={ins2.id}>{ins2.codigo ? `${ins2.codigo} · ` : ""}{ins2.nombre} ({stockUnidadLabel(ins2.unidad)})</option>)}
                        </select>
                        <select style={{ ...inp, width: 110 }} value={l.modo} onChange={e => setLinea(i, "modo", e.target.value)} disabled={!puedeEditar || ins?.unidad === "unidad"}>
                          <option value="unidades">unidades</option>
                          <option value="gramos">gramos</option>
                        </select>
                        <input type="number" min="0" step="0.01" style={{ ...inp, width: 80 }} placeholder="cant." value={l.cantidad} onChange={e => setLinea(i, "cantidad", e.target.value)} disabled={!puedeEditar} />
                        {ins?.unidad === "g" && l.modo === "unidades" && <input type="number" min="0" step="0.01" style={{ ...inp, width: 90 }} placeholder={`peso g${ins?.peso_unidad_g != null ? ` (${ins.peso_unidad_g})` : ""}`} value={l.peso_g} onChange={e => setLinea(i, "peso_g", e.target.value)} disabled={!puedeEditar} />}
                        <input type="number" min="0" step="1" style={{ ...inp, width: 70 }} placeholder="% desp" value={l.desperdicio_pct} onChange={e => setLinea(i, "desperdicio_pct", e.target.value)} disabled={!puedeEditar} title="% desperdicio" />
                      </>
                    )}
                    <span style={{ fontSize: 12, color: "#888", minWidth: 90, textAlign: "right" }}>{costoLinea(l) > 0 ? "$" + costoLinea(l).toLocaleString("es-AR", { maximumFractionDigits: 2 }) : "—"}</span>
                    {puedeEditar && <button style={{ border: "none", background: "none", color: "#c0392b", cursor: "pointer", fontSize: 14 }} onClick={() => quitarLinea(i)}>✕</button>}
                  </div>
                );
              })}
              <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12, fontSize: 14 }}>
                <span style={{ color: "#555" }}>Costo estimado (sin IVA):&nbsp;</span><b style={{ color: "#333" }}>${total.toLocaleString("es-AR", { maximumFractionDigits: 2 })}</b>
              </div>
            </div>

            {puedeEditar && (
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button style={{ fontSize: 13, padding: "9px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} disabled={guardando} onClick={() => setEditando(null)}>Cancelar</button>
                <button style={{ fontSize: 13, fontWeight: 600, padding: "9px 20px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardar}>{guardando ? "Guardando…" : "Guardar receta"}</button>
              </div>
            )}
          </div>
        );
      }

      // ---- Lista ----
      return (
        <div style={{ padding: 24, maxWidth: 900, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📖 Recetas</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {puedeEditar && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={() => abrirNuevo("producto")}>+ Nueva receta</button>}
              {puedeEditar && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} onClick={() => abrirNuevo("modulo")}>+ Módulo</button>}
              {puedeEditar && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} onClick={() => abrirNuevo("semielaborado")}>+ Semi elaborado</button>}
              {puedeEditar && <button style={{ fontSize: 12, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d4ed8", background: "#dbeafe", color: "#1d4ed8", cursor: importando ? "default" : "pointer" }} disabled={importando} onClick={importar}>{importando ? "Importando…" : "Importar recetas iniciales"}</button>}
              {puedeEditar && <button style={{ fontSize: 12, padding: "8px 14px", borderRadius: 8, border: "1px solid #b91c1c", background: "#fdecea", color: "#b91c1c", cursor: importandoNavidad ? "default" : "pointer" }} disabled={importandoNavidad} onClick={importarNavidad}>{importandoNavidad ? "Importando…" : "Importar recetas Navidad 2026"}</button>}
              {puedeEditar && <button style={{ fontSize: 12, padding: "8px 14px", borderRadius: 8, border: "1px solid #b45309", background: "#fef3c7", color: "#b45309", cursor: importandoCajas ? "default" : "pointer" }} disabled={importandoCajas} onClick={importarCajas}>{importandoCajas ? "Importando…" : "Importar cajas 2026"}</button>}
              {puedeEditar && <button style={{ fontSize: 12, padding: "8px 14px", borderRadius: 8, border: "1px solid #8e44ad", background: "#f3e8fb", color: "#8e44ad", cursor: importandoCombos ? "default" : "pointer" }} disabled={importandoCombos} onClick={importarCombos}>{importandoCombos ? "Importando…" : "Importar combos"}</button>}
              {puedeEditar && <button style={{ fontSize: 12, padding: "8px 14px", borderRadius: 8, border: "1px solid #0f766e", background: "#e6f6f4", color: "#0f766e", cursor: importandoVinculos ? "default" : "pointer" }} disabled={importandoVinculos} onClick={importarVinculos}>{importandoVinculos ? "Importando…" : "Importar vínculos"}</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <input style={{ fontSize: 13, padding: "6px 10px", borderRadius: 8, border: "1px solid #ddd", flex: "1 1 220px" }} placeholder="Buscar receta…" value={q} onChange={e => setQ(e.target.value)} />
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={filtroTipo} onChange={e => setFiltroTipo(e.target.value)}>
              <option value="">Todas</option><option value="producto">Productos</option><option value="semielaborado">Semi Elaborados</option><option value="modulo">Módulos</option><option value="combo">Combos</option>
            </select>
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "grid", gridTemplateColumns: "1.8fr 90px 1.4fr 120px 150px", gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
              <div>Nombre</div><div>Tipo</div><div>Productos</div><div style={{ textAlign: "right" }}>Costo est.</div><div></div>
            </div>
            {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : lista.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay recetas. {puedeEditar && "Podés importar las iniciales."}</div>
              : lista.map((r, i) => (
                <Fragment key={r.id}>
                {r.tipo === "semielaborado" && lista[i - 1]?.tipo !== "semielaborado" && (
                  <div style={{ padding: "8px 16px", background: "#fef3c7", borderBottom: "1px solid #f5e1a4", fontSize: 11, fontWeight: 700, color: "#b45309", textTransform: "uppercase" }}>Semi Elaborados</div>
                )}
                <div style={{ display: "grid", gridTemplateColumns: "1.8fr 90px 1.4fr 120px 150px", gap: 8, padding: "9px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center" }}>
                  <div style={{ color: "#333", fontWeight: 500, cursor: "pointer" }} onClick={() => abrirEditar(r)}>
                    {r.nombre}
                    {(r.avisos || []).length > 0 && <span title={r.avisos.map(a => a.detalle).join("\n")} style={{ marginLeft: 6, fontSize: 11, color: "#e6a23c" }}>⚠️</span>}
                  </div>
                  <div>{(() => { const bt = r.tipo === "modulo" ? { l: "MÓDULO", c: "#1d4ed8", b: "#dbeafe" } : r.tipo === "semielaborado" ? { l: "SEMI ELAB.", c: "#b45309", b: "#fef3c7" } : r.tipo === "combo" ? { l: "COMBO", c: "#8e44ad", b: "#f3e8fb" } : { l: "PRODUCTO", c: "#1d8a4e", b: "#eafaf1" }; return <span style={{ fontSize: 9, fontWeight: 600, color: bt.c, background: bt.b, borderRadius: 4, padding: "2px 6px" }}>{bt.l}</span>; })()}</div>
                  <div style={{ color: "#888", fontSize: 12 }}>{(r.productos || []).map(p => p.producto_nombre).join(", ") || "—"}</div>
                  <div style={{ textAlign: "right", color: "#555" }}>${Number(r.costo_estimado || 0).toLocaleString("es-AR", { maximumFractionDigits: 2 })}</div>
                  <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                    <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} onClick={() => abrirEditar(r)}>{puedeEditar ? "Editar" : "Ver"}</button>
                    {puedeEditar && <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} onClick={() => duplicar(r)}>Duplicar</button>}
                    {puedeEditar && <button style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => darBaja(r)}>Baja</button>}
                  </div>
                </div>
                </Fragment>
              ))}
          </div>

          {importResumen && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => setImportResumen(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 480, maxHeight: "80vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 12 }}>{importResumen.titulo || "Importación de recetas"}</div>
                {importResumen.bloqueado ? (
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 700, color: "#c0392b", marginBottom: 6 }}>{importResumen.bloqueado}</div>
                    <div style={{ maxHeight: 260, overflowY: "auto", fontSize: 12, color: "#b45309" }}>{importResumen.conflictos.map((e, i) => <div key={i}>· {e}</div>)}</div>
                  </div>
                ) : (
                <div style={{ fontSize: 13, color: "#555", lineHeight: 1.8 }}>
                  {importResumen.insumos_creados && <>Insumos creados (sin precio): <b>{importResumen.insumos_creados.length}</b><br /></>}
                  {importResumen.semielaborados_creados != null && <>Semielaborados creados: <b>{importResumen.semielaborados_creados}</b><br /></>}
                  {importResumen.modulos_creados != null && <>Módulos creados: <b>{importResumen.modulos_creados}</b><br /></>}
                  Recetas creadas: <b>{importResumen.recetas_creadas}</b><br />
                  Salteadas (ya existían): <b>{importResumen.salteadas}</b>{importResumen.salteadas_nombres?.length > 0 && <span style={{ fontSize: 12, color: "#b45309" }}> — {importResumen.salteadas_nombres.join(", ")}</span>}<br />
                  Productos vinculados: <b>{importResumen.vinculadas}</b>{importResumen.vinculos_ya_estaban > 0 && <span style={{ fontSize: 12, color: "#888" }}> (ya estaban: {importResumen.vinculos_ya_estaban})</span>}
                  {importResumen.reemplazadas && <><br />Recetas actualizadas: <b>{importResumen.reemplazadas.length}</b>{importResumen.sin_cambios?.length > 0 && <span style={{ fontSize: 12, color: "#888" }}> (sin cambios: {importResumen.sin_cambios.length})</span>}</>}
                  {importResumen.reemplazadas?.map(x => (
                    <div key={x.nombre} style={{ fontSize: 12, lineHeight: 1.5, marginTop: 6 }}>
                      <b>{x.nombre}</b>
                      <div style={{ color: "#999" }}>Antes: {x.antes.join(" · ")}</div>
                      <div style={{ color: "#2a7a4b" }}>Ahora: {x.despues.join(" · ")}</div>
                    </div>
                  ))}
                  {importResumen.vinculos_conflicto?.length > 0 && (
                    <div style={{ marginTop: 8 }}>
                      <div style={{ fontSize: 12, fontWeight: 700, color: "#b45309" }}>Productos ya vinculados a otra receta (no se tocaron): {importResumen.vinculos_conflicto.length}</div>
                      {importResumen.vinculos_conflicto.map((c, i) => <div key={i} style={{ fontSize: 12, color: "#b45309" }}>· "{c.producto}" está en "{c.vinculado_a}"{c.receta_activa ? "" : " (dada de baja)"}; iba a "{c.receta}"</div>)}
                    </div>
                  )}
                  {importResumen.insumos_creados?.length > 0 && <div style={{ fontSize: 12, color: "#888", lineHeight: 1.5, marginTop: 6 }}>{importResumen.insumos_creados.join(" · ")}</div>}
                </div>
                )}
                {importResumen.errores?.length > 0 && (
                  <div style={{ marginTop: 12 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "#c0392b", marginBottom: 4 }}>Errores ({importResumen.errores.length})</div>
                    <div style={{ maxHeight: 200, overflowY: "auto", fontSize: 12, color: "#b45309" }}>{importResumen.errores.map((e, i) => <div key={i}>· {e}</div>)}</div>
                  </div>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 16 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={() => setImportResumen(null)}>Listo</button>
                </div>
              </div>
            </div>
          )}

          {combosResumen && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => setCombosResumen(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 520, maxHeight: "80vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 12 }}>Importación de combos</div>
                <div style={{ fontSize: 13, color: "#555", lineHeight: 1.8 }}>
                  Combos creados: <b>{combosResumen.creados}</b><br />
                  Salteados (ya existían): <b>{combosResumen.salteados}</b><br />
                  Pendientes (falta alguna receta): <b>{combosResumen.pendientes?.length || 0}</b>
                </div>
                {combosResumen.pendientes?.length > 0 && (
                  <div style={{ marginTop: 12 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "#b45309", marginBottom: 4 }}>Pendientes</div>
                    <div style={{ maxHeight: 240, overflowY: "auto", fontSize: 12, color: "#8a6d3b" }}>
                      {combosResumen.pendientes.map((p, i) => <div key={i} style={{ padding: "3px 0" }}>· <b>{p.combo}</b> — falta: {p.falta.join(", ")}</div>)}
                    </div>
                  </div>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 16 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={() => setCombosResumen(null)}>Listo</button>
                </div>
              </div>
            </div>
          )}

          {vinculosResumen && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => setVinculosResumen(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 560, maxHeight: "80vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 12 }}>Importación de vínculos</div>
                <div style={{ fontSize: 13, color: "#555", lineHeight: 1.8 }}>
                  Vínculos creados: <b>{vinculosResumen.creados}</b><br />
                  Salteados (ya estaban): <b>{vinculosResumen.salteados}</b><br />
                  Conflictos (vinculados a otra receta, no se tocaron): <b>{vinculosResumen.conflictos?.length || 0}</b><br />
                  Recetas no encontradas: <b>{vinculosResumen.recetas_no_encontradas?.length || 0}</b>
                  {vinculosResumen.invalidos?.length > 0 && <><br />Inválidos: <b>{vinculosResumen.invalidos.length}</b></>}
                </div>
                {vinculosResumen.conflictos?.length > 0 && (
                  <div style={{ marginTop: 12 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "#c0392b", marginBottom: 4 }}>Conflictos</div>
                    <div style={{ maxHeight: 200, overflowY: "auto", fontSize: 12, color: "#8a3b2b" }}>
                      {vinculosResumen.conflictos.map((c, i) => <div key={i} style={{ padding: "3px 0" }}>· <b>{c.producto}</b> → pedía «{c.receta}», ya está en «{c.vinculado_a}»{c.receta_activa ? "" : " (dada de baja)"}</div>)}
                    </div>
                  </div>
                )}
                {vinculosResumen.recetas_no_encontradas?.length > 0 && (
                  <div style={{ marginTop: 12 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "#b45309", marginBottom: 4 }}>Recetas no encontradas (o dadas de baja)</div>
                    <div style={{ maxHeight: 200, overflowY: "auto", fontSize: 12, color: "#8a6d3b" }}>
                      {vinculosResumen.recetas_no_encontradas.map((c, i) => <div key={i} style={{ padding: "3px 0" }}>· <b>{c.producto}</b> → «{c.receta}»</div>)}
                    </div>
                  </div>
                )}
                {vinculosResumen.invalidos?.length > 0 && (
                  <div style={{ marginTop: 12 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "#b45309", marginBottom: 4 }}>Inválidos</div>
                    <div style={{ maxHeight: 160, overflowY: "auto", fontSize: 12, color: "#8a6d3b" }}>
                      {vinculosResumen.invalidos.map((c, i) => <div key={i} style={{ padding: "3px 0" }}>· {c.producto || "(sin producto)"} → {c.receta || "(sin receta)"}: {c.motivo}</div>)}
                    </div>
                  </div>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 16 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={() => setVinculosResumen(null)}>Listo</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ── Productos necesarios (demanda × recetas → insumos vs stock) ──
    // ── Productos sin receta + modales «Vincular a receta existente» / «Crear receta». COMPARTIDO por
    // Productos necesarios y Productos utilizados. onCambio = recargar la vista después de vincular / crear.
    // "Sin receta" separado en productos del CATÁLOGO (lista principal + contador) y VARIABLES (cargados a mano en un
    // pedido: un solo renglón "Variables (N)", cerrado por defecto). El server marca cada renglón con origen
    // "catalogo" | "variable" y sus pedidos. Si no pudo leer el catálogo (catalogoDisponible === false) no separa nada.
    function SinRecetaVinculos({ usuario, sinReceta, catalogoDisponible, onCambio, mostrarMensaje }) {
      const [verVariables, setVerVariables] = useState(false);
      const variables = sinReceta.filter(s => s.origen === "variable");
      const deCatalogo = sinReceta.filter(s => s.origen !== "variable");
      const [vincular, setVincular] = useState(null);    // { producto } | null
      const [recetas, setRecetas] = useState([]);
      const [busqReceta, setBusqReceta] = useState("");
      const [vincularError, setVincularError] = useState("");   // error del vínculo, visible DENTRO del modal
      const [vinculando, setVinculando] = useState(null);       // id de la receta que se está vinculando
      const [crear, setCrear] = useState(null);          // { producto, nombre } | null

      // Productos, semielaborados y combos (los módulos no se venden, no se vinculan a productos de la tienda).
      async function cargarRecetas() {
        try { const r = await axios.get(`${API}/api/recetas`); setRecetas(r.data.filter(x => x.tipo === "producto" || x.tipo === "semielaborado" || x.tipo === "combo")); }
        catch (e) { setVincularError(e.response?.data?.error || "No se pudieron cargar las recetas"); }
      }
      function abrirVincular(producto) { setVincular({ producto }); setBusqReceta(""); setVincularError(""); cargarRecetas(); }

      async function vincularA(recetaId) {
        setVincularError(""); setVinculando(recetaId);
        try {
          const r = await axios.post(`${API}/api/recetas/${recetaId}/productos`, { nombre: vincular.producto, usuario: usuario.nombre_completo });
          setVincular(null); await onCambio();
          mostrarMensaje(r.data?.reasignadoDe ? `Producto vinculado (estaba en la receta dada de baja «${r.data.reasignadoDe}»)` : "Producto vinculado");
        } catch (err) { setVincularError(err.response?.data?.error || "Error vinculando"); }
        setVinculando(null);
      }
      async function crearReceta() {
        if (!crear.nombre.trim()) { mostrarMensaje("Falta el nombre", "error"); return; }
        try {
          await axios.post(`${API}/api/recetas`, { nombre: crear.nombre.trim(), tipo: "producto", lineas: [], productos: [{ nombre: crear.producto }], usuario: usuario.nombre_completo });
          setCrear(null); await onCambio(); mostrarMensaje("Receta creada y vinculada. Cargale las líneas en «Recetas».");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error creando receta", "error"); }
      }
      const recetasFiltradas = recetas.filter(r => !busqReceta || r.nombre.toLowerCase().includes(busqReceta.toLowerCase()));

      return (
        <>
          {/* Sin catálogo: no se separa nada (lista como siempre) */}
          {catalogoDisponible === false && sinReceta.length > 0 && (
            <div style={{ background: "#fffbea", border: "1px solid #f5e1a4", color: "#8a6d00", borderRadius: 8, padding: "8px 12px", fontSize: 12, marginBottom: 10 }}>
              ⚠️ No se pudo leer el catálogo de Tienda Nube: esta lista no separa los productos del catálogo de los variables cargados a mano.
            </div>
          )}

          {/* Variables: un solo renglón, cerrado por defecto */}
          {variables.length > 0 && (
            <div style={{ background: "#fff", border: "1px solid #e5e5e5", borderRadius: 10, overflow: "hidden", marginBottom: 10 }}>
              <button type="button" aria-expanded={verVariables} onClick={() => setVerVariables(v => !v)}
                style={{ width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "8px 16px", background: "#f7f7f5", border: "none", cursor: "pointer", fontSize: 12, fontWeight: 700, color: "#555", textAlign: "left" }}>
                <span>{verVariables ? "▾" : "▸"} Variables ({variables.length})</span>
                <span style={{ fontWeight: 400, color: "#999" }}>cargados a mano en pedidos · no tienen receta</span>
              </button>
              {verVariables && variables.map((s, i) => (
                <div key={i} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 16px", borderTop: "1px solid #f5f5f5", fontSize: 13, flexWrap: "wrap" }}>
                  <span style={{ flex: 1, color: "#333", minWidth: 180 }}>
                    {s.producto} <span style={{ color: "#999" }}>× {s.cantidad}</span>
                    {s.pedidos?.length > 0 && <span style={{ display: "block", fontSize: 11, color: "#888" }}>Pedidos: {s.pedidos.join(", ")}</span>}
                  </span>
                  <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #1d4ed8", background: "#dbeafe", color: "#1d4ed8", cursor: "pointer" }} onClick={() => abrirVincular(s.producto)}>Vincular a receta existente</button>
                </div>
              ))}
            </div>
          )}

          {/* Sin receta (productos del catálogo) */}
          {deCatalogo.length > 0 && (
            <div style={{ background: "#fff", border: "1px solid #f5c6cb", borderRadius: 10, overflow: "hidden", marginBottom: 16 }}>
              <div style={{ padding: "8px 16px", background: "#fdecea", color: "#c0392b", fontSize: 12, fontWeight: 700 }}>⚠️ {deCatalogo.length} producto(s) sin receta (no se explotan a insumos)</div>
              {deCatalogo.map((s, i) => (
                <div key={i} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, flexWrap: "wrap" }}>
                  <span style={{ flex: 1, color: "#333", minWidth: 180 }}>{s.producto} <span style={{ color: "#999" }}>× {s.cantidad}</span></span>
                  <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #1d4ed8", background: "#dbeafe", color: "#1d4ed8", cursor: "pointer" }} onClick={() => abrirVincular(s.producto)}>Vincular a receta existente</button>
                  <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={() => setCrear({ producto: s.producto, nombre: s.producto })}>Crear receta</button>
                </div>
              ))}
            </div>
          )}

          {/* Modal vincular a receta existente */}
          {vincular && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => setVincular(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 480, maxHeight: "80vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#333", marginBottom: 4 }}>Vincular producto a receta</div>
                <div style={{ fontSize: 12, color: "#888", marginBottom: 12 }}>«{vincular.producto}»</div>
                <input style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box", marginBottom: 10 }} placeholder="Buscar producto o combo…" value={busqReceta} onChange={e => setBusqReceta(e.target.value)} />
                {vincularError && <div style={{ background: "#fdecea", border: "1px solid #f5c6cb", color: "#c0392b", borderRadius: 8, padding: "8px 10px", fontSize: 12, marginBottom: 10 }}>⚠️ {vincularError}</div>}
                <div style={{ maxHeight: 300, overflowY: "auto" }}>
                  {recetasFiltradas.map(r => (
                    <div key={r.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "8px 0", borderBottom: "1px solid #f5f5f5", fontSize: 13 }}>
                      <span style={{ color: "#333" }}>
                        {r.nombre}
                        <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 600, borderRadius: 4, padding: "2px 6px", ...(r.tipo === "combo" ? { color: "#8e44ad", background: "#f3e8fb" } : r.tipo === "semielaborado" ? { color: "#b45309", background: "#fef3c7" } : { color: "#1d8a4e", background: "#eafaf1" }) }}>{r.tipo === "combo" ? "COMBO" : r.tipo === "semielaborado" ? "SEMI ELAB." : "PRODUCTO"}</span>
                      </span>
                      <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #1d4ed8", background: "#dbeafe", color: "#1d4ed8", cursor: vinculando ? "default" : "pointer", flex: "none" }} disabled={!!vinculando} onClick={() => vincularA(r.id)}>{vinculando === r.id ? "Vinculando…" : "Vincular"}</button>
                    </div>
                  ))}
                  {recetasFiltradas.length === 0 && <div style={{ fontSize: 12, color: "#aaa", padding: 8 }}>Sin recetas.</div>}
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={() => setVincular(null)}>Cerrar</button>
                </div>
              </div>
            </div>
          )}

          {/* Modal crear receta */}
          {crear && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }} onClick={() => setCrear(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: "100%", maxWidth: 420 }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#333", marginBottom: 12 }}>Crear receta para «{crear.producto}»</div>
                <label style={{ fontSize: 12, color: "#888", display: "block", marginBottom: 4 }}>Nombre de la receta</label>
                <input style={{ width: "100%", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" }} value={crear.nombre} onChange={e => setCrear(c => ({ ...c, nombre: e.target.value }))} />
                <div style={{ fontSize: 11, color: "#999", marginTop: 6 }}>Se crea vacía y con este producto vinculado. Después cargale las líneas en «Recetas».</div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
                  <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={() => setCrear(null)}>Cancelar</button>
                  <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 18px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={crearReceta}>Crear</button>
                </div>
              </div>
            </div>
          )}
        </>
      );
    }

    function VistaNecesidades({ usuario, onVolver }) {
      const manana = (() => { const h = new Date(); h.setDate(h.getDate() + 1); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}-${String(h.getDate()).padStart(2, "0")}`; })();
      const [desde, setDesde] = useState(manana);
      const [hasta, setHasta] = useState(manana);
      const [local, setLocal] = useState("Ambos");
      const [data, setData] = useState({ items: [], semielaborados: [], sin_receta: [], avisos: [] });
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      const [semiAbierto, setSemiAbierto] = useState(null);   // receta_id del semielaborado con el desglose abierto
      const semis = data.semielaborados || [];
      const totalSemis = semis.reduce((a, x) => a + Number(x.cantidad || 0), 0);
      const fmtUnid = (n) => Number(n || 0).toLocaleString("es-AR", { maximumFractionDigits: 2 });

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 4000); }
      async function cargar() {
        setLoading(true);
        try {
          const params = { desde, hasta };
          if (local === "A. Thomas" || local === "French") params.local = local;
          const r = await axios.get(`${API}/api/insumos/necesidades`, { params });
          setData(r.data);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando necesidades", "error"); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, [desde, hasta, local]);

      // agrupar por categoría
      const porCategoria = {};
      for (const i of data.items) (porCategoria[i.categoria || "(sin categoría)"] = porCategoria[i.categoria || "(sin categoría)"] || []).push(i);
      const categoriasOrd = Object.keys(porCategoria).sort();

      // Subtotales por categoría: sumar por unidad base (no mezclar kg con unidades).
      const sumaCat = (items, campo) => { const acc = {}; for (const i of items) acc[i.unidad] = (acc[i.unidad] || 0) + Number(i[campo] || 0); return acc; };
      const fmtMulti = (acc) => { const partes = ["g", "unidad"].filter(u => Math.abs(acc[u] || 0) > 0.0001).map(u => fmtStock(acc[u], u)); return partes.length ? partes.join(" + ") : "—"; };

      function exportar() {
        const datos = [];
        for (const cat of categoriasOrd) {
          const items = porCategoria[cat];
          for (const i of items) datos.push({ "Categoría": cat, "Insumo": i.nombre, "Necesario": stockAMostrar(i.necesario, i.unidad), "Stock": stockAMostrar(i.stock, i.unidad), "Faltante": stockAMostrar(i.faltante, i.unidad), "Unidad": stockUnidadLabel(i.unidad) });
          datos.push({ "Categoría": cat, "Insumo": `TOTAL ${cat}`, "Necesario": fmtMulti(sumaCat(items, "necesario")), "Stock": fmtMulti(sumaCat(items, "stock")), "Faltante": fmtMulti(sumaCat(items, "faltante")), "Unidad": "" });
        }
        const hojas = [{ name: "Necesidades", data: datos }];
        if (semis.length > 0) {
          // Hoja aparte e informativa: los insumos de estos semielaborados ya están en "Necesidades".
          const filas = [];
          for (const x of semis) {
            filas.push({ "Semi elaborado": x.nombre, "Origen": "TOTAL", "Unidades": Number(x.cantidad) });
            for (const d of x.desglose || []) filas.push({ "Semi elaborado": x.nombre, "Origen": d.origen, "Unidades": Number(d.cantidad) });
          }
          filas.push({ "Semi elaborado": "TOTAL", "Origen": "", "Unidades": totalSemis });
          hojas.push({ name: "Semi elaborados a preparar", data: filas });
        }
        exportarExcel(`necesidades_${desde}_${hasta}.xlsx`, hojas);
      }

      return (
        <div style={{ padding: 24, maxWidth: 1000, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🧮 Productos necesarios</div>
            <div style={{ display: "flex", gap: 8 }}>
              {(data.items.length > 0 || semis.length > 0) && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={exportar}>📊 Excel</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
            <input type="date" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={desde} onChange={e => setDesde(e.target.value)} />
            <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
            <input type="date" style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={hasta} onChange={e => setHasta(e.target.value)} />
            <select style={{ fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" }} value={local} onChange={e => setLocal(e.target.value)}>
              <option value="Ambos">Ambos locales</option><option value="A. Thomas">A. Thomas</option><option value="French">French</option>
            </select>
          </div>

          <SinRecetaVinculos usuario={usuario} sinReceta={data.sin_receta} catalogoDisponible={data.catalogo_disponible} onCambio={cargar} mostrarMensaje={mostrarMensaje} />

          {/* Avisos */}
          {data.avisos.length > 0 && (
            <div style={{ background: "#fffbe6", border: "1px solid #ffe58f", borderRadius: 10, padding: "10px 16px", marginBottom: 16, fontSize: 12, color: "#8a6d3b" }}>
              {data.avisos.map((a, i) => <div key={i}>⚠️ {a.detalle}</div>)}
            </div>
          )}

          {/* Semi elaborados a preparar: recetas tipo semielaborado (no la categoría de insumos). Informativo, sin stock. */}
          {!loading && semis.length > 0 && (
            <div data-testid="semis-preparar" style={{ background: "#fff", border: "1px solid #f5e1a4", borderRadius: 10, overflow: "hidden", marginBottom: 16 }}>
              <div style={{ padding: "10px 16px", background: "#fef3c7", borderBottom: "1px solid #f5e1a4" }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: "#b45309" }}>🍳 Semi elaborados a preparar</div>
                <div style={{ fontSize: 11, color: "#8a6d3b", marginTop: 2 }}>Unidades a armar en el rango: las que van en cajas y productos más las de venta suelta. Sus insumos ya están contados en la tabla de abajo. Tocá una fila para ver de dónde salen.</div>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 8, padding: "8px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
                <div>Semi elaborado</div><div style={{ textAlign: "right" }}>Necesario</div>
              </div>
              {semis.map(x => (
                <div key={x.receta_id}>
                  <div data-testid="semi-fila" onClick={() => setSemiAbierto(semiAbierto === x.receta_id ? null : x.receta_id)} style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 8, padding: "8px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center", cursor: "pointer", background: semiAbierto === x.receta_id ? "#fffaf0" : "transparent" }}>
                    <div style={{ color: "#333" }}>{semiAbierto === x.receta_id ? "▾" : "▸"} {x.nombre}</div>
                    <div style={{ textAlign: "right", color: "#555", fontWeight: 600 }}>{fmtUnid(x.cantidad)} u.</div>
                  </div>
                  {semiAbierto === x.receta_id && (x.desglose || []).map(d => (
                    <div key={d.origen} data-testid="semi-desglose" style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 8, padding: "6px 16px 6px 36px", borderBottom: "1px solid #f8f8f8", fontSize: 12, color: d.suelta ? "#1d6fa5" : "#666", background: "#fffdf7" }}>
                      <div>{d.suelta ? "Venta suelta" : `En ${d.origen}`}</div>
                      <div style={{ textAlign: "right" }}>{fmtUnid(d.cantidad)} u.</div>
                    </div>
                  ))}
                </div>
              ))}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 8, padding: "8px 16px", fontSize: 13, alignItems: "center", background: "#f4f4ef", fontWeight: 700 }}>
                <div style={{ color: "#555" }}>Total semi elaborados</div>
                <div style={{ textAlign: "right", color: "#333" }}>{fmtUnid(totalSemis)} u.</div>
              </div>
            </div>
          )}

          {/* Tabla por categoría */}
          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            <div style={{ display: "grid", gridTemplateColumns: "1.8fr 140px 140px 140px", gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase" }}>
              <div>Insumo</div><div style={{ textAlign: "right" }}>Necesario</div><div style={{ textAlign: "right" }}>Stock</div><div style={{ textAlign: "right" }}>Faltante</div>
            </div>
            {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : data.items.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay necesidades para el rango elegido (¿pedidos por producir con receta?).</div>
              : categoriasOrd.map(cat => (
                <div key={cat}>
                  <div style={{ padding: "6px 16px", background: "#fcfcfb", fontSize: 11, fontWeight: 700, color: "#666", borderBottom: "1px solid #f0f0f0" }}>{cat}</div>
                  {porCategoria[cat].map(i => (
                    <div key={i.insumo_id} style={{ display: "grid", gridTemplateColumns: "1.8fr 140px 140px 140px", gap: 8, padding: "8px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center", background: i.faltante > 0 ? "#fef6f5" : "transparent" }}>
                      <div style={{ color: "#333" }}>{i.nombre}</div>
                      <div style={{ textAlign: "right", color: "#555" }}>{fmtStock(i.necesario, i.unidad)}</div>
                      <div style={{ textAlign: "right", color: "#888" }}>{fmtStock(i.stock, i.unidad)}</div>
                      <div style={{ textAlign: "right", fontWeight: 600, color: i.faltante > 0 ? "#c0392b" : "#1d8a4e" }}>{i.faltante > 0 ? fmtStock(i.faltante, i.unidad) : "—"}</div>
                    </div>
                  ))}
                  <div style={{ display: "grid", gridTemplateColumns: "1.8fr 140px 140px 140px", gap: 8, padding: "8px 16px", borderBottom: "2px solid #eee", fontSize: 13, alignItems: "center", background: "#f4f4ef", fontWeight: 700 }}>
                    <div style={{ color: "#555" }}>Total {cat}</div>
                    <div style={{ textAlign: "right", color: "#333" }}>{fmtMulti(sumaCat(porCategoria[cat], "necesario"))}</div>
                    <div style={{ textAlign: "right", color: "#333" }}>{fmtMulti(sumaCat(porCategoria[cat], "stock"))}</div>
                    <div style={{ textAlign: "right", color: "#c0392b" }}>{fmtMulti(sumaCat(porCategoria[cat], "faltante"))}</div>
                  </div>
                </div>
              ))}
          </div>

        </div>
      );
    }

    // ── Productos utilizados (RETROACTIVO: pedidos entregados × recetas → insumos; promedio diario vs stock) ──
    function VistaUtilizados({ usuario, onVolver }) {
      const [desde, setDesde] = useState(DESDE_7_DIAS);
      const [hasta, setHasta] = useState(HOY);
      const [local, setLocal] = useState("Ambos");
      const [proyectar, setProyectar] = useState("7");   // días a proyectar con el promedio diario
      const [data, setData] = useState({ dias: 0, pedidos: 0, productos: [], items: [], sin_receta: [], avisos: [] });
      const [loading, setLoading] = useState(true);
      const [mensaje, setMensaje] = useState(null);
      const [verProductos, setVerProductos] = useState(false);

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 4000); }
      async function cargar() {
        if (!desde || !hasta) return;
        setLoading(true);
        try {
          const params = { desde, hasta };
          if (local === "A. Thomas" || local === "French") params.local = local;
          const r = await axios.get(`${API}/api/insumos/utilizados`, { params });
          setData(r.data);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando productos utilizados", "error"); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, [desde, hasta, local]);

      const nDias = Math.max(0, Number(proyectar) || 0);
      const items = data.items.map(i => ({ ...i, proyeccion: i.promedio_diario * nDias }));
      const porCategoria = {};
      for (const i of items) (porCategoria[i.categoria || "(sin categoría)"] = porCategoria[i.categoria || "(sin categoría)"] || []).push(i);
      const categoriasOrd = Object.keys(porCategoria).sort();
      // Subtotales por categoría: sumar por unidad base (no mezclar kg con unidades), igual que Productos necesarios.
      const sumaCat = (lista, campo) => { const acc = {}; for (const i of lista) acc[i.unidad] = (acc[i.unidad] || 0) + Number(i[campo] || 0); return acc; };
      const fmtMulti = (acc) => { const partes = ["g", "unidad"].filter(u => Math.abs(acc[u] || 0) > 0.0001).map(u => fmtStock(acc[u], u)); return partes.length ? partes.join(" + ") : "—"; };
      const fmtDias = (d) => d === null || d === undefined ? "—" : d >= 999 ? "+999 días" : `${d.toLocaleString("es-AR", { maximumFractionDigits: 1 })} días`;
      const corto = (i) => i.alcanza_dias !== null && i.alcanza_dias < nDias;   // no alcanza para la proyección
      const unidadesVendidas = data.productos.reduce((a, p) => a + p.cantidad, 0);

      function exportar() {
        const insumos = [];
        for (const cat of categoriasOrd) {
          const lista = porCategoria[cat];
          for (const i of lista) insumos.push({ "Categoría": cat, "Insumo": i.nombre, "Utilizado": stockAMostrar(i.utilizado, i.unidad), "Promedio diario": stockAMostrar(i.promedio_diario, i.unidad), "Stock actual": stockAMostrar(i.stock, i.unidad), "Alcanza para (días)": i.alcanza_dias === null ? "" : Math.round(i.alcanza_dias * 10) / 10, [`Proyección ${nDias} días`]: stockAMostrar(i.proyeccion, i.unidad), "Unidad": stockUnidadLabel(i.unidad) });
          insumos.push({ "Categoría": cat, "Insumo": `TOTAL ${cat}`, "Utilizado": fmtMulti(sumaCat(lista, "utilizado")), "Promedio diario": fmtMulti(sumaCat(lista, "promedio_diario")), "Stock actual": fmtMulti(sumaCat(lista, "stock")), "Alcanza para (días)": "", [`Proyección ${nDias} días`]: fmtMulti(sumaCat(lista, "proyeccion")), "Unidad": "" });
        }
        const resumen = [{ "Desde": desde, "Hasta": hasta, "Días": data.dias, "Local": local, "Pedidos entregados": data.pedidos, "Unidades vendidas": unidadesVendidas }];
        const productos = data.productos.map(p => ({ "Producto": p.producto, "Unidades vendidas": p.cantidad }));
        const sinReceta = data.sin_receta.map(p => ({ "Producto sin receta": p.producto, "Tipo": data.catalogo_disponible === false ? "Sin clasificar" : p.origen === "variable" ? "Variable" : "Catálogo", "Unidades vendidas": p.cantidad }));
        exportarExcel(`productos_utilizados_${desde}_${hasta}.xlsx`, [
          { name: "Insumos", data: insumos }, { name: "Productos vendidos", data: productos }, { name: "Sin receta", data: sinReceta }, { name: "Resumen", data: resumen },
        ]);
      }

      const cols = "1.6fr 110px 110px 110px 110px 120px";
      const cab = { display: "grid", gridTemplateColumns: cols, gap: 8, padding: "10px 16px", background: "#fafaf8", borderBottom: "1px solid #eee", fontSize: 10, fontWeight: 700, color: "#888", textTransform: "uppercase" };
      const inp = { fontSize: 13, padding: "6px 8px", borderRadius: 8, border: "1px solid #ddd" };
      return (
        <div style={{ padding: 24, maxWidth: 1100, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📦 Productos utilizados</div>
            <div style={{ display: "flex", gap: 8 }}>
              {data.items.length > 0 && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={exportar}>📊 Excel</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver</button>
            </div>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: "10px 14px", marginBottom: 14, fontSize: 13 }}>{mensaje.texto}</div>}

          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
            <input type="date" style={inp} value={desde} onChange={e => setDesde(e.target.value)} />
            <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
            <input type="date" style={inp} value={hasta} onChange={e => setHasta(e.target.value)} />
            <AtajosFecha desde={desde} hasta={hasta} setDesde={setDesde} setHasta={setHasta} />
            <select style={inp} value={local} onChange={e => setLocal(e.target.value)}>
              <option value="Ambos">Ambos locales</option><option value="A. Thomas">A. Thomas</option><option value="French">French</option>
            </select>
            <span style={{ fontSize: 12, color: "#888", marginLeft: 8 }}>Proyectar</span>
            <input type="number" min="0" style={{ ...inp, width: 64 }} value={proyectar} onChange={e => setProyectar(e.target.value)} />
            <span style={{ fontSize: 12, color: "#888" }}>días</span>
          </div>

          {/* Resumen del período + productos vendidos */}
          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, marginBottom: 16, overflow: "hidden" }}>
            <div style={{ display: "flex", gap: 24, padding: "12px 16px", flexWrap: "wrap", alignItems: "center", fontSize: 13, color: "#555" }}>
              <span><b style={{ fontSize: 18, color: "#333" }}>{loading ? "…" : data.pedidos}</b> pedidos entregados</span>
              <span><b style={{ fontSize: 18, color: "#333" }}>{loading ? "…" : unidadesVendidas}</b> unidades vendidas</span>
              <span><b style={{ fontSize: 18, color: "#333" }}>{loading ? "…" : data.dias}</b> días</span>
              {data.productos.length > 0 && <button style={{ marginLeft: "auto", fontSize: 12, padding: "5px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} onClick={() => setVerProductos(x => !x)}>{verProductos ? "▾ Ocultar" : "▸ Ver"} productos vendidos ({data.productos.length})</button>}
            </div>
            {verProductos && data.productos.map((p, i) => (
              <div key={p.producto} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "6px 16px", borderTop: "1px solid #f5f5f5", fontSize: 13 }}>
                <span style={{ color: "#333" }}><span style={{ color: "#bbb", marginRight: 8 }}>{i + 1}</span>{p.producto}</span>
                <span style={{ color: "#555", fontWeight: 600 }}>{p.cantidad}</span>
              </div>
            ))}
          </div>

          <SinRecetaVinculos usuario={usuario} sinReceta={data.sin_receta} catalogoDisponible={data.catalogo_disponible} onCambio={cargar} mostrarMensaje={mostrarMensaje} />

          {data.avisos.length > 0 && (
            <div style={{ background: "#fffbe6", border: "1px solid #ffe58f", borderRadius: 10, padding: "10px 16px", marginBottom: 16, fontSize: 12, color: "#8a6d3b" }}>
              {data.avisos.map((a, i) => <div key={i}>⚠️ {a.detalle}</div>)}
            </div>
          )}

          {/* Tabla por categoría */}
          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflowX: "auto" }}>
            <div style={{ minWidth: 760 }}>
              <div style={cab}>
                <div>Insumo</div><div style={{ textAlign: "right" }}>Utilizado</div><div style={{ textAlign: "right" }}>Prom. diario</div><div style={{ textAlign: "right" }}>Stock actual</div><div style={{ textAlign: "right" }}>Alcanza para</div><div style={{ textAlign: "right" }}>Proyección {nDias} d</div>
              </div>
              {loading ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>Cargando…</div>
                : items.length === 0 ? <div style={{ padding: 20, color: "#aaa", fontSize: 13 }}>No hay insumos utilizados en el rango (¿pedidos entregados con receta?).</div>
                : categoriasOrd.map(cat => (
                  <div key={cat}>
                    <div style={{ padding: "6px 16px", background: "#fcfcfb", fontSize: 11, fontWeight: 700, color: "#666", borderBottom: "1px solid #f0f0f0" }}>{cat}</div>
                    {porCategoria[cat].map(i => (
                      <div key={i.insumo_id} style={{ display: "grid", gridTemplateColumns: cols, gap: 8, padding: "8px 16px", borderBottom: "1px solid #f5f5f5", fontSize: 13, alignItems: "center", background: corto(i) ? "#fef6f5" : "#fff" }}>
                        <div style={{ color: "#333" }}>{i.nombre}</div>
                        <div style={{ textAlign: "right", color: "#555" }}>{fmtStock(i.utilizado, i.unidad)}</div>
                        <div style={{ textAlign: "right", color: "#555" }}>{fmtStock(i.promedio_diario, i.unidad)}</div>
                        <div style={{ textAlign: "right", color: "#888" }}>{fmtStock(i.stock, i.unidad)}</div>
                        <div style={{ textAlign: "right", fontWeight: 600, color: corto(i) ? "#c0392b" : "#1d8a4e" }}>{fmtDias(i.alcanza_dias)}</div>
                        <div style={{ textAlign: "right", color: i.proyeccion > i.stock ? "#c0392b" : "#555" }}>{fmtStock(i.proyeccion, i.unidad)}</div>
                      </div>
                    ))}
                    <div style={{ display: "grid", gridTemplateColumns: cols, gap: 8, padding: "8px 16px", borderBottom: "2px solid #eee", fontSize: 13, alignItems: "center", background: "#f4f4ef", fontWeight: 700 }}>
                      <div style={{ color: "#555" }}>Total {cat}</div>
                      <div style={{ textAlign: "right", color: "#333" }}>{fmtMulti(sumaCat(porCategoria[cat], "utilizado"))}</div>
                      <div style={{ textAlign: "right", color: "#333" }}>{fmtMulti(sumaCat(porCategoria[cat], "promedio_diario"))}</div>
                      <div style={{ textAlign: "right", color: "#333" }}>{fmtMulti(sumaCat(porCategoria[cat], "stock"))}</div>
                      <div />
                      <div style={{ textAlign: "right", color: "#333" }}>{fmtMulti(sumaCat(porCategoria[cat], "proyeccion"))}</div>
                    </div>
                  </div>
                ))}
            </div>
          </div>
        </div>
      );
    }

    // ─── WHATSAPP — BANDEJA MULTIAGENTE (Fase 2) ─────────────────────────
    // Lista + chat. Polling cada 5 s. Una conversación 'agente' es de una sola persona: solo ella escribe.
    // Fuera de la ventana de 24 h no se puede escribir sin plantilla (Fase 3).
    const WA_ESTADO_INFO = {
      bot: { label: "Bot", bg: "#eef2ff", c: "#4338ca" },
      pendiente_agente: { label: "Pendiente", bg: "#fef3c7", c: "#b45309" },
      agente: { label: "Con agente", bg: "#eafaf1", c: "#1d8a4e" },
      cerrada: { label: "Cerrada", bg: "#f3f4f6", c: "#6b7280" },
    };
    const WA_TABS = [
      { k: "pendientes", label: "Pendientes", params: { estado: "pendiente_agente" }, cont: "pendientes" },
      { k: "mias", label: "Mías", params: { mias: "1" }, cont: "mias" },
      { k: "bot", label: "Bot", params: { estado: "bot" }, cont: "bot" },
      { k: "todas", label: "Todas", params: { abiertas: "1" }, cont: "todas" },
      { k: "cerradas", label: "Cerradas", params: { estado: "cerrada" }, cont: "cerradas" },
    ];
    const WA_TIPO_ICONO = { audio: "🎤 Audio", image: "📷 Imagen", video: "🎬 Video", document: "📄 Documento", sticker: "🙂 Sticker", location: "📍 Ubicación", contacts: "👤 Contacto", reaction: "Reacción" };
    const waNumero = (n) => { const d = String(n || ""); return d.startsWith("549") && d.length === 13 ? `+54 9 ${d.slice(3, 5)} ${d.slice(5, 9)}-${d.slice(9)}` : (d ? "+" + d : ""); };
    const waHora = (iso) => {
      if (!iso) return "";
      const f = new Date(iso), hoy = new Date();
      return f.toDateString() === hoy.toDateString()
        ? f.toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" })
        : f.toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit" });
    };
    const waTextoMensaje = (m) => m.texto || WA_TIPO_ICONO[m.tipo] || `[${m.tipo}]`;
    // Tick de estado de un saliente (estilo WhatsApp).
    const waTick = (m) => {
      if (m.estado === "failed") return { t: "⚠", c: "#c0392b", title: `No se pudo entregar${m.error ? ": " + m.error : ""}` };
      if (m.estado === "read") return { t: "✓✓", c: "#2563eb", title: "Leído" };
      if (m.estado === "delivered") return { t: "✓✓", c: "#999", title: "Entregado" };
      if (m.estado === "sent") return { t: "✓", c: "#999", title: "Enviado" };
      return { t: "🕓", c: "#bbb", title: "Enviando" };
    };
    // Aviso sonoro corto (Web Audio, sin archivo). Si el navegador lo bloquea, no pasa nada.
    function waBeep() {
      try {
        const C = window.AudioContext || window.webkitAudioContext; if (!C) return;
        const ctx = new C(), o = ctx.createOscillator(), g = ctx.createGain();
        o.connect(g); g.connect(ctx.destination); o.frequency.value = 880;
        g.gain.setValueAtTime(0.0001, ctx.currentTime);
        g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.4);
        o.start(); o.stop(ctx.currentTime + 0.45); setTimeout(() => ctx.close(), 800);
      } catch { /* sin audio */ }
    }

    // ─── WHATSAPP — FASE 3: PLANTILLAS Y ARCHIVOS ─────────────────────────
    // Plantillas: copia local de las de Meta (se refresca con "Sincronizar" y con el webhook de estado).
    // Archivos: se guardan en R2 (bucket privado); el chat pide una URL firmada corta por cada uno.
    const WA_ESTADO_PLANTILLA = {
      APPROVED: { label: "Aprobada", bg: "#eafaf1", c: "#1d8a4e" },
      PENDING: { label: "Pendiente", bg: "#fef3c7", c: "#b45309" },
      IN_APPEAL: { label: "En apelación", bg: "#fef3c7", c: "#b45309" },
      REJECTED: { label: "Rechazada", bg: "#fdecea", c: "#c0392b" },
      PAUSED: { label: "Pausada", bg: "#f3f4f6", c: "#6b7280" },
      DISABLED: { label: "Deshabilitada", bg: "#f3f4f6", c: "#6b7280" },
    };
    const WA_CATEGORIA = { UTILITY: "Utility", MARKETING: "Marketing", AUTHENTICATION: "Autenticación" };
    const WA_MEDIA = ["image", "audio", "video", "document", "sticker"];
    const WA_MAX_ARCHIVO = 10 * 1024 * 1024;
    const WA_MIMES_SALIENTES = ["image/jpeg", "image/png", "application/pdf"];
    const waVars = (t) => [...new Set([...String(t || "").matchAll(/{{([0-9]+)}}/g)].map(m => Number(m[1])))].sort((a, b) => a - b);
    const waReemplazar = (t, vals) => String(t || "").replace(/{{([0-9]+)}}/g, (x, n) => (String(vals?.[Number(n) - 1] ?? "").trim() ? vals[Number(n) - 1] : x));
    function waPartes(comps) {
      const c = Array.isArray(comps) ? comps : [];
      const tipo = (t) => c.find(x => String(x.type).toUpperCase() === t);
      return { header: tipo("HEADER"), body: tipo("BODY"), footer: tipo("FOOTER"), botones: tipo("BUTTONS")?.buttons || [] };
    }
    const waBytes = (n) => !n ? "" : n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
    const waInput = { width: "100%", boxSizing: "border-box", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", fontFamily: "inherit" };
    const waLabel = { fontSize: 12, color: "#777", display: "block", margin: "10px 0 4px" };
    const waBtn = (bg, c, b) => ({ fontSize: 12, fontWeight: 600, padding: "7px 12px", borderRadius: 8, border: `1px solid ${b || bg}`, background: bg, color: c, cursor: "pointer", whiteSpace: "nowrap" });

    // Vista previa con forma de burbuja de WhatsApp (las variables sin completar se ven como {{n}}).
    function WaPreviewPlantilla({ comps, vars = [], varsHeader = [] }) {
      const { header, body, footer, botones } = waPartes(comps);
      return (
        <div style={{ background: "#efeae2", borderRadius: 10, padding: 12 }}>
          <div style={{ background: "#fff", borderRadius: 10, padding: "8px 10px", maxWidth: 320, boxShadow: "0 1px 1px rgba(0,0,0,0.08)" }}>
            {header?.text && <div style={{ fontWeight: 700, fontSize: 14, color: "#222", marginBottom: 4, wordBreak: "break-word" }}>{waReemplazar(header.text, varsHeader)}</div>}
            {header && !header.text && <div style={{ fontSize: 12, color: "#888", fontStyle: "italic", marginBottom: 4 }}>[Encabezado {String(header.format || "").toLowerCase()}]</div>}
            <div style={{ fontSize: 14, color: "#222", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{body?.text ? waReemplazar(body.text, vars) : <span style={{ color: "#aaa" }}>(sin cuerpo)</span>}</div>
            {footer?.text && <div style={{ fontSize: 11, color: "#888", marginTop: 4 }}>{footer.text}</div>}
          </div>
          {botones.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 320, marginTop: 4 }}>
              {botones.map((b, i) => (
                <div key={i} style={{ background: "#fff", borderRadius: 8, textAlign: "center", padding: 6, fontSize: 13, color: "#0b7bd8" }}>
                  {b.type === "URL" ? "🔗 " : b.type === "PHONE_NUMBER" ? "📞 " : "↩ "}{b.text}
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }

    // Modal "Enviar plantilla": con conversacion = a esa conversación (fuera de las 24 h);
    // sin conversacion = "Nueva conversación" (pide el número; queda tomada por quien la inicia).
    // onListo(data, error): se llama al enviar, o si falló pero el mensaje quedó guardado como fallido.
    function ModalPlantillaWA({ conversacion, onCerrar, onListo }) {
      const nueva = !conversacion;
      const [plantillas, setPlantillas] = useState(null);
      const [sel, setSel] = useState("");
      const [vars, setVars] = useState([]);
      const [varsH, setVarsH] = useState([]);
      const [numero, setNumero] = useState("");
      const [enviando, setEnviando] = useState(false);
      const [error, setError] = useState(null);
      useEffect(() => {
        axios.get(`${API}/api/whatsapp/plantillas`, { params: { estado: "APPROVED" } })
          .then(r => setPlantillas((r.data.plantillas || []).filter(p => p.soportada)))
          .catch(err => { setPlantillas([]); setError(err.response?.data?.error || "No se pudieron cargar las plantillas."); });
      }, []);
      const p = (plantillas || []).find(x => String(x.id) === String(sel));
      function elegir(id) {
        const pl = (plantillas || []).find(x => String(x.id) === String(id));
        setSel(id); setError(null);
        setVars(Array(pl?.variables_cuerpo || 0).fill(""));
        setVarsH(Array(pl?.variables_header || 0).fill(""));
      }
      const numeroOk = !nueva || numero.replace(/[^0-9]/g, "").length >= 10;
      const completo = !!p && vars.every(v => v.trim()) && varsH.every(v => v.trim()) && numeroOk;
      async function enviar() {
        if (!completo || enviando) return;
        setEnviando(true); setError(null);
        const body = { plantilla_id: p.id, variables: vars, variables_header: varsH };
        try {
          const r = nueva
            ? await axios.post(`${API}/api/whatsapp/conversaciones/nueva`, { ...body, numero })
            : await axios.post(`${API}/api/whatsapp/conversaciones/${conversacion.id}/plantilla`, body);
          onListo(r.data, null);
        } catch (err) {
          const d = err.response?.data || {};
          if (d.mensaje) onListo(d, d.error || "WhatsApp no aceptó la plantilla.");   // quedó guardada como fallida
          else setError(d.error || "No se pudo enviar la plantilla.");
        }
        setEnviando(false);
      }
      const campoVar = (lista, setLista, i, etiqueta) => (
        <div key={etiqueta}>
          <label style={waLabel}>{etiqueta}</label>
          <input style={waInput} value={lista[i]} maxLength={500}
            onChange={e => { const v = e.target.value; setLista(ls => ls.map((x, j) => j === i ? v : x)); }} />
        </div>
      );
      return (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 3000, padding: 16 }} onClick={onCerrar}>
          <div style={{ background: "#fff", borderRadius: 12, padding: 20, width: "100%", maxWidth: 520, maxHeight: "92dvh", overflowY: "auto", boxSizing: "border-box" }} onClick={e => e.stopPropagation()}>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#333" }}>{nueva ? "Nueva conversación" : "Enviar plantilla"}</div>
            <div style={{ fontSize: 12, color: "#888", marginTop: 4 }}>
              {nueva ? "Para iniciar una conversación, WhatsApp exige una plantilla aprobada. La conversación queda tomada por vos."
                : `A ${conversacion.nombre || waNumero(conversacion.wa_id)}. Pasaron más de 24 h desde su último mensaje: solo se le puede escribir con una plantilla aprobada.`}
            </div>
            {nueva && (
              <>
                <label style={waLabel}>Número</label>
                <input style={waInput} value={numero} placeholder="Ej. 11 6239 3600 (con código de área, sin 0 ni 15)" onChange={e => setNumero(e.target.value)} />
              </>
            )}
            <label style={waLabel}>Plantilla</label>
            {plantillas === null ? <div style={{ fontSize: 13, color: "#aaa" }}>Cargando…</div>
              : plantillas.length === 0 ? <div style={{ fontSize: 13, color: "#8a6d3b", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 8, padding: "8px 10px" }}>No hay plantillas aprobadas que se puedan enviar desde el panel. Revisá la sección Plantillas (y tocá "Sincronizar").</div>
              : (
                <select style={waInput} value={sel} onChange={e => elegir(e.target.value)}>
                  <option value="">Elegí una plantilla…</option>
                  {plantillas.map(x => <option key={x.id} value={x.id}>{x.nombre} · {WA_CATEGORIA[x.categoria] || x.categoria} · {x.idioma}</option>)}
                </select>
              )}
            {p && (
              <>
                {varsH.map((_, i) => campoVar(varsH, setVarsH, i, "Variable del encabezado {{1}}"))}
                {vars.map((_, i) => campoVar(vars, setVars, i, `Variable {{${i + 1}}}`))}
                <label style={waLabel}>Vista previa</label>
                <WaPreviewPlantilla comps={p.componentes} vars={vars} varsHeader={varsH} />
              </>
            )}
            {error && <div style={{ marginTop: 10, fontSize: 13, color: "#c0392b", background: "#fdecea", border: "1px solid #f5c6cb", borderRadius: 8, padding: "8px 10px" }}>{error}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
              <button style={waBtn("#fff", "#333", "#ddd")} onClick={onCerrar}>Cancelar</button>
              <button style={waBtn(completo && !enviando ? "#1d8a4e" : "#ccc", "#fff")} disabled={!completo || enviando} onClick={enviar}>{enviando ? "Enviando…" : "Enviar plantilla"}</button>
            </div>
          </div>
        </div>
      );
    }

    // URLs firmadas (10 min) cacheadas por mensaje, con margen de 1 min.
    const waUrlCache = new Map();
    async function waUrlArchivo(id, forzar = false) {
      const c = waUrlCache.get(id);
      if (!forzar && c && c.vence > Date.now()) return c;
      const r = await axios.get(`${API}/api/whatsapp/mensajes/${id}/archivo`);
      const v = { ...r.data, vence: Date.now() + Math.max(30, (r.data.expira_en || 600) - 60) * 1000 };
      waUrlCache.set(id, v);
      return v;
    }

    // Archivo dentro de una burbuja: imagen/sticker (miniatura, click amplía), audio, video o documento (descarga).
    function WaMedia({ m, onAmpliar }) {
      const [info, setInfo] = useState(null);
      const [err, setErr] = useState(null);
      const reintentos = useRef(0);
      const enLinea = ["image", "sticker", "audio", "video"].includes(m.tipo);
      function cargar(forzar) {
        return waUrlArchivo(m.id, forzar).then(v => { setInfo(v); setErr(null); }).catch(e => setErr(e.response?.data?.error || "No se pudo cargar el archivo."));
      }
      useEffect(() => { if (enLinea && m.tiene_archivo) cargar(false); }, [m.id, m.tiene_archivo]);   // eslint-disable-line
      // Si la URL venció (chat abierto mucho tiempo), se pide una nueva una sola vez.
      const alFallar = () => { if (reintentos.current < 1) { reintentos.current++; cargar(true); } else setErr("No se pudo cargar el archivo."); };
      async function descargar() {
        try { const v = await waUrlArchivo(m.id, true); window.location.href = v.url; }   // la URL fuerza descarga: no se sale del panel
        catch (e) { setErr(e.response?.data?.error || "No se pudo descargar el archivo."); }
      }
      const chip = (t, c = "#666") => <div style={{ fontSize: 12, color: c, background: "rgba(0,0,0,0.04)", borderRadius: 8, padding: "6px 9px", marginBottom: 3 }}>{t}</div>;
      const etiqueta = WA_TIPO_ICONO[m.tipo] || m.tipo;
      if (m.media_estado === "vencido") return chip(`🗑️ ${etiqueta} · archivo vencido (se borró por la política de retención)`, "#888");
      if (!m.tiene_archivo) {
        const txt = m.media_estado === "pendiente" ? "⏳ guardando archivo…"
          : m.media_estado === "deshabilitado" ? "no se guardó (archivos deshabilitados)"
          : m.media_estado === "error" ? "⚠ no se pudo guardar el archivo" : "";
        return chip(`${etiqueta}${txt ? " · " + txt : ""}`, m.media_estado === "error" ? "#c0392b" : "#666");
      }
      if (err) return chip(`⚠ ${etiqueta} · ${err}`, "#c0392b");
      if (m.tipo === "document") {
        return (
          <button onClick={descargar} title="Descargar" style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left", background: "rgba(0,0,0,0.04)", border: "1px solid rgba(0,0,0,0.06)", borderRadius: 8, padding: "8px 10px", cursor: "pointer", marginBottom: 3, fontFamily: "inherit" }}>
            <span style={{ fontSize: 22 }}>📄</span>
            <span style={{ minWidth: 0, flex: 1 }}>
              <span style={{ display: "block", fontSize: 13, color: "#222", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.media_nombre || "Documento"}</span>
              <span style={{ display: "block", fontSize: 11, color: "#888" }}>{waBytes(m.media_bytes)}{m.media_bytes ? " · " : ""}Descargar ⬇</span>
            </span>
          </button>
        );
      }
      if (!info) return <div style={{ width: m.tipo === "audio" ? 240 : 200, maxWidth: "100%", height: m.tipo === "audio" ? 40 : 140, background: "rgba(0,0,0,0.06)", borderRadius: 8, marginBottom: 3 }} />;
      if (m.tipo === "image" || m.tipo === "sticker") {
        return <img src={info.url} alt={etiqueta} onClick={() => onAmpliar && onAmpliar(info.url)} onError={alFallar}
          style={{ display: "block", maxWidth: m.tipo === "sticker" ? 140 : "min(260px, 100%)", maxHeight: 260, borderRadius: 8, cursor: "zoom-in", marginBottom: 3, background: m.tipo === "sticker" ? "transparent" : "#eee" }} />;
      }
      if (m.tipo === "audio") return <audio controls preload="none" src={info.url} onError={alFallar} style={{ display: "block", width: 260, maxWidth: "100%", marginBottom: 3 }} />;
      return <video controls preload="metadata" src={info.url} onError={alFallar} style={{ display: "block", maxWidth: "min(280px, 100%)", maxHeight: 280, borderRadius: 8, marginBottom: 3 }} />;
    }

    // ─── Sección Plantillas: listado + sincronizar + alta (solo admin/superadmin) ───
    const WA_PLANTILLA_VACIA = { nombre: "", categoria: "UTILITY", idioma: "es_AR", header_texto: "", ejemplo_header: "", cuerpo: "", ejemplos_cuerpo: [], botones: [] };
    function VistaPlantillasWA({ onVolver, angosto = false }) {
      const [lista, setLista] = useState([]);
      const [cargando, setCargando] = useState(true);
      const [puedeCrear, setPuedeCrear] = useState(false);
      const [wabaOk, setWabaOk] = useState(true);
      const [sincronizando, setSincronizando] = useState(false);
      const [filtro, setFiltro] = useState("");
      const [abierta, setAbierta] = useState(null);
      const [form, setForm] = useState(null);
      const [guardando, setGuardando] = useState(false);
      const [errorForm, setErrorForm] = useState(null);
      const [aviso, setAviso] = useState(null);
      const cuerpoRef = useRef(null);
      function mostrarAviso(t, tipo = "ok") { setAviso({ texto: t, tipo }); setTimeout(() => setAviso(null), 6000); }

      async function cargar() {
        try {
          const r = await axios.get(`${API}/api/whatsapp/plantillas`);
          setLista(r.data.plantillas || []); setPuedeCrear(!!r.data.puede_crear); setWabaOk(!!r.data.waba_configurado);
        } catch (err) { mostrarAviso(err.response?.data?.error || "Error cargando plantillas", "error"); }
        setCargando(false);
      }
      useEffect(() => { cargar(); }, []);

      async function sincronizar() {
        if (sincronizando) return;
        setSincronizando(true);
        try {
          const r = await axios.post(`${API}/api/whatsapp/plantillas/sincronizar`);
          mostrarAviso(`Sincronizado con Meta: ${r.data.total} plantilla(s)${r.data.borradas ? `, ${r.data.borradas} ya no existían y se quitaron` : ""}.`);
          await cargar();
        } catch (err) { mostrarAviso(err.response?.data?.error || "No se pudo sincronizar", "error"); }
        setSincronizando(false);
      }

      // Formulario de alta
      const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
      const varsCuerpo = form ? waVars(form.cuerpo) : [];
      const headerConVar = form ? waVars(form.header_texto).length > 0 : false;
      useEffect(() => {   // un ejemplo por variable del cuerpo
        if (!form) return;
        const n = varsCuerpo.length ? Math.max(...varsCuerpo) : 0;
        if (form.ejemplos_cuerpo.length !== n) set("ejemplos_cuerpo", Array.from({ length: n }, (_, i) => form.ejemplos_cuerpo[i] || ""));
      }, [form?.cuerpo]);   // eslint-disable-line
      function insertarVariable() {
        const n = (varsCuerpo.length ? Math.max(...varsCuerpo) : 0) + 1;
        const el = cuerpoRef.current, t = form.cuerpo, marca = `{{${n}}}`;
        const ini = el ? el.selectionStart : t.length, fin = el ? el.selectionEnd : t.length;
        set("cuerpo", t.slice(0, ini) + marca + t.slice(fin));
        setTimeout(() => { if (el) { el.focus(); el.selectionStart = el.selectionEnd = ini + marca.length; } }, 0);
      }
      const setBoton = (i, k, v) => setForm(f => ({ ...f, botones: f.botones.map((b, j) => j === i ? { ...b, [k]: v } : b) }));
      const compsForm = form ? [
        ...(form.header_texto.trim() ? [{ type: "HEADER", format: "TEXT", text: form.header_texto }] : []),
        { type: "BODY", text: form.cuerpo },
        ...(form.botones.some(b => b.texto.trim()) ? [{ type: "BUTTONS", buttons: form.botones.filter(b => b.texto.trim()).map(b => ({ type: b.tipo, text: b.texto })) }] : []),
      ] : [];
      async function crear() {
        if (guardando) return;
        setGuardando(true); setErrorForm(null);
        try {
          const body = { ...form, nombre: form.nombre.trim(), ejemplo_header: headerConVar ? form.ejemplo_header : "" };
          await axios.post(`${API}/api/whatsapp/plantillas`, body);
          setForm(null);
          mostrarAviso(`Plantilla "${body.nombre}" enviada a Meta. Queda Pendiente hasta que la revisen (suele tardar minutos; el estado se actualiza solo).`);
          await cargar();
        } catch (err) { setErrorForm(err.response?.data?.error || "No se pudo crear la plantilla."); }
        setGuardando(false);
      }

      const visibles = lista.filter(p => !filtro || p.estado === filtro);
      const estadoChip = (e) => { const i = WA_ESTADO_PLANTILLA[e] || { label: e || "—", bg: "#f3f4f6", c: "#6b7280" }; return <span style={{ fontSize: 10, fontWeight: 700, color: i.c, background: i.bg, borderRadius: 4, padding: "2px 7px", textTransform: "uppercase", whiteSpace: "nowrap" }}>{i.label}</span>; };

      return (
        <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: angosto ? 12 : 16, boxSizing: "border-box" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📋 Plantillas de WhatsApp</div>
            <div style={{ marginLeft: "auto", display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button style={waBtn("#fff", "#333", "#ddd")} disabled={sincronizando || !wabaOk} onClick={sincronizar} title="Trae de Meta las plantillas y sus estados">{sincronizando ? "Sincronizando…" : "🔄 Sincronizar"}</button>
              {puedeCrear && <button style={waBtn(wabaOk ? "#F68B32" : "#ccc", "#fff")} disabled={!wabaOk} onClick={() => { setForm({ ...WA_PLANTILLA_VACIA }); setErrorForm(null); }}>+ Nueva plantilla</button>}
              <button style={waBtn("#fff", "#333", "#ddd")} onClick={onVolver}>← Volver</button>
            </div>
          </div>
          {!wabaOk && <div style={{ fontSize: 13, color: "#8a6d3b", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 8, padding: "8px 12px", marginBottom: 12 }}>Falta configurar WA_WABA_ID en el servidor: no se pueden sincronizar ni crear plantillas.</div>}
          {aviso && <div style={{ background: aviso.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${aviso.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: aviso.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: "8px 12px", fontSize: 13, marginBottom: 12 }}>{aviso.texto}</div>}

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
            {[["", "Todas"], ["APPROVED", "Aprobadas"], ["PENDING", "Pendientes"], ["REJECTED", "Rechazadas"]].map(([k, l]) => (
              <button key={k || "todas"} style={waBtn(filtro === k ? "#fff7ed" : "#fff", filtro === k ? "#F68B32" : "#555", filtro === k ? "#F68B32" : "#ddd")} onClick={() => setFiltro(k)}>
                {l} ({k ? lista.filter(p => p.estado === k).length : lista.length})
              </button>
            ))}
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflow: "hidden" }}>
            {cargando ? <div style={{ padding: 16, color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : visibles.length === 0 ? <div style={{ padding: 16, color: "#aaa", fontSize: 13 }}>{lista.length ? "No hay plantillas con este estado." : "Todavía no hay plantillas. Tocá «Sincronizar» para traer las de Meta."}</div>
              : visibles.map(p => (
                <div key={p.id} style={{ borderBottom: "1px solid #f3f3f3" }}>
                  <div onClick={() => setAbierta(a => a === p.id ? null : p.id)} style={{ padding: "10px 12px", cursor: "pointer", display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: "#333", wordBreak: "break-all" }}>{p.nombre}</div>
                      <div style={{ fontSize: 11, color: "#888" }}>{WA_CATEGORIA[p.categoria] || p.categoria || "—"} · {p.idioma}{!p.soportada ? " · no se puede enviar desde el panel (encabezado multimedia o botones con variables)" : ""}</div>
                    </div>
                    {estadoChip(p.estado)}
                    <span style={{ fontSize: 12, color: "#aaa" }}>{abierta === p.id ? "▲" : "▼"}</span>
                  </div>
                  {p.estado === "REJECTED" && p.motivo && <div style={{ margin: "0 12px 10px", fontSize: 12, color: "#c0392b" }}>Motivo del rechazo: {p.motivo}</div>}
                  {abierta === p.id && <div style={{ padding: "0 12px 12px" }}><WaPreviewPlantilla comps={p.componentes} /></div>}
                </div>
              ))}
          </div>

          {form && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 3000, padding: 16 }} onClick={() => !guardando && setForm(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 20, width: "100%", maxWidth: 860, maxHeight: "92dvh", overflowY: "auto", boxSizing: "border-box" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333" }}>Nueva plantilla</div>
                <div style={{ fontSize: 12, color: "#888", marginTop: 4 }}>Se manda a Meta para aprobación. Hasta que la aprueben queda Pendiente y no se puede usar.</div>
                <div style={{ display: "grid", gridTemplateColumns: angosto ? "1fr" : "minmax(0, 1fr) 320px", gap: 20, marginTop: 6 }}>
                  <div>
                    <label style={waLabel}>Nombre (minúsculas, números y guion bajo)</label>
                    <input style={waInput} value={form.nombre} placeholder="ej. confirmacion_pedido" maxLength={512}
                      onChange={e => set("nombre", e.target.value.toLowerCase().replace(/ /g, "_").replace(/[^a-z0-9_]/g, ""))} />
                    <div style={{ display: "flex", gap: 10 }}>
                      <div style={{ flex: 1 }}>
                        <label style={waLabel}>Categoría</label>
                        <select style={waInput} value={form.categoria} onChange={e => set("categoria", e.target.value)}>
                          <option value="UTILITY">Utility (avisos de pedidos, turnos)</option>
                          <option value="MARKETING">Marketing (promociones)</option>
                        </select>
                      </div>
                      <div style={{ width: 130 }}>
                        <label style={waLabel}>Idioma</label>
                        <select style={waInput} value={form.idioma} onChange={e => set("idioma", e.target.value)}>
                          <option value="es_AR">es_AR</option>
                          <option value="es">es</option>
                          <option value="en_US">en_US</option>
                        </select>
                      </div>
                    </div>
                    <label style={waLabel}>Encabezado (opcional, texto, máx. 60; admite {"{{1}}"})</label>
                    <input style={waInput} value={form.header_texto} maxLength={60} onChange={e => set("header_texto", e.target.value)} />
                    {headerConVar && (
                      <>
                        <label style={waLabel}>Ejemplo para {"{{1}}"} del encabezado</label>
                        <input style={waInput} value={form.ejemplo_header} onChange={e => set("ejemplo_header", e.target.value)} />
                      </>
                    )}
                    <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between" }}>
                      <label style={waLabel}>Cuerpo ({form.cuerpo.length}/1024)</label>
                      <button type="button" style={{ ...waBtn("#fff", "#F68B32", "#F68B32"), padding: "3px 8px", marginBottom: 4 }} onClick={insertarVariable}>+ Variable</button>
                    </div>
                    <textarea ref={cuerpoRef} style={{ ...waInput, minHeight: 110, resize: "vertical" }} value={form.cuerpo} maxLength={1024}
                      placeholder={"Hola {{1}}, tu pedido {{2}} ya está listo."} onChange={e => set("cuerpo", e.target.value)} />
                    {form.ejemplos_cuerpo.map((ej, i) => (
                      <div key={i}>
                        <label style={waLabel}>Ejemplo para {`{{${i + 1}}}`}</label>
                        <input style={waInput} value={ej} onChange={e => { const v = e.target.value; setForm(f => ({ ...f, ejemplos_cuerpo: f.ejemplos_cuerpo.map((x, j) => j === i ? v : x) })); }} />
                      </div>
                    ))}
                    <label style={waLabel}>Botones (opcional)</label>
                    {form.botones.map((b, i) => (
                      <div key={i} style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
                        <select style={{ ...waInput, width: 150 }} value={b.tipo} onChange={e => setBoton(i, "tipo", e.target.value)}>
                          <option value="QUICK_REPLY">Respuesta rápida</option>
                          <option value="URL">Link (https)</option>
                          <option value="PHONE_NUMBER">Llamar</option>
                        </select>
                        <input style={{ ...waInput, flex: 1, minWidth: 120 }} value={b.texto} maxLength={25} placeholder="Texto (máx. 25)" onChange={e => setBoton(i, "texto", e.target.value)} />
                        {b.tipo === "URL" && <input style={{ ...waInput, flex: "1 1 100%" }} value={b.url} placeholder="https://…" onChange={e => setBoton(i, "url", e.target.value)} />}
                        {b.tipo === "PHONE_NUMBER" && <input style={{ ...waInput, flex: "1 1 100%" }} value={b.telefono} placeholder="+5491162393600" onChange={e => setBoton(i, "telefono", e.target.value)} />}
                        <button type="button" style={waBtn("#fff", "#c0392b", "#f5c6cb")} onClick={() => setForm(f => ({ ...f, botones: f.botones.filter((_, j) => j !== i) }))}>✕</button>
                      </div>
                    ))}
                    {form.botones.length < 10 && <button type="button" style={waBtn("#fff", "#555", "#ddd")} onClick={() => setForm(f => ({ ...f, botones: [...f.botones, { tipo: "QUICK_REPLY", texto: "", url: "", telefono: "" }] }))}>+ Agregar botón</button>}
                  </div>
                  <div>
                    <label style={waLabel}>Vista previa (con los ejemplos)</label>
                    <WaPreviewPlantilla comps={compsForm} vars={form.ejemplos_cuerpo} varsHeader={[form.ejemplo_header]} />
                  </div>
                </div>
                {errorForm && <div style={{ marginTop: 12, fontSize: 13, color: "#c0392b", background: "#fdecea", border: "1px solid #f5c6cb", borderRadius: 8, padding: "8px 10px" }}>{errorForm}</div>}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
                  <button style={waBtn("#fff", "#333", "#ddd")} disabled={guardando} onClick={() => setForm(null)}>Cancelar</button>
                  <button style={waBtn(guardando || !form.nombre || !form.cuerpo.trim() ? "#ccc" : "#F68B32", "#fff")} disabled={guardando || !form.nombre || !form.cuerpo.trim()} onClick={crear}>{guardando ? "Enviando a Meta…" : "Crear y mandar a aprobación"}</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ─── WHATSAPP — FASE 4: CONFIGURACIÓN (interruptores + corte de número). Solo admin / superadmin ───
    const WA_CALIDAD = { GREEN: { t: "Alta", c: "#1d8a4e" }, YELLOW: { t: "Media", c: "#b45309" }, RED: { t: "Baja", c: "#c0392b" } };
    function VistaConfigWA({ onVolver, angosto = false }) {
      const [est, setEst] = useState(null);
      const [cargando, setCargando] = useState(true);
      const [ocupado, setOcupado] = useState(null);   // qué acción está en curso
      const [aviso, setAviso] = useState(null);
      function mostrarAviso(t, tipo = "ok") { setAviso({ texto: t, tipo }); setTimeout(() => setAviso(null), 8000); }
      async function cargar() {
        setCargando(true);
        try { setEst((await axios.get(`${API}/api/whatsapp/admin/estado`)).data); }
        catch (err) { mostrarAviso(err.response?.data?.error || "No se pudo leer el estado", "error"); }
        setCargando(false);
      }
      useEffect(() => { cargar(); }, []);

      async function cambiar(clave, valor) {
        const nombre = est?.etiquetas?.[clave] || clave;
        const txt = clave === "wa_activo"
          ? (valor ? "¿ENCENDER WhatsApp en este ambiente? El bot (si está activo) y la bandeja van a responder y enviar mensajes reales." : "¿APAGAR WhatsApp en este ambiente? Se siguen guardando los mensajes que entran, pero nadie responde ni se envía nada.")
          : (valor ? "¿ENCENDER el bot? Va a responder solo las conversaciones que estén en modo bot." : "¿APAGAR el bot? Todo lo que entre va directo a Pendientes para un agente.");
        if (!window.confirm(txt)) return;
        setOcupado(clave);
        try {
          const r = await axios.post(`${API}/api/whatsapp/admin/ajustes`, { clave, valor });
          setEst(e => ({ ...e, ajustes: r.data.ajustes, historial: r.data.historial }));
          mostrarAviso(`${nombre}: ${valor ? "ENCENDIDO" : "APAGADO"}.`);
        } catch (err) { mostrarAviso(err.response?.data?.error || "No se pudo guardar", "error"); }
        setOcupado(null);
      }
      async function suscripcion(accion) {
        const url = est?.ambiente?.webhook_url;
        const txt = accion === "suscribir"
          ? `¿Suscribir nuestra app a la WABA ${est?.ambiente?.waba_id} con el webhook de ESTE ambiente?\n\n${url}\n\nDesde ese momento los eventos de los números de esa WABA llegan acá.`
          : `¿DESUSCRIBIR nuestra app de la WABA ${est?.ambiente?.waba_id}?\n\nDejan de llegar los eventos de esa WABA a nuestra app (rollback).`;
        if (!window.confirm(txt)) return;
        setOcupado(accion);
        try {
          await axios.post(`${API}/api/whatsapp/admin/${accion}`);
          mostrarAviso(accion === "suscribir" ? "Suscripción hecha: Meta verificó el webhook de este ambiente." : "Desuscripción hecha.");
          await cargar();
        } catch (err) { mostrarAviso(err.response?.data?.error || "Meta no aceptó el pedido", "error"); }
        setOcupado(null);
      }

      const caja = { background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 14, marginBottom: 12 };
      const titulo = { fontSize: 14, fontWeight: 700, color: "#333", marginBottom: 10 };
      const fila = (k, v, c) => (
        <div key={k} style={{ display: "flex", gap: 10, fontSize: 13, padding: "4px 0", borderBottom: "1px solid #f6f6f6" }}>
          <span style={{ width: angosto ? 130 : 210, flexShrink: 0, color: "#888" }}>{k}</span>
          <span style={{ color: c || "#222", wordBreak: "break-all" }}>{v ?? "—"}</span>
        </div>
      );
      const fecha = (iso) => iso ? new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
      const Interruptor = ({ clave }) => {
        const on = !!est?.ajustes?.[clave];
        return (
          <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 0", borderBottom: "1px solid #f3f3f3" }}>
            <button role="switch" aria-checked={on} aria-label={est?.etiquetas?.[clave] || clave} disabled={!!ocupado} onClick={() => cambiar(clave, !on)}
              style={{ width: 52, height: 28, borderRadius: 14, border: "none", background: on ? "#1d8a4e" : "#cbd5e1", position: "relative", cursor: "pointer", flexShrink: 0 }}>
              <span style={{ position: "absolute", top: 3, left: on ? 27 : 3, width: 22, height: 22, borderRadius: "50%", background: "#fff", transition: "left .15s" }} />
            </button>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>{est?.etiquetas?.[clave] || clave}: <span style={{ color: on ? "#1d8a4e" : "#c0392b" }}>{on ? "ENCENDIDO" : "APAGADO"}</span></div>
              <div style={{ fontSize: 12, color: "#888" }}>
                {clave === "wa_activo" ? "Apagado: se guardan los mensajes que entran, pero no se responde, no corre el bot y la bandeja no envía." : "Apagado: todo lo que entra va directo a Pendientes, sin respuesta del bot."}
              </div>
            </div>
          </div>
        );
      };

      const amb = est?.ambiente, num = est?.numero, cal = WA_CALIDAD[num?.quality_rating];
      return (
        <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: angosto ? 12 : 16, boxSizing: "border-box" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>⚙️ Configuración WhatsApp</div>
            <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
              <button style={waBtn("#fff", "#333", "#ddd")} disabled={cargando} onClick={cargar}>{cargando ? "Cargando…" : "🔄 Actualizar"}</button>
              <button style={waBtn("#fff", "#333", "#ddd")} onClick={onVolver}>← Volver</button>
            </div>
          </div>
          {aviso && <div style={{ background: aviso.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${aviso.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: aviso.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: "8px 12px", fontSize: 13, marginBottom: 12, whiteSpace: "pre-wrap" }}>{aviso.texto}</div>}
          {!est ? <div style={{ color: "#aaa", fontSize: 13 }}>{cargando ? "Cargando…" : "Sin datos."}</div> : (
            <>
              <div style={caja}>
                <div style={titulo}>Interruptores (se aplican al instante, sin redeploy)</div>
                <Interruptor clave="wa_activo" />
                <Interruptor clave="bot_activo" />
                {est.historial?.length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <div style={{ fontSize: 12, color: "#888", marginBottom: 4 }}>Últimos cambios</div>
                    {est.historial.map((h, i) => (
                      <div key={i} style={{ fontSize: 12, color: "#555", padding: "2px 0" }}>
                        {fecha(h.created_at)} · <b>{h.clave}</b> {h.valor_anterior ? "ON" : "OFF"} → {h.valor ? "ON" : "OFF"} · {h.usuario}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div style={caja}>
                <div style={titulo}>Número</div>
                {est.numero_error ? <div style={{ fontSize: 13, color: "#c0392b" }}>{est.numero_error}</div> : num && (
                  <>
                    {fila("Número", num.display_phone_number)}
                    {fila("Nombre verificado", num.verified_name)}
                    {fila("Calidad", cal ? cal.t : num.quality_rating, cal?.c)}
                    {fila("Estado", num.status)}
                    {fila("Plataforma", num.platform_type, num.platform_type === "CLOUD_API" ? "#1d8a4e" : "#b45309")}
                    {fila("Verificación del código", num.code_verification_status)}
                    {num.name_status && fila("Estado del nombre", num.name_status)}
                  </>
                )}
              </div>

              <div style={caja}>
                <div style={titulo}>Apps suscriptas a la WABA {amb.waba_id || ""}</div>
                {est.apps_error ? <div style={{ fontSize: 13, color: "#c0392b" }}>{est.apps_error}</div>
                  : !est.apps?.length ? <div style={{ fontSize: 13, color: "#888" }}>Ninguna app suscripta.</div>
                  : est.apps.map((a, i) => (
                    <div key={i} style={{ fontSize: 13, padding: "6px 0", borderBottom: "1px solid #f6f6f6" }}>
                      <b>{a.nombre || "(sin nombre)"}</b> <span style={{ color: "#888" }}>· id {a.id}</span>
                      {a.es_nuestra && <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: "#1d8a4e", background: "#eafaf1", borderRadius: 4, padding: "1px 6px" }}>NUESTRA</span>}
                      <div style={{ fontSize: 12, color: "#666", wordBreak: "break-all" }}>Callback: {a.override_callback_uri || "el de la app (sin override)"}</div>
                    </div>
                  ))}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
                  <button style={waBtn(amb.webhook_url ? "#1d8a4e" : "#ccc", "#fff")} disabled={!!ocupado || !amb.webhook_url} onClick={() => suscripcion("suscribir")}>{ocupado === "suscribir" ? "Suscribiendo…" : "Suscribir a este ambiente"}</button>
                  <button style={waBtn("#fff", "#c0392b", "#f5c6cb")} disabled={!!ocupado} onClick={() => suscripcion("desuscribir")}>{ocupado === "desuscribir" ? "Desuscribiendo…" : "Desuscribir (rollback)"}</button>
                </div>
                <div style={{ fontSize: 12, color: "#888", marginTop: 6, wordBreak: "break-all" }}>Webhook de este ambiente: {amb.webhook_url || "desconocido (cargá WA_WEBHOOK_URL)"}</div>
              </div>

              <div style={caja}>
                <div style={titulo}>Este ambiente</div>
                {fila("Phone number ID", amb.phone_number_id)}
                {fila("WABA ID", amb.waba_id)}
                {fila("Versión Graph API", amb.graph_version)}
                {fila("App del token", est.app ? `${est.app.name} (${est.app.id})` : "—")}
                {fila("Archivos (R2)", amb.r2?.habilitado ? "OK" : `deshabilitados${amb.r2?.motivo ? ": " + amb.r2.motivo : ""}`, amb.r2?.habilitado ? "#1d8a4e" : "#c0392b")}
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                  {Object.entries(amb.variables || {}).map(([k, v]) => (
                    <span key={k} style={{ fontSize: 11, fontFamily: "monospace", padding: "2px 7px", borderRadius: 4, background: v ? "#eafaf1" : "#f3f4f6", color: v ? "#1d8a4e" : "#999" }}>{v ? "✓" : "–"} {k}</span>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      );
    }

    function VistaWhatsApp({ usuario, onVolver, modo = "pantalla", ancho = 0, onCargarPedido }) {
      const [tab, setTab] = useState("pendientes");
      const [q, setQ] = useState("");
      const [lista, setLista] = useState([]);
      const [contadores, setContadores] = useState({});
      const [puedeOperar, setPuedeOperar] = useState(false);
      const [cargandoLista, setCargandoLista] = useState(true);
      const [selId, setSelId] = useState(() => { try { const v = Number(localStorage.getItem("wa_sel_id")); return v > 0 ? v : null; } catch { return null; } });
      const [conv, setConv] = useState(null);
      const [mensajes, setMensajes] = useState([]);
      const [hayMas, setHayMas] = useState(false);
      const [cargandoChat, setCargandoChat] = useState(false);
      const [texto, setTexto] = useState("");
      const [enviando, setEnviando] = useState(false);
      const [accionando, setAccionando] = useState(false);
      const [aviso, setAviso] = useState(null);           // { texto, tipo }
      const [alerta, setAlerta] = useState(false);        // entró algo nuevo en Pendientes
      const [esMovil, setEsMovil] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 768px)").matches);
      const [archivosOk, setArchivosOk] = useState(false);   // R2 OK en el servidor
      const [modalPlantilla, setModalPlantilla] = useState(null);   // null | "conv" | "nueva"
      const [verPlantillas, setVerPlantillas] = useState(false);
      const [verConfig, setVerConfig] = useState(false);
      const [ajustes, setAjustes] = useState(null);           // { wa_activo, bot_activo } del servidor
      const [ampliada, setAmpliada] = useState(null);       // URL de la imagen abierta en grande
      const [adjunto, setAdjunto] = useState(null);         // { file, caption } listo para mandar
      const [subiendo, setSubiendo] = useState(false);
      const archivoRef = useRef(null);
      const firmaRef = useRef(null);
      const ultimoIdRef = useRef(0);
      const finRef = useRef(null);
      const scrollRef = useRef(null);
      const tituloOriginal = useRef(document.title);
      const angosto = esMovil || (modo === "drawer" && ancho < 760);   // una columna: celular o drawer angosto
      useEffect(() => { try { selId ? localStorage.setItem("wa_sel_id", String(selId)) : localStorage.removeItem("wa_sel_id"); } catch { /* sin storage */ } }, [selId]);

      useEffect(() => {
        const mq = window.matchMedia("(max-width: 768px)");
        const h = (e) => setEsMovil(e.matches);
        mq.addEventListener ? mq.addEventListener("change", h) : mq.addListener(h);
        return () => { mq.removeEventListener ? mq.removeEventListener("change", h) : mq.removeListener(h); document.title = tituloOriginal.current; };
      }, []);

      function mostrarAviso(t, tipo = "ok") { setAviso({ texto: t, tipo }); setTimeout(() => setAviso(null), 4500); }
      const tabActual = WA_TABS.find(t => t.k === tab) || WA_TABS[0];

      async function cargarLista() {
        try {
          const params = { ...tabActual.params };
          if (q.trim()) params.q = q.trim();
          const r = await axios.get(`${API}/api/whatsapp/conversaciones`, { params });
          setLista(r.data.conversaciones || []);
          setContadores(r.data.contadores || {});
          setPuedeOperar(!!r.data.puede_operar);
          setAjustes(r.data.ajustes || null);
          // ¿Entró algo nuevo en Pendientes? (más pendientes, o un mensaje nuevo en alguna pendiente)
          const f = r.data.pendientes_firma;
          const prev = firmaRef.current;
          if (prev && f && (f.cantidad > prev.cantidad || (f.cantidad > 0 && f.ultimo_entrante && f.ultimo_entrante !== prev.ultimo_entrante))) {
            setAlerta(true);   // el sonido lo dispara el WhatsAppDock (global)
            document.title = `🔔 (${f.cantidad}) Pendientes — WhatsApp`;
          }
          firmaRef.current = f;
        } catch (err) { if (err.response?.status !== 401) mostrarAviso(err.response?.data?.error || "Error cargando conversaciones", "error"); }
        setCargandoLista(false);
      }
      useEffect(() => {
        setCargandoLista(true); cargarLista();
        return intervaloVisible(cargarLista, 5000);
      }, [tab, q]);   // eslint-disable-line

      const alFinal = () => setTimeout(() => finRef.current?.scrollIntoView({ block: "end" }), 30);
      const cercaDelFinal = () => { const el = scrollRef.current; return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 120; };

      async function abrirConversacion(id) {
        setCargandoChat(true);
        try {
          const r = await axios.get(`${API}/api/whatsapp/conversaciones/${id}/mensajes`);
          setConv(r.data.conversacion); setMensajes(r.data.mensajes || []); setHayMas(!!r.data.hay_mas);
          setArchivosOk(!!r.data.archivos_habilitados);
          ultimoIdRef.current = (r.data.mensajes || []).reduce((a, m) => Math.max(a, m.id), 0);
          setLista(ls => ls.map(c => c.id === id ? { ...c, no_leidos: 0 } : c));
          alFinal();
        } catch (err) { mostrarAviso(err.response?.data?.error || "Error abriendo la conversación", "error"); }
        setCargandoChat(false);
      }
      // Polling del chat abierto: solo lo nuevo (despues=último id) + estados de los salientes (ticks).
      async function cargarNuevos(id) {
        try {
          const r = await axios.get(`${API}/api/whatsapp/conversaciones/${id}/mensajes`, { params: { despues: ultimoIdRef.current || undefined } });
          setConv(r.data.conversacion);
          setArchivosOk(!!r.data.archivos_habilitados);
          const nuevos = r.data.mensajes || [];
          // Estados recientes: ticks de los salientes y estado de los archivos (un entrante pasa de "pendiente" a "ok").
          const est = {}; for (const s of r.data.estados_salientes || []) est[s.id] = s;
          const pegarAbajo = nuevos.length > 0 && cercaDelFinal();
          setMensajes(ms => {
            const ids = new Set(ms.map(m => m.id));
            const act = ms.map(m => {
              const e = est[m.id];
              if (!e) return m;
              const cambio = e.estado !== m.estado || e.error !== m.error || e.media_estado !== m.media_estado || e.tiene_archivo !== m.tiene_archivo;
              return cambio ? { ...m, estado: e.estado, error: e.error, media_estado: e.media_estado, tiene_archivo: e.tiene_archivo } : m;
            });
            return [...act, ...nuevos.filter(m => !ids.has(m.id))];
          });
          if (nuevos.length) ultimoIdRef.current = Math.max(ultimoIdRef.current, ...nuevos.map(m => m.id));
          if (pegarAbajo) alFinal();
        } catch { /* reintenta en el próximo ciclo */ }
      }
      useEffect(() => {
        if (!selId) { setConv(null); setMensajes([]); return; }
        setTexto(""); setAdjunto(null); abrirConversacion(selId);
        return intervaloVisible(() => cargarNuevos(selId), 5000);
      }, [selId]);   // eslint-disable-line

      async function cargarAnteriores() {
        if (!selId || !mensajes.length) return;
        const el = scrollRef.current, altoAntes = el ? el.scrollHeight : 0;
        try {
          const r = await axios.get(`${API}/api/whatsapp/conversaciones/${selId}/mensajes`, { params: { antes: mensajes[0].id } });
          setMensajes(ms => [...(r.data.mensajes || []), ...ms]); setHayMas(!!r.data.hay_mas);
          setTimeout(() => { if (el) el.scrollTop = el.scrollHeight - altoAntes; }, 30);   // mantiene la posición
        } catch (err) { mostrarAviso("Error cargando mensajes anteriores", "error"); }
      }

      async function accion(nombre, confirmar) {
        if (!conv || accionando) return;
        if (confirmar && !window.confirm(confirmar)) return;
        setAccionando(true);
        try {
          const r = await axios.post(`${API}/api/whatsapp/conversaciones/${conv.id}/${nombre}`);
          if (r.data?.mensaje) mostrarAviso(r.data.mensaje);
          if (nombre === "tomar") { mostrarAviso("Tomaste la conversación: el bot quedó pausado."); setTab("mias"); }
          await Promise.all([cargarNuevos(conv.id), cargarLista()]);
        } catch (err) { mostrarAviso(err.response?.data?.error || "No se pudo completar la acción", "error"); await cargarNuevos(conv.id); }
        setAccionando(false);
      }

      async function enviar() {
        const t = texto.trim();
        if (!t || !conv || enviando) return;
        setEnviando(true);
        try {
          const r = await axios.post(`${API}/api/whatsapp/conversaciones/${conv.id}/responder`, { texto: t });
          const m = r.data.mensaje;
          setMensajes(ms => [...ms, m]); ultimoIdRef.current = Math.max(ultimoIdRef.current, m.id);
          setTexto(""); alFinal(); cargarLista();
        } catch (err) {
          const m = err.response?.data?.mensaje;   // 502: quedó guardado como fallido
          if (m) { setMensajes(ms => [...ms, m]); ultimoIdRef.current = Math.max(ultimoIdRef.current, m.id); alFinal(); }
          mostrarAviso(err.response?.data?.error || "No se pudo enviar", "error");
          if (err.response?.status === 409 || err.response?.status === 422) cargarNuevos(conv.id);
        }
        setEnviando(false);
      }

      const agregarMensaje = (m) => { if (!m) return; setMensajes(ms => ms.some(x => x.id === m.id) ? ms : [...ms, m]); ultimoIdRef.current = Math.max(ultimoIdRef.current, m.id); alFinal(); };

      // Resultado del modal de plantilla (a esta conversación o una nueva).
      function plantillaLista(data, error) {
        const eraNueva = modalPlantilla === "nueva";
        setModalPlantilla(null);
        if (eraNueva && data.conversacion_id) {
          setTab("mias");
          if (data.conversacion_id === selId) abrirConversacion(selId); else setSelId(data.conversacion_id);
        } else agregarMensaje(data.mensaje);
        error ? mostrarAviso(error, "error") : mostrarAviso(eraNueva ? "Plantilla enviada: la conversación quedó tomada por vos." : "Plantilla enviada.");
        cargarLista();
      }

      function elegirArchivo(e) {
        const f = e.target.files?.[0];
        e.target.value = "";
        if (!f) return;
        if (!WA_MIMES_SALIENTES.includes(f.type)) return mostrarAviso("Solo se pueden enviar imágenes JPG o PNG, o documentos PDF.", "error");
        if (f.size > WA_MAX_ARCHIVO) return mostrarAviso(`El archivo pesa ${waBytes(f.size)}: el máximo es 10 MB.`, "error");
        setAdjunto({ file: f, caption: texto.trim() });   // lo escrito pasa como epígrafe
      }
      async function enviarAdjunto() {
        if (!adjunto || !conv || subiendo) return;
        setSubiendo(true);
        try {
          const r = await axios.post(`${API}/api/whatsapp/conversaciones/${conv.id}/archivo`, adjunto.file, {
            headers: { "Content-Type": adjunto.file.type },
            params: { nombre: adjunto.file.name, caption: adjunto.caption.trim() || undefined },
          });
          agregarMensaje(r.data.mensaje);
          if (adjunto.caption.trim() === texto.trim()) setTexto("");
          setAdjunto(null); cargarLista();
        } catch (err) {
          const m = err.response?.data?.mensaje;   // 502: quedó guardado como fallido
          if (m) { agregarMensaje(m); setAdjunto(null); }
          mostrarAviso(err.response?.data?.error || "No se pudo enviar el archivo", "error");
          if (err.response?.status === 409 || err.response?.status === 422) cargarNuevos(conv.id);
        }
        setSubiendo(false);
      }

      // Por qué no se puede escribir (null = se puede).
      const esMiaYPuedo = !!conv && puedeOperar && conv.estado === "agente" && conv.es_mia;
      const requierePlantilla = esMiaYPuedo && !conv.ventana_abierta;
      const motivoBloqueo = !conv ? null
        : !puedeOperar ? "Estás en una sesión de solo lectura: podés ver las conversaciones pero no responder."
        : conv.estado === "agente" && !conv.es_mia ? `La está atendiendo ${conv.agente_nombre || "otro agente"}. Solo esa persona puede responder.`
        : !esMiaYPuedo ? "Tomá la conversación para responder (el bot queda pausado)."
        : requierePlantilla ? "Pasaron más de 24 h desde el último mensaje del cliente: solo se le puede escribir con una plantilla aprobada."
        : null;

      const btn = (bg, c, b) => ({ fontSize: 12, fontWeight: 600, padding: "7px 12px", borderRadius: 8, border: `1px solid ${b || bg}`, background: bg, color: c, cursor: "pointer", whiteSpace: "nowrap" });
      const verLista = !angosto || !selId;
      const verChat = !angosto || !!selId;

      if (verPlantillas) return <VistaPlantillasWA angosto={angosto} onVolver={() => setVerPlantillas(false)} />;
      if (verConfig) return <VistaConfigWA angosto={angosto} onVolver={() => { setVerConfig(false); cargarLista(); }} />;
      const esAdminWA = usuario?.rol === "admin" || usuario?.rol === "superadmin";

      return (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", padding: angosto ? 0 : 16, gap: 12, boxSizing: "border-box" }}>
          {/* Barra superior */}
          {(!angosto || !selId) && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: angosto ? "12px 12px 0" : 0 }}>
              <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>💬 WhatsApp</div>
              {alerta && (
                <button style={{ ...btn("#fef3c7", "#b45309", "#f59e0b"), animation: "none" }} onClick={() => { setAlerta(false); setTab("pendientes"); document.title = tituloOriginal.current; }}>
                  🔔 Entró algo nuevo en Pendientes
                </button>
              )}
              <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
                {esAdminWA && <button style={btn("#fff", "#333", "#ddd")} onClick={() => setVerConfig(true)} title="Configuración WhatsApp">⚙️</button>}
                <button style={btn("#fff", "#333", "#ddd")} onClick={() => setVerPlantillas(true)}>📋 Plantillas</button>
                {puedeOperar && <button style={btn("#F68B32", "#fff")} onClick={() => setModalPlantilla("nueva")} title="Escribirle a un número con una plantilla aprobada">+ Nueva conversación</button>}
                <button style={btn("#fff", "#333", "#ddd")} onClick={onVolver}>{modo === "drawer" ? "✕ Cerrar" : "← Volver"}</button>
              </div>
            </div>
          )}
          {ajustes && (!ajustes.wa_activo || !ajustes.bot_activo) && (!angosto || !selId) && (
            <div style={{ margin: angosto ? "0 12px" : 0, background: "#fff7ed", border: "1px solid #fdba74", color: "#9a3412", borderRadius: 8, padding: "8px 12px", fontSize: 13 }}>
              {!ajustes.wa_activo ? "⏸ WhatsApp está APAGADO en este ambiente: se guardan los mensajes que entran, pero no se responde ni se envía nada." : "🤖 El bot está APAGADO: todo lo que entra va directo a Pendientes."}
              {esAdminWA && <button style={{ ...btn("#fff", "#9a3412", "#fdba74"), marginLeft: 8, padding: "3px 8px" }} onClick={() => setVerConfig(true)}>Configurar</button>}
            </div>
          )}
          {aviso && <div style={{ margin: angosto ? "0 12px" : 0, background: aviso.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${aviso.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: aviso.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: "8px 12px", fontSize: 13 }}>{aviso.texto}</div>}

          <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: angosto ? "1fr" : "minmax(280px, 360px) 1fr", gap: angosto ? 0 : 12 }}>
            {/* ── Lista ── */}
            {verLista && (
              <div style={{ minHeight: 0, display: "flex", flexDirection: "column", background: "#fff", border: angosto ? "none" : "1px solid #eee", borderRadius: angosto ? 0 : 10, overflow: "hidden" }}>
                <div style={{ display: "flex", overflowX: "auto", borderBottom: "1px solid #eee" }}>
                  {WA_TABS.map(t => {
                    const activa = t.k === tab, n = contadores[t.cont];
                    return (
                      <button key={t.k} onClick={() => { setTab(t.k); if (t.k === "pendientes") { setAlerta(false); document.title = tituloOriginal.current; } }}
                        style={{ flex: "1 0 auto", padding: "10px 10px", fontSize: 12, fontWeight: activa ? 700 : 500, border: "none", borderBottom: `2px solid ${activa ? "#F68B32" : "transparent"}`, background: t.k === "pendientes" && alerta ? "#fffbeb" : "#fff", color: activa ? "#F68B32" : "#555", cursor: "pointer", whiteSpace: "nowrap" }}>
                        {t.label}{n > 0 ? ` (${n})` : ""}
                      </button>
                    );
                  })}
                </div>
                <div style={{ padding: 8, borderBottom: "1px solid #f3f3f3" }}>
                  <input style={{ width: "100%", boxSizing: "border-box", fontSize: 13, padding: "7px 10px", borderRadius: 8, border: "1px solid #ddd" }} placeholder="Buscar por nombre o número…" value={q} onChange={e => setQ(e.target.value)} />
                </div>
                <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
                  {cargandoLista && lista.length === 0 ? <div style={{ padding: 16, color: "#aaa", fontSize: 13 }}>Cargando…</div>
                    : lista.length === 0 ? <div style={{ padding: 16, color: "#aaa", fontSize: 13 }}>No hay conversaciones en esta pestaña.</div>
                    : lista.map(c => {
                      const est = WA_ESTADO_INFO[c.estado] || WA_ESTADO_INFO.bot;
                      const sel = c.id === selId;
                      const prefijo = c.ultimo_direccion === "out" ? (c.ultimo_autor === "bot" ? "🤖 " : "Vos/agente: ") : "";
                      return (
                        <div key={c.id} onClick={() => setSelId(c.id)} style={{ padding: "10px 12px", borderBottom: "1px solid #f5f5f5", cursor: "pointer", background: sel ? "#fff7ed" : "#fff", display: "flex", gap: 10 }}>
                          <div style={{ width: 38, height: 38, borderRadius: "50%", background: "#f0f0e8", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 15, flexShrink: 0, color: "#666", fontWeight: 700 }}>
                            {(c.nombre || "?").trim().charAt(0).toUpperCase()}
                          </div>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                              <span style={{ fontSize: 13, fontWeight: 600, color: "#333", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.nombre || waNumero(c.wa_id)}</span>
                              <span style={{ fontSize: 11, color: c.no_leidos > 0 ? "#1d8a4e" : "#999", flexShrink: 0 }}>{waHora(c.ultimo_at || c.ultimo_mensaje_at)}</span>
                            </div>
                            <div style={{ display: "flex", justifyContent: "space-between", gap: 6, alignItems: "center", marginTop: 2 }}>
                              <span style={{ fontSize: 12, color: "#777", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{prefijo}{c.ultimo_texto || WA_TIPO_ICONO[c.ultimo_tipo] || ""}</span>
                              {c.no_leidos > 0 && <span style={{ fontSize: 10, fontWeight: 700, color: "#fff", background: "#1d8a4e", borderRadius: 10, padding: "1px 7px", flexShrink: 0 }}>{c.no_leidos}</span>}
                            </div>
                            <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 4, flexWrap: "wrap" }}>
                              <span style={{ fontSize: 9, fontWeight: 700, color: est.c, background: est.bg, borderRadius: 4, padding: "1px 6px", textTransform: "uppercase" }}>{est.label}</span>
                              {c.agente_nombre && <span style={{ fontSize: 11, color: c.es_mia ? "#1d8a4e" : "#888" }}>👤 {c.es_mia ? "Vos" : c.agente_nombre}</span>}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                </div>
              </div>
            )}

            {/* ── Chat ── */}
            {verChat && (
              <div style={{ minHeight: 0, display: "flex", flexDirection: "column", background: "#efeae2", border: angosto ? "none" : "1px solid #eee", borderRadius: angosto ? 0 : 10, overflow: "hidden" }}>
                {!conv ? (
                  <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "#999", fontSize: 14, padding: 24, textAlign: "center" }}>
                    {cargandoChat ? "Cargando…" : "Elegí una conversación de la lista."}
                  </div>
                ) : (
                  <>
                    {/* Encabezado + acciones */}
                    <div style={{ background: "#fff", borderBottom: "1px solid #eee", padding: "10px 12px", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      {angosto && <button style={btn("#fff", "#333", "#ddd")} onClick={() => setSelId(null)}>←</button>}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 14, fontWeight: 700, color: "#333", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{conv.nombre || waNumero(conv.wa_id)}</div>
                        <div style={{ fontSize: 11, color: "#888", display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                          <span>{waNumero(conv.wa_id)}</span>
                          <span style={{ fontWeight: 700, color: (WA_ESTADO_INFO[conv.estado] || {}).c }}>· {(WA_ESTADO_INFO[conv.estado] || {}).label}</span>
                          {conv.agente_nombre && <span>· 👤 {conv.es_mia ? "Vos" : conv.agente_nombre}</span>}
                          {!conv.ventana_abierta && <span style={{ color: "#b45309" }}>· fuera de las 24 h</span>}
                        </div>
                      </div>
                      {onCargarPedido && usuario.rol !== "solo_lectura" && (
                        <button style={btn("#fff", "#F68B32", "#F68B32")} title="Abre Nuevo pedido con el nombre y el teléfono del cliente"
                          onClick={() => onCargarPedido({ nombre: conv.nombre || "", telefono: waTelefonoNacional(conv.wa_id) })}>🧾 Cargar pedido</button>
                      )}
                      {puedeOperar && (
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {!(conv.estado === "agente" && conv.es_mia) && (
                            <button style={conv.estado === "agente" && !conv.es_mia ? { ...btn("#f3f4f6", "#9ca3af", "#e5e7eb"), cursor: "not-allowed" } : btn("#F68B32", "#fff")}
                              disabled={accionando || (conv.estado === "agente" && !conv.es_mia)}
                              title={conv.estado === "agente" && !conv.es_mia ? `La tiene ${conv.agente_nombre}` : "Asignármela (pausa el bot)"}
                              onClick={() => accion("tomar")}>✋ Tomar</button>
                          )}
                          {conv.estado === "agente" && conv.puede_gestionar && (
                            <button style={btn("#fff", "#b45309", "#f59e0b")} disabled={accionando} onClick={() => accion("liberar")}>Liberar</button>
                          )}
                          {conv.estado !== "bot" && conv.puede_gestionar && (
                            <button style={btn("#fff", "#4338ca", "#a5b4fc")} disabled={accionando} onClick={() => accion("devolver-bot", "¿Devolver la conversación al bot? Va a volver a responder solo.")}>🤖 Devolver al bot</button>
                          )}
                          {conv.estado !== "cerrada" && conv.puede_gestionar && (
                            <button style={btn("#fff", "#6b7280", "#d1d5db")} disabled={accionando} onClick={() => accion("cerrar", "¿Cerrar la conversación? Si el cliente vuelve a escribir, la retoma el bot.")}>Cerrar</button>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Mensajes */}
                    <div ref={scrollRef} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 10px", display: "flex", flexDirection: "column", gap: 6 }}>
                      {hayMas && <button style={{ ...btn("#fff", "#555", "#ddd"), alignSelf: "center", marginBottom: 6 }} onClick={cargarAnteriores}>Cargar mensajes anteriores</button>}
                      {mensajes.map(m => {
                        const sale = m.direccion === "out";
                        const tick = sale ? waTick(m) : null;
                        const estilo = !sale ? { bg: "#fff", align: "flex-start" } : m.autor === "bot" ? { bg: "#e0e7ff", align: "flex-end" } : { bg: "#d9fdd3", align: "flex-end" };
                        const esMedia = WA_MEDIA.includes(m.tipo);
                        return (
                          <div key={m.id} style={{ alignSelf: estilo.align, maxWidth: angosto ? "86%" : "72%", background: estilo.bg, borderRadius: 10, padding: "6px 10px 4px", boxShadow: "0 1px 1px rgba(0,0,0,0.06)" }}>
                            {sale && <div style={{ fontSize: 11, fontWeight: 700, color: m.autor === "bot" ? "#4338ca" : "#1d8a4e", marginBottom: 2 }}>{m.autor === "bot" ? "🤖 Bot" : `👤 ${m.usuario_nombre || "Agente"}`}{m.plantilla_nombre && <span style={{ fontWeight: 500, color: "#888" }}> · 📋 plantilla {m.plantilla_nombre}</span>}</div>}
                            {esMedia && <WaMedia m={m} onAmpliar={setAmpliada} />}
                            {esMedia
                              ? (m.caption && <div style={{ fontSize: 14, color: "#222", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{m.caption}</div>)
                              : <div style={{ fontSize: 14, color: "#222", whiteSpace: "pre-wrap", wordBreak: "break-word", fontStyle: m.texto ? "normal" : "italic" }}>{waTextoMensaje(m)}</div>}
                            <div style={{ fontSize: 10, color: "#999", textAlign: "right", marginTop: 2, display: "flex", justifyContent: "flex-end", gap: 4, alignItems: "center" }}>
                              <span>{new Date(m.wa_timestamp || m.created_at).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</span>
                              {tick && <span title={tick.title} style={{ color: tick.c, fontWeight: 700 }}>{tick.t}</span>}
                            </div>
                            {sale && m.estado === "failed" && m.error && <div style={{ fontSize: 10, color: "#c0392b", marginTop: 2 }}>{m.error}</div>}
                          </div>
                        );
                      })}
                      <div ref={finRef} />
                    </div>

                    {/* Input */}
                    <div style={{ background: "#f7f7f5", borderTop: "1px solid #e5e5e5", padding: 10 }}>
                      {requierePlantilla ? (
                        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 12, color: "#8a6d3b", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 8, padding: "8px 12px" }}>
                          <span style={{ flex: 1, minWidth: 180 }}>{motivoBloqueo}</span>
                          <button style={btn("#1d8a4e", "#fff")} onClick={() => setModalPlantilla("conv")}>📋 Enviar plantilla</button>
                        </div>
                      ) : motivoBloqueo ? (
                        <div style={{ fontSize: 12, color: "#8a6d3b", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 8, padding: "9px 12px" }}>{motivoBloqueo}</div>
                      ) : adjunto ? (
                        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                          <div style={{ flex: "1 1 100%", fontSize: 12, color: "#555" }}>
                            {adjunto.file.type === "application/pdf" ? "📄" : "📷"} <b>{adjunto.file.name}</b> · {waBytes(adjunto.file.size)}
                          </div>
                          <input style={{ flex: 1, minWidth: 160, fontSize: 14, padding: "9px 12px", borderRadius: 10, border: "1px solid #ddd", boxSizing: "border-box" }}
                            placeholder="Epígrafe (opcional)" value={adjunto.caption} maxLength={1024}
                            onChange={e => { const v = e.target.value; setAdjunto(a => ({ ...a, caption: v })); }}
                            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); enviarAdjunto(); } }} />
                          <button style={btn("#fff", "#333", "#ddd")} disabled={subiendo} onClick={() => setAdjunto(null)}>Cancelar</button>
                          <button style={{ ...btn(subiendo ? "#ccc" : "#1d8a4e", "#fff"), padding: "10px 16px" }} disabled={subiendo} onClick={enviarAdjunto}>{subiendo ? "Enviando…" : "Enviar archivo"}</button>
                        </div>
                      ) : (
                        <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
                          {archivosOk && (
                            <>
                              <input ref={archivoRef} type="file" accept="image/jpeg,image/png,application/pdf" style={{ display: "none" }} onChange={elegirArchivo} />
                              <button style={{ ...btn("#fff", "#555", "#ddd"), padding: "10px 12px", fontSize: 15 }} title="Adjuntar imagen (JPG/PNG) o PDF, hasta 10 MB" onClick={() => archivoRef.current?.click()}>📎</button>
                            </>
                          )}
                          <textarea style={{ flex: 1, minHeight: 40, maxHeight: 140, resize: "vertical", fontSize: 14, padding: "9px 12px", borderRadius: 10, border: "1px solid #ddd", fontFamily: "inherit", boxSizing: "border-box" }}
                            placeholder="Escribí tu respuesta… (Enter envía, Shift+Enter salto de línea)" value={texto} maxLength={4096}
                            onChange={e => setTexto(e.target.value)}
                            onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); enviar(); } }} />
                          <button style={{ ...btn(enviando || !texto.trim() ? "#ccc" : "#1d8a4e", "#fff"), padding: "10px 16px" }} disabled={enviando || !texto.trim()} onClick={enviar}>{enviando ? "…" : "Enviar"}</button>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
          {modalPlantilla && (
            <ModalPlantillaWA conversacion={modalPlantilla === "conv" ? conv : null} onCerrar={() => setModalPlantilla(null)} onListo={plantillaLista} />
          )}
          {ampliada && (
            <div onClick={() => setAmpliada(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.85)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 3100, padding: 16, cursor: "zoom-out" }}>
              <img src={ampliada} alt="Imagen" style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", borderRadius: 6 }} />
              <button onClick={() => setAmpliada(null)} style={{ position: "absolute", top: 12, right: 12, ...btn("#fff", "#333", "#fff") }}>✕ Cerrar</button>
            </div>
          )}
        </div>
      );
    }

    // ─── WHATSAPP — WIDGET DEL HEADER + DRAWER GLOBAL ─────────────────────
    // WhatsAppDock vive en App (al lado de PanelApp), así el drawer sobrevive a los cambios de pantalla.
    // Hace el polling liviano de /contadores cada 5 s y los publica en un store; el widget del header
    // solo lee ese store (el Header se re-crea en cada render de PanelApp, por eso no guarda estado propio).
    // Widget → drawer y chat → "Nuevo pedido" se comunican con eventos de window.
    const waStore = { cont: null, subs: new Set() };
    const waSetContadores = (c) => { waStore.cont = c; waStore.subs.forEach(f => f()); };
    const waSuscribir = (f) => { waStore.subs.add(f); return () => waStore.subs.delete(f); };
    function useWaContadores() { return useSyncExternalStore(waSuscribir, () => waStore.cont); }
    const waEmitir = (nombre, detalle) => window.dispatchEvent(new CustomEvent(nombre, { detail: detalle }));
    // 549XXXXXXXXXX → XXXXXXXXXX (formato local para el alta de pedido).
    const waTelefonoNacional = (waId) => { const d = String(waId || ""); return d.startsWith("549") && d.length === 13 ? d.slice(3) : (d.startsWith("54") ? d.slice(2) : d); };
    const waLeer = (k, def) => { try { const v = localStorage.getItem(k); return v === null ? def : v; } catch { return def; } };
    const waGuardar = (k, v) => { try { localStorage.setItem(k, String(v)); } catch { /* sin storage */ } };
    const WA_CSS = `
      @keyframes waLatido { 0%, 100% { box-shadow: 0 0 0 0 rgba(234, 88, 12, 0.45); } 50% { box-shadow: 0 0 0 8px rgba(234, 88, 12, 0); } }
      .wa-widget { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); }
      .wa-widget.wa-alerta { animation: waLatido 1.8s ease-in-out infinite; }
      @media (max-width: 900px) { .wa-widget { position: static; transform: none; } .wa-widget-txt { display: none; } }
      @media (max-width: 480px) { .wa-widget-lbl { display: none; } }
    `;

    function WidgetWhatsApp() {
      const c = useWaContadores();
      if (!c) return null;
      const urgente = c.por_responder > 0;
      const num = (n, label, color) => (
        <span style={{ display: "flex", flexDirection: "column", alignItems: "center", lineHeight: 1.05 }}>
          <b style={{ fontSize: 17, color }}>{n}</b>
          <span className="wa-widget-lbl" style={{ fontSize: 9, fontWeight: 600, color: "#777", textTransform: "uppercase", letterSpacing: 0.3 }}>{label}</span>
        </span>
      );
      return (
        <button type="button" className={"wa-widget" + (urgente ? " wa-alerta" : "")} onClick={() => waEmitir("wa:abrir")}
          title={urgente ? `${c.por_responder} conversación(es) esperando respuesta` : "Abrir la bandeja de WhatsApp"}
          style={{ display: "flex", alignItems: "center", gap: 10, padding: "5px 12px", borderRadius: 12, cursor: "pointer", fontFamily: "inherit",
            border: `2px solid ${urgente ? "#ea580c" : "#86efac"}`, background: urgente ? "#fff7ed" : "#f0fdf4" }}>
          <span style={{ fontSize: 18 }}>💬</span>
          <span className="wa-widget-txt" style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>WhatsApp</span>
          {num(c.activas, "Activas", "#333")}
          {num(c.por_responder, "Por responder", urgente ? "#c2410c" : "#166534")}
          {c.mias_nuevos > 0 && <span style={{ fontSize: 10, fontWeight: 700, color: "#fff", background: "#1d8a4e", borderRadius: 10, padding: "2px 8px", whiteSpace: "nowrap" }}>Mías: {c.mias_nuevos}</span>}
        </button>
      );
    }

    function WhatsAppDock({ usuario }) {
      const habilitado = !!usuario && !usuario.modoLectura;   // la sesión de emergencia no usa la bandeja
      const [abierto, setAbierto] = useState(() => waLeer("wa_drawer_abierto", "0") === "1");
      const [ancho, setAncho] = useState(() => Math.max(340, Number(waLeer("wa_drawer_ancho", "420")) || 420));
      const [esMovil, setEsMovil] = useState(() => window.matchMedia("(max-width: 768px)").matches);
      const prevPorResponder = useRef(null);

      useEffect(() => {   // estilos del widget (latido + posición), una sola vez
        if (document.getElementById("wa-css")) return;
        const st = document.createElement("style"); st.id = "wa-css"; st.textContent = WA_CSS; document.head.appendChild(st);
      }, []);
      useEffect(() => {   // polling liviano de contadores + beep cuando sube "Por responder"
        if (!habilitado) { waSetContadores(null); return; }
        let vivo = true;
        const tick = async () => {
          try {
            const r = await axios.get(`${API}/api/whatsapp/contadores`);
            if (!vivo) return;
            const c = r.data;
            if (prevPorResponder.current !== null && c.por_responder > prevPorResponder.current) waBeep();
            prevPorResponder.current = c.por_responder;
            waSetContadores(c);
          } catch { /* reintenta en el próximo ciclo */ }
        };
        tick();
        const pararPolling = intervaloVisible(tick, 15000, 60000);   // 15 s visible (antes 5 s); 60 s oculta: el beep sigue sonando
        return () => { vivo = false; pararPolling(); };
      }, [habilitado]);
      useEffect(() => {
        const h = () => setAbierto(true);
        window.addEventListener("wa:abrir", h);
        const mq = window.matchMedia("(max-width: 768px)");
        const hm = (e) => setEsMovil(e.matches);
        mq.addEventListener ? mq.addEventListener("change", hm) : mq.addListener(hm);
        return () => { window.removeEventListener("wa:abrir", h); mq.removeEventListener ? mq.removeEventListener("change", hm) : mq.removeListener(hm); };
      }, []);
      useEffect(() => { waGuardar("wa_drawer_abierto", abierto ? "1" : "0"); }, [abierto]);

      // Redimensionar arrastrando el borde izquierdo (el ancho se guarda al soltar).
      function empezarResize(e) {
        e.preventDefault();
        let ultimo = ancho;
        const mover = (ev) => {
          const x = ev.touches ? ev.touches[0].clientX : ev.clientX;
          ultimo = Math.min(Math.max(window.innerWidth - x, 340), Math.round(window.innerWidth * 0.95));
          setAncho(ultimo);
        };
        const soltar = () => {
          window.removeEventListener("mousemove", mover); window.removeEventListener("mouseup", soltar);
          window.removeEventListener("touchmove", mover); window.removeEventListener("touchend", soltar);
          document.body.style.userSelect = ""; waGuardar("wa_drawer_ancho", ultimo);
        };
        document.body.style.userSelect = "none";
        window.addEventListener("mousemove", mover); window.addEventListener("mouseup", soltar);
        window.addEventListener("touchmove", mover); window.addEventListener("touchend", soltar);
      }

      if (!habilitado || !abierto) return null;
      // Sin fondo oscuro a propósito: la pantalla de atrás sigue usable (ej. cargar el pedido mientras chateás).
      // En celular left:0 + right:0 (no 100vw): cubre todo el ancho aunque la página de atrás desborde.
      return (
        <div style={{ position: "fixed", top: 0, right: 0, ...(esMovil ? { left: 0 } : { width: ancho, maxWidth: "100vw" }), height: "100dvh", background: "#f7f7f5",
          boxShadow: "-8px 0 24px rgba(0,0,0,0.18)", zIndex: 2100, display: "flex", flexDirection: "column", fontFamily: "system-ui, sans-serif" }}>
          {!esMovil && <div onMouseDown={empezarResize} onTouchStart={empezarResize} title="Arrastrá para cambiar el ancho"
            style={{ position: "absolute", left: -4, top: 0, bottom: 0, width: 8, cursor: "ew-resize", zIndex: 2 }} />}
          <VistaWhatsApp usuario={usuario} modo="drawer" ancho={esMovil ? 0 : ancho}
            onVolver={() => setAbierto(false)}
            onCargarPedido={(d) => { waEmitir("wa:cargar-pedido", d); if (esMovil) setAbierto(false); }} />
        </div>
      );
    }

    // ─── COMPRAS — ÓRDENES DE COMPRA (Entrega 2) ──────────────────────────
    // Admin + superadmin. Flujo pendiente → aprobada → (recibida = Entrega 3); anulable.
    const OC_ESTADO_BADGE = {
      pendiente: { label: "Pendiente", bg: "#fef3c7", color: "#b45309" },
      aprobada:  { label: "Aprobada",  bg: "#eafaf1", color: "#2a7a4b" },
      recibida:  { label: "Recibida",  bg: "#dbeafe", color: "#1d4ed8" },
      anulada:   { label: "Anulada",   bg: "#f3f4f6", color: "#c0392b" },
    };
    const OC_FORM_VACIO = { proveedor_id: "", categoria_gasto_id: "", fecha: "", descripcion: "", monto_total: "", nota: "" };

    function VistaOrdenesCompra({ usuario, onVolver }) {
      const hoyStr = (() => { const h = new Date(); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}-${String(h.getDate()).padStart(2, "0")}`; })();
      const [ordenes, setOrdenes] = useState([]);
      const [proveedores, setProveedores] = useState([]);
      const [categorias, setCategorias] = useState([]);
      const [loading, setLoading] = useState(true);
      const [filtroEstado, setFiltroEstado] = useState("");
      const [filtroProveedor, setFiltroProveedor] = useState("");
      const [modal, setModal] = useState(null);          // null | "nuevo" | "editar"
      const [editandoId, setEditandoId] = useState(null);
      const [form, setForm] = useState(OC_FORM_VACIO);
      const [guardando, setGuardando] = useState(false);
      const [mensaje, setMensaje] = useState(null);

      const money = (n) => "$" + Number(n || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

      async function cargar() {
        setLoading(true);
        try {
          const params = {};
          if (filtroEstado) params.estado = filtroEstado;
          if (filtroProveedor) params.proveedor = filtroProveedor;
          const res = await axios.get(`${API}/api/compras/ordenes`, { params });
          setOrdenes(res.data);
        } catch (err) { setMensaje({ texto: err.response?.data?.error || "Error cargando órdenes", tipo: "error" }); }
        setLoading(false);
      }
      async function cargarCombos() {
        try {
          const [rp, rc] = await Promise.all([
            axios.get(`${API}/api/compras/proveedores`),
            axios.get(`${API}/api/compras/categorias`),
          ]);
          setProveedores(rp.data); setCategorias(rc.data);
        } catch (err) { /* combos vacíos → el form lo avisa */ }
      }
      useEffect(() => { cargarCombos(); }, []);
      useEffect(() => { cargar(); }, [filtroEstado, filtroProveedor]);   // recarga al cambiar filtros

      function mostrarMensaje(texto, tipo = "ok") { setMensaje({ texto, tipo }); setTimeout(() => setMensaje(null), 3000); }
      function abrirNuevo() { setForm({ ...OC_FORM_VACIO, fecha: hoyStr }); setEditandoId(null); setModal("nuevo"); }
      function abrirEditar(o) {
        setForm({
          proveedor_id: String(o.proveedor_id || ""), categoria_gasto_id: String(o.categoria_gasto_id || ""),
          fecha: o.fecha || hoyStr, descripcion: o.descripcion || "", monto_total: String(o.monto_total ?? ""), nota: o.nota || "",
        });
        setEditandoId(o.id); setModal("editar");
      }
      const setCampo = (k, v) => setForm(f => ({ ...f, [k]: v }));

      async function guardar() {
        if (!form.proveedor_id) { mostrarMensaje("Elegí un proveedor", "error"); return; }
        if (!form.categoria_gasto_id) { mostrarMensaje("Elegí una categoría", "error"); return; }
        if (!form.descripcion.trim()) { mostrarMensaje("La descripción es obligatoria", "error"); return; }
        if (!(Number(form.monto_total) > 0)) { mostrarMensaje("El monto debe ser mayor a 0", "error"); return; }
        setGuardando(true);
        const payload = {
          proveedor_id: Number(form.proveedor_id), categoria_gasto_id: Number(form.categoria_gasto_id),
          fecha: form.fecha, descripcion: form.descripcion, monto_total: Number(form.monto_total),
          nota: form.nota, usuario: usuario.nombre_completo,
        };
        try {
          if (modal === "editar") await axios.patch(`${API}/api/compras/ordenes/${editandoId}`, payload);
          else await axios.post(`${API}/api/compras/ordenes`, payload);
          await cargar();
          setModal(null); setForm(OC_FORM_VACIO); setEditandoId(null);
          mostrarMensaje(modal === "editar" ? "Orden actualizada" : "Orden creada");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando", "error"); }
        setGuardando(false);
      }

      async function aprobar(o) {
        if (!window.confirm(`¿Aprobar la orden de ${o.proveedor_nombre || "proveedor"} por ${money(o.monto_total)}?`)) return;
        try { await axios.post(`${API}/api/compras/ordenes/${o.id}/aprobar`, { usuario: usuario.nombre_completo }); await cargar(); mostrarMensaje("Orden aprobada"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error aprobando", "error"); }
      }
      async function anular(o) {
        const motivo = window.prompt(`Motivo de anulación de la orden de ${o.proveedor_nombre || "proveedor"} (${money(o.monto_total)}):`);
        if (motivo === null) return;                 // canceló el prompt
        if (!motivo.trim()) { mostrarMensaje("El motivo es obligatorio", "error"); return; }
        try { await axios.post(`${API}/api/compras/ordenes/${o.id}/anular`, { motivo, usuario: usuario.nombre_completo }); await cargar(); mostrarMensaje("Orden anulada"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error anulando", "error"); }
      }

      const inputStyle = { width: "100%", boxSizing: "border-box", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", marginTop: 4 };
      const lbl = { fontSize: 12, color: "#555", fontWeight: 600, display: "block", marginBottom: 10 };
      const filtroSel = { fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff" };

      return (
        <div style={{ padding: 24, maxWidth: 960, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📋 Órdenes de compra</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 16px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={abrirNuevo}>+ Nueva orden</button>
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
            </div>
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 12, marginBottom: 16, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "#555" }}>Estado:</span>
            <select style={filtroSel} value={filtroEstado} onChange={e => setFiltroEstado(e.target.value)}>
              <option value="">Todas</option>
              <option value="pendiente">Pendientes</option>
              <option value="aprobada">Aprobadas</option>
              <option value="recibida">Recibidas</option>
              <option value="anulada">Anuladas</option>
            </select>
            <span style={{ fontSize: 12, fontWeight: 600, color: "#555" }}>Proveedor:</span>
            <select style={filtroSel} value={filtroProveedor} onChange={e => setFiltroProveedor(e.target.value)}>
              <option value="">Todos</option>
              {proveedores.map(p => <option key={p.id} value={p.id}>{p.razon_social}</option>)}
            </select>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 8 }}>
            {loading ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>Cargando…</div>
              : ordenes.length === 0 ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>No hay órdenes para el filtro elegido.</div>
              : ordenes.map(o => {
                const badge = OC_ESTADO_BADGE[o.estado] || { label: o.estado, bg: "#eee", color: "#333" };
                return (
                  <div key={o.id} style={{ padding: "12px", borderBottom: "1px solid #f5f5f5" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 600, color: "#333", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          {o.proveedor_nombre || "— proveedor —"}
                          <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 10, background: badge.bg, color: badge.color }}>{badge.label}</span>
                        </div>
                        <div style={{ fontSize: 12, color: "#888", marginTop: 2 }}>
                          {o.fecha} · {o.categoria_nombre || "sin categoría"}{o.usuario_crea ? ` · creó ${o.usuario_crea}` : ""}{o.usuario_aprueba ? ` · aprobó ${o.usuario_aprueba}` : ""}
                        </div>
                        <div style={{ fontSize: 13, color: "#444", marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 560 }} title={o.descripcion}>{o.descripcion}</div>
                        {o.estado === "anulada" && o.motivo_anulacion && <div style={{ fontSize: 11, color: "#c0392b", marginTop: 3 }}>Anulada: {o.motivo_anulacion}</div>}
                      </div>
                      <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <div style={{ fontSize: 15, fontWeight: 700, color: "#333", marginBottom: 6 }}>{money(o.monto_total)}</div>
                        <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                          {o.estado === "pendiente" && (
                            <>
                              <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #7c3aed", background: "#fff", color: "#7c3aed", cursor: "pointer" }} onClick={() => abrirEditar(o)}>✎ Editar</button>
                              <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #2a7a4b", background: "#eafaf1", color: "#2a7a4b", cursor: "pointer" }} onClick={() => aprobar(o)}>✓ Aprobar</button>
                              <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => anular(o)}>✕ Anular</button>
                            </>
                          )}
                          {o.estado === "aprobada" && (
                            <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => anular(o)}>✕ Anular</button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
          </div>

          {modal && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 16 }} onClick={() => setModal(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: 460, maxWidth: "100%", maxHeight: "90vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 16 }}>{modal === "editar" ? "Editar orden de compra" : "Nueva orden de compra"}</div>
                <label style={lbl}>Proveedor *
                  <select style={inputStyle} value={form.proveedor_id} onChange={e => setCampo("proveedor_id", e.target.value)}>
                    <option value="">— Elegí proveedor —</option>
                    {proveedores.map(p => <option key={p.id} value={p.id}>{p.razon_social}</option>)}
                  </select>
                </label>
                <label style={lbl}>Categoría de gasto *
                  <select style={inputStyle} value={form.categoria_gasto_id} onChange={e => setCampo("categoria_gasto_id", e.target.value)}>
                    <option value="">— Elegí categoría —</option>
                    {categorias.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
                  </select>
                </label>
                <label style={lbl}>Fecha *
                  <input type="date" style={inputStyle} value={form.fecha} onChange={e => setCampo("fecha", e.target.value)} />
                </label>
                <label style={lbl}>Descripción *
                  <textarea style={{ ...inputStyle, minHeight: 60, resize: "vertical" }} value={form.descripcion} onChange={e => setCampo("descripcion", e.target.value)} placeholder="Qué se compra / servicio" />
                </label>
                <label style={lbl}>Monto total *
                  <input type="number" min="0" step="0.01" style={inputStyle} value={form.monto_total} onChange={e => setCampo("monto_total", e.target.value)} placeholder="0.00" />
                </label>
                <label style={lbl}>Nota
                  <input style={inputStyle} value={form.nota} onChange={e => setCampo("nota", e.target.value)} placeholder="Opcional" />
                </label>
                <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                  <button style={{ flex: 1, padding: 10, borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", fontSize: 13, fontWeight: 600, cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardar}>{guardando ? "Guardando…" : "Guardar"}</button>
                  <button style={{ padding: "10px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", fontSize: 13, cursor: "pointer" }} onClick={() => setModal(null)}>Cancelar</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ─── COMPRAS — FACTURAS DE PROVEEDOR (Entrega 3) ──────────────────────
    // Admin + superadmin. Factura con estado_pago='pendiente' = cuenta por pagar.
    // Se carga desde orden aprobada (la pasa a 'recibida') o suelta.
    const FC_ESTADO_BADGE = {
      pendiente: { label: "Pendiente", bg: "#fef3c7", color: "#b45309" },
      pagada:    { label: "Pagada",    bg: "#eafaf1", color: "#2a7a4b" },
      anulada:   { label: "Anulada",   bg: "#f3f4f6", color: "#c0392b" },
    };
    const FC_ALICUOTAS = [21, 10.5, 27, 5, 2.5, 0];
    const FC_CLASES = ["Factura", "Nota de Crédito", "Nota de Débito"];
    const FC_LETRAS = ["A", "B", "C"];
    // tipo_comprobante se arma "Clase Letra" (ej "Nota de Crédito A"). Helpers de presentación:
    // El tipo se guarda CON tilde ("Nota de Crédito A"): comparar siempre sin tildes (misma regla que el backend).
    const tipoNorm = (tipo) => String(tipo || "").normalize("NFD").replace(/\p{M}/gu, "").toUpperCase();
    const esNC = (tipo) => tipoNorm(tipo).includes("NOTA DE CREDITO");
    const esND = (tipo) => tipoNorm(tipo).includes("NOTA DE DEBITO");
    const claseBadge = (tipo) => esNC(tipo) ? { t: "N. Crédito", bg: "#fdecea", c: "#c0392b" }
      : esND(tipo) ? { t: "N. Débito", bg: "#dbeafe", c: "#1d4ed8" } : null;
    const FC_FORM_VACIO = {
      proveedor_id: "", categoria_gasto_id: "", orden_compra_id: "",
      clase: "Factura", letra: "A", factura_asociada_id: "",
      punto_venta: "", numero_comprobante: "", cae: "", fecha: "", fecha_contable: "",
      neto_105: "", iva_105: "", neto_21: "", iva_21: "", neto_27: "", iva_27: "",
      percep_iva: "", percep_iibb_bsas: "", percep_iibb_caba: "",
      neto_no_gravado: "", exentas: "", otros_tributos: "", total: "",
    };

    function VistaFacturasCompra({ usuario, onVolver }) {
      const hoyStr = (() => { const h = new Date(); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}-${String(h.getDate()).padStart(2, "0")}`; })();
      const [facturas, setFacturas] = useState([]);
      const [proveedores, setProveedores] = useState([]);
      const [categorias, setCategorias] = useState([]);
      const [ordenesAprob, setOrdenesAprob] = useState([]);
      const [loading, setLoading] = useState(true);
      const [filtroEstado, setFiltroEstado] = useState("");
      const [filtroProveedor, setFiltroProveedor] = useState("");
      const [filtroCategoria, setFiltroCategoria] = useState("");   // "" | id | "sin"
      const [editCategoria, setEditCategoria] = useState(null);     // id de la factura con el select de categoría abierto
      const [busqueda, setBusqueda] = useState("");
      const [modal, setModal] = useState(null);          // null | "nuevo" | "editar"
      const [modoCarga, setModoCarga] = useState("suelta"); // "orden" | "suelta"
      const [editandoId, setEditandoId] = useState(null);
      const [copiaDe, setCopiaDe] = useState(null);         // "Factura A 0001-00001234" si el alta es un duplicado
      const numeroRef = useRef(null);
      const [form, setForm] = useState(FC_FORM_VACIO);
      const [facturasProv, setFacturasProv] = useState([]);   // facturas del proveedor elegido (para "factura asociada" de NC/ND)
      const [guardando, setGuardando] = useState(false);
      const [mensaje, setMensaje] = useState(null);
      // Pago (Entrega 4)
      const [pagando, setPagando] = useState(null);        // factura en pago | null
      const [pagoOrigen, setPagoOrigen] = useState("externo"); // "externo" | "caja" | "cuenta"
      const [pagoCaja, setPagoCaja] = useState("");
      const [pagoCuenta, setPagoCuenta] = useState("");
      const [cuentasPago, setCuentasPago] = useState([]);   // cuentas de tesorería activas (id, nombre, tipo)
      const [pagoMedio, setPagoMedio] = useState("Efectivo");
      const [pagoFecha, setPagoFecha] = useState("");
      // Cajas reales para pagar desde caja: Administración solo si es superadmin (= criterio localesPermitidos).
      const CAJAS_PAGO = ["A. Thomas", "French", "Administración", "Fondo Fijo A. Thomas", "Fondo Fijo French"]
        .filter(c => c !== "Administración" || usuario.rol === "superadmin");

      const money = (n) => "$" + Number(n || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const num = (x) => Number(x) || 0;
      // Total calculado en vivo (mismo criterio que el backend): todos los netos + todos los IVAs +
      // percepciones + no gravado + exentas + otros.
      const totalCalc = num(form.neto_105) + num(form.neto_21) + num(form.neto_27) +
        num(form.iva_105) + num(form.iva_21) + num(form.iva_27) +
        num(form.neto_no_gravado) + num(form.exentas) + num(form.otros_tributos) +
        num(form.percep_iva) + num(form.percep_iibb_bsas) + num(form.percep_iibb_caba);
      const cuadra = Math.abs(totalCalc - num(form.total)) <= 1;

      async function cargar() {
        setLoading(true);
        try {
          const params = {};
          if (filtroEstado) params.estado_pago = filtroEstado;
          if (filtroProveedor) params.proveedor = filtroProveedor;
          if (filtroCategoria) params.categoria = filtroCategoria;
          if (busqueda.trim()) params.q = busqueda.trim();
          const res = await axios.get(`${API}/api/compras/facturas`, { params });
          setFacturas(res.data);
        } catch (err) { setMensaje({ texto: err.response?.data?.error || "Error cargando facturas", tipo: "error" }); }
        setLoading(false);
      }
      async function cargarCombos() {
        try {
          const [rp, rc, ro] = await Promise.all([
            axios.get(`${API}/api/compras/proveedores`),
            axios.get(`${API}/api/compras/categorias`),
            axios.get(`${API}/api/compras/ordenes-aprobadas`),
          ]);
          setProveedores(rp.data); setCategorias(rc.data); setOrdenesAprob(ro.data);
        } catch (err) { /* combos vacíos → el form lo avisa */ }
      }
      useEffect(() => { cargarCombos(); }, []);
      useEffect(() => { axios.get(`${API}/api/tesoreria/cuentas-activas`).then(r => setCuentasPago(r.data)).catch(() => {}); }, []);
      useEffect(() => { const t = setTimeout(cargar, busqueda ? 300 : 0); return () => clearTimeout(t); }, [filtroEstado, filtroProveedor, filtroCategoria, busqueda]);
      // Clasificar desde el listado (cualquier estado, también pagadas): solo cambia la categoría. La fila se actualiza en el lugar.
      async function cambiarCategoria(fac, v) {
        setEditCategoria(null);
        if (!v || String(fac.categoria_gasto_id || "") === v) return;
        try {
          const r = await axios.patch(`${API}/api/compras/facturas/${fac.id}/categoria`, { categoria_gasto_id: Number(v), usuario: usuario.nombre_completo });
          setFacturas(fs => fs.map(f => f.id === fac.id ? { ...f, categoria_gasto_id: r.data.categoria_gasto_id, categoria_nombre: r.data.categoria_nombre } : f));
          mostrarMensaje(`Categoría: ${r.data.categoria_nombre}`);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando la categoría", "error"); }
      }
      // Facturas del proveedor elegido, solo cuando el modal está abierto y la clase es NC/ND
      // (para el select "factura asociada"). Se excluyen NC/ND de la lista (se asocia a una FACTURA).
      useEffect(() => {
        if (!modal || form.clase === "Factura" || !form.proveedor_id) { setFacturasProv([]); return; }
        let cancel = false;
        axios.get(`${API}/api/compras/facturas`, { params: { proveedor: form.proveedor_id } })
          // Solo FACTURAS no anuladas, y nunca el propio comprobante que se está editando.
          .then(r => { if (!cancel) setFacturasProv((r.data || []).filter(f => !esNC(f.tipo_comprobante) && !esND(f.tipo_comprobante) && f.estado_pago !== "anulada" && f.id !== editandoId)); })
          .catch(() => { if (!cancel) setFacturasProv([]); });
        return () => { cancel = true; };
      }, [modal, form.clase, form.proveedor_id, editandoId]);
      // Cambiar el proveedor invalida la factura asociada (es del proveedor anterior): se limpia con aviso.
      function cambiarProveedor(v) {
        if (form.factura_asociada_id) mostrarMensaje("Cambiaste el proveedor: la factura asociada se quitó (era del proveedor anterior).", "error");
        setForm(f => ({ ...f, proveedor_id: v, factura_asociada_id: "" }));
      }
      // NC/ND: al elegir la factura asociada, si todavía no hay categoría se precarga la de esa factura (editable).
      function elegirAsociada(v) {
        const fa = facturasProv.find(f => String(f.id) === String(v));
        const catFa = fa?.categoria_gasto_id && categorias.some(c => c.id === fa.categoria_gasto_id) ? String(fa.categoria_gasto_id) : "";
        setForm(f => ({ ...f, factura_asociada_id: v, categoria_gasto_id: f.categoria_gasto_id || catFa }));
      }

      // Cada mensaje cancela el borrado del anterior (si no, un timer viejo borra antes de tiempo el mensaje nuevo, ej. un 409).
      const timerMensaje = useRef(null);
      function mostrarMensaje(texto, tipo = "ok") { clearTimeout(timerMensaje.current); setMensaje({ texto, tipo }); timerMensaje.current = setTimeout(() => setMensaje(null), 3000); }
      const setCampo = (k, v) => setForm(f => ({ ...f, [k]: v }));
      // Fecha de contabilización: se sugiere sola al cambiar la fecha (editable). Regla: si la factura es de un
      // mes anterior al actual → HOY; si es del mes actual (o futuro) → igual a la fecha.
      const sugerirFC = (fecha) => (fecha && fecha.slice(0, 7) < hoyStr.slice(0, 7)) ? hoyStr : fecha;
      const setFecha = (v) => setForm(f => ({ ...f, fecha: v, fecha_contable: sugerirFC(v) }));
      // Al cambiar el neto de una alícuota, pre-calcula su IVA (neto × alícuota/100), editable después.
      function setNetoAlic(netoKey, ivaKey, alic, v) {
        const iva = Math.round(num(v) * alic / 100 * 100) / 100;
        setForm(f => ({ ...f, [netoKey]: v, [ivaKey]: String(iva) }));
      }

      function abrirSuelta() { setForm({ ...FC_FORM_VACIO, fecha: hoyStr, fecha_contable: hoyStr }); setModoCarga("suelta"); setEditandoId(null); setCopiaDe(null); setModal("nuevo"); }
      function abrirDesdeOrden() { setForm({ ...FC_FORM_VACIO, fecha: hoyStr, fecha_contable: hoyStr }); setModoCarga("orden"); setEditandoId(null); setCopiaDe(null); setModal("nuevo"); }
      function elegirOrden(ordenId) {
        const o = ordenesAprob.find(x => String(x.id) === String(ordenId));
        setForm(f => ({ ...f, orden_compra_id: ordenId, proveedor_id: o ? String(o.proveedor_id) : "", categoria_gasto_id: o?.categoria_gasto_id ? String(o.categoria_gasto_id) : "" }));
      }
      // Form precargado con un comprobante existente (lo usan Editar y Duplicar).
      function formDesdeFactura(fac) {
        const clase = esNC(fac.tipo_comprobante) ? "Nota de Crédito" : esND(fac.tipo_comprobante) ? "Nota de Débito" : "Factura";
        const letra = (String(fac.tipo_comprobante || "").trim().slice(-1) || "A").toUpperCase();
        return {
          proveedor_id: String(fac.proveedor_id || ""), categoria_gasto_id: String(fac.categoria_gasto_id || ""),
          orden_compra_id: fac.orden_compra_id ? String(fac.orden_compra_id) : "",
          clase, letra: FC_LETRAS.includes(letra) ? letra : "A", factura_asociada_id: fac.factura_asociada_id ? String(fac.factura_asociada_id) : "",
          punto_venta: fac.punto_venta || "",
          numero_comprobante: fac.numero_comprobante || "", cae: fac.cae || "", fecha: fac.fecha || hoyStr, fecha_contable: fac.fecha_contable || fac.fecha || hoyStr,
          // Multi-alícuota: las viejas migradas traen sus datos en neto_21/iva_21 o neto_105/iva_105.
          neto_105: fac.neto_105 ? String(fac.neto_105) : "", iva_105: fac.iva_105 ? String(fac.iva_105) : "",
          neto_21: fac.neto_21 ? String(fac.neto_21) : "", iva_21: fac.iva_21 ? String(fac.iva_21) : "",
          neto_27: fac.neto_27 ? String(fac.neto_27) : "", iva_27: fac.iva_27 ? String(fac.iva_27) : "",
          percep_iva: String(fac.percep_iva ?? ""), percep_iibb_bsas: String(fac.percep_iibb_bsas ?? ""), percep_iibb_caba: String(fac.percep_iibb_caba ?? ""),
          neto_no_gravado: String(fac.neto_no_gravado ?? ""), exentas: String(fac.exentas ?? ""), otros_tributos: String(fac.otros_tributos ?? ""), total: String(fac.total ?? ""),
        };
      }
      function abrirEditar(fac) {
        setForm(formDesdeFactura(fac));
        setModoCarga(fac.orden_compra_id ? "orden" : "suelta"); setEditandoId(fac.id); setCopiaDe(null); setModal("editar");
      }
      // Duplicar: abre el ALTA (no la edición) con los datos del comprobante. Se resetea lo que identifica a ese
      // comprobante: número, CAE, fecha (hoy) y fecha contable (regla actual), factura asociada y orden de compra
      // (la orden ya quedó recibida). Pagos/anulación/auditoría no viajan: el alta nace pendiente. Nada se guarda hasta "Guardar".
      function abrirDuplicar(fac) {
        const base = formDesdeFactura(fac);
        const avisos = [];
        if (!proveedores.some(p => String(p.id) === base.proveedor_id)) { avisos.push("el proveedor ya no está activo, elegí otro"); base.proveedor_id = ""; }
        if (base.categoria_gasto_id && !categorias.some(c => String(c.id) === base.categoria_gasto_id)) { avisos.push("la categoría ya no está activa, elegí otra"); base.categoria_gasto_id = ""; }
        setForm({ ...base, numero_comprobante: "", cae: "", fecha: hoyStr, fecha_contable: sugerirFC(hoyStr), factura_asociada_id: "", orden_compra_id: "" });
        setModoCarga("suelta"); setEditandoId(null);
        setCopiaDe(`${fac.tipo_comprobante} ${fac.punto_venta ? `${fac.punto_venta}-` : ""}${fac.numero_comprobante}`);
        setModal("nuevo");
        if (avisos.length) mostrarMensaje(`Copia: ${avisos.join("; ")}.`, "error");
      }
      // Al abrir una copia, el foco va al número (lo único que hay que completar sí o sí).
      useEffect(() => { if (modal === "nuevo" && copiaDe) setTimeout(() => numeroRef.current?.focus(), 0); }, [modal, copiaDe]);

      async function guardar() {
        if (!form.proveedor_id) { mostrarMensaje("Elegí un proveedor", "error"); return; }
        // Categoría obligatoria: vacía solo si se puede heredar (orden / factura asociada); si no hay de dónde, el backend da 400.
        if (!form.categoria_gasto_id && !form.orden_compra_id && !(form.clase !== "Factura" && form.factura_asociada_id)) { mostrarMensaje("Elegí una categoría de gasto", "error"); return; }
        if (!form.numero_comprobante.trim()) { mostrarMensaje("El número de comprobante es obligatorio", "error"); return; }
        if (!(num(form.total) > 0)) { mostrarMensaje("El total debe ser mayor a 0", "error"); return; }
        if (!cuadra) { mostrarMensaje(`El total no coincide: cargado ${money(form.total)}, calculado ${money(totalCalc)}`, "error"); return; }
        setGuardando(true);
        const payload = {
          // Categoría vacía → el backend la hereda de la orden o de la factura asociada.
          proveedor_id: Number(form.proveedor_id), categoria_gasto_id: form.categoria_gasto_id ? Number(form.categoria_gasto_id) : null,
          orden_compra_id: modoCarga === "orden" && form.orden_compra_id ? Number(form.orden_compra_id) : null,
          tipo_comprobante: `${form.clase} ${form.letra}`,   // ej "Nota de Crédito A"
          factura_asociada_id: form.clase !== "Factura" && form.factura_asociada_id ? Number(form.factura_asociada_id) : null,
          punto_venta: form.punto_venta, numero_comprobante: form.numero_comprobante,
          cae: form.cae, fecha: form.fecha, fecha_contable: form.fecha_contable || form.fecha,
          neto_105: num(form.neto_105), iva_105: num(form.iva_105),
          neto_21: num(form.neto_21), iva_21: num(form.iva_21),
          neto_27: num(form.neto_27), iva_27: num(form.iva_27),
          percep_iva: num(form.percep_iva),
          percep_iibb_bsas: num(form.percep_iibb_bsas), percep_iibb_caba: num(form.percep_iibb_caba),
          neto_no_gravado: num(form.neto_no_gravado), exentas: num(form.exentas), otros_tributos: num(form.otros_tributos),
          total: num(form.total), usuario: usuario.nombre_completo,
        };
        try {
          let avisos = [];
          if (modal === "editar") { const r = await axios.patch(`${API}/api/compras/facturas/${editandoId}`, payload); avisos = r.data?.avisos || []; }
          else await axios.post(`${API}/api/compras/facturas`, payload);
          // Refresco sin recargar la página: lista (y sus totales/signos) + órdenes. Cuenta corriente y libro
          // leen siempre de facturas_compra, así que al abrirlos ya muestran lo editado.
          await cargar(); await cargarCombos();
          setModal(null); setForm(FC_FORM_VACIO); setEditandoId(null); setCopiaDe(null);
          const ok = modal === "editar" ? `${form.clase} actualizada` : `${form.clase} cargada`;
          if (avisos.length) { setMensaje({ texto: `${ok}. ${avisos.join(" ")}`, tipo: "ok" }); setTimeout(() => setMensaje(null), 7000); }
          else mostrarMensaje(ok);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error guardando", "error"); }
        setGuardando(false);
      }
      async function anular(fac) {
        const motivo = window.prompt(`Motivo de anulación de la factura ${fac.tipo_comprobante} ${fac.numero_comprobante} (${money(fac.total)}):`);
        if (motivo === null) return;
        if (!motivo.trim()) { mostrarMensaje("El motivo es obligatorio", "error"); return; }
        try { await axios.post(`${API}/api/compras/facturas/${fac.id}/anular`, { motivo, usuario: usuario.nombre_completo }); await cargar(); mostrarMensaje("Factura anulada"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error anulando", "error"); }
      }
      // El origen arranca SIEMPRE en "Externo". Con "Cuenta", el medio pasa a "Transferencia" (editable).
      function abrirPago(fac) { setPagando(fac); setPagoOrigen("externo"); setPagoCaja(""); setPagoCuenta(""); setPagoMedio("Efectivo"); setPagoFecha(hoyStr); }
      function cambiarOrigenPago(o) { setPagoOrigen(o); if (o === "cuenta") setPagoMedio("Transferencia"); }
      const nombreCuentaPago = (id) => (cuentasPago.find(c => String(c.id) === String(id)) || {}).nombre || "…";
      async function confirmarPago() {
        if (!pagando) return;
        if (!pagoMedio.trim()) { mostrarMensaje("Indicá el medio de pago", "error"); return; }
        if (pagoOrigen === "caja" && !pagoCaja) { mostrarMensaje("Elegí la caja de origen", "error"); return; }
        if (pagoOrigen === "cuenta" && !pagoCuenta) { mostrarMensaje("Elegí la cuenta de origen", "error"); return; }
        const origenTxt = pagoOrigen === "caja" ? `caja ${pagoCaja}` : pagoOrigen === "cuenta" ? `la cuenta ${nombreCuentaPago(pagoCuenta)}` : "externo (no toca caja)";
        if (!window.confirm(`Pagar ${money(pagando.total)} a ${pagando.proveedor_razon_social} desde ${origenTxt}. ¿Confirmás?`)) return;
        setGuardando(true);
        try {
          await axios.post(`${API}/api/compras/facturas/${pagando.id}/pagar`, {
            medioPago: pagoMedio.trim(),
            cajaOrigen: pagoOrigen === "caja" ? pagoCaja : null,
            cuentaId: pagoOrigen === "cuenta" ? Number(pagoCuenta) : null,
            fechaPago: pagoFecha,
          });
          setPagando(null);
          await cargar();
          mostrarMensaje("Pago registrado");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error registrando el pago", "error"); }
        setGuardando(false);
      }

      const inputStyle = { width: "100%", boxSizing: "border-box", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", marginTop: 4 };
      const lbl = { fontSize: 12, color: "#555", fontWeight: 600, display: "block", marginBottom: 10 };
      const filtroSel = { fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff" };
      const numLbl = { fontSize: 11, color: "#666", fontWeight: 600, display: "block" };
      const numInput = { width: "100%", boxSizing: "border-box", fontSize: 13, padding: "6px 8px", borderRadius: 6, border: "1px solid #ddd", marginTop: 2 };

      return (
        <div style={{ padding: 24, maxWidth: 1000, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>🧾 Facturas de compra</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #7c3aed", background: "#fff", color: "#7c3aed", cursor: "pointer" }} onClick={abrirDesdeOrden}>+ Desde orden</button>
              <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={abrirSuelta}>+ Factura suelta</button>
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
            </div>
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 12, marginBottom: 16, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <input style={{ fontSize: 13, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", flex: "1 1 240px", minWidth: 200 }} placeholder="Buscar por nº de comprobante, razón social o CUIT…" value={busqueda} onChange={e => setBusqueda(e.target.value)} />
            <span style={{ fontSize: 12, fontWeight: 600, color: "#555" }}>Estado:</span>
            <select style={filtroSel} value={filtroEstado} onChange={e => setFiltroEstado(e.target.value)}>
              <option value="">Todas</option>
              <option value="pendiente">Pendientes (a pagar)</option>
              <option value="pagada">Pagadas</option>
              <option value="anulada">Anuladas</option>
            </select>
            <span style={{ fontSize: 12, fontWeight: 600, color: "#555" }}>Proveedor:</span>
            <select style={filtroSel} value={filtroProveedor} onChange={e => setFiltroProveedor(e.target.value)}>
              <option value="">Todos</option>
              {proveedores.map(p => <option key={p.id} value={p.id}>{p.razon_social}</option>)}
            </select>
            <span style={{ fontSize: 12, fontWeight: 600, color: "#555" }}>Categoría:</span>
            <select style={filtroSel} value={filtroCategoria} onChange={e => setFiltroCategoria(e.target.value)}>
              <option value="">Todas</option>
              {categorias.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
              <option value="sin">Sin categoría</option>
            </select>
            {busqueda && <button style={{ fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #c0392b", background: "#fff", color: "#c0392b", cursor: "pointer" }} onClick={() => setBusqueda("")}>✕</button>}
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje.texto}</div>}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 8 }}>
            {loading ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>Cargando…</div>
              : facturas.length === 0 ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>No hay facturas para el filtro elegido.</div>
              : facturas.map(fac => {
                const badge = FC_ESTADO_BADGE[fac.estado_pago] || { label: fac.estado_pago, bg: "#eee", color: "#333" };
                const clB = claseBadge(fac.tipo_comprobante);   // NC/ND (null si es Factura)
                const nc = esNC(fac.tipo_comprobante);
                return (
                  <div key={fac.id} style={{ padding: "12px", borderBottom: "1px solid #f5f5f5" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 14, fontWeight: 600, color: "#333", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          {fac.proveedor_razon_social || "— proveedor —"}
                          {clB && <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 10, background: clB.bg, color: clB.c }}>{clB.t}</span>}
                          <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 10, background: badge.bg, color: badge.color }}>{badge.label}</span>
                          {fac.orden_compra_id && <span style={{ fontSize: 10, fontWeight: 600, padding: "2px 7px", borderRadius: 10, background: "#ede9fe", color: "#7c3aed" }}>Orden #{fac.orden_compra_id}</span>}
                          {editCategoria === fac.id ? (
                            <select autoFocus style={{ fontSize: 11, padding: "2px 6px", borderRadius: 6, border: "1px solid #ddd" }} value={String(fac.categoria_gasto_id || "")}
                              onChange={e => cambiarCategoria(fac, e.target.value)} onBlur={() => setEditCategoria(null)}>
                              {/* "Sin categoría" solo como estado actual de una vieja: no se puede volver a NULL. */}
                              {!fac.categoria_gasto_id && <option value="" disabled>Sin categoría</option>}
                              {/* La actual aunque ya no esté activa, para que el select la muestre. */}
                              {fac.categoria_gasto_id && !categorias.some(c => c.id === fac.categoria_gasto_id) && <option value={fac.categoria_gasto_id} disabled>{fac.categoria_nombre}</option>}
                              {categorias.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
                            </select>
                          ) : (
                            <button title="Cambiar la categoría de gasto" onClick={() => setEditCategoria(fac.id)}
                              style={{ fontSize: 10, fontWeight: 600, padding: "2px 8px", borderRadius: 10, cursor: "pointer", border: fac.categoria_nombre ? "1px solid #e5e7eb" : "1px dashed #b45309", background: fac.categoria_nombre ? "#f9fafb" : "#fef3c7", color: fac.categoria_nombre ? "#555" : "#b45309" }}>
                              {fac.categoria_nombre || "Sin categoría"} ✎
                            </button>
                          )}
                        </div>
                        <div style={{ fontSize: 12, color: "#888", marginTop: 2 }}>
                          {fac.tipo_comprobante} {fac.punto_venta ? `${fac.punto_venta}-` : ""}{fac.numero_comprobante} · {fac.fecha}{fac.fecha_contable && fac.fecha_contable !== fac.fecha ? ` · contab. ${fac.fecha_contable}` : ""}{fac.proveedor_cuit ? ` · CUIT ${fac.proveedor_cuit}` : ""}
                        </div>
                        <div style={{ fontSize: 12, color: "#444", marginTop: 3 }}>
                          Neto {money(fac.neto_gravado)} · IVA {money(fac.iva)}
                          {(num(fac.percep_iva) + num(fac.percep_iibb_bsas) + num(fac.percep_iibb_caba)) > 0 ? ` · Percep. ${money(num(fac.percep_iva) + num(fac.percep_iibb_bsas) + num(fac.percep_iibb_caba))}` : ""}
                        </div>
                        {fac.estado_pago === "anulada" && fac.motivo_anulacion && <div style={{ fontSize: 11, color: "#c0392b", marginTop: 3 }}>Anulada: {fac.motivo_anulacion}</div>}
                      </div>
                      <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <div style={{ fontSize: 15, fontWeight: 700, color: nc ? "#c0392b" : "#333", marginBottom: 6 }}>{nc ? "−" : ""}{money(fac.total)}</div>
                        <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                          {fac.estado_pago === "pendiente" && (
                            <>
                              {!nc && <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #2a7a4b", background: "#eafaf1", color: "#2a7a4b", cursor: "pointer", fontWeight: 600 }} onClick={() => abrirPago(fac)}>💵 Registrar pago</button>}
                              <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #7c3aed", background: "#fff", color: "#7c3aed", cursor: "pointer" }} onClick={() => abrirEditar(fac)}>✎ Editar</button>
                              <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => anular(fac)}>✕ Anular</button>
                            </>
                          )}
                          {fac.estado_pago === "pagada" && (
                            <span style={{ fontSize: 11, color: "#2a7a4b" }}>{fac.fecha_pago || ""}{fac.caja_origen ? ` · ${fac.caja_origen}` : fac.pago_cuenta ? ` · ${fac.pago_cuenta}` : " · externo"}{fac.medio_pago ? ` · ${fac.medio_pago}` : ""}</span>
                          )}
                          <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#555", cursor: "pointer" }} title="Abre una factura nueva con estos datos (sin número ni fecha)" onClick={() => abrirDuplicar(fac)}>⧉ Duplicar</button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
          </div>

          {modal && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 16 }} onClick={() => setModal(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: 560, maxWidth: "100%", maxHeight: "92vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 16 }}>
                  {modal === "editar" ? `Editar ${form.clase === "Factura" ? "factura" : form.clase.toLowerCase()}` : copiaDe ? `Nueva factura (copia de ${copiaDe})` : modoCarga === "orden" ? "Cargar factura desde orden" : "Nueva factura suelta"}
                </div>
                {/* Mensajes visibles DENTRO del modal (antes quedaban detrás del overlay: errores de guardado, 409, avisos). */}
                {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 10, fontSize: 12, marginBottom: 12 }}>{mensaje.texto}</div>}

                {modoCarga === "orden" && modal === "nuevo" && (
                  <label style={lbl}>Orden aprobada *
                    <select style={inputStyle} value={form.orden_compra_id} onChange={e => elegirOrden(e.target.value)}>
                      <option value="">— Elegí una orden —</option>
                      {ordenesAprob.map(o => <option key={o.id} value={o.id}>#{o.id} · {o.proveedor_nombre} · {o.fecha} · {money(o.monto_total)}</option>)}
                    </select>
                  </label>
                )}

                <label style={lbl}>Proveedor *
                  <select style={inputStyle} value={form.proveedor_id} disabled={!!form.orden_compra_id} onChange={e => cambiarProveedor(e.target.value)}>
                    <option value="">— Elegí proveedor —</option>
                    {proveedores.map(p => <option key={p.id} value={p.id}>{p.razon_social}</option>)}
                  </select>
                  {modal === "editar" && form.orden_compra_id && <span style={{ display: "block", marginTop: 4, fontSize: 11, color: "#888", fontWeight: 400 }}>Viene de la orden #{form.orden_compra_id}: el proveedor no se puede cambiar.</span>}
                </label>
                <label style={lbl}>Categoría de gasto *
                  <select style={inputStyle} value={form.categoria_gasto_id} onChange={e => setCampo("categoria_gasto_id", e.target.value)}>
                    {/* Vacía no se elige: "Sin categoría" solo se ve al editar una vieja con NULL. */}
                    <option value="" disabled>{modal === "editar" ? "Sin categoría" : "— Elegí categoría —"}</option>
                    {categorias.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
                  </select>
                  {!form.categoria_gasto_id && (form.orden_compra_id || (form.clase !== "Factura" && form.factura_asociada_id)) && (
                    <span style={{ display: "block", marginTop: 4, fontSize: 11, color: "#888", fontWeight: 400 }}>Sin elegir: se toma la de {form.orden_compra_id ? "la orden" : "la factura asociada"}.</span>
                  )}
                </label>

                <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 8 }}>
                  <label style={lbl}>Clase *
                    <select style={inputStyle} value={form.clase} onChange={e => setCampo("clase", e.target.value)}>
                      {FC_CLASES.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </label>
                  <label style={lbl}>Letra *
                    <select style={inputStyle} value={form.letra} onChange={e => setCampo("letra", e.target.value)}>
                      {FC_LETRAS.map(l => <option key={l} value={l}>{l}</option>)}
                    </select>
                  </label>
                </div>
                {form.clase !== "Factura" && (
                  <label style={lbl}>Factura asociada (opcional)
                    <select style={inputStyle} value={form.factura_asociada_id} onChange={e => elegirAsociada(e.target.value)}>
                      <option value="">— Sin asociar —</option>
                      {facturasProv.map(f => <option key={f.id} value={f.id}>{f.tipo_comprobante} {f.punto_venta ? `${f.punto_venta}-` : ""}{f.numero_comprobante} · {money(f.total)}</option>)}
                    </select>
                  </label>
                )}
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <label style={lbl}>Punto de venta
                    <input style={inputStyle} value={form.punto_venta} onChange={e => setCampo("punto_venta", e.target.value)} placeholder="0001" />
                  </label>
                  <label style={lbl}>Número *
                    <input ref={numeroRef} style={inputStyle} value={form.numero_comprobante} onChange={e => setCampo("numero_comprobante", e.target.value)} placeholder="00001234" />
                  </label>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <label style={lbl}>Fecha *
                    <input type="date" style={inputStyle} value={form.fecha} onChange={e => setFecha(e.target.value)} />
                  </label>
                  <label style={lbl}>CAE
                    <input style={inputStyle} value={form.cae} onChange={e => setCampo("cae", e.target.value)} placeholder="Opcional" />
                  </label>
                </div>
                <label style={lbl}>Fecha de contabilización
                  <input type="date" style={inputStyle} value={form.fecha_contable} onChange={e => setCampo("fecha_contable", e.target.value)} min={form.fecha || undefined} />
                  {form.fecha_contable && form.fecha && form.fecha_contable.slice(0, 7) !== form.fecha.slice(0, 7) && (
                    <span style={{ display: "block", marginTop: 4, fontSize: 11, color: "#b45309", fontWeight: 400 }}>Se imputa a {form.fecha_contable.slice(5, 7)}/{form.fecha_contable.slice(0, 4)} (distinto del mes de la factura).</span>
                  )}
                </label>

                <div style={{ borderTop: "1px solid #eee", margin: "6px 0 8px" }} />
                <div style={{ fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>IVA por alícuota (cargá solo las que tenga)</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 10 }}>
                  <label style={numLbl}>Neto 10,5%
                    <input type="number" step="0.01" style={numInput} value={form.neto_105} onChange={e => setNetoAlic("neto_105", "iva_105", 10.5, e.target.value)} placeholder="0.00" />
                  </label>
                  <label style={numLbl}>IVA 10,5% (editable)
                    <input type="number" step="0.01" style={numInput} value={form.iva_105} onChange={e => setCampo("iva_105", e.target.value)} placeholder="0.00" />
                  </label>
                  <label style={numLbl}>Neto 21%
                    <input type="number" step="0.01" style={numInput} value={form.neto_21} onChange={e => setNetoAlic("neto_21", "iva_21", 21, e.target.value)} placeholder="0.00" />
                  </label>
                  <label style={numLbl}>IVA 21% (editable)
                    <input type="number" step="0.01" style={numInput} value={form.iva_21} onChange={e => setCampo("iva_21", e.target.value)} placeholder="0.00" />
                  </label>
                  <label style={numLbl}>Neto 27%
                    <input type="number" step="0.01" style={numInput} value={form.neto_27} onChange={e => setNetoAlic("neto_27", "iva_27", 27, e.target.value)} placeholder="0.00" />
                  </label>
                  <label style={numLbl}>IVA 27% (editable)
                    <input type="number" step="0.01" style={numInput} value={form.iva_27} onChange={e => setCampo("iva_27", e.target.value)} placeholder="0.00" />
                  </label>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10, marginBottom: 10 }}>
                  <label style={numLbl}>Percep. IVA
                    <input type="number" step="0.01" style={numInput} value={form.percep_iva} onChange={e => setCampo("percep_iva", e.target.value)} placeholder="0" />
                  </label>
                  <label style={numLbl}>Percep. IIBB Bs.As.
                    <input type="number" step="0.01" style={numInput} value={form.percep_iibb_bsas} onChange={e => setCampo("percep_iibb_bsas", e.target.value)} placeholder="0" />
                  </label>
                  <label style={numLbl}>Percep. IIBB CABA
                    <input type="number" step="0.01" style={numInput} value={form.percep_iibb_caba} onChange={e => setCampo("percep_iibb_caba", e.target.value)} placeholder="0" />
                  </label>
                  <label style={numLbl}>Neto no gravado
                    <input type="number" step="0.01" style={numInput} value={form.neto_no_gravado} onChange={e => setCampo("neto_no_gravado", e.target.value)} placeholder="0" />
                  </label>
                  <label style={numLbl}>Exentas
                    <input type="number" step="0.01" style={numInput} value={form.exentas} onChange={e => setCampo("exentas", e.target.value)} placeholder="0" />
                  </label>
                  <label style={numLbl}>Otros tributos
                    <input type="number" step="0.01" style={numInput} value={form.otros_tributos} onChange={e => setCampo("otros_tributos", e.target.value)} placeholder="0" />
                  </label>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12 }}>
                  <label style={{ ...numLbl, flex: 1 }}>Total factura *
                    <input type="number" step="0.01" style={{ ...numInput, fontWeight: 700 }} value={form.total} onChange={e => setCampo("total", e.target.value)} placeholder="0.00" />
                  </label>
                  <div style={{ fontSize: 12, textAlign: "right", flex: 1 }}>
                    <div style={{ color: "#888" }}>Calculado</div>
                    <div style={{ fontWeight: 700, fontSize: 15, color: cuadra ? "#2a7a4b" : "#c0392b" }}>{money(totalCalc)} {cuadra ? "✓" : "✗ no coincide"}</div>
                  </div>
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button style={{ flex: 1, padding: 10, borderRadius: 8, border: "none", background: (guardando || !cuadra) ? "#ccc" : "#F68B32", color: "#fff", fontSize: 13, fontWeight: 600, cursor: (guardando || !cuadra) ? "default" : "pointer" }} disabled={guardando || !cuadra} onClick={guardar}>{guardando ? "Guardando…" : modal === "editar" ? "Guardar cambios" : "Guardar factura"}</button>
                  <button style={{ padding: "10px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", fontSize: 13, cursor: "pointer" }} onClick={() => setModal(null)}>Cancelar</button>
                </div>
              </div>
            </div>
          )}

          {pagando && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 16 }} onClick={() => setPagando(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: 420, maxWidth: "100%" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 6 }}>💵 Registrar pago</div>
                <div style={{ fontSize: 13, color: "#555", marginBottom: 16 }}>{pagando.proveedor_razon_social} · {pagando.tipo_comprobante} {pagando.numero_comprobante} · <b>{money(pagando.total)}</b></div>
                <label style={lbl}>Origen de la plata
                  <select style={inputStyle} value={pagoOrigen} onChange={e => cambiarOrigenPago(e.target.value)}>
                    <option value="externo">Externo (no toca caja ni cuenta)</option>
                    <option value="caja">Sale de caja</option>
                    <option value="cuenta">Sale de una cuenta (banco / billetera)</option>
                  </select>
                </label>
                {pagoOrigen === "caja" && (
                  <label style={lbl}>Caja de origen *
                    <select style={inputStyle} value={pagoCaja} onChange={e => setPagoCaja(e.target.value)}>
                      <option value="">— Elegí caja —</option>
                      {CAJAS_PAGO.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </label>
                )}
                {pagoOrigen === "cuenta" && (
                  <label style={lbl}>Cuenta de origen *
                    <select style={inputStyle} value={pagoCuenta} onChange={e => setPagoCuenta(e.target.value)}>
                      <option value="">— Elegí cuenta —</option>
                      {cuentasPago.map(c => <option key={c.id} value={c.id}>{c.tipo === "banco" ? "🏦" : "📱"} {c.nombre}</option>)}
                    </select>
                    {cuentasPago.length === 0 && <span style={{ display: "block", fontSize: 11, color: "#999", fontWeight: 400, marginTop: 4 }}>No hay cuentas activas: se cargan en Administración → Tesorería.</span>}
                  </label>
                )}
                <label style={lbl}>Medio de pago *
                  <input style={inputStyle} value={pagoMedio} onChange={e => setPagoMedio(e.target.value)} placeholder="Efectivo / Transferencia / etc." />
                </label>
                <label style={lbl}>Fecha de pago
                  <input type="date" style={inputStyle} value={pagoFecha} onChange={e => setPagoFecha(e.target.value)} />
                </label>
                <div style={{ fontSize: 12, color: "#888", marginBottom: 12 }}>
                  Vas a pagar <b>{money(pagando.total)}</b> a {pagando.proveedor_razon_social} desde {pagoOrigen === "caja" ? `la caja ${pagoCaja || "…"} (salida con fecha de hoy)` : pagoOrigen === "cuenta" ? `la cuenta ${nombreCuentaPago(pagoCuenta)} (egreso con la fecha de pago)` : "un origen externo (no impacta caja ni cuenta)"}.
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button style={{ flex: 1, padding: 10, borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#2a7a4b", color: "#fff", fontSize: 13, fontWeight: 600, cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={confirmarPago}>{guardando ? "Registrando…" : "Confirmar pago"}</button>
                  <button style={{ padding: "10px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", fontSize: 13, cursor: "pointer" }} onClick={() => setPagando(null)}>Cancelar</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ─── COMPRAS — CUENTAS POR PAGAR / CUENTA CORRIENTE (Entrega 4) ────────
    // Admin + superadmin. Saldo por proveedor + detalle de sus facturas y pagos a cuenta.
    // Saldo negativo = a favor nuestro (pagos a cuenta / NC mayores a lo pendiente).
    function VistaCuentasPorPagar({ usuario, onVolver }) {
      const [data, setData] = useState(null);          // { proveedores, totalDeuda, totalAFavor }
      const [loading, setLoading] = useState(true);
      const [expandido, setExpandido] = useState(null); // proveedor_id abierto
      const [detalle, setDetalle] = useState({});        // proveedor_id → { facturas[], pagos[] (a cuenta) }
      const [mensaje, setMensaje] = useState(null);
      const [q, setQ] = useState("");
      const [soloConSaldo, setSoloConSaldo] = useState(false);
      const [exportando, setExportando] = useState(false);

      const money = (n) => "$" + Number(n || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const FC_BADGE = { pendiente: { t: "Pendiente", bg: "#fef3c7", c: "#b45309" }, pagada: { t: "Pagada", bg: "#eafaf1", c: "#2a7a4b" }, anulada: { t: "Anulada", bg: "#f3f4f6", c: "#c0392b" } };

      async function cargar() {
        setLoading(true);
        try { const res = await axios.get(`${API}/api/compras/cuenta-corriente`); setData(res.data); }
        catch (err) { setMensaje(err.response?.data?.error || "Error cargando cuentas por pagar"); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, []);

      async function toggle(provId) {
        if (expandido === provId) { setExpandido(null); return; }
        setExpandido(provId);
        if (!detalle[provId]) {
          try {
            const [rf, rp] = await Promise.all([
              axios.get(`${API}/api/compras/facturas`, { params: { proveedor: provId } }),
              axios.get(`${API}/api/compras/pagos`, { params: { proveedor: provId, tipo: "a_cuenta" } }),
            ]);
            setDetalle(prev => ({ ...prev, [provId]: { facturas: rf.data, pagos: rp.data.pagos } }));
          } catch (err) { /* silencioso; el header ya muestra los totales */ }
        }
      }
      // Movimientos del proveedor (facturas + pagos a cuenta), más reciente primero.
      const movimientosDe = (d) => [
        ...d.facturas.map(f => ({ clase: "factura", fecha: f.fecha, f })),
        ...d.pagos.map(p => ({ clase: "a_cuenta", fecha: p.fecha, p })),
      ].sort((a, b) => String(b.fecha || "").localeCompare(String(a.fecha || "")));

      // Excel de cuenta corriente: hoja de saldos + hoja de movimientos (facturas y pagos a cuenta).
      async function exportar() {
        if (!data) return;
        setExportando(true);
        try {
          const [rf, rp] = await Promise.all([axios.get(`${API}/api/compras/facturas`), axios.get(`${API}/api/compras/pagos`, { params: { tipo: "a_cuenta" } })]);
          const activos = new Set(data.proveedores.map(p => p.id));
          const saldos = data.proveedores.map(p => ({
            "Proveedor": p.razon_social, "CUIT": p.cuit || "", "Facturado": Number(p.total_facturado), "Pagado (facturas + a cuenta)": Number(p.total_pagado),
            "Pagos a cuenta": Number(p.pagos_a_cuenta), "Saldo": Number(p.saldo_pendiente),
            "Estado": Number(p.saldo_pendiente) > 0 ? "Deuda" : Number(p.saldo_pendiente) < 0 ? "A favor nuestro" : "Saldado",
            "Facturas pendientes": Number(p.facturas_pendientes),
          }));
          const movs = [
            ...rf.data.filter(f => activos.has(f.proveedor_id)).map(f => ({
              "Fecha": f.fecha, "Proveedor": f.proveedor_razon_social, "Tipo": f.tipo_comprobante,
              "Comprobante / concepto": `${f.punto_venta ? `${f.punto_venta}-` : ""}${f.numero_comprobante}`, "Estado": f.estado_pago,
              "Importe": (esNC(f.tipo_comprobante) ? -1 : 1) * Number(f.total),
              "Pago": f.estado_pago === "pagada" ? `${f.fecha_pago || ""} ${f.caja_origen ? `desde ${f.caja_origen}` : f.pago_cuenta ? `desde ${f.pago_cuenta}` : "externo"}`.trim() : "",
            })),
            ...rp.data.pagos.filter(p => activos.has(p.proveedor_id)).map(p => ({
              "Fecha": p.fecha, "Proveedor": p.proveedor, "Tipo": "Pago a cuenta", "Comprobante / concepto": p.concepto, "Estado": p.estado,
              "Importe": -Number(p.monto), "Pago": `${p.medio_pago} ${p.caja_origen ? `desde ${p.caja_origen}` : p.cuenta_nombre ? `desde ${p.cuenta_nombre}` : "externo"}`,
            })),
          ].sort((a, b) => String(a.Proveedor).localeCompare(String(b.Proveedor)) || String(a.Fecha).localeCompare(String(b.Fecha)));
          exportarExcel(`cuenta_corriente_proveedores_${new Date().toISOString().slice(0, 10)}.xlsx`, [{ name: "Saldos", data: saldos }, { name: "Movimientos", data: movs }]);
        } catch (err) { setMensaje(err.response?.data?.error || "Error exportando la cuenta corriente"); }
        setExportando(false);
      }

      const qs = q.trim().toLowerCase();
      const qDigits = q.replace(/\D/g, "");
      const provFiltrados = (data?.proveedores || []).filter(p => {
        // "Solo con saldo": deuda y también saldos a favor (se marcan, no se esconden).
        if (soloConSaldo && Math.abs(Number(p.saldo_pendiente)) < 0.005) return false;
        if (qs) {
          const enNombre = String(p.razon_social || "").toLowerCase().includes(qs);
          const enCuit = qDigits && String(p.cuit || "").replace(/\D/g, "").includes(qDigits);
          if (!enNombre && !enCuit) return false;
        }
        return true;
      });

      return (
        <div style={{ padding: 24, maxWidth: 960, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, gap: 8 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>💳 Cuentas por pagar</div>
            <div style={{ display: "flex", gap: 8 }}>
              {data && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: exportando ? "default" : "pointer" }} disabled={exportando} onClick={exportar}>{exportando ? "Exportando…" : "📊 Excel"}</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
            </div>
          </div>

          {data && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 16 }}>
              <div style={{ background: "#c0392b", borderRadius: 10, padding: "14px 18px" }}>
                <div style={{ fontSize: 11, color: "#f5c6cb", letterSpacing: 0.5 }}>DEUDA TOTAL A PROVEEDORES</div>
                <div style={{ fontSize: 26, fontWeight: 700, color: "#fff" }}>{money(data.totalDeuda)}</div>
              </div>
              <div style={{ background: "#2a7a4b", borderRadius: 10, padding: "14px 18px" }}>
                <div style={{ fontSize: 11, color: "#c9ecd6", letterSpacing: 0.5 }}>A FAVOR NUESTRO</div>
                <div style={{ fontSize: 26, fontWeight: 700, color: "#fff" }}>{money(data.totalAFavor || 0)}</div>
              </div>
            </div>
          )}

          {mensaje && <div style={{ background: "#fdecea", border: "1px solid #f5c6cb", color: "#c0392b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{mensaje}</div>}

          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
            <input style={{ fontSize: 13, padding: "7px 10px", borderRadius: 8, border: "1px solid #ddd", flex: "1 1 240px" }} placeholder="Buscar proveedor por razón social o CUIT…" value={q} onChange={e => setQ(e.target.value)} />
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#666", cursor: "pointer" }} title="Deuda y saldos a favor nuestro">
              <input type="checkbox" checked={soloConSaldo} onChange={e => setSoloConSaldo(e.target.checked)} /> Solo con saldo
            </label>
            {(q || soloConSaldo) && <button style={{ fontSize: 12, padding: "6px 12px", borderRadius: 8, border: "1px solid #c0392b", background: "#fff", color: "#c0392b", cursor: "pointer" }} onClick={() => { setQ(""); setSoloConSaldo(false); }}>✕ Limpiar</button>}
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 8 }}>
            {loading ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>Cargando…</div>
              : !data || data.proveedores.length === 0 ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>No hay proveedores.</div>
              : provFiltrados.length === 0 ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>Ningún proveedor coincide con el filtro.</div>
              : provFiltrados.map(p => {
                const saldo = Number(p.saldo_pendiente);
                const aFavor = saldo < -0.005;
                return (
                <div key={p.id} style={{ borderBottom: "1px solid #f5f5f5" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px", cursor: "pointer", gap: 12 }} onClick={() => toggle(p.id)}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 600, color: "#333" }}>{expandido === p.id ? "▾" : "▸"} {p.razon_social}
                        {aFavor && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 10, background: "#eafaf1", color: "#2a7a4b" }}>A FAVOR NUESTRO</span>}
                      </div>
                      <div style={{ fontSize: 12, color: "#888", marginTop: 2 }}>Facturado {money(p.total_facturado)} · Pagado {money(p.total_pagado)}{Number(p.pagos_a_cuenta) > 0 ? ` (a cuenta ${money(p.pagos_a_cuenta)})` : ""} · {p.facturas_pendientes} pendiente(s)</div>
                    </div>
                    <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <div style={{ fontSize: 11, color: "#888" }}>{aFavor ? "A FAVOR NUESTRO" : "SALDO"}</div>
                      <div style={{ fontSize: 16, fontWeight: 700, color: saldo > 0 ? "#c0392b" : "#2a7a4b" }}>{money(aFavor ? -saldo : saldo)}</div>
                    </div>
                  </div>
                  {expandido === p.id && (
                    <div style={{ padding: "0 12px 12px 24px" }}>
                      {!detalle[p.id] ? <div style={{ fontSize: 12, color: "#aaa" }}>Cargando movimientos…</div>
                        : movimientosDe(detalle[p.id]).length === 0 ? <div style={{ fontSize: 12, color: "#aaa" }}>Sin facturas ni pagos a cuenta.</div>
                        : movimientosDe(detalle[p.id]).map(mv => {
                          if (mv.clase === "a_cuenta") {
                            const pg = mv.p;
                            return (
                              <div key={`ac-${pg.id}`} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 0", borderBottom: "1px solid #f7f7f7", fontSize: 12 }}>
                                <span style={{ color: "#555" }}>
                                  <span style={{ marginRight: 6, fontWeight: 700, padding: "1px 7px", borderRadius: 10, background: "#e0f2fe", color: "#0369a1" }}>Pago a cuenta</span>
                                  {pg.concepto} · {pg.fecha}
                                  <span style={{ marginLeft: 6, color: "#2a7a4b" }}>{pg.caja_origen ? `desde ${pg.caja_origen}` : pg.cuenta_nombre ? `desde ${pg.cuenta_nombre}` : "externo"} · {pg.medio_pago}</span>
                                </span>
                                <span style={{ fontWeight: 600, color: "#2a7a4b" }}>−{money(pg.monto)}</span>
                              </div>
                            );
                          }
                          const fac = mv.f;
                          const b = FC_BADGE[fac.estado_pago] || { t: fac.estado_pago, bg: "#eee", c: "#333" };
                          const clB = claseBadge(fac.tipo_comprobante);
                          const nc = esNC(fac.tipo_comprobante);
                          return (
                            <div key={fac.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 0", borderBottom: "1px solid #f7f7f7", fontSize: 12 }}>
                              <span style={{ color: "#555" }}>{fac.tipo_comprobante} {fac.numero_comprobante} · {fac.fecha}
                                {clB && <span style={{ marginLeft: 6, fontWeight: 700, padding: "1px 7px", borderRadius: 10, background: clB.bg, color: clB.c }}>{clB.t}</span>}
                                <span style={{ marginLeft: 8, fontWeight: 700, padding: "1px 7px", borderRadius: 10, background: b.bg, color: b.c }}>{b.t}</span>
                                {fac.estado_pago === "pagada" && <span style={{ marginLeft: 6, color: "#2a7a4b" }}>{fac.caja_origen ? `desde ${fac.caja_origen}` : fac.pago_cuenta ? `desde ${fac.pago_cuenta}` : "externo"}{fac.fecha_pago ? ` · ${fac.fecha_pago}` : ""}</span>}
                              </span>
                              <span style={{ fontWeight: 600, color: nc ? "#c0392b" : "#333" }}>{nc ? "−" : ""}{money(fac.total)}</span>
                            </div>
                          );
                        })}
                    </div>
                  )}
                </div>
                );
              })}
          </div>
        </div>
      );
    }

    // ─── COMPRAS — PAGOS (contra factura + a cuenta) ─────────────────────
    // Admin + superadmin. Lista de pagos_compra (de factura y a cuenta). "Pago sin factura" = pago a cuenta / anticipo:
    // mismos orígenes que el pago de factura (externo, caja o cuenta de tesorería). Anular repone la caja o anula el
    // movimiento de la cuenta; si era de factura, la factura vuelve a pendiente. La imputación contra facturas es aparte.
    function VistaPagosCompra({ usuario, onVolver, onIrGastosComunes }) {
      const hoyStr = (() => { const h = new Date(); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}-${String(h.getDate()).padStart(2, "0")}`; })();
      const [data, setData] = useState({ pagos: [], totalFacturas: 0, totalACuenta: 0 });
      const [proveedores, setProveedores] = useState([]);
      const [loading, setLoading] = useState(true);
      const [filtroTipo, setFiltroTipo] = useState("");
      const [filtroProveedor, setFiltroProveedor] = useState("");
      const [incluirAnulados, setIncluirAnulados] = useState(false);
      const [mensaje, setMensaje] = useState(null);
      const [form, setForm] = useState(null);   // null | datos del pago sin factura
      const [guardando, setGuardando] = useState(false);
      const [cuentas, setCuentas] = useState([]);   // cuentas de tesorería activas (id, nombre, tipo)
      const timerMensaje = useRef(null);
      // Cajas reales: Administración solo si es superadmin (el backend lo valida igual).
      const CAJAS_PAGO = ["A. Thomas", "French", "Administración", "Fondo Fijo A. Thomas", "Fondo Fijo French"]
        .filter(c => c !== "Administración" || usuario.rol === "superadmin");
      const money = (n) => "$" + Number(n || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const TIPO_BADGE = { factura: { t: "Contra factura", bg: "#f3f4f6", c: "#555" }, a_cuenta: { t: "Pago a cuenta", bg: "#e0f2fe", c: "#0369a1" } };

      function mostrarMensaje(texto, tipo = "ok") { clearTimeout(timerMensaje.current); setMensaje({ texto, tipo }); timerMensaje.current = setTimeout(() => setMensaje(null), 4000); }
      async function cargar() {
        setLoading(true);
        try {
          const params = {};
          if (filtroTipo) params.tipo = filtroTipo;
          if (filtroProveedor) params.proveedor = filtroProveedor;
          if (incluirAnulados) params.incluirAnulados = "1";
          const r = await axios.get(`${API}/api/compras/pagos`, { params });
          setData(r.data);
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error cargando pagos", "error"); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, [filtroTipo, filtroProveedor, incluirAnulados]);
      useEffect(() => { axios.get(`${API}/api/compras/proveedores`).then(r => setProveedores(r.data)).catch(() => {}); }, []);
      useEffect(() => { axios.get(`${API}/api/tesoreria/cuentas-activas`).then(r => setCuentas(r.data)).catch(() => {}); }, []);
      const origenTxt = (p) => (p.caja_origen ? `desde ${p.caja_origen}` : p.cuenta_nombre ? `desde ${p.cuenta_nombre}` : "externo");
      const nombreCuenta = (id) => (cuentas.find(c => String(c.id) === String(id)) || {}).nombre || "…";

      // El origen arranca SIEMPRE en "Externo". Con "Cuenta", el medio pasa a "Transferencia" (editable).
      function abrirPagoSinFactura() {
        setForm({ proveedor_id: filtroProveedor || "", fecha: hoyStr, monto: "", origen: "externo", caja: "", cuenta_id: "", medio: "Efectivo", concepto: "", observaciones: "" });
      }
      const setCampo = (k, v) => setForm(f => ({ ...f, [k]: v }));
      const cambiarOrigen = (o) => setForm(f => ({ ...f, origen: o, ...(o === "cuenta" ? { medio: "Transferencia" } : {}) }));
      async function guardarPago() {
        if (!form.proveedor_id) { mostrarMensaje("Elegí un proveedor", "error"); return; }
        if (!(Number(form.monto) > 0)) { mostrarMensaje("El monto debe ser mayor a 0", "error"); return; }
        if (!form.concepto.trim()) { mostrarMensaje("El concepto es obligatorio", "error"); return; }
        if (!form.medio.trim()) { mostrarMensaje("Indicá el medio de pago", "error"); return; }
        if (form.origen === "caja" && !form.caja) { mostrarMensaje("Elegí la caja de origen", "error"); return; }
        if (form.origen === "cuenta" && !form.cuenta_id) { mostrarMensaje("Elegí la cuenta de origen", "error"); return; }
        const prov = proveedores.find(p => String(p.id) === String(form.proveedor_id));
        const desde = form.origen === "caja" ? `caja ${form.caja}` : form.origen === "cuenta" ? `la cuenta ${nombreCuenta(form.cuenta_id)}` : "externo (no toca caja ni cuenta)";
        if (!window.confirm(`Pago a cuenta de ${money(form.monto)} a ${prov?.razon_social || "el proveedor"} desde ${desde}. ¿Confirmás?`)) return;
        setGuardando(true);
        try {
          await axios.post(`${API}/api/compras/pagos-a-cuenta`, {
            proveedor_id: Number(form.proveedor_id), fecha: form.fecha, monto: Number(form.monto), medioPago: form.medio.trim(),
            cajaOrigen: form.origen === "caja" ? form.caja : null, cuentaId: form.origen === "cuenta" ? Number(form.cuenta_id) : null,
            concepto: form.concepto.trim(), observaciones: form.observaciones.trim() || null,
          });
          setForm(null); await cargar(); mostrarMensaje("Pago a cuenta registrado");
        } catch (err) { mostrarMensaje(err.response?.data?.error || "Error registrando el pago", "error"); }
        setGuardando(false);
      }
      async function anular(pg) {
        const efectos = [
          pg.caja_origen ? `Se repone ${money(pg.monto)} en la caja ${pg.caja_origen}.` : "",
          pg.cuenta_nombre ? `Se anula el egreso en la cuenta ${pg.cuenta_nombre}.` : "",
          pg.tipo === "factura" ? `La factura ${pg.concepto} vuelve a pendiente.` : "",
        ].filter(Boolean).join("\n");
        const motivo = window.prompt(`Motivo de anulación del pago ${pg.tipo === "factura" ? "de factura" : "a cuenta"} #${pg.id} (${pg.proveedor} · ${money(pg.monto)}):${efectos ? `\n${efectos}` : ""}`);
        if (motivo === null) return;
        if (!motivo.trim()) { mostrarMensaje("El motivo es obligatorio", "error"); return; }
        try { await axios.post(`${API}/api/compras/pagos/${pg.id}/anular`, { motivo: motivo.trim() }); await cargar(); mostrarMensaje(pg.tipo === "factura" ? "Pago anulado: la factura volvió a pendiente" : "Pago a cuenta anulado"); }
        catch (err) { mostrarMensaje(err.response?.data?.error || "Error anulando", "error"); }
      }
      function exportar() {
        exportarExcel(`pagos_compras_${hoyStr}.xlsx`, [{ name: "Pagos", data: data.pagos.map(p => ({
          "Fecha": p.fecha, "Tipo": p.tipo === "a_cuenta" ? "Pago a cuenta" : "Contra factura", "Proveedor": p.proveedor,
          "Comprobante / concepto": p.concepto, "Monto": p.monto, "Medio": p.medio_pago, "Origen": p.caja_origen || p.cuenta_nombre || "Externo",
          "Estado": p.estado, "Observaciones": p.observaciones || "", "Motivo anulación": p.motivo_anulacion || "", "Usuario": p.usuario || "",
        })) }]);
      }

      const inputStyle = { width: "100%", boxSizing: "border-box", fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", marginTop: 4 };
      const lbl = { fontSize: 12, color: "#555", fontWeight: 600, display: "block", marginBottom: 10 };
      const filtroSel = { fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff" };
      const cajaMensaje = mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 10, fontSize: 12, marginBottom: 12 }}>{mensaje.texto}</div>;

      return (
        <div style={{ padding: 24, maxWidth: 1000, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, gap: 8, flexWrap: "wrap" }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>💸 Pagos a proveedores</div>
            <div style={{ display: "flex", gap: 8 }}>
              <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={abrirPagoSinFactura}>+ Pago sin factura</button>
              {data.pagos.length > 0 && <button style={{ fontSize: 12, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "1px solid #1d8a4e", background: "#eafaf1", color: "#1d8a4e", cursor: "pointer" }} onClick={exportar}>📊 Excel</button>}
              <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
            </div>
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 12, marginBottom: 16, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "#555" }}>Tipo:</span>
            <select style={filtroSel} value={filtroTipo} onChange={e => setFiltroTipo(e.target.value)}>
              <option value="">Todos</option><option value="factura">Contra factura</option><option value="a_cuenta">Pago a cuenta</option>
            </select>
            <span style={{ fontSize: 12, fontWeight: 600, color: "#555" }}>Proveedor:</span>
            <select style={filtroSel} value={filtroProveedor} onChange={e => setFiltroProveedor(e.target.value)}>
              <option value="">Todos</option>
              {proveedores.map(p => <option key={p.id} value={p.id}>{p.razon_social}</option>)}
            </select>
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#666", cursor: "pointer" }}>
              <input type="checkbox" checked={incluirAnulados} onChange={e => setIncluirAnulados(e.target.checked)} /> Incluir anulados
            </label>
            <span style={{ marginLeft: "auto", fontSize: 12, color: "#555" }}>Contra factura <b>{money(data.totalFacturas)}</b> · A cuenta <b>{money(data.totalACuenta)}</b></span>
          </div>

          {!form && cajaMensaje}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 8 }}>
            {loading ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>Cargando…</div>
              : data.pagos.length === 0 ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>No hay pagos para el filtro elegido.</div>
              : data.pagos.map(pg => {
                const tb = TIPO_BADGE[pg.tipo] || TIPO_BADGE.factura;
                const anulado = pg.estado === "anulado";
                return (
                  <div key={pg.clave} style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, padding: 12, borderBottom: "1px solid #f5f5f5", opacity: anulado ? 0.6 : 1 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 600, color: "#333", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        {pg.proveedor || "— proveedor —"}
                        <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 10, background: tb.bg, color: tb.c }}>{tb.t}</span>
                        {anulado && <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 10, background: "#f3f4f6", color: "#c0392b" }}>Anulado</span>}
                      </div>
                      <div style={{ fontSize: 12, color: "#888", marginTop: 2 }}>{pg.fecha} · {pg.concepto} · {pg.medio_pago} · {origenTxt(pg)}{pg.usuario ? ` · ${pg.usuario}` : ""}</div>
                      {pg.observaciones && <div style={{ fontSize: 12, color: "#555", marginTop: 2 }}>{pg.observaciones}</div>}
                      {anulado && pg.motivo_anulacion && <div style={{ fontSize: 11, color: "#c0392b", marginTop: 3 }}>Anulado: {pg.motivo_anulacion}{pg.usuario_anula ? ` (${pg.usuario_anula})` : ""}</div>}
                    </div>
                    <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <div style={{ fontSize: 15, fontWeight: 700, color: "#333", marginBottom: 6, textDecoration: anulado ? "line-through" : "none" }}>{money(pg.monto)}</div>
                      {!anulado && <button style={{ fontSize: 11, padding: "5px 10px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => anular(pg)}>✕ Anular</button>}
                    </div>
                  </div>
                );
              })}
          </div>

          {form && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 16 }} onClick={() => setForm(null)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: 460, maxWidth: "100%", maxHeight: "92vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 4 }}>💸 Pago sin factura (a cuenta)</div>
                <div style={{ fontSize: 12, color: "#888", marginBottom: 14 }}>
                  ¿No va a llegar factura? Cargalo en <a href="#" style={{ color: "#F68B32", fontWeight: 600 }} onClick={e => { e.preventDefault(); onIrGastosComunes && onIrGastosComunes(); }}>Gastos comunes</a>.
                </div>
                {cajaMensaje}
                <label style={lbl}>Proveedor *
                  <select style={inputStyle} value={form.proveedor_id} onChange={e => setCampo("proveedor_id", e.target.value)}>
                    <option value="">— Elegí proveedor —</option>
                    {proveedores.map(p => <option key={p.id} value={p.id}>{p.razon_social}</option>)}
                  </select>
                </label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <label style={lbl}>Fecha *
                    <input type="date" style={inputStyle} value={form.fecha} onChange={e => setCampo("fecha", e.target.value)} />
                  </label>
                  <label style={lbl}>Monto *
                    <input type="number" step="0.01" min="0" style={{ ...inputStyle, fontWeight: 700 }} value={form.monto} onChange={e => setCampo("monto", e.target.value)} placeholder="0.00" />
                  </label>
                </div>
                <label style={lbl}>Concepto *
                  <input style={inputStyle} value={form.concepto} onChange={e => setCampo("concepto", e.target.value)} placeholder='Ej: "Anticipo pedido semana 43"' />
                </label>
                <label style={lbl}>Origen de la plata
                  <select style={inputStyle} value={form.origen} onChange={e => cambiarOrigen(e.target.value)}>
                    <option value="externo">Externo (no toca caja ni cuenta)</option>
                    <option value="caja">Sale de caja</option>
                    <option value="cuenta">Sale de una cuenta (banco / billetera)</option>
                  </select>
                </label>
                {form.origen === "caja" && (
                  <label style={lbl}>Caja de origen *
                    <select style={inputStyle} value={form.caja} onChange={e => setCampo("caja", e.target.value)}>
                      <option value="">— Elegí caja —</option>
                      {CAJAS_PAGO.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </label>
                )}
                {form.origen === "cuenta" && (
                  <label style={lbl}>Cuenta de origen *
                    <select style={inputStyle} value={form.cuenta_id} onChange={e => setCampo("cuenta_id", e.target.value)}>
                      <option value="">— Elegí cuenta —</option>
                      {cuentas.map(c => <option key={c.id} value={c.id}>{c.tipo === "banco" ? "🏦" : "📱"} {c.nombre}</option>)}
                    </select>
                    {cuentas.length === 0 && <span style={{ display: "block", fontSize: 11, color: "#999", fontWeight: 400, marginTop: 4 }}>No hay cuentas activas: se cargan en Administración → Tesorería.</span>}
                  </label>
                )}
                <label style={lbl}>Medio de pago *
                  <input style={inputStyle} value={form.medio} onChange={e => setCampo("medio", e.target.value)} placeholder="Efectivo / Transferencia / etc." />
                </label>
                <label style={lbl}>Observaciones
                  <textarea style={{ ...inputStyle, minHeight: 60, resize: "vertical" }} value={form.observaciones} onChange={e => setCampo("observaciones", e.target.value)} placeholder="Opcional" />
                </label>
                <div style={{ fontSize: 12, color: "#888", marginBottom: 12 }}>
                  Resta del saldo del proveedor en la cuenta corriente{form.origen === "caja" ? ` y sale de la caja ${form.caja || "…"} con fecha de hoy` : form.origen === "cuenta" ? ` y sale de la cuenta ${nombreCuenta(form.cuenta_id)} con la fecha del pago` : " (no impacta caja ni cuenta)"}.
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button style={{ flex: 1, padding: 10, borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#2a7a4b", color: "#fff", fontSize: 13, fontWeight: 600, cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardarPago}>{guardando ? "Registrando…" : "Registrar pago a cuenta"}</button>
                  <button style={{ padding: "10px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", fontSize: 13, cursor: "pointer" }} onClick={() => setForm(null)}>Cancelar</button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ─── CONTABLE — LIBRO DE COMPRAS (formato AFIP IVA_COMPRAS) ──────────
    // Solo superadmin. Lee facturas_compra (excluye anuladas). Mismo patrón que el libro de ventas.
    function VistaLibroCompras({ onVolver }) {
      const hoy = new Date();
      const iniMes = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, "0")}-01`;
      const hoyStr = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, "0")}-${String(hoy.getDate()).padStart(2, "0")}`;
      const [desde, setDesde] = useState(iniMes);
      const [hasta, setHasta] = useState(hoyStr);
      const [proveedorFiltro, setProveedorFiltro] = useState("");
      const [proveedores, setProveedores] = useState([]);
      const [categoriaFiltro, setCategoriaFiltro] = useState("");   // "" | id | "sin"
      const [categorias, setCategorias] = useState([]);
      const [data, setData] = useState(null);   // { columnas, filas, totales }
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState("");

      const nf = (n) => Number(n || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const COLS_NUM = new Set([
        "NETO ", "PERCEP. IVA", "PERCEP. IIBB BSAS", "PERCEP. IIBB CABA",
        "NETO NO GRAVADO ", "OP. EXENTAS", "OTROS TRIBUTOS ", "TOTAL IVA ", "IMP. TOTAL ",
      ]);

      useEffect(() => {
        axios.get(`${API}/api/compras/proveedores`).then(r => setProveedores(r.data)).catch(() => {});
        axios.get(`${API}/api/compras/categorias`).then(r => setCategorias(r.data)).catch(() => {});
      }, []);

      async function generar() {
        setLoading(true); setError(""); setData(null);
        try {
          const res = await axios.get(`${API}/api/contable/libro-compras`, { params: { desde, hasta, proveedor: proveedorFiltro || undefined, categoria: categoriaFiltro || undefined } });
          setData(res.data);
        } catch (err) { setError(err.response?.data?.error || err.message); }
        setLoading(false);
      }

      // Fila de TOTALES con las MISMAS claves que las columnas (para tabla y Excel).
      function filaTotales(cols, t) {
        const fila = Object.fromEntries(cols.map(c => [c, ""]));
        fila["PROVEEDOR "] = "TOTALES";
        fila["NETO "] = t.neto;
        fila["PERCEP. IVA"] = t.percepIva;
        fila["PERCEP. IIBB BSAS"] = t.percepBsas;
        fila["PERCEP. IIBB CABA"] = t.percepCaba;
        fila["NETO NO GRAVADO "] = t.noGravado;
        fila["OP. EXENTAS"] = t.exentas;
        fila["OTROS TRIBUTOS "] = t.otros;
        fila["TOTAL IVA "] = t.totalIva;
        fila["IMP. TOTAL "] = t.impTotal;
        return fila;
      }

      function exportar() {
        if (!data) return;
        const cols = data.columnas;
        const rows = [...data.filas, filaTotales(cols, data.totales)];
        const ws = XLSX.utils.json_to_sheet(rows, { header: cols });   // header fija el orden exacto
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "IVA_COMPRAS");
        XLSX.writeFile(wb, `libro_compras_${desde}_a_${hasta}.xlsx`);
      }

      const cols = data?.columnas || [];
      const totFila = data ? filaTotales(cols, data.totales) : null;
      const inputStyle = { fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", background: "#fff" };
      const th = { padding: "8px 10px", fontSize: 11, fontWeight: 700, color: "#555", textAlign: "left", borderBottom: "2px solid #eee", whiteSpace: "nowrap", background: "#fafaf8", position: "sticky", top: 0 };
      const td = { padding: "6px 10px", fontSize: 12, color: "#333", borderBottom: "1px solid #f2f2f2", whiteSpace: "nowrap" };

      return (
        <div style={{ padding: 24, maxWidth: 1200, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📗 Libro de compras (AFIP)</div>
            <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 16, marginBottom: 16, display: "flex", gap: 12, alignItems: "flex-end", flexWrap: "wrap" }}>
            <label style={{ fontSize: 12, color: "#555" }}>Desde<br /><input type="date" value={desde} onChange={e => setDesde(e.target.value)} style={inputStyle} /></label>
            <label style={{ fontSize: 12, color: "#555" }}>Hasta<br /><input type="date" value={hasta} onChange={e => setHasta(e.target.value)} style={inputStyle} /></label>
            <AtajosFecha desde={desde} hasta={hasta} setDesde={setDesde} setHasta={setHasta} />
            <label style={{ fontSize: 12, color: "#555" }}>Proveedor<br />
              <select value={proveedorFiltro} onChange={e => setProveedorFiltro(e.target.value)} style={inputStyle}>
                <option value="">Todos</option>
                {proveedores.map(p => <option key={p.id} value={p.id}>{p.razon_social}</option>)}
              </select>
            </label>
            <label style={{ fontSize: 12, color: "#555" }}>Categoría<br />
              <select value={categoriaFiltro} onChange={e => setCategoriaFiltro(e.target.value)} style={inputStyle}>
                <option value="">Todas</option>
                {categorias.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
                <option value="sin">Sin categoría</option>
              </select>
            </label>
            <button onClick={generar} disabled={loading || !desde || !hasta}
              style={{ fontSize: 13, fontWeight: 600, padding: "9px 18px", borderRadius: 8, border: "none", background: (loading || !desde || !hasta) ? "#ccc" : "#F68B32", color: "#fff", cursor: (loading || !desde || !hasta) ? "default" : "pointer" }}>
              {loading ? "Generando…" : "Generar"}
            </button>
            {data && data.filas.length > 0 && (
              <button onClick={exportar}
                style={{ fontSize: 13, fontWeight: 600, padding: "9px 18px", borderRadius: 8, border: "none", background: "#2a7a4b", color: "#fff", cursor: "pointer" }}>
                📊 Exportar Excel
              </button>
            )}
          </div>

          {error && <div style={{ background: "#fdecea", border: "1px solid #f5c6cb", color: "#c0392b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{error}</div>}

          {data && (
            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 12 }}>
              <div style={{ fontSize: 12, color: "#888", marginBottom: 10 }}>
                {data.totales.cantidad} comprobante(s) · Neto {nf(data.totales.neto)} · IVA {nf(data.totales.totalIva)} · Total {nf(data.totales.impTotal)}
              </div>
              {data.filas.length === 0 ? (
                <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>No hay comprobantes en el rango elegido.</div>
              ) : (
                <div style={{ overflowX: "auto", maxHeight: "60vh", overflowY: "auto" }}>
                  <table style={{ borderCollapse: "collapse", width: "100%" }}>
                    <thead>
                      <tr>{cols.map(c => <th key={c} style={{ ...th, textAlign: COLS_NUM.has(c) ? "right" : "left" }}>{c}</th>)}</tr>
                    </thead>
                    <tbody>
                      {data.filas.map((fila, i) => (
                        <tr key={i}>
                          {cols.map(c => <td key={c} style={{ ...td, textAlign: COLS_NUM.has(c) ? "right" : "left" }}>{COLS_NUM.has(c) ? nf(fila[c]) : fila[c]}</td>)}
                        </tr>
                      ))}
                      <tr>
                        {cols.map(c => (
                          <td key={c} style={{ ...td, fontWeight: 700, borderTop: "2px solid #ddd", background: "#fafaf8", textAlign: COLS_NUM.has(c) ? "right" : "left" }}>
                            {COLS_NUM.has(c) ? nf(totFila[c]) : (totFila[c] || "")}
                          </td>
                        ))}
                      </tr>
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      );
    }

    // ─── CONTABLE — LIBRO DE VENTAS (formato AFIP) ───────────────────────
    // Solo superadmin. Lee el libro ya calculado del backend y lo muestra/exporta con columnas AFIP.
    function VistaLibroVentas({ onVolver }) {
      const hoy = new Date();
      const iniMes = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, "0")}-01`;
      const hoyStr = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, "0")}-${String(hoy.getDate()).padStart(2, "0")}`;
      const [desde, setDesde] = useState(iniMes);
      const [hasta, setHasta] = useState(hoyStr);
      const [local, setLocal] = useState("Ambos");
      const [data, setData] = useState(null);   // { columnas, filas, totales }
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState("");

      const nf = (n) => Number(n || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      // Texto legible del tipo original (solo pantalla; el Excel usa el código AFIP oficial).
      const tipoLegible = (t) => {
        const s = String(t || "").toUpperCase();
        if (s.includes("NOTA DE CREDITO A")) return "Nota de Crédito A";
        if (s.includes("NOTA DE CREDITO B")) return "Nota de Crédito B";
        if (s.includes("FACTURA A")) return "Factura A";
        if (s.includes("EXENTO")) return "Factura B Exento";
        if (s.includes("FACTURA B")) return "Factura B";
        return t || "";
      };
      const COLS_NUM = new Set([
        "Imp. Neto Gravado IVA 0%",
        "IVA 2,5%", "Imp. Neto Gravado IVA 2,5%", "IVA 5%", "Imp. Neto Gravado IVA 5%",
        "IVA 10,5%", "Imp. Neto Gravado IVA 10,5%", "IVA 21%", "Imp. Neto Gravado IVA 21%",
        "IVA 27%", "Imp. Neto Gravado IVA 27%", "Imp. Neto Gravado Total", "Imp. Neto No Gravado",
        "Imp. Op. Exentas", "Otros Tributos", "Total IVA", "Imp. Total",
      ]);

      async function generar() {
        setLoading(true); setError(""); setData(null);
        try {
          const res = await axios.get(`${API}/api/contable/libro-ventas`, { params: { desde, hasta, local } });
          setData(res.data);
        } catch (err) { setError(err.response?.data?.error || err.message); }
        setLoading(false);
      }

      // Fila de TOTALES con las MISMAS claves que las columnas (sirve para la tabla y para el Excel).
      function filaTotales(cols, t) {
        const fila = Object.fromEntries(cols.map(c => [c, ""]));
        fila["Denominacion Receptor"] = "TOTALES";
        fila["IVA 21%"] = t.iva21;
        fila["Imp. Neto Gravado IVA 21%"] = t.neto21;
        fila["Imp. Neto Gravado Total"] = t.netoTotal;
        fila["Imp. Neto No Gravado"] = t.noGravado;
        fila["Imp. Op. Exentas"] = t.exentas;
        fila["Total IVA"] = t.totalIva;
        fila["Imp. Total"] = t.impTotal;
        return fila;
      }

      function exportar() {
        if (!data) return;
        const cols = data.columnas;
        const rows = [...data.filas, filaTotales(cols, data.totales)];
        const ws = XLSX.utils.json_to_sheet(rows, { header: cols });   // header fija el orden exacto
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "IVA_VENTAS");
        const tag = local === "Ambos" ? "ambos" : (local === "French" ? "french" : "athomas");
        XLSX.writeFile(wb, `libro_ventas_${desde}_a_${hasta}_${tag}.xlsx`);
      }

      const cols = data?.columnas || [];
      const totFila = data ? filaTotales(cols, data.totales) : null;
      const inputStyle = { fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", background: "#fff" };
      const th = { padding: "8px 10px", fontSize: 11, fontWeight: 700, color: "#555", textAlign: "left", borderBottom: "2px solid #eee", whiteSpace: "nowrap", background: "#fafaf8", position: "sticky", top: 0 };
      const td = { padding: "6px 10px", fontSize: 12, color: "#333", borderBottom: "1px solid #f2f2f2", whiteSpace: "nowrap" };

      return (
        <div style={{ padding: 24, maxWidth: 1200, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>📕 Libro de ventas (AFIP)</div>
            <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
          </div>

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 16, marginBottom: 16, display: "flex", gap: 12, alignItems: "flex-end", flexWrap: "wrap" }}>
            <label style={{ fontSize: 12, color: "#555" }}>Desde<br /><input type="date" value={desde} onChange={e => setDesde(e.target.value)} style={inputStyle} /></label>
            <label style={{ fontSize: 12, color: "#555" }}>Hasta<br /><input type="date" value={hasta} onChange={e => setHasta(e.target.value)} style={inputStyle} /></label>
            <AtajosFecha desde={desde} hasta={hasta} setDesde={setDesde} setHasta={setHasta} />
            <label style={{ fontSize: 12, color: "#555" }}>Local / PDV<br />
              <select value={local} onChange={e => setLocal(e.target.value)} style={inputStyle}>
                <option value="Ambos">Ambos</option>
                <option value="A. Thomas">A. Thomas (PDV 17)</option>
                <option value="French">French (PDV 18)</option>
              </select>
            </label>
            <button onClick={generar} disabled={loading || !desde || !hasta}
              style={{ fontSize: 13, fontWeight: 600, padding: "9px 18px", borderRadius: 8, border: "none", background: (loading || !desde || !hasta) ? "#ccc" : "#F68B32", color: "#fff", cursor: (loading || !desde || !hasta) ? "default" : "pointer" }}>
              {loading ? "Generando…" : "Generar"}
            </button>
            {data && data.filas.length > 0 && (
              <button onClick={exportar}
                style={{ fontSize: 13, fontWeight: 600, padding: "9px 18px", borderRadius: 8, border: "none", background: "#2a7a4b", color: "#fff", cursor: "pointer" }}>
                📊 Exportar Excel
              </button>
            )}
          </div>

          {error && <div style={{ background: "#fdecea", border: "1px solid #f5c6cb", color: "#c0392b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{error}</div>}

          {data && (
            <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 12 }}>
              <div style={{ fontSize: 12, color: "#888", marginBottom: 10 }}>
                {data.totales.cantidad} comprobante(s) · Neto gravado {nf(data.totales.netoTotal)} · IVA {nf(data.totales.totalIva)} · Total {nf(data.totales.impTotal)}
              </div>
              {data.filas.length === 0 ? (
                <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>No hay comprobantes en el rango elegido.</div>
              ) : (
                <div style={{ overflowX: "auto", maxHeight: "60vh", overflowY: "auto" }}>
                  <table style={{ borderCollapse: "collapse", width: "100%" }}>
                    <thead>
                      <tr>
                        {/* Columna SOLO-pantalla: tipo en texto (no va al Excel oficial) */}
                        <th style={{ ...th, textAlign: "left" }}>Comprobante</th>
                        {cols.map(c => <th key={c} style={{ ...th, textAlign: COLS_NUM.has(c) ? "right" : "left" }}>{c}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {data.filas.map((fila, i) => (
                        <tr key={i}>
                          <td style={{ ...td, fontWeight: 600, color: "#7c3aed" }}>{tipoLegible(data.tipos?.[i])}</td>
                          {cols.map(c => <td key={c} style={{ ...td, textAlign: COLS_NUM.has(c) ? "right" : "left" }}>{COLS_NUM.has(c) ? nf(fila[c]) : fila[c]}</td>)}
                        </tr>
                      ))}
                      <tr>
                        <td style={{ ...td, fontWeight: 700, borderTop: "2px solid #ddd", background: "#fafaf8" }}></td>
                        {cols.map(c => (
                          <td key={c} style={{ ...td, fontWeight: 700, borderTop: "2px solid #ddd", background: "#fafaf8", textAlign: COLS_NUM.has(c) ? "right" : "left" }}>
                            {COLS_NUM.has(c) ? nf(totFila[c]) : (totFila[c] || "")}
                          </td>
                        ))}
                      </tr>
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      );
    }

    // ─── CLIENTES (CRM simple, agregado de pedidos) ──────────────────────
    // Admin + superadmin. Lee /api/clientes (agregación en SQL). Búsqueda client-side sobre la
    // lista ya traída (volumen chico); tipo, orden y temperatura van al backend.
    const TEMP_INFO = {
      caliente: { label: "Caliente", emoji: "🔴", color: "#c0392b", bg: "#fdecea" },
      tibio:    { label: "Tibio",    emoji: "🟡", color: "#b45309", bg: "#fef3c7" },
      frio:     { label: "Frío",     emoji: "🔵", color: "#1d4ed8", bg: "#dbeafe" },
      dormido:  { label: "Dormido",  emoji: "⚫", color: "#555",    bg: "#f3f4f6" },
    };
    // ─── CRM Entrega 1: FICHA DE CLIENTE (modal) ─────────────────────────
    // Se abre desde Clientes (fila o seguimiento) y desde las tarjetas de Ventas a realizar. Lee /api/clientes/ficha.
    // Notas: solo el autor o un superadmin ven "Anular" (el backend lo valida igual).
    const NOTA_TIPOS = { nota: { label: "Nota", icono: "📝" }, llamada: { label: "Llamada", icono: "📞" }, whatsapp: { label: "WhatsApp", icono: "💬" }, mail: { label: "Mail", icono: "✉️" }, reunion: { label: "Reunión", icono: "🤝" } };
    const hoyISO = () => { const h = new Date(); return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, "0")}-${String(h.getDate()).padStart(2, "0")}`; };
    function FichaCliente({ clienteKey, usuario, onCerrar, onCambio }) {
      const [data, setData] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState("");
      const [abiertos, setAbiertos] = useState({});   // pedido id → productos visibles
      const [form, setForm] = useState({ tipo: "nota", texto: "", proximo_contacto: "" });
      const [guardando, setGuardando] = useState(false);
      const [mensaje, setMensaje] = useState(null);
      const [verAnuladas, setVerAnuladas] = useState(false);
      const money = (n) => "$" + Number(n || 0).toLocaleString("es-AR", { maximumFractionDigits: 2 });
      const fmtFecha = (d) => (d ? new Date(d).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" }) : "—");
      const fmtISO = (s) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : "—");

      async function cargar() {
        setLoading(true); setError("");
        try { const r = await axios.get(`${API}/api/clientes/ficha`, { params: { key: clienteKey } }); setData(r.data); }
        catch (err) { setError(err.response?.data?.error || "No se pudo cargar la ficha"); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, [clienteKey]);
      function avisar(t, tipo = "ok") { setMensaje({ t, tipo }); setTimeout(() => setMensaje(null), 3500); }

      async function guardarNota() {
        if (!form.texto.trim()) { avisar("Escribí la nota", "error"); return; }
        setGuardando(true);
        try {
          await axios.post(`${API}/api/clientes/notas`, { cliente_key: clienteKey, tipo: form.tipo, texto: form.texto.trim(), proximo_contacto: form.proximo_contacto || null });
          setForm({ tipo: "nota", texto: "", proximo_contacto: "" }); await cargar(); onCambio && onCambio(); avisar("Nota guardada");
        } catch (err) { avisar(err.response?.data?.error || "Error guardando la nota", "error"); }
        setGuardando(false);
      }
      async function marcarHecho(n, hecho) {
        try { await axios.post(`${API}/api/clientes/notas/${n.id}/hecho`, { hecho }); await cargar(); onCambio && onCambio(); }
        catch (err) { avisar(err.response?.data?.error || "Error actualizando", "error"); }
      }
      async function anularNota(n) {
        if (!window.confirm("¿Anular esta nota? Queda en el historial, tachada.")) return;
        try { await axios.post(`${API}/api/clientes/notas/${n.id}/anular`); await cargar(); onCambio && onCambio(); avisar("Nota anulada"); }
        catch (err) { avisar(err.response?.data?.error || "Error anulando", "error"); }
      }

      const d = data?.datos || {}, m = data?.metricas || {};
      const ti = data?.temperatura ? TEMP_INFO[data.temperatura] : null;
      const wa = linkWhatsAppAR(d.telefono);
      const hoy = hoyISO();
      const notas = (data?.notas || []).filter(n => verAnuladas || n.estado === "activo");
      const caja = { background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 14, marginBottom: 12 };
      const tit = { fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 8 };
      const inp = { fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", boxSizing: "border-box" };
      const etapa = (k) => OPP_ETAPAS.find(e => e.key === (k || "pendiente")) || { label: k, color: "#888" };

      return (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", zIndex: 1000, display: "flex", justifyContent: "flex-end" }} onClick={onCerrar}>
          <div style={{ background: "#f7f7f5", width: "100%", maxWidth: 860, height: "100%", overflowY: "auto", padding: 20, boxSizing: "border-box" }} onClick={e => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, marginBottom: 12 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>{d.nombre || clienteKey}</div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
                  {ti && <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 10, background: ti.bg, color: ti.color }}>{ti.emoji} {ti.label}</span>}
                  {!ti && data && <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 10, background: "#f3f4f6", color: "#555" }}>Sin compras entregadas</span>}
                  {d.es_corporativo && <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 10, background: "#ede9fe", color: "#6d28d9" }}>Corporativo</span>}
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                {wa && <a href={wa} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12, fontWeight: 600, padding: "7px 12px", borderRadius: 8, background: "#25D366", color: "#fff", textDecoration: "none" }}>💬 WhatsApp</a>}
                {d.email && <a href={`mailto:${d.email}`} style={{ fontSize: 12, fontWeight: 600, padding: "7px 12px", borderRadius: 8, background: "#2563eb", color: "#fff", textDecoration: "none" }}>✉️ Mail</a>}
                <button style={{ fontSize: 13, padding: "6px 12px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onCerrar}>✕</button>
              </div>
            </div>
            {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 10, fontSize: 13, marginBottom: 12 }}>{mensaje.t}</div>}
            {loading && !data ? <div style={{ color: "#aaa", fontSize: 13 }}>Cargando…</div>
              : error ? <div style={{ color: "#c0392b", fontSize: 13 }}>{error}</div>
              : data && (
                <>
                  {/* Datos + métricas */}
                  <div style={caja}>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "6px 16px", fontSize: 12, color: "#555", marginBottom: 10 }}>
                      <div>✉️ {d.email || "—"}</div><div>📱 {d.telefono || "—"}</div>
                      <div>📍 {d.direccion || "—"}</div><div>🗺️ {d.zona || "—"}</div>
                    </div>
                    <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                      {[["Compras", m.cantidad_compras], ["Total gastado", money(m.total_gastado)], ["Ticket promedio", m.ticket_promedio === null ? "—" : money(m.ticket_promedio)],
                        ["Última compra", m.ultima_compra ? `${fmtFecha(m.ultima_compra)} (hace ${m.dias_desde_ultima} d)` : "—"], ["Primera compra", fmtFecha(m.primera_compra)]].map(([k, v]) => (
                        <div key={k} style={{ flex: "1 1 130px", background: "#fafaf8", borderRadius: 8, padding: "8px 10px" }}>
                          <div style={{ fontSize: 10, color: "#999", textTransform: "uppercase" }}>{k}</div>
                          <div style={{ fontSize: 14, fontWeight: 700, color: "#333" }}>{v}</div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Compra siempre */}
                  <div style={caja}>
                    <div style={tit}>🛒 Compra siempre</div>
                    {data.compraSiempre.porCantidad.length === 0 ? <div style={{ fontSize: 12, color: "#aaa" }}>Sin productos todavía.</div> : (
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
                        {[["Por cantidad", data.compraSiempre.porCantidad, (p) => `${p.cantidad} u.`], ["Por cantidad de pedidos", data.compraSiempre.porVeces, (p) => `${p.veces} ${p.veces === 1 ? "pedido" : "pedidos"}`]].map(([t, lista, val]) => (
                          <div key={t}>
                            <div style={{ fontSize: 11, color: "#999", textTransform: "uppercase", marginBottom: 4 }}>{t}</div>
                            {lista.slice(0, 5).map((p, i) => (
                              <div key={p.nombre} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12, padding: "3px 0", borderBottom: "1px solid #f5f5f5" }}>
                                <span style={{ color: "#333" }}>{i + 1}. {p.nombre}</span><b style={{ color: "#555", whiteSpace: "nowrap" }}>{val(p)}</b>
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Notas y seguimiento */}
                  <div style={caja}>
                    <div style={{ ...tit, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span>🗒️ Notas y seguimiento</span>
                      <label style={{ fontSize: 11, fontWeight: 400, color: "#888", display: "flex", gap: 4, alignItems: "center", cursor: "pointer" }}><input type="checkbox" checked={verAnuladas} onChange={e => setVerAnuladas(e.target.checked)} /> Ver anuladas</label>
                    </div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                      <select style={inp} value={form.tipo} onChange={e => setForm(f => ({ ...f, tipo: e.target.value }))}>
                        {Object.entries(NOTA_TIPOS).map(([k, v]) => <option key={k} value={k}>{v.icono} {v.label}</option>)}
                      </select>
                      <label style={{ fontSize: 12, color: "#888", display: "flex", alignItems: "center", gap: 6 }}>Próximo contacto
                        <input type="date" style={inp} value={form.proximo_contacto} onChange={e => setForm(f => ({ ...f, proximo_contacto: e.target.value }))} />
                      </label>
                    </div>
                    <textarea style={{ ...inp, width: "100%", minHeight: 60, resize: "vertical" }} placeholder="Qué hablaron, qué quedó pendiente…" value={form.texto} onChange={e => setForm(f => ({ ...f, texto: e.target.value }))} />
                    <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 6, marginBottom: 10 }}>
                      <button style={{ fontSize: 12, fontWeight: 600, padding: "7px 14px", borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardarNota}>{guardando ? "Guardando…" : "Guardar nota"}</button>
                    </div>
                    {notas.length === 0 ? <div style={{ fontSize: 12, color: "#aaa" }}>Sin notas todavía.</div> : notas.map(n => {
                      const anulada = n.estado === "anulado";
                      const t = NOTA_TIPOS[n.tipo] || NOTA_TIPOS.nota;
                      const vence = n.proximo_contacto && !n.hecho ? (n.proximo_contacto < hoy ? "vencido" : n.proximo_contacto === hoy ? "hoy" : "futuro") : null;
                      const puedeAnular = !anulada && (usuario?.rol === "superadmin" || n.usuario === usuario?.nombre_completo);
                      return (
                        <div key={n.id} style={{ display: "flex", gap: 10, padding: "8px 0", borderTop: "1px solid #f2f2f2", opacity: anulada ? 0.5 : 1 }}>
                          <div style={{ fontSize: 18 }}>{t.icono}</div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 13, color: "#333", whiteSpace: "pre-wrap", textDecoration: anulada ? "line-through" : "none" }}>{n.texto}</div>
                            <div style={{ fontSize: 11, color: "#999", marginTop: 2 }}>
                              {t.label} · {fmtFecha(n.created_at)}{n.usuario ? ` · ${n.usuario}` : ""}{anulada ? ` · anulada${n.usuario_anula ? ` por ${n.usuario_anula}` : ""}` : ""}
                            </div>
                            {n.proximo_contacto && (
                              <div style={{ marginTop: 4, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                                <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 10, background: n.hecho ? "#eafaf1" : vence === "vencido" ? "#fdecea" : vence === "hoy" ? "#fef3c7" : "#eff6ff", color: n.hecho ? "#1d8a4e" : vence === "vencido" ? "#c0392b" : vence === "hoy" ? "#b45309" : "#2563eb" }}>
                                  {n.hecho ? "✓ Hecho" : vence === "vencido" ? "Vencido" : vence === "hoy" ? "Hoy" : "Próximo contacto"} · {fmtISO(n.proximo_contacto)}
                                </span>
                                {!anulada && <label style={{ fontSize: 11, color: "#555", display: "flex", gap: 4, alignItems: "center", cursor: "pointer" }}><input type="checkbox" checked={!!n.hecho} onChange={e => marcarHecho(n, e.target.checked)} /> Hecho</label>}
                              </div>
                            )}
                          </div>
                          {puedeAnular && <button style={{ alignSelf: "flex-start", fontSize: 11, padding: "3px 8px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }} onClick={() => anularNota(n)}>Anular</button>}
                        </div>
                      );
                    })}
                  </div>

                  {/* Oportunidades */}
                  <div style={caja}>
                    <div style={tit}>💼 Oportunidades ({data.oportunidades.length})</div>
                    {data.oportunidades.length === 0 ? <div style={{ fontSize: 12, color: "#aaa" }}>Sin oportunidades en Ventas a realizar.</div> : data.oportunidades.map(o => {
                      const e = etapa(o.etapa);
                      return (
                        <div key={o.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12, padding: "5px 0", borderTop: "1px solid #f5f5f5" }}>
                          <span><span style={{ fontWeight: 700, color: e.color }}>{e.label}</span> · {fmtFecha(o.fecha)} · {o.origen === "manual" ? "manual" : o.origen === "regalos" ? "regalos" : "formulario"}{o.fecha_evento ? ` · evento ${o.fecha_evento}` : ""}</span>
                          <b style={{ color: "#333" }}>{o.monto === null ? "—" : money(o.monto)}</b>
                        </div>
                      );
                    })}
                  </div>

                  {/* Pedidos */}
                  <div style={caja}>
                    <div style={tit}>📦 Pedidos ({data.pedidos.length})</div>
                    {data.pedidos.length === 0 ? <div style={{ fontSize: 12, color: "#aaa" }}>Sin pedidos.</div> : data.pedidos.map(p => (
                      <div key={p.id} style={{ borderTop: "1px solid #f5f5f5" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 12, padding: "6px 0", cursor: "pointer", opacity: p.estado === "Anulado" ? 0.55 : 1 }} onClick={() => setAbiertos(a => ({ ...a, [p.id]: !a[p.id] }))}>
                          <span>{abiertos[p.id] ? "▾" : "▸"} {fmtISO(p.fecha)} · <b>{p.numero}</b> · {p.local} · {p.estado}{p.medioPago ? ` · ${p.medioPago}` : ""}{p.esManual ? " · manual" : ""}</span>
                          <b style={{ color: "#333", whiteSpace: "nowrap" }}>{money(p.total)}</b>
                        </div>
                        {abiertos[p.id] && (
                          <div style={{ fontSize: 12, color: "#555", padding: "0 0 8px 18px" }}>
                            {String(p.productos || "").split(", ").filter(Boolean).map((it, i) => <div key={i}>• {it}</div>)}
                            {p.motivoAnulacion && <div style={{ color: "#c0392b" }}>Anulado: {p.motivoAnulacion}</div>}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
          </div>
        </div>
      );
    }

    function VistaClientes({ usuario, onVolver }) {
      const [data, setData] = useState(null);   // { clientes, totalClientes, corporativos, particulares, calientes, ... }
      const [loading, setLoading] = useState(true);
      const [tipo, setTipo] = useState("");       // "" | corporativos | particulares
      const [orden, setOrden] = useState("total"); // total | ultima | cantidad | nombre
      const [temperatura, setTemperatura] = useState(""); // "" | caliente | tibio | frio | dormido
      const [buscar, setBuscar] = useState("");
      const [error, setError] = useState("");
      const [ficha, setFicha] = useState(null);           // cliente_key con la ficha abierta | null
      const [seguimientos, setSeguimientos] = useState([]);

      const money = (n) => "$" + Number(n || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const fmtFecha = (d) => d ? new Date(d).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" }) : "—";

      async function cargar() {
        setLoading(true); setError("");
        try { const res = await axios.get(`${API}/api/clientes`, { params: { tipo, orden, temperatura } }); setData(res.data); }
        catch (err) { setError(err.response?.data?.error || err.message); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, [tipo, orden, temperatura]);
      async function cargarSeguimientos() {
        try { const r = await axios.get(`${API}/api/clientes/seguimientos`); setSeguimientos(r.data); } catch (err) { /* el bloque queda vacío */ }
      }
      useEffect(() => { cargarSeguimientos(); }, []);

      const lista = (data?.clientes || []).filter(c => {
        const q = buscar.trim().toLowerCase();
        if (!q) return true;
        return (c.nombre || "").toLowerCase().includes(q)
          || (c.email || "").toLowerCase().includes(q)
          || (c.telefono || "").includes(q.replace(/\D/g, ""));
      });

      function exportar() {
        const datos = lista.map(c => ({
          "Nombre": c.nombre || "", "Email": c.email || "", "Teléfono": c.telefono || "", "Zona": c.zona || "",
          "Tipo": c.es_corporativo ? "Corporativo" : "Particular",
          "Temperatura": (TEMP_INFO[c.temperatura] || {}).label || c.temperatura || "",
          "Días desde última": Number(c.dias_desde_ultima),
          "Compras": Number(c.cantidad_compras), "Total gastado": Number(c.total_gastado),
          "Ticket promedio": Number(c.ticket_promedio), "Primera compra": fmtFecha(c.primera_compra), "Última compra": fmtFecha(c.ultima_compra),
        }));
        exportarExcel(`clientes_${new Date().toISOString().slice(0, 10)}.xlsx`, [{ name: "Clientes", data: datos }]);
      }

      const th = { padding: "8px 10px", fontSize: 11, fontWeight: 700, color: "#555", textAlign: "left", borderBottom: "2px solid #eee", whiteSpace: "nowrap", background: "#fafaf8", position: "sticky", top: 0 };
      const td = { padding: "7px 10px", fontSize: 12, color: "#333", borderBottom: "1px solid #f2f2f2", whiteSpace: "nowrap" };
      const sel = { fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff" };

      return (
        <div style={{ padding: 24, maxWidth: 1200, margin: "0 auto" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>👥 Clientes</div>
            <button style={{ fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
          </div>

          {/* Seguimientos pendientes (próximo contacto sin hacer): vencidos en rojo; abre la ficha */}
          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 12, marginBottom: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#333", marginBottom: 6 }}>
              📞 Seguimientos {seguimientos.length > 0 && <span style={{ fontWeight: 400, color: "#888" }}>({seguimientos.length}{seguimientos.filter(s => s.vencido).length ? ` · ${seguimientos.filter(s => s.vencido).length} vencidos` : ""})</span>}
            </div>
            {seguimientos.length === 0 ? <div style={{ fontSize: 12, color: "#aaa" }}>No hay seguimientos pendientes.</div> : (
              <div style={{ maxHeight: 220, overflowY: "auto" }}>
                {seguimientos.map(s => {
                  const t = NOTA_TIPOS[s.tipo] || NOTA_TIPOS.nota;
                  const color = s.vencido ? "#c0392b" : s.es_hoy ? "#b45309" : "#555";
                  return (
                    <div key={s.id} onClick={() => setFicha(s.cliente_key)} style={{ display: "flex", gap: 10, alignItems: "baseline", fontSize: 12, padding: "5px 4px", borderTop: "1px solid #f5f5f5", cursor: "pointer" }}>
                      <span style={{ width: 86, flexShrink: 0, fontWeight: 700, color }}>{s.vencido ? "⚠️ " : ""}{`${s.proximo_contacto.slice(8, 10)}/${s.proximo_contacto.slice(5, 7)}/${s.proximo_contacto.slice(0, 4)}`}</span>
                      <span style={{ fontWeight: 600, color: s.vencido ? "#c0392b" : "#333", flexShrink: 0 }}>{s.nombre}</span>
                      <span style={{ color: "#888", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.icono} {s.texto}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {data && (
            <>
              <div style={{ display: "flex", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "10px 16px" }}><div style={{ fontSize: 11, color: "#aaa" }}>CLIENTES</div><div style={{ fontSize: 20, fontWeight: 700, color: "#333" }}>{data.totalClientes}</div></div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "10px 16px" }}><div style={{ fontSize: 11, color: "#aaa" }}>CORPORATIVOS</div><div style={{ fontSize: 20, fontWeight: 700, color: "#6d28d9" }}>{data.corporativos}</div></div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "10px 16px" }}><div style={{ fontSize: 11, color: "#aaa" }}>PARTICULARES</div><div style={{ fontSize: 20, fontWeight: 700, color: "#333" }}>{data.particulares}</div></div>
              </div>
              {/* Contadores por temperatura — clickeables (atajo del filtro; se combinan con tipo). */}
              <div style={{ display: "flex", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
                {[["caliente", data.calientes], ["tibio", data.tibios], ["frio", data.frios], ["dormido", data.dormidos]].map(([k, n]) => {
                  const ti = TEMP_INFO[k]; const activo = temperatura === k;
                  return (
                    <button key={k} onClick={() => setTemperatura(activo ? "" : k)}
                      style={{ flex: "1 1 160px", textAlign: "left", cursor: "pointer", background: activo ? ti.bg : "#fff", border: `2px solid ${activo ? ti.color : "#eee"}`, borderRadius: 10, padding: "10px 16px" }}>
                      <div style={{ fontSize: 11, color: ti.color, fontWeight: 600 }}>{ti.emoji} {ti.label.toUpperCase()}</div>
                      <div style={{ fontSize: 20, fontWeight: 700, color: "#333" }}>{n}</div>
                    </button>
                  );
                })}
              </div>
              {/* Distribución por temperatura — barras horizontales (CSS, sin dependencia). */}
              <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 14, marginBottom: 16 }}>
                {[["caliente", data.calientes], ["tibio", data.tibios], ["frio", data.frios], ["dormido", data.dormidos]].map(([k, n]) => {
                  const ti = TEMP_INFO[k]; const pct = data.totalClientes > 0 ? Math.round((n / data.totalClientes) * 100) : 0;
                  return (
                    <div key={k} style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
                      <div style={{ width: 90, fontSize: 12, color: "#555" }}>{ti.emoji} {ti.label}</div>
                      <div style={{ flex: 1, background: "#f2f2f2", borderRadius: 4, height: 14, overflow: "hidden" }}>
                        <div style={{ width: `${pct}%`, height: "100%", background: ti.color, borderRadius: 4 }} />
                      </div>
                      <div style={{ width: 70, fontSize: 12, color: "#888", textAlign: "right" }}>{n} · {pct}%</div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 12, marginBottom: 16, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <select style={sel} value={tipo} onChange={e => setTipo(e.target.value)}>
              <option value="">Todos</option>
              <option value="particulares">Particulares</option>
              <option value="corporativos">Corporativos</option>
            </select>
            <select style={sel} value={temperatura} onChange={e => setTemperatura(e.target.value)}>
              <option value="">Temperatura: Todas</option>
              <option value="caliente">🔴 Calientes</option>
              <option value="tibio">🟡 Tibios</option>
              <option value="frio">🔵 Fríos</option>
              <option value="dormido">⚫ Dormidos</option>
            </select>
            <select style={sel} value={orden} onChange={e => setOrden(e.target.value)}>
              <option value="total">Orden: Total gastado</option>
              <option value="ultima">Orden: Última compra</option>
              <option value="cantidad">Orden: Cantidad de compras</option>
              <option value="nombre">Orden: Nombre</option>
            </select>
            <input style={{ ...sel, flex: 1, minWidth: 200 }} placeholder="Buscar por nombre, email o teléfono…" value={buscar} onChange={e => setBuscar(e.target.value)} />
            {lista.length > 0 && usuario?.rol !== "crm" && <button style={{ fontSize: 13, fontWeight: 600, padding: "7px 14px", borderRadius: 8, border: "none", background: "#2a7a4b", color: "#fff", cursor: "pointer" }} onClick={exportar}>📊 Exportar Excel</button>}
          </div>

          {error && <div style={{ background: "#fdecea", border: "1px solid #f5c6cb", color: "#c0392b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 16 }}>{error}</div>}

          <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 12 }}>
            {loading ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>Cargando…</div>
              : lista.length === 0 ? <div style={{ color: "#aaa", fontSize: 13, padding: 12 }}>No hay clientes para el filtro elegido.</div>
              : (
                <div style={{ overflowX: "auto", maxHeight: "65vh", overflowY: "auto" }}>
                  <table style={{ borderCollapse: "collapse", width: "100%" }}>
                    <thead>
                      <tr>
                        <th style={th}>Cliente</th><th style={th}>Estado</th><th style={th}>Email</th><th style={th}>Teléfono</th><th style={th}>Zona</th>
                        <th style={{ ...th, textAlign: "right" }}>Compras</th><th style={{ ...th, textAlign: "right" }}>Total gastado</th>
                        <th style={{ ...th, textAlign: "right" }}>Ticket prom.</th><th style={th}>Última</th><th style={th}>Primera</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lista.map(c => (
                        <tr key={c.cliente_key} onClick={() => setFicha(c.cliente_key)} style={{ cursor: "pointer" }} title="Ver ficha del cliente">
                          <td style={td}>{c.nombre || "—"}{c.es_corporativo && <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, padding: "1px 7px", borderRadius: 10, background: "#ede9fe", color: "#6d28d9" }}>Corporativo</span>}</td>
                          <td style={td}>
                            {(() => { const ti = TEMP_INFO[c.temperatura] || {}; return (
                              <><span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 10, background: ti.bg, color: ti.color }}>{ti.emoji} {ti.label}</span>
                              <span style={{ display: "block", fontSize: 10, color: "#aaa", marginTop: 2 }}>hace {c.dias_desde_ultima} día{Number(c.dias_desde_ultima) === 1 ? "" : "s"}</span></>
                            ); })()}
                          </td>
                          <td style={td}>{c.email || "—"}</td>
                          <td style={td}>{c.telefono || "—"}</td>
                          <td style={td}>{c.zona || "—"}</td>
                          <td style={{ ...td, textAlign: "right", fontWeight: 600 }}>{c.cantidad_compras}</td>
                          <td style={{ ...td, textAlign: "right", fontWeight: 700, color: "#2a7a4b" }}>{money(c.total_gastado)}</td>
                          <td style={{ ...td, textAlign: "right" }}>{money(c.ticket_promedio)}</td>
                          <td style={td}>{fmtFecha(c.ultima_compra)}</td>
                          <td style={td}>{fmtFecha(c.primera_compra)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
          </div>
          <div style={{ fontSize: 11, color: "#aaa", marginTop: 8 }}>Métricas sobre pedidos entregados. Cliente = email (o teléfono si no hay email). Tocá un cliente para ver su ficha.</div>
          {ficha && <FichaCliente clienteKey={ficha} usuario={usuario} onCerrar={() => setFicha(null)} onCambio={cargarSeguimientos} />}
        </div>
      );
    }

    // ─── VENTAS A REALIZAR (pipeline de oportunidades) — reusa la tabla cotizaciones ─────
    // Admin + superadmin. Etapas: pendiente (se muestra "Nueva") / contactado / cotizado / ganada / perdida.
    const OPP_ETAPAS = [
      { key: "pendiente", label: "Nueva", color: "#e8a33d" },
      { key: "contactado", label: "Contactado", color: "#3d7de8" },
      { key: "cotizado", label: "Cotizado", color: "#7c3aed" },
      { key: "ganada", label: "Ganada", color: "#1ea05a" },
      { key: "perdida", label: "Perdida", color: "#c0392b" },
    ];
    const OPP_FORM_VACIO = { cliente_nombre: "", empresa: "", email: "", telefono: "", personas: "", fecha_evento: "", zona: "", total_elegido: "", notas: "", estado: "pendiente" };
    function VistaVentasRealizar({ usuario, onVolver }) {
      const [lista, setLista] = useState([]);
      const [detalleAbierto, setDetalleAbierto] = useState({});   // id → detalle desplegado (todos los orígenes)
      const [clientesMap, setClientesMap] = useState({});
      const [clientesList, setClientesList] = useState([]);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState("");
      const [etapa, setEtapa] = useState("pendiente");
      const [modal, setModal] = useState(false);
      const [form, setForm] = useState(OPP_FORM_VACIO);
      const [guardando, setGuardando] = useState(false);
      const [buscaCli, setBuscaCli] = useState("");
      const [mensaje, setMensaje] = useState(null);
      const [ficha, setFicha] = useState(null);   // cliente_key con la ficha abierta | null

      const money = n => "$" + Number(n || 0).toLocaleString("es-AR");
      const diasDesde = v => v ? Math.max(0, Math.floor((Date.now() - new Date(v).getTime()) / 86400000)) : 0;

      async function cargar() {
        setLoading(true); setError("");
        try {
          const [rc, rcl] = await Promise.all([
            axios.get(`${API}/api/cotizaciones`),
            axios.get(`${API}/api/clientes`).catch(() => ({ data: { clientes: [] } })),
          ]);
          setLista(rc.data || []);
          const cl = rcl.data?.clientes || [];
          setClientesList(cl);
          const map = {}; cl.forEach(c => { if (c.cliente_key) map[c.cliente_key] = c; });
          setClientesMap(map);
        } catch (e) { setError("No se pudieron cargar las oportunidades."); }
        setLoading(false);
      }
      useEffect(() => { cargar(); }, []);

      function mostrarMensaje(t, tipo = "ok") { setMensaje({ t, tipo }); setTimeout(() => setMensaje(null), 3000); }
      const setCampo = (k, v) => setForm(f => ({ ...f, [k]: v }));

      async function moverEtapa(c, nuevo) {
        let motivo;
        if (nuevo === "perdida") {
          motivo = window.prompt("Motivo de la pérdida:");
          if (motivo === null) return;
          if (!motivo.trim()) { mostrarMensaje("El motivo es obligatorio", "error"); return; }
        }
        try {
          await axios.patch(`${API}/api/cotizaciones/${c.id}`, { estado: nuevo, ...(motivo !== undefined ? { motivo_perdida: motivo } : {}) });
          await cargar();
        } catch (e) { mostrarMensaje(e.response?.data?.error || "Error al mover de etapa", "error"); }
      }

      function elegirCliente(cli) {
        setForm(f => ({ ...f, cliente_nombre: cli.nombre || "", email: cli.email || "", telefono: cli.telefono || "" }));
        setBuscaCli("");
      }

      async function guardar() {
        if (!form.cliente_nombre.trim()) { mostrarMensaje("El nombre del cliente es obligatorio", "error"); return; }
        setGuardando(true);
        try {
          await axios.post(`${API}/api/ventas/oportunidades`, {
            cliente_nombre: form.cliente_nombre, empresa: form.empresa, email: form.email, telefono: form.telefono,
            personas: form.personas ? Number(form.personas) : null, fecha_evento: form.fecha_evento || null, zona: form.zona,
            total_elegido: form.total_elegido ? Number(form.total_elegido) : null, notas: form.notas, estado: form.estado,
            usuario: usuario.nombre_completo,
          });
          setModal(false); setForm(OPP_FORM_VACIO); await cargar(); mostrarMensaje("Oportunidad creada");
        } catch (e) { mostrarMensaje(e.response?.data?.error || "Error al crear", "error"); }
        setGuardando(false);
      }

      const porEtapa = k => lista.filter(c => (c.estado || "pendiente") === k);
      const totalEtapa = k => porEtapa(k).reduce((a, c) => a + Number(c.total_elegido || 0), 0);
      const cards = porEtapa(etapa);
      const cliFiltrados = buscaCli.trim() ? clientesList.filter(c => {
        const q = buscaCli.toLowerCase();
        return (c.nombre || "").toLowerCase().includes(q) || (c.email || "").toLowerCase().includes(q) || (c.telefono || "").includes(q.replace(/\D/g, ""));
      }).slice(0, 6) : [];

      const inp = { fontSize: 13, padding: "8px 10px", borderRadius: 8, border: "1px solid #ddd", width: "100%", boxSizing: "border-box", marginTop: 4 };
      const lbl = { fontSize: 12, color: "#555", fontWeight: 600, display: "block", marginBottom: 10 };

      return (
        <div style={{ padding: 24, maxWidth: 980, margin: "0 auto" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>💼 Ventas a realizar</div>
            <button style={{ fontSize: 13, fontWeight: 600, padding: "8px 14px", borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer" }} onClick={() => { setForm(OPP_FORM_VACIO); setBuscaCli(""); setModal(true); }}>+ Nueva oportunidad</button>
            <button style={{ marginLeft: "auto", fontSize: 13, padding: "8px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }} onClick={onVolver}>← Volver al panel</button>
          </div>

          {mensaje && <div style={{ background: mensaje.tipo === "error" ? "#fdecea" : "#eafaf1", border: `1px solid ${mensaje.tipo === "error" ? "#f5c6cb" : "#a3e4c4"}`, color: mensaje.tipo === "error" ? "#c0392b" : "#2a7a4b", borderRadius: 8, padding: 12, fontSize: 13, marginBottom: 12 }}>{mensaje.t}</div>}

          <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
            {OPP_ETAPAS.map(e => {
              const n = porEtapa(e.key).length, tot = totalEtapa(e.key), activo = etapa === e.key;
              return (
                <button key={e.key} onClick={() => setEtapa(e.key)} style={{ flex: "1 1 150px", textAlign: "left", cursor: "pointer", background: activo ? "#fff" : "#fafafa", border: `2px solid ${activo ? e.color : "#eee"}`, borderRadius: 10, padding: "10px 14px" }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: e.color }}>{e.label.toUpperCase()}</div>
                  <div style={{ fontSize: 18, fontWeight: 700, color: "#333" }}>{n}</div>
                  <div style={{ fontSize: 11, color: "#888" }}>{money(tot)}</div>
                </button>
              );
            })}
          </div>

          {error && <div style={{ color: "#c0392b", fontSize: 13, marginBottom: 8 }}>{error}</div>}
          {loading ? <div style={{ color: "#aaa", fontSize: 13 }}>Cargando…</div>
            : cards.length === 0 ? <div style={{ color: "#aaa", fontSize: 13 }}>No hay oportunidades en esta etapa.</div>
            : cards.map(c => {
              const cli = c.cliente_key ? clientesMap[c.cliente_key] : null;
              const ti = cli ? TEMP_INFO[cli.temperatura] : null;
              return (
                <div key={c.id} style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 14, marginBottom: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 600, color: "#333", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        {c.cliente_key
                          ? <span role="button" title="Ver ficha del cliente" onClick={() => setFicha(c.cliente_key)} style={{ cursor: "pointer", textDecoration: "underline", textDecorationColor: "#ddd", textUnderlineOffset: 3 }}>{c.cliente_nombre || "Sin nombre"}</span>
                          : (c.cliente_nombre || "Sin nombre")}{c.empresa ? <span style={{ color: "#888", fontWeight: 400 }}>· {c.empresa}</span> : null}
                        {esLeadRegalos(c)
                          ? <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 10, background: REGALOS_BADGE.bg, color: REGALOS_BADGE.color }}>{etiquetaRegalos(c)}</span>
                          : <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 10, background: c.origen === "manual" ? "#ede9fe" : "#fff4e8", color: c.origen === "manual" ? "#6d28d9" : "#d9701c" }}>{c.origen === "manual" ? "manual" : "formulario"}</span>}
                        {ti && <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 10, background: ti.bg, color: ti.color }}>{ti.emoji} {ti.label}</span>}
                      </div>
                      <div style={{ fontSize: 12, color: "#888", marginTop: 3 }}>
                        {c.fecha_evento ? `📅 ${c.fecha_evento}` : "sin fecha"}{c.personas ? ` · 👥 ${c.personas}` : ""}{c.zona ? ` · 📍 ${c.zona}` : ""} · hace {diasDesde(c.creada_en)} día(s){cli ? ` · cliente: ${money(cli.total_gastado)} gastados` : ""}
                      </div>
                      {(c.telefono || c.email) && (
                        <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, flexWrap: "wrap", fontSize: 12, color: "#555" }}>
                          {c.telefono && <span>📞 {c.telefono}</span>}
                          {c.telefono && linkWhatsAppAR(c.telefono) && <a href={linkWhatsAppAR(c.telefono)} target="_blank" rel="noopener noreferrer" style={{ fontSize: 11, fontWeight: 600, padding: "3px 9px", borderRadius: 6, background: "#25D366", color: "#fff", textDecoration: "none" }}>💬 WhatsApp</a>}
                          {c.email && <span style={{ marginLeft: c.telefono ? 6 : 0 }}>✉️ {c.email}</span>}
                          {c.email && <a href={`mailto:${c.email}`} style={{ fontSize: 11, fontWeight: 600, padding: "3px 9px", borderRadius: 6, background: "#2563eb", color: "#fff", textDecoration: "none" }}>Mail</a>}
                        </div>
                      )}
                      {c.estado === "perdida" && c.motivo_perdida && <div style={{ fontSize: 11, color: "#c0392b", marginTop: 3 }}>Perdida: {c.motivo_perdida}</div>}
                      {c.notas && <div style={{ fontSize: 12, color: "#666", marginTop: 3 }}>{c.notas}</div>}
                      <button type="button" onClick={() => setDetalleAbierto(d => ({ ...d, [c.id]: !d[c.id] }))}
                        style={{ marginTop: 6, fontSize: 12, fontWeight: 600, padding: "4px 10px", borderRadius: 6, border: `1px solid ${esLeadRegalos(c) ? REGALOS_BADGE.color : c.origen === "manual" ? "#6d28d9" : "#d9701c"}`, background: "#fff", color: esLeadRegalos(c) ? REGALOS_BADGE.color : c.origen === "manual" ? "#6d28d9" : "#d9701c", cursor: "pointer" }}>
                        {detalleAbierto[c.id] ? "Ocultar detalle ▴" : "Ver detalle ▾"}
                      </button>
                    </div>
                    <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <div style={{ fontSize: 16, fontWeight: 700, color: "#333" }}>{money(c.total_elegido)}</div>
                      <select value={c.estado || "pendiente"} onChange={e => moverEtapa(c, e.target.value)} style={{ marginTop: 6, fontSize: 12, padding: "5px 8px", borderRadius: 6, border: "1px solid #ddd" }}>
                        {OPP_ETAPAS.map(e => <option key={e.key} value={e.key}>{e.label}</option>)}
                      </select>
                    </div>
                  </div>
                  {detalleAbierto[c.id] && <div style={{ marginTop: 8 }}><DetalleCotizacion c={c} /></div>}{/* ancho completo, debajo de la fila */}
                </div>
              );
            })}

          {modal && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 100, padding: 16 }} onClick={() => setModal(false)}>
              <div style={{ background: "#fff", borderRadius: 12, padding: 24, width: 480, maxWidth: "100%", maxHeight: "92vh", overflowY: "auto" }} onClick={e => e.stopPropagation()}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#333", marginBottom: 14 }}>Nueva oportunidad</div>
                <label style={lbl}>Buscar cliente existente
                  <input style={inp} value={buscaCli} onChange={e => setBuscaCli(e.target.value)} placeholder="Nombre, email o teléfono…" />
                </label>
                {cliFiltrados.length > 0 && (
                  <div style={{ border: "1px solid #eee", borderRadius: 8, marginBottom: 10, maxHeight: 160, overflowY: "auto" }}>
                    {cliFiltrados.map(cl => (
                      <div key={cl.cliente_key} onClick={() => elegirCliente(cl)} style={{ padding: "8px 10px", borderBottom: "1px solid #f5f5f5", cursor: "pointer", fontSize: 12 }}>
                        <b>{cl.nombre}</b> · {cl.email || cl.telefono || "—"} {TEMP_INFO[cl.temperatura] ? TEMP_INFO[cl.temperatura].emoji : ""}
                      </div>
                    ))}
                  </div>
                )}
                <label style={lbl}>Cliente *<input style={inp} value={form.cliente_nombre} onChange={e => setCampo("cliente_nombre", e.target.value)} /></label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <label style={lbl}>Empresa<input style={inp} value={form.empresa} onChange={e => setCampo("empresa", e.target.value)} /></label>
                  <label style={lbl}>Personas<input type="number" style={inp} value={form.personas} onChange={e => setCampo("personas", e.target.value)} /></label>
                  <label style={lbl}>Email<input style={inp} value={form.email} onChange={e => setCampo("email", e.target.value)} /></label>
                  <label style={lbl}>Teléfono<input style={inp} value={form.telefono} onChange={e => setCampo("telefono", e.target.value)} /></label>
                  <label style={lbl}>Fecha del evento<input type="date" style={inp} value={form.fecha_evento} onChange={e => setCampo("fecha_evento", e.target.value)} /></label>
                  <label style={lbl}>Zona<input style={inp} value={form.zona} onChange={e => setCampo("zona", e.target.value)} /></label>
                  <label style={lbl}>Monto cotizado<input type="number" style={inp} value={form.total_elegido} onChange={e => setCampo("total_elegido", e.target.value)} /></label>
                  <label style={lbl}>Etapa
                    <select style={inp} value={form.estado} onChange={e => setCampo("estado", e.target.value)}>
                      {OPP_ETAPAS.filter(e => e.key !== "perdida").map(e => <option key={e.key} value={e.key}>{e.label}</option>)}
                    </select>
                  </label>
                </div>
                <label style={lbl}>Notas<textarea style={{ ...inp, minHeight: 50, resize: "vertical" }} value={form.notas} onChange={e => setCampo("notas", e.target.value)} /></label>
                <div style={{ display: "flex", gap: 8 }}>
                  <button style={{ flex: 1, padding: 10, borderRadius: 8, border: "none", background: guardando ? "#ccc" : "#F68B32", color: "#fff", fontSize: 13, fontWeight: 600, cursor: guardando ? "default" : "pointer" }} disabled={guardando} onClick={guardar}>{guardando ? "Guardando…" : "Crear oportunidad"}</button>
                  <button style={{ padding: "10px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", fontSize: 13, cursor: "pointer" }} onClick={() => setModal(false)}>Cancelar</button>
                </div>
              </div>
            </div>
          )}
          {ficha && <FichaCliente clienteKey={ficha} usuario={usuario} onCerrar={() => setFicha(null)} />}
        </div>
      );
    }

    // ─── PANEL PRINCIPAL ─────────────────────────────────────────────────
    function PanelApp({ usuario }) {
      const [pedidosRaw, setPedidosRaw] = useState([]);
      const [pedidosLocales, setPedidosLocales] = useState({});
      const [pedidosManuales, setPedidosManuales] = useState([]);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState(null);
      // Si la sesión venció y vuelve a entrar el mismo usuario, arranca en la vista / pestaña donde estaba.
      const [vistaPrevia] = useState(() => tomarVistaPrevia(usuario.username));
      const [tab, setTab] = useState(vistaPrevia?.tab || "retiro-at");
      const [vista, setVista] = useState(vistaPrevia?.vista || "panel");
      useEffect(() => { guardarVistaActual(usuario.username, vista, tab); }, [vista, tab]);
      // Nivel de acceso por rol. esAdmin: solo admin (plata/administración). esGestion:
      // admin o encargado (operación completa). Los operarios (a_thomas/french) no son ni uno ni otro.
      const esSuperadmin = usuario.rol === "superadmin";
      const esAdmin = usuario.rol === "admin" || esSuperadmin;   // ambos ven el menú admin
      const esGestion = esAdmin || ["encargado", "solo_lectura"].includes(usuario.rol);
      const emergencia = !!usuario.modoLectura;                  // sesión de emergencia (mail caído): oculta el menú entero
      const soloLectura = emergencia || usuario.rol === "solo_lectura";   // no puede modificar (oculta acciones de escritura)
      // Comercial (crm): panel en LECTURA + alta de pedidos nuevos + Clientes + Ventas a realizar. Nada más (el backend lo
      // limita con una lista cerrada de rutas; acá solo se ocultan las acciones y las secciones).
      const esCrm = usuario.rol === "crm";
      const soloLecturaPanel = soloLectura || esCrm;   // oculta botones de acción del panel (sin sacarle "Nuevo pedido" al crm)
      const [filtroFecha, setFiltroFecha] = useState("");
      const [filtroZona, setFiltroZona] = useState("");
      const [expandido, setExpandido] = useState(null);
      const [menuAbierto, setMenuAbierto] = useState(false);
      const [menuGrupo, setMenuGrupo] = useState("");
      const [filtroFinDesde, setFiltroFinDesde] = useState(DESDE_7_DIAS); // rango de FETCH a /api/reportes/pedidos (default últimos 7 días)
      const [filtroFinHasta, setFiltroFinHasta] = useState(HOY);
      const [filtroRepartidor, setFiltroRepartidor] = useState("");
      const [filtroFinLocal, setFiltroFinLocal] = useState("");
      const [facturando, setFacturando] = useState(null);
      const [pedidoEmailMP, setPedidoEmailMP] = useState(null);
      const [facturaVersion, setFacturaVersion] = useState(0);
      const [rvDesde, setRvDesde] = useState(DESDE_7_DIAS);   // default últimos 7 días; vacío = toda la historia
      const [rvHasta, setRvHasta] = useState(HOY);
      const [rvMedio, setRvMedio] = useState("");
      const [rvRepartidor, setRvRepartidor] = useState("");
      const [rvLocal, setRvLocal] = useState("");
      const [rvTipo, setRvTipo] = useState(""); // "" = todos, "retiro" | "delivery" (por p.tabActual)
      // Reporte de reservas: pedidos activos a futuro (no cerrados). Default desde = HOY.
      const [rrDesde, setRrDesde] = useState(HOY);
      const [rrHasta, setRrHasta] = useState("");
      const [rrMedio, setRrMedio] = useState("");
      const [rrRepartidor, setRrRepartidor] = useState("");
      const [rrLocal, setRrLocal] = useState("");
      const [rrTipo, setRrTipo] = useState(""); // "" = todos, "retiro" | "delivery" (por p.tabActual)
      const [rrTurno, setRrTurno] = useState("");   // filtro turno en Reporte de reservas ("" = todos)
      const [tabFin, setTabFin] = useState("entregados");
      const [rpDesde, setRpDesde] = useState(DESDE_7_DIAS);   // default últimos 7 días; vacío = toda la historia
      const [rpHasta, setRpHasta] = useState(HOY);
      const [rpLocal, setRpLocal] = useState(""); // "" = ambos; mismo criterio que reporteVentas (p.local)
      const [rpCategoria, setRpCategoria] = useState("");   // "" = todas; filtro por categoría TN (top-level)
      // Mapa NOMBRE(clave tolerante) → categoría top-level del catálogo TN. null = todavía no cargado.
      // Se trae EN VIVO (catálogo COMPLETO, sin filtrar por precio) solo para el reporte de productos.
      const [catVentasMap, setCatVentasMap] = useState(null);
      // Reporte fusionado (vendido / por vender) — solo admin. Rango libre que cruza hoy.
      const [rfDesde, setRfDesde] = useState(DESDE_7_DIAS);   // default: últimos 7 días
      const [rfHasta, setRfHasta] = useState(HOY);            // (el usuario puede ampliar el rango)
      const [rfLocal, setRfLocal] = useState("");                   // "" = ambos
      const [prodFecha, setProdFecha] = useState(HOY);
      const [prodLocal, setProdLocal] = useState("todos");
      const [prodTurno, setProdTurno] = useState(""); // filtro turno en Análisis de producción ("" = todos)
      // Tablero de cocina (demanda de produccion + stock por local)
      // Fecha como RANGO [desde, hasta]; default HOY..HOY (= comportamiento de un día).
      const [cocinaDesde, setCocinaDesde] = useState(HOY);
      const [cocinaHasta, setCocinaHasta] = useState(HOY);
      const [cocinaLocal, setCocinaLocal] = useState("todos");
      const [cocinaTurno, setCocinaTurno] = useState(""); // filtro turno en tablero de cocina ("" = todos)
      const [cocinaCant, setCocinaCant] = useState({});
      const [descartar, setDescartar] = useState(null); // { clave, cantidad, fecha } de la fila abierta
      const [stockData, setStockData] = useState([]);
      const [stockLoading, setStockLoading] = useState(false);
      const [stockError, setStockError] = useState(null);
      const [dashDesde, setDashDesde] = useState(lunesDeLaSemana(HOY));
      const [dashHasta, setDashHasta] = useState(HOY);
      const [dashModo, setDashModo] = useState("semana");
      const [dashOrigen, setDashOrigen] = useState("todos");
      const [editandoProductos, setEditandoProductos] = useState(null);
      const [productosOverride, setProductosOverride] = useState({});
      const [pedidosDatosOverride, setPedidosDatosOverride] = useState({});
      // Datos históricos para las vistas de reportes (leen toda la base por
      // rango de fechas vía /api/reportes/pedidos, sin la ventana de 7 días).
      const [repPedidos, setRepPedidos] = useState([]);
      const [repLoading, setRepLoading] = useState(false);
      const [repError, setRepError] = useState(null);
      // Reporte de pedidos por repartidor y zona (solo admin). Default últimos 7 días.
      const [zonasDesde, setZonasDesde] = useState(DESDE_7_DIAS);
      const [zonasHasta, setZonasHasta] = useState(HOY);
      const [zonasRepartidor, setZonasRepartidor] = useState(""); // "" = todos
      const [zonasArea, setZonasArea] = useState("");             // "" = todas ("1".."10")
      const [zonasData, setZonasData] = useState(null);           // { repartidores, totales, costoArea, pedidos }
      const [zonasLoading, setZonasLoading] = useState(false);
      const [zonasError, setZonasError] = useState(null);
      const [zonasRefetch, setZonasRefetch] = useState(0);        // bump para re-pedir el reporte tras guardar costos
      const [costosEdit, setCostosEdit] = useState({});           // inputs editables { "1".."10": string }
      const [costosGuardando, setCostosGuardando] = useState(false);
      const [costosMsg, setCostosMsg] = useState("");
      const menuRef = useRef(null);
const [facturasMap, setFacturasMap] = useState({});
      const [productos, setProductos] = useState([]);
      const [categorias, setCategorias] = useState([]);
      const [loadingProductos, setLoadingProductos] = useState(false);
      const [busqueda, setBusqueda] = useState("");
      const [categoriaFiltro, setCategoriaFiltro] = useState("");
      const [carrito, setCarrito] = useState([]);
      const [form, setForm] = useState(FORM_INICIAL);
      // "Cargar pedido" desde el chat de WhatsApp (drawer o pantalla): abre Nuevo pedido con nombre y teléfono.
      useEffect(() => {
        const h = (e) => {
          const d = e.detail || {};
          setVista("panel"); setTab("nuevo");
          setForm(f => ({ ...f, cliente: d.nombre || f.cliente, telefono: d.telefono || f.telefono }));
        };
        window.addEventListener("wa:cargar-pedido", h);
        return () => window.removeEventListener("wa:cargar-pedido", h);
      }, []);
      const [areaManual, setAreaManual] = useState("");   // alta manual: área asignada a mano (override del reporte de zonas). "" = sin asignar.
      const [descuentoRetiro, setDescuentoRetiro] = useState(false);   // alta manual: toggle 10% OFF Retiro (descuento DERIVADO, no ítem del carrito).
      const [envioZona, setEnvioZona] = useState("");                  // alta manual: zona de envío elegida ("" = sin envío).
      const [cotizacion, setCotizacion] = useState(null);              // alta manual: mini-modal "Crear cotización" ({ validaHasta, error, generando }) o null.
      const [pedidoCreado, setPedidoCreado] = useState(false);   // false o el número del pedido recién creado (ej. "#M123")
      const [creandoPedido, setCreandoPedido] = useState(false);
      const creandoPedidoRef = useRef(false);   // guarda contra doble click antes de que React re-renderice el botón
      const [errorAlta, setErrorAlta] = useState("");
      // Autocompletar cliente por email (solo alta manual): datos del último pedido de ese mail.
      const [clienteSugerido, setClienteSugerido] = useState(null);
      const [buscandoCliente, setBuscandoCliente] = useState(false);
      // Autocompletar cliente por teléfono (solo alta manual): puede haber varios clientes con el mismo número.
      const [clientesTel, setClientesTel] = useState([]);
      const [clienteTelIdx, setClienteTelIdx] = useState(0);
      const [buscandoTel, setBuscandoTel] = useState(false);
      const timerTel = useRef(null);            // debounce de la búsqueda mientras se tipea
      const ultimaBusquedaTel = useRef("");     // descarta respuestas viejas si el número cambió
      // "📋 Cargar pedido desde texto" (alta manual): el asistente PRECARGA el formulario; nunca crea el pedido.
      const [textoPedido, setTextoPedido] = useState("");
      const [leyendoTexto, setLeyendoTexto] = useState(false);
      const [errorTexto, setErrorTexto] = useState("");
      const [lecturaTexto, setLecturaTexto] = useState(null);   // { avisos, pendientes: renglones para elegir / no encontrados } o null
      const [marcasTexto, setMarcasTexto] = useState(null);     // { campos: [...], valores: {campo: valor precargado} } o null
      const versionAlta = useRef(0);   // cambia con cada cambio del formulario o del carrito: si cambió mientras se leía el texto, no se pisa
      useEffect(() => { versionAlta.current++; }, [form, carrito]);
      useEffect(() => {   // pedido creado → se limpia lo del texto (crearPedido ya resetea el formulario)
        if (pedidoCreado) { setTextoPedido(""); setLecturaTexto(null); setMarcasTexto(null); setErrorTexto(""); }
      }, [pedidoCreado]);
      const [comandasImpresas, setComandasImpresas] = useState({});
      const [sobreError, setSobreError] = useState("");
      // Tandas de reparto (Fase 1)
      const [tandas, setTandas] = useState([]);            // metadata de tandas (GET /api/tandas)
      const [modoTandaLocal, setModoTandaLocal] = useState(null); // local fijado al entrar en "armar tanda" (null = modo off)
      const [seleccionTanda, setSeleccionTanda] = useState([]);   // ids de pedidos elegidos para la tanda
      const [confirmandoTanda, setConfirmandoTanda] = useState(false); // modal abierto
      const [tandaRepartidor, setTandaRepartidor] = useState("");
      const [tandaNombre, setTandaNombre] = useState("");
      const [tandaError, setTandaError] = useState("");
      const [tandaVistaLocal, setTandaVistaLocal] = useState("A. Thomas"); // local mostrado en la vista "Tandas activas"
      const [repartidoresLista, setRepartidoresLista] = useState(REPARTIDORES_DEFAULT);
      const [varNombre, setVarNombre] = useState("");
      const [varPrecio, setVarPrecio] = useState("");
      const [varCantidad, setVarCantidad] = useState("1");

      async function cargarProductosOverride() {
        // UNA sola llamada batch en vez de 1 GET por pedido (evita ERR_INSUFFICIENT_RESOURCES).
        // El backend devuelve { [id]: { productos, total_num } }, misma forma que se consumía.
        try {
          const res = await axios.get(`${API}/api/pedidos/productos-all`);
          setProductosOverride(res.data || {});
        } catch(e) {}
      }

      async function asegurarCatalogo() {
        if (productos.length === 0) {
          setLoadingProductos(true);
          try {
            const [resP, resC] = await Promise.all([axios.get(`${API}/api/products`), axios.get(`${API}/api/categories`)]);
            setProductos(resP.data.filter(p => p.variants?.[0]?.price));
            setCategorias(resC.data.filter(c => c.parent === null));
          } catch(e) {}
          setLoadingProductos(false);
        }
      }

      useEffect(() => {
        Promise.all([
          axios.get(`${API}/api/orders`),
          axios.get(`${API}/api/estados`),
          axios.get(`${API}/api/pedidos-manuales`),
        ]).then(async ([resOrders, resEstados, resManuales]) => {
          setPedidosRaw(resOrders.data);
          const locales = {};
          resOrders.data.forEach(p => {
            locales[p.id] = resEstados.data[p.id] || { estado: "Por empaquetar", repartidor: "Sin asignar", tabManual: null, fechaManual: null, franjaManual: null, cobrar: p.payment_status !== "paid", sobre: false, tarjeta: "no", tandaId: null };
          });
          resManuales.data.forEach(p => {
            locales[p.id] = resEstados.data[p.id] || { estado: "Por empaquetar", repartidor: "Sin asignar", tabManual: null, fechaManual: null, franjaManual: null, cobrar: p.cobrar, sobre: false, tarjeta: "no", tandaId: null };
          });
          setPedidosLocales(locales);
          setPedidosManuales(resManuales.data);

          // Inicializar overrides de datos desde estados
          const datosInit = {};
          Object.entries(resEstados.data).forEach(([id, est]) => {
            const ov = {};
            if (est.clienteOverride) ov.cliente = est.clienteOverride;
            if (est.telefonoOverride) ov.telefono = est.telefonoOverride;
            if (est.direccionOverride) ov.direccion = est.direccionOverride;
            if (est.barrioOverride) ov.barrio = est.barrioOverride;
            if (est.zonaOverride) ov.zona = est.zonaOverride;
            if (est.medioPagoOverride) ov.medioPago = est.medioPagoOverride;
            if (est.notaOverride !== undefined && est.notaOverride !== null) ov.nota = est.notaOverride;
            if (est.codigoPagoOverride) ov.codigoPago = est.codigoPagoOverride;
            if (est.medioPagoOtroOverride) ov.medioPagoOtro = est.medioPagoOtroOverride;
            if (Object.keys(ov).length > 0) datosInit[id] = ov;
          });
setPedidosDatosOverride(datosInit);
          // Inicializar contador de comandas impresas desde la base
          const comandasInit = {};
          Object.entries(resEstados.data).forEach(([id, est]) => {
            if (est.comandasImpresas && est.comandasImpresas > 0) comandasInit[id] = est.comandasImpresas;
          });
          setComandasImpresas(comandasInit);    try { const resRep = await axios.get(`${API}/api/repartidores`); setRepartidoresLista(resRep.data.map(r => r.nombre)); } catch(e) {}
          axios.get(`${API}/api/tandas`).then(r => setTandas(r.data)).catch(() => {});
          setLoading(false);
          axios.get(`${API}/api/facturas-all`).then(resF => {
            const grouped = {};
            resF.data.forEach(f => { if (!grouped[f.pedido_id]) grouped[f.pedido_id] = []; grouped[f.pedido_id].push(f); });
            const map = {};
            Object.entries(grouped).forEach(([pid, facturas]) => {
              const emitidas = facturas.filter(f => !f.tipo.includes("NOTA DE CREDITO"));
              const ncs = facturas.filter(f => f.tipo.includes("NOTA DE CREDITO"));
              if (emitidas.length > ncs.length) { const a = emitidas[emitidas.length - 1]; map[pid] = `${a.tipo} Nº ${a.numero}`; }
            });
            setFacturasMap(map);
          }).catch(console.error);
          cargarProductosOverride();
        }).catch(() => { setError("Error conectando con Tienda Nube"); setLoading(false); });
      }, []);

      useEffect(() => {
        const refrescar = async () => {
          try {
            const [resOrders, resManuales, resEstados] = await Promise.all([
              axios.get(`${API}/api/orders`),
              axios.get(`${API}/api/pedidos-manuales`),
              axios.get(`${API}/api/estados`),
            ]);
            setPedidosRaw(resOrders.data);
            setPedidosManuales(resManuales.data);
            const comandasRefresh = {};
            Object.entries(resEstados.data).forEach(([id, est]) => {
              if (est.comandasImpresas && est.comandasImpresas > 0) comandasRefresh[id] = est.comandasImpresas;
            });
            setComandasImpresas(prev => ({ ...prev, ...comandasRefresh }));
            setPedidosLocales(prev => {
              const nuevo = { ...prev };
              resOrders.data.forEach(p => { if (!nuevo[p.id]) nuevo[p.id] = { estado: "Por empaquetar", repartidor: "Sin asignar", tabManual: null, fechaManual: null, franjaManual: null, cobrar: p.payment_status !== "paid", sobre: false, tarjeta: "no" }; });
              resManuales.data.forEach(p => { if (!nuevo[p.id]) nuevo[p.id] = { estado: "Por empaquetar", repartidor: "Sin asignar", tabManual: null, fechaManual: null, franjaManual: null, cobrar: p.cobrar, sobre: false, tarjeta: "no" }; });
              return nuevo;
            });
          } catch (err) { console.warn("Auto-refresh falló:", err.message); }
        };
        return intervaloVisible(refrescar, 30000, 60000);   // oculta: cada 60 s, así siguen el beep y el título de pedido nuevo
      }, []);

      const idsPedidosVistosRef = useRef(null);
      useEffect(() => {
        if (loading) return;
        const idsActuales = new Set([...pedidosRaw.map(p => String(p.id)), ...pedidosManuales.map(p => String(p.id))]);
        if (idsPedidosVistosRef.current === null) { idsPedidosVistosRef.current = idsActuales; return; }
        const nuevos = [...idsActuales].filter(id => !idsPedidosVistosRef.current.has(id));
        if (nuevos.length > 0) { reproducirBeep(); document.title = `🔔 ${nuevos.length} nuevo${nuevos.length > 1 ? "s" : ""} - Piccadely`; }
        idsPedidosVistosRef.current = idsActuales;
      }, [pedidosRaw, pedidosManuales, loading]);

      useEffect(() => {
        function restaurarTitulo() { document.title = "Piccadely Panel"; }
        window.addEventListener("focus", restaurarTitulo);
        window.addEventListener("click", restaurarTitulo);
        return () => { window.removeEventListener("focus", restaurarTitulo); window.removeEventListener("click", restaurarTitulo); };
      }, []);

      useEffect(() => {
        if (tab === "nuevo" && productos.length === 0) {
          setLoadingProductos(true);
          Promise.all([axios.get(`${API}/api/products`), axios.get(`${API}/api/categories`)]).then(([resP, resC]) => {
            setProductos(resP.data.filter(p => p.variants?.[0]?.price));
            setCategorias(resC.data.filter(c => c.parent === null));
            setLoadingProductos(false);
          }).catch(() => setLoadingProductos(false));
        }
      }, [tab]);

      useEffect(() => {
        function handleClick(e) { if (menuRef.current && !menuRef.current.contains(e.target)) setMenuAbierto(false); }
        document.addEventListener("mousedown", handleClick);
        return () => document.removeEventListener("mousedown", handleClick);
      }, []);

      // ─── REPORTES: traer datos históricos del backend por rango ──────────
      // Se dispara al entrar a una vista de reporte y al cambiar su rango.
      // El dashboard pide desde el inicio del período anterior (con un día de
      // margen) para que la comparación "vs anterior" tenga datos completos.
      // Catálogo TN (EN VIVO, COMPLETO sin filtrar por precio) → mapa nombre→categoría TOP-LEVEL,
      // solo para el reporte de productos vendidos. Degradación: si TN falla, mapa vacío ({}) y todo
      // cae en "Sin categoría" sin romper el reporte.
      useEffect(() => {
        if (vista !== "reporteProductos" || catVentasMap !== null) return;
        let cancelado = false;
        Promise.all([axios.get(`${API}/api/products`), axios.get(`${API}/api/categories`)])
          .then(([resP, resC]) => {
            if (cancelado) return;
            const byId = {};
            (resC.data || []).forEach(c => { byId[c.id] = c; });
            const topLevelDe = (cat) => {
              let node = byId[cat?.id] || cat;
              const seen = new Set();
              while (node && node.parent != null && byId[node.parent] && !seen.has(node.id)) {
                seen.add(node.id); node = byId[node.parent];
              }
              return node?.name?.es || cat?.name?.es || "";
            };
            const mapa = {};
            (resP.data || []).forEach(prod => {
              const nombre = prod?.name?.es;
              if (!nombre) return;
              const ult = prod.categories?.[prod.categories.length - 1];   // convención del catálogo: la última
              const categoria = (ult ? topLevelDe(ult) : "") || "Sin categoría";
              // Clave por el name.es base (productos sin variante de tamaño ya matchean acá).
              mapa[claveProducto(nombre)] = categoria;
              // Los productos con variantes de tamaño entran al pedido como "Base (Mediana - ...)".
              // Indexamos también el nombre + cada sufijo, reusando los MISMOS literales que usa
              // normalizarProducto (SUFIJOS_TAMANO), así la clave coincide con la que busca el reporte.
              for (const suf of Object.values(SUFIJOS_TAMANO)) {
                mapa[claveProducto(`${nombre} ${suf}`)] = categoria;
              }
            });
            setCatVentasMap(mapa);
          })
          .catch(() => { if (!cancelado) setCatVentasMap({}); });   // TN caído → sin categorías, no rompe el reporte
        return () => { cancelado = true; };
      }, [vista, catVentasMap]);

      useEffect(() => {
        if (vista !== "reporteVentas" && vista !== "reporteProductos" && vista !== "reporteFusionado" && vista !== "dashboard" && vista !== "finalizados") return;
        let desde, hasta;
        if (vista === "reporteVentas") { desde = rvDesde || REPORTE_FECHA_MIN; hasta = rvHasta || HOY; }
        else if (vista === "reporteProductos") { desde = rpDesde || REPORTE_FECHA_MIN; hasta = rpHasta || HOY; }
        else if (vista === "reporteFusionado") { desde = rfDesde || REPORTE_FECHA_MIN; hasta = rfHasta || restarDias(HOY, -30); }
        else if (vista === "finalizados") { desde = filtroFinDesde || REPORTE_FECHA_MIN; hasta = filtroFinHasta || HOY; }
        else { const { prevDesde } = rangoAnterior(dashModo, dashDesde, dashHasta); desde = restarDias(prevDesde, 1); hasta = dashHasta; }
        if (desde > hasta) { setRepPedidos([]); setRepError("El rango de fechas es inválido (desde es posterior a hasta)."); setRepLoading(false); return; }
        let cancelado = false;
        setRepLoading(true); setRepError(null);
        // Solo el reporte fusionado pide también los no finalizados (Por vender).
        const paramsRep = { desde, hasta };
        if (vista === "reporteFusionado") paramsRep.incluirActivos = 1;
        // Finalizados → Anulados: también los anulados sin fecha de entrega o con fecha futura (no entran por rango).
        if (vista === "finalizados") paramsRep.anuladosFueraDeRango = 1;
        // Dashboard ejecutivo y Reporte de ventas consumen el endpoint admin-only; el resto
        // (reservas/productos/finalizados/fusionado) va por el general (requireAuth).
        const endpointRep = (vista === "dashboard" || vista === "reporteVentas") ? "/api/reportes/ventas-admin" : "/api/reportes/pedidos";
        axios.get(`${API}${endpointRep}`, { params: paramsRep })
          .then(res => {
            if (cancelado) return;
            setRepPedidos(res.data); setRepLoading(false);
            // Finalizados lee por rango y puede traer pedidos fuera de la ventana de /api/orders
            // (no están en pedidosLocales). Sembramos su estado resuelto para que los handlers
            // de la card (cambiar cobrar, reabrir) manden el objeto completo y no corrompan estado.
            // tab/fecha/franja van vacíos: el COALESCE del backend conserva lo guardado.
            if (vista === "finalizados") {
              setPedidosLocales(prev => {
                const nuevo = { ...prev };
                res.data.forEach(p => {
                  if (!nuevo[p.id]) nuevo[p.id] = { estado: p.estado, repartidor: p.repartidor, cobrar: !!p.cobrar, tabManual: "", fechaManual: "", franjaManual: "" };
                });
                return nuevo;
              });
            }
          })
          .catch(() => { if (!cancelado) { setRepPedidos([]); setRepError("No se pudieron cargar los datos históricos. Reintentá o revisá la conexión."); setRepLoading(false); } });
        return () => { cancelado = true; };
      }, [vista, rvDesde, rvHasta, rpDesde, rpHasta, rfDesde, rfHasta, dashDesde, dashHasta, dashModo, filtroFinDesde, filtroFinHasta]);

      // ─── ZONAS: reporte por repartidor y área (GET /api/reportes/zonas) ──
      // Se carga al entrar a la vista y al cambiar el rango. Filtros repartidor/área
      // son client-side (solo acotan lo mostrado). El token JWT lo agrega el interceptor.
      useEffect(() => {
        if (vista !== "zonas") return;
        const desde = zonasDesde || REPORTE_FECHA_MIN;
        const hasta = zonasHasta || HOY;
        if (desde > hasta) { setZonasData(null); setZonasError("El rango de fechas es inválido (desde es posterior a hasta)."); setZonasLoading(false); return; }
        let cancelado = false;
        setZonasLoading(true); setZonasError(null);
        axios.get(`${API}/api/reportes/zonas`, { params: { desde, hasta } })
          .then(res => { if (!cancelado) { setZonasData(res.data); setZonasLoading(false); } })
          .catch(err => { if (!cancelado) { setZonasData(null); setZonasError(err.response?.data?.error || "No se pudo cargar el reporte de zonas. Reintentá."); setZonasLoading(false); } });
        return () => { cancelado = true; };
      }, [vista, zonasDesde, zonasHasta, zonasRefetch]);

      // Costos de área: al entrar a la vista, GET /api/costos-areas y poblá los inputs.
      useEffect(() => {
        if (vista !== "zonas") return;
        let cancelado = false;
        axios.get(`${API}/api/costos-areas`)
          .then(res => { if (!cancelado) { const e = {}; for (let n = 1; n <= 10; n++) e[n] = String(res.data?.[n] ?? 1); setCostosEdit(e); } })
          .catch(() => {});
        return () => { cancelado = true; };
      }, [vista]);

      // Guardar los 10 costos -> PATCH -> "Guardado ✓" + re-pedir el reporte (recalcula Total costo).
      async function guardarCostosAreas() {
        const costos = {};
        for (let n = 1; n <= 10; n++) {
          const v = Number(costosEdit[n]);
          if (!Number.isFinite(v) || v < 0) { setCostosMsg("⚠️ Todos los costos deben ser números ≥ 0."); setTimeout(() => setCostosMsg(""), 3000); return; }
          costos[n] = v;
        }
        setCostosGuardando(true); setCostosMsg("");
        try {
          await axios.patch(`${API}/api/costos-areas`, { costos });
          setCostosMsg("Guardado ✓");
          setZonasRefetch(x => x + 1); // recalcula Total costo con los nuevos valores
          setTimeout(() => setCostosMsg(""), 2500);
        } catch (e) {
          setCostosMsg("⚠️ " + (e.response?.data?.error || "No se pudo guardar."));
          setTimeout(() => setCostosMsg(""), 4000);
        } finally { setCostosGuardando(false); }
      }

      // ─── COCINA: stock por local (GET /api/stock) ────────────────────────
      // Se carga al entrar a la vista y al cambiar el local. El token JWT lo
      // agrega el interceptor global de axios (auth-utils), igual que repPedidos.
      useEffect(() => {
        if (vista !== "cocina") return;
        let cancelado = false;
        setStockLoading(true); setStockError(null);
        const params = cocinaLocal !== "todos" ? { local: cocinaLocal } : {};
        axios.get(`${API}/api/stock`, { params })
          .then(res => { if (!cancelado) { setStockData(res.data); setStockLoading(false); } })
          .catch(() => { if (!cancelado) { setStockData([]); setStockError("No se pudo cargar el stock. Reintentá o revisá la conexión."); setStockLoading(false); } });
        return () => { cancelado = true; };
      }, [vista, cocinaLocal]);

      // Refetch silencioso (sin spinner) para reconciliar tras producir.
      async function recargarStock() {
        try {
          const params = cocinaLocal !== "todos" ? { local: cocinaLocal } : {};
          const res = await axios.get(`${API}/api/stock`, { params });
          setStockData(res.data);
        } catch { /* dejamos el valor optimista si el refetch falla */ }
      }

      // Producir: optimista (suma al instante) + POST; si falla, revierte y avisa.
      async function producirCocina(clave, cantidadStr) {
        const cantidad = Number(cantidadStr);
        if (!Number.isFinite(cantidad) || cantidad <= 0) return;
        if (cocinaLocal === "todos") return; // el stock es por local
        const fecha = HOY;
        const snapshot = stockData;
        setStockData(curr => {
          const copia = curr.map(it => ({ ...it, porFecha: [...it.porFecha] }));
          let item = copia.find(it => it.clave_producto === clave);
          if (!item) { item = { clave_producto: clave, total_disponible: 0, porFecha: [] }; copia.push(item); }
          item.total_disponible += cantidad;
          const pf = item.porFecha.find(f => f.fecha_produccion === fecha && f.local === cocinaLocal);
          if (pf) pf.cantidad += cantidad;
          else item.porFecha.push({ fecha_produccion: fecha, local: cocinaLocal, cantidad });
          item.porFecha.sort((a, b) => (a.fecha_produccion < b.fecha_produccion ? -1 : 1));
          return copia;
        });
        setCocinaCant(prev => { const n = { ...prev }; delete n[clave]; return n; });
        try {
          await axios.post(`${API}/api/stock/producir`, { local: cocinaLocal, clave_producto: clave, cantidad });
          await recargarStock();
        } catch (e) {
          setStockData(snapshot); // revertir
          alert("No se pudo registrar la producción. " + (e.response?.data?.error || ""));
        }
      }

      // Descartar: baja stock por merma/perecedero (piccadas hechas que no se vendieron).
      // Confirma (destructivo), optimista (resta al instante) + POST; si falla, revierte.
      // fecha = "" -> FIFO general (lote más viejo); fecha concreta -> ese lote puntual.
      async function descartarStock(clave, cantidadStr, fecha) {
        const cantidad = Number(cantidadStr);
        if (!Number.isFinite(cantidad) || cantidad <= 0) return;
        if (cocinaLocal === "todos") return; // el stock es por local
        if (!window.confirm(`¿Descartar ${cantidad} ${cantidad === 1 ? "unidad" : "unidades"} de "${clave}"? Es para piccadas hechas que no se vendieron y no se puede deshacer.`)) return;
        const snapshot = stockData;
        setStockData(curr => {
          const copia = curr.map(it => ({ ...it, porFecha: it.porFecha.map(f => ({ ...f })) }));
          const item = copia.find(it => it.clave_producto === clave);
          if (!item) return curr;
          let restante = cantidad;
          // FIFO sobre los lotes candidatos (todos, o solo el de la fecha elegida).
          const lotes = item.porFecha
            .filter(f => !fecha || f.fecha_produccion === fecha)
            .sort((a, b) => (a.fecha_produccion < b.fecha_produccion ? -1 : 1));
          for (const f of lotes) {
            if (restante <= 0) break;
            const usar = Math.min(restante, f.cantidad);
            f.cantidad -= usar;
            restante -= usar;
          }
          item.porFecha = item.porFecha.filter(f => f.cantidad > 0);
          item.total_disponible = item.porFecha.reduce((a, f) => a + f.cantidad, 0);
          return copia;
        });
        setDescartar(null);
        try {
          await axios.post(`${API}/api/stock/descartar`, { local: cocinaLocal, clave_producto: clave, cantidad, fecha_produccion: fecha || undefined });
          await recargarStock();
        } catch (e) {
          setStockData(snapshot); // revertir
          alert("No se pudo descartar del stock. " + (e.response?.data?.error || ""));
        }
      }

      const pedidosProcesados = useMemo(() => [
        ...pedidosRaw.map(p => {
          const zona = p.fulfillments?.[0]?.shipping?.option?.name || "Sin zona";
          const { fecha, franja } = parsearFranja(p.owner_note);
          // Envío TN como ítem "Envío" (TN no lo manda; se calcula por diferencia). Se agrega al
          // string Y a las líneas crudas, para que el modal Editar productos tome su precio.
          const envioTN = calcularEnvioTN(p);
          const lineasTN = p.products.map(pr => `${pr.name} x${pr.quantity}`);
          const prodsRawTN = Array.isArray(p.products) ? [...p.products] : [];
          if (envioTN > 0) { lineasTN.push("Envío x1"); prodsRawTN.push({ name: "Envío", price: envioTN, quantity: 1 }); }
          const prods = lineasTN.join(", ");
          const local = pedidosLocales[p.id] || { estado: "Por empaquetar", repartidor: "Sin asignar", tabManual: null, fechaManual: null, franjaManual: null, cobrar: false };
          const tabAuto = clasificarPedido(p);
          const tabActual = local.tabManual || tabAuto;
          const totalNum = Number(p.total);
          const ov = productosOverride[String(p.id)];
          const ovDatos = pedidosDatosOverride[String(p.id)] || {};
          const direccionOriginal = `${p.shipping_address?.address || ""} ${p.shipping_address?.number || ""}${p.shipping_address?.floor ? ` ${p.shipping_address.floor}` : ""}`.trim();
          return {
            id: p.id, numero: `#${p.number}`,
            cliente: ovDatos.cliente || p.contact_name,
            telefono: ovDatos.telefono || p.contact_phone,
            direccion: ovDatos.direccion || direccionOriginal,
            barrio: ovDatos.barrio || p.shipping_address?.locality || p.shipping_address?.city || "",
            zona: ovDatos.zona || zona,
            fecha, franja, fechaDisplay: local.fechaManual || fecha, franjaDisplay: local.franjaManual || franja || "Sin franja",
            productos: ov ? ov.productos : prods,
            productosRaw: prodsRawTN,   // líneas crudas de TN (+ ítem "Envío" con su costo) para el modal Editar productos
            lineas: ov ? (ov.lineas || null) : null,   // renglones con precio guardados al editar productos (o null)
            totalNum: ov ? Number(ov.total_num) : totalNum,
            total: ov ? `$${Number(ov.total_num).toLocaleString("es-AR")}` : `$${totalNum.toLocaleString("es-AR")}`,
            pago: p.payment_status === "paid" ? "Pagado" : "Pendiente",
            medioPago: ovDatos.medioPago || medioPagoLabel(p.gateway), medioPagoOtro: ovDatos.medioPagoOtro || "", gateway: p.gateway,
            esTakeaway: p.fulfillments?.[0]?.shipping?.type === "pickup",
            estado: local.estado, repartidor: local.repartidor, cobrar: local.cobrar, sobre: !!local.sobre, tarjeta: local.tarjeta || "no", tandaId: local.tandaId ?? null,
            areaManual: ovDatos.areaManual !== undefined ? ovDatos.areaManual : (local.areaManual ?? p.areaManual ?? null),
            tabActual, local: localLabel(tabActual),
            nota: ovDatos.nota !== undefined ? ovDatos.nota : (p.note || ""),
            esManual: false, esCorporativo: false, entreCalles: "",
            // Cupón de descuento TN (solo lectura; manuales no tienen -> null/0)
            cuponCodigo: p.coupon?.[0]?.code || null,
            cuponTipo: p.coupon?.[0]?.type || null,
            descuentoMonto: parseFloat(p.discount_coupon || p.discount || 0) || 0,
            transaccionMP: p.gateway_id || p.transactions?.[0]?.id || null,
            codigoPago: ovDatos.codigoPago !== undefined ? ovDatos.codigoPago : (p.gateway_id ? String(p.gateway_id) : (p.transactions?.[0]?.id ? String(p.transactions[0].id) : "")),
            identificacion: p.contact_identification || p.identification?.number || "", razonSocialFactura: p.billing_business_name || "", esFacturaA: p.billing_customer_type === "company" && p.billing_document_type === "cuit", email: ovDatos.email !== undefined ? ovDatos.email : (p.contact_email || ""),
          };
        }),
        ...pedidosManuales.map(p => {
          const local = pedidosLocales[p.id] || { estado: "Por empaquetar", repartidor: "Sin asignar", tabManual: null, fechaManual: null, franjaManual: null, cobrar: p.cobrar };
          const tabActual = local.tabManual || p.tabActual;
          const ov = productosOverride[String(p.id)];
          const ovDatos = pedidosDatosOverride[String(p.id)] || {};
          return {
            ...p,
            esCorporativo: ovDatos.esCorporativo !== undefined ? ovDatos.esCorporativo : (p.esCorporativo || false),
            cliente: ovDatos.cliente !== undefined ? ovDatos.cliente : p.cliente,
            telefono: ovDatos.telefono !== undefined ? ovDatos.telefono : p.telefono,
            direccion: ovDatos.direccion !== undefined ? ovDatos.direccion : p.direccion,
            barrio: ovDatos.barrio !== undefined ? ovDatos.barrio : p.barrio,
            zona: ovDatos.zona !== undefined ? ovDatos.zona : p.zona,
            medioPago: ovDatos.medioPago !== undefined ? ovDatos.medioPago : p.medioPago,
            medioPagoOtro: ovDatos.medioPagoOtro || "",
            nota: ovDatos.nota !== undefined ? ovDatos.nota : (p.nota || ""),
            email: ovDatos.email !== undefined ? ovDatos.email : (p.email || ""),
            estado: local.estado, repartidor: local.repartidor, sobre: !!local.sobre, tarjeta: local.tarjeta || "no", tandaId: local.tandaId ?? null,
            areaManual: ovDatos.areaManual !== undefined ? ovDatos.areaManual : (local.areaManual ?? p.areaManual ?? null),
            cobrar: local.cobrar !== undefined ? local.cobrar : p.cobrar,
            tabActual, local: localLabel(tabActual),
            fechaDisplay: local.fechaManual || p.fecha, franjaDisplay: local.franjaManual || p.franja || "Sin franja",
            identificacion: p.identificacion || "", email: p.email || "",
            codigoPago: ovDatos.codigoPago !== undefined ? ovDatos.codigoPago : (p.codigoPago || ""),
            productos: ov ? ov.productos : p.productos,
            lineas: ov ? (ov.lineas || null) : (p.lineas || null),   // renglones con precio: de la edición, si no del alta
            totalNum: ov ? Number(ov.total_num) : p.totalNum,
            total: ov ? `$${Number(ov.total_num).toLocaleString("es-AR")}` : p.total,
          };
        }),
      ], [pedidosRaw, pedidosManuales, pedidosLocales, productosOverride, pedidosDatosOverride]);

      const pedidosActivos = pedidosProcesados.filter(p => {
        const estado = pedidosLocales[p.id]?.estado || p.estado;
        if (estado === "Entregado" || estado === "Anulado") return false;
        return true;
      });

      const pedidosFinalizados = pedidosProcesados.filter(p => {
        const est = pedidosLocales[p.id]?.estado || p.estado;
        return est === "Entregado" || est === "Anulado";
      });

      const fechas = [...new Set(pedidosActivos.filter(p => p.fechaDisplay).map(p => p.fechaDisplay))].sort();
      const zonas = [...new Set(pedidosActivos.map(p => p.zona))].sort();

      const filtrados = pedidosActivos.filter(p => {
        if (p.tabActual !== tab) return false;
        if (filtroFecha && p.fechaDisplay !== filtroFecha) return false;
        if (filtroZona && p.zona !== filtroZona) return false;
        return true;
      });

      const porFranja = {};
      filtrados.forEach(p => {
        const key = p.fechaDisplay ? `${p.fechaDisplay}|${p.franjaDisplay}` : `sin-fecha|${p.franjaDisplay}`;
        if (!porFranja[key]) porFranja[key] = [];
        porFranja[key].push(p);
      });
    const franjas = Object.keys(porFranja).sort((a, b) => {
      const aSinFecha = a.startsWith("sin-fecha");
      const bSinFecha = b.startsWith("sin-fecha");
      if (aSinFecha && !bSinFecha) return -1;
      if (!aSinFecha && bSinFecha) return 1;
      return a.localeCompare(b);
    });
      function actualizarLocal(id, cambios) {
      setPedidosLocales(prev => { const nuevo = { ...prev, [id]: { ...prev[id], ...cambios } }; guardarEstadoDB(id, nuevo[id], usuario.nombre_completo); return nuevo; });
    }
    // ─── ANULAR EN BLOQUE pedidos activos viejos ──────────────────────
      async function anularPasadosHasta() {
        setMenuAbierto(false);
        const corte = window.prompt("Anular todos los pedidos ACTIVOS con fecha hasta (incluida) esta fecha.\nFormato AAAA-MM-DD:", "2026-05-27");
        if (!corte) return;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(corte)) { alert("Fecha inválida. Usá AAAA-MM-DD, ej: 2026-05-27."); return; }
        const objetivo = pedidosActivos.filter(p => p.fechaDisplay && p.fechaDisplay <= corte);
        if (objetivo.length === 0) { alert(`No hay pedidos activos con fecha hasta ${corte}.`); return; }
        if (!window.confirm(`Vas a ANULAR ${objetivo.length} pedido(s) activo(s) con fecha hasta ${corte}.\n\n• NO se les manda mail al cliente.\n• La caja no se toca.\n• Quedan en la pestaña "Anulados" y se pueden reabrir.\n\n¿Confirmás?`)) return;
        let ok = 0, fail = 0;
        for (const p of objetivo) {
          const est = pedidosLocales[p.id] || {};
          try {
            await axios.post(`${API}/api/estados/${p.id}`, {
              estado: "Anulado", repartidor: est.repartidor || "Sin asignar",
              tabManual: est.tabManual ?? null, fechaManual: est.fechaManual ?? null,
              franjaManual: est.franjaManual ?? null, cobrar: est.cobrar ?? false,
              silencioso: true, motivoAnulacion: "Anulación masiva por antigüedad", usuario: usuario.nombre_completo,
            });
            ok++;
          } catch { fail++; }
        }
        alert(`✅ ${ok} pedido(s) anulado(s)${fail ? `, ${fail} fallaron` : ""}.\nRecargá para actualizar.`);
        window.location.reload();
      }
      function actualizarLocalSinGuardar(id, cambios) {
        setPedidosLocales(prev => ({ ...prev, [id]: { ...prev[id], ...cambios } }));
      }
      function guardarLocalEnDB(id) {
      setPedidosLocales(prev => { if (prev[id]) guardarEstadoDB(id, prev[id], usuario.nombre_completo); return prev; });
    }
      function cambiarEstado(p, e) {
      e.stopPropagation();
      const id = p.id;
      const requiereCodigo = ["Mercado Pago", "Rappi", "MP Delivery", "Pedidos Ya"].includes(p.medioPago);
      const sinCodigo = !p.codigoPago || !String(p.codigoPago).trim();
      if (requiereCodigo && sinCodigo) {
        const seguir = window.confirm(`⚠️ FALTA CÓDIGO\n\nEl pedido ${p.numero} (${p.medioPago}) no tiene código de pago cargado.\nVerificá que el pago esté confirmado antes de continuar.\n\n¿Cambiar el estado igual?`);
        if (!seguir) return;
      }
      setPedidosLocales(prev => {
        const nuevoEstado = nextEstado(prev[id]?.estado || "Por empaquetar");
        const nuevo = { ...prev, [id]: { ...prev[id], estado: nuevoEstado } };
        guardarEstadoDB(id, nuevo[id], usuario.nombre_completo); return nuevo;
      });
    }

      async function anularPedido(p, e) {
        e.stopPropagation();
        try {
          const factRes = await axios.get(`${API}/api/facturas/${p.id}`);
          const activas = factRes.data.filter(f => !f.tipo.includes("NOTA DE CREDITO"));
          const ncs = factRes.data.filter(f => f.tipo.includes("NOTA DE CREDITO"));
          if (activas.length > ncs.length) { alert("⚠️ Este pedido tiene una factura activa. Primero anulá la factura con nota de crédito desde el botón 🧾 Facturar."); return; }
        } catch(err) { console.error(err); }
        const motivo = window.prompt("Motivo de la anulación:");
        if (motivo === null || !motivo.trim()) return; // obligatorio: sin motivo no se anula
        actualizarLocal(p.id, { estado: "Anulado", motivoAnulacion: motivo.trim() });
      }

      function cambiarRepartidor(id, valor) { actualizarLocal(id, { repartidor: valor }); }
      function cambiarTab(id, valor) { actualizarLocal(id, { tabManual: valor }); }
      function cambiarCobrar(id, valor) { actualizarLocal(id, { cobrar: valor }); }
      // Marcador "tarjeta de regalo" (3 estados): no -> pendiente -> hecha -> no.
      // Ciclo optimista + PATCH dedicado. No pasa por /api/estados (no pisa estado/
      // repartidor) y sobrevive al poll de 30s, que no sobrescribe entradas existentes
      // de pedidosLocales. Si el PATCH falla, revierte y muestra el error.
      const TARJETA_SIGUIENTE = { no: "pendiente", pendiente: "hecha", hecha: "no" };
      async function ciclarTarjeta(id) {
        const previo = pedidosLocales[id]?.tarjeta || "no";
        const nuevo = TARJETA_SIGUIENTE[previo] || "pendiente";
        actualizarLocalSinGuardar(id, { tarjeta: nuevo });
        try {
          await axios.patch(`${API}/api/orders/${id}/tarjeta`, { tarjeta: nuevo });
        } catch (err) {
          actualizarLocalSinGuardar(id, { tarjeta: previo });
          setSobreError("No se pudo guardar la tarjeta. Reintentá.");
          setTimeout(() => setSobreError(""), 3000);
        }
      }

      // ─── TANDAS DE REPARTO (Fase 1) ──────────────────────────────────
      const avisoTanda = (msg) => { setTandaError(msg); setTimeout(() => setTandaError(""), 3500); };
      function entrarModoTanda() { setModoTandaLocal(localLabel(tab)); setSeleccionTanda([]); }
      function salirModoTanda() { setModoTandaLocal(null); setSeleccionTanda([]); }
      function toggleSeleccionTanda(id) {
        setSeleccionTanda(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
      }
      // Crea la tanda en el backend (POST /api/tandas) y la agrega a la lista local.
      // Reusada por el panel (confirmarTanda) y por el mapa (Fase 2). Devuelve la tanda creada.
      async function crearTanda({ pedidoIds, local, repartidor, nombre }) {
        const res = await axios.post(`${API}/api/tandas`, { nombre: nombre || null, repartidor, local, pedidoIds, usuario: usuario.nombre_completo });
        const tanda = res.data;
        setTandas(prev => [tanda, ...prev]);
        return tanda;
      }
      async function confirmarTanda() {
        if (!tandaRepartidor) { avisoTanda("Elegí un repartidor."); return; }
        if (seleccionTanda.length === 0) return;
        const ids = seleccionTanda;
        try {
          const tanda = await crearTanda({ pedidoIds: ids, local: modoTandaLocal, repartidor: tandaRepartidor, nombre: tandaNombre });
          ids.forEach(id => actualizarLocalSinGuardar(id, { tandaId: tanda.id })); // optimista: muestran su T{n}
          setConfirmandoTanda(false); setTandaNombre(""); setTandaRepartidor("");
          salirModoTanda();
        } catch (err) {
          avisoTanda("No se pudo crear la tanda. Reintentá.");
        }
      }
      // Agrega los pedidos seleccionados a una tanda 'armada' existente (inverso del quitar).
      // Optimista: les pone el tandaId al instante; si el backend rechaza alguno (carrera:
      // ya en tanda u otro local) lo revierte y avisa.
      async function agregarPedidosATanda(tandaId) {
        if (!tandaId || seleccionTanda.length === 0) return;
        const ids = [...seleccionTanda];
        ids.forEach(id => actualizarLocalSinGuardar(id, { tandaId }));
        salirModoTanda();
        try {
          const res = await axios.post(`${API}/api/tandas/${tandaId}/pedidos`, { pedidoIds: ids, usuario: usuario.nombre_completo });
          const rechazados = res.data?.rechazados || [];
          if (rechazados.length) {
            rechazados.forEach(r => actualizarLocalSinGuardar(r.id, { tandaId: null }));
            avisoTanda(`${rechazados.length} pedido(s) no se pudieron agregar (ya en tanda u otro local).`);
          }
        } catch (err) {
          ids.forEach(id => actualizarLocalSinGuardar(id, { tandaId: null }));
          avisoTanda("No se pudieron agregar los pedidos a la tanda. Reintentá.");
        }
      }
      // Optimista con revert: aplica cambios locales, dispara el PATCH y si falla revierte.
      async function patchTanda(t, body, aplicar, revertir) {
        aplicar();
        try {
          await axios.patch(`${API}/api/tandas/${t.id}`, { ...body, usuario: usuario.nombre_completo });
        } catch (err) {
          revertir();
          avisoTanda("No se pudo actualizar la tanda. Reintentá.");
        }
      }
      function despacharTanda(t) {
        const ids = pedidosProcesados.filter(p => p.tandaId === t.id).map(p => p.id);
        const previos = ids.map(id => ({ id, estado: pedidosLocales[id]?.estado, repartidor: pedidosLocales[id]?.repartidor }));
        patchTanda(t, { estado: "en_reparto" },
          () => { setTandas(prev => prev.map(x => x.id === t.id ? { ...x, estado: "en_reparto" } : x)); ids.forEach(id => actualizarLocalSinGuardar(id, { estado: "En camino", repartidor: t.repartidor })); },
          () => { setTandas(prev => prev.map(x => x.id === t.id ? { ...x, estado: "armada" } : x)); previos.forEach(pv => actualizarLocalSinGuardar(pv.id, { estado: pv.estado, repartidor: pv.repartidor })); });
      }
      function entregarTanda(t) {
        if (!window.confirm(`¿Marcar la Tanda #${t.id} como entregada? Sus pedidos pasan a Entregado.`)) return;
        const ids = pedidosProcesados.filter(p => p.tandaId === t.id).map(p => p.id);
        const previos = ids.map(id => ({ id, estado: pedidosLocales[id]?.estado }));
        patchTanda(t, { estado: "entregada" },
          () => { setTandas(prev => prev.map(x => x.id === t.id ? { ...x, estado: "entregada" } : x)); ids.forEach(id => actualizarLocalSinGuardar(id, { estado: "Entregado" })); },
          () => { setTandas(prev => prev.map(x => x.id === t.id ? { ...x, estado: "en_reparto" } : x)); previos.forEach(pv => actualizarLocalSinGuardar(pv.id, { estado: pv.estado })); });
      }
      function deshacerTanda(t) {
        if (!window.confirm(`¿Deshacer la Tanda #${t.id}? Sus pedidos vuelven al pool (no cambia su estado).`)) return;
        const ids = pedidosProcesados.filter(p => p.tandaId === t.id).map(p => p.id);
        patchTanda(t, { estado: "cancelada" },
          () => { setTandas(prev => prev.map(x => x.id === t.id ? { ...x, estado: "cancelada" } : x)); ids.forEach(id => actualizarLocalSinGuardar(id, { tandaId: null })); },
          () => { setTandas(prev => prev.map(x => x.id === t.id ? { ...x, estado: t.estado } : x)); ids.forEach(id => actualizarLocalSinGuardar(id, { tandaId: t.id })); });
      }
      async function quitarDeTanda(id) {
        const previo = pedidosLocales[id]?.tandaId ?? null;
        actualizarLocalSinGuardar(id, { tandaId: null });
        try {
          await axios.patch(`${API}/api/orders/${id}/tanda`, { tandaId: null });
        } catch (err) {
          actualizarLocalSinGuardar(id, { tandaId: previo });
          avisoTanda("No se pudo quitar el pedido de la tanda. Reintentá.");
        }
      }
      // Card de pedido activo (reusada por el panel y por la vista "Tandas activas").
      // seleccionable = true sólo en modo "armar tanda" del panel (muestra checkbox).
      function renderCardPedidoActivo(p, seleccionable) {
                    const estadoActual = pedidosLocales[p.id]?.estado || "Por empaquetar";
                    const repartidorActual = pedidosLocales[p.id]?.repartidor || "Sin asignar";
                    const tabActual = pedidosLocales[p.id]?.tabManual || p.tabActual;
                    const fechaManual = pedidosLocales[p.id]?.fechaManual || p.fecha || "";
                    const franjaManual = pedidosLocales[p.id]?.franjaManual || p.franja || "";
                    const cobrar = pedidosLocales[p.id]?.cobrar;
                    const tarjetaActual = pedidosLocales[p.id]?.tarjeta || "no";
                    const tui = ({
                      no:        { stroke: "#9ca3af", bg: "transparent", title: "No lleva tarjeta" },
                      pendiente: { stroke: "#dc2626", bg: "#fde8e8",     title: "Lleva tarjeta — pendiente" },
                      hecha:     { stroke: "#499342", bg: "#eaf3de",     title: "Tarjeta hecha" },
                    })[tarjetaActual] || { stroke: "#9ca3af", bg: "transparent", title: "No lleva tarjeta" };
                    const abierto = expandido === p.id;
                    const esCorp = p.esManual && p.esCorporativo; // violeta clarito (solo manuales corporativos)
                    const ec = ESTADO_COLORS[estadoActual] || { bg: "#f0f0e8", text: "#555" };
                    const ahora = new Date();
                    const fechaPedido = p.fechaDisplay || "";
                    const franjaMatch = (p.franjaDisplay || "").match(/(\d{1,2}):(\d{2})/);
                    const horaInicio = franjaMatch ? new Date(`${fechaPedido}T${String(franjaMatch[1]).padStart(2,"0")}:${franjaMatch[2]}:00`) : null;
                    const minutosVencido = horaInicio ? Math.floor((ahora - horaInicio) / 60000) : 0;
                    const estaProximo = horaInicio && ahora >= new Date(horaInicio.getTime() - 60 * 60000) && ahora < horaInicio && fechaPedido === HOY && estadoActual !== "En camino" && estadoActual !== "Entregado";
const estaVencido = horaInicio && ahora >= horaInicio && fechaPedido === HOY && estadoActual !== "En camino" && estadoActual !== "Entregado";
                    // Pedido de TN con pago NO aprobado (rechazado/en análisis/pendiente). NO aplica a manuales
                    // (su "Pendiente" es cobro al entregar, no un rechazo). Al aprobarse el pago pasa a "Pagado" solo.
                    const mostrarRevisarPago = !p.esManual && p.pago !== "Pagado";
                    return (
                      <div key={p.id} style={{ ...s.fila, ...(abierto ? s.filaAbierta : {}), ...(!abierto && esCorp && !estaVencido && !estaProximo && !mostrarRevisarPago ? { background: "#ede9fe" } : {}), ...(!abierto && mostrarRevisarPago && !estaVencido && !estaProximo ? { background: "#f5b7b1", borderLeft: "4px solid #922b21" } : {}), ...(estaVencido ? { background: "#f5b7b1", borderLeft: "4px solid #922b21" } : estaProximo ? { background: "#fdecea", borderLeft: "4px solid #c0392b" } : {}) }}>
                        <div style={{ ...s.filaTop, ...(abierto && esCorp ? { background: "#ede9fe" } : {}) }} onClick={() => toggleExpandido(p.id)}>
                          {seleccionable && p.local === modoTandaLocal && !p.tandaId && (
                            <input type="checkbox" checked={seleccionTanda.includes(p.id)} onClick={e => e.stopPropagation()} onChange={() => toggleSeleccionTanda(p.id)} style={{ marginRight: 8, transform: "scale(1.25)", cursor: "pointer" }} />
                          )}
                          <span style={{ ...s.cel, flex: 1.2 }}>
                            <span style={s.numero}>{p.numero}</span>{p.tandaId && <span title={`En la tanda #${p.tandaId}`} style={{ fontSize: 11, fontWeight: 700, background: "#7c3aed", color: "#fff", padding: "1px 7px", borderRadius: 4, marginLeft: 6 }}>T{p.tandaId}</span>}{mostrarRevisarPago && <span style={s.revisarPagoBadge} title="El pago de este pedido NO está aprobado en Tienda Nube">⚠️ REVISAR PAGO</span>}{!comandasImpresas[p.id] && <span style={s.nuevoBadge}>● NUEVO</span>} {p.cliente}
                            {cobrar && <span style={s.cobrarBadge}>COBRAR</span>}
                            {p.esManual && <span style={{ ...s.cobrarBadge, background: "#7c3aed" }}>MANUAL</span>}
                            {productosOverride[String(p.id)] && <span style={{ ...s.cobrarBadge, background: "#7c3aed" }}>EDITADO</span>}
                            {p.esFacturaA && <span style={{ ...s.cobrarBadge, background: "#009ee3" }}>FACTURA A</span>}
                            {!p.fechaDisplay && <span style={{ ...s.cobrarBadge, background: "#c0392b" }} title="El pedido no trae fecha de entrega: cargala en Fecha de entrega">📅 SIN FECHA: cargala</span>}
                          </span>
                          <span style={{ ...s.cel, flex: 1, color: "#555" }}>{p.telefono}</span>
                          <span style={{ ...s.cel, flex: 2 }}>{p.direccion}</span>
                          <span style={{ ...s.cel, flex: 1, color: "#666" }}>{p.barrio}</span>
                          <span style={{ ...s.cel, flex: 1.2 }}><span style={s.zonaTag}>{p.zona}</span></span>
                          <span style={{ ...s.cel, flex: 0.8, textAlign: "right", fontWeight: 600 }}>{p.total}</span>
                          <span style={{ ...s.cel, flex: 1, textAlign: "center", color: "#555" }}>{p.fechaDisplay ? new Date(p.fechaDisplay+"T12:00:00").toLocaleDateString("es-AR",{day:"numeric",month:"short"}) : "—"}</span>
                          <span style={{ ...s.cel, flex: 0.9, textAlign: "center" }}><span style={s.franjaTag}>{p.franjaDisplay}</span></span>
                          <span style={{ ...s.cel, flex: 0.8, textAlign: "center" }}><span style={{ ...s.estadoTag, background: ec.bg, color: ec.text }}>{estadoActual}</span></span>
                          <button title={tui.title} disabled={esCrm} onClick={e => { e.stopPropagation(); if (!esCrm) ciclarTarjeta(p.id); }}
                            style={{ background: tui.bg, border: "none", borderRadius: 6, cursor: "pointer", padding: "4px 6px", marginLeft: 4, display: "inline-flex", alignItems: "center", lineHeight: 0 }}>
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={tui.stroke} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <rect x="2" y="4" width="20" height="16" rx="2" />
                              <path d="m22 7-10 5L2 7" />
                            </svg>
                          </button>
                          <span style={s.chevron}>{abierto ? "▲" : "▼"}</span>
                        </div>
                        {/* Sin fecha de entrega: la nota del cliente suele traer el día/horario ("antes de las 15 hs", "el sábado"). */}
                        {!p.fechaDisplay && p.nota && (
                          <div style={{ margin: "0 12px 8px", padding: "6px 10px", background: "#fff4e5", border: "1px solid #f0c98a", borderRadius: 6, fontSize: 12, color: "#8a5a00" }}>
                            📝 <strong>Nota del cliente:</strong> {p.nota}
                          </div>
                        )}
                        {abierto && (
                          <div style={s.detalle}>
                            {mostrarRevisarPago && (
                              <div style={{ background: "#f5b7b1", border: "1px solid #922b21", borderRadius: 8, padding: "10px 12px", marginBottom: 12, color: "#922b21", fontSize: 13, fontWeight: 600 }}>
                                ⚠️ REVISAR PAGO — el pago de este pedido NO está aprobado en Tienda Nube. Verificá antes de entregar.
                              </div>
                            )}
                            {/* Comercial (crm): todo el detalle en solo lectura (el fieldset deshabilita inputs, selects y checkboxes). */}
                            <fieldset disabled={esCrm} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                            {/* DATOS EDITABLES */}
                            <div style={{ fontSize: 10, fontWeight: 700, color: "#F68B32", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8 }}>
                              📋 Datos del pedido <span style={{ color: "#aaa", fontWeight: 400 }}>(guardado automático al salir del campo)</span>
                            </div>
                            <div style={{ ...s.detalleGrid, marginBottom: 14 }}>
                              {p.esManual && (
                                <div style={{ ...s.detalleBloque, gridColumn: "span 2" }}>
                                  <div style={s.detalleLabel}>Tipo de pedido</div>
                                  <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 13 }} onClick={e => e.stopPropagation()}>
                                    <input type="checkbox" checked={!!p.esCorporativo} onChange={e => { e.stopPropagation(); actualizarDato(p, "esCorporativo", e.target.checked); }} onClick={e => e.stopPropagation()} />
                                    <span style={{ color: p.esCorporativo ? "#6d28d9" : "#888", fontWeight: p.esCorporativo ? 600 : 400 }}>🏢 Pedido corporativo</span>
                                  </label>
                                </div>
                              )}
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Cliente</div>
                                <InputBlur style={s.inputField} initialValue={p.cliente} placeholder="Nombre"
                                  onCommit={v => actualizarDato(p, "cliente", v)} onClick={e => e.stopPropagation()} />
                              </div>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Teléfono</div>
                                <InputBlur style={s.inputField} initialValue={p.telefono} placeholder="Teléfono"
                                  onCommit={v => actualizarDato(p, "telefono", v)} onClick={e => e.stopPropagation()} />
                              </div>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Dirección</div>
                                <InputBlur style={s.inputField} initialValue={p.direccion} placeholder="Dirección"
                                  onCommit={v => actualizarDato(p, "direccion", v)} onClick={e => e.stopPropagation()} />
                              </div>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Barrio</div>
                                <InputBlur style={s.inputField} initialValue={p.barrio} placeholder="Barrio"
                                  onCommit={v => actualizarDato(p, "barrio", v)} onClick={e => e.stopPropagation()} />
                              </div>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Zona</div>
                                <InputBlur style={s.inputField} initialValue={p.zona} placeholder="Zona"
                                  onCommit={v => actualizarDato(p, "zona", v)} onClick={e => e.stopPropagation()} />
                              </div>
                              <div style={s.detalleBloque}>
                                <div style={{ ...s.detalleLabel, fontSize: 13, fontWeight: 800, color: "#F68B32" }}>Área (opcional)</div>
                                <select style={{ ...s.inputField, ...(p.areaManual != null ? { background: "#fff3e6", borderColor: "#F68B32", fontWeight: 700 } : {}) }} value={p.areaManual != null ? String(p.areaManual) : ""}
                                  onChange={e => { e.stopPropagation(); actualizarDato(p, "areaManual", e.target.value ? Number(e.target.value) : null); }}
                                  onClick={e => e.stopPropagation()}>
                                  <option value="">(sin asignar)</option>
                                  {[1,2,3,4,5,6,7,8,9,10].map(n => <option key={n} value={String(n)}>Área {n}</option>)}
                                </select>
                              </div>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Email</div>
                                <InputBlur style={s.inputField} initialValue={p.email || ""} placeholder="cliente@ejemplo.com"
                                  onCommit={v => actualizarDato(p, "email", v)} onClick={e => e.stopPropagation()} />
                              </div>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Medio de pago</div>
                                <select style={s.inputField} value={p.medioPago}
                                  onChange={e => { e.stopPropagation(); actualizarDato(p, "medioPago", e.target.value); }}
                                  onClick={e => e.stopPropagation()}>
                                  {MEDIOS_PAGO.map(m => <option key={m}>{m}</option>)}
                                </select>
                                {p.medioPago === "Otro" && (
                                  <InputBlur style={{ ...s.inputField, marginTop: 4 }} initialValue={p.medioPagoOtro || ""} placeholder="¿Cuál? (ej: Cheque, Canje)"
                                    onCommit={v => actualizarDato(p, "medioPagoOtro", v)} onClick={e => e.stopPropagation()} />
                                )}
                              </div>
                              <div style={{ ...s.detalleBloque, gridColumn: "span 2" }}>
                                <div style={s.detalleLabel}>Nota</div>
                                <TextareaBlur
                                  style={{ ...s.inputField, height: 56, resize: "vertical", width: "100%", boxSizing: "border-box" }}
                                  initialValue={p.nota || ""} placeholder="Nota del pedido..."
                                  onCommit={v => actualizarDato(p, "nota", v)} />
                              </div>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Productos</div>
                                <div style={s.detalleVal}><ProductosChips productos={p.productos} /></div>
                              </div>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Pago</div>
                                <div style={{ ...s.detalleVal, color: p.pago === "Pagado" ? "#F68B32" : "#c0392b", fontWeight: 600 }}>{p.pago}</div>
                              </div>
                              {p.cuponCodigo && (
                                <div style={s.detalleBloque}>
                                  <div style={s.detalleLabel}>🎟️ Cupón</div>
                                  <div style={{ ...s.detalleVal, color: "#6d28d9", fontWeight: 600 }}>{p.cuponCodigo}{p.descuentoMonto ? ` · −${fmt(p.descuentoMonto)}` : ""}</div>
                                </div>
                              )}
                              {p.transaccionMP && <div style={s.detalleBloque}><div style={s.detalleLabel}>ID Transacción MP</div><div style={{ ...s.detalleVal, fontFamily: "monospace", fontSize: 12 }}>{p.transaccionMP}</div></div>}
<div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Código MKP</div>
                                <InputBlur style={s.inputField} initialValue={p.codigoPago || ""} placeholder="MP, Rappi, PedidosYa..."
                                  onCommit={v => actualizarDato(p, "codigoPago", v)} onClick={e => e.stopPropagation()} />
                              </div>                            </div>
                            {/* OPERACIONES */}
                            <div style={{ fontSize: 10, fontWeight: 700, color: "#555", textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8, borderTop: "1px solid #eee", paddingTop: 10 }}>⚙️ Operaciones</div>
                            <div style={s.detalleGrid}>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Cobrar en entrega</div>
                                <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                                  <input type="checkbox" checked={!!cobrar} onChange={e => cambiarCobrar(p.id, e.target.checked)} onClick={e => e.stopPropagation()} />
                                  <span style={{ fontSize: 12, color: cobrar ? "#c0392b" : "#888", fontWeight: cobrar ? 600 : 400 }}>{cobrar ? "⚠️ COBRAR" : "Cobrar"}</span>
                                </label>
                              </div>
                              <div style={s.detalleBloque}><div style={s.detalleLabel}>Repartidor</div><select style={s.inputField} value={repartidorActual} onChange={e => cambiarRepartidor(p.id, e.target.value)}>{repartidoresLista.map(r => <option key={r}>{r}</option>)}</select></div>
                              <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Estado</div>
                                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                                  <span style={{ ...s.estadoTag, background: ec.bg, color: ec.text }}>{estadoActual}</span>
                                  {!soloLecturaPanel && estadoActual !== "Entregado" && <button style={s.btnEstado} onClick={e => cambiarEstado(p, e)}>→ {nextEstado(estadoActual)}</button>}
                                </div>
                              </div>
                              <div style={s.detalleBloque}><div style={s.detalleLabel}>Fecha de entrega</div><InputBlur type="date" style={s.inputField} initialValue={fechaManual} onCommit={v => { actualizarLocalSinGuardar(p.id, { fechaManual: v }); guardarLocalEnDB(p.id); }} onClick={e => e.stopPropagation()} /></div>
                              <div style={s.detalleBloque}><div style={s.detalleLabel}>Horario de entrega</div><InputBlur type="text" placeholder="ej: 14:00 – 16:00" style={s.inputField} initialValue={franjaManual} onCommit={v => { actualizarLocalSinGuardar(p.id, { franjaManual: v }); guardarLocalEnDB(p.id); }} onClick={e => e.stopPropagation()} /></div>
                              <div style={s.detalleBloque}><div style={s.detalleLabel}>Mover a sección</div><select style={s.inputField} value={tabActual} onChange={e => cambiarTab(p.id, e.target.value)}>{TABS.filter(t => t.id !== "nuevo").map(t => <option key={t.id} value={t.id}>{t.label.replace(/🏪|🚚/g, "").trim()}</option>)}</select></div>
                            </div>
                            </fieldset>
                            {!esCrm && <AuditoriaInline pedidoId={String(p.id)} />}
                            {!soloLecturaPanel && (
                            <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
                              <button style={s.btnImprimir} onClick={e => { e.stopPropagation(); imprimirComanda(p); }}>
                                🖨️ Imprimir comanda {comandasImpresas[p.id] ? <span style={{ marginLeft: 4, background: "#f39c12", color: "#fff", borderRadius: 99, fontSize: 10, padding: "1px 6px", fontWeight: 700 }}>{comandasImpresas[p.id]}</span> : null}
                              </button>
                              <button style={{ ...s.btnImprimir, borderColor: "#7c3aed", color: "#7c3aed", background: "#f5f3ff" }}
                                onClick={async e => { e.stopPropagation(); await asegurarCatalogo(); setEditandoProductos(p); }}>
                                ✏️ Editar productos
                              </button>
                              <BtnFacturar p={p} version={facturaVersion} onAbrir={setFacturando} />
                              <BtnPagoMP p={p} onEmailRequerido={setPedidoEmailMP} />
                              <button style={{ ...s.btnImprimir, borderColor: "#c0392b", color: "#c0392b", background: "#fdecea" }}
                                onClick={e => anularPedido(p, e)}>
                                🚫 Anular pedido
                              </button>
                            </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
      }

      // ─── BACKFILL FECHAS: corregir pedidos sin fecha ───────────────────
      async function corregirPedidosSinFecha() {
        setMenuAbierto(false);
        const sinFecha = pedidosProcesados.filter(p => !p.fechaDisplay);
        if (sinFecha.length === 0) { alert("👍 No hay pedidos sin fecha."); return; }
        const conFecha = sinFecha.map(p => {
          const m = String(p.id).match(/^manual-(\d+)$/);
          return { ...p, fechaCreacion: m ? fechaArgentina(new Date(Number(m[1]))) : "" };
        });
        const porFecha = {};
        conFecha.forEach(p => { const f = p.fechaCreacion || "(no deducible)"; porFecha[f] = (porFecha[f] || 0) + 1; });
        const resumen = Object.entries(porFecha).sort().map(([f, n]) => `   ${f}: ${n}`).join("\n");
        const noDeducibles = conFecha.filter(p => !p.fechaCreacion).length;
        const msg = `Encontré ${sinFecha.length} pedido(s) sin fecha.\n\nFecha de creación de cada uno:\n${resumen}\n\nSe le asignará a cada pedido SU fecha de creación. Ojo: esto los suma a la caja de ese día; si esa caja ya estaba cerrada, su cierre va a cambiar.${noDeducibles ? `\n\n(${noDeducibles} no se pudieron deducir; se saltean.)` : ""}\n\n¿Aplicar?`;
        if (!window.confirm(msg)) return;
        let ok = 0, fail = 0;
        for (const p of conFecha) {
          if (!p.fechaCreacion) { fail++; continue; }
          const est = pedidosLocales[p.id] || {};
          try {
            await axios.post(`${API}/api/estados/${p.id}`, {
              estado: est.estado || "Entregado", repartidor: est.repartidor || "Sin asignar",
              tabManual: est.tabManual ?? null, fechaManual: p.fechaCreacion,
              franjaManual: est.franjaManual ?? null, cobrar: est.cobrar ?? false,
              usuario: usuario.nombre_completo,
            });
            ok++;
          } catch { fail++; }
        }
        alert(`✅ Listo: ${ok} con fecha asignada${fail ? `, ${fail} no se pudieron` : ""}.\nRecargá para ver los cambios.`);
        window.location.reload();
      }
      function toggleExpandido(id) { setExpandido(prev => prev === id ? null : id); }
      function repartidorReporte(p) {
        const r = p.repartidor;
        if (r && r !== "Sin asignar") return r;
        if (p.tabActual === "retiro-at" || p.tabActual === "retiro-fr") return "Retiro en sucursal";
        return "Sin asignar";
      }
      function medioPagoReporte(p) {
        return (p.medioPago === "Otro" && p.medioPagoOtro) ? `Otro — ${p.medioPagoOtro}` : p.medioPago;
      }
// ─── CORREGIR / REABRIR PEDIDO FINALIZADO ──────────────────────────
      async function cajaCerradaDe(p) {
        if (!p.local || p.local === "—" || !p.fechaDisplay) return false;
        try {
          const res = await axios.get(`${API}/api/caja/estado/${encodeURIComponent(p.local)}/${p.fechaDisplay}`);
          return !!res.data?.apertura?.cerrada;
        } catch { return false; }
      }
      async function corregirMedioFinalizado(p, valor) {
        if (await cajaCerradaDe(p)) {
          if (!window.confirm(`⚠️ La caja de ${p.local} del ${p.fechaDisplay} ya está cerrada.\n\nCambiar el medio de pago puede modificar ese cierre (ventas por medio de pago y saldo esperado del día).\n\n¿Continuar igual?`)) return;
        }
        actualizarDato(p, "medioPago", valor);
      }
      async function reabrirPedido(p, e) {
        e.stopPropagation();
        const cerrada = await cajaCerradaDe(p);
        const msg = cerrada
          ? `⚠️ La caja de ${p.local} del ${p.fechaDisplay} ya está cerrada.\n\nReabrir el pedido ${p.numero} puede modificar ese cierre. Vuelve al panel en estado "En camino".\n\n¿Reabrir igual?`
          : `¿Reabrir el pedido ${p.numero}? Vuelve al panel en estado "En camino".`;
        if (!window.confirm(msg)) return;
        actualizarLocal(p.id, { estado: "En camino" });
      }
      // ─── ACTUALIZAR DATO DE PEDIDO (cliente, telefono, dirección, etc.) ──
      function actualizarDato(p, campo, valor) {
        const id = String(p.id);
        const actualOverrides = pedidosDatosOverride[id] || {};
        const nuevosOverrides = { ...actualOverrides, [campo]: valor };
        setPedidosDatosOverride(prev => ({ ...prev, [id]: nuevosOverrides }));
        if (p.esManual) {
          const campoMap = { medioPago: "medioPago" };
          const k = campoMap[campo] || campo;
          setPedidosManuales(prev => prev.map(m => String(m.id) === id ? { ...m, [k]: valor } : m));
        }
        const datosDB = {
          esManual: p.esManual,
          cliente: nuevosOverrides.cliente ?? p.cliente,
          telefono: nuevosOverrides.telefono ?? p.telefono,
          direccion: nuevosOverrides.direccion ?? p.direccion,
          barrio: nuevosOverrides.barrio ?? p.barrio,
          zona: nuevosOverrides.zona ?? p.zona,
          medioPago: nuevosOverrides.medioPago ?? p.medioPago,
          nota: nuevosOverrides.nota !== undefined ? nuevosOverrides.nota : (p.nota || ""),
          email: nuevosOverrides.email !== undefined ? nuevosOverrides.email : (p.email || ""),
          codigoPago: nuevosOverrides.codigoPago !== undefined ? nuevosOverrides.codigoPago : (p.codigoPago || ""),
          medioPagoOtro: nuevosOverrides.medioPagoOtro !== undefined ? nuevosOverrides.medioPagoOtro : (p.medioPagoOtro || ""),
          esCorporativo: nuevosOverrides.esCorporativo !== undefined ? nuevosOverrides.esCorporativo : (p.esCorporativo || false),
          // Área manual: se manda SIEMPRE el valor vigente (número 1-10 o null = sin asignar).
          // El backend re-escribe el mismo valor al editar otro campo (no lo pisa) y limpia con null.
          areaManual: nuevosOverrides.areaManual !== undefined ? nuevosOverrides.areaManual : (p.areaManual ?? null),
        };
        axios.patch(`${API}/api/pedidos/${id}/datos`, { ...datosDB, usuario: usuario.nombre_completo }).catch(console.error);

        // Si se carga/borra el código MKP, ajustar el estado de cobro
        if (campo === "codigoPago") {
          const requiereCodigo = ["Mercado Pago", "Rappi", "MP Delivery", "Pedidos Ya"].includes(p.medioPago);
          if (valor && valor.trim()) {
            actualizarLocal(p.id, { cobrar: false });
          } else if (requiereCodigo) {
            actualizarLocal(p.id, { cobrar: true });
          }
        }
      }

      function agregarAlCarrito(prod) {
        const precio = Number(prod.variants[0].price);
        const variantId = prod.variants[0].id;
        setCarrito(prev => {
          const existe = prev.find(i => i.variantId === variantId);
          if (existe) return prev.map(i => i.variantId === variantId ? { ...i, cantidad: i.cantidad + 1 } : i);
          return [...prev, { id: prod.id, variantId, nombre: prod.name.es, precio, cantidad: 1 }];
        });
      }
      function cambiarCantidad(variantId, delta) { setCarrito(prev => prev.map(i => i.variantId === variantId ? { ...i, cantidad: Math.max(1, i.cantidad + delta) } : i)); }
      function quitarDelCarrito(variantId) { setCarrito(prev => prev.filter(i => i.variantId !== variantId)); }
      const totalCarrito = carrito.reduce((a, i) => a + i.precio * i.cantidad, 0);
      // Subtotal de productos REALES (excluye el envío; el descuento no es ítem del carrito).
      const subtotalProductosReales = carrito.filter(i => !i.esEnvio).reduce((a, i) => a + i.precio * i.cantidad, 0);
      // Descuento 10% Retiro DERIVADO: se recalcula en vivo con el carrito (no es snapshot del click).
      const descuentoMontoRetiro = descuentoRetiro ? Math.round(subtotalProductosReales * 0.10) : 0;
      const totalConDescuento = totalCarrito - descuentoMontoRetiro;

      // Busca el último pedido de ese email y ofrece autocompletar (no pisa el form solo).
      async function buscarClientePorEmail(email) {
        const mail = String(email || "").trim();
        if (!mail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) { setClienteSugerido(null); return; }
        setBuscandoCliente(true);
        try {
          const res = await axios.get(`${API}/api/clientes/buscar`, { params: { email: mail } });
          setClienteSugerido(res.data?.encontrado ? res.data : null);
        } catch (e) {
          setClienteSugerido(null); // error de red: no molestar, se carga a mano
        } finally {
          setBuscandoCliente(false);
        }
      }
      // Busca por teléfono (≥ 8 dígitos; el backend normaliza +54, 9, 0 y 15) y ofrece autocompletar.
      const digitosTel = t => String(t || "").replace(/\D/g, "");
      async function buscarClientePorTelefono(tel) {
        const consulta = digitosTel(tel);
        clearTimeout(timerTel.current);
        if (consulta.length < 8) { setClientesTel([]); return; }
        if (consulta === ultimaBusquedaTel.current) return;   // ya buscado (p. ej. debounce y después blur)
        ultimaBusquedaTel.current = consulta;
        setBuscandoTel(true);
        try {
          const res = await axios.get(`${API}/api/clientes/buscar-telefono`, { params: { telefono: tel } });
          if (ultimaBusquedaTel.current !== consulta) return;   // llegó tarde: el número ya cambió
          setClientesTel(res.data?.encontrado ? res.data.clientes : []);
          setClienteTelIdx(0);
        } catch (e) {
          if (ultimaBusquedaTel.current === consulta) setClientesTel([]); // error de red: no molestar, se carga a mano
        } finally {
          if (ultimaBusquedaTel.current === consulta) setBuscandoTel(false);
        }
      }
      function cambiarTelefono(v) {
        setForm(f => ({ ...f, telefono: v }));
        setClientesTel([]); setBuscandoTel(false);
        ultimaBusquedaTel.current = "";
        clearTimeout(timerTel.current);
        if (digitosTel(v).length >= 8) timerTel.current = setTimeout(() => buscarClientePorTelefono(v), 700);
      }
      // Aplica los datos traídos al form SIN pisar lo que el operador ya escribió (todo queda editable).
      const CAMPOS_CLIENTE = ["cliente", "telefono", "email", "direccion", "entreCalles", "barrio", "zona", "nota"];
      function completarVacios(d) {
        setForm(f => {
          const n = { ...f };
          for (const k of CAMPOS_CLIENTE) if (!String(f[k] || "").trim() && d[k]) n[k] = d[k];
          return n;
        });
      }
      function traerDatosCliente() {
        if (!clienteSugerido) return;
        completarVacios(clienteSugerido);
        setClienteSugerido(null);
      }
      function traerDatosClienteTel() {
        const d = clientesTel[clienteTelIdx];
        if (!d) return;
        completarVacios(d);
        setClientesTel([]);
      }
      // ¿El email y el teléfono apuntan a clientes distintos? (mismo email o mismo nombre = mismo cliente)
      const normNombre = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
      const clienteTelSel = clientesTel[clienteTelIdx] || null;
      const conflictoEmailTel = !!(clienteSugerido && clienteTelSel)
        && String(clienteTelSel.email || "").toLowerCase().trim() !== String(form.email || "").toLowerCase().trim()
        && normNombre(clienteSugerido.cliente) !== normNombre(clienteTelSel.cliente);
      const textoPedidos = n => `${n} ${Number(n) === 1 ? "pedido" : "pedidos"}`;

      // "📋 Cargar pedido desde texto": manda el texto al server y precarga formulario + carrito con lo que devuelve.
      // Lo que no vino en el texto queda VACÍO (y en amarillo); productos y precios salen del catálogo (los arma el server).
      const MAX_TEXTO_PEDIDO = 3000;   // mismo tope que el server (Routes/pedidoDesdeTexto.js)
      const ASISTENTE_NO_DISPONIBLE = "El asistente no está disponible: cargá el pedido a mano.";   // mismo texto que el server
      const MEDIOS_COBRAR = ["Efectivo", "Pedidos Ya Efectivo", "Mercado Pago", "Rappi", "MP Delivery", "Pedidos Ya"];
      async function leerTextoPedido() {
        const texto = textoPedido.trim();
        if (!texto || leyendoTexto) return;
        const hayCargado = carrito.length > 0 || CAMPOS_CLIENTE.some(k => String(form[k] || "").trim());
        if (hayCargado && !window.confirm("Esto reemplaza los datos y productos que ya cargaste en el formulario. ¿Seguir?")) return;
        setLeyendoTexto(true); setErrorTexto("");
        const version = versionAlta.current;
        try {
          const { data } = await axios.post(`${API}/api/pedidos/extraer-texto`, { texto }, { timeout: 25000 });
          // El operador empezó a cargar a mano mientras se leía: no se pisa nada (el texto queda en el cuadro).
          if (versionAlta.current !== version) { setErrorTexto("Cargaste datos mientras se leía el texto: no se reemplazó nada."); return; }
          const c = data.campos || {};
          const nuevo = {
            cliente: c.cliente || "", telefono: c.telefono || "", email: c.email || "", direccion: c.direccion || "",
            entreCalles: c.entreCalles || "", barrio: c.barrio || "", zona: c.zona || "", nota: c.nota || "",
            fecha: c.fecha || "", franjaInicio: c.franjaInicio || "", franjaFin: c.franjaFin || "",
          };
          setForm(f => ({
            ...f, ...nuevo,
            medioPago: c.medioPago || f.medioPago,
            cobrar: c.medioPago ? MEDIOS_COBRAR.includes(c.medioPago) : f.cobrar,
            seccion: c.seccion || f.seccion,
          }));
          // Productos con un solo candidato → al carrito (mismo formato que "+ Agregar"); el resto queda para elegir.
          const items = [];
          for (const p of data.productos || []) {
            if (p.estado !== "ok") continue;
            const k = p.candidatos[0];
            const ya = items.find(i => i.variantId === k.variantId);
            if (ya) ya.cantidad += p.cantidad;
            else items.push({ id: k.id, variantId: k.variantId, nombre: k.nombre, precio: Number(k.precio), cantidad: p.cantidad });
          }
          if (data.envio) items.push({ id: "envio", variantId: "envio", nombre: `Envío ${data.envio.nombre}`, precio: data.envio.precio, cantidad: 1, esEnvio: true });
          setCarrito(items);
          setEnvioZona(data.envio ? data.envio.nombre : "");
          const campos = data.marcar || [];
          setMarcasTexto(campos.length ? { campos, valores: { ...nuevo, medioPago: c.medioPago || form.medioPago, seccion: c.seccion || form.seccion } } : null);
          setLecturaTexto({ avisos: data.avisos || [], pendientes: (data.productos || []).filter(p => p.estado !== "ok") });
          // Autocompletar de siempre (solo busca y ofrece "Traer datos…"; no pisa nada).
          setClienteSugerido(null); setClientesTel([]); ultimaBusquedaTel.current = "";
          if (nuevo.telefono) buscarClientePorTelefono(nuevo.telefono);
          if (nuevo.email) buscarClientePorEmail(nuevo.email);
        } catch (e) {
          setErrorTexto(e.response?.data?.error || ASISTENTE_NO_DISPONIBLE);   // sin respuesta, 25 s sin contestar o error sin detalle
        } finally {
          setLeyendoTexto(false);
        }
      }
      // El operador elige un candidato de un renglón ambiguo → al carrito con la cantidad del texto.
      function elegirCandidatoTexto(idx, k) {
        const p = lecturaTexto?.pendientes?.[idx];
        if (!p) return;
        setCarrito(prev => {
          const ya = prev.find(i => i.variantId === k.variantId);
          if (ya) return prev.map(i => i.variantId === k.variantId ? { ...i, cantidad: i.cantidad + p.cantidad } : i);
          return [...prev, { id: k.id, variantId: k.variantId, nombre: k.nombre, precio: Number(k.precio), cantidad: p.cantidad }];
        });
        setLecturaTexto(l => ({ ...l, pendientes: l.pendientes.filter((_, i) => i !== idx) }));
      }
      function descartarPendienteTexto(idx) { setLecturaTexto(l => ({ ...l, pendientes: l.pendientes.filter((_, i) => i !== idx) })); }
      // Amarillo: campo que no vino en el texto (o a revisar), mientras el operador no lo cambie.
      const amarillo = k => (marcasTexto && marcasTexto.campos.includes(k) && String(form[k] ?? "") === String(marcasTexto.valores[k] ?? ""))
        ? { background: "#fff8d6", borderColor: "#e6b800" } : null;

      async function crearPedido() {
        if (!form.cliente || carrito.length === 0 || creandoPedidoRef.current) return;
        creandoPedidoRef.current = true;
        const id = `manual-${Date.now()}`;
        const lineasProductos = carrito.map(i => `${i.nombre} x${i.cantidad}`);
        if (descuentoMontoRetiro > 0) lineasProductos.push("Descuento 10% Retiro x1");
        const productosStr = lineasProductos.join(", ");
        // Renglones con precio para la factura (producto/envío/descuento); el texto de arriba sigue igual para cocina y reportes.
        const lineas = renglonesDeCarrito(carrito, { descuentoRetiro: descuentoMontoRetiro });
        const nuevoPedido = {
         id, numero: "", cliente: form.cliente, telefono: form.telefono,
          email: form.email || "",
          direccion: form.direccion, barrio: form.barrio, entreCalles: form.entreCalles || "",
          zona: form.zona || "Sin zona", fecha: form.fecha, franja: (form.franjaInicio && form.franjaFin) ? `${form.franjaInicio} – ${form.franjaFin}` : "",
          fechaDisplay: form.fecha, franjaDisplay: (form.franjaInicio && form.franjaFin) ? `${form.franjaInicio} – ${form.franjaFin}` : "Sin franja",
          productos: productosStr, lineas, totalNum: totalConDescuento, total: `$${totalConDescuento.toLocaleString("es-AR")}`,
          pago: ["Efectivo", "Pedidos Ya Efectivo", "Mercado Pago", "Rappi", "MP Delivery", "Pedidos Ya"].includes(form.medioPago) ? "Pendiente" : "Pagado",
          medioPago: form.medioPago, cobrar: form.cobrar, tabActual: form.seccion, local: localLabel(form.seccion),
          nota: form.nota, esManual: true, esCorporativo: form.esCorporativo, estado: "Por empaquetar", repartidor: "Sin asignar",
          areaManual: areaManual ? Number(areaManual) : null,   // override de área del reporte de zonas (o null = sin asignar)
        };
        const estadoInicial ={ estado: "Por empaquetar", repartidor: "Sin asignar", tabManual: null, fechaManual: form.fecha, franjaManual: (form.franjaInicio && form.franjaFin) ? `${form.franjaInicio} – ${form.franjaFin}` : "", cobrar: form.cobrar };
        // Éxito SOLO si el server respondió ok con el número del pedido. Si no: error visible y el formulario queda
        // como está (no se pierde lo cargado); el server no guarda nada si falla, así que reintentar no duplica.
        setCreandoPedido(true); setErrorAlta(""); setPedidoCreado(false);
        let numeroAsignado = "";
        try {
          const respManual = await axios.post(`${API}/api/pedidos-manuales`, { ...nuevoPedido, estadoInicial });
          numeroAsignado = respManual.data?.ok ? String(respManual.data.numero || "") : "";
          if (!numeroAsignado) throw new Error("El servidor no devolvió el número del pedido.");
        } catch (e) {
          console.error(e);
          setErrorAlta(e.response?.data?.error || (e.response ? `Error ${e.response.status} del servidor.` : e.message === "Network Error" ? "Sin conexión con el servidor." : e.message));
          setCreandoPedido(false); creandoPedidoRef.current = false;
          return;
        }
        nuevoPedido.numero = numeroAsignado;
        if (!esCrm) await axios.post(`${API}/api/estados/${id}`, estadoInicial).catch(console.error);   // el crm no cambia estados: ya viajó en el alta
        setPedidosManuales(prev => [...prev, nuevoPedido]);
        setPedidosLocales(prev => ({ ...prev, [id]: estadoInicial }));
        setCarrito([]); setForm(FORM_INICIAL); setAreaManual(""); setDescuentoRetiro(false); setEnvioZona(""); setClienteSugerido(null); setClientesTel([]); ultimaBusquedaTel.current = ""; setPedidoCreado(numeroAsignado);
        setCreandoPedido(false); creandoPedidoRef.current = false;
        setTimeout(() => setPedidoCreado(false), 4000);
      }

      // Cotización en PDF del carrito del alta: NO crea el pedido ni guarda nada (se arma en el navegador).
      // Mismos renglones con precio que se guardan para facturar; el total tiene que ser el que muestra el alta.
      async function descargarCotizacion() {
        const faltan = [!form.cliente.trim() && "el nombre del cliente", carrito.length === 0 && "al menos un producto"].filter(Boolean);
        if (faltan.length) { setCotizacion(c => ({ ...c, error: `Falta ${faltan.join(" y ")}.` })); return; }
        if (!cotizacion.validaHasta) { setCotizacion(c => ({ ...c, error: "Elegí hasta cuándo vale la cotización." })); return; }
        const renglones = renglonesDeCarrito(carrito, { descuentoRetiro: descuentoMontoRetiro });
        if (!resumenRenglones(renglones, totalConDescuento).cierra) { setCotizacion(c => ({ ...c, error: "Los renglones no suman el total del pedido: revisá los precios." })); return; }
        setCotizacion(c => ({ ...c, generando: true, error: "" }));
        try {
          const [P, logo] = await Promise.all([cargarPDFPropuesta(), cargarLogoPDF()]);
          const { doc, archivo } = armarPDFCotizacion(P, { form, empresa: cotizacion.empresa, renglones, total: totalConDescuento, emitida: fechaArgentina(), validaHasta: cotizacion.validaHasta, logo });
          doc.save(archivo);
          setCotizacion(null);
        } catch (e) { setCotizacion(c => ({ ...c, generando: false, error: "No se pudo armar el PDF: " + e.message })); }
      }

      const productosFiltrados = productos.filter(p => {
        const nombre = p.name?.es?.toLowerCase() || "";
        return (!busqueda || nombre.includes(busqueda.toLowerCase())) &&
          (!categoriaFiltro || p.categories?.some(c => c.id === Number(categoriaFiltro) || c.parent === Number(categoriaFiltro)));
      });

      async function imprimirComanda(p) {
        try {
          const res = await axios.post(`${API}/api/pedidos/${p.id}/imprimir`, { usuario: usuario.nombre_completo });
          setComandasImpresas(prev => ({ ...prev, [p.id]: res.data.comandasImpresas }));
        } catch (e) {
          setComandasImpresas(prev => ({ ...prev, [p.id]: (prev[p.id] || 0) + 1 }));
        }
        const estadoActual = pedidosLocales[p.id]?.estado || "Por empaquetar";
        const repartidorActual = pedidosLocales[p.id]?.repartidor || "Sin asignar";
        const cobrar = pedidosLocales[p.id]?.cobrar;

        const lineas = comandaLineasESCPOS(p, estadoActual, repartidorActual, cobrar);

        const fallback = () => {
          const ventana = window.open("", "_blank", "width=400,height=600");
          if (!ventana) { alert("El navegador bloqueó la ventana de impresión. Habilitá las ventanas emergentes (pop-ups) para este sitio y reintentá."); return; }
          ventana.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Comanda ${p.numero}</title>
            <style>* { margin:0; padding:0; box-sizing:border-box; } body { font-family:'Courier New',monospace; font-size:12px; width:80mm; padding:4mm; color:#000; } .centro { text-align:center; } .titulo { font-size:18px; font-weight:bold; margin-bottom:2px; } .linea { border-top:1px dashed #000; margin:6px 0; } .fila { display:flex; justify-content:space-between; margin:2px 0; } .label { font-weight:bold; font-size:10px; text-transform:uppercase; color:#555; margin-top:6px; margin-bottom:1px; } .valor { font-size:12px; } .total { font-size:15px; font-weight:bold; text-align:right; margin-top:4px; } .cobrar { text-align:center; font-size:16px; font-weight:bold; border:2px solid #000; padding:6px; margin:8px 0; } @media print { body { width:80mm; } @page { margin:0; size:80mm auto; } }</style></head><body>
            <div class="centro"><div class="titulo">Piccadely</div><div style="font-size:11px;">comanda de pedido</div></div>
            <div class="linea"></div>
            <div class="fila" style="font-size:15px;"><span><b>${p.numero}</b></span><span>${p.fechaDisplay ? new Date(p.fechaDisplay+"T12:00:00").toLocaleDateString("es-AR",{day:"numeric",month:"long"}) : "-"}</span></div>
            <div class="fila" style="font-size:15px;"><span>${p.franjaDisplay}</span><span>${p.zona || ""}</span></div>
            ${!p.fechaDisplay ? `<div class="cobrar">📅 SIN FECHA: cargala</div>` : ""}
            <div class="linea"></div>
            <div class="label">Cliente</div><div class="valor">${p.cliente}</div><div class="valor">${p.telefono}</div>
            <div class="label">Direccion</div><div class="valor">${p.direccion}${p.barrio ? ", "+p.barrio : ""}</div>
            <div class="linea"></div>
            <div class="label">Productos</div>${p.productos.split(", ").map(pr => {
              const m = pr.match(/^(.+) x(\d+)$/);
              if (!m) return "<div>- " + pr + "</div>";
              const cant = Number(m[2]);
              const chip = cant > 1
                ? "font-weight:bold;font-size:16px;background:#000;color:#fff;padding:0 4px;border-radius:3px;min-width:20px;text-align:center;"
                : "font-weight:bold;font-size:14px;border:1px solid #000;padding:0 4px;border-radius:3px;min-width:20px;text-align:center;";
              return '<div style="display:flex;align-items:flex-start;gap:5px;margin:2px 0;"><span style="' + chip + '">x' + cant + '</span><span>' + m[1].trim() + '</span></div>';
            }).join("")}
            ${p.nota ? (!p.fechaDisplay ? `<div class="linea"></div><div class="label">Nota del cliente</div><div style="font-weight:bold;font-size:14px;border:2px solid #000;padding:4px;">${p.nota}</div>` : `<div class="linea"></div><div class="label">Nota</div><div style="font-style:italic;">${p.nota}</div>`) : ""}
            <div class="linea"></div>
            <div class="fila"><span class="label">Medio de pago</span><span>${p.medioPago}</span></div>
            <div class="total">${p.total}</div>
            ${cobrar ? `<div class="cobrar">** COBRAR EN ENTREGA **</div>` : ""}
            <div class="linea"></div>
            <div class="fila"><span class="label">Repartidor</span><span>${repartidorActual}</span></div>
            <div style="text-align:center;font-size:11px;border:1px solid #000;padding:3px;">${estadoActual}</div>
            <div class="linea"></div>
            <div class="centro" style="font-size:10px;color:#888;">Piccadely - juntadely</div>
            <script>window.onload=function(){window.print();}<\/script></body></html>`);
          ventana.document.close();
        };

        await imprimirRawQZ(lineas.join(""), fallback);
      }

      // ─── IMPRIMIR COMANDAS EN LOTE (HOY · sucursal del tab · no impresas) ───
      // La sucursal "seleccionada" es la del tab activo: cada tab es retiro/delivery
      // de un local (localLabel(tab) → "A. Thomas" | "French"). Pendientes = pedidos
      // activos de HOY de esa sucursal cuyo contador de comandas impresas está en 0.
      const sucursalSeleccionada = localLabel(tab);
      const comandasPendientes = pedidosActivos.filter(p => {
        const est = pedidosLocales[p.id]?.estado || p.estado;
        if (est === "Anulado" || est === "Entregado") return false;
        if (p.fechaDisplay !== HOY) return false;
        if (p.local !== sucursalSeleccionada) return false;
        return (comandasImpresas[p.id] || 0) === 0;
      });
      async function imprimirComandasLote() {
        if (comandasPendientes.length === 0) return;
        if (!window.confirm(`¿Imprimir ${comandasPendientes.length} comanda${comandasPendientes.length > 1 ? "s" : ""}?`)) return;
        const lote = comandasPendientes;
        const datos = lote.map(p => ({
          p,
          estadoActual: pedidosLocales[p.id]?.estado || "Por empaquetar",
          repartidorActual: pedidosLocales[p.id]?.repartidor || "Sin asignar",
          cobrar: pedidosLocales[p.id]?.cobrar,
        }));

        // QZ Tray: una sola tirada con todas las comandas concatenadas. Cada
        // comanda ya termina con su corte de papel ("\x1D\x56\x00"), así que el
        // corte entre comandas sale solo. Mismo template ESC/POS que la individual.
        const dataLote = datos.map(d => comandaLineasESCPOS(d.p, d.estadoActual, d.repartidorActual, d.cobrar).join("")).join("");

        // Fallback (sin QZ): un solo documento HTML, una comanda por página
        // (break-after: page), un único window.print(). Mismo template individual.
        const fallbackLote = () => {
          const bloques = datos.map(({ p, estadoActual, repartidorActual, cobrar }) => `<div class="comanda">
            <div class="centro"><div class="titulo">Piccadely</div><div style="font-size:11px;">comanda de pedido</div></div>
            <div class="linea"></div>
            <div class="fila" style="font-size:15px;"><span><b>${p.numero}</b></span><span>${p.fechaDisplay ? new Date(p.fechaDisplay+"T12:00:00").toLocaleDateString("es-AR",{day:"numeric",month:"long"}) : "-"}</span></div>
            <div class="fila" style="font-size:15px;"><span>${p.franjaDisplay}</span><span>${p.zona || ""}</span></div>
            ${!p.fechaDisplay ? `<div class="cobrar">📅 SIN FECHA: cargala</div>` : ""}
            <div class="linea"></div>
            <div class="label">Cliente</div><div class="valor">${p.cliente}</div><div class="valor">${p.telefono}</div>
            <div class="label">Direccion</div><div class="valor">${p.direccion}${p.barrio ? ", "+p.barrio : ""}</div>
            <div class="linea"></div>
            <div class="label">Productos</div>${p.productos.split(", ").map(pr => {
              const m = pr.match(/^(.+) x(\d+)$/);
              if (!m) return "<div>- " + pr + "</div>";
              const cant = Number(m[2]);
              const chip = cant > 1
                ? "font-weight:bold;font-size:16px;background:#000;color:#fff;padding:0 4px;border-radius:3px;min-width:20px;text-align:center;"
                : "font-weight:bold;font-size:14px;border:1px solid #000;padding:0 4px;border-radius:3px;min-width:20px;text-align:center;";
              return '<div style="display:flex;align-items:flex-start;gap:5px;margin:2px 0;"><span style="' + chip + '">x' + cant + '</span><span>' + m[1].trim() + '</span></div>';
            }).join("")}
            ${p.nota ? (!p.fechaDisplay ? `<div class="linea"></div><div class="label">Nota del cliente</div><div style="font-weight:bold;font-size:14px;border:2px solid #000;padding:4px;">${p.nota}</div>` : `<div class="linea"></div><div class="label">Nota</div><div style="font-style:italic;">${p.nota}</div>`) : ""}
            <div class="linea"></div>
            <div class="fila"><span class="label">Medio de pago</span><span>${p.medioPago}</span></div>
            <div class="total">${p.total}</div>
            ${cobrar ? `<div class="cobrar">** COBRAR EN ENTREGA **</div>` : ""}
            <div class="linea"></div>
            <div class="fila"><span class="label">Repartidor</span><span>${repartidorActual}</span></div>
            <div style="text-align:center;font-size:11px;border:1px solid #000;padding:3px;">${estadoActual}</div>
            <div class="linea"></div>
            <div class="centro" style="font-size:10px;color:#888;">Piccadely - juntadely</div>
          </div>`).join("");
          const ventana = window.open("", "_blank", "width=400,height=600");
          if (!ventana) { alert("El navegador bloqueó la ventana de impresión. Habilitá las ventanas emergentes (pop-ups) para este sitio y reintentá."); return; }
          ventana.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Comandas (${lote.length})</title>
            <style>* { margin:0; padding:0; box-sizing:border-box; } body { font-family:'Courier New',monospace; font-size:12px; color:#000; } .comanda { width:80mm; padding:4mm; } .comanda:not(:last-child) { break-after:page; page-break-after:always; } .centro { text-align:center; } .titulo { font-size:18px; font-weight:bold; margin-bottom:2px; } .linea { border-top:1px dashed #000; margin:6px 0; } .fila { display:flex; justify-content:space-between; margin:2px 0; } .label { font-weight:bold; font-size:10px; text-transform:uppercase; color:#555; margin-top:6px; margin-bottom:1px; } .valor { font-size:12px; } .total { font-size:15px; font-weight:bold; text-align:right; margin-top:4px; } .cobrar { text-align:center; font-size:16px; font-weight:bold; border:2px solid #000; padding:6px; margin:8px 0; } @media print { @page { margin:0; size:80mm auto; } }</style></head><body>
            ${bloques}
            <script>window.onload=function(){window.print();}<\/script></body></html>`);
          ventana.document.close();
        };

        await imprimirRawQZ(dataLote, fallbackLote);

        // Marcado optimista (sale de "pendientes" al instante) + endpoint en loop.
        // Si alguna falla, el contador local queda igual que en la impresión individual
        // y el botón individual de cada pedido sigue disponible para reimprimir esa sola.
        lote.forEach(p => {
          setComandasImpresas(prev => ({ ...prev, [p.id]: (prev[p.id] || 0) + 1 }));
          axios.post(`${API}/api/pedidos/${p.id}/imprimir`, { usuario: usuario.nombre_completo })
            .then(res => setComandasImpresas(prev => ({ ...prev, [p.id]: res.data.comandasImpresas })))
            .catch(() => {});
        });
      }

      const conteos = {};
      TABS.forEach(t => { conteos[t.id] = pedidosActivos.filter(p => p.tabActual === t.id).length; });
      const totalFiltrados = filtrados.length;
      const totalEnCamino = filtrados.filter(p => (pedidosLocales[p.id]?.estado || p.estado) === "En camino").length;
      const totalPendientes = filtrados.filter(p => (pedidosLocales[p.id]?.estado || p.estado) !== "Entregado").length;
      const totalListos = filtrados.filter(p => (pedidosLocales[p.id]?.estado || p.estado) === "Listo").length;

      if (loading) return <div style={s.loading}>Cargando pedidos...</div>;
      if (error) return <div style={s.error}>{error}</div>;

      const cerrarModal = () => { setFacturando(null); setFacturaVersion(v => v + 1); };

      // Helper para el modal de email MP (reutilizable en todas las vistas)
      const modalEmailMPNode = pedidoEmailMP && (
        <ModalEmailMP
          pedido={pedidoEmailMP}
          onCerrar={() => setPedidoEmailMP(null)}
          onConfirmar={(emailNuevo) => {
            setPedidosManuales(prev =>
              prev.map(p => p.id === pedidoEmailMP.id ? { ...p, email: emailNuevo } : p)
            );
            setPedidoEmailMP(null);
          }}
        />
      );

      // Se usa llamándola como función (no como componente JSX): definida acá adentro, como componente React la re-montaba
      // en cada render de PanelApp (y el latido del widget de WhatsApp arrancaba de cero todo el tiempo).
      const Header = () => (
        <div style={{ ...s.header, position: "relative" }}>
          <div style={s.brand}>
            <img src="/Piccadely_Logotipo-Centrado-Negro.svg" alt="Piccadely" style={{ height: 36, objectFit: "contain" }} />
          </div>
          {!emergencia && !esCrm && <WidgetWhatsApp />}{/* centrado (posición absoluta en desktop, en línea en celular) */}
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <span style={s.fechaHoy}>{new Date().toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" })}</span>
            <div style={{ display: "flex", alignItems: "center", gap: 10, paddingLeft: 12, borderLeft: "1px solid #eee" }}>
              <div style={{ textAlign: "right", lineHeight: 1.2 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: "#333" }}>{usuario.nombre_completo}</div>
                <div style={{ fontSize: 11, color: "#888" }}>{ROL_LABELS[usuario.rol] || usuario.rol}</div>
              </div>
              <button style={s.btnLogout} onClick={() => { if (window.confirm("¿Cerrar sesión?")) cerrarSesion(); }} title="Cerrar sesión">⎋</button>
            </div>
            <div style={{ position: "relative" }} ref={menuRef}>
              {!emergencia && (
              <button style={s.hamburger} onClick={() => setMenuAbierto(m => !m)}>
                <div style={s.hambLine} /><div style={s.hambLine} /><div style={s.hambLine} />
              </button>
              )}
          {menuAbierto && (
                <div style={s.dropdown}>
                  {esCrm ? (<>
                  <button style={s.dropItem} onClick={() => { setVista("panel"); if (tab === "nuevo") setTab("retiro-at"); setMenuAbierto(false); }}>📋 Pedidos</button>
                  <button style={s.dropItem} onClick={() => { setVista("panel"); setTab("nuevo"); setMenuAbierto(false); }}>➕ Nuevo pedido</button>
                  <button style={s.dropItem} onClick={() => { setVista("clientes"); setMenuAbierto(false); }}>👥 Clientes</button>
                  <button style={s.dropItem} onClick={() => { setVista("ventasRealizar"); setMenuAbierto(false); }}>💼 Ventas a realizar</button>
                  </>) : (<>
                  {esAdmin && (
                    <>
                      <button
                        style={{ ...s.dropItem, fontWeight: 700, color: "#444", background: "#fafaf8", display: "flex", justifyContent: "space-between", alignItems: "center" }}
                        onClick={() => setMenuGrupo(g => g === "admin" ? "" : "admin")}>
                        <span>🛠️ Administración</span>
                        <span style={{ fontSize: 10, color: "#aaa" }}>{menuGrupo === "admin" ? "▾" : "▸"}</span>
                      </button>
                      {menuGrupo === "admin" && (
                        <>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("usuarios"); setMenuAbierto(false); }}>👥 Usuarios</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("repartidores"); setMenuAbierto(false); }}>🚚 Repartidores</button>
                          {esSuperadmin && <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("tesoreria"); setMenuAbierto(false); }}>🏦 Tesorería</button>}
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={async () => {
                            setMenuAbierto(false);
                            if (!window.confirm("¿Resincronizar TODOS los pedidos desde Tienda Nube? Puede tardar 1-2 minutos.")) return;
                            try {
                              const res = await axios.post(`${API}/api/admin/backfill-orders`);
                              alert(`✅ Resincronización completa: ${res.data.totalSynced} pedidos actualizados en ${res.data.totalPages} páginas.`);
                              window.location.reload();
                            } catch (err) { alert("❌ Error: " + (err.response?.data?.error || err.message)); }
                          }}>🔄 Resincronizar TN</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={corregirPedidosSinFecha}>🗓️ Corregir pedidos sin fecha</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={anularPasadosHasta}>🗑️ Anular pedidos viejos</button>
                        </>
                      )}
                    </>
                  )}
                  <button
                    style={{ ...s.dropItem, fontWeight: 700, color: "#444", background: "#fafaf8", display: "flex", justifyContent: "space-between", alignItems: "center" }}
                    onClick={() => setMenuGrupo(g => g === "reportes" ? "" : "reportes")}>
                    <span>📊 Reportes</span>
                    <span style={{ fontSize: 10, color: "#aaa" }}>{menuGrupo === "reportes" ? "▾" : "▸"}</span>
                  </button>
                  {menuGrupo === "reportes" && (
                    <>
                      {esAdmin && <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("dashboard"); setMenuAbierto(false); }}>📈 Dashboard ejecutivo</button>}
                      {esAdmin && <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("reporteVentas"); setMenuAbierto(false); }}>📊 Reporte de ventas</button>}
                      <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("reporteReservas"); setMenuAbierto(false); }}>📅 Reporte de reservas</button>
                      <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("reporteProductos"); setMenuAbierto(false); }}>📦 Productos vendidos</button>
                      {esAdmin && <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("reporteFusionado"); setMenuAbierto(false); }}>🧾 Vendido / Por vender</button>}
                      {esAdmin && <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("zonas"); setMenuAbierto(false); }}>📍 Pedidos por zona</button>}
                    </>
                  )}
                  {esSuperadmin && (
                    <>
                      <button
                        style={{ ...s.dropItem, fontWeight: 700, color: "#444", background: "#fafaf8", display: "flex", justifyContent: "space-between", alignItems: "center" }}
                        onClick={() => setMenuGrupo(g => g === "contable" ? "" : "contable")}>
                        <span>📒 Contable</span>
                        <span style={{ fontSize: 10, color: "#aaa" }}>{menuGrupo === "contable" ? "▾" : "▸"}</span>
                      </button>
                      {menuGrupo === "contable" && (
                        <>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("libroVentas"); setMenuAbierto(false); }}>📕 Libro de ventas</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("libroCompras"); setMenuAbierto(false); }}>📗 Libro de compras</button>
                        </>
                      )}
                      <button
                        style={{ ...s.dropItem, fontWeight: 700, color: "#444", background: "#fafaf8", display: "flex", justifyContent: "space-between", alignItems: "center" }}
                        onClick={() => setMenuGrupo(g => g === "rrhh" ? "" : "rrhh")}>
                        <span>👥 RRHH</span>
                        <span style={{ fontSize: 10, color: "#aaa" }}>{menuGrupo === "rrhh" ? "▾" : "▸"}</span>
                      </button>
                      {menuGrupo === "rrhh" && (
                        <>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("empleados"); setMenuAbierto(false); }}>🧑‍🍳 Empleados</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("liquidaciones"); setMenuAbierto(false); }}>🧾 Liquidaciones</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("novedadesRRHH"); setMenuAbierto(false); }}>➕ Novedades</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("reporteRRHH"); setMenuAbierto(false); }}>📊 Costo de personal</button>
                        </>
                      )}
                    </>
                  )}
                  {esAdmin && (
                    <>
                      <button
                        style={{ ...s.dropItem, fontWeight: 700, color: "#444", background: "#fafaf8", display: "flex", justifyContent: "space-between", alignItems: "center" }}
                        onClick={() => setMenuGrupo(g => g === "compras" ? "" : "compras")}>
                        <span>🛒 Compras</span>
                        <span style={{ fontSize: 10, color: "#aaa" }}>{menuGrupo === "compras" ? "▾" : "▸"}</span>
                      </button>
                      {menuGrupo === "compras" && (
                        <>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("ordenesCompra"); setMenuAbierto(false); }}>📋 Órdenes de compra</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("facturasCompra"); setMenuAbierto(false); }}>🧾 Facturas de compra</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("cuentasPorPagar"); setMenuAbierto(false); }}>💳 Cuentas por pagar</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("pagosCompra"); setMenuAbierto(false); }}>💸 Pagos</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("proveedores"); setMenuAbierto(false); }}>🏭 Proveedores</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("categoriasGasto"); setMenuAbierto(false); }}>🏷️ Categorías de gasto</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("gastosComunes"); setMenuAbierto(false); }}>🧾 Gastos comunes</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("categoriasGastoComun"); setMenuAbierto(false); }}>🏷️ Categorías de gastos comunes</button>
                        </>
                      )}
                    </>
                  )}
                  {esGestion && (
                    <>
                      <button
                        style={{ ...s.dropItem, fontWeight: 700, color: "#444", background: "#fafaf8", display: "flex", justifyContent: "space-between", alignItems: "center" }}
                        onClick={() => setMenuGrupo(g => g === "stock" ? "" : "stock")}>
                        <span>📦 Stock</span>
                        <span style={{ fontSize: 10, color: "#aaa" }}>{menuGrupo === "stock" ? "▾" : "▸"}</span>
                      </button>
                      {menuGrupo === "stock" && (
                        <>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("stockActual"); setMenuAbierto(false); }}>📦 Stock actual</button>
                          {(esAdmin || usuario.rol === "encargado") && <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("stockIngreso"); setMenuAbierto(false); }}>📥 Ingreso de mercadería</button>}
                          {(esAdmin || usuario.rol === "encargado") && <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("stockRecuento"); setMenuAbierto(false); }}>📋 Recuento</button>}
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("recetas"); setMenuAbierto(false); }}>📖 Recetas</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("necesidades"); setMenuAbierto(false); }}>🧮 Productos necesarios</button>
                          <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("utilizados"); setMenuAbierto(false); }}>📦 Productos utilizados</button>
                          {esAdmin && <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("insumos"); setMenuAbierto(false); }}>🧾 Insumos</button>}
                        </>
                      )}
                    </>
                  )}
                  <button style={s.dropItem} onClick={() => { setVista("whatsapp"); setMenuAbierto(false); }}>💬 WhatsApp</button>{/* todos los roles */}
                  <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("waPlantillas"); setMenuAbierto(false); }}>📋 Plantillas de WhatsApp</button>
                  {esAdmin && <button style={{ ...s.dropItem, paddingLeft: 30, fontSize: 12, color: "#555" }} onClick={() => { setVista("waConfig"); setMenuAbierto(false); }}>⚙️ Configuración WhatsApp</button>}
                  {esAdmin && <button style={s.dropItem} onClick={() => { setVista("clientes"); setMenuAbierto(false); }}>👥 Clientes</button>}
                  {esAdmin && <button style={s.dropItem} onClick={() => { setVista("ventasRealizar"); setMenuAbierto(false); }}>💼 Ventas a realizar</button>}
                  <button style={s.dropItem} onClick={() => { setVista("tandas"); setMenuAbierto(false); }}>🚚 Tandas activas</button>
                  <button style={s.dropItem} onClick={() => { setVista("caja"); setMenuAbierto(false); }}>💰 Caja</button>
                  {esAdmin && <button style={s.dropItem} onClick={() => { setVista("importar"); setMenuAbierto(false); }}>📥 Importar pedidos</button>}
                  <button style={s.dropItem} onClick={() => { setVista("finalizados"); setMenuAbierto(false); }}>📋 Pedidos finalizados</button>
                  <button style={s.dropItem} onClick={() => { setVista("produccion"); setMenuAbierto(false); }}>🔧 Análisis de producción</button>
                  <button style={s.dropItem} onClick={() => { setVista("cocina"); setMenuAbierto(false); }}>🍳 Tablero de cocina</button>
                  <button style={s.dropItem} onClick={() => { setVista("mapa"); setMenuAbierto(false); }}>🗺️ Mapa de pedidos</button>
                  <button style={{ ...s.dropItem, borderTop: "1px solid #eee", color: "#888" }} onClick={() => { setVista("panel"); setMenuAbierto(false); }}>← Volver al panel</button>
                  </>)}
                </div>
              )}
            </div>
          </div>
        </div>
      );

      const TabBar = () => (
        <div style={s.tabs}>
          {TABS.filter(t => !soloLectura || t.id !== "nuevo").map(t => (
            <button key={t.id} style={{ ...s.tab, ...(tab === t.id ? s.tabActive : {}) }}
              onClick={() => { setTab(t.id); setVista("panel"); setFiltroFecha(""); setFiltroZona(""); }}>
              {t.label}
              <span style={{ ...s.tabCount, ...(tab === t.id ? s.tabCountActive : {}) }}>{conteos[t.id] || 0}</span>
            </button>
          ))}
        </div>
      );

      // Guard del rol comercial (crm): fuera del panel, Clientes y Ventas a realizar → sin acceso.
      if (esCrm && !["panel", "clientes", "ventasRealizar"].includes(vista)) {
        return (
          <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, fontFamily: "system-ui, sans-serif", background: "#f7f7f5", padding: 24, textAlign: "center" }}>
            <div style={{ fontSize: 40 }}>🔒</div>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#333" }}>Sin acceso</div>
            <div style={{ fontSize: 13, color: "#888" }}>Tu usuario comercial tiene acceso a Pedidos, Nuevo pedido, Clientes y Ventas a realizar.</div>
            <button onClick={() => setVista("panel")} style={{ marginTop: 8, fontSize: 13, padding: "9px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}>← Volver al panel</button>
          </div>
        );
      }
      // Guard de acceso: las vistas de plata/administración son SOLO admin. Si un no-admin
      // (encargado/operario) llega igual (deep-link, estado viejo), no se renderiza el contenido.
      const VISTAS_SOLO_ADMIN = ["dashboard", "reporteVentas", "reporteFusionado", "zonas", "usuarios", "repartidores", "importar", "clientes", "ventasRealizar"];
      if (VISTAS_SOLO_ADMIN.includes(vista) && !esAdmin && !(esCrm && ["clientes", "ventasRealizar"].includes(vista))) {
        return (
          <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, fontFamily: "system-ui, sans-serif", background: "#f7f7f5", padding: 24, textAlign: "center" }}>
            <div style={{ fontSize: 40 }}>🔒</div>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#333" }}>Sin acceso</div>
            <div style={{ fontSize: 13, color: "#888" }}>Esta sección es solo para administradores.</div>
            <button onClick={() => setVista("panel")} style={{ marginTop: 8, fontSize: 13, padding: "9px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}>← Volver al panel</button>
          </div>
        );
      }

      // Guard superadmin-only (módulo Contable). Mismo patrón que el admin, pero exige superadmin.
      const VISTAS_SOLO_SUPERADMIN = ["libroVentas", "libroCompras", "empleados", "liquidaciones", "novedadesRRHH", "reporteRRHH", "tesoreria"];
      if (VISTAS_SOLO_SUPERADMIN.includes(vista) && !esSuperadmin) {
        return (
          <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, fontFamily: "system-ui, sans-serif", background: "#f7f7f5", padding: 24, textAlign: "center" }}>
            <div style={{ fontSize: 40 }}>🔒</div>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#333" }}>Sin acceso</div>
            <div style={{ fontSize: 13, color: "#888" }}>Esta sección es solo para superadministradores.</div>
            <button onClick={() => setVista("panel")} style={{ marginTop: 8, fontSize: 13, padding: "9px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}>← Volver al panel</button>
          </div>
        );
      }

      // Guard módulo Compras (admin + superadmin).
      const VISTAS_COMPRAS = ["ordenesCompra", "facturasCompra", "cuentasPorPagar", "proveedores", "categoriasGasto", "gastosComunes", "categoriasGastoComun"];
      if (VISTAS_COMPRAS.includes(vista) && !esAdmin) {
        return (
          <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, fontFamily: "system-ui, sans-serif", background: "#f7f7f5", padding: 24, textAlign: "center" }}>
            <div style={{ fontSize: 40 }}>🔒</div>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#333" }}>Sin acceso</div>
            <div style={{ fontSize: 13, color: "#888" }}>Esta sección es solo para administradores.</div>
            <button onClick={() => setVista("panel")} style={{ marginTop: 8, fontSize: 13, padding: "9px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}>← Volver al panel</button>
          </div>
        );
      }

      // Guard módulo Stock. Ver = gestión; ingreso/recuento = admin/superadmin/encargado; maestro insumos = admin/superadmin.
      const VISTAS_STOCK = ["stockActual", "stockIngreso", "stockRecuento", "insumos", "recetas", "necesidades", "utilizados"];
      const sinAccesoStock = (texto) => (
        <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, fontFamily: "system-ui, sans-serif", background: "#f7f7f5", padding: 24, textAlign: "center" }}>
          <div style={{ fontSize: 40 }}>🔒</div>
          <div style={{ fontSize: 16, fontWeight: 700, color: "#333" }}>Sin acceso</div>
          <div style={{ fontSize: 13, color: "#888" }}>{texto}</div>
          <button onClick={() => setVista("panel")} style={{ marginTop: 8, fontSize: 13, padding: "9px 16px", borderRadius: 8, border: "1px solid #ddd", background: "#fff", cursor: "pointer" }}>← Volver al panel</button>
        </div>
      );
      if (VISTAS_STOCK.includes(vista) && !esGestion) return sinAccesoStock("No tenés permiso para ver el stock.");
      if (["stockIngreso", "stockRecuento"].includes(vista) && !(esAdmin || usuario.rol === "encargado")) return sinAccesoStock("Solo admin, superadmin y encargados pueden cargar stock.");
      if (vista === "insumos" && !esAdmin) return sinAccesoStock("El maestro de insumos es solo para administradores.");
      // Bandeja de WhatsApp: cualquier usuario logueado. Solo queda afuera la sesión de emergencia (sin 2FA).
      if (["whatsapp", "waPlantillas", "waConfig"].includes(vista) && emergencia) return sinAccesoStock("La bandeja de WhatsApp no está disponible en el modo de emergencia.");

    if (vista === "repartidores") {
        return (
          <div style={s.wrap}>
            {Header()}
            <div style={{ padding: 24, maxWidth: 500 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20 }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>🚚 Repartidores</h2>
              </div>
              <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 }}>
                <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
                  <input id="nuevoRep" style={{ ...s.formInput, flex: 1 }} placeholder="Nombre del nuevo repartidor" onKeyDown={e => { if (e.key === "Enter") document.getElementById("btnAddRep").click(); }} />
                  <button id="btnAddRep" style={{ fontSize: 12, padding: "7px 14px", borderRadius: 6, border: "none", background: "#F68B32", color: "#fff", cursor: "pointer", fontWeight: 600 }}
                    onClick={async () => {
                      const input = document.getElementById("nuevoRep");
                      const nombre = input.value.trim();
                      if (!nombre) return;
                      try {
                        await axios.post(`${API}/api/repartidores`, { nombre });
                        input.value = "";
                        const res = await axios.get(`${API}/api/repartidores`);
                        setRepartidoresLista(res.data.map(r => r.nombre));
                      } catch (err) { alert("Error: " + (err.response?.data?.error || err.message)); }
                    }}>+ Agregar</button>
                </div>
                {repartidoresLista.map((nombre, i) => (
                  <div key={nombre} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 0", borderBottom: "1px solid #f5f5f5" }}>
                    <span style={{ fontSize: 13, color: "#333", fontWeight: nombre === "Sin asignar" ? 400 : 500 }}>{nombre}</span>
                    {nombre !== "Sin asignar" && (
                      <button style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid #c0392b", background: "#fdecea", color: "#c0392b", cursor: "pointer" }}
                        onClick={async () => {
                          if (!window.confirm(`¿Eliminar a ${nombre}?`)) return;
                          try {
                            const resAll = await axios.get(`${API}/api/repartidores`);
                            const rep = resAll.data.find(r => r.nombre === nombre);
                            if (rep) await axios.delete(`${API}/api/repartidores/${rep.id}`);
                            const res = await axios.get(`${API}/api/repartidores`);
                            setRepartidoresLista(res.data.map(r => r.nombre));
                          } catch (err) { alert("Error: " + (err.response?.data?.error || err.message)); }
                        }}>✕ Eliminar</button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        );
      }
      if (vista === "ventasRealizar") {
        return <div style={s.wrap}>{Header()}<VistaVentasRealizar usuario={usuario} onVolver={() => setVista("panel")} /></div>;
      }
      if (vista === "usuarios") {
        return <div style={s.wrap}>{Header()}<Usuarios onVolver={() => setVista("panel")} /></div>;
      }
      if (vista === "caja") {
        return <div style={s.wrap}>{Header()}<VistaCaja pedidosFinalizados={pedidosFinalizados} pedidosActivos={pedidosActivos} onVolver={() => setVista("panel")} usuario={usuario} /></div>;
      }
if (vista === "dashboard") {
        const filtrarVentas = (desde, hasta) => repPedidos.filter(p => {
          const est = p.estado;
          if (est === "Anulado") return false;
          if (!p.fechaDisplay) return false;
          if (p.fechaDisplay < desde || p.fechaDisplay > hasta) return false;
          if (dashOrigen === "manual" && !p.esManual) return false;
          if (dashOrigen === "online" && p.esManual) return false;
          return true;
        });
        const ventasAct = filtrarVentas(dashDesde, dashHasta);
        // Período anterior: en "semana", mismo tramo de la semana pasada; en "custom",
        // misma duración inmediatamente anterior. (ver rangoAnterior)
        const { prevDesde, prevHasta } = rangoAnterior(dashModo, dashDesde, dashHasta);
        const ventasPrev = filtrarVentas(prevDesde, prevHasta);
        const totalAct = ventasAct.reduce((a, p) => a + p.totalNum, 0);
        const totalPrev = ventasPrev.reduce((a, p) => a + p.totalNum, 0);
        const variacion = totalPrev > 0 ? ((totalAct - totalPrev) / totalPrev) * 100 : null;
        const ticketProm = ventasAct.length > 0 ? totalAct / ventasAct.length : 0;
        const porMedioDash = MEDIOS_PAGO.map(m => {
          const lista = ventasAct.filter(p => p.medioPago === m);
          return { medio: m, total: lista.reduce((a, p) => a + p.totalNum, 0), cantidad: lista.length };
        }).filter(x => x.total > 0).sort((a, b) => b.total - a.total);
        const totalAT = ventasAct.filter(p => p.local === "A. Thomas").reduce((a, p) => a + p.totalNum, 0);
        const totalFR = ventasAct.filter(p => p.local === "French").reduce((a, p) => a + p.totalNum, 0);
        const pctAT = totalAct > 0 ? Math.round((totalAT / totalAct) * 100) : 0;
        const pctFR = totalAct > 0 ? Math.round((totalFR / totalAct) * 100) : 0;
        return (
          <div style={s.wrap}>
            {Header()}
            <div style={{ padding: 24 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>📈 Dashboard ejecutivo</h2>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={dashDesde} onChange={e => { setDashDesde(e.target.value); setDashModo("custom"); }} />
                  <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={dashHasta} onChange={e => { setDashHasta(e.target.value); setDashModo("custom"); }} />
                  <button style={s.btnVolver} onClick={() => { setDashModo("semana"); setDashDesde(lunesDeLaSemana(HOY)); setDashHasta(HOY); }}>Esta semana</button>
                  <button style={s.btnVolver} onClick={() => { setDashModo("custom"); setDashDesde(HOY.slice(0, 8) + "01"); setDashHasta(HOY); }}>Este mes</button>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 20, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "#888", fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.3 }}>Origen:</span>
                {[{ id: "todos", label: "🧾 Todos" }, { id: "online", label: "🌐 Online (web)" }, { id: "manual", label: "✍️ Manual" }].map(opt => (
                  <button key={opt.id} onClick={() => setDashOrigen(opt.id)}
                    style={{ fontSize: 12, padding: "6px 14px", borderRadius: 6, border: "1px solid", cursor: "pointer", borderColor: dashOrigen === opt.id ? "#F68B32" : "#ddd", background: dashOrigen === opt.id ? "#F68B32" : "#fff", color: dashOrigen === opt.id ? "#fff" : "#555", fontWeight: dashOrigen === opt.id ? 600 : 400 }}>
                    {opt.label}
                  </button>
                ))}
              </div>
              {repLoading ? (
                <div style={{ padding: "60px 0", textAlign: "center", color: "#888", fontSize: 14 }}>⏳ Cargando datos históricos…</div>
              ) : repError ? (
                <div style={{ padding: "20px", background: "#fdecea", color: "#c0392b", borderRadius: 8, fontSize: 14, fontWeight: 500 }}>⚠️ {repError}</div>
              ) : (<>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))", gap: 12, marginBottom: 24 }}>
                <div style={{ background: "#F68B32", borderRadius: 10, padding: "16px 18px", color: "#fff" }}>
                  <div style={{ fontSize: 11, opacity: 0.85, marginBottom: 4, textTransform: "uppercase", letterSpacing: 0.5 }}>Ventas del período</div>
                  <div style={{ fontSize: 26, fontWeight: 700 }}>{fmt(totalAct)}</div>
                  <div style={{ fontSize: 11, opacity: 0.85, marginTop: 4 }}>{ventasAct.length} pedidos</div>
                </div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "16px 18px" }}>
                  <div style={{ fontSize: 11, color: "#aaa", marginBottom: 4, textTransform: "uppercase", letterSpacing: 0.5 }}>Período anterior</div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: "#333" }}>{fmt(totalPrev)}</div>
                  {variacion !== null ? (
                    <div style={{ fontSize: 13, fontWeight: 600, marginTop: 4, color: variacion >= 0 ? "#1a9c4b" : "#c0392b" }}>
                      {variacion >= 0 ? "↑" : "↓"} {Math.abs(variacion).toFixed(1)}% {dashModo === "semana" ? "vs semana pasada" : "vs período anterior"}
                    </div>
                  ) : <div style={{ fontSize: 12, color: "#aaa", marginTop: 4 }}>Sin datos previos</div>}
                </div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "16px 18px" }}>
                  <div style={{ fontSize: 11, color: "#aaa", marginBottom: 4, textTransform: "uppercase", letterSpacing: 0.5 }}>Ticket promedio</div>
                  <div style={{ fontSize: 22, fontWeight: 700, color: "#333" }}>{fmt(Math.round(ticketProm))}</div>
                </div>
              </div>
              <div style={{ fontSize: 13, fontWeight: 600, color: "#333", marginBottom: 10 }}>💳 Por medio de cobro</div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 10, marginBottom: 24 }}>
                {porMedioDash.length === 0 && <div style={{ fontSize: 13, color: "#aaa" }}>Sin ventas en este período.</div>}
                {porMedioDash.map(x => (
                  <div key={x.medio} style={{ background: "#fff", border: "1px solid #eee", borderRadius: 8, padding: "12px 14px" }}>
                    <div style={{ fontSize: 12, color: "#555", marginBottom: 4 }}>{x.medio}</div>
                    <div style={{ fontSize: 18, fontWeight: 700, color: "#F68B32" }}>{fmt(x.total)}</div>
                    <div style={{ fontSize: 11, color: "#aaa" }}>{totalAct > 0 ? Math.round((x.total / totalAct) * 100) : 0}% · {x.cantidad} pedidos</div>
                  </div>
                ))}
              </div>
              <div style={{ fontSize: 13, fontWeight: 600, color: "#333", marginBottom: 10 }}>📍 Por local</div>
              <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 18, maxWidth: 520 }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                  <span style={{ fontSize: 13, color: "#333" }}>A. Thomas</span>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{fmt(totalAT)} <span style={{ color: "#aaa", fontWeight: 400 }}>({pctAT}%)</span></span>
                </div>
                <div style={{ height: 8, background: "#eee", borderRadius: 4, overflow: "hidden", marginBottom: 14 }}>
                  <div style={{ width: `${pctAT}%`, height: "100%", background: "#F68B32" }} />
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                  <span style={{ fontSize: 13, color: "#333" }}>French</span>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{fmt(totalFR)} <span style={{ color: "#aaa", fontWeight: 400 }}>({pctFR}%)</span></span>
                </div>
                <div style={{ height: 8, background: "#eee", borderRadius: 4, overflow: "hidden" }}>
                  <div style={{ width: `${pctFR}%`, height: "100%", background: "#0c447c" }} />
                </div>
              </div>
              </>)}
            </div>
          </div>
        );
      }
      // Render compartido entre "Reporte de ventas" (finalizados, vía repPedidos)
      // y "Reporte de reservas" (pedidos activos a futuro). Misma presentación,
      // tarjetas por medio de pago, totales, filtros y exports. El modo sólo
      // cambia título/archivo/etiquetas; la lógica de agregación es idéntica.
      const renderReporteVR = ({ pedidos, titulo, tituloExport, emoji, fileBase, sheetName, emptyMsg, loading, error, desde, setDesde, hasta, setHasta, atajosFecha = true, medio, setMedio, repartidor, setRepartidor, local, setLocal, tipo, setTipo, turno, setTurno }) => {
        const conTurno = !!setTurno; // el filtro/desglose por turno solo se activa donde se pasa (reservas)
        const filtradas = pedidos.filter(p => {
          const est = p.estado;
          if (est === "Anulado") return false;
          if (desde && p.fechaDisplay && p.fechaDisplay < desde) return false;
          if (hasta && p.fechaDisplay && p.fechaDisplay > hasta) return false;
          if (medio && p.medioPago !== medio) return false;
          if (repartidor && (p.repartidor || "Sin asignar") !== repartidor) return false;
          if (local && p.local !== local) return false;
          // Tipo de entrega: "" no filtra. Retiro/Delivery por p.tabActual (retiro-*/delivery-*).
          if (tipo && (tipo === "retiro") !== String(p.tabActual || "").startsWith("retiro")) return false;
          // Turno por hora de inicio de franja ("" no filtra). Solo cuando conTurno.
          if (turno && turnoDe(p.franjaDisplay) !== turno) return false;
          if ((desde || hasta) && !p.fechaDisplay) return false;
          return true;
        }).sort((a, b) => { if (!a.fechaDisplay) return 1; if (!b.fechaDisplay) return -1; return b.fechaDisplay.localeCompare(a.fechaDisplay); });
        const totalGeneral = filtradas.reduce((acc, p) => acc + p.totalNum, 0);
        const porMedio = MEDIOS_PAGO.reduce((acc, m) => { acc[m] = filtradas.filter(p => p.medioPago === m).reduce((a, p) => a + p.totalNum, 0); return acc; }, {});
        const tag = fechaTagArchivo(desde, hasta);
        const exportarVRExcel = () => {
          const datos = filtradas.map(p => ({ "Nº": p.numero, "Cliente": p.cliente, "Productos": p.productos, "Medio de pago": p.medioPago, "Código MKP": p.codigoPago || "", "Repartidor": repartidorReporte(p), "Fecha": p.fechaDisplay || "", "Local": p.local, "Total": p.totalNum, ...(conTurno ? { "Turno": turnoDe(p.franjaDisplay) } : {}) }));
          const resumen = MEDIOS_PAGO.filter(m => porMedio[m] > 0).map(m => ({ "Medio de pago": m, "Pedidos": filtradas.filter(p => p.medioPago === m).length, "Total": porMedio[m] }));
          resumen.push({ "Medio de pago": "TOTAL GENERAL", "Pedidos": filtradas.length, "Total": totalGeneral });
          const sheets = [{ name: sheetName, data: datos }, { name: "Resumen", data: resumen }];
          if (conTurno) {
            // Desglose por turno (orden canónico), refleja el filtro aplicado.
            const porTurno = TURNOS_ORDEN
              .map(t => { const ped = filtradas.filter(p => turnoDe(p.franjaDisplay) === t); return { "Turno": t, "Pedidos": ped.length, "Total": ped.reduce((a, p) => a + p.totalNum, 0) }; })
              .filter(r => r["Pedidos"] > 0);
            if (porTurno.length) sheets.push({ name: "Por turno", data: porTurno });
          }
          exportarExcel(`${fileBase}_${tag}.xlsx`, sheets);
        };
        const exportarVRPDF = () => {
          const filas = filtradas.map(p => [p.numero, p.cliente, p.productos.length > 50 ? p.productos.substring(0, 50) + "..." : p.productos, p.medioPago, p.codigoPago || "—", p.fechaDisplay || "—", p.local, fmt(p.totalNum)]);
          const subt = (desde || hasta) ? `Desde ${desde || "inicio"} hasta ${hasta || "hoy"}` : "Todas las fechas";
          exportarPDF(`${fileBase}_${tag}.pdf`, tituloExport, ["Nº", "Cliente", "Productos", "Medio pago", "Cód. MKP", "Fecha", "Local", "Total"], filas, `Total: ${fmt(totalGeneral)}  ·  ${filtradas.length} pedidos`, subt);
        };
        return (
          <div style={s.wrap}>
            {Header()}
            <div style={{ padding: 24 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>{emoji} {titulo}</h2>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={desde} onChange={e => setDesde(e.target.value)} />
                  <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={hasta} onChange={e => setHasta(e.target.value)} />
                  {atajosFecha && <AtajosFecha desde={desde} hasta={hasta} setDesde={setDesde} setHasta={setHasta} />}
                  <select style={{ ...s.select, padding: "5px 8px" }} value={medio} onChange={e => setMedio(e.target.value)}>
                    <option value="">Todos los medios</option>
                    {MEDIOS_PAGO.map(m => <option key={m} value={m}>{m}</option>)}
                  </select>
                  <select style={{ ...s.select, padding: "5px 8px" }} value={repartidor} onChange={e => setRepartidor(e.target.value)}>
                    <option value="">Todos los repartidores</option>
                    {repartidoresLista.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                  <select style={{ ...s.select, padding: "5px 8px" }} value={local} onChange={e => setLocal(e.target.value)}>
                    <option value="">Todos los locales</option>
                    <option value="A. Thomas">A. Thomas</option>
                    <option value="French">French</option>
                  </select>
                  <select style={{ ...s.select, padding: "5px 8px" }} value={tipo} onChange={e => setTipo(e.target.value)}>
                    <option value="">Todos</option>
                    <option value="retiro">Retiro</option>
                    <option value="delivery">Delivery</option>
                  </select>
                  {conTurno && (
                    <select style={{ ...s.select, padding: "5px 8px" }} value={turno} onChange={e => setTurno(e.target.value)}>
                      <option value="">Turno: todos</option>
                      {TURNOS_ORDEN.map(t => <option key={t} value={t}>{t}</option>)}
                    </select>
                  )}
                  {(desde || hasta || medio || repartidor || local || tipo || turno) && (
                    <button style={{ ...s.btnVolver, color: "#c0392b", borderColor: "#c0392b" }} onClick={() => { setDesde(""); setHasta(""); setMedio(""); setRepartidor(""); setLocal(""); setTipo(""); if (setTurno) setTurno(""); }}>✕ Limpiar</button>
                  )}
                  {filtradas.length > 0 && (<><button style={btnExportar("#F68B32")} onClick={exportarVRExcel}>📊 Excel</button><button style={btnExportar("#c0392b")} onClick={exportarVRPDF}>📄 PDF</button></>)}
                </div>
              </div>
              {loading ? (
                <div style={{ padding: "60px 0", textAlign: "center", color: "#888", fontSize: 14 }}>⏳ Cargando datos históricos…</div>
              ) : error ? (
                <div style={{ padding: "20px", background: "#fdecea", color: "#c0392b", borderRadius: 8, fontSize: 14, fontWeight: 500 }}>⚠️ {error}</div>
              ) : (<>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: 10, marginBottom: 20 }}>
                {MEDIOS_PAGO.filter(m => porMedio[m] > 0).map(m => (
                  <div key={m} style={{ background: "#fff", border: "1px solid #eee", borderRadius: 8, padding: "12px 14px" }}>
                    <div style={{ fontSize: 11, color: "#aaa", marginBottom: 4 }}>{m}</div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: "#F68B32" }}>{fmt(porMedio[m])}</div>
                    <div style={{ fontSize: 11, color: "#aaa" }}>{filtradas.filter(p => p.medioPago === m).length} pedidos</div>
                  </div>
                ))}
                <div style={{ background: "#F68B32", border: "1px solid #F68B32", borderRadius: 8, padding: "12px 14px" }}>
                  <div style={{ fontSize: 11, color: "#a8d5b5", marginBottom: 4 }}>TOTAL</div>
                  <div style={{ fontSize: 16, fontWeight: 700, color: "#fff" }}>{fmt(totalGeneral)}</div>
                  <div style={{ fontSize: 11, color: "#a8d5b5" }}>{filtradas.length} pedidos</div>
                </div>
              </div>
              <div style={s.lista}>
                <div style={s.cabecera}>
                  <span style={{ ...s.col, flex: 0.6 }}>Nº</span><span style={{ ...s.col, flex: 1.5 }}>Cliente</span>
                  <span style={{ ...s.col, flex: 1 }}>Productos</span><span style={{ ...s.col, flex: 0.8 }}>Medio de pago</span>
                  <span style={{ ...s.col, flex: 0.7, textAlign: "center" }}>Fecha</span><span style={{ ...s.col, flex: 0.7, textAlign: "center" }}>Local</span>
                  <span style={{ ...s.col, flex: 0.7, textAlign: "right" }}>Monto</span>
                </div>
                {filtradas.length === 0 && <div style={s.empty}>{emptyMsg}</div>}
                {filtradas.map(p => (
                  <div key={p.id} style={s.fila}>
                    <div style={{ ...s.filaTop, cursor: "default" }}>
                      <span style={{ ...s.cel, flex: 0.6 }}><span style={s.numero}>{p.numero}</span></span>
                      <span style={{ ...s.cel, flex: 1.5 }}>{p.cliente}</span>
                      <span style={{ ...s.cel, flex: 1 }}><ProductosChips productos={p.productos} /></span>
                      <span style={{ ...s.cel, flex: 0.8 }}>{p.medioPago}</span>
                      <span style={{ ...s.cel, flex: 0.7, textAlign: "center", color: "#555" }}>{p.fechaDisplay ? new Date(p.fechaDisplay+"T12:00:00").toLocaleDateString("es-AR",{day:"numeric",month:"short"}) : "—"}</span>
                      <span style={{ ...s.cel, flex: 0.7, textAlign: "center" }}><span style={{ fontSize: 11, background: "#eaf3de", color: "#27500a", padding: "2px 7px", borderRadius: 4 }}>{p.local}</span></span>
                      <span style={{ ...s.cel, flex: 0.7, textAlign: "right", fontWeight: 600 }}>{p.total}</span>
                    </div>
                  </div>
                ))}
                {filtradas.length > 0 && <div style={{ display: "flex", justifyContent: "flex-end", padding: "12px 14px", borderTop: "2px solid #eee", fontWeight: 700, fontSize: 14, color: "#F68B32" }}>Total: {fmt(totalGeneral)}</div>}
              </div>
              </>)}
            </div>
          </div>
        );
      };

      if (vista === "reporteVentas") {
        return renderReporteVR({
          pedidos: repPedidos,
          titulo: "Reporte de ventas", tituloExport: "Reporte de Ventas", emoji: "📊",
          fileBase: "ventas", sheetName: "Ventas", emptyMsg: "No hay ventas en ese rango.",
          loading: repLoading, error: repError,
          desde: rvDesde, setDesde: setRvDesde, hasta: rvHasta, setHasta: setRvHasta,
          medio: rvMedio, setMedio: setRvMedio, repartidor: rvRepartidor, setRepartidor: setRvRepartidor,
          local: rvLocal, setLocal: setRvLocal, tipo: rvTipo, setTipo: setRvTipo,
        });
      }

      if (vista === "reporteReservas") {
        // Sólo activos a futuro: fechaDisplay >= HOY. Los vencidos (fecha pasada)
        // y los sin fecha quedan fuera. No hay fetch: usa pedidosActivos en memoria.
        const reservasBase = pedidosActivos.filter(p => p.fechaDisplay && p.fechaDisplay >= HOY);
        return renderReporteVR({
          pedidos: reservasBase,
          titulo: "Reporte de Reservas", tituloExport: "Reporte de Reservas", emoji: "📅",
          fileBase: "reservas", sheetName: "Reservas", emptyMsg: "No hay reservas en ese rango.",
          loading: false, error: null,
          desde: rrDesde, setDesde: setRrDesde, hasta: rrHasta, setHasta: setRrHasta, atajosFecha: false,
          medio: rrMedio, setMedio: setRrMedio, repartidor: rrRepartidor, setRepartidor: setRrRepartidor,
          local: rrLocal, setLocal: setRrLocal, tipo: rrTipo, setTipo: setRrTipo, turno: rrTurno, setTurno: setRrTurno,
        });
      }

      if (vista === "reporteProductos") {
        const pedidosBase = repPedidos.filter(p => {
          const est = p.estado;
          if (est === "Anulado") return false;
          if (rpDesde && p.fechaDisplay && p.fechaDisplay < rpDesde) return false;
          if (rpHasta && p.fechaDisplay && p.fechaDisplay > rpHasta) return false;
          if (rpLocal && p.local !== rpLocal) return false;
          return true;
        });
        const productosMap = {};
        pedidosBase.forEach(p => {
          p.productos.split(", ").forEach(item => {
            const match = item.match(/^(.+) x(\d+)$/);
            if (!match) return;
            const raw = match[1].trim();
            const nombre = normalizarProducto(raw);      // unifica corto/largo/MKP/Nueva
            if (esExcluidoProduccion(nombre) || esBasuraVenta(nombre)) return;   // envíos/medios de pago + basura (cupones, notas, promos, variables)
            const cantidad = Number(match[2]);
            if (!productosMap[nombre]) {
              // Categoría heredada del catálogo TN por nombre canónico (clave tolerante). Los
              // manuales heredan la del equivalente web. Sin match / TN caído → "Sin categoría".
              const categoria = (catVentasMap && catVentasMap[claveProducto(nombre)]) || "Sin categoría";
              productosMap[nombre] = { nombre, cantidad: 0, categoria };
            }
            productosMap[nombre].cantidad += cantidad;
          });
        });
        const listaCompleta = Object.values(productosMap).sort((a, b) => b.cantidad - a.cantidad);
        // Categorías presentes (para el select): alfabético, con "Sin categoría" al final.
        const categoriasDisponibles = Array.from(new Set(listaCompleta.map(p => p.categoria)))
          .sort((a, b) => a === "Sin categoría" ? 1 : b === "Sin categoría" ? -1 : a.localeCompare(b));
        const listaProductos = rpCategoria ? listaCompleta.filter(p => p.categoria === rpCategoria) : listaCompleta;
        const totalUnidades = listaProductos.reduce((a, p) => a + p.cantidad, 0);
        const tagRp = fechaTagArchivo(rpDesde, rpHasta);
        const exportarProdExcel = () => {
          const datos = listaProductos.map((prod, i) => ({ "Ranking": i + 1, "Producto": prod.nombre, "Categoría": prod.categoria, "Unidades vendidas": prod.cantidad, "% del total": totalUnidades > 0 ? `${((prod.cantidad / totalUnidades) * 100).toFixed(1)}%` : "0%" }));
          datos.push({ "Ranking": "", "Producto": "TOTAL", "Categoría": "", "Unidades vendidas": totalUnidades, "% del total": "100%" });
          exportarExcel(`productos_vendidos_${tagRp}.xlsx`, [{ name: "Productos", data: datos }]);
        };
        const exportarProdPDF = () => {
          const filas = listaProductos.map((prod, i) => [i + 1, prod.nombre, prod.categoria, prod.cantidad, totalUnidades > 0 ? `${((prod.cantidad / totalUnidades) * 100).toFixed(1)}%` : "0%"]);
          const subtBase = (rpDesde || rpHasta) ? `Desde ${rpDesde || "inicio"} hasta ${rpHasta || "hoy"}` : "Todas las fechas";
          const subt = rpCategoria ? `${subtBase}  ·  Categoría: ${rpCategoria}` : subtBase;
          exportarPDF(`productos_vendidos_${tagRp}.pdf`, "Productos Vendidos", ["#", "Producto", "Categoría", "Unidades", "% del total"], filas, `Total: ${totalUnidades} unidades  ·  ${pedidosBase.length} pedidos`, subt);
        };
        return (
          <div style={s.wrap}>
            {Header()}
            <div style={{ padding: 24 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>📦 Productos vendidos</h2>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={rpDesde} onChange={e => setRpDesde(e.target.value)} />
                  <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={rpHasta} onChange={e => setRpHasta(e.target.value)} />
                  <AtajosFecha desde={rpDesde} hasta={rpHasta} setDesde={setRpDesde} setHasta={setRpHasta} />
                  <select style={{ ...s.select, padding: "5px 8px" }} value={rpLocal} onChange={e => setRpLocal(e.target.value)}>
                    <option value="">Todos los locales</option>
                    <option value="A. Thomas">A. Thomas</option>
                    <option value="French">French</option>
                  </select>
                  <select style={{ ...s.select, padding: "5px 8px" }} value={rpCategoria} onChange={e => setRpCategoria(e.target.value)} title={catVentasMap === null ? "Cargando categorías…" : ""}>
                    <option value="">Todas las categorías</option>
                    {categoriasDisponibles.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                  {(rpDesde || rpHasta || rpLocal || rpCategoria) && <button style={{ ...s.btnVolver, color: "#c0392b", borderColor: "#c0392b" }} onClick={() => { setRpDesde(""); setRpHasta(""); setRpLocal(""); setRpCategoria(""); }}>✕ Limpiar</button>}
                  {listaProductos.length > 0 && (<><button style={btnExportar("#F68B32")} onClick={exportarProdExcel}>📊 Excel</button><button style={btnExportar("#c0392b")} onClick={exportarProdPDF}>📄 PDF</button></>)}
                </div>
              </div>
              {repLoading ? (
                <div style={{ padding: "60px 0", textAlign: "center", color: "#888", fontSize: 14 }}>⏳ Cargando datos históricos…</div>
              ) : repError ? (
                <div style={{ padding: "20px", background: "#fdecea", color: "#c0392b", borderRadius: 8, fontSize: 14, fontWeight: 500 }}>⚠️ {repError}</div>
              ) : (<>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: 10, marginBottom: 20 }}>
                <div style={{ background: "#F68B32", border: "1px solid #F68B32", borderRadius: 8, padding: "12px 14px" }}><div style={{ fontSize: 11, color: "#a8d5b5", marginBottom: 4 }}>TOTAL UNIDADES</div><div style={{ fontSize: 22, fontWeight: 700, color: "#fff" }}>{totalUnidades}</div><div style={{ fontSize: 11, color: "#a8d5b5" }}>{pedidosBase.length} pedidos</div></div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 8, padding: "12px 14px" }}><div style={{ fontSize: 11, color: "#aaa", marginBottom: 4 }}>PRODUCTOS DISTINTOS</div><div style={{ fontSize: 22, fontWeight: 700, color: "#333" }}>{listaProductos.length}</div></div>
              </div>
              <div style={s.lista}>
                <div style={s.cabecera}>
                  <span style={{ ...s.col, flex: 0.5, textAlign: "center" }}>#</span><span style={{ ...s.col, flex: 2.5 }}>Producto</span><span style={{ ...s.col, flex: 1 }}>Categoría</span>
                  <span style={{ ...s.col, flex: 1, textAlign: "center" }}>Unidades vendidas</span><span style={{ ...s.col, flex: 1, textAlign: "center" }}>% del total</span>
                </div>
                {listaProductos.length === 0 && <div style={s.empty}>No hay ventas en ese rango.</div>}
                {listaProductos.map((prod, i) => (
                  <div key={prod.nombre} style={s.fila}>
                    <div style={{ ...s.filaTop, cursor: "default" }}>
                      <span style={{ ...s.cel, flex: 0.5, textAlign: "center", color: "#aaa", fontWeight: 600 }}>{i + 1}</span>
                      <span style={{ ...s.cel, flex: 2.5, fontWeight: i < 3 ? 600 : 400 }}>{i === 0 && <span style={{ marginRight: 6 }}>🥇</span>}{i === 1 && <span style={{ marginRight: 6 }}>🥈</span>}{i === 2 && <span style={{ marginRight: 6 }}>🥉</span>}{prod.nombre}</span>
                      <span style={{ ...s.cel, flex: 1, fontSize: 12, color: prod.categoria === "Sin categoría" ? "#bbb" : "#888" }}>{prod.categoria}</span>
                      <span style={{ ...s.cel, flex: 1, textAlign: "center", fontWeight: 600, color: "#F68B32", fontSize: 14 }}>{prod.cantidad}</span>
                      <span style={{ ...s.cel, flex: 1, textAlign: "center" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, justifyContent: "center" }}>
                          <div style={{ width: 80, height: 6, background: "#eee", borderRadius: 3, overflow: "hidden" }}><div style={{ width: `${Math.round((prod.cantidad / listaProductos[0].cantidad) * 100)}%`, height: "100%", background: "#F68B32", borderRadius: 3 }} /></div>
                          <span style={{ fontSize: 11, color: "#888" }}>{Math.round((prod.cantidad / totalUnidades) * 100)}%</span>
                        </div>
                      </span>
                    </div>
                  </div>
                ))}
                {listaProductos.length > 0 && <div style={{ display: "flex", justifyContent: "flex-end", padding: "12px 14px", borderTop: "2px solid #eee", fontWeight: 700, fontSize: 14, color: "#F68B32" }}>Total unidades: {totalUnidades}</div>}
              </div>
              </>)}
            </div>
          </div>
        );
      }

      if (vista === "zonas") {
        // Reporte de pedidos por repartidor y área geográfica (solo admin).
        const AREAS = Array.from({ length: 10 }, (_, i) => i + 1);
        const filasBase = zonasData?.repartidores || [];
        const filas = zonasRepartidor ? filasBase.filter(r => r.repartidor === zonasRepartidor) : filasBase;
        const areasMostradas = zonasArea ? [Number(zonasArea)] : AREAS;
        const sumCol = (key) => filas.reduce((a, r) => a + (r[key] || 0), 0);
        const costos = zonasData?.costoArea || {};                       // { "1".."10": costo } (persistido)
        const fmtCosto = (n) => `$${Number(costos[n] ?? 1).toLocaleString("es-AR")}`;
        const th = { padding: "8px 10px", fontSize: 11, fontWeight: 700, color: "#888", textTransform: "uppercase", letterSpacing: 0.3, textAlign: "center", borderBottom: "2px solid #eee", whiteSpace: "nowrap" };
        const thL = { ...th, textAlign: "left", position: "sticky", left: 0, background: "#fff" };
        const td = { padding: "7px 10px", fontSize: 13, color: "#333", textAlign: "center", borderBottom: "1px solid #f0f0ee", whiteSpace: "nowrap" };
        const tdL = { ...td, textAlign: "left", fontWeight: 600, position: "sticky", left: 0, background: "#fff" };
        const motivoLabel = (pd) => pd.area != null ? pd.area : (pd.motivo === "sin_coordenada" ? "Sin coord" : pd.motivo === "fuera_de_area" ? "Fuera de área" : pd.motivo === "dudosa" ? "Dudosa" : "");
        const exportarZonasExcel = () => {
          // Solapa 1: Resumen (matriz, respeta filtros de repartidor/área).
          const filaObj = (r, esTotal) => {
            const o = { "Repartidor": esTotal ? "TOTAL" : r.repartidor };
            areasMostradas.forEach(n => { o["Área " + n] = esTotal ? sumCol("area" + n) : r["area" + n]; });
            o["Sin coord"] = esTotal ? sumCol("sin_coordenada") : r.sin_coordenada;
            o["Fuera de área"] = esTotal ? sumCol("fuera_de_area") : r.fuera_de_area;
            o["Dudosa"] = esTotal ? sumCol("dudosa") : r.dudosa;
            o["Total pedidos"] = esTotal ? sumCol("total_pedidos") : r.total_pedidos;
            o["Total costo"] = esTotal ? sumCol("total_costo") : r.total_costo;
            return o;
          };
          const resumen = filas.map(r => filaObj(r, false));
          resumen.push(filaObj(null, true));
          // Solapa 2: Detalle — SIEMPRE todos los pedidos del rango (NO aplica los
          // filtros de repartidor/área de la pantalla). Ordenado por repartidor y área.
          const detalle = (zonasData?.pedidos || [])
            .slice()
            .sort((a, b) => a.repartidor.localeCompare(b.repartidor) || ((a.area ?? 999) - (b.area ?? 999)))
            .map(pd => ({ "Número": pd.numero, "Dirección": pd.direccion, "Barrio": pd.barrio, "Repartidor": pd.repartidor, "Área": motivoLabel(pd), "Fecha": pd.fecha || "" }));
          exportarExcel(`zonas_${zonasDesde}_${zonasHasta}.xlsx`, [
            { name: "Resumen", data: resumen },
            { name: "Detalle", data: detalle },
          ]);
        };
        return (
          <div style={s.wrap}>
            {Header()}
            <div style={{ padding: 24 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>📍 Pedidos por zona</h2>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={zonasDesde} onChange={e => setZonasDesde(e.target.value)} />
                  <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={zonasHasta} onChange={e => setZonasHasta(e.target.value)} />
                  <AtajosFecha desde={zonasDesde} hasta={zonasHasta} setDesde={setZonasDesde} setHasta={setZonasHasta} />
                  <select style={{ ...s.select, padding: "5px 8px" }} value={zonasRepartidor} onChange={e => setZonasRepartidor(e.target.value)}>
                    <option value="">Todos los repartidores</option>
                    {filasBase.map(r => <option key={r.repartidor} value={r.repartidor}>{r.repartidor}</option>)}
                  </select>
                  <select style={{ ...s.select, padding: "5px 8px" }} value={zonasArea} onChange={e => setZonasArea(e.target.value)}>
                    <option value="">Todas las áreas</option>
                    {AREAS.map(n => <option key={n} value={String(n)}>Área {n}</option>)}
                  </select>
                  {(zonasRepartidor || zonasArea) && (
                    <button style={{ ...s.btnVolver, color: "#c0392b", borderColor: "#c0392b" }} onClick={() => { setZonasRepartidor(""); setZonasArea(""); }}>✕ Limpiar</button>
                  )}
                  {filas.length > 0 && <button style={btnExportar("#F68B32")} onClick={exportarZonasExcel}>📊 Excel</button>}
                </div>
              </div>

              {/* Panel admin: costos por área editables */}
              <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "14px 16px", marginBottom: 20 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: "#333" }}>💲 Costos por área</span>
                  <button onClick={guardarCostosAreas} disabled={costosGuardando}
                    style={{ fontSize: 12, padding: "6px 14px", borderRadius: 6, border: "none", background: costosGuardando ? "#ccc" : "#27500a", color: "#fff", fontWeight: 600, cursor: costosGuardando ? "default" : "pointer" }}>
                    {costosGuardando ? "Guardando…" : "Guardar costos"}
                  </button>
                  {costosMsg && <span style={{ fontSize: 12, fontWeight: 600, color: costosMsg.startsWith("⚠️") ? "#c0392b" : "#27500a" }}>{costosMsg}</span>}
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))", gap: 10 }}>
                  {AREAS.map(n => (
                    <label key={n} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span style={{ fontSize: 11, color: "#888", fontWeight: 600 }}>Área {n}</span>
                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <span style={{ fontSize: 13, color: "#aaa" }}>$</span>
                        <input type="number" min="0" step="any" value={costosEdit[n] ?? ""}
                          onChange={e => setCostosEdit(prev => ({ ...prev, [n]: e.target.value }))}
                          style={{ width: "100%", fontSize: 13, padding: "5px 8px", borderRadius: 6, border: "1px solid #ddd" }} />
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              {!zonasLoading && !zonasError && zonasData?.geocode?.truncado && (
                <div style={{ padding: "12px 16px", background: "#fff4e5", border: "1px solid #f0c98a", color: "#8a5a00", borderRadius: 8, fontSize: 13, fontWeight: 500, marginBottom: 16 }}>
                  ⚠️ Se ubicaron las primeras {zonasData.geocode.limite} direcciones nuevas. Volvé a correr el reporte para completar el resto (las que faltan aparecen como "Sin coord" por ahora).
                </div>
              )}

              {zonasLoading ? (
                <div style={{ padding: "60px 0", textAlign: "center" }}>
                  <div style={{ fontSize: 15, fontWeight: 600, color: "#666" }}>⏳ Cargando reporte…</div>
                  <div style={{ fontSize: 12, color: "#aaa", marginTop: 8, maxWidth: 420, marginLeft: "auto", marginRight: "auto" }}>Puede tardar la primera vez si hay direcciones nuevas para ubicar en el mapa. Las siguientes veces quedan cacheadas y es instantáneo.</div>
                </div>
              ) : zonasError ? (
                <div style={{ padding: 20, background: "#fdecea", color: "#c0392b", borderRadius: 8, fontSize: 14, fontWeight: 500 }}>⚠️ {zonasError}</div>
              ) : filas.length === 0 ? (
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 40, textAlign: "center", color: "#aaa", fontSize: 13 }}>No hay pedidos entregados de delivery en ese rango.</div>
              ) : (
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, overflowX: "auto" }}>
                  <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 640 }}>
                    <thead>
                      <tr>
                        <th style={thL}>Repartidor</th>
                        {areasMostradas.map(n => <th key={n} style={th}>Área {n}<div style={{ fontSize: 10, fontWeight: 500, color: "#bbb", textTransform: "none", letterSpacing: 0 }}>{fmtCosto(n)}</div></th>)}
                        <th style={th}>Sin coord</th>
                        <th style={th}>Fuera de área</th>
                        <th style={th}>Dudosa</th>
                        <th style={th}>Total pedidos</th>
                        <th style={th}>Total costo</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filas.map(r => (
                        <tr key={r.repartidor}>
                          <td style={tdL}>{r.repartidor}</td>
                          {areasMostradas.map(n => <td key={n} style={{ ...td, color: r["area" + n] ? "#333" : "#ccc" }}>{r["area" + n]}</td>)}
                          <td style={{ ...td, color: r.sin_coordenada ? "#c0392b" : "#ccc" }}>{r.sin_coordenada}</td>
                          <td style={{ ...td, color: r.fuera_de_area ? "#8a5a00" : "#ccc" }}>{r.fuera_de_area}</td>
                          <td style={{ ...td, color: r.dudosa ? "#8e44ad" : "#ccc" }}>{r.dudosa}</td>
                          <td style={{ ...td, fontWeight: 700 }}>{r.total_pedidos}</td>
                          <td style={{ ...td, fontWeight: 700, color: "#F68B32" }}>{r.total_costo}</td>
                        </tr>
                      ))}
                      <tr>
                        <td style={{ ...tdL, borderTop: "2px solid #eee", background: "#faf7f2" }}>TOTAL</td>
                        {areasMostradas.map(n => <td key={n} style={{ ...td, borderTop: "2px solid #eee", fontWeight: 700, background: "#faf7f2" }}>{sumCol("area" + n)}</td>)}
                        <td style={{ ...td, borderTop: "2px solid #eee", fontWeight: 700, background: "#faf7f2" }}>{sumCol("sin_coordenada")}</td>
                        <td style={{ ...td, borderTop: "2px solid #eee", fontWeight: 700, background: "#faf7f2" }}>{sumCol("fuera_de_area")}</td>
                        <td style={{ ...td, borderTop: "2px solid #eee", fontWeight: 700, background: "#faf7f2" }}>{sumCol("dudosa")}</td>
                        <td style={{ ...td, borderTop: "2px solid #eee", fontWeight: 800, background: "#faf7f2" }}>{sumCol("total_pedidos")}</td>
                        <td style={{ ...td, borderTop: "2px solid #eee", fontWeight: 800, color: "#F68B32", background: "#faf7f2" }}>{sumCol("total_costo")}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              )}
              {!zonasLoading && !zonasError && filas.length > 0 && (
                <div style={{ fontSize: 11, color: "#aaa", marginTop: 10 }}>
                  Solo pedidos <b>Entregados</b> de <b>delivery</b>. "Sin coord" = no se pudo geolocalizar la dirección; "Fuera de área" = geolocalizado pero no cae en ninguna de las 10 áreas; <b style={{ color: "#8e44ad" }}>"Dudosa"</b> = geolocalizó con baja confianza (dirección imprecisa o mal escrita) — no se asigna a un área para no contaminar los costos; revisala a mano.
                </div>
              )}
            </div>
          </div>
        );
      }

      if (vista === "reporteFusionado") {
        // Reporte fusionado (solo admin): separa el rango en VENDIDO (Entregado) vs
        // POR VENDER (En camino + Listo + Por empaquetar). Excluye Anulado.
        const ESTADOS_POR_VENDER = ["Por empaquetar", "Listo", "En camino"];
        const baseRf = repPedidos.filter(p => {
          if (p.estado === "Anulado") return false;
          if (rfDesde && p.fechaDisplay && p.fechaDisplay < rfDesde) return false;
          if (rfHasta && p.fechaDisplay && p.fechaDisplay > rfHasta) return false;
          if ((rfDesde || rfHasta) && !p.fechaDisplay) return false;
          if (rfLocal && p.local !== rfLocal) return false;
          return true;
        });
        const sumRf = arr => arr.reduce((a, p) => a + p.totalNum, 0);
        const vendidos = baseRf.filter(p => p.estado === "Entregado");
        const porVender = baseRf.filter(p => ESTADOS_POR_VENDER.includes(p.estado));
        const vendidoValor = sumRf(vendidos);
        const porVenderValor = sumRf(porVender);
        const totalCount = vendidos.length + porVender.length;
        const totalValor = vendidoValor + porVenderValor;
        const desglosePV = ESTADOS_POR_VENDER.map(e => {
          const grupo = porVender.filter(p => p.estado === e);
          return { estado: e, count: grupo.length, valor: sumRf(grupo) };
        });
        const cardBox = { background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: "20px 22px" };
        return (
          <div style={s.wrap}>
            {Header()}
            <div style={{ padding: 24 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>🧾 Vendido / Por vender</h2>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={rfDesde} onChange={e => setRfDesde(e.target.value)} />
                  <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={rfHasta} onChange={e => setRfHasta(e.target.value)} />
                  <AtajosFecha desde={rfDesde} hasta={rfHasta} setDesde={setRfDesde} setHasta={setRfHasta} />
                  <select style={{ ...s.select, padding: "5px 8px" }} value={rfLocal} onChange={e => setRfLocal(e.target.value)}>
                    <option value="">Todos los locales</option>
                    <option value="A. Thomas">A. Thomas</option>
                    <option value="French">French</option>
                  </select>
                </div>
              </div>
              {repLoading ? (
                <div style={{ padding: "60px 0", textAlign: "center", color: "#888", fontSize: 14 }}>⏳ Cargando datos históricos…</div>
              ) : repError ? (
                <div style={{ padding: "20px", background: "#fdecea", color: "#c0392b", borderRadius: 8, fontSize: 14, fontWeight: 500 }}>⚠️ {repError}</div>
              ) : (<>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 16, marginBottom: 16 }}>
                  {/* VENDIDO */}
                  <div style={cardBox}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, color: "#27500a", background: "#eaf3de", padding: "3px 10px", borderRadius: 20 }}>✓ VENDIDO</span>
                      <span style={{ fontSize: 12, color: "#aaa" }}>Entregado</span>
                    </div>
                    <div style={{ fontSize: 34, fontWeight: 800, color: "#27500a", lineHeight: 1.1 }}>{fmt(vendidoValor)}</div>
                    <div style={{ fontSize: 13, color: "#888", marginTop: 4 }}>{vendidos.length} pedido{vendidos.length === 1 ? "" : "s"}</div>
                  </div>
                  {/* POR VENDER */}
                  <div style={cardBox}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.4, color: "#8a5a00", background: "#fff0db", padding: "3px 10px", borderRadius: 20 }}>⏳ POR VENDER</span>
                      <span style={{ fontSize: 12, color: "#aaa" }}>Por empaquetar · Listo · En camino</span>
                    </div>
                    <div style={{ fontSize: 34, fontWeight: 800, color: "#F68B32", lineHeight: 1.1 }}>{fmt(porVenderValor)}</div>
                    <div style={{ fontSize: 13, color: "#888", marginTop: 4, marginBottom: 12 }}>{porVender.length} pedido{porVender.length === 1 ? "" : "s"}</div>
                    <div style={{ borderTop: "1px solid #f0f0ee", paddingTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                      {desglosePV.map(d => (
                        <div key={d.estado} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, color: "#666" }}>
                          <span>{d.estado} <span style={{ color: "#bbb" }}>· {d.count}</span></span>
                          <span style={{ fontWeight: 600, color: "#555" }}>{fmt(d.valor)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
                {/* TOTAL destacado */}
                <div style={{ background: "#F68B32", border: "1px solid #F68B32", borderRadius: 10, padding: "18px 22px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 11, color: "#ffe6cf", fontWeight: 700, letterSpacing: 0.4 }}>TOTAL GENERAL</div>
                    <div style={{ fontSize: 13, color: "#ffe6cf", marginTop: 2 }}>{totalCount} pedido{totalCount === 1 ? "" : "s"} (vendido + por vender)</div>
                  </div>
                  <div style={{ fontSize: 32, fontWeight: 800, color: "#fff" }}>{fmt(totalValor)}</div>
                </div>
                {totalCount === 0 && <div style={s.empty}>No hay pedidos en ese rango.</div>}
              </>)}
            </div>
          </div>
        );
      }

      if (vista === "produccion") {
        const pedidosProduccion = pedidosProcesados.filter(p => {
          const est = pedidosLocales[p.id]?.estado || p.estado;
          if (est === "Entregado" || est === "Anulado") return false;
          if (p.fechaDisplay !== prodFecha) return false;
          if (prodLocal !== "todos" && p.local !== prodLocal) return false;
          if (prodTurno && turnoDe(p.franjaDisplay) !== prodTurno) return false;
          return true;
        });
        const productosMap = {};
        pedidosProduccion.forEach(p => {
          p.productos.split(", ").forEach(item => {
            const match = item.match(/^(.+) x(\d+)$/);
            if (!match) return;
            const raw = match[1].trim();
            if (esExcluidoProduccion(raw)) return;          // envíos, medios de pago, etc.
            const nombre = normalizarProducto(raw);          // clave canónica (unifica corto/largo)
            const cantidad = Number(match[2]);
            if (!productosMap[nombre]) productosMap[nombre] = { nombre, cantidad: 0, pedidos: [] };
            productosMap[nombre].cantidad += cantidad;
            productosMap[nombre].pedidos.push({ numero: p.numero, cliente: p.cliente, cantidad, franja: p.franjaDisplay });
          });
        });
        const listaProduccion = Object.values(productosMap).sort((a, b) => b.cantidad - a.cantidad);
        const totalUnidades = listaProduccion.reduce((a, p) => a + p.cantidad, 0);
        const localTag = prodLocal === "todos" ? "todos" : prodLocal.toLowerCase().replace(/[.\s]/g, "");
        const localLabel2 = prodLocal === "todos" ? "Ambos locales" : prodLocal;
        const exportarProduccionExcel = () => {
          // Desglose por turno (orden canónico) con columna "Turno". Refleja el filtro:
          // si prodTurno está seteado, pedidosProduccion ya trae solo ese turno.
          const datos = [];
          TURNOS_ORDEN.forEach(t => {
            const peds = pedidosProduccion.filter(p => turnoDe(p.franjaDisplay) === t);
            if (peds.length === 0) return;
            const m = {};
            peds.forEach(p => p.productos.split(", ").forEach(item => {
              const mt = item.match(/^(.+) x(\d+)$/); if (!mt) return;
              const raw = mt[1].trim();
              if (esExcluidoProduccion(raw)) return;
              const nombre = normalizarProducto(raw);
              m[nombre] = (m[nombre] || 0) + Number(mt[2]);
            }));
            Object.entries(m).sort((a, b) => b[1] - a[1])
              .forEach(([nombre, cant]) => datos.push({ "Turno": t, "Producto": nombre, "Cantidad a producir": cant }));
          });
          datos.push({ "Turno": "TOTAL", "Producto": "", "Cantidad a producir": totalUnidades });
          exportarExcel(`produccion_${prodFecha}_${localTag}.xlsx`, [{ name: "Producción", data: datos }]);
        };
        const exportarProduccionPDF = () => {
          const filas = listaProduccion.map(prod => [prod.nombre, prod.cantidad]);
          const fechaLabel = new Date(prodFecha + "T12:00:00").toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" });
          exportarPDF(`produccion_${prodFecha}_${localTag}.pdf`, "Análisis de Producción", ["Producto", "Cantidad"], filas, `Total a producir: ${totalUnidades} unidades  ·  ${pedidosProduccion.length} pedidos`, `Fecha: ${fechaLabel}  ·  Local: ${localLabel2}`);
        };
        const fechasDisponibles = [...new Set(pedidosProcesados.filter(p => { const est = pedidosLocales[p.id]?.estado || p.estado; return est !== "Entregado" && est !== "Anulado" && p.fechaDisplay && p.fechaDisplay >= HOY; }).map(p => p.fechaDisplay))].sort();
        return (
          <div style={s.wrap}>
            {Header()}
            <div style={{ padding: 24 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>🔧 Análisis de producción</h2>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "#888" }}>Fecha</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={prodFecha} onChange={e => setProdFecha(e.target.value)} />
                  {fechasDisponibles.length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {fechasDisponibles.map(f => (
                        <button key={f} onClick={() => setProdFecha(f)}
                          style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid", cursor: "pointer", borderColor: prodFecha === f ? "#F68B32" : "#ddd", background: prodFecha === f ? "#F68B32" : "#fff", color: prodFecha === f ? "#fff" : "#555" }}>
                          {new Date(f + "T12:00:00").toLocaleDateString("es-AR", { weekday: "short", day: "numeric", month: "short" })}
                        </button>
                      ))}
                    </div>
                  )}
                  {listaProduccion.length > 0 && (<><button style={btnExportar("#F68B32")} onClick={exportarProduccionExcel}>📊 Excel</button><button style={btnExportar("#c0392b")} onClick={exportarProduccionPDF}>📄 PDF</button></>)}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 20, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "#888", fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.3 }}>Sucursal:</span>
                {[{ id: "todos", label: "🏭 Ambos" }, { id: "A. Thomas", label: "📍 A. Thomas" }, { id: "French", label: "📍 French" }].map(opt => (
                  <button key={opt.id} onClick={() => setProdLocal(opt.id)}
                    style={{ fontSize: 12, padding: "6px 14px", borderRadius: 6, border: "1px solid", cursor: "pointer", borderColor: prodLocal === opt.id ? "#F68B32" : "#ddd", background: prodLocal === opt.id ? "#F68B32" : "#fff", color: prodLocal === opt.id ? "#fff" : "#555", fontWeight: prodLocal === opt.id ? 600 : 400 }}>
                    {opt.label}
                  </button>
                ))}
                <span style={{ fontSize: 12, color: "#888", fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.3, marginLeft: 8 }}>Turno:</span>
                <select style={{ ...s.select, padding: "5px 8px" }} value={prodTurno} onChange={e => setProdTurno(e.target.value)}>
                  <option value="">Todos</option>
                  {TURNOS_ORDEN.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: 10, marginBottom: 20 }}>
                <div style={{ background: "#F68B32", border: "1px solid #F68B32", borderRadius: 8, padding: "12px 14px" }}><div style={{ fontSize: 11, color: "#a8d5b5", marginBottom: 4 }}>UNIDADES A PRODUCIR</div><div style={{ fontSize: 22, fontWeight: 700, color: "#fff" }}>{totalUnidades}</div><div style={{ fontSize: 11, color: "#a8d5b5" }}>{pedidosProduccion.length} pedidos</div></div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 8, padding: "12px 14px" }}><div style={{ fontSize: 11, color: "#aaa", marginBottom: 4 }}>PRODUCTOS DISTINTOS</div><div style={{ fontSize: 22, fontWeight: 700, color: "#333" }}>{listaProduccion.length}</div></div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 8, padding: "12px 14px" }}><div style={{ fontSize: 11, color: "#aaa", marginBottom: 4 }}>FECHA</div><div style={{ fontSize: 14, fontWeight: 700, color: "#333", textTransform: "capitalize" }}>{new Date(prodFecha + "T12:00:00").toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" })}</div></div>
              </div>
              {pedidosProduccion.length === 0 ? (
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 40, textAlign: "center", color: "#aaa", fontSize: 13 }}>No hay pedidos activos para esta fecha.</div>
              ) : (
                <div style={s.lista}>
                  <div style={s.cabecera}>
                    <span style={{ ...s.col, flex: 0.5, textAlign: "center" }}>#</span><span style={{ ...s.col, flex: 3 }}>Producto</span>
                    <span style={{ ...s.col, flex: 0.8, textAlign: "center" }}>Total</span><span style={{ ...s.col, flex: 3 }}>Detalle por pedido</span>
                  </div>
                  {listaProduccion.map((prod, i) => (
                    <div key={prod.nombre} style={s.fila}>
                      <div style={{ ...s.filaTop, cursor: "default", alignItems: "flex-start", paddingTop: 10, paddingBottom: 10 }}>
                        <span style={{ ...s.cel, flex: 0.5, textAlign: "center", color: "#aaa", fontWeight: 600, paddingTop: 2 }}>{i + 1}</span>
                        <span style={{ ...s.cel, flex: 3, fontWeight: 600, paddingTop: 2 }}>{prod.nombre}</span>
                        <span style={{ ...s.cel, flex: 0.8, textAlign: "center" }}><span style={{ fontSize: 18, fontWeight: 700, color: "#F68B32" }}>{prod.cantidad}</span></span>
                        <div style={{ flex: 3, display: "flex", flexWrap: "wrap", gap: 4 }}>
                          {prod.pedidos.map((pd, j) => (
                            <span key={j} style={{ fontSize: 11, background: "#f0f0ee", color: "#555", padding: "2px 8px", borderRadius: 4, whiteSpace: "nowrap" }}>{pd.numero} · {pd.cliente} · x{pd.cantidad} · {pd.franja}</span>
                          ))}
                        </div>
                      </div>
                    </div>
                  ))}
                  <div style={{ display: "flex", justifyContent: "flex-end", padding: "12px 14px", borderTop: "2px solid #eee", fontWeight: 700, fontSize: 14, color: "#F68B32" }}>Total a producir: {totalUnidades} unidades</div>
                </div>
              )}
            </div>
          </div>
        );
      }
      if (vista === "cocina") {
        // Demanda: mismo agrupado que `produccion`, pero SOLO pedidos por producir
        // (Por empaquetar / Listo): lo ya despachado no se produce mas. Mantiene
        // el filtro por local y la fecha.
        const pedidosCocina = pedidosProcesados.filter(p => {
          const est = pedidosLocales[p.id]?.estado || p.estado;
          if (est !== "Por empaquetar" && est !== "Listo") return false;
          // Demanda sumada sobre el rango [desde, hasta] inclusive.
          if (!p.fechaDisplay || p.fechaDisplay < cocinaDesde || p.fechaDisplay > cocinaHasta) return false;
          if (cocinaLocal !== "todos" && p.local !== cocinaLocal) return false;
          if (cocinaTurno && turnoDe(p.franjaDisplay) !== cocinaTurno) return false;
          return true;
        });
        const demandaMap = {};
        pedidosCocina.forEach(p => {
          p.productos.split(", ").forEach(item => {
            const match = item.match(/^(.+) x(\d+)$/);
            if (!match) return;
            const raw = match[1].trim();
            if (esExcluidoProduccion(raw)) return;          // envíos, medios de pago, etc.
            const nombre = normalizarProducto(raw);          // clave canónica (unifica corto/largo)
            demandaMap[nombre] = (demandaMap[nombre] || 0) + Number(match[2]);
          });
        });
        // Stock indexado por clave_producto (match por NOMBRE exacto, misma clave
        // que agrupa produccion y que descuenta el backend).
        const stockMap = {};
        stockData.forEach(it => { stockMap[it.clave_producto] = it; });

        // El stock es un pool por local: su fecha de produccion es relativa a HOY,
        // no al rango de entrega de la demanda.
        const ayer = restarDias(HOY, 1);
        const etiquetaFecha = (f) => f === HOY ? "de hoy" : (f === ayer ? "de ayer" : `del ${f.slice(8, 10)}/${f.slice(5, 7)}`);
        const desglose = (stk) => (stk?.porFecha || []).map(f => `${etiquetaFecha(f.fecha_produccion)} ${f.cantidad}`).join(" · ");

        // Filas con demanda, ordenadas por "para producir" desc.
        const filas = Object.keys(demandaMap).map(clave => {
          const demanda = demandaMap[clave];
          const enStock = stockMap[clave]?.total_disponible || 0;
          return { clave, demanda, enStock, paraProducir: Math.max(0, demanda - enStock), stock: stockMap[clave] };
        }).sort((a, b) => b.paraProducir - a.paraProducir || b.demanda - a.demanda);

        // Stock sin demanda: abajo, en gris, no cuenta para producir.
        const sinDemanda = stockData
          .filter(it => !(it.clave_producto in demandaMap) && it.total_disponible > 0)
          .sort((a, b) => a.clave_producto.localeCompare(b.clave_producto));

        const totalProducir = filas.reduce((a, f) => a + f.paraProducir, 0);
        const puedeProducir = cocinaLocal !== "todos";

        // Export a Excel: EXACTAMENTE lo que se ve (respeta local/rango/turno, que ya
        // están aplicados en `filas`/`sinDemanda`). Usa los valores ya calculados, no
        // recalcula. Incluye también "en stock sin demanda" (demanda 0), como el tablero.
        const exportarCocinaExcel = () => {
          const datos = filas.map(f => ({
            "Producto": f.clave, "Demanda": f.demanda, "En stock": f.enStock, "Para producir": f.paraProducir,
          }));
          sinDemanda.forEach(it => datos.push({
            "Producto": it.clave_producto, "Demanda": 0, "En stock": it.total_disponible, "Para producir": 0,
          }));
          const rango = cocinaDesde === cocinaHasta ? cocinaDesde : `${cocinaDesde}_${cocinaHasta}`;
          const localTag = cocinaLocal === "todos" ? "todos" : cocinaLocal.toLowerCase().replace(/[.\s]/g, "");
          exportarExcel(`cocina_${rango}_${localTag}.xlsx`, [{ name: "Cocina", data: datos }]);
        };

        const fechasDisponibles = [...new Set(pedidosProcesados.filter(p => {
          const est = pedidosLocales[p.id]?.estado || p.estado;
          return (est === "Por empaquetar" || est === "Listo") && p.fechaDisplay && p.fechaDisplay >= HOY;
        }).map(p => p.fechaDisplay))].sort();

        // Control para descartar stock (merma de perecederos). Solo si hay lote y local elegido.
        const stockControl = (clave, stockItem) => {
          if (!puedeProducir || !stockItem || stockItem.total_disponible <= 0) return null;
          const abierto = descartar && descartar.clave === clave;
          if (!abierto) {
            return <button onClick={() => setDescartar({ clave, cantidad: "1", fecha: "" })}
              style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #e0b4b4", background: "#fff", color: "#c0392b", cursor: "pointer" }}>Sacar de stock</button>;
          }
          const tieneFechas = stockItem.porFecha.length > 1;
          return (
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <input type="number" min="1" autoFocus value={descartar.cantidad}
                onChange={e => setDescartar(d => ({ ...d, cantidad: e.target.value }))}
                style={{ width: 52, fontSize: 12, padding: "3px 6px", borderRadius: 6, border: "1px solid #ddd" }} />
              {tieneFechas && (
                <select value={descartar.fecha} onChange={e => setDescartar(d => ({ ...d, fecha: e.target.value }))}
                  style={{ fontSize: 11, padding: "3px 6px", borderRadius: 6, border: "1px solid #ddd" }}>
                  <option value="">Más viejo (FIFO)</option>
                  {stockItem.porFecha.map(f => <option key={f.fecha_produccion} value={f.fecha_produccion}>{etiquetaFecha(f.fecha_produccion)} ({f.cantidad})</option>)}
                </select>
              )}
              <button onClick={() => descartarStock(clave, descartar.cantidad, descartar.fecha)}
                style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "none", background: "#c0392b", color: "#fff", fontWeight: 600, cursor: "pointer" }}>Descartar</button>
              <button onClick={() => setDescartar(null)}
                style={{ fontSize: 11, padding: "4px 8px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#888", cursor: "pointer" }}>Cancelar</button>
            </div>
          );
        };

        return (
          <div style={s.wrap}>
            {Header()}
            <div style={{ padding: 24 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>🍳 Tablero de cocina</h2>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={cocinaDesde} onChange={e => setCocinaDesde(e.target.value)} />
                  <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={cocinaHasta} onChange={e => setCocinaHasta(e.target.value)} />
                  <select style={{ ...s.select, padding: "5px 8px" }} value={cocinaTurno} onChange={e => setCocinaTurno(e.target.value)}>
                    <option value="">Turno: todos</option>
                    {TURNOS_ORDEN.map(t => <option key={t} value={t}>{t}</option>)}
                  </select>
                  {fechasDisponibles.length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {fechasDisponibles.map(f => {
                        const activo = cocinaDesde === f && cocinaHasta === f;
                        return (
                          <button key={f} title="Fijar el rango a este día" onClick={() => { setCocinaDesde(f); setCocinaHasta(f); }}
                            style={{ fontSize: 11, padding: "4px 10px", borderRadius: 6, border: "1px solid", cursor: "pointer", borderColor: activo ? "#F68B32" : "#ddd", background: activo ? "#F68B32" : "#fff", color: activo ? "#fff" : "#555" }}>
                            {new Date(f + "T12:00:00").toLocaleDateString("es-AR", { weekday: "short", day: "numeric", month: "short" })}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {(filas.length > 0 || sinDemanda.length > 0) && <button style={btnExportar("#F68B32")} onClick={exportarCocinaExcel}>📊 Excel</button>}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 20, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "#888", fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.3 }}>Sucursal:</span>
                {[{ id: "todos", label: "🏭 Ambos" }, { id: "A. Thomas", label: "📍 A. Thomas" }, { id: "French", label: "📍 French" }].map(opt => (
                  <button key={opt.id} onClick={() => setCocinaLocal(opt.id)}
                    style={{ fontSize: 12, padding: "6px 14px", borderRadius: 6, border: "1px solid", cursor: "pointer", borderColor: cocinaLocal === opt.id ? "#F68B32" : "#ddd", background: cocinaLocal === opt.id ? "#F68B32" : "#fff", color: cocinaLocal === opt.id ? "#fff" : "#555", fontWeight: cocinaLocal === opt.id ? 600 : 400 }}>
                    {opt.label}
                  </button>
                ))}
              </div>

              {!puedeProducir && (
                <div style={{ background: "#fff8ec", border: "1px solid #f3d9a8", color: "#8a5a00", borderRadius: 8, padding: "10px 14px", fontSize: 13, marginBottom: 16 }}>
                  Elegí una sucursal (A. Thomas o French) para poder marcar producción. En “Ambos” el tablero es de solo lectura, porque el stock es por local.
                </div>
              )}

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: 10, marginBottom: 20 }}>
                <div style={{ background: "#F68B32", border: "1px solid #F68B32", borderRadius: 8, padding: "12px 14px" }}><div style={{ fontSize: 11, color: "#ffe6cf", marginBottom: 4 }}>FALTA PRODUCIR (NETO)</div><div style={{ fontSize: 22, fontWeight: 700, color: "#fff" }}>{totalProducir}</div><div style={{ fontSize: 11, color: "#ffe6cf" }}>{pedidosCocina.length} pedidos por producir</div></div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 8, padding: "12px 14px" }}><div style={{ fontSize: 11, color: "#aaa", marginBottom: 4 }}>PRODUCTOS CON DEMANDA</div><div style={{ fontSize: 22, fontWeight: 700, color: "#333" }}>{filas.length}</div></div>
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 8, padding: "12px 14px" }}><div style={{ fontSize: 11, color: "#aaa", marginBottom: 4 }}>{cocinaDesde === cocinaHasta ? "FECHA" : "RANGO"}</div><div style={{ fontSize: 14, fontWeight: 700, color: "#333", textTransform: "capitalize" }}>{cocinaDesde === cocinaHasta ? new Date(cocinaDesde + "T12:00:00").toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" }) : `${new Date(cocinaDesde + "T12:00:00").toLocaleDateString("es-AR", { day: "numeric", month: "short" })} – ${new Date(cocinaHasta + "T12:00:00").toLocaleDateString("es-AR", { day: "numeric", month: "short" })}`}</div></div>
              </div>

              {stockError && <div style={{ padding: "12px 14px", background: "#fdecea", color: "#c0392b", borderRadius: 8, fontSize: 13, fontWeight: 500, marginBottom: 16 }}>⚠️ {stockError}</div>}
              {stockLoading && <div style={{ padding: 20, textAlign: "center", color: "#aaa", fontSize: 13 }}>Cargando stock…</div>}

              {!stockLoading && filas.length === 0 && sinDemanda.length === 0 ? (
                <div style={{ background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 40, textAlign: "center", color: "#aaa", fontSize: 13 }}>No hay demanda ni stock para este rango/sucursal.</div>
              ) : (
                <div style={s.lista}>
                  <div style={s.cabecera}>
                    <span style={{ ...s.col, flex: 3 }}>Producto</span>
                    <span style={{ ...s.col, flex: 1, textAlign: "center" }}>Demanda</span>
                    <span style={{ ...s.col, flex: 3 }}>En stock</span>
                    <span style={{ ...s.col, flex: 2.5, textAlign: "center" }}>Para producir</span>
                  </div>
                  {filas.map(f => (
                    <div key={f.clave} style={s.fila}>
                      <div style={{ ...s.filaTop, cursor: "default", alignItems: "center" }}>
                        <span style={{ ...s.cel, flex: 3, fontWeight: 600 }}>{f.clave}</span>
                        <span style={{ ...s.cel, flex: 1, textAlign: "center", fontWeight: 600 }}>{f.demanda}</span>
                        <div style={{ ...s.cel, flex: 3, display: "flex", flexDirection: "column", gap: 4 }}>
                          <div>
                            <span style={{ fontWeight: 700, color: f.enStock >= f.demanda ? "#27500a" : "#333" }}>{f.enStock}</span>
                            {f.stock && f.stock.porFecha.length > 0 && <span style={{ fontSize: 11, color: "#999", marginLeft: 8 }}>({desglose(f.stock)})</span>}
                          </div>
                          {stockControl(f.clave, f.stock)}
                        </div>
                        <div style={{ flex: 2.5, display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
                          <span style={{ fontSize: 18, fontWeight: 700, color: f.paraProducir > 0 ? "#F68B32" : "#27500a" }}>{f.paraProducir}</span>
                          {puedeProducir && (
                            <>
                              <input type="number" min="1" value={cocinaCant[f.clave] !== undefined ? cocinaCant[f.clave] : String(f.paraProducir || "")}
                                onChange={e => setCocinaCant(prev => ({ ...prev, [f.clave]: e.target.value }))}
                                style={{ width: 56, fontSize: 13, padding: "4px 6px", borderRadius: 6, border: "1px solid #ddd" }} />
                              <button onClick={() => producirCocina(f.clave, cocinaCant[f.clave] !== undefined ? cocinaCant[f.clave] : f.paraProducir)}
                                style={{ fontSize: 12, padding: "5px 10px", borderRadius: 6, border: "none", background: "#27500a", color: "#fff", fontWeight: 600, cursor: "pointer" }}>
                                Marcar realizadas
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}

                  {sinDemanda.length > 0 && (
                    <>
                      <div style={{ fontSize: 11, fontWeight: 600, color: "#aaa", textTransform: "uppercase", letterSpacing: 0.3, margin: "18px 0 8px 4px" }}>En stock sin demanda</div>
                      {sinDemanda.map(it => (
                        <div key={it.clave_producto} style={{ ...s.fila, background: "#fafafa" }}>
                          <div style={{ ...s.filaTop, cursor: "default", alignItems: "center" }}>
                            <span style={{ ...s.cel, flex: 3, fontWeight: 600, color: "#999" }}>{it.clave_producto}</span>
                            <span style={{ ...s.cel, flex: 1, textAlign: "center", color: "#bbb" }}>—</span>
                            <div style={{ ...s.cel, flex: 3, color: "#999", display: "flex", flexDirection: "column", gap: 4 }}>
                              <div>
                                <span style={{ fontWeight: 700 }}>{it.total_disponible}</span>
                                {it.porFecha.length > 0 && <span style={{ fontSize: 11, color: "#bbb", marginLeft: 8 }}>({desglose(it)})</span>}
                              </div>
                              {stockControl(it.clave_producto, it)}
                            </div>
                            <span style={{ ...s.cel, flex: 2.5, textAlign: "center", color: "#bbb" }}>—</span>
                          </div>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      }
     if (vista === "importar") {
      return <div style={s.wrap}>{Header()}<VistaImportar usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "libroVentas") {
      return <div style={s.wrap}>{Header()}<VistaLibroVentas onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "libroCompras") {
      return <div style={s.wrap}>{Header()}<VistaLibroCompras onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "clientes") {
      return <div style={s.wrap}>{Header()}<VistaClientes usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "ordenesCompra") {
      return <div style={s.wrap}>{Header()}<VistaOrdenesCompra usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "facturasCompra") {
      return <div style={s.wrap}>{Header()}<VistaFacturasCompra usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "cuentasPorPagar") {
      return <div style={s.wrap}>{Header()}<VistaCuentasPorPagar usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "pagosCompra") {
      return <div style={s.wrap}>{Header()}<VistaPagosCompra usuario={usuario} onVolver={() => setVista("panel")} onIrGastosComunes={() => setVista("gastosComunes")} /></div>;
    }
    if (vista === "proveedores") {
      return <div style={s.wrap}>{Header()}<VistaProveedores onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "categoriasGasto") {
      return <div style={s.wrap}>{Header()}<VistaCategoriasGasto onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "tesoreria") {
      return <div style={s.wrap}>{Header()}<VistaTesoreria onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "gastosComunes") {
      return <div style={s.wrap}>{Header()}<VistaGastosComunes usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "categoriasGastoComun") {
      return <div style={s.wrap}>{Header()}<VistaCategoriasGastoComun onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "empleados") {
      return <div style={s.wrap}>{Header()}<VistaEmpleados usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "liquidaciones") {
      return <div style={s.wrap}>{Header()}<VistaLiquidaciones usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "novedadesRRHH") {
      return <div style={s.wrap}>{Header()}<VistaNovedadesRRHH usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "reporteRRHH") {
      return <div style={s.wrap}>{Header()}<VistaReporteRRHH onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "stockActual") {
      return <div style={s.wrap}>{Header()}<VistaStockActual usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "stockIngreso") {
      return <div style={s.wrap}>{Header()}<VistaStockIngreso usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "stockRecuento") {
      return <div style={s.wrap}>{Header()}<VistaStockRecuento usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "insumos") {
      return <div style={s.wrap}>{Header()}<VistaInsumos usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "recetas") {
      return <div style={s.wrap}>{Header()}<VistaRecetas usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "whatsapp") {
      // Alto fijo de la ventana: el Header arriba y la bandeja ocupa el resto, con scroll propio en lista y chat.
      return <div style={{ ...s.wrap, height: "100dvh", minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>{Header()}<VistaWhatsApp usuario={usuario} onVolver={() => setVista("panel")} onCargarPedido={(d) => waEmitir("wa:cargar-pedido", d)} /></div>;
    }
    if (vista === "waConfig") {
      if (!esAdmin) return sinAccesoStock("La configuración de WhatsApp es solo para admin y superadmin.");
      return <div style={s.wrap}>{Header()}<VistaConfigWA onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "waPlantillas") {
      return <div style={s.wrap}>{Header()}<VistaPlantillasWA onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "necesidades") {
      return <div style={s.wrap}>{Header()}<VistaNecesidades usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "utilizados") {
      return <div style={s.wrap}>{Header()}<VistaUtilizados usuario={usuario} onVolver={() => setVista("panel")} /></div>;
    }
    if (vista === "mapa") {
        return <div style={s.wrap}>{Header()}<VistaMapa onVolver={() => setVista("panel")} repartidores={repartidoresLista} onCrearTanda={crearTanda} /></div>;
      }
      if (vista === "finalizados") {
        // Fuente: /api/reportes/pedidos por rango (repPedidos) — trae TODO lo finalizado
        // de la fecha sin importar cuándo se cargó (a diferencia de la ventana de 7 días).
        const finalizadosOrdenados = [...repPedidos]
          .filter(p => {
            if (filtroRepartidor && repartidorReporte(p) !== filtroRepartidor) return false;
            if (filtroFinLocal && p.local !== filtroFinLocal) return false;
            return true;
          })
          .sort((a, b) => { if (!a.fechaDisplay) return 1; if (!b.fechaDisplay) return -1; return b.fechaDisplay.localeCompare(a.fechaDisplay); });
        const entregados = finalizadosOrdenados.filter(p => (pedidosLocales[p.id]?.estado || p.estado) === "Entregado");
        const anulados = finalizadosOrdenados.filter(p => (pedidosLocales[p.id]?.estado || p.estado) === "Anulado");
        const listaMostrada = tabFin === "entregados" ? entregados : anulados;
        const tagFin = fechaTagArchivo(filtroFinDesde, filtroFinHasta);
        const exportarFinalizadosExcel = () => {
                 const datos = listaMostrada.map(p => ({ "Nº": p.numero, "Cliente": p.cliente, "Email": p.email || "", "Teléfono": p.telefono, "Dirección": p.direccion + (p.barrio ? `, ${p.barrio}` : ""), "Productos": p.productos, "Medio de pago": p.medioPago, "Código MKP": p.codigoPago || "", "Total": p.totalNum, "Fecha": p.fechaDisplay || "", "Local": p.local, "Factura": facturasMap[String(p.id)] || "", "Estado": pedidosLocales[p.id]?.estado || p.estado, "Repartidor": repartidorReporte(p) }));
          exportarExcel(`pedidos_${tabFin}_${tagFin}.xlsx`, [{ name: tabFin === "entregados" ? "Entregados" : "Anulados", data: datos }]);
        };
        const exportarFinalizadosPDF = () => {
const filas = listaMostrada.map(p => [p.numero, p.cliente, p.telefono, (p.productos.length > 40 ? p.productos.substring(0, 40) + "..." : p.productos), p.medioPago, p.codigoPago || "—", fmt(p.totalNum), p.fechaDisplay || "—", p.local, facturasMap[String(p.id)] || "—"]);          const totalSum = listaMostrada.reduce((a, p) => a + p.totalNum, 0);
          const subt = (filtroFinDesde || filtroFinHasta) ? `Desde ${filtroFinDesde || "inicio"} hasta ${filtroFinHasta || "hoy"}` : "Todas las fechas";
exportarPDF(`pedidos_${tabFin}_${tagFin}.pdf`, tabFin === "entregados" ? "Pedidos Entregados" : "Pedidos Anulados", ["Nº", "Cliente", "Teléfono", "Productos", "Pago", "Cód. MKP", "Total", "Fecha", "Local", "Factura"], filas, `Total: ${fmt(listaMostrada.reduce((a, p) => a + p.totalNum, 0))}  ·  ${listaMostrada.length} pedidos`, subt);        };
        return (
          <div style={s.wrap}>
            {Header()}
            {facturando && <ModalFacturacion p={facturando} onCerrar={cerrarModal} />}
            {modalEmailMPNode}
            <div style={{ padding: "24px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>📋 Pedidos finalizados</h2>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "#888" }}>Desde</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={filtroFinDesde} onChange={e => setFiltroFinDesde(e.target.value)} />
                  <span style={{ fontSize: 12, color: "#888" }}>Hasta</span>
                  <input type="date" style={{ ...s.select, padding: "5px 8px" }} value={filtroFinHasta} onChange={e => setFiltroFinHasta(e.target.value)} />
                  <AtajosFecha desde={filtroFinDesde} hasta={filtroFinHasta} setDesde={setFiltroFinDesde} setHasta={setFiltroFinHasta} />
                  <select style={{ ...s.select, padding: "5px 8px" }} value={filtroRepartidor} onChange={e => setFiltroRepartidor(e.target.value)}>
                    <option value="">Todos los repartidores</option>
                    {repartidoresLista.map(r => <option key={r} value={r}>{r}</option>)} 
                  </select>
                  <select style={{ ...s.select, padding: "5px 8px" }} value={filtroFinLocal} onChange={e => setFiltroFinLocal(e.target.value)}>
                    <option value="">Todos los locales</option>
                    <option value="A. Thomas">A. Thomas</option>
                    <option value="French">French</option>
                  </select>
                  {(filtroFinDesde || filtroFinHasta || filtroRepartidor || filtroFinLocal) && <button style={{ ...s.btnVolver, color: "#c0392b", borderColor: "#c0392b" }} onClick={() => { setFiltroFinDesde(""); setFiltroFinHasta(""); setFiltroRepartidor(""); setFiltroFinLocal(""); }}>✕ Limpiar</button>}
                  {listaMostrada.length > 0 && (<><button style={btnExportar("#F68B32")} onClick={exportarFinalizadosExcel}>📊 Excel</button><button style={btnExportar("#c0392b")} onClick={exportarFinalizadosPDF}>📄 PDF</button></>)}
                </div>
              </div>
              <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
                <button onClick={() => setTabFin("entregados")} style={{ fontSize: 12, padding: "6px 14px", borderRadius: 6, border: "1px solid", cursor: "pointer", borderColor: tabFin === "entregados" ? "#F68B32" : "#ddd", background: tabFin === "entregados" ? "#F68B32" : "#fff", color: tabFin === "entregados" ? "#fff" : "#555", fontWeight: tabFin === "entregados" ? 600 : 400 }}>✅ Entregados ({entregados.length})</button>
                <button onClick={() => setTabFin("anulados")} style={{ fontSize: 12, padding: "6px 14px", borderRadius: 6, border: "1px solid", cursor: "pointer", borderColor: tabFin === "anulados" ? "#c0392b" : "#ddd", background: tabFin === "anulados" ? "#c0392b" : "#fff", color: tabFin === "anulados" ? "#fff" : "#555", fontWeight: tabFin === "anulados" ? 600 : 400 }}>🚫 Anulados ({anulados.length})</button>
              </div>
              {repLoading ? (
                <div style={{ padding: "60px 0", textAlign: "center", color: "#888", fontSize: 14 }}>⏳ Cargando finalizados…</div>
              ) : repError ? (
                <div style={{ padding: "20px", background: "#fdecea", color: "#c0392b", borderRadius: 8, fontSize: 14, fontWeight: 500 }}>⚠️ {repError}</div>
              ) : (
              <div style={s.lista}>
                <div style={s.cabecera}>
                  <span style={{ ...s.col, flex: 0.6 }}>Nº</span><span style={{ ...s.col, flex: 1.2 }}>Cliente</span>
                  <span style={{ ...s.col, flex: 1 }}>Teléfono</span><span style={{ ...s.col, flex: 1.5 }}>Dirección</span>
                  <span style={{ ...s.col, flex: 1 }}>Productos</span><span style={{ ...s.col, flex: 0.8 }}>Medio pago</span>
                  <span style={{ ...s.col, flex: 0.7, textAlign: "right" }}>Total</span><span style={{ ...s.col, flex: 0.8, textAlign: "center" }}>Fecha</span>
                  <span style={{ ...s.col, flex: 0.7, textAlign: "center" }}>Local</span>
                  <span style={{ ...s.col, flex: 1.3 }}>Factura</span>
                </div>
                {listaMostrada.length === 0 && <div style={s.empty}>No hay pedidos en esta sección.</div>}
                {listaMostrada.map(p => {
                  const esCorp = p.esManual && p.esCorporativo; // violeta clarito (solo manuales corporativos)
                  return (
                  <div key={p.id} style={{ ...s.fila, ...(expandido === p.id ? s.filaAbierta : {}), ...(expandido !== p.id && esCorp ? { background: "#ede9fe" } : {}) }}>
                    <div style={{ ...s.filaTop, ...(expandido === p.id && esCorp ? { background: "#ede9fe" } : {}) }} onClick={() => toggleExpandido(p.id)}>
                      <span style={{ ...s.cel, flex: 0.6 }}><span style={s.numero}>{p.numero}</span></span>
                      <span style={{ ...s.cel, flex: 1.2 }}>{p.cliente}{p.esManual && <span style={{ ...s.cobrarBadge, background: "#7c3aed", marginLeft: 6 }}>MANUAL</span>}{!p.fechaDisplay && <span style={{ ...s.cobrarBadge, background: "#c0392b" }}>📅 SIN FECHA</span>}</span>
                      <span style={{ ...s.cel, flex: 1, color: "#555" }}>{p.telefono}</span>
                      <span style={{ ...s.cel, flex: 1.5 }}>{p.direccion}</span>
                      <span style={{ ...s.cel, flex: 1 }}><ProductosChips productos={p.productos} /></span>
                      <span style={{ ...s.cel, flex: 0.8 }}>{p.medioPago}</span>
                      <span style={{ ...s.cel, flex: 0.7, textAlign: "right", fontWeight: 600 }}>{p.total}</span>
                      <span style={{ ...s.cel, flex: 0.8, textAlign: "center", color: "#555" }}>{p.fechaDisplay ? new Date(p.fechaDisplay+"T12:00:00").toLocaleDateString("es-AR",{day:"numeric",month:"short"}) : "—"}</span>
                      <span style={{ ...s.cel, flex: 0.7, textAlign: "center" }}><span style={{ fontSize: 11, background: "#eaf3de", color: "#27500a", padding: "2px 7px", borderRadius: 4 }}>{p.local}</span></span>
                      <span style={{ ...s.cel, flex: 1.3, fontSize: 11, color: "#F68B32", fontWeight: 600 }}>{facturasMap[String(p.id)] || "—"}</span>
                      <span style={s.chevron}>{expandido === p.id ? "▲" : "▼"}</span>
                    </div>
                    {expandido === p.id && (
                      <div style={s.detalle}>
                        <div style={s.detalleGrid}>
                          <div style={s.detalleBloque}><div style={s.detalleLabel}>Productos</div><div style={s.detalleVal}><ProductosChips productos={p.productos} /></div></div>
                          {(pedidosLocales[p.id]?.estado || p.estado) === "Anulado" && (
                            <div style={s.detalleBloque}><div style={s.detalleLabel}>Motivo de anulación</div><div style={{ ...s.detalleVal, color: p.motivoAnulacion ? "#c0392b" : "#aaa", fontStyle: p.motivoAnulacion ? "normal" : "italic" }}>{p.motivoAnulacion || "Sin motivo registrado"}</div></div>
                          )}
                          {p.nota && <div style={s.detalleBloque}><div style={s.detalleLabel}>Nota</div><div style={{ ...s.detalleVal, color: "#666", fontStyle: "italic" }}>{p.nota}</div></div>}
                          <div style={s.detalleBloque}><div style={s.detalleLabel}>Dirección completa</div><div style={s.detalleVal}>{p.direccion}{p.barrio ? `, ${p.barrio}` : ""}{p.entreCalles ? ` (${p.entreCalles})` : ""}</div></div>
                          <div style={s.detalleBloque}><div style={s.detalleLabel}>Zona</div><div style={s.detalleVal}>{p.zona}</div></div>
                          <div style={s.detalleBloque}><div style={s.detalleLabel}>Horario</div><div style={s.detalleVal}>{p.franjaDisplay}</div></div>
                          <div style={s.detalleBloque}><div style={s.detalleLabel}>Repartidor</div><div style={s.detalleVal}>{pedidosLocales[p.id]?.repartidor || "Sin asignar"}</div></div>
                         <div style={s.detalleBloque}><div style={s.detalleLabel}>Email</div><div style={s.detalleVal}>{p.email || "—"}</div></div>
                          <div style={s.detalleBloque}>
                            <div style={s.detalleLabel}>Medio de pago</div>
                            <select style={s.inputField} value={p.medioPago}
                              onChange={e => { e.stopPropagation(); corregirMedioFinalizado(p, e.target.value); }}
                              onClick={e => e.stopPropagation()}>
                              {MEDIOS_PAGO.map(m => <option key={m}>{m}</option>)}
                            </select>
                            {p.medioPago === "Otro" && (
                              <InputBlur style={{ ...s.inputField, marginTop: 4 }} initialValue={p.medioPagoOtro || ""} placeholder="¿Cuál? (ej: Cheque, Canje)"
                                onCommit={v => actualizarDato(p, "medioPagoOtro", v)} onClick={e => e.stopPropagation()} />
                            )}
                          </div>
                          <div style={s.detalleBloque}>
                            <div style={s.detalleLabel}>Cobrar en entrega</div>
                            <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                              <input type="checkbox" checked={!!pedidosLocales[p.id]?.cobrar} onChange={e => { e.stopPropagation(); cambiarCobrar(p.id, e.target.checked); }} onClick={e => e.stopPropagation()} />
                              <span style={{ fontSize: 12, color: pedidosLocales[p.id]?.cobrar ? "#c0392b" : "#888", fontWeight: pedidosLocales[p.id]?.cobrar ? 600 : 400 }}>{pedidosLocales[p.id]?.cobrar ? "⚠️ COBRAR" : "Cobrar"}</span>
                            </label>
                          </div>
                          {p.cuponCodigo && (
                            <div style={s.detalleBloque}>
                              <div style={s.detalleLabel}>🎟️ Cupón</div>
                              <div style={{ ...s.detalleVal, color: "#6d28d9", fontWeight: 600 }}>{p.cuponCodigo}{p.descuentoMonto ? ` · −${fmt(p.descuentoMonto)}` : ""}</div>
                            </div>
                          )}
                        {p.transaccionMP && <div style={s.detalleBloque}><div style={s.detalleLabel}>ID Transacción MP</div><div style={{ ...s.detalleVal, fontFamily: "monospace", fontSize: 12 }}>{p.transaccionMP}</div></div>}
                       <div style={s.detalleBloque}>
                                <div style={s.detalleLabel}>Código MKP</div>
                                <InputBlur style={s.inputField} initialValue={p.codigoPago || ""} placeholder="MP, Rappi, PedidosYa..."
                                  onCommit={v => actualizarDato(p, "codigoPago", v)} onClick={e => e.stopPropagation()} />
                              </div>
                        </div>
                        <AuditoriaInline pedidoId={String(p.id)} />
                        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                          <button style={s.btnImprimir} onClick={e => { e.stopPropagation(); imprimirComanda(p); }}>
                            🖨️ Imprimir comanda {comandasImpresas[p.id] ? <span style={{ marginLeft: 4, background: "#f39c12", color: "#fff", borderRadius: 99, fontSize: 10, padding: "1px 6px", fontWeight: 700 }}>{comandasImpresas[p.id]}</span> : null}
                          </button>
                          <button style={{ ...s.btnImprimir, borderColor: "#0c447c", color: "#0c447c", background: "#e6f1fb" }}
                            onClick={e => reabrirPedido(p, e)}>
                            🔄 Reabrir pedido
                          </button>
                          <BtnFacturar p={p} version={facturaVersion} onAbrir={setFacturando} />
                        </div>
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>
              )}
            </div>
          </div>
        );
      }

      if (vista === "tandas") {
        const tandasActivas = tandas.filter(t => (t.estado === "armada" || t.estado === "en_reparto") && t.local === tandaVistaLocal);
        const etiquetaEstadoTanda = (e) => e === "en_reparto" ? "En reparto" : e === "armada" ? "Armada" : e;
        return (
          <div style={s.wrap}>
            {Header()}
            <div style={{ padding: 24 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
                <button style={s.btnVolver} onClick={() => setVista("panel")}>← Volver</button>
                <h2 style={{ fontSize: 16, fontWeight: 600, color: "#333", margin: 0 }}>🚚 Tandas activas</h2>
                <div style={{ display: "flex", gap: 6, marginLeft: "auto" }}>
                  {["A. Thomas", "French"].map(loc => (
                    <button key={loc} onClick={() => setTandaVistaLocal(loc)}
                      style={{ fontSize: 12, fontWeight: 600, padding: "6px 14px", borderRadius: 6, border: "1px solid", cursor: "pointer", borderColor: tandaVistaLocal === loc ? "#7c3aed" : "#ddd", background: tandaVistaLocal === loc ? "#7c3aed" : "#fff", color: tandaVistaLocal === loc ? "#fff" : "#555" }}>
                      {loc}
                    </button>
                  ))}
                </div>
              </div>
              {tandasActivas.length === 0 && <div style={s.empty}>No hay tandas activas en {tandaVistaLocal}.</div>}
              {tandasActivas.map(t => {
                const pedidosDeTanda = pedidosProcesados.filter(p => p.tandaId === t.id);
                return (
                  <div key={t.id} style={{ marginBottom: 20, border: "1px solid #e0d4f7", borderRadius: 10, overflow: "hidden" }}>
                    <div style={{ background: "#7c3aed", color: "#fff", padding: "10px 16px", display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                      <span style={{ fontWeight: 700, fontSize: 15 }}>Tanda #{t.id}</span>
                      {t.nombre && <span style={{ fontSize: 13, opacity: 0.9 }}>· {t.nombre}</span>}
                      <span style={{ fontSize: 12, background: "rgba(255,255,255,0.2)", padding: "2px 8px", borderRadius: 99 }}>🛵 {t.repartidor || "Sin asignar"}</span>
                      <span style={{ fontSize: 12, background: t.estado === "en_reparto" ? "#1e7e34" : "rgba(255,255,255,0.2)", padding: "2px 8px", borderRadius: 99 }}>{etiquetaEstadoTanda(t.estado)}</span>
                      <span style={{ fontSize: 12, opacity: 0.85 }}>{pedidosDeTanda.length} pedido{pedidosDeTanda.length !== 1 ? "s" : ""}</span>
                      <div style={{ marginLeft: "auto", display: "flex", gap: 8, flexWrap: "wrap" }}>
                        {t.estado === "armada" && <button onClick={() => despacharTanda(t)} style={{ fontSize: 12, fontWeight: 700, padding: "6px 14px", borderRadius: 6, border: "none", cursor: "pointer", background: "#fff", color: "#7c3aed" }}>🛵 Despachar</button>}
                        {t.estado === "en_reparto" && <button onClick={() => entregarTanda(t)} style={{ fontSize: 12, fontWeight: 700, padding: "6px 14px", borderRadius: 6, border: "none", cursor: "pointer", background: "#fff", color: "#1e7e34" }}>✅ Marcar entregada</button>}
                        <button onClick={() => deshacerTanda(t)} style={{ fontSize: 12, fontWeight: 600, padding: "6px 14px", borderRadius: 6, border: "1px solid rgba(255,255,255,0.6)", cursor: "pointer", background: "transparent", color: "#fff" }}>↩️ Deshacer</button>
                      </div>
                    </div>
                    <div style={{ padding: 8 }}>
                      {pedidosDeTanda.length === 0 ? <div style={s.empty}>Sin pedidos (refrescá si los acabás de mover).</div> : pedidosDeTanda.map(p => (
                        <div key={p.id}>
                          <div style={{ display: "flex", justifyContent: "flex-end", padding: "2px 8px" }}>
                            <button onClick={() => quitarDeTanda(p.id)} style={{ fontSize: 11, color: "#c0392b", background: "none", border: "none", cursor: "pointer" }}>✕ Quitar de la tanda</button>
                          </div>
                          {renderCardPedidoActivo(p, false)}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
            {tandaError && (
              <div style={{ position: "fixed", bottom: 20, left: "50%", transform: "translateX(-50%)", background: "#fdecea", color: "#c0392b", border: "1px solid #f5b7b1", borderRadius: 8, padding: "8px 16px", fontSize: 13, fontWeight: 500, boxShadow: "0 4px 16px rgba(0,0,0,0.12)", zIndex: 300 }}>
                {tandaError}
              </div>
            )}
          </div>
        );
      }

      if (tab === "nuevo") {
        return (
          <div style={s.wrap}>
            {Header()}
            <TabBar />
            <div style={{ padding: 24, display: "grid", gridTemplateColumns: "1fr 380px", gap: 20, alignItems: "start" }}>
              <div>
                {pedidoCreado && (
                  <div style={{ background: "#eaf3de", border: "1px solid #F68B32", borderRadius: 8, padding: "12px 16px", marginBottom: 16, color: "#27500a", fontWeight: 600, fontSize: 13 }}>
                    ✅ Pedido {pedidoCreado} creado correctamente
                  </div>
                )}
                {errorAlta && (
                  <div role="alert" style={{ background: "#fdecea", border: "1px solid #f5c6cb", borderRadius: 8, padding: "12px 16px", marginBottom: 16, color: "#c0392b", fontWeight: 600, fontSize: 13, display: "flex", justifyContent: "space-between", gap: 12, alignItems: "flex-start" }}>
                    <span>⚠️ El pedido NO se creó: {errorAlta} Lo que cargaste sigue en el formulario: revisalo y tocá "✅ Crear pedido" de nuevo.</span>
                    <button onClick={() => setErrorAlta("")} aria-label="Cerrar aviso" style={{ background: "none", border: "none", color: "#c0392b", cursor: "pointer", fontSize: 14 }}>✕</button>
                  </div>
                )}
                <div style={{ ...s.formCard, marginBottom: 16 }}>
                  <div style={s.formCardTitle}>📋 Cargar pedido desde texto</div>
                  <div style={{ fontSize: 12, color: "#888", marginBottom: 8 }}>Pegá el mensaje del cliente (WhatsApp, mail…) y tocá "Leer texto": se completa el formulario con lo que dice. No crea el pedido: revisá todo y tocá "✅ Crear pedido".</div>
                  <textarea style={{ ...s.formInput, width: "100%", boxSizing: "border-box", height: 90, resize: "vertical" }} maxLength={MAX_TEXTO_PEDIDO}
                    value={textoPedido} onChange={e => setTextoPedido(e.target.value)} placeholder="Pegá acá el mensaje del cliente" />
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 6, gap: 8 }}>
                    <span style={{ fontSize: 11, color: "#aaa" }}>{textoPedido.length}/{MAX_TEXTO_PEDIDO}</span>
                    <button type="button" onClick={leerTextoPedido} disabled={!textoPedido.trim() || leyendoTexto}
                      style={{ ...s.btnAgregar, padding: "7px 14px", fontSize: 12, opacity: (!textoPedido.trim() || leyendoTexto) ? 0.5 : 1 }}>
                      {leyendoTexto ? "Leyendo…" : "Leer texto"}
                    </button>
                  </div>
                  {errorTexto && <div role="alert" style={{ marginTop: 8, fontSize: 12, fontWeight: 600, color: "#c0392b" }}>⚠️ {errorTexto}</div>}
                  {lecturaTexto && (
                    <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                      {lecturaTexto.avisos.map((a, i) => (
                        <div key={i} style={{ fontSize: 12, color: "#8a4b00", background: "#fff8d6", border: "1px solid #e6b800", borderRadius: 6, padding: "6px 10px" }}>⚠️ {a}</div>
                      ))}
                      {lecturaTexto.pendientes.map((p, i) => (
                        <div key={i} style={{ fontSize: 12, background: "#fff8d6", border: "1px solid #e6b800", borderRadius: 6, padding: "6px 10px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                            <span style={{ fontWeight: 600, color: "#8a4b00" }}>
                              {p.estado === "elegir" ? `«${p.frase}» x${p.cantidad}: elegí cuál` : `No encontré «${p.frase}» en el catálogo: buscalo abajo o cargalo como producto variable.`}
                            </span>
                            <button type="button" onClick={() => descartarPendienteTexto(i)} aria-label="Descartar" style={{ background: "none", border: "none", color: "#8a4b00", cursor: "pointer" }}>✕</button>
                          </div>
                          {p.estado === "elegir" && (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                              {p.candidatos.map(k => (
                                <button key={k.variantId} type="button" onClick={() => elegirCandidatoTexto(i, k)}
                                  style={{ fontSize: 12, padding: "4px 8px", borderRadius: 6, border: "1px solid #F68B32", background: "#fff", color: "#333", cursor: "pointer" }}>
                                  {k.nombre} — ${Number(k.precio).toLocaleString("es-AR")}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                      {marcasTexto && <div style={{ fontSize: 11, color: "#888" }}>En amarillo: lo que no venía en el texto o hay que revisar.</div>}
                    </div>
                  )}
                </div>
                <div style={s.formCard}>
                  <div style={s.formCardTitle}>👤 Datos del cliente</div>
                  <div style={s.formGrid}>
                    <div style={s.formBloque}><label style={s.formLabel}>Nombre *</label><input style={{ ...s.formInput, ...amarillo("cliente") }} value={form.cliente} onChange={e => setForm(f => ({...f, cliente: e.target.value}))} placeholder="Nombre completo" /></div>
                    <div style={s.formBloque}>
                      <label style={s.formLabel}>Teléfono</label>
                      <input style={{ ...s.formInput, ...amarillo("telefono") }} value={form.telefono} onChange={e => cambiarTelefono(e.target.value)} onBlur={() => buscarClientePorTelefono(form.telefono)} placeholder="+54 11..." />
                      {buscandoTel && <div style={{ fontSize: 11, color: "#888", marginTop: 4 }}>Buscando cliente…</div>}
                      {clientesTel.length > 0 && (
                        <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-start" }}>
                          {clientesTel.length === 1
                            ? <div style={{ fontSize: 12, color: "#27500a", fontWeight: 600 }}>Cliente encontrado: {clientesTel[0].cliente || "(sin nombre)"} · {textoPedidos(clientesTel[0].pedidos)}</div>
                            : <>
                                <div style={{ fontSize: 12, color: "#8a4b00", fontWeight: 600 }}>Hay {clientesTel.length} clientes con este teléfono. Elegí cuál:</div>
                                <select style={{ ...s.formInput, fontSize: 12, padding: "5px 8px" }} value={clienteTelIdx} onChange={e => setClienteTelIdx(Number(e.target.value))}>
                                  {clientesTel.map((c, i) => <option key={i} value={i}>{c.cliente || "(sin nombre)"} · {textoPedidos(c.pedidos)}{c.ultimoPedido ? ` · último ${new Date(c.ultimoPedido).toLocaleDateString("es-AR")}` : ""}{c.direccion ? ` · ${c.direccion}` : ""}</option>)}
                                </select>
                              </>}
                          <button type="button" onClick={traerDatosClienteTel}
                            style={{ fontSize: 12, fontWeight: 600, padding: "5px 10px", borderRadius: 6, border: "1px solid #F68B32", background: "#fff7ef", color: "#8a4b00", cursor: "pointer" }}>
                            📋 Traer datos de {clienteTelSel?.cliente || "este cliente"} (completa solo lo vacío)
                          </button>
                        </div>
                      )}
                    </div>
                    <div style={{ ...s.formBloque, gridColumn: "span 2" }}>
                      <label style={s.formLabel}>Email (opcional, se envía confirmación automática)</label>
                      <input type="email" style={{ ...s.formInput, ...amarillo("email") }} value={form.email || ""}
                        onChange={e => { setForm(f => ({...f, email: e.target.value})); if (clienteSugerido) setClienteSugerido(null); }}
                        onBlur={() => buscarClientePorEmail(form.email)}
                        placeholder="cliente@ejemplo.com" />
                      {buscandoCliente && <div style={{ fontSize: 11, color: "#888", marginTop: 4 }}>Buscando cliente…</div>}
                      {clienteSugerido && (
                        <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-start" }}>
                          <div style={{ fontSize: 12, color: "#27500a", fontWeight: 600 }}>Cliente encontrado: {clienteSugerido.cliente || "(sin nombre)"} · {textoPedidos(clienteSugerido.pedidos || 1)}</div>
                          <button type="button" onClick={traerDatosCliente}
                            style={{ fontSize: 12, fontWeight: 600, padding: "5px 10px", borderRadius: 6, border: "1px solid #F68B32", background: "#fff7ef", color: "#8a4b00", cursor: "pointer" }}>
                            📋 Traer datos de {clienteSugerido.cliente || "este cliente"} (completa solo lo vacío)
                          </button>
                        </div>
                      )}
                      {conflictoEmailTel && (
                        <div style={{ marginTop: 6, fontSize: 12, fontWeight: 600, color: "#c0392b", background: "#fdecea", border: "1px solid #f5b7b1", borderRadius: 6, padding: "6px 10px" }}>
                          ⚠️ El email y el teléfono son de clientes distintos: {clienteSugerido.cliente || "(sin nombre)"} (por email) y {clienteTelSel.cliente || "(sin nombre)"} (por teléfono). No se completó nada: revisá y elegí de cuál traer los datos.
                        </div>
                      )}
                    </div>
                    <div style={{ ...s.formBloque, gridColumn: "span 2" }}><label style={s.formLabel}>Dirección</label><input style={{ ...s.formInput, ...amarillo("direccion") }} value={form.direccion} onChange={e => setForm(f => ({...f, direccion: e.target.value}))} placeholder="Calle y número" /></div>
                    <div style={{ ...s.formBloque, gridColumn: "span 2" }}><label style={s.formLabel}>Entre calles</label><input style={{ ...s.formInput, ...amarillo("entreCalles") }} value={form.entreCalles || ""} onChange={e => setForm(f => ({...f, entreCalles: e.target.value}))} placeholder="ej: Entre Gorriti y Cabrera" /></div>
                    <div style={s.formBloque}><label style={s.formLabel}>Barrio</label><input style={{ ...s.formInput, ...amarillo("barrio") }} value={form.barrio} onChange={e => setForm(f => ({...f, barrio: e.target.value}))} placeholder="Barrio" /></div>
                    <div style={s.formBloque}><label style={s.formLabel}>Zona de entrega</label><input style={{ ...s.formInput, ...amarillo("zona") }} value={form.zona} onChange={e => setForm(f => ({...f, zona: e.target.value}))} placeholder="ej: CABA, Zona Norte 1..." /></div>
                    <div style={s.formBloque}><label style={{ ...s.formLabel, fontSize: 14, fontWeight: 800, color: "#F68B32" }}>Área (opcional)</label><select style={{ ...s.formInput, ...(areaManual ? { background: "#fff3e6", borderColor: "#F68B32", fontWeight: 700 } : {}) }} value={areaManual} onChange={e => setAreaManual(e.target.value)}><option value="">(sin asignar)</option>{[1,2,3,4,5,6,7,8,9,10].map(n => <option key={n} value={String(n)}>Área {n}</option>)}</select></div>
                    <div style={s.formBloque}><label style={s.formLabel}>Fecha de entrega</label><input type="date" style={{ ...s.formInput, ...amarillo("fecha") }} value={form.fecha} onChange={e => setForm(f => ({...f, fecha: e.target.value}))} /></div>
    <div style={s.formBloque}><label style={s.formLabel}>Horario</label><div style={{ display: "flex", gap: 6, alignItems: "center" }}><input type="time" style={{ ...s.formInput, flex: 1, ...amarillo("franjaInicio") }} value={form.franjaInicio} onChange={e => setForm(f => ({...f, franjaInicio: e.target.value}))} /><span style={{ color: "#888", fontSize: 14 }}>–</span><input type="time" style={{ ...s.formInput, flex: 1, ...amarillo("franjaFin") }} value={form.franjaFin} onChange={e => setForm(f => ({...f, franjaFin: e.target.value}))} /></div></div>
                    <div style={s.formBloque}><label style={s.formLabel}>Medio de pago</label><select style={{ ...s.formInput, ...amarillo("medioPago") }} value={form.medioPago} onChange={e => { const m = e.target.value; setForm(f => ({...f, medioPago: m, cobrar: ["Efectivo", "Pedidos Ya Efectivo", "Mercado Pago", "Rappi", "MP Delivery", "Pedidos Ya"].includes(m)})); }}>{MEDIOS_PAGO.map(m => <option key={m}>{m}</option>)}</select></div>
                    <div style={s.formBloque}><label style={{ ...s.formLabel, color: "#F68B32", fontWeight: 700 }}>ELEGIR SUCURSAL</label><select style={{ ...s.formInput, ...amarillo("seccion") }} value={form.seccion} onChange={e => setForm(f => ({...f, seccion: e.target.value}))}>{TABS.filter(t => t.id !== "nuevo").map(t => <option key={t.id} value={t.id}>{t.label.replace(/🏪|🚚/g, "").trim()}</option>)}</select></div>
                    <div style={{ ...s.formBloque, gridColumn: "span 2" }}><label style={s.formLabel}>Nota</label><textarea style={{ ...s.formInput, height: 60, resize: "vertical" }} value={form.nota} onChange={e => setForm(f => ({...f, nota: e.target.value}))} placeholder="Nota adicional..." /></div>
                    <div style={{ ...s.formBloque, gridColumn: "span 2" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 12 }}>
                        <input type="checkbox" checked={form.cobrar} onChange={e => setForm(f => ({...f, cobrar: e.target.checked}))} />
                        <span style={{ color: form.cobrar ? "#c0392b" : "#666", fontWeight: form.cobrar ? 600 : 400 }}>{form.cobrar ? "⚠️ Marcar como COBRAR en entrega" : "Cobrar en entrega"}</span>
                      </label>
                    </div>
                    <div style={{ ...s.formBloque, gridColumn: "span 2" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 12 }}>
                        <input type="checkbox" checked={form.esCorporativo} onChange={e => setForm(f => ({...f, esCorporativo: e.target.checked}))} />
                        <span style={{ color: form.esCorporativo ? "#6d28d9" : "#666", fontWeight: form.esCorporativo ? 600 : 400 }}>🏢 Pedido corporativo</span>
                      </label>
                    </div>
                  </div>
                </div>
                <div style={{ ...s.formCard, marginTop: 16 }}>
                  <div style={s.formCardTitle}>🛒 Catálogo de productos</div>
                  {loadingProductos ? <div style={{ padding: "20px 0", color: "#888", fontSize: 13 }}>Cargando productos...</div> : (
                    <>
                      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
                        <input style={{ ...s.formInput, flex: 1 }} placeholder="Buscar producto..." value={busqueda} onChange={e => setBusqueda(e.target.value)} />
                        <select style={{ ...s.formInput, width: 180 }} value={categoriaFiltro} onChange={e => setCategoriaFiltro(e.target.value)}>
                          <option value="">Todas las categorías</option>
                          {categorias.map(c => <option key={c.id} value={c.id}>{c.name?.es}</option>)}
                        </select>
                      </div>
                      <div style={{ maxHeight: 400, overflowY: "auto", border: "1px solid #eee", borderRadius: 8 }}>
                        {productosFiltrados.slice(0, 50).map(prod => {
                          const precio = Number(prod.variants[0].price);
                          const cat = prod.categories?.[prod.categories.length - 1]?.name?.es || "";
                          return (
                            <div key={prod.id} style={s.prodFila}>
                              <div style={{ flex: 1 }}>
                                <div style={{ fontSize: 12, fontWeight: 500, color: "#333" }}>{prod.name?.es}</div>
                                {cat && <div style={{ fontSize: 11, color: "#aaa" }}>{cat}</div>}
                              </div>
                              <span style={{ fontSize: 12, fontWeight: 600, color: "#333", marginRight: 10 }}>${precio.toLocaleString("es-AR")}</span>
                              <button style={s.btnAgregar} onClick={() => agregarAlCarrito(prod)}>+ Agregar</button>
                            </div>
                          );
                        })}
                        {productosFiltrados.length === 0 && <div style={{ padding: 16, color: "#aaa", fontSize: 13 }}>Sin resultados</div>}
                      </div>
                    </>
                  )}
                </div>
              </div>
              <div style={{ ...s.formCard, position: "sticky", top: 20 }}>
                <div style={s.formCardTitle}>🧾 Pedido</div>
                {carrito.length === 0 ? <div style={{ color: "#aaa", fontSize: 13, padding: "16px 0" }}>Agregá productos del catálogo</div> : (
                  <>
                    {carrito.map(item => (
                      <div key={item.variantId} style={s.carritoFila}>
                        <div style={{ flex: 1 }}>
                          <div style={{ fontSize: 12, color: "#333" }}>{item.nombre}</div>
                          <div style={{ fontSize: 11, color: "#888" }}>${item.precio.toLocaleString("es-AR")} c/u</div>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <button style={s.btnCant} onClick={() => cambiarCantidad(item.variantId, -1)}>−</button>
                          <span style={{ fontSize: 12, minWidth: 20, textAlign: "center" }}>{item.cantidad}</span>
                          <button style={s.btnCant} onClick={() => cambiarCantidad(item.variantId, 1)}>+</button>
                          <button style={{ ...s.btnCant, color: "#c0392b", marginLeft: 4 }} onClick={() => quitarDelCarrito(item.variantId)}>✕</button>
                        </div>
                        <span style={{ fontSize: 12, fontWeight: 600, marginLeft: 8, minWidth: 70, textAlign: "right" }}>${(item.precio * item.cantidad).toLocaleString("es-AR")}</span>
                      </div>
                    ))}
                    {descuentoMontoRetiro > 0 && (
                      <div style={{ marginTop: 8, display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13, fontWeight: 600, color: "#F68B32" }}>
                        <span>Descuento 10% Retiro</span>
                        <span>−${descuentoMontoRetiro.toLocaleString("es-AR")}</span>
                      </div>
                    )}
                    <div style={{ borderTop: "1px solid #eee", marginTop: 10, paddingTop: 10, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: 13, fontWeight: 600 }}>Total</span>
                      <span style={{ fontSize: 16, fontWeight: 700, color: "#F68B32" }}>${totalConDescuento.toLocaleString("es-AR")}</span>
                    </div>
                  </>
                )}
                <div style={{ borderTop: "1px solid #eee", paddingTop: 12, marginTop: 8, display: "flex", flexDirection: "column", gap: 10 }}>
                  <button onClick={() => setDescuentoRetiro(v => !v)}
                    style={{ width: "100%", padding: "9px", fontSize: 12, fontWeight: 700, borderRadius: 6, cursor: "pointer", border: "1px solid #F68B32", background: descuentoRetiro ? "#F68B32" : "#fff", color: descuentoRetiro ? "#fff" : "#F68B32" }}>
                    {descuentoRetiro ? "✓ 10% OFF Retiro aplicado" : "🏷️ 10% OFF Retiro"}
                  </button>
                  <div>
                    <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>Agregar envío</div>
                    <select style={{ ...s.formInput, width: "100%", maxWidth: "100%", boxSizing: "border-box" }} value={envioZona}
                      onChange={e => {
                        const zona = e.target.value;
                        setEnvioZona(zona);
                        setCarrito(prev => {
                          const sinEnvio = prev.filter(i => !i.esEnvio);   // un solo envío a la vez
                          if (!zona) return sinEnvio;
                          const z = ZONAS_ENVIO.find(x => x.nombre === zona);
                          return z ? [...sinEnvio, { id: "envio", variantId: "envio", nombre: `Envío ${z.nombre}`, precio: z.precio, cantidad: 1, esEnvio: true }] : sinEnvio;
                        });
                      }}>
                      <option value="">(sin envío)</option>
                      {ZONAS_ENVIO.map(z => <option key={z.nombre} value={z.nombre}>Envío {z.nombre} — ${z.precio.toLocaleString("es-AR")}</option>)}
                    </select>
                  </div>
                </div>
                <div style={{ borderTop: "1px solid #eee", paddingTop: 12, marginTop: 8 }}>
                  <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 8 }}>+ Producto variable</div>
                  <input style={{ ...s.formInput, marginBottom: 6 }} placeholder="Nombre del producto" value={varNombre} onChange={e => setVarNombre(e.target.value)} />
                  <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                    <input type="number" style={{ ...s.formInput, flex: 1 }} placeholder="Precio" value={varPrecio} onChange={e => setVarPrecio(e.target.value)} />
                    <input type="number" style={{ ...s.formInput, width: 60 }} placeholder="Cant" value={varCantidad} onChange={e => setVarCantidad(e.target.value)} />
                  </div>
                  <button style={{ ...s.btnAgregar, width: "100%", padding: "7px", fontSize: 12, background: "#8BC34A", borderColor: "#8BC34A", color: "#101820" }}
                    onClick={() => {
                      if (!varNombre || !varPrecio) return;
                      const variantId = `var-${Date.now()}`;
                      setCarrito(prev => [...prev, { id: variantId, variantId, nombre: varNombre, precio: Number(varPrecio), cantidad: Number(varCantidad) || 1, esVariable: true }]);
                      setVarNombre(""); setVarPrecio(""); setVarCantidad("1");
                    }}>
                    + Agregar variable
                  </button>
                </div>
                <button style={{ ...s.btnCrear, opacity: (!form.cliente || carrito.length === 0 || creandoPedido) ? 0.4 : 1, marginTop: 12 }} disabled={!form.cliente || carrito.length === 0 || creandoPedido} onClick={crearPedido}>{creandoPedido ? "Creando pedido…" : "✅ Crear pedido"}</button>
                <button style={{ ...s.btnCrear, marginTop: 8, background: "#fff", color: "#F68B32", border: "1.5px solid #F68B32" }}
                  onClick={() => setCotizacion({ validaHasta: restarDias(fechaArgentina(), -7), empresa: "", error: "", generando: false })}>📄 Crear cotización</button>
                {cotizacion && (
                  <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.5)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
                    onClick={() => !cotizacion.generando && setCotizacion(null)}>
                    <div style={{ background: "#fff", borderRadius: 12, padding: 22, width: 340, maxWidth: "100%", boxSizing: "border-box", boxShadow: "0 8px 40px rgba(0,0,0,0.25)" }} onClick={e => e.stopPropagation()}>
                      <div style={{ fontSize: 15, fontWeight: 700, color: "#333" }}>📄 Cotización</div>
                      <div style={{ fontSize: 12, color: "#888", marginTop: 2, marginBottom: 14 }}>PDF con el pedido cargado. No crea el pedido ni guarda nada.</div>
                      <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 6 }}>Válida hasta</div>
                      <input type="date" style={{ ...s.formInput, width: "100%", boxSizing: "border-box" }} value={cotizacion.validaHasta} min={fechaArgentina()}
                        onChange={e => setCotizacion(c => ({ ...c, validaHasta: e.target.value, error: "" }))} />
                      <div style={{ fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", marginBottom: 6, marginTop: 12 }}>Empresa (opcional)</div>
                      <input type="text" style={{ ...s.formInput, width: "100%", boxSizing: "border-box" }} value={cotizacion.empresa} placeholder="Va en los datos del cliente"
                        onChange={e => setCotizacion(c => ({ ...c, empresa: e.target.value }))} />
                      {cotizacion.error && <div style={{ fontSize: 12, color: "#c0392b", marginTop: 10 }}>⚠️ {cotizacion.error}</div>}
                      <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
                        <button style={{ ...s.btnCrear, flex: 1, opacity: cotizacion.generando ? 0.6 : 1 }} disabled={cotizacion.generando} onClick={descargarCotizacion}>{cotizacion.generando ? "Armando…" : "Descargar PDF"}</button>
                        <button style={{ ...s.btnCrear, flex: "0 0 auto", width: "auto", padding: "11px 16px", background: "#fff", color: "#555", border: "1px solid #ddd" }} disabled={cotizacion.generando} onClick={() => setCotizacion(null)}>Cancelar</button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      }

      // ─── PANEL PRINCIPAL (tabs activas) ──────────────────────────────
      return (
        <div style={s.wrap}>
          {facturando && <ModalFacturacion p={facturando} onCerrar={cerrarModal} />}
          {editandoProductos && (
            <ModalEditarProductos
              p={editandoProductos}
              productos={productos}
              categorias={categorias}
              onCerrar={() => setEditandoProductos(null)}
              onGuardar={(id, productosStr, totalNum, lineas) => {
                setProductosOverride(prev => ({ ...prev, [String(id)]: { productos: productosStr, total_num: totalNum, lineas: lineas || null } }));
                setEditandoProductos(null);
              }}
            />
          )}
          {modalEmailMPNode}
          {Header()}
          {soloLectura && (
            <div style={{ background: "#fff4e5", borderBottom: "1px solid #f0c98a", color: "#8a5a00", padding: "10px 16px", fontSize: 13, fontWeight: 600, textAlign: "center" }}>
              🔒 MODO SOLO LECTURA — el sistema de mail está caído. Solo podés ver los pedidos. Facturación, caja y reportes no están disponibles.
            </div>
          )}
          <TabBar />
          <div style={s.stats}>
            {[["Total", totalFiltrados, "#333"], ["Pendientes", totalPendientes, "#333"], ["En camino", totalEnCamino, "#0c447c"], ["Listos", totalListos, "#633806"]].map(([label, val, color]) => (
              <div key={label} style={s.stat}>
                <div style={s.statLabel}>{label}</div>
                <div style={{ ...s.statVal, color }}>{val}</div>
              </div>
            ))}
          </div>
          <div style={s.filters}>
            <select style={s.select} value={filtroFecha} onChange={e => setFiltroFecha(e.target.value)}>
              <option value="">Todas las fechas</option>
              {fechas.map(f => <option key={f} value={f}>{new Date(f+"T12:00:00").toLocaleDateString("es-AR",{weekday:"short",day:"numeric",month:"short"})}</option>)}
            </select>
            <select style={s.select} value={filtroZona} onChange={e => setFiltroZona(e.target.value)}>
              <option value="">Todas las zonas</option>
              {zonas.map(z => <option key={z} value={z}>{z}</option>)}
            </select>
            {!soloLecturaPanel && (<>
            <button
              onClick={imprimirComandasLote}
              disabled={comandasPendientes.length === 0}
              title={comandasPendientes.length === 0 ? "No hay comandas pendientes" : `Imprimir ${comandasPendientes.length} comanda(s) de hoy de ${sucursalSeleccionada}`}
              style={{ marginLeft: "auto", fontSize: 12, fontWeight: 600, padding: "6px 14px", borderRadius: 6, border: "1px solid", cursor: comandasPendientes.length === 0 ? "not-allowed" : "pointer", borderColor: comandasPendientes.length === 0 ? "#ddd" : "#0c447c", background: comandasPendientes.length === 0 ? "#f5f5f5" : "#0c447c", color: comandasPendientes.length === 0 ? "#aaa" : "#fff", display: "flex", alignItems: "center", gap: 8 }}>
              🖨️ IMPRIMIR COMANDAS
              {comandasPendientes.length > 0 && <span style={{ background: "#fff", color: "#0c447c", borderRadius: 99, fontSize: 11, padding: "1px 8px", fontWeight: 700 }}>{comandasPendientes.length}</span>}
            </button>
            {modoTandaLocal ? (
              <button onClick={salirModoTanda}
                style={{ fontSize: 12, fontWeight: 600, padding: "6px 14px", borderRadius: 6, border: "1px solid #c0392b", cursor: "pointer", background: "#fff", color: "#c0392b" }}>
                ✕ Cancelar selección
              </button>
            ) : (
              <button onClick={entrarModoTanda}
                title={`Armar una tanda de reparto para ${sucursalSeleccionada}`}
                style={{ fontSize: 12, fontWeight: 600, padding: "6px 14px", borderRadius: 6, border: "1px solid #7c3aed", cursor: "pointer", background: "#7c3aed", color: "#fff" }}>
                📦 Armar tanda
              </button>
            )}
            <button onClick={() => { setTandaVistaLocal(localLabel(tab)); setVista("tandas"); }}
              title="Ver tandas activas de la sucursal"
              style={{ fontSize: 12, fontWeight: 600, padding: "6px 14px", borderRadius: 6, border: "1px solid #7c3aed", cursor: "pointer", background: "#fff", color: "#7c3aed" }}>
              🚚 Tandas activas
            </button>
            </>)}
          </div>
          <div style={s.lista}>
            <div style={s.cabecera}>
              <span style={{ ...s.col, flex: 1.2 }}>Cliente</span>
              <span style={{ ...s.col, flex: 1 }}>Teléfono</span>
              <span style={{ ...s.col, flex: 2 }}>Dirección</span>
              <span style={{ ...s.col, flex: 1 }}>Barrio</span>
              <span style={{ ...s.col, flex: 1.2 }}>Zona</span>
              <span style={{ ...s.col, flex: 0.8, textAlign: "right" }}>Monto</span>
              <span style={{ ...s.col, flex: 1, textAlign: "center" }}>Fecha</span>
              <span style={{ ...s.col, flex: 0.9, textAlign: "center" }}>Horario</span>
              <span style={{ ...s.col, flex: 0.8, textAlign: "center" }}>Estado</span>
            </div>
            {franjas.length === 0 && <div style={s.empty}>No hay pedidos en esta sección.</div>}
            {franjas.map(key => {
              const [fecha] = key.split("|");
              const grupo = porFranja[key];
              const fechaLabel = fecha !== "sin-fecha" ? new Date(fecha+"T12:00:00").toLocaleDateString("es-AR",{weekday:"long",day:"numeric",month:"long"}) : "Sin fecha";
              const esHoy = fecha === HOY;
              return (
                <div key={key}>
                  <div style={esHoy ? { ...s.franjaHeader, background: "#499342" } : s.franjaHeader}>
                    <span style={esHoy ? { ...s.franjaFecha, color: "#fff" } : s.franjaFecha}>{fechaLabel}</span>
                    <span style={esHoy ? { ...s.franjaHora, color: "#fff" } : s.franjaHora}>{key.split("|")[1]}</span>
                    <span style={esHoy ? { ...s.franjaCount, color: "#fff" } : s.franjaCount}>{grupo.length} pedido{grupo.length > 1 ? "s" : ""}</span>
                  </div>
                  {grupo.map(p => renderCardPedidoActivo(p, !!modoTandaLocal))}
                </div>
              );
            })}
          </div>
          {sobreError && (
            <div style={{ position: "fixed", bottom: 20, left: "50%", transform: "translateX(-50%)", background: "#fdecea", color: "#c0392b", border: "1px solid #f5b7b1", borderRadius: 8, padding: "8px 16px", fontSize: 13, fontWeight: 500, boxShadow: "0 4px 16px rgba(0,0,0,0.12)", zIndex: 200 }}>
              {sobreError}
            </div>
          )}
          {tandaError && (
            <div style={{ position: "fixed", bottom: 20, left: "50%", transform: "translateX(-50%)", background: "#fdecea", color: "#c0392b", border: "1px solid #f5b7b1", borderRadius: 8, padding: "8px 16px", fontSize: 13, fontWeight: 500, boxShadow: "0 4px 16px rgba(0,0,0,0.12)", zIndex: 300 }}>
              {tandaError}
            </div>
          )}
          {/* Barra fija para confirmar la tanda en armado */}
          {modoTandaLocal && seleccionTanda.length > 0 && (() => {
            const tandasArmadasLocal = tandas.filter(t => t.estado === "armada" && t.local === modoTandaLocal);
            return (
            <div style={{ position: "fixed", bottom: 0, left: 0, right: 0, background: "#2b2b2b", color: "#fff", padding: "12px 24px", display: "flex", alignItems: "center", gap: 16, zIndex: 250, boxShadow: "0 -4px 16px rgba(0,0,0,0.2)" }}>
              <span style={{ fontSize: 14, fontWeight: 600 }}>{seleccionTanda.length} pedido{seleccionTanda.length > 1 ? "s" : ""} de {modoTandaLocal} seleccionado{seleccionTanda.length > 1 ? "s" : ""}</span>
              {tandasArmadasLocal.length > 0 && (
                <select value="" onChange={e => { const tid = Number(e.target.value); if (tid) agregarPedidosATanda(tid); }}
                  style={{ marginLeft: "auto", fontSize: 13, padding: "8px 10px", borderRadius: 6, border: "1px solid #777", background: "#fff", color: "#333", cursor: "pointer" }}>
                  <option value="">Agregar a tanda…</option>
                  {tandasArmadasLocal.map(t => <option key={t.id} value={t.id}>Tanda #{t.id}{t.nombre ? ` · ${t.nombre}` : ""} ({t.repartidor})</option>)}
                </select>
              )}
              <button onClick={() => { setTandaNombre(""); setTandaRepartidor(""); setConfirmandoTanda(true); }}
                style={{ marginLeft: tandasArmadasLocal.length > 0 ? 0 : "auto", fontSize: 13, fontWeight: 700, padding: "8px 18px", borderRadius: 6, border: "none", cursor: "pointer", background: "#7c3aed", color: "#fff" }}>
                Crear tanda nueva ({seleccionTanda.length})
              </button>
              <button onClick={salirModoTanda} style={{ fontSize: 13, padding: "8px 14px", borderRadius: 6, border: "1px solid #777", cursor: "pointer", background: "transparent", color: "#fff" }}>Cancelar</button>
            </div>
            );
          })()}
          {/* Modal: repartidor (obligatorio) + nombre (opcional) */}
          {confirmandoTanda && (
            <div onClick={() => setConfirmandoTanda(false)} style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(0,0,0,0.5)", zIndex: 400, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
              <div onClick={e => e.stopPropagation()} style={{ background: "#fff", borderRadius: 12, padding: 24, width: 380, boxShadow: "0 8px 40px rgba(0,0,0,0.25)" }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#333", marginBottom: 4 }}>📦 Nueva tanda — {modoTandaLocal}</div>
                <div style={{ fontSize: 12, color: "#888", marginBottom: 16 }}>{seleccionTanda.length} pedido{seleccionTanda.length > 1 ? "s" : ""}</div>
                <div style={{ marginBottom: 12 }}>
                  <label style={{ ...s.formLabel, display: "block", marginBottom: 4 }}>Repartidor *</label>
                  <select style={{ ...s.formInput, width: "100%" }} value={tandaRepartidor} onChange={e => setTandaRepartidor(e.target.value)}>
                    <option value="">Elegí un repartidor…</option>
                    {repartidoresLista.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                </div>
                <div style={{ marginBottom: 20 }}>
                  <label style={{ ...s.formLabel, display: "block", marginBottom: 4 }}>Nombre (opcional)</label>
                  <input style={{ ...s.formInput, width: "100%", boxSizing: "border-box" }} value={tandaNombre} onChange={e => setTandaNombre(e.target.value)} placeholder="ej: Recorrido centro" />
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                  <button onClick={() => setConfirmandoTanda(false)} style={{ fontSize: 13, padding: "8px 14px", borderRadius: 6, border: "1px solid #ddd", cursor: "pointer", background: "#fff", color: "#555" }}>Cancelar</button>
                  <button onClick={confirmarTanda} disabled={!tandaRepartidor}
                    style={{ fontSize: 13, fontWeight: 700, padding: "8px 18px", borderRadius: 6, border: "none", cursor: tandaRepartidor ? "pointer" : "not-allowed", background: tandaRepartidor ? "#7c3aed" : "#ccc", color: "#fff" }}>
                    Crear tanda
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      );
    }

    // ─── WRAPPER DE AUTENTICACIÓN ────────────────────────────────────────
    export default function App() {
      const [usuario, setUsuario] = useState(getUsuarioGuardado());
      const [validandoSesion, setValidandoSesion] = useState(true);

      useEffect(() => {
        validarSesion().then(user => { setUsuario(user); setValidandoSesion(false); });
      }, []);

      if (validandoSesion) {
        return (
          <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "system-ui, sans-serif", color: "#888", fontSize: 14, background: "#f7f7f5" }}>
            Validando sesión...
          </div>
        );
      }

      if (!usuario) return <Login onLogin={setUsuario} />;
      return (
        <>
          <PanelApp usuario={usuario} />
          {usuario.rol !== "crm" && <AgenteIA />}{/* el comercial (crm) no usa el asistente ni la bandeja de WhatsApp */}
          {usuario.rol !== "crm" && <WhatsAppDock usuario={usuario} />}{/* widget + drawer de WhatsApp: fuera de PanelApp para sobrevivir a los cambios de pantalla */}
        </>
      );
    }

    // ─── ESTILOS ─────────────────────────────────────────────────────────
    const s = {
      wrap: { fontFamily: "system-ui, sans-serif", minHeight: "100vh", background: "#f7f7f5" },
      loading: { padding: 40, textAlign: "center", color: "#666" },
      error: { padding: 40, textAlign: "center", color: "red" },
      header: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 24px", background: "#fff", borderBottom: "1px solid #eee" },
      brand: { display: "flex", alignItems: "center", gap: 8 },
      fechaHoy: { fontSize: 13, color: "#888", textTransform: "capitalize" },
      btnLogout: { fontSize: 14, padding: "5px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer", color: "#888" },
      hamburger: { width: 32, height: 32, border: "1px solid #ddd", borderRadius: 6, background: "#fff", cursor: "pointer", display: "flex", flexDirection: "column", justifyContent: "center", alignItems: "center", gap: 4, padding: 0 },
      hambLine: { width: 16, height: 2, background: "#555", borderRadius: 1 },
      dropdown: { position: "absolute", top: "100%", right: 0, marginTop: 6, background: "#fff", border: "1px solid #eee", borderRadius: 8, boxShadow: "0 4px 16px rgba(0,0,0,0.08)", minWidth: 220, zIndex: 100, overflow: "hidden" },
      dropItem: { display: "block", width: "100%", textAlign: "left", padding: "10px 14px", border: "none", background: "transparent", cursor: "pointer", fontSize: 13, color: "#333", borderBottom: "1px solid #f5f5f5" },
      btnVolver: { fontSize: 12, padding: "6px 12px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer", color: "#555" },
      tabs: { display: "flex", padding: "0 24px", background: "#fff", borderBottom: "1px solid #eee", gap: 4 },
      tab: { padding: "12px 16px", border: "none", background: "transparent", cursor: "pointer", fontSize: 13, color: "#888", display: "flex", alignItems: "center", gap: 8, borderBottom: "2px solid transparent", marginBottom: -1 },
      tabActive: { color: "#F68B32", borderBottom: "2px solid #F68B32", fontWeight: 600 },
      tabCount: { background: "#f0f0e8", color: "#888", fontSize: 11, padding: "1px 7px", borderRadius: 99, fontWeight: 600 },
      tabCountActive: { background: "#F68B32", color: "#fff" },
      stats: { display: "flex", gap: 12, padding: "16px 24px", background: "#fff", borderBottom: "1px solid #eee" },
      stat: { background: "#f9f9f7", borderRadius: 8, padding: "10px 16px", minWidth: 110 },
      statLabel: { fontSize: 10, color: "#888", textTransform: "uppercase", fontWeight: 600, letterSpacing: 0.5 },
      statVal: { fontSize: 20, fontWeight: 700, marginTop: 2 },
      filters: { display: "flex", gap: 10, padding: "12px 24px", background: "#fff", borderBottom: "1px solid #eee" },
      select: { fontSize: 12, padding: "6px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer", color: "#555" },
      lista: { padding: 24 },
      cabecera: { display: "flex", padding: "10px 14px", background: "#f9f9f7", borderRadius: 8, marginBottom: 10, fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase", letterSpacing: 0.3 },
      col: { padding: "0 6px" },
      fila: { background: "#fff", border: "1px solid #eee", borderRadius: 8, marginBottom: 6, overflow: "hidden", transition: "all 0.15s" },
      filaAbierta: { borderColor: "#F68B32", boxShadow: "0 2px 8px rgba(42,122,75,0.1)" },
      filaTop: { display: "flex", alignItems: "center", padding: "10px 14px", cursor: "pointer", fontSize: 13 },
      cel: { padding: "0 6px", color: "#333" },
      numero: { fontWeight: 700, color: "#F68B32", marginRight: 6 },
      zonaTag: { fontSize: 11, background: "#f0f0e8", color: "#555", padding: "2px 8px", borderRadius: 4 },
      franjaTag: { fontSize: 11, background: "#f5f0e8", color: "#7d5a2c", padding: "2px 8px", borderRadius: 4 },
      estadoTag: { fontSize: 11, fontWeight: 600, padding: "3px 9px", borderRadius: 4, textTransform: "uppercase", letterSpacing: 0.3 },
      cobrarBadge: { fontSize: 9, fontWeight: 700, background: "#c0392b", color: "#fff", padding: "2px 6px", borderRadius: 3, marginLeft: 6, letterSpacing: 0.5 },
      nuevoBadge: { fontSize: 10, fontWeight: 800, background: "#16a34a", color: "#fff", padding: "2px 8px", borderRadius: 4, marginRight: 6, letterSpacing: 0.5, textTransform: "uppercase", boxShadow: "0 0 0 2px rgba(22,163,74,0.25)" },
      revisarPagoBadge: { fontSize: 10, fontWeight: 800, background: "#c0392b", color: "#fff", padding: "2px 8px", borderRadius: 4, marginLeft: 6, letterSpacing: 0.5, textTransform: "uppercase", boxShadow: "0 0 0 2px rgba(192,57,43,0.3)" },
      chevron: { fontSize: 10, color: "#aaa", marginLeft: 4 },
      detalle: { padding: "14px 18px", borderTop: "1px solid #eee", background: "#fafaf8" },
      detalleGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 },
      detalleBloque: { display: "flex", flexDirection: "column", gap: 4 },
      detalleLabel: { fontSize: 10, fontWeight: 600, color: "#888", textTransform: "uppercase", letterSpacing: 0.3 },
      detalleVal: { fontSize: 13, color: "#333" },
      inputField: { fontSize: 12, padding: "5px 8px", borderRadius: 5, border: "1px solid #ddd", background: "#fff", color: "#333" },
      btnEstado: { fontSize: 11, padding: "3px 10px", borderRadius: 5, border: "1px solid #F68B32", background: "#F68B32", color: "#fff", cursor: "pointer", fontWeight: 600 },
      btnImprimir: { fontSize: 12, padding: "7px 14px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", cursor: "pointer", color: "#555", fontWeight: 500 },
      franjaHeader: { display: "flex", alignItems: "center", gap: 12, padding: "11px 14px", background: "#eaf3de", borderRadius: 8, marginBottom: 6, marginTop: 14 },
      franjaFecha: { fontSize: 13, fontWeight: 700, color: "#27500a", textTransform: "capitalize" },
      franjaHora: { fontSize: 12, color: "#27500a", fontWeight: 600 },
      franjaCount: { fontSize: 11, color: "#F68B32", marginLeft: "auto", fontWeight: 600 },
      empty: { padding: 40, textAlign: "center", color: "#aaa", fontSize: 13 },
      formCard: { background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 20 },
      formCardTitle: { fontSize: 14, fontWeight: 600, color: "#333", marginBottom: 14 },
      formGrid: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 },
      formBloque: { display: "flex", flexDirection: "column", gap: 4 },
      formLabel: { fontSize: 11, fontWeight: 600, color: "#888", textTransform: "uppercase" },
      formInput: { fontSize: 13, padding: "7px 10px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", color: "#333", outline: "none" },
      prodFila: { display: "flex", alignItems: "center", padding: "8px 12px", borderBottom: "1px solid #f5f5f5" },
      btnAgregar: { fontSize: 11, padding: "4px 10px", borderRadius: 5, border: "1px solid #F68B32", background: "#F68B32", color: "#fff", cursor: "pointer", fontWeight: 600 },
      carritoFila: { display: "flex", alignItems: "center", padding: "8px 0", borderBottom: "1px solid #f5f5f5", gap: 6 },
      btnCant: { fontSize: 12, width: 22, height: 22, borderRadius: 4, border: "1px solid #ddd", background: "#f9f9f7", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" },
      btnCrear: { width: "100%", padding: 11, borderRadius: 8, border: "none", background: "#F68B32", color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer" },
    };