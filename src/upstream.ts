import { ApiError, type Env, type UpstreamMessage } from "./types";

const DEFAULT_CHAT_URL = "https://kimi-ai.chat/chat/";

interface UpstreamConfig {
  ajaxUrl: string;
  nonce: string;
}

type HeadersWithCookieHelpers = Headers & {
  getSetCookie?: () => string[];
  getAll?: (name: string) => string[];
};

function extractJsonObject(source: string, marker: string): string {
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0) throw new ApiError("Upstream configuration marker was not found.", 502, "upstream_error", "upstream_config_missing");

  const start = source.indexOf("{", markerIndex + marker.length);
  if (start < 0) throw new ApiError("Upstream configuration JSON was not found.", 502, "upstream_error", "upstream_config_missing");

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }

    if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }

  throw new ApiError("Upstream configuration JSON was incomplete.", 502, "upstream_error", "upstream_config_invalid");
}

function parseConfig(html: string): UpstreamConfig {
  let value: unknown;
  try {
    value = JSON.parse(extractJsonObject(html, "var KAC_CONFIG"));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("Upstream configuration could not be parsed.", 502, "upstream_error", "upstream_config_invalid");
  }

  if (typeof value !== "object" || value === null) {
    throw new ApiError("Upstream configuration was invalid.", 502, "upstream_error", "upstream_config_invalid");
  }

  const config = value as Record<string, unknown>;
  if (typeof config.ajaxUrl !== "string" || typeof config.nonce !== "string") {
    throw new ApiError("Upstream ajaxUrl or nonce was missing.", 502, "upstream_error", "upstream_config_invalid");
  }
  return { ajaxUrl: config.ajaxUrl, nonce: config.nonce };
}

function cookieHeaderFrom(responseHeaders: Headers): string | null {
  const headers = responseHeaders as HeadersWithCookieHelpers;
  let values: string[] = [];

  if (typeof headers.getSetCookie === "function") values = headers.getSetCookie();
  else if (typeof headers.getAll === "function") values = headers.getAll("Set-Cookie");
  else {
    const combined = headers.get("Set-Cookie");
    if (combined) values = combined.split(/,(?=\s*[^;,=\s]+=[^;,]+)/g);
  }

  const cookies = values
    .map((value) => value.split(";", 1)[0]?.trim())
    .filter((value): value is string => Boolean(value));
  return cookies.length ? cookies.join("; ") : null;
}

export async function openFreshUpstreamStream(
  env: Env,
  messages: UpstreamMessage[],
  image: string,
  signal?: AbortSignal,
): Promise<Response> {
  const pageUrl = new URL(env.UPSTREAM_CHAT_URL || DEFAULT_CHAT_URL);
  pageUrl.searchParams.set("kac_fresh", crypto.randomUUID());

  // Never forward caller cookies. Each invocation starts from a clean upstream request.
  const pageResponse = await fetch(pageUrl, {
    method: "GET",
    redirect: "follow",
    headers: {
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "no-cache",
    },
    signal,
  });

  if (!pageResponse.ok) {
    throw new ApiError(`Upstream bootstrap failed with HTTP ${pageResponse.status}.`, 502, "upstream_error", "upstream_bootstrap_failed");
  }

  const html = await pageResponse.text();
  const config = parseConfig(html);
  const ajaxUrl = new URL(config.ajaxUrl);
  const cookie = cookieHeaderFrom(pageResponse.headers);

  const headers = new Headers({
    Accept: "text/event-stream, */*",
    "Content-Type": "application/json",
    Origin: ajaxUrl.origin,
    Referer: pageResponse.url || pageUrl.toString(),
  });
  // If the upstream starts issuing cookies later, use them only for this request.
  if (cookie) headers.set("Cookie", cookie);

  const endpoint = new URL(config.ajaxUrl);
  endpoint.searchParams.set("action", "kac_chat_stream");

  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "follow",
    headers,
    body: JSON.stringify({ nonce: config.nonce, messages, image }),
    signal,
  });

  if (!response.ok) {
    throw new ApiError(`Upstream chat failed with HTTP ${response.status}.`, 502, "upstream_error", "upstream_chat_failed");
  }
  if (!response.body) {
    throw new ApiError("Upstream chat returned no response body.", 502, "upstream_error", "upstream_empty_response");
  }
  return response;
}
