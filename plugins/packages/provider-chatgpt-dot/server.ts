import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type BbPluginApi, defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { chatgptDotProviderDeclaration } from "./src/declaration.js";
import {
  DotBridgeServer,
  createMemexToolsAdapter,
} from "./src/mcp-server.js";
import {
  type PluginRpcCaller,
  createSubscriptionExpiryMonitor,
  deliverProactivePush,
} from "./src/notifications.js";
import { DotBridgeStore, OAUTH_SCOPES, iso8601 } from "./src/store.js";

const dotRpcContract = defineRpcContract({
  "dot.status": {
    input: z.object({}).optional(),
    output: z.object({
      listening: z.boolean(),
      localUrl: z.string(),
      publicBaseUrl: z.string(),
      activeSubscriptions: z.number().int().nonnegative(),
      subscriptions: z.array(
        z.object({
          id: z.string(),
          channel: z.string(),
          expiresAt: z.string(),
        }),
      ),
    }),
  },
  "dot.setup": {
    input: z.object({}).optional(),
    output: z.object({
      mcpUrl: z.string(),
      authorizationServerMetadataUrl: z.string(),
      protectedResourceMetadataUrl: z.string(),
      clientId: z.string(),
      tokenEndpointAuthMethod: z.literal("none"),
      pkceMethod: z.literal("S256"),
      scopes: z.array(z.string()),
      configPath: z.string(),
      subscriptionPrompt: z.string(),
    }),
  },
  "dot.feedCallback": {
    input: z.record(z.string(), z.unknown()).optional(),
    output: z.object({ ok: z.literal(true) }),
  },
});

function resolveAcpBridgeArgs(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  // Built plugin bundle: dist/server.js sits next to dist/host.js
  const siblingHostBundle = join(here, "host.js");
  if (existsSync(siblingHostBundle)) {
    return [siblingHostBundle, "--acp-bridge"];
  }
  const distHostBundle = resolve(here, "dist", "host.js");
  if (existsSync(distHostBundle)) {
    return [distHostBundle, "--acp-bridge"];
  }
  // Source fallback
  return [resolve(here, "src", "acp-bridge.ts")];
}

export default async function chatgptDotProviderPlugin(
  bb: BbPluginApi,
): Promise<void> {
  const dataDir =
    process.env.BB_DOT_BRIDGE_DATA_DIR?.trim() ||
    join(bb.server.experimental_dataDir, "chatgpt-dot");

  const studioToolResultSchema = z.object({
    text: z.string(),
    isError: z.boolean().optional(),
  });
  type StudioToolResult = z.infer<typeof studioToolResultSchema>;
  const callStudioToolsRpc = (
    method: "studio_tools.search" | "studio_tools.describe" | "studio_tools.call",
    input: Record<string, unknown>,
  ): Promise<StudioToolResult> =>
    bb.sdk.plugins.callRpc<StudioToolResult>({
      pluginId: "studio",
      method,
      input: input as never,
      outputSchema: studioToolResultSchema as never,
    });

  const callPluginRpc: PluginRpcCaller = ({
    pluginId,
    method,
    input,
    outputSchema,
  }) =>
    bb.sdk.plugins.callRpc({
      pluginId,
      method,
      input: input as never,
      outputSchema: (outputSchema ?? z.unknown()) as never,
    });

  const memexTools = createMemexToolsAdapter(
    ({ pluginId, method, input, outputSchema }) =>
      bb.sdk.plugins.callRpc({
        pluginId,
        method,
        input: input as never,
        outputSchema: outputSchema as never,
      }),
  );

  const store = new DotBridgeStore({ dataDir });
  const bridgeServer = new DotBridgeServer({
    store,
    studioTools: {
      search: (input) => callStudioToolsRpc("studio_tools.search", input),
      describe: (input) => callStudioToolsRpc("studio_tools.describe", input),
      call: (input) => callStudioToolsRpc("studio_tools.call", input),
    },
    memexTools,
    onProactivePush: async (push) => {
      await deliverProactivePush(
        {
          callRpc: callPluginRpc,
          logWarn: (message) => bb.log.warn(message),
        },
        push,
      );
    },
    onError: (error) => {
      bb.log.error(`ChatGPT Dot MCP Events bridge server error: ${error.message}`);
    },
  });
  const config = store.getConfig();
  let localUrl = bridgeServer.localUrl;

  // BB reloads plugins blue-green: the new instance's activate() runs before
  // the previous instance's onDispose(). Close any previous in-process bridge
  // bound to the same host:port before binding so reloads never hit EADDRINUSE.
  const handoffKey = Symbol.for("bb.provider-chatgpt-dot.bridgeHandoff");
  type BridgeHandoff = Map<string, { server: DotBridgeServer; close: () => Promise<void> }>;
  const handoffRoot = globalThis as Record<symbol, BridgeHandoff | undefined>;
  const handoffs: BridgeHandoff = (handoffRoot[handoffKey] ??= new Map());
  const bindKey = bridgeServer.localUrl;
  const previous = handoffs.get(bindKey);
  if (previous) {
    handoffs.delete(bindKey);
    try {
      await previous.close();
    } catch {
      // Best-effort handoff before rebinding.
    }
  }

  const startWithRetry = async () => {
    const delays = [0, 50, 100, 200, 400, 800, 1000, 1500];
    let lastError: unknown;
    for (const delay of delays) {
      if (delay > 0) {
        await new Promise((r) => setTimeout(r, delay));
      }
      try {
        return await bridgeServer.start();
      } catch (error) {
        lastError = error;
        const code =
          error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code)
            : undefined;
        if (code !== "EADDRINUSE") throw error;
      }
    }
    throw lastError;
  };

  try {
    const started = await startWithRetry();
    localUrl = started.url;
    handoffs.set(bindKey, { server: bridgeServer, close: () => bridgeServer.close() });
    bb.log.info(
      `ChatGPT Dot MCP Events bridge listening on ${localUrl} (public: ${config.publicBaseUrl})`,
    );
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : undefined;
    const message = error instanceof Error ? error.message : String(error);
    if (code === "EADDRINUSE") {
      bb.log.error(
        `ChatGPT Dot MCP Events bridge could not bind to 127.0.0.1:${config.port} (port already in use). Set BB_DOT_BRIDGE_PORT or update "port" in ${store.configPath}, then reload the plugin.`,
      );
    } else {
      bb.log.error(
        `ChatGPT Dot MCP Events bridge failed to start on 127.0.0.1:${config.port}: ${message}`,
      );
    }
  }

  const { dispose: disposeProvider } = bb.providers.register(
    chatgptDotProviderDeclaration({
      bridgeArgs: resolveAcpBridgeArgs(),
      bridgeUrl: localUrl,
      bridgeApiKey: config.apiKey,
    }),
  );

  bb.rpc.register(dotRpcContract, {
    "dot.status": async () => {
      const currentConfig = store.getConfig();
      const subs = store.listActiveSubscriptions();
      return {
        listening: bridgeServer.isListening,
        localUrl: bridgeServer.localUrl,
        publicBaseUrl: currentConfig.publicBaseUrl,
        activeSubscriptions: subs.length,
        subscriptions: subs.map((s) => ({
          id: s.id,
          channel: s.channel,
          expiresAt: iso8601(s.expiresAt),
        })),
      };
    },
    "dot.setup": async () => {
      const currentConfig = store.getConfig();
      const base = currentConfig.publicBaseUrl;
      return {
        mcpUrl: `${base}/mcp`,
        authorizationServerMetadataUrl: `${base}/.well-known/oauth-authorization-server`,
        protectedResourceMetadataUrl: `${base}/.well-known/oauth-protected-resource`,
        clientId: currentConfig.clientId,
        tokenEndpointAuthMethod: "none" as const,
        pkceMethod: "S256" as const,
        scopes: [...OAUTH_SCOPES],
        configPath: store.configPath,
        subscriptionPrompt:
          'Subscribe to app.message.created on the BB ChatGPT Dot MCP server (channel: "default"). Whenever an app.message.created event arrives, handle the request, optionally call report_progress for intermediate updates, and always call reply_to_app with the same request_id for your final reply.',
      };
    },
    "dot.feedCallback": async () => ({ ok: true as const }),
  });

  const expiryMonitor = createSubscriptionExpiryMonitor({
    store,
    callRpc: callPluginRpc,
    logWarn: (message) => bb.log.warn(message),
  });

  bb.onDispose(async () => {
    expiryMonitor.stop();
    disposeProvider();
    if (handoffs.get(bindKey)?.server === bridgeServer) {
      handoffs.delete(bindKey);
    }
    await bridgeServer.close();
  });
}
