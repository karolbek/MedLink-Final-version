import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Camera,
  CameraOff,
  Crosshair,
  Eye,
  EyeOff,
  Hand,
  Mic,
  MicOff,
  Send,
  Settings,
  Sparkles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import EyeCursorOverlay from '@/components/EyeCursorOverlay';
import { useEyeTracking } from '@/hooks/useEyeTracking';
import { useApp } from '@/lib/AppContext';
import {
  abortPendingAiRequests,
  abortPendingSttRequests,
  askMedlinkAssistant,
  getAiSiteControlGuide,
  isLikelySelfEcho,
  loadVoiceAiSettings,
  normalizeUzbekInput,
  saveVoiceAiSettings,
  speakText,
  stopSpeaking,
  type AiProvider,
  type AssistantAction,
  type SttEngine,
  type TtsEngine,
  type VoiceAiSettings,
} from '@/lib/voiceAi';
import {
  GESTURE_MAP,
  useHandGestures,
  type DetectedGestureId,
} from '@/hooks/useHandGestures';
import { useWhisperVad } from '@/hooks/useWhisperVad';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike extends Event {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike extends Event {
  error: string;
}

interface SpeechRecognitionLike extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface ChatEntry {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  source?: string;
}

type Phase = 'prompt' | 'active' | 'minimized';
type AssistantState = 'idle' | 'listening' | 'thinking' | 'speaking';

const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function stopMediaStream(media: MediaStream | null) {
  if (!media) return;
  media.getTracks().forEach((t) => {
    try {
      t.stop();
    } catch {
      // ignore
    }
  });
}

export default function VoiceGestureAssistant() {
  const navigate = useNavigate();
  const { setCity, toggleTheme, setSosOpen } = useApp();

  const [phase, setPhase] = useState<Phase>('prompt');
  const [assistantState, setAssistantState] = useState<AssistantState>('idle');
  const [voiceActive, setVoiceActive] = useState(false);
  const [gestureActive, setGestureActive] = useState(false);
  const [eyeActive, setEyeActive] = useState(false);
  const [showCameraPreview, setShowCameraPreview] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [showGestureGuide, setShowGestureGuide] = useState(false);
  const [muted, setMuted] = useState(false);

  const [stream, setStream] = useState<MediaStream | null>(null);
  const [permissionStatus, setPermissionStatus] = useState<
    'requesting' | 'granted' | 'partial' | 'denied'
  >('requesting');
  const [interimText, setInterimText] = useState('');
  const [textInput, setTextInput] = useState('');
  const [sttError, setSttError] = useState<string | null>(null);
  const [browserFallbackLang, setBrowserFallbackLang] = useState<string | null>(null);
  const [lastGestureBanner, setLastGestureBanner] = useState<string | null>(null);

  const [settings, setSettings] = useState<VoiceAiSettings>(() => loadVoiceAiSettings());
  const [messages, setMessages] = useState<ChatEntry[]>([
    {
      id: 'welcome',
      role: 'assistant',
      text: 'Sizga ovozli yordam kerakmi? "Ha, kerak" tugmasini bosing yoki ovoz bilan ayting.',
      source: 'local',
    },
  ]);

  const mountedRef = useRef(false);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const assistantStateRef = useRef<AssistantState>(assistantState);
  assistantStateRef.current = assistantState;
  const voiceActiveRef = useRef(voiceActive);
  voiceActiveRef.current = voiceActive;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const sharedVideoRef = useRef<HTMLVideoElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const hasPlayedGreetingRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const mediaRequestSeqRef = useRef(0);
  const utteranceSeqRef = useRef(0);
  const echoTailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentSpokenTextRef = useRef('');
  const recalibrateEyeRef = useRef<() => void>(() => {});

  const transitionState = useCallback((next: AssistantState) => {
    const prev = assistantStateRef.current;
    if (prev !== next) {
      console.log(`[VoiceAssistant] Holat: ${prev} -> ${next}`);
      assistantStateRef.current = next;
      setAssistantState(next);
    }
  }, []);

  const isSpeaking = assistantState === 'speaking';
  const isThinking = assistantState === 'thinking';

  const stopAllOngoingWork = useCallback(() => {
    if (echoTailTimerRef.current) {
      clearTimeout(echoTailTimerRef.current);
      echoTailTimerRef.current = null;
    }
    utteranceSeqRef.current += 1;
    abortPendingAiRequests();
    abortPendingSttRequests();
    stopSpeaking();
  }, []);

  const handleBargeIn = useCallback(() => {
    if (assistantStateRef.current !== 'speaking') return;
    console.log('[VoiceAssistant] Barge-in: foydalanuvchi gapirdi, AI ovozi darhol to‘xtatildi!');
    stopAllOngoingWork();
    currentSpokenTextRef.current = '';
    transitionState('listening');
  }, [stopAllOngoingWork, transitionState]);

  const say = useCallback(
    async (text: string, seq: number) => {
      if (mutedRef.current || seq !== utteranceSeqRef.current || !mountedRef.current) return;

      currentSpokenTextRef.current = text;
      transitionState('speaking');
      try {
        await speakText(text, settingsRef.current);
      } finally {
        if (!mountedRef.current || seq !== utteranceSeqRef.current) return;

        // 250ms echo-tail guard before unlocking microphone back to listening
        echoTailTimerRef.current = setTimeout(() => {
          echoTailTimerRef.current = null;
          if (!mountedRef.current || seq !== utteranceSeqRef.current) return;
          currentSpokenTextRef.current = '';
          if (voiceActiveRef.current || phaseRef.current === 'prompt') {
            transitionState('listening');
          } else {
            transitionState('idle');
          }
        }, 250);
      }
    },
    [transitionState]
  );

  const requestMediaPermissions = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      if (mountedRef.current) setPermissionStatus('denied');
      return null;
    }

    const reqId = ++mediaRequestSeqRef.current;
    if (mountedRef.current) setPermissionStatus('requesting');

    const attachIfCurrent = (
      nextStream: MediaStream,
      status: 'granted' | 'partial',
      enableGesture: boolean
    ) => {
      if (!mountedRef.current || reqId !== mediaRequestSeqRef.current) {
        stopMediaStream(nextStream);
        return null;
      }
      if (streamRef.current && streamRef.current !== nextStream) {
        stopMediaStream(streamRef.current);
      }
      streamRef.current = nextStream;
      setStream(nextStream);
      setPermissionStatus(status);
      if (enableGesture) {
        setGestureActive(true);
        setEyeActive(true);
      }
      return nextStream;
    };

    try {
      const combined = await navigator.mediaDevices.getUserMedia({
        audio: AUDIO_CONSTRAINTS,
        video: { facingMode: 'user' },
      });
      return attachIfCurrent(combined, 'granted', true);
    } catch {
      try {
        const audioOnly = await navigator.mediaDevices.getUserMedia({
          audio: AUDIO_CONSTRAINTS,
        });
        return attachIfCurrent(audioOnly, 'partial', false);
      } catch {
        try {
          const videoOnly = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user' },
          });
          return attachIfCurrent(videoOnly, 'partial', true);
        } catch {
          if (mountedRef.current && reqId === mediaRequestSeqRef.current) {
            setPermissionStatus('denied');
          }
          return null;
        }
      }
    }
  }, []);

  // StrictMode-safe mount & full cleanup
  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    requestMediaPermissions();

    const tryGreet = async () => {
      if (cancelled || !mountedRef.current || hasPlayedGreetingRef.current) return;
      if (phaseRef.current !== 'prompt') return;
      const seq = ++utteranceSeqRef.current;
      hasPlayedGreetingRef.current = true;
      currentSpokenTextRef.current = 'Sizga ovozli yordam kerakmi?';
      transitionState('speaking');
      const ok = await speakText('Sizga ovozli yordam kerakmi?', settingsRef.current);
      if (cancelled || !mountedRef.current || seq !== utteranceSeqRef.current) return;
      currentSpokenTextRef.current = '';
      if (!ok) {
        hasPlayedGreetingRef.current = false;
      }
      transitionState(phaseRef.current === 'prompt' ? 'listening' : 'idle');
    };

    const timer = setTimeout(tryGreet, 380);

    const onFirstInteract = () => {
      if (phaseRef.current === 'prompt' && !hasPlayedGreetingRef.current) {
        tryGreet();
      }
    };
    window.addEventListener('pointerdown', onFirstInteract, { once: true });
    window.addEventListener('keydown', onFirstInteract, { once: true });

    return () => {
      cancelled = true;
      mountedRef.current = false;
      mediaRequestSeqRef.current += 1;
      clearTimeout(timer);
      window.removeEventListener('pointerdown', onFirstInteract);
      window.removeEventListener('keydown', onFirstInteract);
      stopAllOngoingWork();
      stopMediaStream(streamRef.current);
      streamRef.current = null;
      if (recognitionRef.current) {
        try {
          recognitionRef.current.onresult = null;
          recognitionRef.current.onerror = null;
          recognitionRef.current.onend = null;
          recognitionRef.current.abort();
        } catch {
          // ignore
        }
        recognitionRef.current = null;
      }
      transitionState('idle');
    };
  }, [requestMediaPermissions, stopAllOngoingWork, transitionState]);

  const executeAction = useCallback(
    (action: AssistantAction) => {
      switch (action.type) {
        case 'navigate':
          if (action.target) navigate(action.target);
          break;
        case 'search_pharmacy':
          navigate(
            action.target
              ? `/pharmacies?q=${encodeURIComponent(action.target)}`
              : '/pharmacies'
          );
          break;
        case 'open_hospital':
          navigate(action.target ? `/hospitals/${action.target}` : '/hospitals');
          break;
        case 'set_city':
          if (action.target) setCity(action.target);
          break;
        case 'open_sos':
          setSosOpen(true);
          break;
        case 'toggle_theme':
          toggleTheme();
          break;
        case 'stop_speaking':
          stopSpeaking();
          break;
        case 'eye_on':
          if (!streamRef.current || streamRef.current.getVideoTracks().length === 0) {
            requestMediaPermissions();
          }
          setEyeActive(true);
          break;
        case 'eye_off':
          setEyeActive(false);
          break;
        case 'eye_recenter':
          if (!streamRef.current || streamRef.current.getVideoTracks().length === 0) {
            requestMediaPermissions();
          }
          setEyeActive(true);
          recalibrateEyeRef.current();
          break;
        default:
          break;
      }
    },
    [navigate, requestMediaPermissions, setCity, setSosOpen, toggleTheme]
  );

  const playGuideAndActivate = useCallback(
    async (userSpokenText?: string) => {
      stopAllOngoingWork();
      const seq = utteranceSeqRef.current;
      hasPlayedGreetingRef.current = true;
      setPhase('active');
      setVoiceActive(true);

      if (!streamRef.current) {
        await requestMediaPermissions();
      } else if (streamRef.current.getVideoTracks().length > 0) {
        setGestureActive(true);
        setEyeActive(true);
      }

      if (!mountedRef.current || seq !== utteranceSeqRef.current) return;

      if (userSpokenText) {
        setMessages((prev) => [
          ...prev,
          { id: `u-${Date.now()}`, role: 'user', text: userSpokenText },
        ]);
      }

      transitionState('thinking');
      const guide = await getAiSiteControlGuide(settingsRef.current);
      if (!mountedRef.current || seq !== utteranceSeqRef.current || guide.aborted) return;

      setMessages((prev) => [
        ...prev,
        { id: `a-${Date.now() + 1}`, role: 'assistant', text: guide.text, source: 'ai-guide' },
      ]);
      await say(guide.text, seq);
    },
    [requestMediaPermissions, say, stopAllOngoingWork, transitionState]
  );

  const handleUserUtterance = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text) return;

      const lower = normalizeUzbekInput(text);

      if (phaseRef.current === 'prompt') {
        if (
          lower.includes("yo'q") ||
          lower.includes('yoq') ||
          lower.includes('yok') ||
          lower.includes('shart emas') ||
          lower.includes('kerak emas') ||
          lower === 'net'
        ) {
          stopAllOngoingWork();
          setPhase('minimized');
          setVoiceActive(false);
          transitionState('idle');
          return;
        }
        if (
          lower === 'ha' ||
          lower.startsWith('ha ') ||
          lower.includes(' kerak') ||
          lower === 'kerak' ||
          lower.includes('albatta') ||
          lower.includes('mayli') ||
          lower === 'da'
        ) {
          await playGuideAndActivate(text);
          return;
        }
      }

      // Cancel any in-flight AI/TTS response before handling the latest utterance
      stopAllOngoingWork();
      const seq = utteranceSeqRef.current;

      setMessages((prev) => [...prev, { id: `u-${Date.now()}`, role: 'user', text }]);
      transitionState('thinking');

      const history = messagesRef.current.map((m) => ({ role: m.role, text: m.text }));
      const response = await askMedlinkAssistant(text, history, settingsRef.current);

      if (!mountedRef.current || seq !== utteranceSeqRef.current || response.aborted) {
        return;
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: response.reply,
          source: response.source,
        },
      ]);

      executeAction(response.action);
      if (response.action.type === 'stop_speaking') {
        currentSpokenTextRef.current = '';
        transitionState(voiceActiveRef.current ? 'listening' : 'idle');
        return;
      }
      await say(response.reply, seq);
    },
    [executeAction, playGuideAndActivate, say, stopAllOngoingWork, transitionState]
  );

  const acceptVoiceHelp = useCallback(async () => {
    await playGuideAndActivate();
  }, [playGuideAndActivate]);

  const declineVoiceHelp = useCallback(() => {
    hasPlayedGreetingRef.current = true;
    stopAllOngoingWork();
    setVoiceActive(false);
    setPhase('minimized');
    transitionState('idle');
  }, [stopAllOngoingWork, transitionState]);

  const shouldListen =
    voiceActive || (phase === 'prompt' && permissionStatus !== 'denied');
  const hasGroqKey = Boolean(settings.groqApiKey.trim());
  const hasGeminiKey = Boolean(settings.geminiApiKey.trim());
  const useAudioVad =
    (settings.sttEngine === 'whisper' && hasGroqKey) ||
    (settings.sttEngine === 'gemini_stt' && hasGeminiKey) ||
    (settings.sttEngine === 'auto' && (hasGroqKey || hasGeminiKey));

  // Keep state aligned with listening/idle when user toggles microphone
  useEffect(() => {
    if (!shouldListen && assistantStateRef.current === 'listening') {
      transitionState('idle');
    } else if (shouldListen && assistantStateRef.current === 'idle') {
      transitionState('listening');
    }
  }, [shouldListen, transitionState]);

  // Avoid macOS/Chrome mic contention: release getUserMedia audio track when using browser SpeechRecognition,
  // and re-acquire audio track when switching to VAD (Whisper / Gemini Audio STT)
  useEffect(() => {
    const current = streamRef.current;
    if (!current) return;
    const audioTracks = current.getAudioTracks();
    if (!useAudioVad && audioTracks.length > 0) {
      audioTracks.forEach((t) => {
        t.stop();
        current.removeTrack(t);
      });
    } else if (useAudioVad && shouldListen && audioTracks.length === 0) {
      requestMediaPermissions();
    }
  }, [useAudioVad, shouldListen, requestMediaPermissions]);

  // Audio VAD continuous speech-to-text (Groq Whisper / Gemini Audio) with real-time Barge-In
  const { capturingSpeech, transcribing, micLevel } = useWhisperVad({
    enabled: shouldListen && useAudioVad,
    paused: isThinking,
    aiSpeaking: isSpeaking,
    stream,
    settings,
    onTranscript: handleUserUtterance,
    onBargeIn: handleBargeIn,
  });

  // Browser Web Speech API continuous fallback (stays ready for Barge-In during AI speech!)
  const shouldRunBrowserStt = shouldListen && !useAudioVad && !isThinking;

  useEffect(() => {
    const Ctor = getSpeechRecognitionCtor();
    if (!shouldRunBrowserStt || !Ctor) {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.onresult = null;
          recognitionRef.current.onerror = null;
          recognitionRef.current.onend = null;
          recognitionRef.current.abort();
        } catch {
          // ignore
        }
        recognitionRef.current = null;
      }
      setInterimText('');
      return;
    }

    let stoppedByEffect = false;
    let restartTimer: ReturnType<typeof setTimeout> | null = null;
    const activeLang = browserFallbackLang ?? settings.lang;

    const startRecognition = () => {
      if (stoppedByEffect || !mountedRef.current) return;
      if (assistantStateRef.current === 'thinking') {
        return;
      }

      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // ignore
        }
        recognitionRef.current = null;
      }

      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = activeLang;

      rec.onresult = (event) => {
        if (stoppedByEffect || assistantStateRef.current === 'thinking') {
          return;
        }
        setSttError(null);
        let interim = '';
        let finalChunk = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const item = event.results[i];
          const transcript = item[0]?.transcript ?? '';
          if (item.isFinal) finalChunk += transcript + ' ';
          else interim += transcript;
        }

        const combined = (finalChunk || interim).trim();
        if (!combined) return;

        // If AI is currently speaking, check whether this is self-echo or real user Barge-In
        if (assistantStateRef.current === 'speaking') {
          if (isLikelySelfEcho(combined, currentSpokenTextRef.current)) {
            return;
          }
          if (combined.length >= 2) {
            handleBargeIn();
          } else {
            return;
          }
        }

        setInterimText(interim.trim());
        if (finalChunk.trim()) {
          setInterimText('');
          handleUserUtterance(finalChunk.trim());
        }
      };

      rec.onerror = (event) => {
        if (event.error === 'no-speech' || event.error === 'aborted') {
          return;
        }
        if (event.error === 'language-not-supported') {
          if (activeLang === 'uz-UZ') {
            console.warn('[VoiceAssistant] Brauzer uz-UZ ni qo‘llamadi, tr-TR ga o‘tmoqda.');
            setBrowserFallbackLang('tr-TR');
          } else if (activeLang === 'tr-TR') {
            console.warn('[VoiceAssistant] Brauzer tr-TR ni qo‘llamadi, ru-RU ga o‘tmoqda.');
            setBrowserFallbackLang('ru-RU');
          } else {
            setSttError(
              "Brauzer o'zbek tilini qo'llamadi. Sozlamalarga Groq (Whisper) yoki Gemini API kalitini kiriting."
            );
            stoppedByEffect = true;
          }
          return;
        }
        if (event.error === 'network') {
          setSttError(
            "Brauzer ovoz serveriga ulanolmadi. Sozlamalar (⚙️) ga bepul Groq yoki Gemini API kalitini kiriting."
          );
          return;
        }
        if (event.error === 'audio-capture') {
          setSttError('Mikrofon topilmadi yoki boshqa ilova band qilgan.');
          return;
        }
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          setSttError(
            "Mikrofon yoki brauzer ovoz xizmatiga ruxsat berilmagan. Chrome ruxsatini tekshiring yoki Groq/Gemini API kalitini kiriting."
          );
          stoppedByEffect = true;
        }
      };

      rec.onend = () => {
        if (stoppedByEffect || !mountedRef.current) return;
        if (
          (voiceActiveRef.current || phaseRef.current === 'prompt') &&
          assistantStateRef.current !== 'thinking'
        ) {
          restartTimer = setTimeout(() => {
            if (!stoppedByEffect) startRecognition();
          }, 300);
        }
      };

      recognitionRef.current = rec;
      try {
        rec.start();
      } catch {
        // ignore already started errors
      }
    };

    startRecognition();

    return () => {
      stoppedByEffect = true;
      if (restartTimer) clearTimeout(restartTimer);
      if (recognitionRef.current) {
        try {
          recognitionRef.current.onresult = null;
          recognitionRef.current.onerror = null;
          recognitionRef.current.onend = null;
          recognitionRef.current.abort();
        } catch {
          // ignore
        }
        recognitionRef.current = null;
      }
    };
  }, [shouldRunBrowserStt, settings.lang, browserFallbackLang, handleUserUtterance, handleBargeIn]);

  // Hand gesture handler
  const onGestureTrigger = useCallback(
    (gesture: DetectedGestureId) => {
      const info = GESTURE_MAP[gesture];
      setLastGestureBanner(`${info.emoji} ${info.label} → ${info.actionLabel}`);
      setTimeout(() => {
        if (mountedRef.current) setLastGestureBanner(null);
      }, 2600);

      switch (gesture) {
        case 'Open_Palm':
          if (phaseRef.current === 'prompt') {
            acceptVoiceHelp();
          } else {
            setPhase('active');
            setVoiceActive((v) => !v);
          }
          break;
        case 'Thumb_Up':
          if (phaseRef.current === 'prompt') {
            acceptVoiceHelp();
          } else {
            window.scrollBy({ top: 360, behavior: 'smooth' });
          }
          break;
        case 'Pointing_Up':
          navigate('/');
          break;
        case 'Victory':
          navigate('/pharmacies');
          break;
        case 'Three_Fingers':
          navigate('/hospitals');
          break;
        case 'Four_Fingers':
          navigate('/map');
          break;
        case 'Closed_Fist':
          stopAllOngoingWork();
          transitionState(voiceActiveRef.current ? 'listening' : 'idle');
          break;
      }
    },
    [acceptVoiceHelp, navigate, stopAllOngoingWork, transitionState]
  );

  const {
    ready: eyeReady,
    loadingModel: eyeLoading,
    modelError: eyeModelError,
    cursor: eyeCursor,
    recalibrate: recalibrateEye,
  } = useEyeTracking({
    enabled: eyeActive,
    stream,
    videoRef: sharedVideoRef,
    onDwellClick: (_el, label) => {
      setLastGestureBanner(`👁️ ${label} ochildi`);
      setTimeout(() => {
        if (mountedRef.current) setLastGestureBanner(null);
      }, 2200);
    },
  });
  recalibrateEyeRef.current = recalibrateEye;

  const { ready: gestureReady, loadingModel, modelError, currentGesture } =
    useHandGestures({
      enabled: gestureActive,
      stream,
      videoRef: sharedVideoRef,
      onGestureTrigger,
    });

  // Shared video element stream attachment for both Hand Gestures & Eye Control
  useEffect(() => {
    const video = sharedVideoRef.current;
    if (!video) return;
    if ((gestureActive || eyeActive) && stream && stream.getVideoTracks().length > 0) {
      if (video.srcObject !== stream) {
        video.srcObject = stream;
      }
      video.play().catch(() => {});
    } else {
      video.srcObject = null;
    }
  }, [gestureActive, eyeActive, stream]);

  const updateSettings = (patch: Partial<VoiceAiSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveVoiceAiSettings(next);
      return next;
    });
  };

  const submitManualText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!textInput.trim()) return;
    const val = textInput.trim();
    setTextInput('');
    await handleUserUtterance(val);
  };

  const speechSupported = useAudioVad || Boolean(getSpeechRecognitionCtor());
  const sttModeLabel = useAudioVad
    ? settings.sttEngine === 'gemini_stt' || (!hasGroqKey && hasGeminiKey)
      ? 'Gemini (uz)'
      : 'Whisper (uz)'
    : browserFallbackLang
      ? `Brauzer (${browserFallbackLang})`
      : 'Brauzer (uz)';
  const hasVideo = Boolean(stream && stream.getVideoTracks().length > 0);

  return (
    <>
      <EyeCursorOverlay active={eyeActive && hasVideo} cursor={eyeCursor} />
      <div
        data-eye-ignore="true"
        className="fixed bottom-5 left-5 z-[550] flex max-w-[calc(100vw-2.5rem)] flex-col items-start gap-3"
      >
      {/* Hidden/Visible video element kept mounted whenever gestureActive or eyeActive */}
      <div
        className={`overflow-hidden rounded-2xl border border-slate-200 bg-slate-950 shadow-xl transition-all dark:border-slate-700 ${
          (gestureActive || eyeActive) && hasVideo && showCameraPreview
            ? 'h-32 w-44 opacity-100'
            : 'pointer-events-none fixed -left-[9999px] h-24 w-32 opacity-0'
        }`}
      >
        <div className="relative h-full w-full">
          <video
            ref={sharedVideoRef}
            muted
            playsInline
            className="h-full w-full -scale-x-100 object-cover"
          />
          <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-black/80 to-transparent px-2 py-1 text-[10px] font-semibold text-white">
            <span>
              {currentGesture
                ? `${GESTURE_MAP[currentGesture].emoji} ${GESTURE_MAP[currentGesture].label}`
                : loadingModel || eyeLoading
                  ? 'Model yuklanmoqda...'
                  : eyeActive && eyeReady
                    ? eyeCursor.faceDetected
                      ? '👁️ Ko‘z faol'
                      : '👁️ Yuz kutilmoqda'
                    : gestureReady
                      ? 'Qo‘l kutilmoqda'
                      : modelError ?? eyeModelError ?? 'Kamera'}
            </span>
            <button
              onClick={() => setShowCameraPreview(false)}
              className="rounded p-0.5 text-white/80 hover:bg-white/20"
              aria-label="Kamerani yashirish"
            >
              <X size={12} />
            </button>
          </div>
        </div>
      </div>

      {/* Gesture action toast */}
      {lastGestureBanner && (
        <div className="animate-scale-in rounded-xl bg-slate-900/90 px-3.5 py-2 text-xs font-semibold text-white shadow-lg backdrop-blur dark:bg-slate-800">
          {lastGestureBanner}
        </div>
      )}

      {/* Initial "Sizga ovozli yordam kerakmi?" prompt */}
      {phase === 'prompt' && (
        <div className="w-80 max-w-full animate-scale-in overflow-hidden rounded-2xl border border-primary-100 bg-white/95 p-4 shadow-2xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary-600 to-emerald-500 text-white shadow-md">
                <Volume2 size={20} />
              </span>
              <div>
                <p className="text-sm font-bold text-slate-900 dark:text-white">
                  Sizga ovozli yordam kerakmi?
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  O‘zbekcha ovoz va qo‘l ishoralari bilan boshqaruv
                </p>
              </div>
            </div>
            <button
              onClick={declineVoiceHelp}
              className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
              aria-label="Yopish"
            >
              <X size={16} />
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${
                permissionStatus === 'granted'
                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                  : permissionStatus === 'denied'
                    ? 'bg-red-50 text-red-600 dark:bg-red-500/15 dark:text-red-300'
                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              <Mic size={11} />
              {permissionStatus === 'granted'
                ? 'Mikrofon va kamera ruxsati bor'
                : permissionStatus === 'partial'
                  ? 'Qisman ruxsat berildi'
                  : permissionStatus === 'denied'
                    ? 'Ruxsat berilmadi'
                    : 'Ruxsat so‘ralmoqda...'}
            </span>
          </div>

          <div className="mt-3.5 flex items-center gap-2">
            <button onClick={acceptVoiceHelp} className="btn-primary flex-1 py-2 text-xs">
              <Mic size={14} /> Ha, kerak
            </button>
            <button
              onClick={declineVoiceHelp}
              className="rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              Yo‘q, rahmat
            </button>
          </div>
        </div>
      )}

      {/* Expanded Assistant Card */}
      {phase === 'active' && (
        <div className="w-80 max-w-full animate-scale-in overflow-hidden rounded-2xl border border-slate-200 bg-white/95 shadow-2xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95 sm:w-96">
          <div className="flex items-center justify-between bg-gradient-to-r from-primary-600 to-emerald-500 px-4 py-3 text-white">
            <div className="flex items-center gap-2">
              <Sparkles size={16} />
              <span className="text-sm font-bold">MedLink Ovozli Yordamchi</span>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setShowGestureGuide((v) => !v)}
                className={`rounded-lg p-1.5 transition hover:bg-white/20 ${
                  showGestureGuide ? 'bg-white/25' : ''
                }`}
                title="Qo‘l ishoralari"
                aria-label="Qo‘l ishoralari"
              >
                <Hand size={15} />
              </button>
              <button
                onClick={() => {
                  const next = !muted;
                  setMuted(next);
                  if (next) {
                    stopSpeaking();
                    if (voiceActiveRef.current) transitionState('listening');
                    else transitionState('idle');
                  }
                }}
                className="rounded-lg p-1.5 transition hover:bg-white/20"
                title={muted ? 'Ovozni yoqish' : 'Ovozni o‘chirish'}
                aria-label="Ovozni boshqarish"
              >
                {muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
              </button>
              <button
                onClick={() => setShowSettings((v) => !v)}
                className={`rounded-lg p-1.5 transition hover:bg-white/20 ${
                  showSettings ? 'bg-white/25' : ''
                }`}
                title="Ovoz, Whisper va AI sozlamalari"
                aria-label="Sozlamalar"
              >
                <Settings size={15} />
              </button>
              <button
                onClick={() => setPhase('minimized')}
                className="rounded-lg p-1.5 transition hover:bg-white/20"
                aria-label="Yig‘ish"
              >
                <X size={15} />
              </button>
            </div>
          </div>

          {/* Controls row */}
          <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2 text-xs dark:border-slate-800">
            <button
              onClick={() => {
                setVoiceActive((prev) => {
                  const next = !prev;
                  if (!next) {
                    stopAllOngoingWork();
                    transitionState('idle');
                  } else {
                    transitionState('listening');
                  }
                  return next;
                });
              }}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-semibold transition ${
                voiceActive
                  ? isSpeaking
                    ? 'bg-primary-50 text-primary-700 ring-1 ring-primary-500/30 dark:bg-primary-500/15 dark:text-primary-300'
                    : 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300'
                  : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {voiceActive ? (
                <>
                  <span
                    className={`h-2 w-2 rounded-full ${
                      isSpeaking
                        ? 'animate-pulse bg-primary-500'
                        : 'animate-ping bg-emerald-500'
                    }`}
                  />
                  <Mic size={13} />
                  {isSpeaking ? 'Gapiryapti...' : isThinking ? 'O‘ylayapti...' : sttModeLabel}
                </>
              ) : (
                <>
                  <MicOff size={13} /> Mikrofon o‘chiq
                </>
              )}
            </button>

            <div className="flex flex-wrap items-center gap-1.5">
              {hasVideo && (gestureActive || eyeActive) && !showCameraPreview && (
                <button
                  onClick={() => setShowCameraPreview(true)}
                  className="rounded-full bg-slate-100 px-2.5 py-1 font-medium text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300"
                >
                  Kamera
                </button>
              )}
              <button
                onClick={async () => {
                  if (!eyeActive && !hasVideo) {
                    await requestMediaPermissions();
                  }
                  setEyeActive((v) => !v);
                }}
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-semibold transition ${
                  eyeActive && hasVideo
                    ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300'
                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                }`}
                title="Ko‘z orqali boshqaruv (1 sekundda ochish)"
              >
                {eyeActive && hasVideo ? <Eye size={13} /> : <EyeOff size={13} />}
                Ko‘z
              </button>
              {eyeActive && hasVideo && (
                <button
                  onClick={recalibrateEye}
                  className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-1 font-medium text-slate-600 hover:bg-primary-50 hover:text-primary-700 dark:bg-slate-800 dark:text-slate-300"
                  title="Ko‘z kursorini markazga moslash"
                >
                  <Crosshair size={12} />
                </button>
              )}
              <button
                onClick={async () => {
                  if (!gestureActive && !hasVideo) {
                    await requestMediaPermissions();
                  }
                  setGestureActive((v) => !v);
                }}
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-semibold transition ${
                  gestureActive && hasVideo
                    ? 'bg-primary-50 text-primary-700 ring-1 ring-primary-500/30 dark:bg-primary-500/15 dark:text-primary-300'
                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {gestureActive && hasVideo ? <Camera size={13} /> : <CameraOff size={13} />}
                Ishora
              </button>
            </div>
          </div>

          {/* Gesture guide panel */}
          {showGestureGuide && (
            <div className="border-b border-slate-100 bg-slate-50/80 px-3 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/60">
              <p className="mb-1.5 font-bold text-slate-700 dark:text-slate-200">
                Qo‘l ishoralari bilan boshqaruv:
              </p>
              <div className="grid grid-cols-2 gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                {Object.values(GESTURE_MAP).map((g) => (
                  <div key={g.id} className="flex items-center gap-1.5">
                    <span>{g.emoji}</span>
                    <span className="truncate">
                      <b>{g.label}:</b> {g.actionLabel}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* API Settings panel */}
          {showSettings && (
            <div className="max-h-72 space-y-2 overflow-y-auto border-b border-slate-100 bg-slate-50/80 p-3 text-xs dark:border-slate-800 dark:bg-slate-950/60">
              <div className="flex items-center justify-between gap-2">
                <label className="font-semibold text-slate-700 dark:text-slate-200">AI provayder</label>
                <select
                  value={settings.provider}
                  onChange={(e) => updateSettings({ provider: e.target.value as AiProvider })}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  <option value="auto">Auto (Gemini → Groq)</option>
                  <option value="gemini">Gemini API</option>
                  <option value="groq">Groq API</option>
                  <option value="local">Mahalliy (kalitsiz)</option>
                </select>
              </div>
              <div className="flex items-center justify-between gap-2">
                <label className="font-semibold text-slate-700 dark:text-slate-200">Ovoz (TTS)</label>
                <select
                  value={settings.ttsEngine}
                  onChange={(e) => updateSettings({ ttsEngine: e.target.value as TtsEngine })}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  <option value="auto">Auto (O‘zbek Neural → Gemini)</option>
                  <option value="uzbek_neural">O‘zbek Neural (Madina/Sardor)</option>
                  <option value="gemini_tts">Gemini Audio TTS</option>
                  <option value="google_cloud">Google Cloud TTS</option>
                  <option value="browser">Brauzer ovozi</option>
                </select>
              </div>
              <div className="flex items-center justify-between gap-2">
                <label className="font-semibold text-slate-700 dark:text-slate-200">O‘zbek ovozi</label>
                <select
                  value={settings.uzbekVoice}
                  onChange={(e) =>
                    updateSettings({
                      uzbekVoice: e.target.value as 'uz-UZ-MadinaNeural' | 'uz-UZ-SardorNeural',
                    })
                  }
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  <option value="uz-UZ-MadinaNeural">Madina (Ayol, uz-UZ)</option>
                  <option value="uz-UZ-SardorNeural">Sardor (Erkak, uz-UZ)</option>
                </select>
              </div>
              <div className="flex items-center justify-between gap-2">
                <label className="font-semibold text-slate-700 dark:text-slate-200">Eshitish (STT)</label>
                <select
                  value={settings.sttEngine}
                  onChange={(e) => {
                    setSttError(null);
                    setBrowserFallbackLang(null);
                    updateSettings({ sttEngine: e.target.value as SttEngine });
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  <option value="auto">Auto (Whisper / Gemini → Brauzer)</option>
                  <option value="whisper">Groq Whisper (uz)</option>
                  <option value="gemini_stt">Gemini Audio (uz)</option>
                  <option value="browser">Brauzer STT (uz-UZ)</option>
                </select>
              </div>
              <div className="flex items-center justify-between gap-2">
                <label className="font-semibold text-slate-700 dark:text-slate-200">Til</label>
                <select
                  value={settings.lang}
                  onChange={(e) => {
                    setBrowserFallbackLang(null);
                    setSttError(null);
                    updateSettings({ lang: e.target.value as 'uz-UZ' | 'ru-RU' });
                  }}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  <option value="uz-UZ">O‘zbekcha (uz-UZ)</option>
                  <option value="ru-RU">Ruscha (ru-RU)</option>
                </select>
              </div>
              <input
                type="password"
                placeholder="Gemini API key (AI + Gemini TTS/STT)"
                value={settings.geminiApiKey}
                onChange={(e) => updateSettings({ geminiApiKey: e.target.value })}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-primary-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
              />
              <input
                type="password"
                placeholder="Groq API key (AI + Whisper uz STT)"
                value={settings.groqApiKey}
                onChange={(e) => updateSettings({ groqApiKey: e.target.value })}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-primary-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
              />
              <input
                type="password"
                placeholder="Google Cloud TTS API key (ixtiyoriy)"
                value={settings.googleTtsApiKey}
                onChange={(e) => updateSettings({ googleTtsApiKey: e.target.value })}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-primary-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
              />
              <p className="text-[11px] text-slate-400">
                O‘zbekcha talaffuz uchun MadinaNeural / SardorNeural (kalitsiz) va Gemini TTS qo‘llanadi. Groq yoki Gemini kaliti kiritilsa, ovozni aniqlash ham shu API orqali ishlaydi.
              </p>
            </div>
          )}

          {/* Chat messages */}
          <div className="max-h-56 space-y-2 overflow-y-auto p-3 text-xs">
            {messages.slice(-8).map((m) => (
              <div
                key={m.id}
                className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[85%] rounded-2xl px-3 py-2 leading-relaxed ${
                    m.role === 'user'
                      ? 'bg-primary-600 text-white'
                      : 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100'
                  }`}
                >
                  {m.text}
                </div>
              </div>
            ))}
            {(interimText || capturingSpeech) && (
              <div className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl border border-dashed border-primary-300 px-3 py-1.5 italic text-slate-500 dark:border-primary-700 dark:text-slate-400">
                  {interimText ? `${interimText}...` : 'Ovoz yozilmoqda...'}
                </div>
              </div>
            )}
            {(isThinking || transcribing) && (
              <p className="text-[11px] text-slate-400">
                {transcribing ? 'O‘zbek nutqi o‘qilmoqda...' : 'Javob tayyorlanmoqda...'}
              </p>
            )}
            {voiceActive && !isThinking && (
              <div className="flex items-center gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-500 dark:bg-slate-950/60 dark:text-slate-400">
                <span>
                  {isSpeaking
                    ? 'Gapirsangiz AI darhol to‘xtaydi:'
                    : useAudioVad
                      ? 'Mikrofon:'
                      : `${sttModeLabel} faol — gapiring`}
                </span>
                {useAudioVad && (
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                    <div
                      className={`h-full rounded-full transition-all duration-100 ${
                        isSpeaking ? 'bg-primary-500' : 'bg-emerald-500'
                      }`}
                      style={{ width: `${Math.max(4, micLevel)}%` }}
                    />
                  </div>
                )}
              </div>
            )}
            {sttError && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800 dark:bg-amber-500/15 dark:text-amber-200">
                <span>{sttError}</span>
                <button
                  type="button"
                  onClick={() => {
                    setSttError(null);
                    setShowSettings(true);
                  }}
                  className="shrink-0 rounded bg-amber-200/70 px-2 py-0.5 font-semibold text-amber-900 hover:bg-amber-200 dark:bg-amber-500/30 dark:text-amber-100"
                >
                  Sozlash
                </button>
              </div>
            )}
            {!speechSupported && (
              <p className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                Bu brauzerda ovozli tanish cheklangan. Groq yoki Gemini API key kiritsangiz ovozni taniydi yoki pastdan yozishingiz mumkin.
              </p>
            )}
          </div>

          {/* Quick commands + text fallback */}
          <div className="border-t border-slate-100 p-2.5 dark:border-slate-800">
            <div className="mb-2 flex flex-wrap gap-1.5">
              {['Qo‘llanma', 'Dorixona', 'Shifoxona', 'Xarita', 'Paratsetamol', '103'].map((chip) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() =>
                    chip === 'Qo‘llanma' ? playGuideAndActivate('Qo‘llanma') : handleUserUtterance(chip)
                  }
                  className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-medium text-slate-700 transition hover:bg-primary-50 hover:text-primary-700 dark:bg-slate-800 dark:text-slate-300"
                >
                  {chip}
                </button>
              ))}
            </div>
            <form onSubmit={submitManualText} className="flex items-center gap-1.5">
              <input
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                placeholder="Yozing yoki gapiring..."
                className="flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs outline-none focus:border-primary-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
              />
              <button
                type="submit"
                disabled={!textInput.trim()}
                className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary-600 text-white transition hover:bg-primary-700 disabled:opacity-50"
                aria-label="Yuborish"
              >
                <Send size={14} />
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Minimized floating pill */}
      {phase === 'minimized' && (
        <button
          onClick={() => setPhase('active')}
          className="flex items-center gap-2 rounded-full bg-slate-900 px-4 py-3 text-xs font-bold text-white shadow-xl transition hover:scale-105 active:scale-95 dark:bg-primary-600"
          aria-label="Ovozli va ishora yordamchini ochish"
        >
          {voiceActive ? (
            <span className="h-2.5 w-2.5 animate-ping rounded-full bg-emerald-400" />
          ) : (
            <Mic size={16} />
          )}
          Ovozli yordam
          {eyeActive && hasVideo && <Eye size={15} className="text-sky-300" />}
          {gestureActive && hasVideo && <Hand size={15} className="text-emerald-300" />}
        </button>
      )}
      </div>
    </>
  );
}
