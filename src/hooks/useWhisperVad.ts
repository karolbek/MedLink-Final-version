import { useEffect, useRef, useState } from 'react';
import {
  abortPendingSttRequests,
  transcribeSpeechAudio,
  type VoiceAiSettings,
} from '@/lib/voiceAi';

interface UseAudioVadOptions {
  enabled: boolean;
  paused: boolean;
  aiSpeaking: boolean;
  stream: MediaStream | null;
  settings: VoiceAiSettings;
  onTranscript: (text: string) => void;
  onBargeIn?: () => void;
}

export function useWhisperVad({
  enabled,
  paused,
  aiSpeaking,
  stream,
  settings,
  onTranscript,
  onBargeIn,
}: UseAudioVadOptions) {
  const [capturingSpeech, setCapturingSpeech] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [micLevel, setMicLevel] = useState(0);

  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const aiSpeakingRef = useRef(aiSpeaking);
  const aiSpeakingSinceRef = useRef(0);
  if (aiSpeaking && !aiSpeakingRef.current) {
    aiSpeakingSinceRef.current = performance.now();
  }
  aiSpeakingRef.current = aiSpeaking;

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const callbackRef = useRef(onTranscript);
  callbackRef.current = onTranscript;
  const bargeInRef = useRef(onBargeIn);
  bargeInRef.current = onBargeIn;

  useEffect(() => {
    const audioTracks = stream?.getAudioTracks() ?? [];
    const hasAudioSttKey =
      Boolean(settings.groqApiKey.trim()) || Boolean(settings.geminiApiKey.trim());
    if (!enabled || audioTracks.length === 0 || !hasAudioSttKey) {
      setCapturingSpeech(false);
      setTranscribing(false);
      setMicLevel(0);
      return;
    }

    const audioStream = new MediaStream([audioTracks[0]]);
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    const source = ctx.createMediaStreamSource(audioStream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);

    const data = new Uint8Array(analyser.fftSize);
    let recorder: MediaRecorder | null = null;
    let chunks: BlobPart[] = [];
    let isRecording = false;
    let speechStartAt = 0;
    let silenceStartAt = 0;
    let bargeInSince = 0;
    let noiseFloor = 0.004;
    let lastLevelUiAt = 0;
    let rafId = 0;
    let disposed = false;

    const pickMime = () => {
      const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      return types.find((t) => MediaRecorder.isTypeSupported(t)) ?? '';
    };

    const stopAndTranscribe = () => {
      if (!recorder || !isRecording) return;
      isRecording = false;
      setCapturingSpeech(false);
      const activeRecorder = recorder;
      recorder = null;
      const speechDuration = performance.now() - speechStartAt;

      activeRecorder.onstop = async () => {
        const blob = new Blob(chunks, { type: activeRecorder.mimeType || 'audio/webm' });
        chunks = [];
        if (disposed || pausedRef.current || speechDuration < 300 || blob.size < 1300) return;

        setTranscribing(true);
        const text = await transcribeSpeechAudio(blob, settingsRef.current);
        if (!disposed) {
          setTranscribing(false);
          if (text && !pausedRef.current) {
            callbackRef.current(text);
          }
        }
      };

      try {
        activeRecorder.stop();
      } catch {
        // ignore
      }
    };

    const startRecording = () => {
      if (isRecording || disposed || pausedRef.current) return;
      try {
        const mime = pickMime();
        const mr = mime
          ? new MediaRecorder(audioStream, { mimeType: mime })
          : new MediaRecorder(audioStream);
        chunks = [];
        mr.ondataavailable = (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        };
        mr.start(200);
        recorder = mr;
        isRecording = true;
        speechStartAt = performance.now();
        silenceStartAt = 0;
        setCapturingSpeech(true);
      } catch {
        // ignore
      }
    };

    const tick = () => {
      if (disposed) return;

      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      if (pausedRef.current) {
        if (isRecording) stopAndTranscribe();
        bargeInSince = 0;
        setMicLevel(0);
        rafId = requestAnimationFrame(tick);
        return;
      }

      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const norm = (data[i] - 128) / 128;
        sum += norm * norm;
      }
      const rms = Math.sqrt(sum / data.length);
      const now = performance.now();

      if (now - lastLevelUiAt > 90) {
        lastLevelUiAt = now;
        setMicLevel(Math.min(100, Math.round(rms * 1400)));
      }

      // Real-time Barge-In while AI is speaking
      if (aiSpeakingRef.current) {
        if (isRecording) stopAndTranscribe();

        // Ignore first 350ms attack transient of speaker playback
        if (now - aiSpeakingSinceRef.current > 350) {
          const bargeThreshold = Math.max(0.024, noiseFloor * 3.2);
          if (rms > bargeThreshold) {
            if (bargeInSince === 0) bargeInSince = now;
            if (now - bargeInSince >= 150) {
              bargeInSince = 0;
              bargeInRef.current?.();
              startRecording();
            }
          } else {
            bargeInSince = 0;
          }
        }
        rafId = requestAnimationFrame(tick);
        return;
      }

      bargeInSince = 0;

      if (!isRecording) {
        noiseFloor = noiseFloor * 0.96 + Math.min(rms, 0.02) * 0.04;
      }

      const startThreshold = Math.max(0.009, noiseFloor * 2.4);
      const keepThreshold = Math.max(0.006, noiseFloor * 1.7);

      if (rms > (isRecording ? keepThreshold : startThreshold)) {
        silenceStartAt = 0;
        if (!isRecording) {
          startRecording();
        } else if (now - speechStartAt > 11000) {
          stopAndTranscribe();
        }
      } else if (isRecording) {
        if (silenceStartAt === 0) {
          silenceStartAt = now;
        } else if (now - silenceStartAt > 850) {
          stopAndTranscribe();
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      abortPendingSttRequests();
      setCapturingSpeech(false);
      setTranscribing(false);
      setMicLevel(0);
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.ondataavailable = null;
          recorder.onstop = null;
          recorder.stop();
        } catch {
          // ignore
        }
      }
      try {
        source.disconnect();
      } catch {
        // ignore
      }
      ctx.close().catch(() => {});
    };
  }, [enabled, stream, settings.groqApiKey, settings.geminiApiKey, settings.sttEngine]);

  return { capturingSpeech, transcribing, micLevel };
}
