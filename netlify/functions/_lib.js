const crypto = require("crypto");

let cached = { token: null, exp: 0 };

function settings() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT;
  const password = process.env.PANEL_PASSWORD;
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;
  // GOOGLE_SERVICE_ACCOUNT sigue haciendo falta (Calendar, ver sincronizarCalendario
  // en sync.js): los datos en si ya no viven en una planilla, viven en Supabase.
  if (!raw || !password || !supabaseUrl || !supabaseKey) return null;
  try {
    const text = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const sa = JSON.parse(text);
    if (!sa.client_email || !sa.private_key) return null;
    return {
      sa, password, supabaseUrl, supabaseKey, calendarId: process.env.GOOGLE_CALENDAR_ID || "", calendarId2: process.env.GOOGLE_CALENDAR_ID_2 || "", secret: process.env.PANEL_SECRET || sa.private_key.slice(-200),
      igToken: process.env.IG_ACCESS_TOKEN || "", igId: process.env.IG_BUSINESS_ID || "", igAppSecret: process.env.IG_APP_SECRET || "", igVerifyToken: process.env.IG_VERIFY_TOKEN || "",
      evolutionUrl: process.env.EVOLUTION_URL || "", evolutionApiKey: process.env.EVOLUTION_API_KEY || "", evolutionInstancia: process.env.RDETAIL_EVOLUTION_INSTANCIA || "rdetail"
    };
  } catch (e) { return null; }
}

const b64u = (v) => Buffer.from(v).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cached.token && cached.exp - 60 > now) return cached.token;
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  // "calendar" (lectura/escritura) y no "calendar.readonly": sync.js crea el
  // evento del turno nuevo en Google Calendar ademas de guardarlo en la hoja.
  const body = b64u(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/calendar", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const sig = crypto.createSign("RSA-SHA256").update(head + "." + body).sign(sa.private_key);
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: head + "." + body + "." + b64u(sig) })
  });
  if (!res.ok) throw new Error("google_auth_" + res.status);
  const j = await res.json();
  cached = { token: j.access_token, exp: now + (j.expires_in || 3600) };
  return cached.token;
}

// Reintenta un par de veces con una pausa corta si Google devuelve 429 (cuota)
// o un 5xx: suele ser un bache de un segundo, sobre todo cuando se abre a las
// 9 y varios clientes en cola pegan a la planilla casi juntos (ver
// pendientes.js del bot) -antes, el primer bache tiraba abajo TODO el
// request (sync.js lo devolvía como sheet_unavailable), aunque el cliente
// solo escribió "Hola".
async function google(s, url, options, intentos) {
  intentos = intentos || 0;
  const token = await accessToken(s.sa);
  let res;
  try {
    res = await fetch(url, { ...options, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } });
  } catch (e) {
    // Un fetch que explota (timeout, conexion cortada) no pasa por el "if
    // (!res.ok)" de abajo -nunca hubo respuesta-, asi que sin esto el
    // reintento de 429/5xx no servia contra este tipo de bache (visto en
    // produccion: siguio tirando sheet_unavailable con el reintento ya
    // puesto).
    if (intentos < 2) {
      await new Promise((r) => setTimeout(r, 600 * (intentos + 1)));
      return google(s, url, options, intentos + 1);
    }
    throw new Error("google_red_" + (e && e.message || e));
  }
  if (!res.ok) {
    if ((res.status === 429 || res.status >= 500) && intentos < 2) {
      await new Promise((r) => setTimeout(r, 600 * (intentos + 1)));
      return google(s, url, options, intentos + 1);
    }
    throw new Error("google_" + res.status);
  }
  if (res.status === 204) return {};
  return res.json();
}

// sesión: token firmado que dura 90 días
function sign(s) {
  const payload = b64u(JSON.stringify({ exp: Date.now() + 90 * 86400000 }));
  return payload + "." + b64u(crypto.createHmac("sha256", s.secret).update(payload).digest());
}
function verify(s, header) {
  const t = String(header || "").replace(/^Bearer\s+/i, "");
  const [p, sig] = t.split(".");
  if (!p || !sig) return false;
  const ok = b64u(crypto.createHmac("sha256", s.secret).update(p).digest());
  if (ok.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(ok), Buffer.from(sig))) return false;
  try { return JSON.parse(Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString()).exp > Date.now(); } catch (e) { return false; }
}
function samePassword(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
const json = (status, body) => ({ statusCode: status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body) });

// ---- Supabase: reemplaza la planilla como backend de datos (una fila por
// registro: coleccion | id | json | modificado, misma forma que tenia la
// planilla para no tener que tocar sincronizarCalendario). Calendar sigue
// siendo Google (ver google() arriba), esto es solo para los datos.
const SUPA_TABLE = "datos";
async function supa(s, path, options, intentos) {
  intentos = intentos || 0;
  let res;
  try {
    res = await fetch(s.supabaseUrl + "/rest/v1/" + path, {
      ...options,
      headers: Object.assign({ apikey: s.supabaseKey, Authorization: "Bearer " + s.supabaseKey, "Content-Type": "application/json" }, options && options.headers),
    });
  } catch (e) {
    if (intentos < 2) { await new Promise((r) => setTimeout(r, 600 * (intentos + 1))); return supa(s, path, options, intentos + 1); }
    throw new Error("supabase_red_" + (e && e.message || e));
  }
  if (!res.ok) {
    if ((res.status === 429 || res.status >= 500) && intentos < 2) { await new Promise((r) => setTimeout(r, 600 * (intentos + 1))); return supa(s, path, options, intentos + 1); }
    const t = await res.text().catch(() => "");
    throw new Error("supabase_" + res.status + (t ? ":" + t.slice(0, 200) : ""));
  }
  // "return=minimal" devuelve 200/201 con el cuerpo vacio (no 204): sin esto
  // res.json() explota con "Unexpected end of JSON input".
  const t = await res.text();
  if (!t) return null;
  try { return JSON.parse(t); } catch (e) { return null; }
}
// Misma forma que daba sheetRows(): encabezado fantasma en el indice 0 y
// despues [coleccion, id, json-en-texto, modificado] por fila. Pagina de a
// 1000 (el limite por request de PostgREST/Supabase) hasta traer todo: sin
// esto, pasadas las primeras ~1000 filas el panel y el bot ven la base
// cortada a la mitad sin ningun error que lo avise.
async function sheetRows(s) {
  const rows = [["coleccion", "id", "datos", "modificado"]];
  const PAGINA = 1000;
  let desde = 0;
  while (true) {
    const data = await supa(s, SUPA_TABLE + "?select=coleccion,id,datos,modificado&order=coleccion.asc,id.asc&limit=" + PAGINA + "&offset=" + desde, { method: "GET" });
    (data || []).forEach((r) => rows.push([r.coleccion, r.id, JSON.stringify(r.datos), r.modificado]));
    if (!data || data.length < PAGINA) break;
    desde += PAGINA;
  }
  return rows;
}
// aplica una lista de ops {c,id,d} (d=null borra) y devuelve los datos agrupados por colección
async function sheetApply(s, cols, ops, rows) {
  const porClave = {};
  for (const op of ops) {
    if (!op || !cols.includes(op.c) || typeof op.id !== "string" || !op.id || op.id.length > 120) continue;
    porClave[op.c + "|" + op.id] = op; // si se repite en el mismo lote, la ultima gana
  }
  const subir = [], borrar = [];
  Object.values(porClave).forEach((op) => {
    if (op.d === null) borrar.push(op);
    else subir.push({ coleccion: op.c, id: op.id, datos: op.d, modificado: new Date().toISOString() });
  });
  if (subir.length) await supa(s, SUPA_TABLE, { method: "POST", body: JSON.stringify(subir), headers: { Prefer: "resolution=merge-duplicates,return=minimal" } });
  for (const op of borrar) {
    await supa(s, SUPA_TABLE + "?coleccion=eq." + encodeURIComponent(op.c) + "&id=eq." + encodeURIComponent(op.id), { method: "DELETE", headers: { Prefer: "return=minimal" } });
  }
  const nuevas = await sheetRows(s);
  const data = {};
  cols.forEach((c) => (data[c] = []));
  nuevas.forEach((r, i) => {
    if (i === 0 || !r[0] || !r[1] || !data[r[0]]) return;
    try { data[r[0]].push(JSON.parse(r[2])); } catch (e) {}
  });
  return { data, rows: nuevas };
}

module.exports = { settings, google, sign, verify, samePassword, json, sheetRows, sheetApply };
