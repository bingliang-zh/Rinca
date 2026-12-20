/** Capability discovery and native-catalog intersection (spec 22). */
import { API_BASE, authHeaders } from "../api";

export interface AgentModelsEntry {
  provider: string;
  id: string;
  web_search: boolean;
}

export interface AgentModelsDiscovery {
  /** Rollout flag for fresh eligible conversations; manual Agent mode remains available. */
  defaultModeEnabled: boolean;
  data: AgentModelsEntry[];
}

export interface AgentEligibleModelEntry {
  /** Selection key `${provider}:${catalogId}` matching the native catalog. */
  key: string;
  /** Exact public catalog id used in `/api/agent/chat` requests. */
  catalogId: string;
  /** Provider carried through to the provider-agnostic agent route. */
  provider?: string;
}

/** GET /api/agent/models — never throws; non-2xx / malformed means empty. */
export async function fetchAgentModels(token: string): Promise<AgentModelsDiscovery> {
  const unavailable: AgentModelsDiscovery = { defaultModeEnabled: false, data: [] };
  let resp: Response;
  try {
    resp = await fetch(`${API_BASE}/api/agent/models`, {
      headers: authHeaders(token),
      cache: 'no-store',
    });
  } catch {
    return unavailable;
  }
  if (!resp.ok) return unavailable;
  try {
    const json = await resp.json();
    const rows: unknown = Array.isArray(json?.data) ? json.data : [];
    const data = (rows as Array<Record<string, unknown>>)
      .filter((row) => row && typeof row === 'object'
        && typeof row.id === 'string' && typeof row.provider === 'string' && row.provider.length > 0
        && row.web_search === true)
      .map((row) => ({
        provider: String(row.provider),
        id: String(row.id),
        web_search: true,
      }));
    return {
      defaultModeEnabled: json?.default_mode_enabled === true,
      data,
    };
  } catch {
    return unavailable;
  }
}

/**
 * Intersect /api/agent/models rows with the native catalog dispatch so Default
 * mode is offered only for models the chat UI actually knows how to select.
 */
export function agentEligibleEntries(
  rows: AgentModelsEntry[],
  dispatch: Record<string, { provider?: string; modelId: string }>,
): AgentEligibleModelEntry[] {
  const out: AgentEligibleModelEntry[] = [];
  for (const row of rows) {
    if (row.web_search !== true) continue;
    const key = `${row.provider}:${row.id}`;
    const entry = dispatch[key];
    if (!entry) continue;
    if (entry.provider && entry.provider !== row.provider) continue;
    if (entry.modelId !== row.id) continue;
    out.push({ key, catalogId: row.id, provider: row.provider });
  }
  out.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}
