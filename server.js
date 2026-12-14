import 'dotenv/config';
import express from 'express';
import { readFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';

let _ai;
const anthropic = () => (_ai ??= new Anthropic());
const API = 'v61.0';
const MAX = 30000;

// ---------- Salesforce (OAuth JWT Bearer Flow ไม่ต้องใช้ CLI) ----------
let _orgs;
const getOrgs = () => (_orgs ??= JSON.parse(process.env.ORGS_JSON || readFileSync(process.env.ORGS_FILE || 'orgs.json', 'utf8')));
const listOrgs = async () => getOrgs().map(({ alias, username, loginUrl }) => ({ alias, username, loginUrl }));
const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const cache = new Map();

async function getToken(alias, force = false) {
  const o = getOrgs().find(x => x.alias === alias);
  if (!o) throw new Error(`ไม่พบ org: ${alias}`);
  const hit = cache.get(alias);
  if (hit && !force && hit.exp > Date.now()) return hit;
  const head = b64({ alg: 'RS256' });
  const body = b64({ iss: o.clientId, sub: o.username, aud: o.loginUrl, exp: Math.floor(Date.now() / 1000) + 180 });
  const pem = (o.privateKey || readFileSync(o.privateKeyPath, 'utf8')).replace(/-----[^-]+-----|\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Buffer.from(pem, 'base64'),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, Buffer.from(`${head}.${body}`))).toString('base64url');
  const res = await fetch(`${o.loginUrl}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${body}.${sig}` })
  });
  const d = await res.json();
  if (!res.ok) throw new Error(`ขอ token ไม่ได้ (${alias}): ${d.error_description || d.error}`);
  const t = { token: d.access_token, instanceUrl: d.instance_url, exp: Date.now() + 30 * 60e3 };
  cache.set(alias, t);
  return t;
}

async function sf(org, path, retry = true) {
  const { token, instanceUrl } = await getToken(org, !retry);
  const res = await fetch(`${instanceUrl}/services/data/${API}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401 && retry) return sf(org, path, false);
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

// ---------- Server ----------
const app = express();
// ป้องกันหน้าเว็บด้วย Basic Auth (ตั้ง APP_USER / APP_PASSWORD ใน .env)
app.use((req, res, next) => {
  const { APP_USER: u, APP_PASSWORD: p } = process.env;
  if (!u || !p) return next();
  const [user, ...pw] = Buffer.from((req.headers.authorization || '').slice(6), 'base64').toString().split(':');
  if (user === u && pw.join(':') === p) return next();
  res.set('WWW-Authenticate', 'Basic realm="SF Code Chat"').status(401).send('Login required');
});
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

app.get('/api/orgs', async (_, res) => {
  try { res.json(await listOrgs()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/chat', async (req, res) => {
  const { org, messages } = req.body;
  const trace = [];
  try {
    const msgs = [...messages];
    const defs = Object.entries(tools).map(([name, t]) => ({ name, description: t.description, input_schema: t.input_schema }));
    for (let i = 0; i < 12; i++) {
      const r = await anthropic().messages.create({
        model: process.env.MODEL || 'claude-sonnet-5-5', max_tokens: 4000, system: `${SYSTEM}\nOrg ปัจจุบัน: ${org}`, tools: defs, messages: msgs
      });
      msgs.push({ role: 'assistant', content: r.content });
      const uses = r.content.filter(b => b.type === 'tool_use');
      if (!uses.length) return res.json({ text: r.content.filter(b => b.type === 'text').map(b => b.text).join('\n'), trace });
      const results = [];
      for (const u of uses) {
        let out;
        try { out = await tools[u.name].run(org, u.input); } catch (e) { out = `ERROR: ${e.message}`; }
        trace.push({ tool: u.name, input: u.input });
        results.push({ type: 'tool_result', tool_use_id: u.id,
          content: (typeof out === 'string' ? out : JSON.stringify(out)).slice(0, MAX) });
      }
      msgs.push({ role: 'user', content: results });
    }
    res.json({ text: 'ค้นหาหลายรอบแล้วยังสรุปไม่ได้ ลองระบุชื่อ object หรือ keyword ให้ชัดขึ้น', trace });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.listen(process.env.PORT || 3000, () => console.log(`http://localhost:${process.env.PORT || 3000}`));
