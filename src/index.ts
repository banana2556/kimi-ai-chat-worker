import { estimatePromptTokens, estimateTokens, normalizeChatRequest } from "./openai";
import { collectUpstreamStream, createOpenAIStream } from "./stream";
import { ApiError, type Env } from "./types";
import { openFreshUpstreamStream } from "./upstream";

const DEFAULT_MODEL = "kimi-ai-chat";
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-API-Key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};

function json(body: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  for (const [name, value] of Object.entries(corsHeaders)) headers.set(name, value);
  return new Response(JSON.stringify(body), { status, headers });
}

function openAIError(error: ApiError): Response {
  return json({
    error: {
      message: error.message,
      type: error.type,
      param: error.param,
      code: error.code,
    },
  }, error.status);
}

function isAuthorized(request: Request, env: Env): boolean {
  if (!env.API_KEY) return true;
  const authorization = request.headers.get("Authorization");
  const xApiKey = request.headers.get("X-API-Key");
  return authorization === `Bearer ${env.API_KEY}` || xApiKey === env.API_KEY;
}

function requestedUsage(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const options = (body as Record<string, unknown>).stream_options;
  return typeof options === "object" && options !== null && (options as Record<string, unknown>).include_usage === true;
}

async function handleChat(request: Request, env: Env): Promise<Response> {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > MAX_BODY_BYTES) {
    throw new ApiError("Request body is too large.", 413, "invalid_request_error", "request_too_large");
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ApiError("Request body must contain valid JSON.");
  }

  const contextMode = env.CONTEXT_MODE === "last" ? "last" : "full";
  const input = normalizeChatRequest(body, contextMode);
  const model = env.MODEL_NAME || DEFAULT_MODEL;
  const id = `chatcmpl-${crypto.randomUUID().replaceAll("-", "")}`;
  const created = Math.floor(Date.now() / 1000);
  const promptTokens = estimatePromptTokens(input.messages);

  const upstream = await openFreshUpstreamStream(env, input.messages, input.image, request.signal);
  if (!upstream.body) {
    throw new ApiError("Upstream returned no stream.", 502, "upstream_error", "upstream_empty_response");
  }

  if (input.stream) {
    const responseStream = createOpenAIStream(upstream.body, {
      id,
      created,
      model,
      promptTokens,
      includeUsage: requestedUsage(body),
    });
    return new Response(responseStream, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const content = await collectUpstreamStream(upstream.body);
  const completionTokens = estimateTokens(content);
  return json({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{
      index: 0,
      message: { role: "assistant", content },
      logprobs: null,
      finish_reason: "stop",
    }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  });
}

function modelObject(model: string): Record<string, unknown> {
  return {
    id: model,
    object: "model",
    created: 0,
    owned_by: "kimi-ai-chat-worker",
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });

    const url = new URL(request.url);
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname;

    if (path === "/" && request.method === "GET") {
      return json({
        name: "kimi-ai-chat-worker",
        status: "ok",
        stateless: true,
        endpoints: ["GET /v1/models", "POST /v1/chat/completions", "GET /health"],
      });
    }
    if (path === "/health" && request.method === "GET") return json({ status: "ok" });

    if (path.startsWith("/v1/") && !isAuthorized(request, env)) {
      return openAIError(new ApiError("Invalid API key.", 401, "authentication_error", "invalid_api_key"));
    }

    const model = env.MODEL_NAME || DEFAULT_MODEL;
    if (path === "/v1/models" && request.method === "GET") {
      return json({ object: "list", data: [modelObject(model)] });
    }
    if (path === `/v1/models/${encodeURIComponent(model)}` && request.method === "GET") {
      return json(modelObject(model));
    }
    if (path === "/v1/chat/completions" && request.method === "POST") {
      try {
        return await handleChat(request, env);
      } catch (error) {
        if (error instanceof ApiError) return openAIError(error);
        const message = error instanceof Error ? error.message : "Unknown internal error.";
        return openAIError(new ApiError(message, 500, "server_error", "internal_error"));
      }
    }

    return openAIError(new ApiError("Not found.", 404, "invalid_request_error", "not_found"));
  },
} satisfies ExportedHandler<Env>;
