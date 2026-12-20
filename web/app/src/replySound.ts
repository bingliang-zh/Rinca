import { useEffect } from 'react';

let audio: AudioContext | undefined;
let lastPlayedAt = -Infinity;
let resuming: Promise<void> | undefined;

/** Call from a user gesture. Do not enqueue an automatic cue while blocked. */
export async function activateReplySound(): Promise<void> {
  try {
    if (!audio || audio.state === 'closed') {
      audio = new AudioContext();
      lastPlayedAt = -Infinity;
    }
    if (audio.state !== 'running') {
      resuming ??= audio.resume().finally(() => { resuming = undefined; });
      await resuming;
    }
  } catch { /* Audio is optional. */ }
}

export function useReplySoundActivation() {
  useEffect(() => {
    const activate = (event: Event) => { if (event.isTrusted) void activateReplySound(); };
    window.addEventListener('click', activate, true);
    window.addEventListener('keydown', activate, true);
    return () => {
      window.removeEventListener('click', activate, true);
      window.removeEventListener('keydown', activate, true);
    };
  }, []);
}

/** Two quiet sine notes with smooth envelopes; also used by Storybook. */
export function playReplySound(): boolean {
  const context = audio;
  if (context?.state !== 'running') return false;
  const now = context.currentTime;
  if (now - lastPlayedAt < 0.35) return false;
  try {
    [523.25, 659.25].forEach((frequency, i) => {
      const start = now + i * 0.09;
      const tone = context.createOscillator(), gain = context.createGain();
      tone.frequency.value = frequency;
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.055, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.17);
      tone.connect(gain).connect(context.destination);
      tone.onended = () => { tone.disconnect(); gain.disconnect(); };
      tone.start(start);
      tone.stop(start + 0.18);
    });
    lastPlayedAt = now;
    return true;
  } catch { return false; }
}
