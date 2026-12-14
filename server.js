import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';

let _ai;
const anthropic = () => (_ai ??= new Anthropic());
const API = 'v61.0';
const MAX = 30000;

// ---------- Salesforce (OAuth Web Server Flow + PKCE: ผู้ใช้ login ด้วยบัญชี Salesforce ของตัวเอง) ----------
let _orgs;
const getOrgs = () => {
  if (_orgs) return _orgs;
  try { return (_orgs = JSON.parse(process.env.ORGS_JSON || readFileSync(process.env.ORGS_FILE || 'orgs.json', 'utf8'))); }
  catch (e) {
    const seen = ['ORGS_JSON', 'SESSION_SECRET', 'ANTHROPIC_API_KEY'].map(k => `${k}: ${process.env[k] ? 'พบ' : 'ไม่พบ'}`).join(', ');
    throw new Error(`Worker ไม่เห็น ORGS_JSON หรือค่าอ่านไม่ได้ [${seen}] — ${e.message}`);
  }
};
const findOrg = alias => getOrgs().find(o => o.alias === alias);
const form = o => ({ 'Content-Type': 'application/x-www-form-urlencoded' });
const secretOf = o => (o.clientSecret ? { client_secret: o.clientSecret } : {});

// เข้ารหัส session ใส่ cookie (AES-GCM) ไม่ต้องมี database
const enc = new TextEncoder();
const aesKey = async () => {
  if (!process.env.SESSION_SECRET) throw new Error('ยังไม่ได้ตั้ง SESSION_SECRET');
  const h = await crypto.subtle.digest('SHA-256', enc.encode(process.env.SESSION_SECRET));
  return crypto.subtle.importKey('raw', h, 'AES-GCM', false, ['encrypt', 'decrypt']);
};
async function seal(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(), enc.encode(JSON.stringify(obj)));
  return Buffer.concat([iv, Buffer.from(ct)]).toString('base64url');
}
async function open(str) {
  try {
    const raw = Buffer.from(str, 'base64url');
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, await aesKey(), raw.subarray(12));
    return JSON.parse(new TextDecoder().decode(pt));
  } catch { return null; }
}
const ck = alias => 'sf_' + alias.replace(/\W/g, '_');
const copt = (c, maxAge) => ({ httpOnly: true, secure: new URL(c.req.url).protocol === 'https:', sameSite: 'Lax', path: '/', maxAge });
const readSess = (c, alias) => { const v = getCookie(c, ck(alias)); return v ? open(v) : null; };

// ctx = { org, tok: {a: access, r: refresh, i: instanceUrl, u: username}, dirty }
async function refresh(ctx) {
  const { org } = ctx;
  const res = await fetch(`${org.loginUrl}/services/oauth2/token`, {
    method: 'POST', headers: form(),
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: ctx.tok.r, client_id: org.clientId, ...secretOf(org) })
  });
  const d = await res.json();
  if (!res.ok) { const e = new Error('session หมดอายุ ต้อง login Salesforce ใหม่'); e.needLogin = true; throw e; }
  ctx.tok.a = d.access_token; if (d.instance_url) ctx.tok.i = d.instance_url; ctx.dirty = true;
}
async function sf(ctx, path, retry = true) {
  const res = await fetch(`${ctx.tok.i}/services/data/${API}/${path}`, { headers: { Authorization: `Bearer ${ctx.tok.a}` } });
  if (res.status === 401 && retry) { await refresh(ctx); return sf(ctx, path, false); }
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data).slice(0, 500));
  return data;
}
const q = (org, soql, tooling = false) =>
  sf(org, `${tooling ? 'tooling/' : ''}query?q=${encodeURIComponent(soql)}`).then(d => d.records);
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

// ---------- Tools ที่ AI เรียกใช้ได้ (อ่านอย่างเดียว) ----------
const tools = {
  search_code: {
    description: 'ค้นหาข้อความ (ชื่อ object, field, method, keyword) ในโค้ด Apex Class และ Trigger ของ org',
    input_schema: { type: 'object', properties: { term: { type: 'string' } }, required: ['term'] },
    run: async (org, { term }) => {
      const t = esc(term);
      const [cls, trg] = await Promise.all([
        q(org, `SELECT Name, LengthWithoutComments FROM ApexClass WHERE Body LIKE '%${t}%' LIMIT 50`, true),
        q(org, `SELECT Name, TableEnumOrId FROM ApexTrigger WHERE Body LIKE '%${t}%' LIMIT 50`, true)
      ]);
      return { classes: cls.map(c => c.Name), triggers: trg.map(c => `${c.Name} (on ${c.TableEnumOrId})`) };
    }
  },
  get_apex: {
    description: 'อ่านซอร์สโค้ด Apex Class หรือ Trigger ตามชื่อ (คืนโค้ดพร้อมเลขบรรทัด)',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, kind: { enum: ['class', 'trigger'] } }, required: ['name', 'kind'] },
    run: async (org, { name, kind }) => {
      const obj = kind === 'trigger' ? 'ApexTrigger' : 'ApexClass';
      const [r] = await q(org, `SELECT Name, Body FROM ${obj} WHERE Name='${esc(name)}'`, true);
      if (!r) return 'ไม่พบ';
      return r.Body.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n');
    }
  },
  list_flows: {
    description: 'แสดง Flow / Process Builder ที่ Active (กรองด้วยคำในชื่อได้)',
    input_schema: { type: 'object', properties: { name_contains: { type: 'string' } } },
    run: async (org, { name_contains = '' }) =>
      (await q(org, `SELECT Id, MasterLabel, ProcessType, TriggerType, Status FROM Flow WHERE Status='Active' AND MasterLabel LIKE '%${esc(name_contains)}%' LIMIT 100`, true))
        .map(({ attributes, ...r }) => r)
  },
  get_flow: {
    description: 'อ่านรายละเอียดของ Flow (Metadata) จาก Id',
    input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async (org, { id }) => (await sf(org, `tooling/sobjects/Flow/${esc(id)}`)).Metadata
  },
  get_validation_rules: {
    description: 'อ่าน Validation Rule ทั้งหมดของ object พร้อมสูตร',
    input_schema: { type: 'object', properties: { object: { type: 'string' } }, required: ['object'] },
    run: async (org, { object }) => {
      const rows = await q(org, `SELECT Id FROM ValidationRule WHERE EntityDefinition.QualifiedApiName='${esc(object)}' LIMIT 30`, true);
      return Promise.all(rows.map(async r => {
        const d = await sf(org, `tooling/sobjects/ValidationRule/${r.Id}`);
        return { name: d.FullName, active: d.Metadata.active, formula: d.Metadata.errorConditionFormula, message: d.Metadata.errorMessage };
      }));
    }
  },
  describe_object: {
    description: 'ดู field ของ object (ชนิด, required, formula, picklist)',
    input_schema: { type: 'object', properties: { object: { type: 'string' } }, required: ['object'] },
    run: async (org, { object }) => {
      const d = await sf(org, `sobjects/${esc(object)}/describe`);
      return d.fields.map(f => ({ name: f.name, label: f.label, type: f.type, required: !f.nillable && !f.defaultedOnCreate,
        formula: f.calculatedFormula || undefined, picklist: f.picklistValues?.length ? f.picklistValues.map(p => p.value) : undefined }));
    }
  },
  soql: {
    description: 'รัน SOQL แบบ SELECT เท่านั้น เพื่อดูข้อมูล config/ข้อมูลตัวอย่าง',
    input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    run: async (org, { query }) => {
      if (!/^\s*select\b/i.test(query)) throw new Error('อนุญาตเฉพาะ SELECT');
      return (await q(org, query)).slice(0, 50);
    }
  }
};

const SYSTEM = `คุณเป็นผู้ช่วยวิเคราะห์ระบบ Salesforce ของ org ที่ผู้ใช้เลือก ช่วยทีมซัพพอร์ต/dev หาว่า logic หนึ่งๆ ทำงานอย่างไร
- ใช้ tools ค้นโค้ดและ config จริงก่อนตอบเสมอ อย่าเดา ถ้าไม่พบให้บอกตรงๆ
- ไล่ตามต้นทาง: Trigger → Handler/Service class, Flow, Validation Rule แล้วสรุปลำดับการทำงาน
- ระบุชื่อ Class/Trigger/Flow/Rule และเลขบรรทัดที่เกี่ยวข้องทุกครั้ง
- ตอบด้วยภาษาเดียวกับผู้ใช้ กระชับ และบอกว่าส่วนไหนเป็นข้อสันนิษฐาน`;

// ---------- Server (Hono: ใช้ได้ทั้ง Cloudflare Workers และ Node) ----------
const app = new Hono();
const baseUrl = c => process.env.APP_URL || new URL(c.req.url).origin;
const rand = n => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString('base64url');

// (ไม่บังคับ) รหัสผ่านหน้าเว็บอีกชั้น — บน Cloudflare แนะนำใช้ Access แทน
app.use('/api/*', async (c, next) => {
  const { APP_USER: u, APP_PASSWORD: p } = process.env;
  if (!u || !p) return next();
  let user = '', pw = [];
  try { [user, ...pw] = atob((c.req.header('authorization') || '').slice(6)).split(':'); } catch {}
  if (user === u && pw.join(':') === p) return next();
  return c.text('Login required', 401, { 'WWW-Authenticate': 'Basic realm="SF Code Chat"' });
});

// เริ่ม login: redirect ไปหน้า login ของ Salesforce
app.get('/auth/login', async c => {
  const o = findOrg(c.req.query('org'));
  if (!o) return c.text('ไม่พบ org นี้', 404);
  const verifier = rand(32), state = rand(16);
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', enc.encode(verifier))).toString('base64url');
  setCookie(c, 'sf_state', await seal({ state, verifier, org: o.alias }), copt(c, 600));
  const p = new URLSearchParams({ response_type: 'code', client_id: o.clientId, redirect_uri: `${baseUrl(c)}/auth/callback`,
    scope: 'api refresh_token', state, code_challenge: challenge, code_challenge_method: 'S256' });
  return c.redirect(`${o.loginUrl}/services/oauth2/authorize?${p}`);
});

// Salesforce ส่งกลับมาพร้อม code → แลกเป็น token เก็บใน cookie ที่เข้ารหัส
app.get('/auth/callback', async c => {
  const { code, state, error, error_description } = c.req.query();
  if (error) return c.text(`Salesforce ปฏิเสธการเชื่อมต่อ: ${error_description || error}`, 400);
  const st = await open(getCookie(c, 'sf_state') || '');
  if (!st || st.state !== state) return c.text('state ไม่ตรงหรือหมดอายุ กรุณาเริ่ม login ใหม่', 400);
  const o = findOrg(st.org);
  const res = await fetch(`${o.loginUrl}/services/oauth2/token`, {
    method: 'POST', headers: form(),
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: o.clientId, ...secretOf(o),
      redirect_uri: `${baseUrl(c)}/auth/callback`, code_verifier: st.verifier })
  });
  const d = await res.json();
  if (!res.ok) return c.text(`แลก token ไม่สำเร็จ: ${d.error_description || d.error}`, 400);
  const me = await fetch(d.id, { headers: { Authorization: `Bearer ${d.access_token}` } }).then(r => r.json()).catch(() => ({}));
  setCookie(c, ck(o.alias), await seal({ a: d.access_token, r: d.refresh_token, i: d.instance_url, u: me.username }), copt(c, 60 * 60 * 24 * 30));
  deleteCookie(c, 'sf_state', { path: '/' });
  return c.redirect(`/?org=${encodeURIComponent(o.alias)}`);
});

app.post('/auth/logout', c => {
  const o = findOrg(c.req.query('org'));
  if (o) deleteCookie(c, ck(o.alias), { path: '/' });
  return c.json({ ok: true });
});

app.get('/api/orgs', async c => {
  try {
    return c.json(await Promise.all(getOrgs().map(async o => {
      const s = await readSess(c, o.alias);
      return { alias: o.alias, label: o.label || o.alias, connected: !!s, username: s?.u };
    })));
  } catch (e) { return c.json({ error: e.message }, 500); }
});

app.post('/api/chat', async c => {
  const { org, messages } = await c.req.json();
  const o = findOrg(org), tok = o && await readSess(c, org);
  if (!tok) return c.json({ error: 'ยังไม่ได้ login Salesforce ของ org นี้', needLogin: true }, 401);
  const ctx = { org: o, tok, dirty: false };
  const trace = [];
  const done = async (body, status = 200) => {
    if (ctx.dirty) setCookie(c, ck(org), await seal(ctx.tok), copt(c, 60 * 60 * 24 * 30));
    return c.json(body, status);
  };
  try {
    const msgs = [...messages];
    const defs = Object.entries(tools).map(([name, t]) => ({ name, description: t.description, input_schema: t.input_schema }));
    for (let i = 0; i < 12; i++) {
      const r = await anthropic().messages.create({
        model: process.env.MODEL || 'claude-sonnet-5-5', max_tokens: 4000,
        system: `${SYSTEM}\nOrg ปัจจุบัน: ${org}`, tools: defs, messages: msgs
      });
      msgs.push({ role: 'assistant', content: r.content });
      const uses = r.content.filter(b => b.type === 'tool_use');
      if (!uses.length) return done({ text: r.content.filter(b => b.type === 'text').map(b => b.text).join('\n'), trace });
      const results = [];
      for (const u of uses) {
        let out;
        try { out = await tools[u.name].run(ctx, u.input); }
        catch (e) { if (e.needLogin) throw e; out = `ERROR: ${e.message}`; }
        trace.push({ tool: u.name, input: u.input });
        results.push({ type: 'tool_result', tool_use_id: u.id,
          content: (typeof out === 'string' ? out : JSON.stringify(out)).slice(0, MAX) });
      }
      msgs.push({ role: 'user', content: results });
    }
    return done({ text: 'ค้นหาหลายรอบแล้วยังสรุปไม่ได้ ลองระบุชื่อ object หรือ keyword ให้ชัดขึ้น', trace });
  } catch (e) {
    if (e.needLogin) { deleteCookie(c, ck(org), { path: '/' }); return c.json({ error: e.message, needLogin: true }, 401); }
    return done({ error: e.message }, 500);
  }
});

export default app;
