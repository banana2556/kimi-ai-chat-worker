# Kimi AI Chat 2API Worker

[![CI](https://github.com/banana2556/kimi-ai-chat-worker/actions/workflows/ci.yml/badge.svg)](https://github.com/banana2556/kimi-ai-chat-worker/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)

將 `kimi-ai.chat` 網頁聊天事件串流轉換成 OpenAI 相容 API 的 Cloudflare Worker。

An unofficial Cloudflare Worker that exposes the `kimi-ai.chat` web chat stream through an OpenAI-compatible API.

> [!WARNING]
> 這不是 Moonshot AI 或 Kimi 官方專案，也不是官方 API。上游網站自稱為獨立 Demo，介面、nonce 機制或服務可用性都可能隨時改變。請在使用及公開部署前自行確認上游服務條款、授權與當地法規。

## 功能

- OpenAI 相容的 `POST /v1/chat/completions`
- 支援 `stream: true` SSE 串流與 `stream: false` JSON 回應
- 提供 `GET /v1/models` 與 `GET /health`
- 每次 completion 都重新取得上游 nonce
- 不保存聊天內容、Cookie 或跨請求 session
- 支援 Bearer Token 與 `X-API-Key` 驗證
- 支援 CORS、文字訊息及單張 Data URL 圖片
- 可選擇完整上下文或只傳送最後一個使用者問題

## 運作方式

原網站的前端腳本把歷史保存在瀏覽器 `localStorage`，並在每次呼叫時將完整 `messages` 陣列傳給上游。上游目前沒有提供需要維護的聊天 ID。

這個 Worker 的每次請求流程如下：

```mermaid
sequenceDiagram
    participant Client as OpenAI Client
    participant Worker as Cloudflare Worker
    participant Page as kimi-ai.chat/chat
    participant AJAX as admin-ajax.php

    Client->>Worker: POST /v1/chat/completions
    Worker->>Page: GET fresh page without caller cookies
    Page-->>Worker: KAC_CONFIG nonce
    Worker->>AJAX: messages + nonce
    AJAX-->>Worker: upstream SSE deltas
    Worker-->>Client: OpenAI-compatible SSE or JSON
```

Worker 不使用 KV 或 Durable Objects，也不會把呼叫者 Cookie 傳給上游。如果上游日後開始回傳 Cookie，它只會在同一次 completion 中使用，完成後立即丟棄。

> [!NOTE]
> 無狀態隔離可以避免不同 API 請求之間混入歷史，但不能繞過上游基於來源 IP、ASN 或其他訊號的限制。Cloudflare 出口請求仍可能被共同限流或封鎖。

## API 端點

| Method | Path | 說明 |
|---|---|---|
| `GET` | `/health` | 健康檢查，不需要 API Key |
| `GET` | `/v1/models` | OpenAI 格式模型列表 |
| `GET` | `/v1/models/:id` | 單一模型資訊 |
| `POST` | `/v1/chat/completions` | 聊天完成 API |

## 快速開始

需要 Node.js 22 以上版本。

```bash
git clone https://github.com/banana2556/kimi-ai-chat-worker.git
cd kimi-ai-chat-worker
npm install
npm run dev
```

本機開發時，複製 `.dev.vars.example` 為 `.dev.vars` 並設定測試 API Key：

```dotenv
API_KEY=replace-with-a-long-random-key
```

## 部署到 Cloudflare Workers

```bash
npx wrangler login
npx wrangler secret put API_KEY
npm run deploy
```

請使用足夠長度的隨機 API Key，且不要把真正的 Key 寫進 `wrangler.toml` 或提交到 Git。

## 使用範例

### 模型列表

```bash
curl https://YOUR-WORKER.workers.dev/v1/models \
  -H "Authorization: Bearer YOUR_API_KEY"
```

### SSE 串流

```bash
curl -N https://YOUR-WORKER.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "kimi-ai-chat",
    "messages": [
      {"role": "user", "content": "請簡短介紹台灣"}
    ],
    "stream": true,
    "stream_options": {"include_usage": true}
  }'
```

### 非串流

```bash
curl https://YOUR-WORKER.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "kimi-ai-chat",
    "messages": [
      {"role": "user", "content": "Reply with exactly: pong"}
    ],
    "stream": false
  }'
```

## 設定

公開設定位於 `wrangler.toml`：

| 變數 | 預設值 | 說明 |
|---|---|---|
| `UPSTREAM_CHAT_URL` | `https://kimi-ai.chat/chat/` | 用來取得最新 nonce 的上游頁面 |
| `MODEL_NAME` | `kimi-ai-chat` | 對外顯示的模型名稱 |
| `CONTEXT_MODE` | `full` | `full` 傳送完整 messages；`last` 只保留 system 與最後一則 user |

OpenAI Chat Completions 本身是無狀態協定，正常情況建議使用：

```toml
CONTEXT_MODE = "full"
```

客戶端會在每次請求內送出需要的歷史。如果希望所有呼叫都是單輪對話，可改成：

```toml
CONTEXT_MODE = "last"
```

## 相容性與限制

- 支援 `system`、`user`、`assistant`；`developer` 會映射為 `system`。
- 圖片僅支援一張 `data:image/...` URL，不會代抓任意遠端圖片。
- `usage` 是以字元規則推估，並非上游 tokenizer 的精確數值。
- 每次 completion 多一次頁面請求以取得 nonce，因此延遲會高於直接 API。
- Worker 沒有偽造官方模型名稱，也不保證與官方 Kimi 模型行為一致。
- 上游 HTML、SSE 格式或安全機制變更時，本專案可能停止運作。

## 開發與檢查

```bash
npm run typecheck
npm run check
```

`npm run check` 會執行 TypeScript 型別檢查及 Wrangler dry-run 打包。

## 貢獻

歡迎提交 Issue 或 Pull Request。回報問題時請提供可重現步驟與已去除敏感資料的錯誤輸出，請勿貼上 API Key、Cookie 或其他憑證。

## License

[MIT](LICENSE)
