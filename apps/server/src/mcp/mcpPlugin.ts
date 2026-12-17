import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import { mergePathValues } from "@t3tools/shared/shell";

export const T3_MCP_PLUGIN_ID = "t3-code@t3";
export const T3_MCP_ENDPOINT_ENV = "T3_MCP_ENDPOINT";
export const T3_MCP_AUTHORIZATION_ENV = "T3_MCP_AUTHORIZATION";
export const T3_MCP_PLUGIN_MODE_ENV = "T3CODE_MCP_PLUGIN";
/** Set by `t3 mcp-bridge` from a request's `_meta.threadId`: the Codex thread calling. */
export const MCP_NATIVE_THREAD_HEADER = "t3-native-thread-id";

/** `T3CODE_MCP_PLUGIN=1` or `0` forces plugin mode on or off; unset leaves it to detection. */
export function mcpPluginModeOverride(environment: NodeJS.ProcessEnv): boolean | undefined {
  const value = environment[T3_MCP_PLUGIN_MODE_ENV]?.trim().toLowerCase();
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  return undefined;
}

/**
 * The plugin's `t3 mcp-bridge` reads its credential from the provider's environment, so one
 * inherited from an outer T3 session never passes through. This install's `t3` goes first on
 * `PATH`, so the plugin's bare `t3` runs it.
 */
export function withMcpPluginEnvironment(
  environment: NodeJS.ProcessEnv,
  credential: { readonly endpoint: string; readonly authorizationHeader: string } | undefined,
  path: Path.Path,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const {
    [T3_MCP_ENDPOINT_ENV]: _endpoint,
    [T3_MCP_AUTHORIZATION_ENV]: _authorization,
    ...rest
  } = environment;
  if (credential === undefined) return rest;
  const cliPath = rest.T3CODE_CLI_PATH?.trim();
  const pathKey = Object.keys(rest).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  return {
    ...rest,
    ...(cliPath
      ? { [pathKey]: mergePathValues(path.dirname(cliPath), rest[pathKey], platform) }
      : {}),
    [T3_MCP_ENDPOINT_ENV]: credential.endpoint,
    [T3_MCP_AUTHORIZATION_ENV]: credential.authorizationHeader,
  };
}

export const bearerToken = (authorization: string) => authorization.replace(/^Bearer\s+/i, "");

/** A Codex app-server's bridge token, to the lookup from its thread ids to their own tokens. */
export const McpPluginBridges = Context.Reference<
  Map<string, (nativeThreadId: string) => Effect.Effect<string | undefined>>
>("t3/mcp/mcpPlugin/McpPluginBridges", { defaultValue: () => new Map() });

/**
 * Every thread of a Codex app-server shares one bridge token, so a tool call uses the token of the
 * thread it names. Codex lists tools without naming one; that alone runs on the bridge token.
 */
export const resolveMcpPluginToken = Effect.fnUntraced(function* (
  token: string,
  headers: Readonly<Record<string, string | undefined>>,
) {
  const threadToken = (yield* McpPluginBridges).get(token);
  if (threadToken === undefined) return token;
  const nativeThreadId = headers[MCP_NATIVE_THREAD_HEADER];
  if (nativeThreadId === undefined) return headers["mcp-method"] === "tools/call" ? "" : token;
  return (yield* threadToken(nativeThreadId)) ?? "";
});
