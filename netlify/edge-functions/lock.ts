// Password lock for the whole site: every page, file and /api call.
//
// Set SITE_PASSWORD in Netlify (Project configuration > Environment variables). After the right password, the
// browser keeps a signed, HttpOnly cookie for 180 days. Changing SITE_PASSWORD signs every browser out.
// With no SITE_PASSWORD the site stays locked (fail closed).

declare const Netlify: { env: { get(name: string): string | undefined } };

const COOKIE = "qiyas_unlock";
const MAX_AGE = 180 * 24 * 60 * 60;
const UNLOCK_PATH = "/__unlock";
const LOCK_PATH = "/__lock";

const enc = new TextEncoder();

async function hmac(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(req: Request, name: string): string {
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

async function validCookie(value: string, password: string, now: number): Promise<boolean> {
  const m = /^(\d{10})\.([0-9a-f]{64})$/.exec(value);
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp < now || exp > now + MAX_AGE + 60) return false;
  return same(await hmac(password, `qiyas-unlock|${exp}`), m[2]);
}

function safeNext(raw: string | null): string {
  const next = raw || "/";
  return next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/";
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function page(next: string, wrong: boolean, status: number): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Qiyas</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f9;
font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#111}
form{width:min(360px,calc(100vw - 32px));background:#fff;border:1px solid #e3e6ea;border-radius:16px;padding:28px}
h1{font-size:20px;margin:0 0 16px}input{width:100%;padding:12px 14px;font-size:16px;border:1px solid #cfd5dc;
border-radius:10px}button{margin-top:12px;width:100%;padding:12px;font-size:16px;font-weight:600;border:0;
border-radius:10px;background:#111;color:#fff;cursor:pointer}p{color:#b42318;margin:10px 0 0;font-size:14px}
</style></head><body><form method="post" action="${UNLOCK_PATH}">
<h1>Qiyas</h1><input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required>
<input type="hidden" name="next" value="${escapeHtml(next)}"><button type="submit">Enter</button>
${wrong ? "<p>Wrong password.</p>" : ""}</form></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" },
  });
}

const OLD_HOST = "qiyas-771.netlify.app";
const HOME_HOST = "qiyas.hemayakw.com";

export async function handle(req: Request, password: string | undefined, next: () => Promise<Response>,
                             now = Math.floor(Date.now() / 1000)): Promise<Response> {
  const url = new URL(req.url);
  // The old Netlify address sends everyone to the real one before anything else (path and query kept).
  if (url.hostname === OLD_HOST) {
    return new Response(null, {
      status: 301, headers: { location: `https://${HOME_HOST}${url.pathname}${url.search}`, "cache-control": "no-store" },
    });
  }
  if (!password) {
    return new Response("This site is locked and its password is not set yet.", {
      status: 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (url.pathname === LOCK_PATH) {
    return new Response(null, {
      status: 303,
      headers: { location: "/", "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` },
    });
  }
  if (url.pathname === UNLOCK_PATH && req.method === "POST") {
    const form = await req.formData().catch(() => null);
    const given = String(form?.get("password") ?? "");
    const target = safeNext(form ? String(form.get("next") ?? "") : null);
    // Compare digests, so the time taken does not depend on how much of the password matched.
    if (!same(await hmac("qiyas-check", given), await hmac("qiyas-check", password))) {
      await new Promise((r) => setTimeout(r, 600));
      return page(target, true, 401);
    }
    const exp = now + MAX_AGE;
    const value = `${exp}.${await hmac(password, `qiyas-unlock|${exp}`)}`;
    return new Response(null, {
      status: 303,
      headers: {
        location: target,
        "set-cookie": `${COOKIE}=${value}; Path=/; Max-Age=${MAX_AGE}; HttpOnly; Secure; SameSite=Lax`,
        "cache-control": "no-store",
      },
    });
  }
  if (await validCookie(readCookie(req, COOKIE), password, now)) return next();
  if (url.pathname.startsWith("/api/")) {
    return new Response(JSON.stringify({ error: "locked" }), {
      status: 401, headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  return page(safeNext(url.pathname + url.search), false, 401);
}

export default async (req: Request, context: { next: () => Promise<Response> }) =>
  handle(req, Netlify.env.get("SITE_PASSWORD"), () => context.next());

export const config = { path: "/*" };
