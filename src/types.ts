export interface Env {
  API_KEY?: string;
  UPSTREAM_CHAT_URL?: string;
  MODEL_NAME?: string;
  CONTEXT_MODE?: "full" | "last";
}

export interface UpstreamMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface NormalizedChatRequest {
  messages: UpstreamMessage[];
  image: string;
  stream: boolean;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
    public readonly type = "invalid_request_error",
    public readonly code: string | null = null,
    public readonly param: string | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}
