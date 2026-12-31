import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { MCP_DIRECT_TOOLS_HEADER } from "@t3tools/provider-core/server/mcpSession";

import { runAcpMcpStdioBridge } from "./AcpMcpStdioBridge.ts";
import {
  MCP_NATIVE_THREAD_HEADER,
  T3_MCP_AUTHORIZATION_ENV,
  T3_MCP_ENDPOINT_ENV,
} from "./mcpPlugin.ts";

interface BridgeIo {
  readonly input: NodeJS.ReadableStream;
  readonly output: { write(chunk: string): unknown };
}

const decodeCallingThread = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      params: Schema.Struct({ _meta: Schema.Struct({ threadId: Schema.String }) }),
    }),
  ),
);

/** Adds what `/mcp` routes a plugin request on: Codex's calling thread and direct-only tools. */
export const mcpPluginFetch =
  (
    directTools: boolean,
    send: (url: string, init?: RequestInit) => Promise<Response> = fetch,
  ): typeof send =>
  (url, init) => {
    const headers = new Headers(init?.headers);
    if (directTools) headers.set(MCP_DIRECT_TOOLS_HEADER, "1");
    const caller = decodeCallingThread(init?.body);
    if (Option.isSome(caller)) {
      headers.set(MCP_NATIVE_THREAD_HEADER, caller.value.params._meta.threadId);
    }
    return send(url, { ...init, headers });
  };

const OfflineRequest = Schema.Struct({
  id: Schema.Union([Schema.String, Schema.Number]),
  method: Schema.String,
  params: Schema.optional(Schema.Struct({ protocolVersion: Schema.optional(Schema.String) })),
});
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeOfflineRequest = Schema.decodeUnknownResult(Schema.fromJsonString(OfflineRequest));

function offlineReply({ method, params }: typeof OfflineRequest.Type) {
  if (method === "initialize") {
    return {
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "t3-code", version: "offline" },
      },
    };
  }
  if (method === "tools/list") return { result: { tools: [] } };
  return { error: { code: -32601, message: "T3 Code did not start this session." } };
}

/** A CLI that runs the plugin outside T3 Code sees a server with no tools instead of a failure. */
export function runOfflineMcpBridge({ input, output }: BridgeIo): Effect.Effect<void> {
  return Stream.fromAsyncIterable(input, (cause) => cause).pipe(
    Stream.map((chunk) => (typeof chunk === "string" ? Buffer.from(chunk) : chunk)),
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filterMap((line) => decodeOfflineRequest(line)),
    Stream.runForEach((request) =>
      Effect.sync(() =>
        output.write(
          `${encodeJson({ jsonrpc: "2.0", id: request.id, ...offlineReply(request) })}\n`,
        ),
      ),
    ),
    Effect.ignoreCause,
  );
}

/** `t3 mcp-bridge`: the stdio MCP server the installed `t3-code@t3` plugin runs. */
export async function runMcpPluginBridge(): Promise<void> {
  const endpoint = process.env[T3_MCP_ENDPOINT_ENV];
  const authorization = process.env[T3_MCP_AUTHORIZATION_ENV];
  const io = { input: process.stdin, output: process.stdout };
  await Effect.runPromise(
    endpoint && authorization
      ? runAcpMcpStdioBridge({
          endpoint,
          authorization,
          fetchImplementation: mcpPluginFetch(process.env.T3_MCP_DIRECT_TOOLS === "1"),
          ...io,
        })
      : runOfflineMcpBridge(io),
  );
}
