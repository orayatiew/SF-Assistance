# SF Code Chat

แชทกับ AI ที่อ่านโค้ด/config ของ Salesforce org ที่เลือก (อ่านอย่างเดียว) เชื่อม Salesforce ผ่าน OAuth JWT Bearer Flow จึงรันบน server ได้โดยไม่ต้องมี Salesforce CLI

## ตั้งค่าต่อ 1 org (ทำซ้ำทุก org)

1. **สร้าง key คู่กับ certificate**
   ```
   mkdir -p keys
   openssl req -x509 -nodes -newkey rsa:2048 -days 730 \
     -keyout keys/prod.key -out keys/prod.crt -subj "/CN=sf-code-chat"
   ```
2. **สร้าง Permission Set สำหรับ integration** ให้ครบ: API Enabled, View Setup and Configuration, View All Data (หรือ Object permission แบบ Read ตามที่อยากให้ AI เห็น) และ Author Apex (ต้องมีสิทธิ์นี้ ถึงจะอ่านซอร์ส Apex ผ่าน Tooling API ได้ ตัวสิทธิ์นี้ไม่ได้ให้แก้โค้ดโดยอัตโนมัติ แต่ควรเช็คใน org ของคุณ)
3. **สร้าง integration user** (ชนิด Salesforce / Salesforce Integration) แล้วกำหนด Permission Set ข้อ 2
4. **สร้าง Connected App** (Setup → App Manager → New Connected App; ถ้า org ของคุณเปลี่ยนเป็น External Client App แล้ว ให้สร้างตามนั้น)
   - Enable OAuth Settings, ติ๊ก Use digital signatures แล้วอัปโหลด `prod.crt`
   - OAuth scope: `Manage user data via APIs (api)`
   - Callback URL ใส่ค่าอะไรก็ได้ เช่น `https://localhost/callback`
   - หลังบันทึก: Manage → Edit Policies → Permitted Users = **Admin approved users are pre-authorized** แล้วเพิ่ม Permission Set ข้อ 2 ใน Profiles/Permission Sets ของ app
   - คัดลอก **Consumer Key** ไปใส่ใน `orgs.json`
5. เพิ่ม org ลง `orgs.json` (ดูตัวอย่างใน `orgs.example.json`)
   - production: `https://login.salesforce.com`
   - sandbox: `https://test.salesforce.com` (หรือ My Domain URL ของ sandbox)

## รัน
```
cp .env.example .env     # ใส่ ANTHROPIC_API_KEY และรหัสผ่านเว็บ
cp orgs.example.json orgs.json
npm install && npm start # เปิด http://localhost:3000
```

## ขึ้น server
- เก็บ `.env`, `orgs.json`, `keys/` เป็น secret ของ platform (อย่า commit) ถ้าใส่ไฟล์ key ไม่สะดวก ให้ใส่เนื้อ PEM ในฟิลด์ `"privateKey"` ของ orgs.json แทน `privateKeyPath`
- ใช้ HTTPS เสมอ เพราะ Basic Auth ส่งรหัสผ่านแบบไม่เข้ารหัสถ้าเป็น HTTP
- เว็บนี้ใครเข้าได้ก็ถามโค้ดทั้ง org ได้ ควรวางหลัง VPN หรือ SSO ของบริษัท

## ข้อควรระวัง
- โค้ดและผล SOQL ถูกส่งไป Claude API เช็คนโยบายข้อมูลก่อนใช้กับ production
- ยังไม่ครอบคลุม LWC/Aura, Permission Set, Custom Metadata (เพิ่ม tool ใน server.js ได้)

## Deploy บน Cloudflare Workers (ผ่าน Git)
1. Push โค้ดขึ้น GitHub/GitLab (`.gitignore` กัน secret ไว้แล้ว)
2. Cloudflare Dashboard → Workers & Pages → Create → Import a repository → เลือก repo นี้ (Deploy command: `npx wrangler deploy`)
3. ตั้ง Secret (Settings → Variables and Secrets หรือ `npx wrangler secret put ชื่อ`):
   - `ANTHROPIC_API_KEY`
   - `ORGS_JSON` = เนื้อไฟล์ orgs.json ทั้งก้อน โดยใช้ `"privateKey"` (เนื้อ PEM ทั้งหมด, ขึ้นบรรทัดใหม่เป็น `\n`) แทน `privateKeyPath`
   - `APP_USER`, `APP_PASSWORD` (ถ้าไม่ใช้ Cloudflare Access)
4. แนะนำ: เปิด **Cloudflare Access** (Zero Trust) หน้า Worker ให้ login ด้วย SSO/อีเมลบริษัท แทน Basic Auth
5. ทดสอบในเครื่อง: `npm install && npx wrangler dev` (ใส่ secret ในไฟล์ `.dev.vars` รูปแบบเดียวกับ .env)

หมายเหตุ: private key ต้องเป็นรูปแบบ PKCS#8 (`-----BEGIN PRIVATE KEY-----`) ซึ่งเป็นค่าเริ่มต้นของคำสั่ง openssl ใน README
