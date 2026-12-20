import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import type { IncomingMessage, ServerResponse } from 'node:http';

const ttsCache = new Map<string, Buffer>();

function escapeXmlForSsml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function synthesizeUzbekSpeech(text: string, voiceName: string): Promise<Buffer> {
  const key = `${voiceName}:${text}`;
  const cached = ttsCache.get(key);
  if (cached) return cached;

  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voiceName, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    const ssmlSafe = escapeXmlForSsml(text);
    const { audioStream } = tts.toStream(ssmlSafe, { rate: '-4%', pitch: '+0Hz' });
    const chunks: Buffer[] = [];
    for await (const chunk of audioStream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const audio = Buffer.concat(chunks);
    if (audio.length === 0) {
      throw new Error('Empty audio buffer from Edge TTS');
    }
    if (ttsCache.size >= 80) {
      const firstKey = ttsCache.keys().next().value;
      if (firstKey) ttsCache.delete(firstKey);
    }
    ttsCache.set(key, audio);
    return audio;
  } finally {
    try {
      tts.close();
    } catch {
      // ignore close errors
    }
  }
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function uzbekTtsPlugin(): Plugin {
  const handler = async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (!req.url?.startsWith('/api/tts')) {
      next();
      return;
    }

    try {
      let text = '';
      let voice = 'uz-UZ-MadinaNeural';

      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        text = typeof body.text === 'string' ? body.text.trim() : '';
        if (typeof body.voice === 'string' && body.voice.trim()) {
          voice = body.voice.trim();
        }
      } else if (req.method === 'GET') {
        const url = new URL(req.url, 'http://localhost');
        text = (url.searchParams.get('text') ?? '').trim();
        const v = url.searchParams.get('voice');
        if (v) voice = v;
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
        return;
      }

      if (!text) {
        res.statusCode = 400;
        res.end('Missing text');
        return;
      }

      const audio = await synthesizeUzbekSpeech(text.slice(0, 1200), voice);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.end(audio);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: String(err) }));
    }
  };

  return {
    name: 'medlink-uzbek-tts',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), uzbekTtsPlugin()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  optimizeDeps: {
    exclude: ['lucide-react'],
  },
});
