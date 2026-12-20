# MedLink with Voice Assistant

O‘zbekistondagi dorixonalar, shifoxonalar va klinikalarni yagona platformada birlashtiruvchi, **o‘zbekcha ovozli yordamchi** va **kamera orqali qo‘l ishoralari bilan boshqaruv** tizimiga ega veb-ilova.

🌐 **Asosiy veb demo:** https://medhub-healthcare-we-ygqb.bolt.host

## Imkoniyatlar

- **O‘zbekcha ovozli yordamchi (TTS + STT + Barge-in):**
  - Saytga kirganda mikrofon va kamera ruxsatini so‘raydi, ovozli salomlashadi va saytni boshqarish bo‘yicha qo‘llanmani o‘qib beradi.
  - **Sof o‘zbekcha neural TTS:** `/api/tts` (`uz-UZ-MadinaNeural` / `uz-UZ-SardorNeural`), Gemini TTS va brauzer fallback yagona audio qulfi (`Single Audio Source`) bilan.
  - **O‘zbekcha STT:** **Groq Whisper (`whisper-large-v3-turbo`, `uz`)**, **Gemini Audio (`gemini-2.5-flash`)** va brauzer `SpeechRecognition` (`uz-UZ` + kirill/fonetik tushunish).
  - **Real-vaqtda Barge-in:** AI gapirayotgan paytda foydalanuvchi gapirsa (`to'xta`, `dorixona` va h.k.) ovoz darhol to‘xtaydi va tinglashga o‘tadi.
  - **Sayt doirasida aqlli AI:** Gemini va Groq API orqali faqat MedLink xizmatlari (dorixonalar, dorilar, klinikalar, shifokorlar, xarita, 103) bo‘yicha suhbatlashadi.
- **Kamera orqali qo‘l ishoralari (`@mediapipe/tasks-vision`):**
  - 🖐️ Ochiq kaft — ovozli yordamni yoqish/o‘chirish
  - ☝️ 1 barmoq — Bosh sahifa
  - ✌️ 2 barmoq — Dorixonalar
  - 🤟 3 barmoq — Shifoxonalar
  - 🖖 4 barmoq — Xarita
  - 👍 Bosh barmoq — Tasdiqlash / pastga aylantirish
  - ✊ Musht — Ovozni to‘xtatish
- **Dorixonalar va dorilar:** dori qidirish, narxlarni solishtirish, `Hozir ochiq`, `24/7`, `Yetkazib berish` va masofa bo‘yicha filtrlash.
- **Klinikalar va shifokorlar:** davlat, xususiy va diagnostika markazlari, 10 ta mutaxassislik bo‘yicha filtrlash, shifokorlar, xizmatlar narxi va sharhlar.
- **Onlayn qabulga yozilish:** shifokor, sana va vaqtni tanlab bron kodi (`ML-...`) bilan yozilish.
- **Xarita va 103 SOS:** Leaflet xaritasi, Google Maps yo‘nalishi va barcha sahifalarda `103` shoshilinch yordam tugmasi.

## Texnologiyalar

- React 18, TypeScript, Vite
- Tailwind CSS, Lucide Icons
- MediaPipe Tasks Vision (`@mediapipe/tasks-vision`)
- `msedge-tts` (o‘zbekcha neural TTS), Gemini API, Groq API (Whisper + Llama 3.3)
- Leaflet (xarita), Supabase (PostgreSQL; `.env` bo‘lmasa mahalliy seed ma'lumotlari ishlaydi)

## Mahalliy ishga tushirish

```bash
npm install
npm run dev
```

Ixtiyoriy `.env` o‘zgaruvchilari:

```env
VITE_SUPABASE_URL=your_supabase_url
VITE_SUPABASE_ANON_KEY=your_supabase_anon_key
VITE_GEMINI_API_KEY=your_gemini_api_key
VITE_GROQ_API_KEY=your_groq_api_key
```
