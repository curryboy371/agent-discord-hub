// backends/types.ts
// The contract between the hub and an agent backend: what a backend offers (AgentBackend), what one
// run needs (RunRequest), and how a backend introduces itself to the hub (BackendDefinition).
import type { ManagerContext } from "../manager/actions.ts";
import type { ManagerMcpHost } from "../manager/mcp-http.ts";

/** Asks people whether a tool may run: true allows it; false or a rejection denies it. */
export type PermissionRequestCallback = (tool: string, input: Record<string, unknown>) => Promise<boolean>;

/**
 * An agent's multiple-choice questions. The field names follow the agents' own question tool schema;
 * each backend maps its question requests onto it.
 */
export interface AgentQuestions {
  questions: AgentQuestion[];
  /** Filled in when the answers go back to the agent. */
  answers?: Record<string, string>;
}

export interface AgentQuestion {
  question: string;
  /** Short tag shown above the question. */
  header: string;
  options: AgentQuestionOption[];
  /** More than one option may be picked. */
  multiSelect?: boolean;
}

export interface AgentQuestionOption {
  label: string;
  description: string;
}

/** Shows the questions in Discord and resolves with each question's chosen answer; rejects = no answer. */
export type QuestionCallback = (input: AgentQuestions) => Promise<Record<string, string>>;

/** One piece of agent output, already reduced to what Discord shows. */
export interface AgentMessage {
  type:
    | "text"
    | "tool_use"
    | "tool_result"
    | "thinking"
    | "system"
    | "other"
    | "permission_denied"
    | "task_notification"
    | "task_started"
    | "tool_progress"
    | "tool_summary";
  content: string;
  // deno-lint-ignore no-explicit-any
  metadata?: any;
}

export interface RunRequest {
  channelId: string;
  workDir: string;
  prompt: string;
  controller: AbortController;
  sessionId?: string;
  model?: string;
  effort?: string;
  /** undefined = the backend's default, null = no timeout */
  timeoutMs?: number | null;
  /** Called with the session ID as soon as the agent reports it. */
  onSessionId(sessionId: string): void;
  onMessages(messages: AgentMessage[]): void;
  /** Reports the size of the session's context, in tokens, whenever the backend learns it. */
  onUsage?(usage: { contextTokens: number }): void;
  onQuestion: QuestionCallback;
  onPermissionRequest: PermissionRequestCallback;
  /** Set for manager channels. The backend decides how to offer these tools to its agent. */
  managerTools?: ManagerContext;
}

export interface AgentBackend {
  /** Stored in the registry and used in commands; lowercase. */
  readonly id: string;
  /** The name shown in Discord. */
  readonly label: string;
  readonly effortLevels: readonly string[];
  /** Shown when a model value is rejected. */
  readonly modelHint: string;
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  /** The cheapest model, for short side jobs (the subject judge). Unset = the backend's default model. */
  readonly cheapModel?: string;
  isValidModel(value: string): boolean;
  /** Problems that make the backend unusable (missing login, billed credentials). Empty = ready. */
  preflight(env: Record<string, string | undefined>): Promise<string[]>;
  /** True when the error means the stored session cannot be resumed. */
  isResumeFailure(err: unknown): boolean;
  run(request: RunRequest): Promise<{ sessionId?: string }>;
}

/** Shared services a backend may use. */
export interface BackendDeps {
  /** The local HTTP host of the manager tools; present when an enabled backend asked for it. */
  managerHost?: ManagerMcpHost;
}

/** How a backend introduces itself: listed in backends/catalog.ts, read by the config loader and main.ts. */
export interface BackendDefinition<S = unknown> {
  /** The backend's ID, as written in BACKENDS and stored in the registry. */
  readonly id: string;
  /** True when the backend reaches the manager tools over the local HTTP host. */
  readonly needsManagerHost: boolean;
  /** Reads and validates the backend's own env settings; called only when the backend is enabled. Throws ConfigError. */
  readSettings(env: Record<string, string | undefined>): S;
  create(settings: S, deps: BackendDeps): AgentBackend;
}
