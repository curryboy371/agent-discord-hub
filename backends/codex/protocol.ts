// backends/codex/protocol.ts
// The part of the Codex 0.180.0 app-server protocol the bot uses, written by hand from
// `codex app-server generate-ts --experimental`. Field names are the server's. Values read from
// the server are checked at runtime (billing.ts, events.ts); these types only document them.

export interface InitializeParams {
  clientInfo: { name: string; title: string | null; version: string };
  capabilities: { experimentalApi: boolean; requestAttestation: boolean };
}

export type PlanType = string;

export type Account =
  | { type: "apiKey" }
  | { type: "chatgpt"; email: string | null; planType: PlanType; workspaceName: string | null }
  | { type: "amazonBedrock"; usesCodexManagedCredentials: boolean }
  | { type: "gcp" };

export interface GetAccountResponse {
  account: Account | null;
  userId: string | null;
  /** false when the configured model provider does not use the OpenAI login. */
  requiresOpenaiAuth: boolean;
}

export interface RateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  /** Unix seconds. */
  resetsAt: number | null;
}

export interface CreditsSnapshot {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface RateLimitSnapshot {
  limitId: string | null;
  primary: RateLimitWindow | null;
  secondary: RateLimitWindow | null;
  credits: CreditsSnapshot | null;
  /** null = unavailable. */
  spendControlReached: boolean | null;
  planType: PlanType | null;
  rateLimitReachedType: string | null;
}

export interface GetAccountRateLimitsResponse {
  /** null = unavailable. */
  ordinaryUsageAllowed: boolean | null;
  rateLimits: RateLimitSnapshot;
  rateLimitsByLimitId: Record<string, RateLimitSnapshot> | null;
}

/** `account/rateLimits/updated`: a sparse update; null fields do not clear earlier values. */
export interface AccountRateLimitsUpdatedNotification {
  rateLimits: RateLimitSnapshot;
}

/** `account/updated`. */
export interface AccountUpdatedNotification {
  authMode: string | null;
  planType: PlanType | null;
}

export interface ReasoningEffortOption {
  reasoningEffort: string;
  description: string;
}

export interface Model {
  id: string;
  hidden: boolean;
  isDefault: boolean;
  supportedReasoningEfforts: ReasoningEffortOption[];
  defaultReasoningEffort: string;
}

export interface ModelListResponse {
  data: Model[];
  nextCursor: string | null;
}

export type AskForApproval = "untrusted" | "on-request" | "never";
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

/** Settings shared by `thread/start` and `thread/resume`. */
export interface ThreadSettings {
  cwd: string;
  approvalPolicy: AskForApproval;
  approvalsReviewer: "user";
  sandbox: SandboxMode;
  developerInstructions: string;
  /** Overrides `model_provider` from config.toml. */
  modelProvider: string;
  config: Record<string, unknown>;
}

/** The part of `thread/start` and `thread/resume` replies the bot reads. */
export interface ThreadResponse {
  thread: { id: string };
  model: string;
  /** The provider the thread runs on; the bot requires "openai". */
  modelProvider: string;
}

export interface UserInputText {
  type: "text";
  text: string;
  text_elements: [];
}

export interface TurnStartParams {
  threadId: string;
  input: UserInputText[];
  model?: string;
  effort?: string;
}

export type CodexErrorInfo = string | Record<string, unknown>;

export interface TurnError {
  message: string;
  codexErrorInfo: CodexErrorInfo | null;
  additionalDetails: string | null;
}

export interface Turn {
  id: string;
  status: "completed" | "interrupted" | "failed" | "inProgress";
  error: TurnError | null;
}

export interface TurnStartResponse {
  turn: Turn;
}

/** `turn/completed`. */
export interface TurnCompletedNotification {
  threadId: string;
  turn: Turn;
}

/** `error`. willRetry = a transient error the server retries by itself. */
export interface ErrorNotification {
  error: TurnError;
  willRetry: boolean;
  threadId: string;
  turnId: string;
}

export interface FileUpdateChange {
  path: string;
  diff: string;
}

/** The thread items the bot maps; other `type` values are ignored. */
export type ThreadItem =
  | { type: "agentMessage"; id: string; text: string; phase: string | null }
  | { type: "reasoning"; id: string; summary: string[]; content: string[] }
  | { type: "commandExecution"; id: string; command: string; cwd: string }
  | { type: "fileChange"; id: string; changes: FileUpdateChange[] }
  | { type: "mcpToolCall"; id: string; server: string; tool: string; arguments: unknown }
  | { type: "webSearch"; id: string; query: string }
  | { type: string; id: string };

export interface TokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface ThreadTokenUsage {
  total: TokenUsageBreakdown;
  /** The last model call. */
  last: TokenUsageBreakdown;
  modelContextWindow: number | null;
}

/** `thread/tokenUsage/updated`. */
export interface ThreadTokenUsageUpdatedNotification {
  threadId: string;
  turnId: string;
  tokenUsage: ThreadTokenUsage;
}

/** `item/started` and `item/completed`. */
export interface ItemNotification {
  item: ThreadItem;
  threadId: string;
  turnId: string;
}

/** `mcpServer/startupStatus/updated`. */
export interface McpServerStatusUpdatedNotification {
  threadId: string | null;
  name: string;
  status: "starting" | "ready" | "failed" | "cancelled";
  error: string | null;
}

export interface CommandExecutionRequestApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  command?: string | null;
  cwd?: string | null;
}

export interface FileChangeRequestApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  grantRoot?: string | null;
}

export interface RequestPermissionProfile {
  network: { enabled: boolean | null } | null;
  fileSystem: { read: string[] | null; write: string[] | null } | null;
}

export interface PermissionsRequestApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  cwd: string;
  reason: string | null;
  permissions: RequestPermissionProfile;
}

export interface McpServerElicitationRequestParams {
  threadId: string;
  turnId: string | null;
  serverName: string;
  mode: string;
  message?: string;
  title?: string;
  description?: string;
}

export interface ToolRequestUserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: { label: string; description: string }[] | null;
}

export interface ToolRequestUserInputParams {
  threadId: string;
  turnId: string;
  itemId: string;
  questions: ToolRequestUserInputQuestion[];
}

export interface ToolRequestUserInputResponse {
  answers: Record<string, { answers: string[] }>;
}
