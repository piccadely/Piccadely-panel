-- ═══════════════════════════════════════════════════════════════════════════════════════════════
-- Precios de insumos — diciembre 2026 (precios_insumos_diciembre_2026.csv). Correr A MANO en Neon → SQL Editor.
-- Primero en STAGING, después en PRODUCCIÓN.
--
-- QUÉ HACE: actualiza precio_con_iva y precio_sin_iva de 143 renglones, cada uno filtrado por CÓDIGO
-- DEL MAESTRO + NOMBRE (sin tildes ni mayúsculas). Si en la base ese código tiene otro nombre o no existe, la
-- fila no se toca (aparece en el control "no se aplica").
--   a) 122 con el mismo código y nombre que el CSV.
--   corrido) 10 con código corrido: CSV 459-462 → 458-461, CSV 715 → 714, CSV 717-720 → 716-719, CSV 722 → 720.
--   navidad) 11 insumos del seed de Navidad, SOLO si ya existen: 365 y 520 directo; el resto por equivalencia
--            (CSV 363→367, 364→366, 366→363, 367→364, 368→519, 369→370, 370→369, 371→368, 714→721).
-- NO toca: CSV 458, 510-513, 516, 517, 716, 214, 215 (otro producto o no existe) ni 343, 361, 441 (pendientes).
-- No cambia nombre, categoría, unidad ni stock.
--
-- PRECIO SIN IVA:
--   - si el insumo hoy tiene los dos precios > 0: nuevo_sin_iva = nuevo_con_iva × (sin_iva_actual / con_iva_actual)
--   - si no: nuevo_sin_iva = nuevo_con_iva / 1,21   ("21%": se listan aparte para revisar)
--   Si el insumo tiene los dos precios y la proporción actual está fuera de 0,78–0,91, NO se actualiza: sale en el
--   control 3 como "proporción fuera de rango" con los dos precios actuales, para corregirlo a mano.
--   Redondeo a 2 decimales. Nunca escribe un precio 0 o vacío. Los que hoy están en 0 sí se actualizan.
--
-- CÓMO CORRERLO: en el SQL Editor de Neon cada ejecución puede ser una sesión aparte y un COMMIT corrido después
-- por separado puede no encontrar la transacción. Lo seguro: correr TODO el script con "ROLLBACK;" al final
-- (como está) para ver los controles; si están bien, cambiar la última línea a "COMMIT;" y correrlo entero otra vez.
-- Guardá el resultado del control 1 (precios anteriores) por si hay que volver atrás.
-- ═══════════════════════════════════════════════════════════════════════════════════════════════

BEGIN;

CREATE TEMP TABLE precios_dic_2026 (
  codigo INTEGER PRIMARY KEY,      -- código en el MAESTRO
  nombre TEXT NOT NULL,            -- nombre esperado en el maestro
  precio_con_iva NUMERIC NOT NULL, -- precio del CSV (por kg si el insumo es por peso; por unidad si no)
  csv_codigo INTEGER NOT NULL,     -- código en el CSV
  grupo TEXT NOT NULL              -- a | corrido | navidad
) ON COMMIT DROP;

INSERT INTO precios_dic_2026 (codigo, nombre, precio_con_iva, csv_codigo, grupo) VALUES
  (101, 'Bondiola', 24756.6, 101, 'a'),
  (102, 'Jamon Cocido Natural', 12343.38, 102, 'a'),
  (103, 'Jamon Crudo', 21398.8, 103, 'a'),
  (104, 'Lomo', 14322.89, 104, 'a'),
  (105, 'Jamon Serrano', 27830, 105, 'a'),
  (106, 'Leber', 4818.32, 106, 'a'),
  (107, 'Pastroncito Casero', 23730.7, 107, 'a'),
  (108, 'Salame Milán', 13334.2, 108, 'a'),
  (109, 'Salamin Criollo', 13334.2, 109, 'a'),
  (110, 'Longaniza Tandilera', 13334.2, 110, 'a'),
  (111, 'Salmon', 40595.5, 111, 'a'),
  (112, 'Fuet', 13159.33, 112, 'a'),
  (113, 'Mortadella', 8328.09, 113, 'a'),
  (114, 'Jamón Horneado', 14958.89, 114, 'a'),
  (115, 'Longaniza Ibérica', 14598.65, 115, 'a'),
  (201, 'Chubut Ahumado', 14745.06, 201, 'a'),
  (202, 'Oregano', 13768.59, 202, 'a'),
  (203, 'Muzzarela', 9122.41, 203, 'a'),
  (204, 'Fontina', 13373.2, 204, 'a'),
  (205, 'Sardo', 12600, 205, 'a'),
  (206, 'Brie', 20451.42, 206, 'a'),
  (207, 'Roquefort', 13694.31, 207, 'a'),
  (208, 'Bocconcinos', 17707.14, 208, 'a'),
  (209, 'Crema', 5037.61, 209, 'a'),
  (210, 'Gruyere', 19643.96, 210, 'a'),
  (211, 'Pepato', 16936.64, 211, 'a'),
  (212, 'Gouda', 10483.79, 212, 'a'),
  (301, 'Tomates Disecados', 16940, 301, 'a'),
  (302, 'Damascos Turcos', 33275, 302, 'a'),
  (303, 'Nueces', 21780, 303, 'a'),
  (304, 'Almendras', 29040, 304, 'a'),
  (305, 'Chimichurri', 12100, 305, 'a'),
  (306, 'pimentón', 8470, 306, 'a'),
  (307, 'pepinillos', 8954, 307, 'a'),
  (308, 'cebollines', 9680, 308, 'a'),
  (309, 'mani', 3630, 309, 'a'),
  (310, 'Olivas verdes', 8143.35, 310, 'a'),
  (311, 'Olivas negras', 10111, 311, 'a'),
  (312, 'Olivas Verdes Fileteadas', 12141.94, 312, 'a'),
  (313, 'Tomates Cherrys', 5808, 313, 'a'),
  (315, 'verdeo', 6050, 315, 'a'),
  (320, 'Dulce de Batata', 10014.4, 320, 'a'),
  (321, 'Dulce de Membrillo', 12404, 321, 'a'),
  (324, 'Yogurt', 1828.31, 324, 'a'),
  (325, 'Azúcar 1 KILO', 1666.17, 325, 'a'),
  (326, 'sal PAQUETE', 1096.05, 326, 'a'),
  (334, 'Frutilla', 7260, 334, 'a'),
  (338, 'Bocadito de Membrillo', 494.14, 338, 'a'),
  (339, 'Castañas de Caju sin sal', 26620, 339, 'a'),
  (340, 'Nueces Con Cascara', 9075, 340, 'a'),
  (341, 'Pasas de Uva', 6776, 341, 'a'),
  (342, 'mermelada de ciruela de remolacha', 9026.6, 342, 'a'),
  (345, 'alfajor cachafaz', 2662, 345, 'a'),
  (346, 'Tostaditas', 999.46, 346, 'a'),
  (347, 'Barra de Cereal Felfort', 857.89, 347, 'a'),
  (353, 'Café Sobre', 194.13, 353, 'a'),
  (354, 'Te Común Sobre', 50.37, 354, 'a'),
  (355, 'Té Frutilla Sobre', 84.62, 355, 'a'),
  (356, 'Té Verde Sobre', 84.62, 356, 'a'),
  (362, 'Mayonesa', 13927.17, 362, 'a'),
  (401, 'Caja Picada Chica', 371.39, 401, 'a'),
  (402, 'Caja XS', 181.5, 402, 'a'),
  (403, 'Bolsa de sobre para pan', 87.94, 403, 'a'),
  (404, 'TABLA CHICA', 300.76, 404, 'a'),
  (405, 'TABLA MEDIANA', 508.96, 405, 'a'),
  (406, 'TABLA GRANDE', 827.07, 406, 'a'),
  (407, 'TABLA XL', 1102.75, 407, 'a'),
  (408, 'Funda Tabla Mediana', 181, 408, 'a'),
  (409, 'Funda Tabla Grande', 217.47, 409, 'a'),
  (410, 'Funda Tabla XL', 241.13, 410, 'a'),
  (411, 'Individual Tabla Chica', 145.2, 411, 'a'),
  (412, 'Individual Tabla Mediana', 167.54, 412, 'a'),
  (413, 'Individual Tabla Grande', 242, 413, 'a'),
  (414, 'Individual Tabla XL', 266.2, 414, 'a'),
  (415, 'Caja Juntadely', 2601.5, 415, 'a'),
  (417, 'Pote Dips', 63.83, 417, 'a'),
  (418, 'Tapa Dips', 42.01, 418, 'a'),
  (419, 'Bolsa Camiseta Piccadely', 112.53, 419, 'a'),
  (420, 'Pinches Piccadely', 29.04, 420, 'a'),
  (421, 'Servilleta 18x18', 3.9, 421, 'a'),
  (423, 'Caja Desayuno Mediano', 1433.85, 423, 'a'),
  (425, 'Caja Piccapacket', 1675.85, 425, 'a'),
  (432, 'Tarjeta GiftCard', 106.6, 432, 'a'),
  (434, 'Caja Piccadely (Maletín)', 3193.19, 434, 'a'),
  (438, 'Bolsa de Vacio BP 15x25', 60.5, 438, 'a'),
  (444, 'Pote Contil', 106.66, 444, 'a'),
  (445, 'Pote Dips 80cc', 79.46, 445, 'a'),
  (447, 'Tapa Dips 80cc', 42.35, 447, 'a'),
  (449, 'Sticker Circular Beige', 60.14, 449, 'a'),
  (450, 'Sticker Circular Naranja', 60.14, 450, 'a'),
  (451, 'Sticker Dulce de Leche', 601.37, 451, 'a'),
  (452, 'Sticker Mermelada', 60.14, 452, 'a'),
  (453, 'Sticker Queso Crema', 60.14, 453, 'a'),
  (454, 'Sticker Rectangular Generico', 18.03, 454, 'a'),
  (455, 'Sticker envasado al vacio', 121, 455, 'a'),
  (456, 'sticker pote mani', 216.23, 456, 'a'),
  (457, 'Cucharita', 63.16, 457, 'a'),
  (501, 'Pan Miñon', 3319.39, 501, 'a'),
  (502, 'Pan Orégano', 3567.78, 502, 'a'),
  (503, 'Pan Cebolla', 3567.78, 503, 'a'),
  (504, 'Pan Salvadito', 3567.78, 504, 'a'),
  (505, 'Pan de Miga Blanco', 15299.01, 505, 'a'),
  (506, 'Pan de Miga Negro', 15299.01, 506, 'a'),
  (507, 'Mini Chips x unidad', 473.33, 507, 'a'),
  (514, 'Strudel', 968.45, 514, 'a'),
  (515, 'Medialuna', 669.83, 515, 'a'),
  (518, 'Pan sandwich', 623.4, 518, 'a'),
  (701, 'Cerveza Heineken', 2833, 701, 'a'),
  (702, 'PiccaBirra', 2964.5, 702, 'a'),
  (703, 'Corona Porrón 355ml', 3401.02, 703, 'a'),
  (704, 'Sprite 1,75', 3929.93, 704, 'a'),
  (705, 'Coca Cola 1.75', 3931.14, 705, 'a'),
  (706, 'Coca Cola 600ml', 1638, 706, 'a'),
  (707, 'Coca Cola sin azúcar 1.75', 3929.93, 707, 'a'),
  (708, 'Coca Cola sin azúcar 600ml', 1638, 708, 'a'),
  (709, 'Champagne La Linda', 8400.03, 709, 'a'),
  (710, 'Vino La Linda', 6960.03, 710, 'a'),
  (711, 'Vino Luigi Bosca', 11440.55, 711, 'a'),
  (713, 'Jugo 250 ml', 1228.48, 713, 'a'),
  (801, 'Film', 75317.28, 801, 'a'),
  (802, 'Rollo Secamanos', 7541.93, 802, 'a'),
  (806, 'Bolsa de basura', 10.59, 806, 'a'),
  (458, 'Stickers Comunicado cierre bolsa Delivery', 127.17, 459, 'corrido'),
  (459, 'Stickers Pote Picante', 216.23, 460, 'corrido'),
  (460, 'Stickers Pote Roquefort & Nuez', 216.23, 461, 'corrido'),
  (461, 'Stickers Pote Jamón', 216.23, 462, 'corrido'),
  (714, 'Jugo 500 ml', 1718.2, 715, 'corrido'),
  (716, 'Papas Fritas Alwa', 1815, 717, 'corrido'),
  (717, 'Nachos Alwa', 1815, 718, 'corrido'),
  (718, 'Batatas Alwa', 1694, 719, 'corrido'),
  (719, 'Aceite de Oliva Zuccardi', 14520, 720, 'corrido'),
  (720, 'Ajies Los Montes', 5687, 722, 'corrido'),
  (365, 'Pasas de uva con chocolate', 19998.88, 365, 'navidad'),
  (520, 'Pan dulce genovés', 10285, 520, 'navidad'),
  (367, 'Avellanas con chocolate', 27830, 363, 'navidad'),
  (366, 'Almendras con chocolate', 32670, 364, 'navidad'),
  (363, 'Garrapiñada', 5808, 366, 'navidad'),
  (364, 'Garrapiñada de almendras', 19965, 367, 'navidad'),
  (519, 'Budín Steinhauser', 4201.12, 368, 'navidad'),
  (370, 'Turrón de Alicante El Antiguo 150 g', 9438, 369, 'navidad'),
  (369, 'Mantecol', 1899.7, 370, 'navidad'),
  (368, 'Bombones de fruta surtidos', 26620, 371, 'navidad'),
  (721, 'Sidra 1888', 9031.44, 714, 'navidad');

-- Plan: cada renglón del CSV con su insumo (si coincide código + nombre) y el precio nuevo calculado.
CREATE TEMP TABLE plan_precios ON COMMIT DROP AS
SELECT p.codigo, p.csv_codigo, p.grupo, p.nombre AS nombre_esperado,
       i.id AS insumo_id, i.nombre AS nombre_maestro, i.unidad, i.activo,
       i.precio_con_iva AS con_iva_antes, i.precio_sin_iva AS sin_iva_antes,
       p.precio_con_iva AS con_iva_nuevo,
       CASE WHEN i.precio_con_iva > 0 AND i.precio_sin_iva > 0 THEN 'proporción actual' ELSE '21%' END AS criterio,
       CASE WHEN i.precio_con_iva > 0 AND i.precio_sin_iva > 0 THEN round(i.precio_sin_iva / i.precio_con_iva, 6)
            ELSE round(1 / 1.21, 6) END AS proporcion,
       CASE WHEN i.precio_con_iva > 0 AND i.precio_sin_iva > 0 THEN round(p.precio_con_iva * i.precio_sin_iva / i.precio_con_iva, 2)
            ELSE round(p.precio_con_iva / 1.21, 2) END AS sin_iva_nuevo,
       CASE WHEN i.id IS NULL AND m.id IS NULL THEN 'no existe el código'
            WHEN i.id IS NULL THEN 'el código es otro insumo: ' || m.nombre
            WHEN i.precio_con_iva > 0 AND i.precio_sin_iva > 0
                 AND (i.precio_sin_iva / i.precio_con_iva < 0.78 OR i.precio_sin_iva / i.precio_con_iva > 0.91) THEN 'proporción fuera de rango'
            ELSE 'se actualiza' END AS estado
FROM precios_dic_2026 p
LEFT JOIN insumos m ON m.codigo = p.codigo
LEFT JOIN insumos i ON i.id = m.id AND lower(regexp_replace(translate(trim(i.nombre), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'), '\s+', ' ', 'g')) = lower(regexp_replace(translate(trim(p.nombre), 'ÁÉÍÓÚÜÑáéíóúüñ', 'AEIOUUNaeiouun'), '\s+', ' ', 'g'));

-- ── CONTROL 1 (ANTES): los que se actualizan, con precio actual, nuevo y proporción aplicada ─────────────
SELECT codigo, csv_codigo, grupo, nombre_maestro, unidad, activo,
       con_iva_antes, sin_iva_antes, con_iva_nuevo, sin_iva_nuevo, criterio, proporcion
FROM plan_precios WHERE estado = 'se actualiza' ORDER BY codigo;

-- ── CONTROL 2: los que van por 21% (no tenían los dos precios cargados) ──────────────────────────────────
SELECT codigo, nombre_maestro, unidad, con_iva_antes, sin_iva_antes, con_iva_nuevo, sin_iva_nuevo
FROM plan_precios WHERE estado = 'se actualiza' AND criterio = '21%' ORDER BY codigo;

-- ── CONTROL 3: renglones que NO se aplican, con el motivo ───────────────────────────────────────────────
--   "proporción fuera de rango": el insumo hoy tiene los dos precios y sin IVA ÷ con IVA está fuera de 0,78–0,91
--   (27% = 0,787; 21% = 0,826; 10,5% = 0,905). No se actualiza para no copiar un error: corregilo a mano.
--   "no existe el código" / "el código es otro insumo: …": no coincide código + nombre. Navidad sin importar cae acá.
SELECT estado AS motivo, codigo, csv_codigo, grupo, nombre_esperado,
       con_iva_antes, sin_iva_antes,
       CASE WHEN estado = 'proporción fuera de rango' THEN proporcion END AS proporcion_actual,
       con_iva_nuevo AS con_iva_csv
FROM plan_precios WHERE estado <> 'se actualiza'
ORDER BY (estado = 'proporción fuera de rango') DESC, grupo, codigo;

-- ── CONTROL 4: resumen por grupo y criterio ──────────────────────────────────────────────────────────────
SELECT grupo, estado, criterio, count(*) AS n FROM plan_precios GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;

-- ── UPDATE ──────────────────────────────────────────────────────────────────────────────────────────────
UPDATE insumos i
SET precio_con_iva = pl.con_iva_nuevo, precio_sin_iva = pl.sin_iva_nuevo
FROM plan_precios pl
WHERE pl.estado = 'se actualiza' AND i.id = pl.insumo_id
  AND pl.con_iva_nuevo > 0 AND pl.sin_iva_nuevo > 0
RETURNING i.codigo, i.nombre, i.precio_con_iva, i.precio_sin_iva;

-- ── CONTROL 5 (DESPUÉS): cada insumo del plan contra lo que quedó en la tabla. "ok" en todas ───────────
SELECT pl.codigo, i.nombre, i.precio_con_iva, i.precio_sin_iva, pl.criterio,
       round(i.precio_sin_iva / i.precio_con_iva, 6) AS proporcion_final,
       CASE WHEN i.precio_con_iva = pl.con_iva_nuevo AND i.precio_sin_iva = pl.sin_iva_nuevo THEN 'ok' ELSE 'DISTINTO' END AS chequeo
FROM plan_precios pl JOIN insumos i ON i.id = pl.insumo_id
WHERE pl.estado = 'se actualiza' ORDER BY chequeo DESC, pl.codigo;

-- ── CONTROL 6: totales. "distintos" y "precios_en_cero" tienen que dar 0. "fuera_de_rango" y "no_coinciden" = control 3 ────────────────────────────────
SELECT count(*) FILTER (WHERE pl.estado = 'se actualiza') AS actualizados,
       count(*) FILTER (WHERE pl.estado = 'proporción fuera de rango') AS fuera_de_rango,
       count(*) FILTER (WHERE pl.estado = 'se actualiza' AND (i.precio_con_iva IS DISTINCT FROM pl.con_iva_nuevo OR i.precio_sin_iva IS DISTINCT FROM pl.sin_iva_nuevo)) AS distintos,
       count(*) FILTER (WHERE pl.estado = 'se actualiza' AND (i.precio_con_iva <= 0 OR i.precio_sin_iva <= 0)) AS precios_en_cero,
       count(*) FILTER (WHERE pl.estado IN ('no existe el código') OR pl.estado LIKE 'el código es otro insumo:%') AS no_coinciden
FROM plan_precios pl LEFT JOIN insumos i ON i.id = pl.insumo_id;

ROLLBACK;   -- ← cambiar a COMMIT; cuando los controles estén bien
