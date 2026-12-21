import { useEffect, useRef, useState, type RefObject } from 'react';
import { FilesetResolver, GestureRecognizer, type NormalizedLandmark } from '@mediapipe/tasks-vision';

export type DetectedGestureId =
  | 'Open_Palm'
  | 'Pointing_Up'
  | 'Victory'
  | 'Three_Fingers'
  | 'Four_Fingers'
  | 'Thumb_Up'
  | 'Closed_Fist';

export interface GestureInfo {
  id: DetectedGestureId;
  emoji: string;
  label: string;
  actionLabel: string;
}

export const GESTURE_MAP: Record<DetectedGestureId, GestureInfo> = {
  Open_Palm: {
    id: 'Open_Palm',
    emoji: '🖐️',
    label: 'Ochiq kaft',
    actionLabel: 'Ovozli yordamni yoqish / tasdiqlash',
  },
  Pointing_Up: {
    id: 'Pointing_Up',
    emoji: '☝️',
    label: '1 barmoq',
    actionLabel: 'Bosh sahifa',
  },
  Victory: {
    id: 'Victory',
    emoji: '✌️',
    label: '2 barmoq',
    actionLabel: 'Dorixonalar',
  },
  Three_Fingers: {
    id: 'Three_Fingers',
    emoji: '🤟',
    label: '3 barmoq',
    actionLabel: 'Shifoxonalar',
  },
  Four_Fingers: {
    id: 'Four_Fingers',
    emoji: '🖖',
    label: '4 barmoq',
    actionLabel: 'Xarita',
  },
  Thumb_Up: {
    id: 'Thumb_Up',
    emoji: '👍',
    label: 'Bosh barmoq',
    actionLabel: 'Pastga aylantirish',
  },
  Closed_Fist: {
    id: 'Closed_Fist',
    emoji: '✊',
    label: 'Musht',
    actionLabel: 'Ovozni to‘xtatish',
  },
};

function countExtendedNonThumbFingers(landmarks: NormalizedLandmark[]): boolean[] {
  // Tips: 8 (index), 12 (middle), 16 (ring), 20 (pinky)
  // PIPs: 6, 10, 14, 18
  const pairs: [number, number][] = [
    [8, 6],
    [12, 10],
    [16, 14],
    [20, 18],
  ];
  return pairs.map(([tip, pip]) => landmarks[tip].y < landmarks[pip].y - 0.02);
}

function classifyFromLandmarksAndModel(
  modelCategory: string | undefined,
  landmarks: NormalizedLandmark[] | undefined
): DetectedGestureId | null {
  if (landmarks && landmarks.length >= 21) {
    const [indexUp, middleUp, ringUp, pinkyUp] = countExtendedNonThumbFingers(landmarks);
    if (indexUp && middleUp && ringUp && pinkyUp) {
      // Check if thumb is clearly folded across palm vs open palm
      const thumbSpread = Math.abs(landmarks[4].x - landmarks[5].x);
      if (thumbSpread < 0.05 && modelCategory !== 'Open_Palm') {
        return 'Four_Fingers';
      }
    }
    if (indexUp && middleUp && ringUp && !pinkyUp) {
      return 'Three_Fingers';
    }
  }

  switch (modelCategory) {
    case 'Open_Palm':
    case 'Pointing_Up':
    case 'Victory':
    case 'Thumb_Up':
    case 'Closed_Fist':
      return modelCategory;
    default:
      return null;
  }
}

interface UseHandGesturesOptions {
  enabled: boolean;
  stream: MediaStream | null;
  videoRef?: RefObject<HTMLVideoElement | null>;
  onGestureTrigger: (gesture: DetectedGestureId) => void;
}

export function useHandGestures({
  enabled,
  stream,
  videoRef: externalVideoRef,
  onGestureTrigger,
}: UseHandGesturesOptions) {
  const internalVideoRef = useRef<HTMLVideoElement | null>(null);
  const videoRef = externalVideoRef ?? internalVideoRef;
  const recognizerRef = useRef<GestureRecognizer | null>(null);
  const callbackRef = useRef(onGestureTrigger);
  callbackRef.current = onGestureTrigger;

  const [ready, setReady] = useState(false);
  const [loadingModel, setLoadingModel] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [currentGesture, setCurrentGesture] = useState<DetectedGestureId | null>(null);

  // Load MediaPipe GestureRecognizer when enabled
  useEffect(() => {
    if (!enabled) return;
    if (recognizerRef.current) {
      setReady(true);
      return;
    }

    let cancelled = false;
    setLoadingModel(true);
    setModelError(null);

    (async () => {
      try {
        const vision = await FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm'
        );
        const recognizer = await GestureRecognizer.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath:
              'https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task',
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numHands: 1,
        });
        if (cancelled) {
          recognizer.close();
          return;
        }
        recognizerRef.current = recognizer;
        setReady(true);
      } catch {
        if (!cancelled) {
          setModelError('Kamera qo‘l ishorasi modelini yuklab bo‘lmadi');
        }
      } finally {
        if (!cancelled) setLoadingModel(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled]);

  // Attach MediaStream to hidden/preview video element (only when self-managed)
  useEffect(() => {
    if (externalVideoRef) return;
    const video = videoRef.current;
    if (!video) return;
    if (enabled && stream && stream.getVideoTracks().length > 0) {
      video.srcObject = stream;
      video.play().catch(() => {});
    } else {
      video.srcObject = null;
    }
  }, [enabled, stream, externalVideoRef, videoRef]);

  // Recognition loop with stability & cooldown guard
  useEffect(() => {
    if (!enabled || !ready || !stream || stream.getVideoTracks().length === 0) {
      setCurrentGesture(null);
      return;
    }

    let rafId = 0;
    let lastVideoTime = -1;
    let candidate: DetectedGestureId | null = null;
    let candidateSince = 0;
    let lastTriggeredAt = 0;
    let lastTriggeredGesture: DetectedGestureId | null = null;

    const tick = () => {
      const video = videoRef.current;
      const recognizer = recognizerRef.current;
      if (video && recognizer && video.readyState >= 2 && video.currentTime !== lastVideoTime) {
        lastVideoTime = video.currentTime;
        try {
          const result = recognizer.recognizeForVideo(video, performance.now());
          const topCategory = result.gestures?.[0]?.[0];
          const categoryName =
            topCategory && topCategory.score >= 0.55 ? topCategory.categoryName : undefined;
          const landmarks = result.landmarks?.[0];
          const detected = classifyFromLandmarksAndModel(categoryName, landmarks);

          setCurrentGesture(detected);
          const now = performance.now();

          if (detected) {
            if (candidate !== detected) {
              candidate = detected;
              candidateSince = now;
            } else if (now - candidateSince >= 420) {
              const cooldownMs = lastTriggeredGesture === detected ? 1800 : 1100;
              if (now - lastTriggeredAt >= cooldownMs) {
                lastTriggeredAt = now;
                lastTriggeredGesture = detected;
                candidateSince = now + 900;
                callbackRef.current(detected);
              }
            }
          } else {
            candidate = null;
          }
        } catch {
          // ignore transient frame errors
        }
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [enabled, ready, stream]);

  useEffect(() => {
    return () => {
      recognizerRef.current?.close();
      recognizerRef.current = null;
    };
  }, []);

  return {
    videoRef,
    ready,
    loadingModel,
    modelError,
    currentGesture,
  };
}
