// Ambient Express augmentation shared by every request surface. It lives in a
// .d.ts (not in server.ts/agent.ts) so any project that type-checks a subset
// of src — for example tsconfig.protocol.json, whose graph reaches routers
// like fleetEnrollments.ts but never server.ts — still sees the property.
import type { ApiKey } from './auth';

declare global {
  namespace Express {
    interface Request {
      apiKey?: ApiKey;
      requestId?: string;
    }
  }
}
