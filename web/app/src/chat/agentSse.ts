/** Parses agent SSE frames while tolerating CRLF and chunk boundaries. */
import type { AgentEvent } from "./agentTypes";

export class AgentSseParser {
  private buffer = '';
  private eventName: string | null = null;
  private dataLine: string | null = null;

  push(chunk: string): AgentEvent[] {
    this.buffer += chunk;
    const out: AgentEvent[] = [];
    let index: number;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      const event = this.consumeLine(line);
      if (event) out.push(event);
    }
    return out;
  }

  flush(): AgentEvent[] {
    if (this.buffer) {
      const lines = this.buffer.split('\n');
      this.buffer = '';
      for (const line of lines) {
        const event = this.consumeLine(line.replace(/\r$/, ''));
        if (event) return [event];
      }
    }
    const event = this.emit();
    this.eventName = null;
    this.dataLine = null;
    this.buffer = '';
    return event ? [event] : [];
  }

  private consumeLine(line: string): AgentEvent | null {
    if (line === '') {
      const event = this.emit();
      this.eventName = null;
      this.dataLine = null;
      return event;
    }
    if (line.startsWith('event:')) {
      this.eventName = line.slice(6).trim();
      return null;
    }
    if (line.startsWith('data:')) {
      this.dataLine = line.slice(5).trim();
      return null;
    }
    return null;
  }

  private emit(): AgentEvent | null {
    if (this.eventName !== 'agent' || this.dataLine === null) return null;
    try {
      const data = JSON.parse(this.dataLine);
      if (data && typeof data === 'object' && typeof data.type === 'string') {
        return data as AgentEvent;
      }
    } catch {
      // Malformed frame: ignored, never forwarded.
    }
    return null;
  }
}
