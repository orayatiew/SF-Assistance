# SF Code Chat

แชทกับ AI ที่อ่านโค้ด/config ของ Salesforce org ที่เลือก (อ่านอย่างเดียว) โดยให้ผู้ใช้แต่ละคน login ด้วยบัญชี Salesforce ของตัวเอง (OAuth Web Server Flow + PKCE) รันได้ทั้งบนเครื่องและ Cloudflare Workers

## วิธีทำงาน
ผู้ใช้กดเลือก org ในหน้าเว็บ → ถูกพาไป login ที่ Salesforce ด้วยบัญชีของตัวเอง → กดอนุญาต → กลับมาแชทต่อ AI จะอ่านข้อมูลด้วยสิทธิ์ของผู้ใช้คนนั้นเท่านั้น (คนที่ไม่มีสิทธิ์อ่านโค้ด Apex จะได้ error จาก Salesforce) token เก็บใน cookie ที่เข้ารหัสด้วย `SESSION_SECRET` ไม่มี database

## ตั้งค่าต่อ 1 org (ทำซ้ำทุก org)
1. Setup → App Manager → **New Connected App** (ถ้า org ใช้ External Client App ให้สร้างตามนั้น)
2. เปิด **Enable OAuth Settings**
   - Callback URL: `https://<ชื่อ worker>.workers.dev/auth/callback` (ใส่ `http://localhost:3000/auth/callback` เพิ่มได้ถ้าจะรันบนเครื่อง)
   - Selected OAuth Scopes: `Manage user data via APIs (api)` และ `Perform requests at any time (refresh_token, offline_access)`
   - ติ๊ก Require Proof Key for Code Exchange (PKCE) และ Require Secret for Web Server Flow
3. บันทึก แล้วรอสักครู่ (Salesforce อาจใช้เวลาไม่กี่นาทีก่อน app ใช้ได้) คัดลอก **Consumer Key / Consumer Secret**
4. Manage → Edit Policies → Permitted Users: เลือก "All users may self-authorize" หรือ "Admin approved users" แล้วกำหนด Profile/Permission Set ที่อนุญาต
5. ใส่ใน `orgs.json` (ดู `orgs.example.json`) — production ใช้ `https://login.salesforce.com`, sandbox ใช้ `https://test.salesforce.com`

## รันบนเครื่อง
```
cp .env.example .env     # ใส่ ANTHROPIC_API_KEY และ SESSION_SECRET (openssl rand -base64 32)
npm install && npm start # เปิด http://localhost:3000
```

## Deploy บน Cloudflare Workers (ผ่าน Git)
1. Push โค้ดขึ้น GitHub/GitLab (`.gitignore` กัน secret ไว้แล้ว)
2. Cloudflare Dashboard → Workers & Pages → Create → Import a repository → เลือก repo นี้ (Deploy command: `npx wrangler deploy`)
3. ตั้ง Secret (Settings → Variables and Secrets หรือ `npx wrangler secret put ชื่อ`):
   - `ANTHROPIC_API_KEY`
   - `SESSION_SECRET` (สตริงสุ่มยาวๆ)
   - `ORGS_JSON` = เนื้อไฟล์ orgs.json ทั้งก้อน
   - (ไม่บังคับ) `APP_URL` = URL ของเว็บ ถ้า redirect_uri ไม่ตรงกับที่ลงทะเบียนไว้ใน Connected App
4. แนะนำ: เปิด **Cloudflare Access** (Zero Trust) หน้า Worker ให้ login ด้วย SSO/อีเมลบริษัท แทน Basic Auth
5. ทดสอบในเครื่อง: `npm install && npx wrangler dev` (ใส่ secret ในไฟล์ `.dev.vars` รูปแบบเดียวกับ .env)
