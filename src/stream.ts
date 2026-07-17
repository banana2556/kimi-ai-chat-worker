import { estimateTokens } from "./openai";
import { ApiError } from "./types";

interface StreamMeta {
  id: string;
  created: number;
  model: string;
  promptTokens: number;
  includeUsage?: boolean;
}

type ParsedEvent =
  | { type: "content"; content: string }
  | { type: "done" }
  | { type: "error"; message: string }
  | { type: "ignore" };

function findEventBoundary(buffer: string): { index: number; length: number } | null {
  const match = /\r?\n\r?\n/.exec(buffer);
  return match && typeof match.index === "number" ? { index: match.index, length: match[0].length } : null;
}

function dataFromBlock(block: string): string | null {
  const lines = block.split(/\r?\n/);
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""));
  return data.length ? data.join("\n") : null;
}

async function* readSseData(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });

    let boundary = findEventBoundary(buffer);
    while (boundary) {
      const block = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary.length);
      const data = dataFromBlock(block);
      if (data !== null) yield data;
      boundary = findEventBoundary(buffer);
    }

    if (done) break;
  }

  if (buffer.trim()) {
    const data = dataFromBlock(buffer);
    if (data !== null) yield data;
  }
}

function parseEvent(data: string): ParsedEvent {
  if (data.trim() === "[DONE]") return { type: "done" };

  try {
    const value = JSON.parse(data) as Record<string, unknown>;
    if (typeof value.content === "string") return { type: "content", content: value.content };
    if (typeof value.error === "string") return { type: "error", message: value.error };
    if (typeof value.message === "string" && value.type === "error") return { type: "error", message: value.message };
  } catch {
    return { type: "ignore" };
  }
  return { type: "ignore" };
}

function chunk(meta: StreamMeta, delta: Record<string, unknown>, finishReason: string | null): string {
  return JSON.stringify({
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
  });
}

function encodeEvent(encoder: TextEncoder, value: unknown): Uint8Array {
  const payload = typeof value === "string" ? value : JSON.stringify(value);
  return encoder.encode(`data: ${payload}\n\n`);
}

function errorPayload(message: string): Record<string, unknown> {
  return {
    error: {
      message,
      type: "upstream_error",
      param: null,
      code: "upstream_stream_error",
    },
  };
}

export function createOpenAIStream(source: ReadableStream<Uint8Array>, meta: StreamMeta): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const encoder = new TextEncoder();
  let cancelled = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        let sentRole = false;
        let completion = "";

        try {
          for await (const rawEvent of readSseData(reader)) {
            const event = parseEvent(rawEvent);
            if (event.type === "ignore") continue;
            if (event.type === "error") throw new ApiError(event.message, 502, "upstream_error", "upstream_stream_error");
            if (event.type === "done") break;

            if (!sentRole) {
              controller.enqueue(encodeEvent(encoder, chunk(meta, { role: "assistant" }, null)));
              sentRole = true;
            }
            completion += event.content;
            controller.enqueue(encodeEvent(encoder, chunk(meta, { content: event.content }, null)));
          }

          if (!sentRole) controller.enqueue(encodeEvent(encoder, chunk(meta, { role: "assistant" }, null)));
          controller.enqueue(encodeEvent(encoder, chunk(meta, {}, "stop")));

          if (meta.includeUsage) {
            const completionTokens = estimateTokens(completion);
            controller.enqueue(encodeEvent(encoder, {
              id: meta.id,
              object: "chat.completion.chunk",
              created: meta.created,
              model: meta.model,
              choices: [],
              usage: {
                prompt_tokens: meta.promptTokens,
                completion_tokens: completionTokens,
                total_tokens: meta.promptTokens + completionTokens,
              },
            }));
          }

          controller.enqueue(encodeEvent(encoder, "[DONE]"));
          controller.close();
        } catch (error) {
          if (cancelled) return;
          const message = error instanceof Error ? error.message : "Unknown upstream streaming error.";
          controller.enqueue(encodeEvent(encoder, errorPayload(message)));
          controller.enqueue(encodeEvent(encoder, "[DONE]"));
          controller.close();
        } finally {
          try {
            await reader.cancel();
          } catch {
            // The upstream may already be closed.
          }
        }
      })();
    },
    async cancel(reason) {
      cancelled = true;
      await reader.cancel(reason);
    },
  });
}

export async function collectUpstreamStream(source: ReadableStream<Uint8Array>): Promise<string> {
  const reader = source.getReader();
  let content = "";
  try {
    for await (const rawEvent of readSseData(reader)) {
      const event = parseEvent(rawEvent);
      if (event.type === "done") break;
      if (event.type === "error") throw new ApiError(event.message, 502, "upstream_error", "upstream_stream_error");
      if (event.type === "content") content += event.content;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The upstream may already be closed.
    }
  }
  return content;
}
