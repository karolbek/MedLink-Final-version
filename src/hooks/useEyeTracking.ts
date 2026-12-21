import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  FaceLandmarker,
  FilesetResolver,
  type NormalizedLandmark,
} from '@mediapipe/tasks-vision';

export const DWELL_DURATION_MS = 1000;

export interface EyeCursorState {
  x: number;
  y: number;
  visible: boolean;
  faceDetected: boolean;
  isBlinking: boolean;
  calibrating: boolean;
  dwellProgress: number; // 0..1
  targetLabel: string | null;
  targetRect: { left: number; top: number; width: number; height: number } | null;
  clickRipple: { x: number; y: number; id: number } | null;
}

interface UseEyeTrackingOptions {
  enabled: boolean;
  stream: MediaStream | null;
  videoRef: RefObject<HTMLVideoElement | null>;
  onDwellClick?: (element: HTMLElement, label: string) => void;
}

const CLICKABLE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'summary',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[tabindex]:not([tabindex="-1"])',
  '[data-eye-clickable="true"]',
].join(',');

function findInteractiveTarget(x: number, y: number): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const elements = document.elementsFromPoint(x, y);
  for (const raw of elements) {
    if (!(raw instanceof HTMLElement)) continue;
    if (raw.closest('[data-eye-ignore="true"]')) continue;

    const match = raw.closest<HTMLElement>(CLICKABLE_SELECTOR);
    if (match && !match.closest('[data-eye-ignore="true"]')) {
      const ariaDisabled = match.getAttribute('aria-disabled') === 'true';
      if (ariaDisabled) continue;
      const style = window.getComputedStyle(match);
      if (style.pointerEvents === 'none' || style.visibility === 'hidden') continue;
      return match;
    }

    const style = window.getComputedStyle(raw);
    if (style.cursor === 'pointer' && raw.tagName !== 'BODY' && raw.tagName !== 'HTML') {
      return raw;
    }
  }
  return null;
}

function getTargetLabel(el: HTMLElement): string {
  const aria = el.getAttribute('aria-label') || el.getAttribute('title');
  if (aria?.trim()) return aria.trim().slice(0, 32);
  const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 32);
  if (el instanceof HTMLInputElement) return el.placeholder || 'Kiritish';
  if (el instanceof HTMLSelectElement) return 'Tanlash';
  return 'Ochish';
}

function dist(a: NormalizedLandmark, b: NormalizedLandmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function avgLandmark(landmarks: NormalizedLandmark[], indices: number[]): NormalizedLandmark {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const idx of indices) {
    const p = landmarks[idx];
    x += p.x;
    y += p.y;
    z += p.z;
  }
  const n = indices.length;
  return { x: x / n, y: y / n, z: z / n, visibility: 1 };
}

function computeGazeSample(landmarks: NormalizedLandmark[]): {
  rawX: number;
  rawY: number;
  isBlinking: boolean;
} | null {
  if (landmarks.length < 478) return null;

  // Left eye corners & lids
  const lOuter = landmarks[33];
  const lInner = landmarks[133];
  const lTop = landmarks[159];
  const lBottom = landmarks[145];
  const lIris = avgLandmark(landmarks, [468, 469, 470, 471, 472]);

  // Right eye corners & lids
  const rInner = landmarks[362];
  const rOuter = landmarks[263];
  const rTop = landmarks[386];
  const rBottom = landmarks[374];
  const rIris = avgLandmark(landmarks, [473, 474, 475, 476, 477]);

  const lWidth = Math.max(0.001, dist(lOuter, lInner));
  const rWidth = Math.max(0.001, dist(rInner, rOuter));
  const lHeight = dist(lTop, lBottom);
  const rHeight = dist(rTop, rBottom);

  const ear = (lHeight / lWidth + rHeight / rWidth) / 2;
  const isBlinking = ear < 0.16;

  // Normalized iris position within eye socket (0..1)
  // Camera is horizontally mirrored: looking right decreases raw X
  const lIrisX = (lIris.x - lOuter.x) / (lInner.x - lOuter.x || 0.001);
  const rIrisX = (rIris.x - rInner.x) / (rOuter.x - rInner.x || 0.001);
  const irisX = 1 - (lIrisX + rIrisX) / 2;

  const lCenterY = (lTop.y + lBottom.y) / 2;
  const rCenterY = (rTop.y + rBottom.y) / 2;
  const irisY =
    ((lIris.y - lCenterY) / Math.max(0.004, lHeight) +
      (rIris.y - rCenterY) / Math.max(0.004, rHeight)) /
      2 +
    0.5;

  // Subtle head pose contribution (yaw + pitch) for comfortable full-screen reach
  const lCheek = landmarks[234];
  const rCheek = landmarks[454];
  const forehead = landmarks[10];
  const chin = landmarks[152];
  const nose = landmarks[1];

  const faceWidth = Math.max(0.01, rCheek.x - lCheek.x);
  const faceHeight = Math.max(0.01, chin.y - forehead.y);
  const headYaw = 1 - (nose.x - lCheek.x) / faceWidth; // mirrored
  const headPitch = (nose.y - forehead.y) / faceHeight;

  const rawX = irisX * 0.55 + headYaw * 0.45;
  const rawY = irisY * 0.45 + headPitch * 0.55;

  return { rawX, rawY, isBlinking };
}

export function useEyeTracking({
  enabled,
  stream,
  videoRef,
  onDwellClick,
}: UseEyeTrackingOptions) {
  const landmarkerRef = useRef<FaceLandmarker | null>(null);
  const onDwellClickRef = useRef(onDwellClick);
  onDwellClickRef.current = onDwellClick;

  const [ready, setReady] = useState(false);
  const [loadingModel, setLoadingModel] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);

  const calibrationSamplesRef = useRef<{ x: number; y: number }[]>([]);
  const neutralRef = useRef<{ x: number; y: number } | null>(null);

  const [cursor, setCursor] = useState<EyeCursorState>({
    x: typeof window !== 'undefined' ? window.innerWidth / 2 : 500,
    y: typeof window !== 'undefined' ? window.innerHeight / 2 : 400,
    visible: false,
    faceDetected: false,
    isBlinking: false,
    calibrating: true,
    dwellProgress: 0,
    targetLabel: null,
    targetRect: null,
    clickRipple: null,
  });

  const recalibrate = useCallback(() => {
    calibrationSamplesRef.current = [];
    neutralRef.current = null;
    setCursor((prev) => ({
      ...prev,
      calibrating: true,
      dwellProgress: 0,
      targetLabel: null,
      targetRect: null,
    }));
  }, []);

  // Load MediaPipe FaceLandmarker when enabled
  useEffect(() => {
    if (!enabled) return;
    if (landmarkerRef.current) {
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
        const landmarker = await FaceLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath:
              'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numFaces: 1,
          minFaceDetectionConfidence: 0.5,
          minFacePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        });
        if (cancelled) {
          landmarker.close();
          return;
        }
        landmarkerRef.current = landmarker;
        setReady(true);
      } catch {
        if (!cancelled) {
          setModelError("Ko'z kuzatuv modelini yuklab bo'lmadi");
        }
      } finally {
        if (!cancelled) setLoadingModel(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled]);

  // Main gaze tracking + 3-second dwell click loop
  useEffect(() => {
    const hasVideo = Boolean(stream && stream.getVideoTracks().length > 0);
    if (!enabled || !ready || !hasVideo) {
      setCursor((prev) => ({
        ...prev,
        visible: false,
        faceDetected: false,
        dwellProgress: 0,
        targetLabel: null,
        targetRect: null,
      }));
      return;
    }

    let rafId = 0;
    let lastVideoTime = -1;
    let smoothX = window.innerWidth / 2;
    let smoothY = window.innerHeight / 2;

    let dwellTarget: HTMLElement | null = null;
    let dwellStartAt = 0;
    let dwellAnchorX = 0;
    let dwellAnchorY = 0;
    let lastClickedTarget: HTMLElement | null = null;
    let rippleCounter = 0;
    let activeRipple: { x: number; y: number; id: number } | null = null;
    let rippleClearTimer: ReturnType<typeof setTimeout> | null = null;
    let lastScrollAt = 0;

    const triggerClick = (el: HTMLElement, x: number, y: number) => {
      rippleCounter += 1;
      activeRipple = { x, y, id: rippleCounter };
      if (rippleClearTimer) clearTimeout(rippleClearTimer);
      rippleClearTimer = setTimeout(() => {
        activeRipple = null;
      }, 650);

      const label = getTargetLabel(el);
      try {
        el.focus({ preventScroll: true });
      } catch {
        // ignore
      }
      el.click();
      onDwellClickRef.current?.(el, label);
    };

    const tick = () => {
      const video = videoRef.current;
      const landmarker = landmarkerRef.current;

      if (video && landmarker && video.readyState >= 2) {
        const now = performance.now();
        let detectedFace = false;
        let blinking = false;

        if (video.currentTime !== lastVideoTime) {
          lastVideoTime = video.currentTime;
          try {
            const result = landmarker.detectForVideo(video, now);
            const face = result.faceLandmarks?.[0];
            if (face) {
              const gaze = computeGazeSample(face);
              if (gaze) {
                detectedFace = true;
                blinking = gaze.isBlinking;

                if (!blinking) {
                  // Auto-calibrate first 12 frames while user looks naturally forward
                  if (!neutralRef.current) {
                    calibrationSamplesRef.current.push({ x: gaze.rawX, y: gaze.rawY });
                    if (calibrationSamplesRef.current.length >= 12) {
                      const sum = calibrationSamplesRef.current.reduce(
                        (acc, s) => ({ x: acc.x + s.x, y: acc.y + s.y }),
                        { x: 0, y: 0 }
                      );
                      const len = calibrationSamplesRef.current.length;
                      neutralRef.current = { x: sum.x / len, y: sum.y / len };
                    }
                  }

                  const neutral = neutralRef.current ?? { x: 0.5, y: 0.5 };
                  const dx = gaze.rawX - neutral.x;
                  const dy = gaze.rawY - neutral.y;

                  // Sensitivity tuned so gentle eye/head motion covers 100% of viewport
                  const gainX = 5.4;
                  const gainY = 6.2;

                  const normX = Math.min(0.98, Math.max(0.02, 0.5 + dx * gainX));
                  const normY = Math.min(0.98, Math.max(0.02, 0.5 + dy * gainY));

                  const targetX = normX * window.innerWidth;
                  const targetY = normY * window.innerHeight;

                  // Speed-adaptive smoothing: steady when focused, snappy on saccades
                  const delta = Math.hypot(targetX - smoothX, targetY - smoothY);
                  if (delta > 3) {
                    const alpha = delta > 90 ? 0.3 : delta > 30 ? 0.18 : 0.09;
                    smoothX = smoothX + (targetX - smoothX) * alpha;
                    smoothY = smoothY + (targetY - smoothY) * alpha;
                  }
                }
              }
            }
          } catch {
            // ignore transient frame error
          }
        } else if (neutralRef.current) {
          detectedFace = true;
        }

        // Dwell-click & edge auto-scroll evaluation
        const hovered = detectedFace ? findInteractiveTarget(smoothX, smoothY) : null;

        // Gentle edge scroll when looking at top/bottom edge and not hovering a control
        if (detectedFace && !hovered && now - lastScrollAt > 50) {
          if (smoothY < window.innerHeight * 0.07 && window.scrollY > 0) {
            window.scrollBy({ top: -10, behavior: 'auto' });
            lastScrollAt = now;
          } else if (smoothY > window.innerHeight * 0.93) {
            window.scrollBy({ top: 10, behavior: 'auto' });
            lastScrollAt = now;
          }
        }

        if (lastClickedTarget && hovered !== lastClickedTarget) {
          lastClickedTarget = null;
        }

        let dwellProgress = 0;
        let targetLabel: string | null = null;
        let targetRect: EyeCursorState['targetRect'] = null;

        if (hovered && hovered !== lastClickedTarget) {
          const rect = hovered.getBoundingClientRect();
          targetRect = {
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          };
          targetLabel = getTargetLabel(hovered);

          const movedFar = Math.hypot(smoothX - dwellAnchorX, smoothY - dwellAnchorY) > 48;
          if (dwellTarget !== hovered || movedFar) {
            dwellTarget = hovered;
            dwellStartAt = now;
            dwellAnchorX = smoothX;
            dwellAnchorY = smoothY;
          }

          const elapsed = now - dwellStartAt;
          dwellProgress = Math.min(1, elapsed / DWELL_DURATION_MS);

          if (elapsed >= DWELL_DURATION_MS) {
            lastClickedTarget = hovered;
            dwellTarget = null;
            dwellProgress = 0;
            triggerClick(hovered, smoothX, smoothY);
          }
        } else {
          dwellTarget = null;
          dwellStartAt = 0;
          if (hovered) {
            const rect = hovered.getBoundingClientRect();
            targetRect = {
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
            };
            targetLabel = getTargetLabel(hovered);
          }
        }

        setCursor({
          x: smoothX,
          y: smoothY,
          visible: detectedFace || Boolean(neutralRef.current),
          faceDetected: detectedFace,
          isBlinking: blinking,
          calibrating: !neutralRef.current,
          dwellProgress,
          targetLabel,
          targetRect,
          clickRipple: activeRipple,
        });
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      if (rippleClearTimer) clearTimeout(rippleClearTimer);
    };
  }, [enabled, ready, stream, videoRef]);

  useEffect(() => {
    return () => {
      landmarkerRef.current?.close();
      landmarkerRef.current = null;
    };
  }, []);

  return {
    ready,
    loadingModel,
    modelError,
    cursor,
    recalibrate,
  };
}
