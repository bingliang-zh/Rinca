import { useCallback, useEffect, useRef, useState } from 'react';

/* Shared dictation for spec 65: desktop button or a deliberate touch hold.
   A short tap must not touch the microphone, even right after dictation. */

export type VoicePhase = 'idle' | 'listening' | 'cancelled';
export type VoiceHint = { tone: 'info' | 'error'; key: string } | null;

type SpeechResult = { resultIndex: number; results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> };
type Recognition = {
  lang: string; continuous: boolean; interimResults: boolean;
  start(): void; stop(): void; abort(): void;
  onresult: ((event: SpeechResult) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
};

const ArmDelayMs = 450, TapSlopPx = 10, CancelDistancePx = 48, HintMs = 2600;

type TouchLike = { identifier: number; clientX: number; clientY: number };
type TouchEventLike = { touches: ArrayLike<TouchLike>; changedTouches: ArrayLike<TouchLike>; preventDefault(): void };

function recognitionCtor(): (new () => Recognition) | null {
  const scope = globalThis as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

export default function useVoiceInput({ enabled, mode, lang, onConfirm, onTap }: {
  enabled: boolean;
  mode: 'touch' | 'desktop';
  lang: string;
  onConfirm: (text: string) => void;
  onTap: () => void;
}) {
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [transcript, setTranscript] = useState('');
  const [hint, setHint] = useState<VoiceHint>(null);
  const recognition = useRef<Recognition | null>(null);
  const origin = useRef<TouchLike | null>(null);
  const tap = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const armed = useRef(false), cancelled = useRef(false);
  const finalText = useRef(''), text = useRef('');
  const hintTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Latest callback identities, so the gesture handlers below can stay stable.
  const confirmText = useRef(onConfirm);
  confirmText.current = onConfirm;

  const showHint = useCallback((tone: 'info' | 'error', key: string) => {
    setHint({ tone, key });
    clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => setHint(null), HintMs);
  }, []);

  const dropRecognition = useCallback((mode: 'stop' | 'abort') => {
    const current = recognition.current;
    recognition.current = null;
    if (!current) return;
    current.onresult = null; current.onerror = null; current.onend = null;
    try { (mode === 'stop' ? current.stop : current.abort).call(current); } catch { /* already stopped */ }
  }, []);

  const closeOverlay = useCallback(() => {
    clearTimeout(timer.current);
    armed.current = false; cancelled.current = false; origin.current = null;
    setPhase('idle'); setTranscript(''); finalText.current = ''; text.current = '';
  }, []);

  const startRecognition = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) return false;
    try {
      const instance = new Ctor();
      instance.lang = lang;
      instance.continuous = true;
      instance.interimResults = true;
      instance.onresult = event => {
        if (recognition.current !== instance) return;
        let interim = '';
        for (let index = event.resultIndex; index < event.results.length; index++) {
          const result = event.results[index];
          if (result.isFinal) finalText.current = `${finalText.current} ${result[0].transcript}`.trim();
          else interim += result[0].transcript;
        }
        // Commit the best transcript so far: all final segments plus the
        // current interim tail.
        const best = `${finalText.current} ${interim}`.trim();
        text.current = best;
        setTranscript(best);
      };
      instance.onerror = event => {
        if (recognition.current !== instance || !armed.current) return;
        closeOverlay();
        dropRecognition('abort');
        showHint('error', event.error === 'not-allowed' || event.error === 'service-not-allowed'
          ? 'fleet.voice_denied' : event.error === 'no-speech' ? 'fleet.voice_no_speech' : 'fleet.voice_failed');
      };
      instance.onend = () => {
        // Keep listening through pauses until the user finishes dictating.
        if (armed.current && recognition.current === instance) {
          try { instance.start(); } catch { /* stop can still use the last transcript */ }
        }
      };
      recognition.current = instance;
      instance.start();
      return true;
    } catch {
      dropRecognition('abort');
      return false;
    }
  }, [closeOverlay, dropRecognition, lang, showHint]);

  const finish = useCallback((commit: boolean, capture: 'stop' | 'abort' = 'abort') => {
    const said = text.current.trim();
    closeOverlay();
    dropRecognition(capture);
    if (!commit) return;
    if (said) confirmText.current(said);
    else showHint('info', 'fleet.voice_no_speech');
  }, [closeOverlay, dropRecognition, showHint]);

  const startDesktop = () => {
    if (!enabled || mode !== 'desktop' || recognition.current) return;
    armed.current = true;
    if (!startRecognition()) {
      closeOverlay();
      showHint('error', 'fleet.voice_unsupported');
      return;
    }
    if (recognition.current) {
      setHint(null);
      setPhase('listening');
    }
  };

  const begin = (touch: TouchLike) => {
    if (origin.current || !enabled || mode !== 'touch') return;
    origin.current = touch;
    tap.current = true;
    timer.current = setTimeout(() => {
      if (!origin.current || !tap.current) return;
      armed.current = true;
      if (!startRecognition()) { closeOverlay(); showHint('error', 'fleet.voice_unsupported'); return; }
      if (!recognition.current) return;
      setPhase('listening');
      (document.activeElement as HTMLElement | null)?.blur?.();
    }, ArmDelayMs);
  };

  const withinTapSlop = (touch: TouchLike, start: TouchLike) =>
    Math.hypot(touch.clientX - start.clientX, touch.clientY - start.clientY) <= TapSlopPx;

  const move = (touch: TouchLike) => {
    const start = origin.current;
    if (!start || touch.identifier !== start.identifier) return;
    if (!withinTapSlop(touch, start)) tap.current = false;
    if (!armed.current) return;
    const away = start.clientY - touch.clientY > CancelDistancePx;
    if (away !== cancelled.current) {
      cancelled.current = away;
      setPhase(away ? 'cancelled' : 'listening');
    }
  };

  useEffect(() => {
    if (!enabled || origin.current || recognition.current) finish(false);
  }, [enabled, mode, finish]);
  useEffect(() => () => { clearTimeout(timer.current); clearTimeout(hintTimer.current); dropRecognition('abort'); }, [dropRecognition]);

  return {
    phase, transcript, hint,
    startDesktop,
    stopDesktop: () => { if (enabled && mode === 'desktop' && armed.current) finish(true, 'stop'); },
    cancelDesktop: () => finish(false),
    handlers: {
      onTouchStart: (event: TouchEventLike) => {
        if (event.touches.length === 1) begin(event.touches[0]);
        else tap.current = false;
      },
      onTouchMove: (event: TouchEventLike) => {
        const touch = event.touches[0];
        if (touch) move(touch);
      },
      onTouchEnd: (event: TouchEventLike) => {
        const start = origin.current;
        if (!start) return;
        const touch = Array.from(event.changedTouches).find(t => t.identifier === start.identifier);
        if (!touch) return;
        const shouldFocus = enabled && !armed.current && tap.current && withinTapSlop(touch, start);
        // An armed press swallows its own end so the closing overlay cannot
        // click through or refocus the textarea.
        if (armed.current) event.preventDefault();
        // Commit the transcript we already have and end microphone capture
        // without a final flush competing with the next keyboard tap.
        finish(armed.current && !cancelled.current);
        // Keep focus within the touchend activation for the iPad keyboard.
        if (shouldFocus) onTap();
      },
      onTouchCancel: (event: TouchEventLike) => {
        if (Array.from(event.changedTouches).some(t => t.identifier === origin.current?.identifier)) finish(false);
      },
    },
  };
}
