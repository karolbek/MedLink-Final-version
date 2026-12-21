import {
  SEED_DOCTORS,
  SEED_HOSPITALS,
  SEED_MEDICATIONS,
  SEED_PHARMACIES,
} from './seedData';
import { CITIES, formatSum } from './utils';

export type AiProvider = 'auto' | 'gemini' | 'groq' | 'local';
export type TtsEngine = 'auto' | 'uzbek_neural' | 'gemini_tts' | 'google_cloud' | 'browser';
export type SttEngine = 'auto' | 'whisper' | 'gemini_stt' | 'browser';

export interface VoiceAiSettings {
  provider: AiProvider;
  ttsEngine: TtsEngine;
  sttEngine: SttEngine;
  uzbekVoice: 'uz-UZ-MadinaNeural' | 'uz-UZ-SardorNeural';
  geminiApiKey: string;
  groqApiKey: string;
  googleTtsApiKey: string;
  lang: 'uz-UZ' | 'ru-RU';
}

export interface AssistantAction {
  type:
    | 'navigate'
    | 'search_pharmacy'
    | 'open_hospital'
    | 'set_city'
    | 'open_sos'
    | 'toggle_theme'
    | 'stop_speaking'
    | 'eye_on'
    | 'eye_off'
    | 'eye_recenter'
    | 'none';
  target?: string;
}

export interface AssistantResponse {
  reply: string;
  action: AssistantAction;
  source: 'gemini' | 'groq' | 'local';
  aborted?: boolean;
}

const SETTINGS_KEY = 'medlink-voice-ai-settings';

export function loadVoiceAiSettings(): VoiceAiSettings {
  let saved: Partial<VoiceAiSettings> = {};
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) saved = JSON.parse(raw) as Partial<VoiceAiSettings>;
  } catch {
    // ignore storage errors
  }
  return {
    provider: saved.provider ?? 'auto',
    ttsEngine: saved.ttsEngine ?? 'auto',
    sttEngine: saved.sttEngine ?? 'auto',
    uzbekVoice: saved.uzbekVoice ?? 'uz-UZ-MadinaNeural',
    geminiApiKey:
      saved.geminiApiKey ?? (import.meta.env.VITE_GEMINI_API_KEY as string | undefined) ?? '',
    groqApiKey:
      saved.groqApiKey ?? (import.meta.env.VITE_GROQ_API_KEY as string | undefined) ?? '',
    googleTtsApiKey:
      saved.googleTtsApiKey ?? (import.meta.env.VITE_GOOGLE_TTS_API_KEY as string | undefined) ?? '',
    lang: saved.lang ?? 'uz-UZ',
  };
}

export function saveVoiceAiSettings(settings: VoiceAiSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage errors
  }
}

// ============================================================================
// SINGLETON AUDIO & REQUEST LOCK (Single Audio Source + AbortController)
// ============================================================================
let activeAudio: HTMLAudioElement | null = null;
let activeAudioUrl: string | null = null;
let activeTtsAbort: AbortController | null = null;
let activeAiAbort: AbortController | null = null;
let activeSttAbort: AbortController | null = null;
let speechRunId = 0;
let isAudioEngineActive = false;

export function isCurrentlySpeakingAudio(): boolean {
  return isAudioEngineActive;
}

export function abortPendingAiRequests() {
  if (activeAiAbort) {
    activeAiAbort.abort();
    activeAiAbort = null;
  }
}

export function abortPendingSttRequests() {
  if (activeSttAbort) {
    activeSttAbort.abort();
    activeSttAbort = null;
  }
}

export function stopSpeaking() {
  speechRunId += 1;

  if (activeTtsAbort) {
    activeTtsAbort.abort();
    activeTtsAbort = null;
  }

  if (activeAudio) {
    try {
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.pause();
      activeAudio.src = '';
    } catch {
      // ignore
    }
    activeAudio = null;
  }

  if (activeAudioUrl) {
    URL.revokeObjectURL(activeAudioUrl);
    activeAudioUrl = null;
  }

  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }

  isAudioEngineActive = false;
}

const UZ_MONTHS = [
  'yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun',
  'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr',
];

export function stripMarkdownAndEmojis(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_`~#>|]/g, ' ')
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const UZ_ONES = ['', 'bir', 'ikki', 'uch', "to'rt", 'besh', 'olti', 'yetti', 'sakkiz', "to'qqiz"];
const UZ_TENS = ['', "o'n", 'yigirma', "o'ttiz", 'qirq', 'ellik', 'oltmish', 'yetmish', 'sakson', "to'qson"];

function threeDigitsToUzbek(n: number): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const rem = n % 100;
  const t = Math.floor(rem / 10);
  const o = rem % 10;
  if (h > 0) parts.push(h === 1 ? 'bir yuz' : `${UZ_ONES[h]} yuz`);
  if (t > 0) parts.push(UZ_TENS[t]);
  if (o > 0) parts.push(UZ_ONES[o]);
  return parts.join(' ');
}

function numberToUzbekWords(rawNum: number): string {
  if (!Number.isFinite(rawNum) || rawNum < 0 || rawNum > 999_999_999) {
    return String(rawNum);
  }
  const n = Math.floor(rawNum);
  if (n === 0) return 'nol';

  const parts: string[] = [];
  const millions = Math.floor(n / 1_000_000);
  const thousands = Math.floor((n % 1_000_000) / 1000);
  const rest = n % 1000;

  if (millions > 0) parts.push(`${threeDigitsToUzbek(millions)} million`);
  if (thousands > 0) parts.push(`${threeDigitsToUzbek(thousands)} ming`);
  if (rest > 0) parts.push(threeDigitsToUzbek(rest));
  return parts.join(' ');
}

const CYRILLIC_SPEECH_MAP: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', ғ: "g'", д: 'd', е: 'e', ё: 'yo',
  ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', қ: 'q', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ў: "o'",
  ф: 'f', х: 'x', ҳ: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh',
  ъ: "'", ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya',
  А: 'A', Б: 'B', В: 'V', Г: 'G', Ғ: "G'", Д: 'D', Е: 'E', Ё: 'Yo',
  Ж: 'J', З: 'Z', И: 'I', Й: 'Y', К: 'K', Қ: 'Q', Л: 'L', М: 'M',
  Н: 'N', О: 'O', П: 'P', Р: 'R', С: 'S', Т: 'T', У: 'U', Ў: "O'",
  Ф: 'F', Х: 'X', Ҳ: 'H', Ц: 'Ts', Ч: 'Ch', Ш: 'Sh', Щ: 'Sh',
  Ъ: "'", Ы: 'I', Ь: '', Э: 'E', Ю: 'Yu', Я: 'Ya',
};

function transliterateCyrillicToUzbekLatin(input: string): string {
  // Handle word-initial 'Е'/'е' -> 'Ye'/'ye' and 'Ц' in medical words like Парацетамол -> Paratsetamol
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if ((ch === 'е' || ch === 'Е') && (i === 0 || /[\s"'(\-]/.test(input[i - 1]))) {
      out += ch === 'Е' ? 'Ye' : 'ye';
    } else {
      out += CYRILLIC_SPEECH_MAP[ch] ?? ch;
    }
  }
  return out;
}

function normalizeForUzbekSpeech(text: string): string {
  let s = stripMarkdownAndEmojis(text);
  // 1. Ensure NO Cyrillic leaks into uz-UZ-MadinaNeural (which skips Cyrillic!)
  s = transliterateCyrillicToUzbekLatin(s);

  // 2. Unify apostrophes temporarily to ASCII ' for rule matching
  s = s.replace(/[\u00A0\u202F]/g, ' ').replace(/[‘’`ʻʼ]/g, "'");

  // 3. Phonetic adaptation of brand/medical acronyms and loanwords for pure Uzbek accent
  s = s
    .replace(/\bMedLink\b/gi, 'Medlink')
    .replace(/\bInternational Clinic MedLine\b/gi, 'Interneshnl Klinik Medlayn')
    .replace(/\bcheck-up\b/gi, 'chekap')
    .replace(/\bMRT\b/g, 'Em Er Te')
    .replace(/\bKT\b/g, 'Ka Te')
    .replace(/\bUST\b/g, 'U Es Te')
    .replace(/\bEMG\b/g, 'E Em Ge')
    .replace(/\bSOS\b/g, 'Sos')
    .replace(/\bML-/g, 'Em El ')
    .replace(/24\/7/g, "yigirma to'rt soat")
    .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_m, y, mo, d) => {
      const mIdx = Number(mo) - 1;
      const monthName = UZ_MONTHS[mIdx] ?? mo;
      return `${numberToUzbekWords(Number(y))}-yil ${numberToUzbekWords(Number(d))}-${monthName}`;
    })
    .replace(/\b103\b/g, 'bir yuz uch')
    .replace(/\b105\b/g, 'bir yuz besh')
    // Decimal numbers like 4.8 -> to'rt butun sakkiz
    .replace(/\b(\d+)\.(\d+)\b/g, (_m, a, b) => {
      return `${numberToUzbekWords(Number(a))} butun ${numberToUzbekWords(Number(b))}`;
    })
    // Grouped numbers like "12 000", "120 000", "9 500", or plain integers
    .replace(/\b\d{1,3}(?: \d{3})+\b|\b\d+\b/g, (numStr) => {
      const val = Number(numStr.replace(/\s+/g, ''));
      return numberToUzbekWords(val);
    })
    .replace(/([a-zA-Z0-9])\s*km\b/gi, '$1 kilometr')
    .replace(/([a-zA-Z0-9])\s*mg\b/gi, '$1 milligramm')
    .replace(/([a-zA-Z0-9])\s*g\b/gi, '$1 gramm')
    // 4. Convert o' / g' to standard Uzbek Unicode oʻ / gʻ (\u02BB), and tutuq belgisi ' to \u02BC
    .replace(/([oOgG])'/g, '$1\u02BB')
    .replace(/'/g, '\u02BC')
    .replace(/\s+/g, ' ')
    .trim();

  return s;
}

function uzbekLatinToCyrillic(text: string): string {
  return normalizeForUzbekSpeech(text)
    .replace(/[\u02BB\u02BC]/g, "'")
    .replace(/o'/gi, (m) => (m[0] === 'O' ? 'Ў' : 'ў'))
    .replace(/g'/gi, (m) => (m[0] === 'G' ? 'Ғ' : 'ғ'))
    .replace(/sh/gi, (m) => (m[0] === 'S' ? 'Ш' : 'ш'))
    .replace(/ch/gi, (m) => (m[0] === 'C' ? 'Ч' : 'ч'))
    .replace(/ng/gi, (m) => (m[0] === 'N' ? 'Нг' : 'нг'))
    .replace(/ya/gi, (m) => (m[0] === 'Y' ? 'Я' : 'я'))
    .replace(/yo/gi, (m) => (m[0] === 'Y' ? 'Ё' : 'ё'))
    .replace(/yu/gi, (m) => (m[0] === 'Y' ? 'Ю' : 'ю'))
    .replace(/ye/gi, (m) => (m[0] === 'Y' ? 'Е' : 'е'))
    .replace(/[a-zA-Z']/g, (ch) => {
      const map: Record<string, string> = {
        a: 'а', b: 'б', d: 'д', e: 'э', f: 'ф', g: 'г', h: 'ҳ', i: 'и',
        j: 'ж', k: 'к', l: 'л', m: 'м', n: 'н', o: 'о', p: 'п', q: 'қ',
        r: 'р', s: 'с', t: 'т', u: 'у', v: 'в', x: 'х', y: 'й', z: 'з',
        A: 'А', B: 'Б', D: 'Д', E: 'Э', F: 'Ф', G: 'Г', H: 'Ҳ', I: 'И',
        J: 'Ж', K: 'К', L: 'Л', M: 'М', N: 'Н', O: 'О', P: 'П', Q: 'Қ',
        R: 'Р', S: 'С', T: 'Т', U: 'У', V: 'В', X: 'Х', Y: 'Й', Z: 'З',
        "'": 'ъ',
      };
      return map[ch] ?? ch;
    });
}

function playAudioBlob(blob: Blob, runId: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (runId !== speechRunId) {
      resolve(false);
      return;
    }

    // Strict Single Audio Source: ensure Web Speech API cannot overlap
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }

    const url = URL.createObjectURL(blob);
    activeAudioUrl = url;
    const audio = new Audio(url);
    activeAudio = audio;

    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      if (activeAudio === audio) {
        audio.onended = null;
        audio.onerror = null;
        activeAudio = null;
      }
      if (activeAudioUrl === url) {
        URL.revokeObjectURL(url);
        activeAudioUrl = null;
      }
      resolve(ok);
    };

    const guard = setTimeout(() => finish(true), 20000);
    audio.onended = () => finish(true);
    audio.onerror = () => finish(false);
    audio.play().catch(() => finish(false));
  });
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function wrapPcm16ToWav(pcmBytes: Uint8Array, sampleRate = 24000): Blob {
  const buffer = new ArrayBuffer(44 + pcmBytes.byteLength);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcmBytes.byteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcmBytes.byteLength, true);

  new Uint8Array(buffer, 44).set(pcmBytes);
  return new Blob([buffer], { type: 'audio/wav' });
}

async function fetchUzbekNeuralBlob(
  text: string,
  voiceName: string,
  runId: number,
  signal: AbortSignal
): Promise<Blob | null> {
  try {
    const res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: voiceName }),
      signal,
    });
    if (!res.ok || runId !== speechRunId) return null;
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('audio')) return null;
    const blob = await res.blob();
    if (blob.size < 100 || runId !== speechRunId) return null;
    return blob;
  } catch {
    return null;
  }
}

async function tryUzbekNeuralTts(
  text: string,
  voiceName: string,
  runId: number,
  signal: AbortSignal,
  prefetchedBlob?: Promise<Blob | null>
): Promise<boolean> {
  const blob = prefetchedBlob
    ? await prefetchedBlob
    : await fetchUzbekNeuralBlob(text, voiceName, runId, signal);
  if (!blob || runId !== speechRunId || signal.aborted) return false;
  return await playAudioBlob(blob, runId);
}

async function tryGeminiTts(
  text: string,
  geminiKey: string,
  runId: number,
  signal: AbortSignal
): Promise<boolean> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `Quyidagi matnni sof adabiy o'zbek tilida, xorijiy aksentsiz, tabiiy va ravon o'zbekcha talaffuz bilan o'qi (oʻ va gʻ tovushlarini o'zbekcha ayt): ${text}`,
                },
              ],
            },
          ],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: 'Kore' },
              },
            },
          },
        }),
      }
    );
    if (!res.ok || runId !== speechRunId) return false;
    const json = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }>;
        };
      }>;
    };
    const inline = json.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline?.data || runId !== speechRunId) return false;

    const bytes = base64ToUint8Array(inline.data);
    const mime = inline.mimeType ?? 'audio/wav';
    const blob =
      mime.includes('L16') || mime.includes('pcm')
        ? wrapPcm16ToWav(bytes, 24000)
        : new Blob([bytes.buffer as ArrayBuffer], { type: mime });
    return await playAudioBlob(blob, runId);
  } catch {
    return false;
  }
}

async function tryGoogleCloudTts(
  text: string,
  googleKey: string,
  runId: number,
  signal: AbortSignal
): Promise<boolean> {
  try {
    const res = await fetch(
      `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(googleKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          input: { text: uzbekLatinToCyrillic(text) },
          voice: { languageCode: 'ru-RU', ssmlGender: 'FEMALE' },
          audioConfig: { audioEncoding: 'MP3', speakingRate: 0.98 },
        }),
      }
    );
    if (!res.ok || runId !== speechRunId) return false;
    const json = (await res.json()) as { audioContent?: string };
    if (!json.audioContent || runId !== speechRunId) return false;
    const bytes = base64ToUint8Array(json.audioContent);
    return await playAudioBlob(
      new Blob([bytes.buffer as ArrayBuffer], { type: 'audio/mp3' }),
      runId
    );
  } catch {
    return false;
  }
}

function pickBestVoice(lang: string): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;

  const prefix = lang.slice(0, 2).toLowerCase();
  return (
    voices.find((v) => v.lang.toLowerCase().startsWith(prefix) && v.name.includes('Google')) ??
    voices.find((v) => v.lang.toLowerCase().startsWith(prefix)) ??
    voices.find((v) => v.lang.toLowerCase().startsWith('ru') && v.name.includes('Google')) ??
    voices.find((v) => v.lang.toLowerCase().startsWith('ru')) ??
    voices.find((v) => v.name.includes('Google')) ??
    voices[0]
  );
}

function splitIntoSpeechChunks(text: string): string[] {
  const parts = text
    .split(/(?<=[.!?])\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= 1) return [text];

  const chunks: string[] = [];
  let current = '';
  for (const part of parts) {
    if (current && current.length + part.length > 190) {
      chunks.push(current);
      current = part;
    } else {
      current = current ? `${current} ${part}` : part;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function speakSingleChunk(
  speechText: string,
  runId: number,
  signal: AbortSignal,
  options?: Partial<VoiceAiSettings>,
  prefetchedNeuralBlob?: Promise<Blob | null>
): Promise<boolean> {
  if (runId !== speechRunId || signal.aborted) return false;

  const engine = options?.ttsEngine ?? 'auto';
  const lang = options?.lang ?? 'uz-UZ';
  const voiceName =
    lang === 'ru-RU'
      ? 'ru-RU-SvetlanaNeural'
      : options?.uzbekVoice ?? 'uz-UZ-MadinaNeural';

  // 1. Gemini TTS (if explicitly selected)
  if (engine === 'gemini_tts' && options?.geminiApiKey?.trim()) {
    console.log('[VoiceAssistant] TTS: Gemini Audio (Kore)');
    const ok = await tryGeminiTts(speechText, options.geminiApiKey.trim(), runId, signal);
    if (ok || runId !== speechRunId || signal.aborted) return ok;
  }

  if (engine === 'auto' || engine === 'uzbek_neural') {
    console.log(`[VoiceAssistant] TTS: ${voiceName} -> "${speechText}"`);
    const ok = await tryUzbekNeuralTts(
      speechText,
      voiceName,
      runId,
      signal,
      prefetchedNeuralBlob
    );
    if (ok || runId !== speechRunId || signal.aborted) return ok;
  }

  if (engine === 'auto' && options?.geminiApiKey?.trim()) {
    console.log('[VoiceAssistant] TTS zaxira: Gemini Audio');
    const ok = await tryGeminiTts(speechText, options.geminiApiKey.trim(), runId, signal);
    if (ok || runId !== speechRunId || signal.aborted) return ok;
  }

  if ((engine === 'google_cloud' || engine === 'auto') && options?.googleTtsApiKey?.trim()) {
    console.log('[VoiceAssistant] TTS zaxira: Google Cloud');
    const ok = await tryGoogleCloudTts(speechText, options.googleTtsApiKey.trim(), runId, signal);
    if (ok || runId !== speechRunId || signal.aborted) return ok;
  }

  console.warn('[VoiceAssistant] TTS zaxira: Brauzer speechSynthesis ishlatilmoqda');

  // Fallback Browser SpeechSynthesis (only reached if NO backend audio played)
  if (
    typeof window === 'undefined' ||
    !('speechSynthesis' in window) ||
    runId !== speechRunId ||
    signal.aborted
  ) {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    try {
      // Mandatory cancel before speaking to avoid queued double speech
      window.speechSynthesis.cancel();

      const voice = pickBestVoice(lang);
      const isUzVoice = voice?.lang.toLowerCase().startsWith('uz');
      const isRuVoice = voice?.lang.toLowerCase().startsWith('ru');
      const finalText = !isUzVoice && isRuVoice ? uzbekLatinToCyrillic(speechText) : speechText;

      const utterance = new SpeechSynthesisUtterance(finalText);
      if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
      } else {
        utterance.lang = lang;
      }
      utterance.rate = 0.96;
      utterance.pitch = 1.0;

      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve(ok);
      };

      const guard = setTimeout(
        () => done(true),
        Math.min(15000, Math.max(3000, finalText.length * 110))
      );
      utterance.onend = () => done(true);
      utterance.onerror = () => done(false);

      if (runId !== speechRunId || signal.aborted) {
        done(false);
        return;
      }
      window.speechSynthesis.speak(utterance);
    } catch {
      resolve(false);
    }
  });
}

export async function speakText(
  text: string,
  options?: Partial<VoiceAiSettings>
): Promise<boolean> {
  if (isAudioEngineActive) {
    console.warn(
      '[VoiceAssistant] Ogohlantirish: Ikkinchi audio ijro urinishi bloklandi va oldingi audio to‘xtatildi.'
    );
  }
  stopSpeaking();

  const runId = speechRunId;
  const controller = new AbortController();
  activeTtsAbort = controller;
  isAudioEngineActive = true;

  const speechText = normalizeForUzbekSpeech(text);
  if (!speechText) {
    isAudioEngineActive = false;
    return false;
  }

  try {
    const chunks = splitIntoSpeechChunks(speechText);
    const engine = options?.ttsEngine ?? 'auto';
    const lang = options?.lang ?? 'uz-UZ';
    const voiceName =
      lang === 'ru-RU'
        ? 'ru-RU-SvetlanaNeural'
        : options?.uzbekVoice ?? 'uz-UZ-MadinaNeural';
    const canPrefetchNeural = engine === 'auto' || engine === 'uzbek_neural';

    let nextPrefetch: Promise<Blob | null> | undefined = canPrefetchNeural
      ? fetchUzbekNeuralBlob(chunks[0], voiceName, runId, controller.signal)
      : undefined;

    let playedAny = false;
    for (let i = 0; i < chunks.length; i++) {
      if (runId !== speechRunId || controller.signal.aborted) break;
      const currentPrefetch = nextPrefetch;
      nextPrefetch =
        canPrefetchNeural && i + 1 < chunks.length
          ? fetchUzbekNeuralBlob(chunks[i + 1], voiceName, runId, controller.signal)
          : undefined;
      const ok = await speakSingleChunk(
        chunks[i],
        runId,
        controller.signal,
        options,
        currentPrefetch
      );
      if (ok) playedAny = true;
    }
    return playedAny;
  } finally {
    if (runId === speechRunId) {
      isAudioEngineActive = false;
      if (activeTtsAbort === controller) activeTtsAbort = null;
    }
  }
}

export async function transcribeWithWhisper(
  audioBlob: Blob,
  groqApiKey: string,
  lang: 'uz-UZ' | 'ru-RU' = 'uz-UZ',
  signal?: AbortSignal
): Promise<string | null> {
  const key = groqApiKey.trim();
  if (!key || audioBlob.size < 1200) return null;

  try {
    const form = new FormData();
    const ext = audioBlob.type.includes('mp4')
      ? 'mp4'
      : audioBlob.type.includes('ogg')
        ? 'ogg'
        : 'webm';
    form.append('file', audioBlob, `speech.${ext}`);
    form.append('model', 'whisper-large-v3-turbo');
    form.append('language', lang === 'ru-RU' ? 'ru' : 'uz');
    form.append(
      'prompt',
      "MedLink, dorixona, shifoxona, klinika, xarita, qabulga yozilish, Paratsetamol, Nurofen, Augmentin, Sitirizin, Omeprazol, Aspirin, Validol, kardiolog, stomatolog, pediatr, nevrolog, jarroh, tez yordam 103, ha kerak, yo'q rahmat, Toshkent, Samarqand, Urganch, Buxoro, Farg'ona, Namangan."
    );
    form.append('temperature', '0');

    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
      },
      body: form,
      signal,
    });

    if (!res.ok) return null;
    const data = (await res.json()) as { text?: string };
    const text = (data.text ?? '').trim();
    const lower = text.toLowerCase();
    if (
      !text ||
      lower === 'you' ||
      lower === 'thank you.' ||
      lower === 'thanks for watching!' ||
      lower.includes('subtitles by')
    ) {
      return null;
    }
    return text;
  } catch {
    return null;
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function transcribeWithGeminiAudio(
  audioBlob: Blob,
  geminiApiKey: string,
  lang: 'uz-UZ' | 'ru-RU' = 'uz-UZ',
  signal?: AbortSignal
): Promise<string | null> {
  const key = geminiApiKey.trim();
  if (!key || audioBlob.size < 1200) return null;

  try {
    const base64 = await blobToBase64(audioBlob);
    const mimeType = (audioBlob.type || 'audio/webm').split(';')[0];
    const prompt =
      lang === 'ru-RU'
        ? "Transkribirovat audio tol'ko tekstom na russkom ili uzbekskom yazyke bez kommentariev. Esli rechi net, verni pustuyu stroku."
        : "Ushbu audiodagi o'zbekcha nutqni faqat toza o'zbek lotin matniga aylantir (izohsiz, faqat aytilgan so'zlarni yoz). Kontekst so'zlari: MedLink, dorixona, shifoxona, klinika, xarita, qabulga yozilish, Paratsetamol, Nurofen, Augmentin, Sitirizin, Omeprazol, Aspirin, Validol, kardiolog, stomatolog, pediatr, nevrolog, jarroh, tez yordam 103, ha kerak, yo'q rahmat. Agar nutq bo'lmasa bo'sh satr qaytar.";

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inlineData: { mimeType, data: base64 } },
              ],
            },
          ],
          generationConfig: { temperature: 0 },
        }),
      }
    );

    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = (data.candidates?.[0]?.content?.parts?.[0]?.text ?? '').trim();
    if (!text || text === '""' || text === "''") return null;
    return text.replace(/^["']|["']$/g, '').trim();
  } catch {
    return null;
  }
}

export async function transcribeSpeechAudio(
  audioBlob: Blob,
  settings: VoiceAiSettings
): Promise<string | null> {
  abortPendingSttRequests();
  const controller = new AbortController();
  activeSttAbort = controller;

  const groqKey = settings.groqApiKey.trim();
  const geminiKey = settings.geminiApiKey.trim();

  try {
    if (settings.sttEngine === 'gemini_stt') {
      return geminiKey
        ? await transcribeWithGeminiAudio(audioBlob, geminiKey, settings.lang, controller.signal)
        : null;
    }

    if (settings.sttEngine === 'whisper') {
      return groqKey
        ? await transcribeWithWhisper(audioBlob, groqKey, settings.lang, controller.signal)
        : null;
    }

    if (groqKey) {
      const res = await transcribeWithWhisper(audioBlob, groqKey, settings.lang, controller.signal);
      if (res || controller.signal.aborted) return res;
    }

    if (geminiKey) {
      const res = await transcribeWithGeminiAudio(
        audioBlob,
        geminiKey,
        settings.lang,
        controller.signal
      );
      if (res) return res;
    }

    return null;
  } finally {
    if (activeSttAbort === controller) activeSttAbort = null;
  }
}

function buildCatalogContext(): string {
  const pharmacies = SEED_PHARMACIES.map(
    (p) => `${p.id}: ${p.name} (${p.city}, ${p.address}, ${p.is_247 ? '24/7' : `${p.open_time}-${p.close_time}`}, yetkazib berish: ${p.has_delivery ? 'ha' : 'yoq'})`
  ).join('\n');

  const meds = SEED_MEDICATIONS.map((m) => {
    const ph = SEED_PHARMACIES.find((p) => p.id === m.pharmacy_id);
    return `${m.name} (${m.generic_name ?? ''}) - ${m.price} so'm, ${m.in_stock ? 'bor' : 'tugagan'} @ ${ph?.name ?? m.pharmacy_id} (${ph?.city ?? ''})`;
  }).join('\n');

  const hospitals = SEED_HOSPITALS.map(
    (h) => `${h.id}: ${h.name} (${h.type}, ${h.city}, ${h.address}, yo'nalishlar: ${h.specialties.join(', ')})`
  ).join('\n');

  const doctors = SEED_DOCTORS.map((d) => {
    const h = SEED_HOSPITALS.find((x) => x.id === d.hospital_id);
    return `${d.name} (${d.specialty}, ${d.experience_years} yil, ${d.consultation_price} so'm) @ ${h?.name ?? d.hospital_id}`;
  }).join('\n');

  return `SAYT BO'LIMLARI (routes):
- "/" — Bosh sahifa
- "/pharmacies" — Dorixonalar va dorilar qidiruvi
- "/hospitals" — Shifoxonalar, klinikalar va qabulga yozilish
- "/hospitals?book=1" — Onlayn qabulga yozilish oynasini ochish
- "/hospitals/:id" — Tanlangan klinika sahifasi (masalan /hospitals/h-2)
- "/map" — Xarita (dorixonalar va shifoxonalar joylashuvi)

SHAHARLAR: ${CITIES.join(', ')}

DORIXONALAR:
${pharmacies}

DORILAR:
${meds}

SHIFOXONALAR:
${hospitals}

SHIFOKORLAR:
${doctors}`;
}

const SYSTEM_PROMPT = `Sen o'zbek tilida so'zlashuvchi ovozli yordamchisan. Foydalanuvchiga qisqa, aniq, do'stona va ravon o'zbek tilida (lotin alifbosida) javob ber.

QAT'IY QOIDALAR:
1. FAQAT MedLink sayti doirasidagi savollarga javob ber: dorixonalar, dorilar narxi va mavjudligi, shifoxonalar, klinikalar, shifokorlar, onlayn qabulga yozilish, xarita, shahar tanlash, 103 tez yordam va sayt bo'limlariga o'tish.
2. Agar foydalanuvchi saytga aloqasi bo'lmagan mavzuda so'rasa, qat'iyan rad et va: "Kechirasiz, men faqat MedLink sayti doirasida — dorixonalar, dorilar, klinikalar, shifokorlar, xarita va bir yuz uch tez yordam bo'yicha yordam bera olaman." deb javob ber.
3. Javobni FAQAT tabiiy, sodda o'zbek lotin alifbosida yoz: markdown belgilari (*, **, #, _), emoji va havolalarni ASLO ishlatma, chunki matn ovozli o'qiladi. Raqamlarni va qisqartmalarni talaffuzga qulay yoz (masalan "o'n besh ming so'm" yoki "15 000 so'm").
4. Javobni FAQAT quyidagi JSON formatida qaytar:
{
  "reply": "O'zbekcha tabiiy javob matni",
  "action": {
    "type": "navigate" | "search_pharmacy" | "open_hospital" | "set_city" | "open_sos" | "toggle_theme" | "none",
    "target": "mos qiymat (masalan '/pharmacies', '/hospitals', '/map', '/', '/hospitals?book=1', dori nomi, klinika id si masalan 'h-2', yoki shahar nomi)"
  }
}

${buildCatalogContext()}`;

function parseAiJson(raw: string): Omit<AssistantResponse, 'source'> | null {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : raw) as {
      reply?: string;
      action?: { type?: AssistantAction['type']; target?: string };
    };
    if (!parsed.reply) return null;
    return {
      reply: stripMarkdownAndEmojis(parsed.reply),
      action: {
        type: parsed.action?.type ?? 'none',
        target: parsed.action?.target,
      },
    };
  } catch {
    return null;
  }
}

async function callGemini(
  userText: string,
  history: { role: 'user' | 'assistant'; text: string }[],
  apiKey: string,
  signal: AbortSignal
): Promise<AssistantResponse | null> {
  try {
    const contents = [
      ...history.slice(-6).map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.text }],
      })),
      { role: 'user', parts: [{ text: userText }] },
    ];

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents,
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json',
          },
        }),
      }
    );

    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    const parsed = parseAiJson(text);
    if (!parsed) return null;
    return { ...parsed, source: 'gemini' };
  } catch {
    return null;
  }
}

async function callGroq(
  userText: string,
  history: { role: 'user' | 'assistant'; text: string }[],
  apiKey: string,
  signal: AbortSignal
): Promise<AssistantResponse | null> {
  try {
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...history.slice(-6).map((m) => ({
        role: m.role,
        content: m.text,
      })),
      { role: 'user', content: userText },
    ];

    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal,
      body: JSON.stringify({
        model: 'llama-3.3-70b-versatile',
        messages,
        temperature: 0.2,
        response_format: { type: 'json_object' },
      }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content ?? '';
    const parsed = parseAiJson(text);
    if (!parsed) return null;
    return { ...parsed, source: 'groq' };
  } catch {
    return null;
  }
}

const CYRILLIC_TO_LATIN_MAP: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', ғ: "g'", д: 'd', е: 'e', ё: 'yo',
  ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', қ: 'q', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ў: "o'",
  ф: 'f', х: 'x', ҳ: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh',
  ъ: "'", ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

export function normalizeUzbekInput(input: string): string {
  let s = input
    .toLowerCase()
    .replace(/[‘’`ʻʼ]/g, "'")
    .trim();

  let converted = '';
  for (const ch of s) {
    converted += CYRILLIC_TO_LATIN_MAP[ch] ?? ch;
  }
  s = converted
    .replace(/\s+/g, ' ')
    .replace(/\b(darxona|dorxona|dorihona|dorixana|dorixon|dori xona|dori xana)\b/g, 'dorixona')
    .replace(/\b(shifohona|shifo xona|shifahona|shifoxana|shifokorxona)\b/g, 'shifoxona')
    .replace(/\b(harita|karita|xarta|harta)\b/g, 'xarita')
    .replace(/\b(tez yordam|tez erdam|tez yordom|tezyordam)\b/g, 'tez yordam')
    .replace(/\b(parasetamol|paratsetamol|parastamol|parasitamol)\b/g, 'paratsetamol')
    .replace(/\b(nerofen|nurofin|nyurofen)\b/g, 'nurofen')
    .replace(/\b(qollanma|qullanma|kollanma|yoriqnoma|yo'riq noma)\b/g, "qo'llanma")
    .replace(/\b(kardiolok|kardiyolog)\b/g, 'kardiolog')
    .replace(/\b(stomotolog|stamatolog)\b/g, 'stomatolog')
    .replace(/\b(nevrolok|nevropatolog)\b/g, 'nevrolog');

  return s.trim();
}

const COMMAND_OVERRIDE_WORDS = [
  "to'xta", 'toxta', 'stop', 'bas', 'jim', 'dorixona', 'shifoxona', 'klinika',
  'xarita', '103', 'ha', "yo'q", 'yoq', "qo'llanma", 'yordam', 'paratsetamol',
];

export function isLikelySelfEcho(heardText: string, aiSpokenText: string): boolean {
  const heard = normalizeUzbekInput(heardText);
  const spoken = normalizeUzbekInput(aiSpokenText);
  if (!heard || !spoken) return false;
  if (COMMAND_OVERRIDE_WORDS.some((w) => heard.includes(w))) return false;
  if (spoken.includes(heard) && heard.length >= 4) return true;

  const heardWords = heard.split(' ').filter((w) => w.length >= 3);
  if (heardWords.length === 0) return false;
  const matched = heardWords.filter((w) => spoken.includes(w)).length;
  return matched / heardWords.length >= 0.65;
}

export function runLocalSiteAssistant(userText: string): AssistantResponse {
  const q = normalizeUzbekInput(userText);

  if (
    q === "to'xta" ||
    q === 'toxta' ||
    q === 'stop' ||
    q === 'bas' ||
    q === 'jim' ||
    q.includes('gapirma') ||
    q.includes("ovozni o'chir")
  ) {
    return {
      reply: "Xo'p, tinglayapman.",
      action: { type: 'stop_speaking' },
      source: 'local',
    };
  }

  if (
    q.includes("ko'z") ||
    q.includes('koz') ||
    q.includes('nigoh') ||
    q.includes('eye')
  ) {
    if (q.includes("o'chir") || q.includes('ochir') || q.includes('stop') || q.includes("to'xtat")) {
      return {
        reply: "Ko'z orqali boshqaruv o'chirildi.",
        action: { type: 'eye_off' },
        source: 'local',
      };
    }
    if (q.includes('mosla') || q.includes('markaz') || q.includes('kalibr')) {
      return {
        reply: "To'g'riga qarang, ko'z kursori markazga moslanmoqda.",
        action: { type: 'eye_recenter' },
        source: 'local',
      };
    }
    return {
      reply: "Ko'z orqali boshqaruv yoqildi. Qayerga qarasangiz kursor shu yerga yuradi, bir sekund tursangiz ochiladi.",
      action: { type: 'eye_on' },
      source: 'local',
    };
  }

  if (
    q.includes('103') ||
    q.includes('tez yordam') ||
    q.includes('sos') ||
    q.includes('shoshilinch') ||
    q.includes('skoraya')
  ) {
    return {
      reply: "Shoshilinch 103 tez yordam oynasi ochildi. Zarur bo'lsa 103 ga qo'ng'iroq qiling.",
      action: { type: 'open_sos' },
      source: 'local',
    };
  }

  for (const c of CITIES) {
    const normalizedCity = normalizeUzbekInput(c);
    if (c !== 'Barcha shaharlar' && q.includes(normalizedCity.replace("'", ''))) {
      return {
        reply: `Shahar ${c} ga o'zgartirildi.`,
        action: { type: 'set_city', target: c },
        source: 'local',
      };
    }
    if (q.includes(normalizedCity)) {
      return {
        reply: `Shahar ${c} ga o'zgartirildi.`,
        action: { type: 'set_city', target: c },
        source: 'local',
      };
    }
  }

  if (
    q.includes('tungi') ||
    q.includes('qorong') ||
    q.includes('yorug') ||
    q.includes('kunduzgi') ||
    q.includes('mavzu') ||
    q.includes('temniy') ||
    q.includes('svetliy')
  ) {
    return {
      reply: "Sayt mavzusi o'zgartirildi.",
      action: { type: 'toggle_theme' },
      source: 'local',
    };
  }

  const matchedMed = SEED_MEDICATIONS.filter((m) => {
    const name = normalizeUzbekInput(m.name);
    const generic = normalizeUzbekInput(m.generic_name ?? '');
    const firstWord = name.split(' ')[0];
    const genericFirst = generic.split(' ')[0];
    return (
      (firstWord.length >= 4 && q.includes(firstWord)) ||
      (genericFirst.length >= 4 && q.includes(genericFirst))
    );
  }).sort((a, b) => a.price - b.price);

  if (matchedMed.length > 0) {
    const cheapest = matchedMed.find((m) => m.in_stock) ?? matchedMed[0];
    const ph = SEED_PHARMACIES.find((p) => p.id === cheapest.pharmacy_id);
    const searchWord = cheapest.generic_name?.split(' ')[0] || cheapest.name.split(' ')[0];
    return {
      reply: `${cheapest.name} eng arzon ${ph?.name ?? 'dorixonada'} (${ph?.city ?? ''}) ${formatSum(cheapest.price)} turadi. Dorixonalar sahifasini ochyapman.`,
      action: { type: 'search_pharmacy', target: searchWord },
      source: 'local',
    };
  }

  const matchedHospital = SEED_HOSPITALS.find((h) => {
    const words = normalizeUzbekInput(h.name).split(' ').filter((w) => w.length >= 5);
    return words.some((w) => q.includes(w));
  });

  if (matchedHospital) {
    return {
      reply: `${matchedHospital.name} (${matchedHospital.city}, ${matchedHospital.address}) sahifasini ochyapman.`,
      action: { type: 'open_hospital', target: matchedHospital.id },
      source: 'local',
    };
  }

  const matchedDoctor = SEED_DOCTORS.find((d) => {
    const spec = normalizeUzbekInput(d.specialty);
    const name = normalizeUzbekInput(d.name);
    return q.includes(spec.slice(0, 6)) || name.split(' ').some((w) => w.length >= 5 && q.includes(w));
  });

  if (matchedDoctor) {
    const h = SEED_HOSPITALS.find((x) => x.id === matchedDoctor.hospital_id);
    return {
      reply: `${matchedDoctor.specialty} shifokor ${matchedDoctor.name} — ${h?.name ?? ''}, qabul narxi ${formatSum(matchedDoctor.consultation_price)}. Klinika sahifasini ochyapman.`,
      action: { type: 'open_hospital', target: matchedDoctor.hospital_id },
      source: 'local',
    };
  }

  if (q.includes('tish')) {
    return {
      reply: "Tish shifokori, ya'ni stomatologiya xizmatlari mavjud klinikalarni ochyapman.",
      action: { type: 'navigate', target: '/hospitals' },
      source: 'local',
    };
  }

  if (q.includes('yurak') || q.includes('yurag')) {
    return {
      reply: "Kardiologiya va yurak mutaxassislari bo'lgan shifoxonalarni ochyapman.",
      action: { type: 'navigate', target: '/hospitals' },
      source: 'local',
    };
  }

  if (
    q.includes('isitma') ||
    q.includes('harorat') ||
    q.includes("bosh og'ri") ||
    q.includes('boshim') ||
    q.includes('ogri') ||
    q.includes("og'ri")
  ) {
    return {
      reply: "Isitma va og'riq uchun dorilar narxini solishtirishga dorixonalar sahifasini ochyapman.",
      action: { type: 'search_pharmacy', target: 'Paratsetamol' },
      source: 'local',
    };
  }

  if (q.includes('bola') || q.includes('chaqaloq') || q.includes('farzand')) {
    return {
      reply: "Pediatr va bolalar shifokorlari bo'limi uchun klinikalarni ochyapman.",
      action: { type: 'navigate', target: '/hospitals' },
      source: 'local',
    };
  }

  if (q.includes('tahlil') || q.includes('analiz') || q.includes('mrt') || q.includes('rentgen')) {
    return {
      reply: "Laboratoriya va diagnostika markazlarini ochyapman.",
      action: { type: 'navigate', target: '/hospitals' },
      source: 'local',
    };
  }

  if (
    q.includes('qabul') ||
    q.includes('yozil') ||
    q.includes('bron') ||
    q.includes('navbat') ||
    q.includes('zapis')
  ) {
    return {
      reply: "Onlayn qabulga yozilish bo'limini ochyapman.",
      action: { type: 'navigate', target: '/hospitals?book=1' },
      source: 'local',
    };
  }

  if (q.includes('dorixona') || q.includes('aptek') || q.includes('dori')) {
    if (q.includes('24')) {
      return {
        reply: "24/7 ishlaydigan dorixonalar ro'yxatini ochyapman.",
        action: { type: 'navigate', target: '/pharmacies?filter=247' },
        source: 'local',
      };
    }
    return {
      reply: "Dorixonalar va dorilar bo'limiga o'tyapmiz.",
      action: { type: 'navigate', target: '/pharmacies' },
      source: 'local',
    };
  }

  if (
    q.includes('shifoxona') ||
    q.includes('klinika') ||
    q.includes('poliklinika') ||
    q.includes('diagnostika') ||
    q.includes('shifokor') ||
    q.includes('bolnitsa') ||
    q.includes('vrach') ||
    q.includes('doktor')
  ) {
    return {
      reply: "Shifoxonalar va klinikalar bo'limini ochyapman.",
      action: { type: 'navigate', target: '/hospitals' },
      source: 'local',
    };
  }

  if (
    q.includes('xarita') ||
    q.includes('karta') ||
    q.includes('joylashuv') ||
    q.includes('manzil') ||
    q.includes('lokatsiya')
  ) {
    return {
      reply: "Xarita sahifasini ochyapman. Unda barcha dorixona va shifoxonalarni ko'rishingiz mumkin.",
      action: { type: 'navigate', target: '/map' },
      source: 'local',
    };
  }

  if (
    q.includes('bosh sahifa') ||
    q.includes('asosiy') ||
    q.includes('orqaga') ||
    q.includes('uyga') ||
    q.includes('glavnaya')
  ) {
    return {
      reply: 'Bosh sahifaga qaytyapmiz.',
      action: { type: 'navigate', target: '/' },
      source: 'local',
    };
  }

  if (
    q.includes("qo'llanma") ||
    q.includes('qollanma') ||
    q.includes("yo'riqnoma") ||
    q.includes('yoriqnoma') ||
    q.includes('qanday boshqar')
  ) {
    return {
      reply: SITE_CONTROL_GUIDE,
      action: { type: 'none' },
      source: 'local',
    };
  }

  if (q.includes('salom') || q.includes('assalom') || q.includes('yordam') || q.includes('nima qila')) {
    return {
      reply:
        "Salom! Men MedLink ovozli yordamchisiman. Dorixona, dori narxi, klinika, shifokorga yozilish, xarita yoki 103 tez yordam haqida so'rashingiz mumkin.",
      action: { type: 'none' },
      source: 'local',
    };
  }

  return {
    reply:
      "Kechirasiz, men faqat MedLink sayti doirasida — dorixonalar, dorilar, klinikalar, shifokorlar, xarita va 103 tez yordam bo'yicha yordam bera olaman.",
    action: { type: 'none' },
    source: 'local',
  };
}

export async function askMedlinkAssistant(
  userText: string,
  history: { role: 'user' | 'assistant'; text: string }[],
  settings: VoiceAiSettings
): Promise<AssistantResponse> {
  // Abort previous AI HTTP request if user triggered a new request
  abortPendingAiRequests();
  const controller = new AbortController();
  activeAiAbort = controller;

  const tryGemini =
    (settings.provider === 'gemini' || settings.provider === 'auto') &&
    Boolean(settings.geminiApiKey.trim());
  const tryGroq =
    (settings.provider === 'groq' || settings.provider === 'auto') &&
    Boolean(settings.groqApiKey.trim());

  try {
    if (settings.provider === 'groq' && tryGroq) {
      const res = await callGroq(
        userText,
        history,
        settings.groqApiKey.trim(),
        controller.signal
      );
      if (controller.signal.aborted) {
        return { reply: '', action: { type: 'none' }, source: 'local', aborted: true };
      }
      if (res) return res;
    }

    if (tryGemini) {
      const res = await callGemini(
        userText,
        history,
        settings.geminiApiKey.trim(),
        controller.signal
      );
      if (controller.signal.aborted) {
        return { reply: '', action: { type: 'none' }, source: 'local', aborted: true };
      }
      if (res) return res;
    }

    if (tryGroq) {
      const res = await callGroq(
        userText,
        history,
        settings.groqApiKey.trim(),
        controller.signal
      );
      if (controller.signal.aborted) {
        return { reply: '', action: { type: 'none' }, source: 'local', aborted: true };
      }
      if (res) return res;
    }

    if (controller.signal.aborted) {
      return { reply: '', action: { type: 'none' }, source: 'local', aborted: true };
    }
    return runLocalSiteAssistant(userText);
  } finally {
    if (activeAiAbort === controller) activeAiAbort = null;
  }
}

export const SITE_CONTROL_GUIDE =
  "Ovozli yordam yoqildi. MedLink saytini uch usulda boshqarishingiz mumkin. Birinchisi, ovoz orqali: Dorixona, Shifoxona, Xarita, Paratsetamol qancha turadi yoki bir yuz uch tez yordam deng. Ikkinchisi, ko'z orqali: qayerga qarasangiz kursor shu yerga yuradi va bir sekund tursangiz o'zi ochiladi. Uchinchisi, qo'l ishoralari: bir barmoq Bosh sahifa, ikki barmoq Dorixonalar, uch barmoq Shifoxonalar, to'rt barmoq Xarita, musht esa ovozni to'xtatadi. Endi bemalol gapiring!";

export async function getAiSiteControlGuide(
  settings: VoiceAiSettings
): Promise<{ text: string; aborted?: boolean }> {
  const hasAiKey =
    settings.provider !== 'local' &&
    (Boolean(settings.geminiApiKey.trim()) || Boolean(settings.groqApiKey.trim()));

  if (!hasAiKey) return { text: SITE_CONTROL_GUIDE };

  try {
    const prompt =
      "Foydalanuvchi hozirgina MedLink saytida ovozli yordamni yoqdi. Saytni ovoz va qo'l ishoralari bilan qanday boshqarish bo'yicha 3-4 gapdan iborat, aniq va samimiy o'zbekcha qo'llanma aytib ber (dorixona, shifoxona, xarita, dori qidirish, 103 tez yordam va 1-4 barmoq, ochiq kaft, musht ishoralarini eslat).";

    const res = await Promise.race<AssistantResponse | null>([
      askMedlinkAssistant(prompt, [], settings),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);

    if (res?.aborted) return { text: '', aborted: true };
    if (res && res.source !== 'local' && res.reply.trim().length > 30) {
      return { text: stripMarkdownAndEmojis(res.reply) };
    }
  } catch {
    // fallback to deterministic guide
  }

  return { text: SITE_CONTROL_GUIDE };
}
