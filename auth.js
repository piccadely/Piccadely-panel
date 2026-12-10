// ─────────────────────────────────────────────────────────────────────
// auth.js — Sistema de autenticación de Piccadely
//
// Exporta dos funciones:
//   - initAuthDB(pool):  crea la tabla usuarios y seedea los 12 iniciales
//   - setupAuth(app, pool):  monta los endpoints de login/usuarios y
//                            devuelve los middlewares { requireAuth, requireAdmin, requireRole }
//
// Variables de entorno requeridas (validadas en server.js):
//   - JWT_SECRET:  secret para firmar JWT
//   - ADMIN_SECRET: secret para autenticación admin vía header x-admin-secret
//
// Variable de entorno opcional:
//   - PASSWORD_INICIAL: contraseña usada en el primer seed (default "Piccadely2026!")
// ─────────────────────────────────────────────────────────────────────

import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const JWT_EXPIRES_IN = "14h";
const CODIGO_2FA_TTL_MIN = 10;              // vencimiento del código 2FA de 6 dígitos (minutos)
const CHALLENGE_2FA_EXPIRES_IN = "10m";     // vencimiento del challengeToken (paso 2 del login)
const REENVIO_2FA_MIN_MS = 30 * 1000;       // no reenviar el código más de 1 vez cada 30s
const MODO_LECTURA_EXPIRES_IN = "4h";       // duración del token de emergencia (modo solo-lectura)
// Roles válidos (alta y edición de usuarios). Mantener en sync con el CHECK de la tabla usuarios.
const ROLES_VALIDOS = ["admin", "a_thomas", "french", "encargado", "superadmin", "solo_lectura", "crm"];
const PASSWORD_INICIAL = process.env.PASSWORD_INICIAL || "Piccadely2026!";

// ─── INIT DB: tabla + seed ───────────────────────────────────────────
export async function initAuthDB(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usuarios (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      nombre_completo TEXT NOT NULL,
      rol TEXT NOT NULL CHECK (rol IN ('admin', 'a_thomas', 'french', 'encargado', 'superadmin', 'solo_lectura', 'crm')),
      activo BOOLEAN DEFAULT true,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
  `);

  // 2FA por email (parte 1): columnas opcionales. email_2fa NULL = usuario sin 2FA (entra normal).
  await pool.query(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS email_2fa TEXT;`);
  await pool.query(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS codigo_2fa TEXT;`);
  await pool.query(`ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS codigo_2fa_expira TIMESTAMP;`);
  // Rol "crm" (comercial): las bases creadas antes tienen el CHECK viejo. Se rehace solo si todavía no admite 'crm'.
  await pool.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usuarios_rol_check' AND pg_get_constraintdef(oid) LIKE '%crm%') THEN
      ALTER TABLE usuarios DROP CONSTRAINT IF EXISTS usuarios_rol_check;
      ALTER TABLE usuarios ADD CONSTRAINT usuarios_rol_check CHECK (rol IN ('admin', 'a_thomas', 'french', 'encargado', 'superadmin', 'solo_lectura', 'crm'));
    END IF;
  END $$;`);

  const { rows } = await pool.query("SELECT COUNT(*)::int AS n FROM usuarios");
  if (rows[0].n > 0) {
    console.log(`Auth: ${rows[0].n} usuarios ya cargados, skip seed`);
    return;
  }

  const hash = await bcrypt.hash(PASSWORD_INICIAL, 10);
  const usuariosIniciales = [
    // Admin
    { username: "administracion", nombre: "Administración",     rol: "admin" },
    { username: "compras",        nombre: "Compras",            rol: "admin" },
    { username: "operaciones",    nombre: "Operaciones",        rol: "admin" },
    { username: "chapa",          nombre: "Chapa",              rol: "admin" },
    // A. Thomas
    { username: "yus",            nombre: "Yus",                rol: "a_thomas" },
    { username: "cristian",       nombre: "Cristian",           rol: "a_thomas" },
    { username: "carmen",         nombre: "Carmen",             rol: "a_thomas" },
    { username: "rocio",          nombre: "Rocio",              rol: "a_thomas" },
    { username: "general_at",     nombre: "General A. Thomas",  rol: "a_thomas" },
    // French
    { username: "cristina",       nombre: "Cristina",           rol: "french" },
    { username: "leandro",        nombre: "Leandro",            rol: "french" },
    { username: "general_fr",     nombre: "General French",     rol: "french" },
  ];

  for (const u of usuariosIniciales) {
    await pool.query(
      "INSERT INTO usuarios (username, password_hash, nombre_completo, rol) VALUES ($1, $2, $3, $4)",
      [u.username, hash, u.nombre, u.rol]
    );
  }

  console.log(`Auth: seed completo — ${usuariosIniciales.length} usuarios creados con password inicial`);
}

// ─── SETUP: middlewares + endpoints ──────────────────────────────────
export function setupAuth(app, pool, mailTransporter) {
  // ─── GATE MODO SOLO-LECTURA (emergencia por mail caído) ────────────────
  // Un token con modoLectura:true SOLO puede hacer los GET del panel de pedidos activos
  // (allowlist explícita). Cualquier otra cosa — escrituras, reportes, caja, ABM, etc. — → 403.
  // Se monta ANTES de cualquier ruta, así cubre también los endpoints que hoy no tienen auth.
  const RUTAS_LECTURA_OK = [
    /^\/api\/orders$/, /^\/api\/estados$/, /^\/api\/pedidos-manuales$/,
    /^\/api\/pedidos\/productos-all$/, /^\/api\/repartidores$/,
    /^\/api\/tandas$/, /^\/api\/facturas-all$/, /^\/api\/me$/,
  ];
  // Acciones de la bandeja de WhatsApp (las únicas escrituras que se le permiten a solo_lectura).
  // (crear plantillas NO está acá: es solo admin/superadmin)
  const RUTAS_BANDEJA_WA = /^\/api\/whatsapp\/(conversaciones\/([0-9]+\/(tomar|responder|liberar|devolver-bot|cerrar|plantilla|archivo)|nueva)|plantillas\/sincronizar)$/;
  // Rol "crm" (comercial): LISTA CERRADA. Solo estas rutas + métodos; cualquier otra → 403 (aunque no tenga auth propia).
  // Panel de pedidos activos en lectura, alta manual de pedidos, Clientes (ficha/notas/seguimientos) y Ventas a realizar.
  // Una regla puede traer un chequeo extra del body (p. ej. en oportunidades solo puede cambiar la etapa).
  const soloClaves = (permitidas) => (req) => Object.keys(req.body || {}).every((k) => permitidas.includes(k));
  const RUTAS_CRM = [
    // sesión
    ["POST", /^\/api\/login(\/2fa(\/reenviar)?)?$/], ["GET", /^\/api\/me$/], ["POST", /^\/api\/cambiar-password$/],
    // panel de pedidos activos (solo lectura) + refresco cada 30 s
    ["GET", /^\/api\/(orders|estados|pedidos-manuales|repartidores|tandas|facturas-all)$/], ["GET", /^\/api\/pedidos\/productos-all$/],
    // alta manual: catálogo, autocompletar por email / teléfono y el alta (con su estado inicial)
    ["GET", /^\/api\/(products|categories)$/], ["GET", /^\/api\/clientes\/(buscar|buscar-telefono)$/], ["POST", /^\/api\/pedidos-manuales$/],
    ["POST", /^\/api\/pedidos\/extraer-texto$/],   // "Cargar pedido desde texto": solo precarga el formulario
    // Clientes: lista, ficha, seguimientos y notas (el Excel se arma en el front con la lista)
    ["GET", /^\/api\/clientes$/], ["GET", /^\/api\/clientes\/(ficha|seguimientos)$/],
    ["POST", /^\/api\/clientes\/notas$/], ["POST", /^\/api\/clientes\/notas\/[0-9]+\/(hecho|anular)$/],
    // Ventas a realizar: ver, cargar oportunidades y cambiar de etapa (solo estado + motivo de pérdida)
    ["GET", /^\/api\/cotizaciones$/], ["POST", /^\/api\/ventas\/oportunidades$/],
    ["PATCH", /^\/api\/cotizaciones\/[0-9]+$/, soloClaves(["estado", "motivo_perdida"])],
  ];
  const crmPermitido = (req) => RUTAS_CRM.some(([m, re, extra]) => req.method === m && re.test(req.path) && (!extra || extra(req)));
  app.use((req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) return next(); // sin token → flujo normal
    let payload;
    try { payload = jwt.verify(authHeader.slice(7), JWT_SECRET); } catch { return next(); } // inválido → lo maneja el requireAuth de la ruta
    // Emergencia (mail caído): allowlist ESTRICTA, solo el panel de pedidos activos.
    if (payload.modoLectura) {
      const permitido = req.method === "GET" && RUTAS_LECTURA_OK.some(re => re.test(req.path));
      if (permitido) return next();
      return res.status(403).json({ error: "Modo solo lectura: acción no permitida." });
    }
    // Rol solo_lectura: ve como encargado (todo GET) pero NO puede escribir (bloquea todo no-GET).
    // Lo admin-only igual lo frena requireAdmin (solo_lectura no es admin).
    // EXCEPCIÓN acotada: la bandeja de WhatsApp la opera cualquier usuario logueado (decisión de negocio),
    // así que solo_lectura sí puede tomar / responder / liberar / devolver al bot / cerrar conversaciones,
    // enviar plantillas y archivos, iniciar una conversación nueva y sincronizar plantillas (no crearlas).
    if (payload.rol === "solo_lectura") {
      if (req.method === "GET") return next();
      if (req.method === "POST" && RUTAS_BANDEJA_WA.test(req.path)) return next();
      if (req.method === "POST" && req.path === "/api/agente") return next();   // el asistente 💬 solo responde, no escribe nada
      return res.status(403).json({ error: "Rol de solo lectura: acción no permitida." });
    }
    if (payload.rol === "crm") {
      if (crmPermitido(req)) return next();
      return res.status(403).json({ error: "Rol comercial: acción no permitida." });
    }
    return next();  // token normal → sin restricción acá
  });

  function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Falta token" });
    }
    const token = authHeader.slice(7);
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      req.user = payload;
      next();
    } catch (err) {
      return res.status(401).json({ error: "Token inválido o expirado" });
    }
  }

  function requireRole(...rolesPermitidos) {
    return (req, res, next) => {
      if (!req.user) return res.status(401).json({ error: "No autenticado" });
      if (!rolesPermitidos.includes(req.user.rol)) {
        return res.status(403).json({ error: "Permisos insuficientes" });
      }
      next();
    };
  }

  function requireAdmin(req, res, next) {
    const adminSecretHeader = req.headers["x-admin-secret"];
    if (adminSecretHeader && adminSecretHeader === ADMIN_SECRET) {
      req.user = { id: 0, username: "system", rol: "admin", nombre_completo: "Sistema" };
      return next();
    }
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "No autorizado" });
    }
    const token = authHeader.slice(7);
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      if (!["admin", "superadmin"].includes(payload.rol)) {
        return res.status(403).json({ error: "Requiere rol admin" });
      }
      req.user = payload;
      next();
    } catch (err) {
      return res.status(401).json({ error: "Token inválido o expirado" });
    }
  }

  // Admin, superadmin o comercial (crm): Clientes y Ventas a realizar. NO abre a encargado ni operarios.
  // Lo que el crm puede hacer adentro lo acota igual la lista cerrada de arriba.
  function requireAdminOCrm(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) return requireAdmin(req, res, next);   // x-admin-secret / 401, como antes
    try {
      const payload = jwt.verify(authHeader.slice(7), JWT_SECRET);
      if (payload.rol === "crm") { req.user = payload; return next(); }
    } catch { /* inválido: lo responde requireAdmin */ }
    return requireAdmin(req, res, next);
  }

  // ─── 2FA POR EMAIL ───────────────────────────────────────────────────
  // Código de 6 dígitos al email_2fa del usuario. Se guarda HASHEADO (bcrypt), vence a
  // CODIGO_2FA_TTL_MIN, un solo uso. mailTransporter se inyecta desde server.js.
  async function generarYEnviarCodigo2FA(usuario) {
    if (!usuario?.email_2fa) return { ok: false, error: "El usuario no tiene 2FA configurado" };
    if (!mailTransporter) return { ok: false, error: "Mail no configurado en el servidor" };
    const codigo = String(Math.floor(100000 + Math.random() * 900000));
    const hash = await bcrypt.hash(codigo, 10);
    const expira = new Date(Date.now() + CODIGO_2FA_TTL_MIN * 60 * 1000);
    await pool.query("UPDATE usuarios SET codigo_2fa=$1, codigo_2fa_expira=$2 WHERE id=$3", [hash, expira, usuario.id]);
    try {
      await mailTransporter.sendMail({
        from: `Piccadely <${process.env.GMAIL_USER}>`,
        to: usuario.email_2fa,
        subject: "Código de acceso Piccadely Panel",
        text: `Código de acceso para ${usuario.nombre_completo}: ${codigo}. Vence en ${CODIGO_2FA_TTL_MIN} minutos. Si no fuiste vos, avisá al administrador.`,
      });
    } catch (err) {
      console.error("Error enviando código 2FA:", err.message);
      return { ok: false, error: "No se pudo enviar el mail" };
    }
    return { ok: true };
  }
  async function verificarCodigo2FA(usuario, codigo) {
    if (!usuario?.id || !codigo) return false;
    const { rows } = await pool.query("SELECT codigo_2fa, codigo_2fa_expira FROM usuarios WHERE id=$1", [usuario.id]);
    const u = rows[0];
    if (!u || !u.codigo_2fa || !u.codigo_2fa_expira) return false;
    if (new Date(u.codigo_2fa_expira).getTime() < Date.now()) return false; // vencido
    const ok = await bcrypt.compare(String(codigo).trim(), u.codigo_2fa);
    if (!ok) return false;
    await pool.query("UPDATE usuarios SET codigo_2fa=NULL, codigo_2fa_expira=NULL WHERE id=$1", [usuario.id]); // un solo uso
    return true;
  }

  app.post("/api/login", async (req, res) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) return res.status(400).json({ error: "Faltan username o password" });

      const { rows } = await pool.query(
        "SELECT * FROM usuarios WHERE username = $1 AND activo = true",
        [String(username).toLowerCase().trim()]
      );
      if (rows.length === 0) return res.status(401).json({ error: "Usuario o contraseña incorrectos" });

      const user = rows[0];
      const ok = await bcrypt.compare(password, user.password_hash);
      if (!ok) return res.status(401).json({ error: "Usuario o contraseña incorrectos" });

      // 2FA: si el usuario tiene email_2fa, NO damos el token todavía — mandamos el código y
      // devolvemos un challengeToken corto (paso 2). Sin email_2fa entra directo, como siempre.
      if (user.email_2fa) {
        const envio = await generarYEnviarCodigo2FA(user);
        if (!envio.ok) {
          // Mail caído (user+pass YA validados): ofrecemos entrar en MODO SOLO-LECTURA.
          // OJO: esto NO es un bypass — solo se llega acá con credenciales correctas.
          const emergencyChallengeToken = jwt.sign({ emergencyPending: true, userId: user.id }, JWT_SECRET, { expiresIn: CHALLENGE_2FA_EXPIRES_IN });
          return res.json({ emergenciaDisponible: true, emergencyChallengeToken });
        }
        const challengeToken = jwt.sign({ pending2fa: true, userId: user.id }, JWT_SECRET, { expiresIn: CHALLENGE_2FA_EXPIRES_IN });
        return res.json({ requiere2FA: true, challengeToken });
      }

      const token = jwt.sign(
        { id: user.id, username: user.username, rol: user.rol, nombre_completo: user.nombre_completo },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRES_IN }
      );

      res.json({
        token,
        user: { id: user.id, username: user.username, nombre_completo: user.nombre_completo, rol: user.rol }
      });
    } catch (err) {
      console.error("Error /api/login:", err.message);
      res.status(500).json({ error: "Error en el servidor" });
    }
  });

  // Paso 2 del login: verifica el challengeToken + el código, y recién ahí da el JWT de sesión.
  app.post("/api/login/2fa", async (req, res) => {
    try {
      const { challengeToken, codigo } = req.body;
      if (!challengeToken || !codigo) return res.status(400).json({ error: "Faltan datos" });
      let payload;
      try { payload = jwt.verify(challengeToken, JWT_SECRET); } catch { return res.status(401).json({ error: "La verificación venció. Ingresá de nuevo." }); }
      if (!payload.pending2fa || !payload.userId) return res.status(401).json({ error: "Token de verificación inválido" });
      const { rows } = await pool.query("SELECT * FROM usuarios WHERE id=$1 AND activo=true", [payload.userId]);
      const user = rows[0];
      if (!user) return res.status(401).json({ error: "Usuario no encontrado o inactivo" });
      const valido = await verificarCodigo2FA(user, codigo);
      if (!valido) return res.status(401).json({ error: "Código incorrecto o vencido" });
      const token = jwt.sign(
        { id: user.id, username: user.username, rol: user.rol, nombre_completo: user.nombre_completo },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRES_IN }
      );
      res.json({
        token,
        user: { id: user.id, username: user.username, nombre_completo: user.nombre_completo, rol: user.rol }
      });
    } catch (err) {
      console.error("Error /api/login/2fa:", err.message);
      res.status(500).json({ error: "Error en el servidor" });
    }
  });

  // Reenvío del código (botón "reenviar"). Rate limit: 1 cada 30s (stateless, vía codigo_2fa_expira).
  app.post("/api/login/2fa/reenviar", async (req, res) => {
    try {
      const { challengeToken } = req.body;
      if (!challengeToken) return res.status(400).json({ error: "Falta challengeToken" });
      let payload;
      try { payload = jwt.verify(challengeToken, JWT_SECRET); } catch { return res.status(401).json({ error: "La verificación venció. Ingresá de nuevo." }); }
      if (!payload.pending2fa || !payload.userId) return res.status(401).json({ error: "Token de verificación inválido" });
      const { rows } = await pool.query("SELECT * FROM usuarios WHERE id=$1 AND activo=true", [payload.userId]);
      const user = rows[0];
      if (!user || !user.email_2fa) return res.status(400).json({ error: "El usuario no tiene 2FA" });
      // Antigüedad del último código = TTL - (expira - ahora). Si < 30s, todavía no se puede reenviar.
      if (user.codigo_2fa_expira) {
        const antiguedadMs = (CODIGO_2FA_TTL_MIN * 60 * 1000) - (new Date(user.codigo_2fa_expira).getTime() - Date.now());
        if (antiguedadMs < REENVIO_2FA_MIN_MS) return res.status(429).json({ error: "Esperá unos segundos antes de reenviar." });
      }
      const envio = await generarYEnviarCodigo2FA(user);
      if (!envio.ok) return res.status(503).json({ error: "No pudimos reenviar el código. Contactá al administrador." });
      res.json({ ok: true });
    } catch (err) {
      console.error("Error /api/login/2fa/reenviar:", err.message);
      res.status(500).json({ error: "Error en el servidor" });
    }
  });

  // Acceso de EMERGENCIA (modo solo-lectura) cuando el mail está caído. Requiere el
  // emergencyChallengeToken que devuelve /api/login al fallar el envío del código.
  app.post("/api/login/emergencia", async (req, res) => {
    try {
      const { emergencyChallengeToken } = req.body;
      if (!emergencyChallengeToken) return res.status(400).json({ error: "Falta el token de emergencia" });
      let payload;
      try { payload = jwt.verify(emergencyChallengeToken, JWT_SECRET); } catch { return res.status(401).json({ error: "El acceso de emergencia venció. Ingresá de nuevo." }); }
      if (!payload.emergencyPending || !payload.userId) return res.status(401).json({ error: "Token de emergencia inválido" });
      const { rows } = await pool.query("SELECT * FROM usuarios WHERE id=$1 AND activo=true", [payload.userId]);
      const user = rows[0];
      if (!user) return res.status(401).json({ error: "Usuario no encontrado o inactivo" });
      // Token de sesión ESPECIAL marcado modoLectura:true (el gate global lo restringe a los GET del panel).
      const token = jwt.sign(
        { id: user.id, username: user.username, rol: user.rol, nombre_completo: user.nombre_completo, modoLectura: true },
        JWT_SECRET,
        { expiresIn: MODO_LECTURA_EXPIRES_IN }
      );
      res.json({
        token,
        user: { id: user.id, username: user.username, nombre_completo: user.nombre_completo, rol: user.rol, modoLectura: true }
      });
    } catch (err) {
      console.error("Error /api/login/emergencia:", err.message);
      res.status(500).json({ error: "Error en el servidor" });
    }
  });

  // Endpoints de testing del 2FA (desde el ABM, sin tocar el login). Operan sobre el usuario logueado.
  app.post("/api/2fa/test-enviar", requireAuth, async (req, res) => {
    try {
      const { rows } = await pool.query("SELECT id, nombre_completo, email_2fa FROM usuarios WHERE id=$1", [req.user.id]);
      const usuario = rows[0];
      if (!usuario) return res.status(404).json({ error: "Usuario no encontrado" });
      if (!usuario.email_2fa) return res.status(400).json({ error: "Tu usuario no tiene email 2FA configurado" });
      const r = await generarYEnviarCodigo2FA(usuario);
      if (!r.ok) return res.status(500).json({ error: r.error });
      res.json({ ok: true, enviadoA: usuario.email_2fa });
    } catch (err) { console.error("Error /api/2fa/test-enviar:", err.message); res.status(500).json({ error: "Error enviando código 2FA" }); }
  });
  app.post("/api/2fa/test-verificar", requireAuth, async (req, res) => {
    try {
      const valido = await verificarCodigo2FA({ id: req.user.id }, req.body?.codigo);
      res.json({ valido: !!valido });
    } catch (err) { console.error("Error /api/2fa/test-verificar:", err.message); res.status(500).json({ error: "Error verificando código 2FA" }); }
  });

  app.get("/api/me", requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  app.post("/api/cambiar-password", requireAuth, async (req, res) => {
    try {
      const { passwordActual, passwordNuevo } = req.body;
      if (!passwordActual || !passwordNuevo) return res.status(400).json({ error: "Faltan campos" });
      if (passwordNuevo.length < 4) return res.status(400).json({ error: "La nueva contraseña es muy corta" });

      const { rows } = await pool.query("SELECT password_hash FROM usuarios WHERE id = $1", [req.user.id]);
      if (rows.length === 0) return res.status(404).json({ error: "Usuario no encontrado" });

      const valido = await bcrypt.compare(passwordActual, rows[0].password_hash);
      if (!valido) return res.status(401).json({ error: "Contraseña actual incorrecta" });

      const nuevoHash = await bcrypt.hash(passwordNuevo, 10);
      await pool.query("UPDATE usuarios SET password_hash = $1, updated_at = NOW() WHERE id = $2", [nuevoHash, req.user.id]);
      res.json({ ok: true });
    } catch (err) {
      console.error("Error /api/cambiar-password:", err.message);
      res.status(500).json({ error: "Error en el servidor" });
    }
  });

  // Solo un SUPERADMIN crea, edita o asigna los roles admin y superadmin, y edita o borra a un admin o superadmin.
  // Un admin crea, edita y borra los demás roles. (El x-admin-secret entra como admin: mismas reglas.)
  const ROLES_PROTEGIDOS = ["admin", "superadmin"];
  const esSuperadmin = (req) => req.user?.rol === "superadmin";
  async function rolDeUsuario(id) {
    const { rows } = await pool.query("SELECT rol FROM usuarios WHERE id = $1", [id]);
    return rows[0]?.rol ?? null;
  }

  app.get("/api/usuarios", requireAdmin, async (req, res) => {
    try {
      const { rows } = await pool.query(
        "SELECT id, username, nombre_completo, rol, activo, email_2fa, created_at FROM usuarios ORDER BY rol, nombre_completo"
      );
      res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/usuarios", requireAdmin, async (req, res) => {
    try {
      const { username, password, nombre_completo, rol, email_2fa } = req.body;
      if (!username || !password || !nombre_completo || !rol) return res.status(400).json({ error: "Faltan campos" });
      if (!ROLES_VALIDOS.includes(rol)) return res.status(400).json({ error: "Rol inválido" });
      if (ROLES_PROTEGIDOS.includes(rol) && !esSuperadmin(req)) return res.status(403).json({ error: "Solo un superadmin puede crear usuarios admin o superadmin." });
      if (password.length < 4) return res.status(400).json({ error: "La contraseña es muy corta" });
      const email2fa = (email_2fa && String(email_2fa).trim()) ? String(email_2fa).trim() : null;
      if (email2fa && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email2fa)) return res.status(400).json({ error: "Email 2FA inválido" });

      const hash = await bcrypt.hash(password, 10);
      const { rows } = await pool.query(
        `INSERT INTO usuarios (username, password_hash, nombre_completo, rol, email_2fa)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, username, nombre_completo, rol, activo, email_2fa`,
        [String(username).toLowerCase().trim(), hash, nombre_completo, rol, email2fa]
      );
      res.json(rows[0]);
    } catch (err) {
      if (err.code === "23505") return res.status(409).json({ error: "Ese username ya existe" });
      res.status(500).json({ error: err.message });
    }
  });

  app.patch("/api/usuarios/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { nombre_completo, rol, activo, password, email_2fa } = req.body;
      if (!esSuperadmin(req)) {
        const rolActual = await rolDeUsuario(id);
        if (rolActual === null) return res.status(404).json({ error: "Usuario no encontrado" });
        if (ROLES_PROTEGIDOS.includes(rolActual)) return res.status(403).json({ error: "Solo un superadmin puede editar a un admin o superadmin." });
        if (rol !== undefined && ROLES_PROTEGIDOS.includes(rol)) return res.status(403).json({ error: "Solo un superadmin puede asignar el rol admin o superadmin." });
      }

      const updates = [];
      const valores = [];
      let i = 1;

      if (nombre_completo !== undefined) { updates.push(`nombre_completo = $${i++}`); valores.push(nombre_completo); }
      if (rol !== undefined) {
        if (!ROLES_VALIDOS.includes(rol)) return res.status(400).json({ error: "Rol inválido" });
        updates.push(`rol = $${i++}`); valores.push(rol);
      }
      if (activo !== undefined) { updates.push(`activo = $${i++}`); valores.push(activo); }
      if (password) {
        if (password.length < 4) return res.status(400).json({ error: "La contraseña es muy corta" });
        const hash = await bcrypt.hash(password, 10);
        updates.push(`password_hash = $${i++}`); valores.push(hash);
      }
      if (email_2fa !== undefined) {
        const email2fa = (email_2fa && String(email_2fa).trim()) ? String(email_2fa).trim() : null;
        if (email2fa && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email2fa)) return res.status(400).json({ error: "Email 2FA inválido" });
        updates.push(`email_2fa = $${i++}`); valores.push(email2fa);
      }

      if (updates.length === 0) return res.status(400).json({ error: "Nada para actualizar" });

      updates.push(`updated_at = NOW()`);
      valores.push(id);

      const sql = `UPDATE usuarios SET ${updates.join(", ")} WHERE id = $${i}
                   RETURNING id, username, nombre_completo, rol, activo, email_2fa`;
      const { rows } = await pool.query(sql, valores);

      if (rows.length === 0) return res.status(404).json({ error: "Usuario no encontrado" });
      res.json(rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.delete("/api/usuarios/:id", requireAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      if (Number(id) === req.user.id) return res.status(400).json({ error: "No podés eliminarte a vos mismo" });
      if (!esSuperadmin(req) && ROLES_PROTEGIDOS.includes(await rolDeUsuario(id))) return res.status(403).json({ error: "Solo un superadmin puede borrar a un admin o superadmin." });
      const { rows } = await pool.query("DELETE FROM usuarios WHERE id = $1 RETURNING id", [id]);
      if (rows.length === 0) return res.status(404).json({ error: "Usuario no encontrado" });
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  return { requireAuth, requireAdmin, requireRole, requireAdminOCrm };
}