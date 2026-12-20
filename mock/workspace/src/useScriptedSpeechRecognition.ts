import { useEffect } from 'react';

type FakeResult = { 0: { transcript: string }; isFinal: boolean };
type FakeResultEvent = { resultIndex: number; results: FakeResult[] };

export class ScriptedSpeechRecognition {
  static active: ScriptedSpeechRecognition | null = null;
  lang = ''; continuous = false; interimResults = false;
  onresult: ((event: FakeResultEvent) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  start() { ScriptedSpeechRecognition.active = this; }
  stop() { if (ScriptedSpeechRecognition.active === this) ScriptedSpeechRecognition.active = null; }
  abort() { this.stop(); }
  static say(results: FakeResult[]) {
    this.active?.onresult?.({ resultIndex: 0, results });
  }
}

export function useScriptedSpeechRecognition() {
  useEffect(() => {
    // Override both names so the tests never use the browser microphone.
    const scope = globalThis as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
    const native = scope.SpeechRecognition, prefixed = scope.webkitSpeechRecognition;
    scope.SpeechRecognition = scope.webkitSpeechRecognition = ScriptedSpeechRecognition;
    return () => {
      if (native === undefined) delete scope.SpeechRecognition; else scope.SpeechRecognition = native;
      if (prefixed === undefined) delete scope.webkitSpeechRecognition; else scope.webkitSpeechRecognition = prefixed;
      ScriptedSpeechRecognition.active = null;
    };
  }, []);
}
