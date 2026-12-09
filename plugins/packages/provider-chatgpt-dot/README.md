# ChatGPT Dot Provider (`provider-chatgpt-dot`)

Connects a personal OpenAI ChatGPT Dot to BB Studio as a first-class ACP provider using OpenAI's **MCP Events** protocol.

## How it works

1. The plugin runs a local MCP Events + OAuth 2.0 PKCE server on `127.0.0.1:8765` (configurable via `BB_DOT_BRIDGE_PORT` or `<dataDir>/chatgpt-dot/config.json`).
2. You expose that local port over HTTPS using either **OpenAI Secure MCP Tunnel** (`openai/tunnel-client`) or **Tailscale Funnel**.
3. You connect your ChatGPT Dot to the public HTTPS `/mcp` endpoint via OAuth 2.0 PKCE and ask the Dot to subscribe to `app.message.created`.
4. Every message you send to the `ChatGPT Dot` Bot in BB Studio is dispatched as a Standard Webhooks HMAC-SHA256 signed `app.message.created` event. Intermediate `report_progress` updates stream as thought chunks, and `reply_to_app` delivers the final answer.

## Setup

### 1. Expose the local bridge over HTTPS

The bridge listens on `127.0.0.1:8765` by default.

**Option A — OpenAI Secure MCP Tunnel (`openai/tunnel-client`):**

```sh
tunnel-client --target http://127.0.0.1:8765
```

**Option B — Tailscale Funnel:**

```sh
tailscale funnel --bg 8765
```

Set your public HTTPS origin (without a trailing slash or path) in `<dataDir>/chatgpt-dot/config.json` as `"publicBaseUrl"` or via `BB_DOT_BRIDGE_PUBLIC_URL`, e.g.:

```json
{
  "publicBaseUrl": "https://your-public-host.example.com"
}
```

### 2. Inspect your generated Owner Key

On first start, the plugin creates `<dataDir>/chatgpt-dot/config.json` (mode `0600`) with a generated `ownerKey` and local `apiKey`. You can also call the plugin's `dot.setup` RPC method to inspect the public URL, OAuth fields, and setup instructions (without exposing secrets over unauthenticated routes).

### 3. Register the MCP app in `chatgpt.com/plugins`

Create a custom MCP connector pointing at your public HTTPS URL with these OAuth settings:

| Field | Value |
| --- | --- |
| **MCP Server URL** | `https://<your-public-host>/mcp` |
| **Authentication** | OAuth 2.0 (PKCE `S256`) |
| **Client ID** | `bb-chatgpt-dot` |
| **Token Endpoint Auth Method** | `none` (public client, no client secret) |
| **Scopes** | `events:read messages:reply` |
| **Authorization URL** | `https://<your-public-host>/authorize` (auto-discovered via `/.well-known/oauth-authorization-server`) |
| **Token URL** | `https://<your-public-host>/token` |

If you want to pin the exact OAuth callback URL shown by ChatGPT, set `"redirectUri"` in `<dataDir>/chatgpt-dot/config.json`.

When ChatGPT opens `/authorize`, paste your `ownerKey` from `config.json` to approve the connection.

### 4. Subscribe your ChatGPT Dot (one-time prompt)

In your ChatGPT Dot conversation, send a one-time prompt such as:

> Subscribe to `app.message.created` on the BB ChatGPT Dot MCP server (`channel: "default"`). Whenever an `app.message.created` event arrives, handle the request, optionally call `report_progress` for intermediate updates, and always call `reply_to_app` with the same `request_id` for your final reply.

Once subscribed, your ChatGPT Dot is ready in BB Studio under the **ChatGPT Dot** provider (`chatgpt-dot`).

## Configuration

| Environment Variable | Config File Key | Default | Description |
| --- | --- | --- | --- |
| `BB_DOT_BRIDGE_PORT` | `port` | `8765` | Loopback port on `127.0.0.1` |
| `BB_DOT_BRIDGE_PUBLIC_URL` | `publicBaseUrl` | `http://127.0.0.1:<port>` | Public HTTPS origin used in OAuth discovery metadata |
| `BB_DOT_BRIDGE_REDIRECT_URI` | `redirectUri` | *(unset)* | Optional exact OAuth redirect URI allowlist |
| `BB_DOT_BRIDGE_OWNER_KEY` | `ownerKey` | *(auto-generated)* | Local owner consent secret (min 32 chars) |
| `BB_DOT_BRIDGE_API_KEY` | `apiKey` | *(auto-generated)* | Loopback Bearer/header key for `/local/*` routes |
| `BB_DOT_BRIDGE_DATA_DIR` | *(derived from BB dataDir)* | `<dataDir>/chatgpt-dot` | Directory storing `config.json` and `state.json` (`0600`) |

## Development

```sh
cd plugins/packages/provider-chatgpt-dot
pnpm typecheck
pnpm test
bb plugin build .
```
