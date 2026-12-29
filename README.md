# 🎙️ ALICE — Voice AI v2.6 (Supabase + Vercel + GitHub)

โปรเจกต์ **ALICE Voice AI** พร้อมระบบ Cloud Sync (Supabase), Serverless API Proxy (Vercel — แก้ปัญหา CORS และซ่อน API Key อย่างปลอดภัย) และ CI/CD ผ่าน GitHub

---

## 📁 โครงสร้างโปรเจกต์
```text
alice-voice-ai/
├── public/index.html              # หน้าเว็บ ALICE Voice AI v2.6 (รองรับทั้ง Web & Android APK)
├── api/
│   ├── _supabase.js               # ตัวเชื่อมต่อ Supabase Admin Client
│   ├── chat.js                    # API คุยกับ AI (Groq / Gemini / OpenRouter) + บันทึกแชทลง Supabase
│   ├── settings.js                # API ดึง/บันทึกการตั้งค่าข้ามอุปกรณ์
│   └── history.js                 # API ดึง/ล้างประวัติการคุยจาก Supabase
├── supabase/schema.sql            # ไฟล์ SQL สำหรับรันสร้างตารางใน Supabase
├── .github/workflows/deploy.yml   # GitHub Actions Auto Deploy
├── vercel.json                    # ตั้งค่า Routing และ Timeout ของ Vercel
├── package.json
└── .env.example
```

---

## 🚀 ขั้นตอนติดตั้งและ Deploy (ทำตามทีละขั้น)

### ขั้นที่ 1: รัน SQL บน Supabase
1. เข้า [Supabase Dashboard](https://supabase.com/dashboard) แล้วสร้างโปรเจกต์ใหม่ (หรือใช้โปรเจกต์เดิม)
2. ไปที่เมนู **SQL Editor** → กด **New query**
3. เปิดไฟล์ `supabase/schema.sql` คัดลอกโค้ดทั้งหมดมาวาง แล้วกด **Run**
4. ไปที่ **Project Settings → API** แล้วคัดลอกค่า 2 ตัวนี้เก็บไว้:
   - `Project URL` (`SUPABASE_URL`)
   - `service_role` secret key (`SUPABASE_SERVICE_ROLE_KEY`)

### ขั้นที่ 2: อัปขึ้น GitHub
เปิด Terminal ในโฟลเดอร์ `alice-voice-ai` แล้วรัน:
```bash
git init
git add .
git commit -m "feat: ALICE Voice AI v2.6 with Supabase & Vercel"
git branch -M main
git remote add origin https://github.com/<USERNAME>/<REPO_NAME>.git
git push -u origin main
```

### ขั้นที่ 3: เชื่อมต่อ GitHub → Vercel
1. เข้า [Vercel Dashboard](https://vercel.com/new) แล้วกด **Import Git Repository** เลือก Repo ที่เพิ่ง Push ขึ้นไป
2. ในหน้า **Environment Variables** ให้เพิ่มค่าเหล่านี้:
   - `SUPABASE_URL` = Project URL จาก Supabase
   - `SUPABASE_SERVICE_ROLE_KEY` = service_role key จาก Supabase
   - `GROQ_API_KEY` = คีย์ Groq ฟรี (`gsk_...`) *(หรือใส่ `GEMINI_API_KEY` / `OPENROUTER_API_KEY`)*
3. กด **Deploy** รอประมาณ 30 วินาที จะได้ลิงก์ HTTPS พร้อมใช้งานไมโครโฟนทันที!

*(หมายเหตุ: เมื่อเชื่อม GitHub กับ Vercel ตรงนี้แล้ว ทุกครั้งที่ `git push` ขึ้น branch `main` Vercel จะ Deploy ให้อัตโนมัติทันที)*


---

## 📱 วิธีสร้างไฟล์ `.apk` (ติดตั้งบน Android) อัตโนมัติผ่าน GitHub Actions
คุณ **ไม่ต้องลง Android Studio** บนเครื่องเลยครับ ระบบจะคอมไพล์ไฟล์ `ALICE-Voice-AI-v2.6.apk` ให้บน GitHub Cloud ทันที:

1. **(แนะนำ)** ไปที่ GitHub Repo → **Settings → Secrets and variables → Actions → New repository secret**
   - ชื่อ: `VERCEL_APP_URL`
   - ค่า: ลิงก์เว็บจาก Vercel ของคุณ (เช่น `https://alice-voice-ai.vercel.app`)
   *(ถ้าไม่ใส่ ตัว APK จะโหลดหน้าเว็บจากในตัวแอปแล้วคุณค่อยไปกรอก Vercel URL ในหน้าตั้งค่าทีหลังก็ได้ครับ)*
2. เมื่อ Push โค้ดขึ้น `main` (หรือกดเข้าแท็บ **Actions → Build ALICE Voice AI Android APK → Run workflow**)
3. รอประมาณ 2–3 นาที เมื่อขึ้นเครื่องหมายถูกสีเขียว ให้เลื่อนลงมาที่หัวข้อ **Artifacts** แล้วกดดาวน์โหลด **`ALICE-Voice-AI-v2.6-APK`**
4. แตกไฟล์แล้วส่ง **`ALICE-Voice-AI-v2.6.apk`** ลงมือถือ Android กดติดตั้งใช้งานไมค์ต่อเนื่อง + เสียงพูด Native ได้ทันที!
