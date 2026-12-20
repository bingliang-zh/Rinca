import { clampReasoningEffort } from '../chat/reasoningOptions';


export interface AgentSelection { modelKey: string; thinkingLevel: string }
export interface AgentSelectionModel {
  key: string;
  reasoningOptions: string[];
  defaultReasoning?: string;
}

/**
 * The pick the Agent surface will send. It is the shared Chat/Agent choice,
 * never the runtime's last applied pair: a resumed session answers with the
 * model most recently chosen, the same way the Codex CLI resumes. A model the
 * runtime cannot drive falls back to the first one it can, and a tier the new
 * model cannot honour falls back to that model's default.
 */
export function resolveAgentSelection(
  preferred: Partial<AgentSelection> | undefined,
  models: AgentSelectionModel[],
): AgentSelection {
  const model = models.find(item => item.key === preferred?.modelKey) ?? models[0];
  if (!model) return { modelKey: '', thinkingLevel: 'off' };
  return {
    modelKey: model.key,
    thinkingLevel: clampReasoningEffort(preferred?.thinkingLevel ?? 'off',
      model.reasoningOptions, model.defaultReasoning),
  };
}
