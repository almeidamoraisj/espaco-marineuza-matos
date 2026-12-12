import { createServer } from "node:http";
import { randomUUID, createHmac, scryptSync, timingSafeEqual } from "node:crypto";
import { createReadStream, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { setupPush } from "./push.mjs";

// Agenda única: mesmo SQLite da landing page, sem dependências externas.
const services = [
  "Cílios e sobrancelhas",
  "Massagem modeladora",
  "Drenagem linfática",
  "Depilação feminina",
  "Depilação masculina",
];
const settings = JSON.parse(readFileSync(new URL("./duracoes.json", import.meta.url), "utf8"));
const volumePath = process.env.RAILWAY_VOLUME_MOUNT_PATH;
if (process.env.RAILWAY_ENVIRONMENT_ID && !volumePath) {
  throw new Error("Anexe um volume persistente ao serviço antes de iniciar a agenda.");
}
const databasePath = volumePath ? join(volumePath, "agenda.sqlite") : new URL("./agenda.sqlite", import.meta.url);
const database = new DatabaseSync(databasePath);

// Backup consistente da versão original, criado antes de modificar a estrutura.
if (volumePath) {
  const savedPath = join(volumePath, "agenda-pre-admin-2026-12-11.sqlite");
  if (!existsSync(savedPath)) await backup(database, savedPath);
  const saved = new DatabaseSync(savedPath, { readOnly: true });
  try {
    if (saved.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") {
      throw new Error("Backup SQLite inválido");
    }
    const count = saved.prepare("SELECT COUNT(*) AS total FROM reservations").get().total;
    console.log("Backup da agenda validado: " + savedPath + "; registros: " + count);
  } finally {
    saved.close();
  }
}

database.exec("PRAGMA busy_timeout = 5000");
database.exec("CREATE TABLE IF NOT EXISTS reservations (code TEXT PRIMARY KEY, day TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, expires INTEGER)");
// Migração não destrutiva: as reservas anteriores continuam válidas.
const existing = new Set(database.prepare("PRAGMA table_info(reservations)").all().map((column) => column.name));
for (const column of ["client_name", "phone", "service"]) {
  if (!existing.has(column)) database.exec("ALTER TABLE reservations ADD COLUMN " + column + " TEXT");
}

const push = setupPush(database);
const conflicts = database.prepare(
  "SELECT 1 FROM reservations WHERE day = ? AND start < ? AND end > ? AND (expires IS NULL OR expires > ?) LIMIT 1"
);
const save = database.prepare(
  "INSERT INTO reservations (code,day,start,end,expires,client_name,phone,service) VALUES (?,?,?,?,?,?,?,?)"
);
const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Cuiaba", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
function studioNow(now = new Date()) {
  return Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]));
}
function validDay(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const d = new Date(day + "T12:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day;
}
function durationFor(service) {
  const duration = services.includes(service) ? settings[service] : null;
  return Number.isInteger(duration) && duration > 0 && duration <= 600 ? duration : null;
}
export function getSlots(day, duration, now) {
  const parts = studioNow(now);
  const today = parts.year + "-" + parts.month + "-" + parts.day;
  if (!validDay(day) || day < today) return [];
  const weekday = new Date(day + "T12:00:00Z").getUTCDay();
  if (weekday === 0) return [];
  const opening = weekday === 6 ? 8 * 60 : 14 * 60;
  const closing = weekday === 6 ? 18 * 60 : 21 * 60;
  const elapsed = day === today ? Number(parts.hour) * 60 + Number(parts.minute) : -1;
  const slots = [];
  for (let start = opening; start + duration <= closing; start += 30) {
    if (start > elapsed && !conflicts.get(day, start + duration, start, now.getTime())) slots.push(start);
  }
  return slots;
}
function transact(fn) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}
function reserve(day, start, duration, name, phone, service, confirmed = false) {
  return transact(() => {
    const now = new Date();
    if (!getSlots(day, duration, now).includes(start)) return null;
    const code = randomUUID().slice(0, 8).toUpperCase();
    save.run(code, day, start, start + duration, confirmed ? null : now.getTime() + 20 * 60_000, name, phone, service);
    return code;
  });
}
export function hold(day, start, duration) {
  return reserve(day, start, duration, null, null, null);
}
function json(response, status, payload, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", ...headers
  });
  response.end(JSON.stringify(payload));
}
function serve(response, filename, contentType) {
  response.writeHead(200, {
    "Content-Type": contentType, "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin"
  });
  createReadStream(new URL("./dist/" + filename, import.meta.url)).pipe(response);
}
async function readJSON(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > 4096) return null;
  }
  try { return JSON.parse(body); } catch { return null; }
}
function cleanClient(data) {
  const name = typeof data?.name === "string" ? data.name.trim().replace(/\s+/g, " ") : "";
  const phone = typeof data?.phone === "string" ? data.phone.replace(/\D/g, "") : "";
  return name.length >= 2 && name.length <= 100 && phone.length >= 10 && phone.length <= 13
    ? { name, phone } : null;
}

// Acesso a uma única proprietária, com senha derivada (não há senha no GitHub).
const secret = process.env.ADMIN_SESSION_SECRET ?? "";
const passwordHash = process.env.ADMIN_PASSWORD_HASH ?? "";
const attempts = new Map();
function configured() {
  return /^[a-f0-9]{64}$/.test(secret) && /^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$/.test(passwordHash);
}
function passwordMatches(value) {
  if (!configured() || typeof value !== "string" || value.length > 256) return false;
  const [, saltHex, hashHex] = passwordHash.split(":");
  const actual = scryptSync(value, Buffer.from(saltHex, "hex"), 32);
  return timingSafeEqual(actual, Buffer.from(hashHex, "hex"));
}
function signature(value) {
  return createHmac("sha256", Buffer.from(secret, "hex")).update(value).digest("hex");
}
function isAdmin(request) {
  if (!configured()) return false;
  const value = (request.headers.cookie || "").split(";").map((x) => x.trim()).find((x) => x.startsWith("mm_session="));
  if (!value) return false;
  const [expiry, mac] = value.slice("mm_session=".length).split(".");
  if (!/^\d{13}$/.test(expiry || "") || !/^[a-f0-9]{64}$/.test(mac || "") || Number(expiry) < Date.now()) return false;
  return timingSafeEqual(Buffer.from(signature(expiry), "hex"), Buffer.from(mac, "hex"));
}
function adminCookie(expiry) {
  const value = expiry ? expiry + "." + signature(expiry) : "";
  return "mm_session=" + value + "; Path=/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=" + (expiry ? 60 * 60 * 24 * 7 : 0);
}
function sameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === request.headers.host; } catch { return false; }
}

const files = {
  "/admin/manifest.webmanifest": ["admin.webmanifest", "application/manifest+json"],
  "/admin/sw.js": ["admin-sw.js", "text/javascript; charset=utf-8"],
  "/admin/push.js": ["admin-push.js", "text/javascript; charset=utf-8"],
  "/admin/icon.svg": ["admin-icon.svg", "image/svg+xml"],
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/agendamento.js": ["agendamento.js", "text/javascript; charset=utf-8"],
  "/logo-marineuza-matos.png": ["logo-marineuza-matos.png", "image/png"],
  "/icone-192.png": ["icone-192.png", "image/png"],
  "/icone-512.png": ["icone-512.png", "image/png"],
  "/icone-transparente-192.png": ["icone-transparente-192.png", "image/png"],
  "/icone-transparente-512.png": ["icone-transparente-512.png", "image/png"],
  "/icone-maskable-192.png": ["icone-maskable-192.png", "image/png"],
  "/icone-maskable-512.png": ["icone-maskable-512.png", "image/png"],
  "/ritual.jpg": ["ritual.jpg", "image/jpeg"],
  "/olhar.jpg": ["olhar.jpg", "image/jpeg"],
  "/drenagem.jpg": ["drenagem.jpg", "image/jpeg"],
  "/depilacao.jpg": ["depilacao.jpg", "image/jpeg"],
};

async function handle(request, response) {
  const url = new URL(request.url, "http://localhost");
  const { pathname, searchParams } = url;

  if (pathname === "/health" && request.method === "GET") {
    database.prepare("SELECT 1").get();
    return json(response, 200, { ok: true });
  }
  if (pathname === "/admin" && request.method === "GET") { response.writeHead(302, {Location:"/admin/", "Cache-Control":"no-store"}); return response.end(); }
  if (pathname === "/admin/") {
    return request.method === "GET" ? serve(response, "admin.html", "text/html; charset=utf-8") : json(response, 405, {});
  }

  if (pathname.startsWith("/admin/api/")) {
    if (request.method === "POST" && !sameOrigin(request)) return json(response, 403, {});
    if (pathname === "/admin/api/login" && request.method === "POST") {
      if (!configured()) return json(response, 503, { error: "Acesso ainda não configurado." });
      const ip = request.socket.remoteAddress || "unknown";
      const prev = attempts.get(ip);
      if (prev && prev.until > Date.now() && prev.count >= 8) return json(response, 429, { error: "Muitas tentativas. Aguarde 15 minutos." });
      const data = await readJSON(request);
      if (!passwordMatches(data?.password)) {
        const count = prev && prev.until > Date.now() ? prev.count + 1 : 1;
        attempts.set(ip, { count, until: Date.now() + 15 * 60_000 });
        return json(response, 401, { error: "Senha incorreta." });
      }
      attempts.delete(ip);
      const expiry = String(Date.now() + 7 * 24 * 60 * 60_000);
      return json(response, 200, { ok: true }, { "Set-Cookie": adminCookie(expiry) });
    }
    if (!isAdmin(request)) return json(response, 401, { error: "Faça login para continuar." });
    if(pathname==="/admin/api/push/key" && request.method==="GET")return json(response,200,{key:push.key});
    if(pathname==="/admin/api/push/subscribe" && request.method==="POST"){const s=await readJSON(request);if(!push.valid(s))return json(response,400,{error:"Dispositivo incompatível"});push.subscribe(s);return json(response,200,{ok:true})}
    if(pathname==="/admin/api/push/remove" && request.method==="POST"){const s=await readJSON(request);push.remove(typeof s?.endpoint==="string"?s.endpoint:"");return json(response,200,{ok:true})}
    if(pathname==="/admin/api/push/schedule" && request.method==="POST"){const s=await readJSON(request);if(!push.valid(s))return json(response,400,{error:"Dispositivo incompatível"});push.schedule(s);return json(response,200,{ok:true})}
    if(pathname==="/admin/api/push/test" && request.method==="POST"){const s=await readJSON(request);if(!push.valid(s))return json(response,400,{});const ok=await push.test(s,{title:"Marineuza Matos",body:"Notificação de teste recebida!",tag:"test"});return json(response,ok?200:502,{ok,error:ok?undefined:"Não foi possível enviar a notificação"})}
    if (pathname === "/admin/api/me" && request.method === "GET") return json(response, 200, { ok: true });
    if (pathname === "/admin/api/logout" && request.method === "POST") {
      return json(response, 200, { ok: true }, { "Set-Cookie": adminCookie(null) });
    }
    if (pathname === "/admin/api/reservas" && request.method === "GET") {
      const day = searchParams.get("data");
      if (!validDay(day)) return json(response, 400, {});
      const rows = database.prepare(
        "SELECT code,day,start,end,expires,client_name AS name,phone,service FROM reservations WHERE day = ? AND (expires IS NULL OR expires > ?) ORDER BY start"
      ).all(day, Date.now());
      return json(response, 200, { reservations: rows.map((r) => ({ ...r, status: r.expires === null ? "Confirmado" : "Pendente" })) });
    }
    if (pathname === "/admin/api/confirmar" && request.method === "POST") {
      const data = await readJSON(request);
      const result = database.prepare("UPDATE reservations SET expires = NULL WHERE code = ? AND expires > ?")
        .run(typeof data?.code === "string" ? data.code : "", Date.now());
      return result.changes ? json(response, 200, { ok: true }) : json(response, 409, { error: "Reserva expirada ou não encontrada." });
    }
    if (pathname === "/admin/api/cancelar" && request.method === "POST") {
      const data = await readJSON(request);
      const result = database.prepare("DELETE FROM reservations WHERE code = ?")
        .run(typeof data?.code === "string" ? data.code : "");
      return result.changes ? json(response, 200, { ok: true }) : json(response, 404, { error: "Reserva não encontrada." });
    }
    if (pathname === "/admin/api/reservas" && request.method === "POST") {
      const data = await readJSON(request);
      const client = cleanClient(data);
      const duration = durationFor(data?.service);
      if (!client || !duration || !validDay(data?.day) || !Number.isInteger(data?.start)) return json(response, 400, { error: "Confira os dados." });
      const code = reserve(data.day, data.start, duration, client.name, client.phone, data.service, true);
      return code ? json(response, 201, { code }) : json(response, 409, { error: "Horário indisponível." });
    }
    return json(response, 404, {});
  }

  if (pathname === "/api/horarios" && request.method === "GET") {
    const service = searchParams.get("servico");
    const duration = durationFor(service);
    if (!duration) return json(response, 503, { error: "Consulte este serviço diretamente com o estúdio pelo WhatsApp." });
    return json(response, 200, { slots: getSlots(searchParams.get("data"), duration, new Date()) });
  }
  if (pathname === "/api/pedidos" && request.method === "POST") {
    const data = await readJSON(request);
    const client = cleanClient(data);
    const duration = durationFor(data?.service);
    if (!client || !duration || !validDay(data?.day) || !Number.isInteger(data?.start)) {
      return json(response, 400, { error: "Informe nome, WhatsApp, serviço, data e horário." });
    }
    const code = reserve(data.day, data.start, duration, client.name, client.phone, data.service);
    return code ? json(response, 201, { code }) : json(response, 409, { error: "Horário indisponível." });
  }

  const file = Object.hasOwn(files, pathname) && files[pathname];
  if (!file || request.method !== "GET") return json(response, 404, {});
  return serve(response, file[0], file[1]);
}

if (import.meta.main) {
  const [command, code] = process.argv.slice(2);
  if (command === "confirmar") {
    const result = database.prepare("UPDATE reservations SET expires = NULL WHERE code = ? AND expires > ?")
      .run(code ?? "", Date.now());
    console.log(result.changes ? "Horário confirmado na agenda." : "Pedido já confirmado, vencido ou inválido.");
    process.exitCode = result.changes ? 0 : 1;
  } else if (command === "cancelar") {
    const result = database.prepare("DELETE FROM reservations WHERE code = ?").run(code ?? "");
    console.log(result.changes ? "Horário liberado." : "Código desconhecido.");
    process.exitCode = result.changes ? 0 : 1;
  } else if (!command) {
    push.start();
    createServer((request, response) => {
      handle(request, response).catch((error) => {
        console.error(error);
        if (!response.headersSent) json(response, 500, {});
        else response.destroy();
      });
    }).listen(Number(process.env.PORT ?? 8787), () => {
      console.log("Agenda disponível na porta " + (process.env.PORT ?? 8787) + ".");
    });
  } else {
    console.error("Use confirmar, cancelar ou inicie sem argumentos.");
    process.exitCode = 1;
  }
}
