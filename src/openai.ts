import { ApiError, type NormalizedChatRequest, type UpstreamMessage } from "./types";

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readImageUrl(part: UnknownRecord): string | null {
  const value = part.image_url;
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value.url === "string") return value.url;
  return null;
}

function normalizeContent(content: unknown): { text: string; image: string | null } {
  if (typeof content === "string") return { text: content, image: null };
  if (content === null) return { text: "", image: null };

  if (!Array.isArray(content)) {
    throw new ApiError("messages[].content must be a string or an array of content parts.", 400, "invalid_request_error", null, "messages");
  }

  const text: string[] = [];
  let image: string | null = null;

  for (const rawPart of content) {
    if (!isRecord(rawPart)) continue;
    const type = rawPart.type;

    if ((type === "text" || type === "input_text") && typeof rawPart.text === "string") {
      text.push(rawPart.text);
      continue;
    }

    if (type === "image_url" || type === "input_image") {
      const url = readImageUrl(rawPart) ?? (typeof rawPart.image_url === "string" ? rawPart.image_url : null);
      if (!url) continue;
      if (!url.startsWith("data:image/")) {
        throw new ApiError("Only data: image URLs are supported by this upstream.", 400, "invalid_request_error", null, "messages");
      }
      if (image) {
        throw new ApiError("Only one image is supported per request.", 400, "invalid_request_error", null, "messages");
      }
      image = url;
    }
  }

  return { text: text.join("\n"), image };
}

function normalizeRole(role: unknown): UpstreamMessage["role"] {
  if (role === "system" || role === "user" || role === "assistant") return role;
  if (role === "developer") return "system";
  throw new ApiError(`Unsupported message role: ${String(role)}`, 400, "invalid_request_error", null, "messages");
}

export function normalizeChatRequest(value: unknown, contextMode: "full" | "last" = "full"): NormalizedChatRequest {
  if (!isRecord(value)) {
    throw new ApiError("Request body must be a JSON object.");
  }
  if (!Array.isArray(value.messages) || value.messages.length === 0) {
    throw new ApiError("messages must be a non-empty array.", 400, "invalid_request_error", null, "messages");
  }

  const messages: UpstreamMessage[] = [];
  let image = "";

  for (const rawMessage of value.messages) {
    if (!isRecord(rawMessage)) {
      throw new ApiError("Each message must be an object.", 400, "invalid_request_error", null, "messages");
    }
    const role = normalizeRole(rawMessage.role);
    const content = normalizeContent(rawMessage.content);
    messages.push({ role, content: content.text });
    if (content.image) image = content.image;
  }

  let selected = messages;
  if (contextMode === "last") {
    let lastUserIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === "user") {
        lastUserIndex = index;
        break;
      }
    }
    if (lastUserIndex < 0) {
      throw new ApiError("CONTEXT_MODE=last requires at least one user message.", 400, "invalid_request_error", null, "messages");
    }
    selected = [
      ...messages.filter((message, index) => message.role === "system" && index < lastUserIndex),
      messages[lastUserIndex],
    ];
  }

  return {
    messages: selected,
    image,
    stream: value.stream === true,
  };
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const character of text) {
    if (character.codePointAt(0)! <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.ceil(ascii / 4) + nonAscii);
}

export function estimatePromptTokens(messages: UpstreamMessage[]): number {
  return messages.reduce((total, message) => total + estimateTokens(message.role) + estimateTokens(message.content) + 3, 0);
}
