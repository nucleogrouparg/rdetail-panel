// Guarda y devuelve todos los datos del panel en una planilla de Google (hoja "datos").
// Cada fila: colección | id | JSON del registro | última modificación
const { settings, verify, json, sheetApply, sheetRows, google } = require("./_lib");

// wa_propuestas, alertas_sistema, turnos_nucleo_bridge y movimientos_nucleo_bridge
// las agrego el bot de RDETAIL (rdetail-bot) desde la migracion a
// nucleo-os-detailing: sin estar en esta lista, sheetApply (ver _lib.js)
// descarta en silencio cualquier op contra ellas -ni guarda ni las devuelve
// en el proximo sync- asi que "corregir"/"cancelar"/"borrar" citando un
// turno/ingreso/gasto de nucleo, y el macheo de pagos sin citar, nunca
// encontraban nada (sin ningun error visible: sync.js siempre contesta 200).
const COLS = ["clients", "turnos", "ingresos", "gastos", "follow", "ig_conversations", "ig_messages", "ig_comments", "wa_conversations", "wa_messages", "wa_pendientes", "precios", "wa_propuestas", "alertas_sistema", "turnos_nucleo_bridge", "movimientos_nucleo_bridge"];

function recordFrom(rows, col, id) {
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (r[0] === col && r[1] === id) { try { return JSON.parse(r[2]); } catch (e) { return null; } }
  }
  return null;
}

const money = (n) => "$" + new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 }).format(Math.round(Number(n) || 0));
const ars = (i) => (i && i.cur === "USD" ? Math.round((Number(i.amount) || 0) * (Number(i.fx) || 0)) : Math.round(Number(i && i.amount) || 0));

// Ingresos vinculados a un turno: los que ya estaban guardados (rows) MAS los
// que estan por guardarse en esta misma tanda de ops (una seña recien cobrada
// todavia no esta en rows cuando se arma el evento de calendario en el mismo
// request que la crea).
function ingresosDe(rows, ops, tid) {
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (r[0] !== "ingresos") continue;
    try { const ing = JSON.parse(r[2]); if (ing && ing.tid === tid) out.push(ing); } catch (e) { /* fila rota, se ignora */ }
  }
  for (const op of ops) { if (op && op.c === "ingresos" && op.d && op.d.tid === tid) out.push(op.d); }
  return out;
}

function eventoBody(t, cli, rows, ops) {
  const nombre = (cli && cli.name) || "Cliente";
  const [hh, mm] = String(t.time || "09:00").split(":");
  const hhFin = String((parseInt(hh, 10) + 1) % 24).padStart(2, "0");
  const ings = ingresosDe(rows, ops, t.id);
  const pagado = ings.reduce((s, i) => s + ars(i), 0);
  const sena = ings.filter((i) => i.tipo === "sena").reduce((s, i) => s + ars(i), 0);
  const tot = (t.total !== undefined && t.total !== null && t.total !== "") ? Math.round(Number(t.total)) : null;
  let desc = "Cliente: " + nombre + "\nServicio: " + (t.service || "") + "\nVehículo: " + (t.veh === "camioneta" ? "Camioneta" : "Auto") + (cli && cli.phone ? "\nTeléfono: " + cli.phone : "");
  if (t.nota) desc += "\n\nNotas: " + t.nota;
  if (tot !== null) {
    desc += "\n\nTotal: " + money(tot);
    if (sena > 0) desc += "\nSeña pagada: " + money(sena);
    if (pagado - sena > 0) desc += "\nResto pagado: " + money(pagado - sena);
    const falta = Math.max(0, tot - pagado);
    desc += "\n" + (falta > 0 ? "Falta cobrar: " + money(falta) : "Pagado completo");
  } else if (pagado > 0) {
    desc += "\n\nCobrado: " + money(pagado) + " (sin precio fijo cargado)";
  }
  return {
    summary: (t.estado === "pend" ? "SEÑA PENDIENTE: " : "") + nombre + " · " + (t.service || "Turno"),
    description: desc,
    start: { dateTime: t.date + "T" + hh + ":" + mm + ":00", timeZone: "America/Argentina/Buenos_Aires" },
    end: { dateTime: t.date + "T" + hhFin + ":" + mm + ":00", timeZone: "America/Argentina/Buenos_Aires" },
  };
}

// Mantiene en Google Calendar un espejo de los turnos que carga el bot o el
// panel: crea el evento la primera vez, y lo ACTUALIZA en cada escritura
// posterior -fecha, servicio, "seña pendiente" → confirmada, cuanto se cobro-
// asi no queda una version vieja mostrada para siempre apenas cambia algo.
// Tambien dispara la actualizacion cuando lo que llega es un INGRESO
// vinculado a un turno (una seña o un saldo), aunque el turno en si no
// cambie de estado. No toca los turnos que vienen de una entrada hecha A
// MANO en Google Calendar (nota "Del calendario de Google..."): esos los
// escribio el dueño con sus propias palabras, no son nuestros para pisarlos.
// Si algo falla -sin permiso de edicion todavia, el evento se borro del lado
// de Calendar, etc- el turno/ingreso se guarda igual en la planilla.
async function sincronizarCalendario(s, ops, rows) {
  if (!s.calendarId) return;
  const existentes = {};
  for (let i = 1; i < rows.length; i++) { const r = rows[i]; if (r[0] && r[1]) existentes[r[0] + "|" + r[1]] = true; }

  const porTurno = {}; // id de turno -> el registro a usar para armar el evento
  for (const op of ops) {
    if (!op || !op.d) continue;
    if (op.c === "turnos") porTurno[op.id] = op.d;
    else if (op.c === "ingresos" && op.d.tid && !(op.d.tid in porTurno)) {
      const t = recordFrom(rows, "turnos", op.d.tid);
      if (t) porTurno[op.d.tid] = t;
    }
  }

  for (const tid of Object.keys(porTurno)) {
    const t = porTurno[tid], esNuevo = !existentes["turnos|" + tid];
    const viejo = esNuevo ? null : recordFrom(rows, "turnos", tid);
    if (!esNuevo && viejo && String(viejo.nota || "").indexOf("Del calendario de Google") === 0) continue;
    const eid = t.eid || (viejo && viejo.eid) || "";
    if (esNuevo && eid) continue; // vino de "Traer turnos de la web": ya tiene su evento
    const cli = recordFrom(rows, "clients", t.cid);
    try {
      if (eid && t.estado === "canc") {
        // Un turno cancelado no tiene que seguir mostrandose como si nada en
        // el calendario: se borra el evento en vez de solo parchear la nota.
        await google(s, "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(s.calendarId) + "/events/" + encodeURIComponent(eid), { method: "DELETE" });
      } else if (eid) {
        await google(s, "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(s.calendarId) + "/events/" + encodeURIComponent(eid), { method: "PATCH", body: JSON.stringify(eventoBody(t, cli, rows, ops)) });
        if (!t.eid) t.eid = eid;
      } else if (esNuevo && t.estado !== "canc") {
        const ev = await google(s, "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(s.calendarId) + "/events", { method: "POST", body: JSON.stringify(eventoBody(t, cli, rows, ops)) });
        if (ev && ev.id) t.eid = ev.id;
      }
    } catch (e) { /* sin permiso de edicion todavia, u otro problema: no corta el guardado */ }
  }
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "method" });
  const s = settings();
  if (!s) return json(503, { error: "not_configured" });
  if (!verify(s, event.headers.authorization || event.headers.Authorization)) return json(401, { error: "auth" });
  let p;
  try { p = JSON.parse(event.body || "{}"); } catch (e) { return json(400, { error: "bad_json" }); }
  const ops = Array.isArray(p.ops) ? p.ops.slice(0, 500) : [];
  try {
    const rows = await sheetRows(s);
    await sincronizarCalendario(s, ops, rows);
    const { data } = await sheetApply(s, COLS, ops, rows);
    return json(200, { ok: true, data });
  } catch (e) {
    return json(502, { error: "sheet_unavailable", detail: String(e.message || e) });
  }
};
