import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ClaudeAdapterSupport from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as CodexAdapterSupport from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { readSkillSettings } from "../provider/Drivers/ClaudeSkills.ts";
import { resolveCodexLaunchArgs } from "../provider/codexLaunchArgs.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import {
  McpPluginBridges,
  T3_MCP_PLUGIN_ID,
  bearerToken,
  mcpPluginModeOverride,
  withMcpPluginEnvironment,
} from "./mcpPlugin.ts";

/*
 * Plugin mode sits between the adapters and the CLIs they start. The adapters add T3's MCP server
 * to a session as they always do; when the installed plugin serves T3's tools, these layers take
 * that server out again and hand its credential to the plugin.
 */

const T3_SERVER = "t3-code";
const CODEX_T3_SERVER = `mcp_servers.${T3_SERVER}`;
const CODEX_T3_DIRECT_SERVER = `mcp_servers.${T3_SERVER}-direct`;
const CODEX_THREAD_LOADS = new Set(["thread/start", "thread/resume", "thread/fork"]);

const decodeCodexLoad = Schema.decodeUnknownOption(
  Schema.Struct({
    cwd: Schema.optional(Schema.NullOr(Schema.String)),
    threadId: Schema.optional(Schema.String),
    config: Schema.StructWithRest(
      Schema.Struct({
        [CODEX_T3_SERVER]: Schema.Struct({
          http_headers: Schema.Struct({ Authorization: Schema.String }),
        }),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  }),
);
const decodeCodexThread = Schema.decodeUnknownOption(
  Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) }),
);
const decodeEnabledCodexPlugin = Schema.decodeUnknownOption(
  Schema.Struct({
    [T3_MCP_PLUGIN_ID]: Schema.Struct({ enabled: Schema.optional(Schema.Boolean) }),
  }),
);

type CodexFactory = CodexAdapterSupport.CodexAppServerClientFactoryShape;

export const withCodexMcpPlugin = Effect.fn("mcpPlugin.withCodexMcpPlugin")(function* (
  factory: CodexFactory,
): Effect.fn.Return<CodexFactory, never, Path.Path> {
  const registry = yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry);
  const bridges = yield* McpPluginBridges;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (Option.isNone(registry)) return factory;
  const { issue, revokeProviderSession, touch } = registry.value;

  const open: CodexFactory["open"] = Effect.fnUntraced(function* (input) {
    const override = mcpPluginModeOverride(input.environment);
    if (override === false) {
      return yield* factory.open({
        ...input,
        environment: withMcpPluginEnvironment(input.environment, undefined, path, platform),
      });
    }
    // Codex reports its plugins only once it runs, so every app-server gets a bridge credential.
    // It belongs to no real thread: it lists T3's tools, and each call uses its own thread's.
    const bridgeThreadId = ThreadId.make(input.providerSessionId);
    const { config: bridge } = yield* Effect.acquireRelease(
      issue({
        threadId: bridgeThreadId,
        providerInstanceId: input.instanceId,
        capabilities: new Set(["preview", "device"]),
      }),
      ({ config }) => revokeProviderSession(config.providerSessionId),
    );
    const environment = withMcpPluginEnvironment(input.environment, bridge, path, platform);
    // The credential reaches every thread, so agent shells must not see it.
    const shellFilter = `-c 'shell_environment_policy.filters.T3_MCP_*="exclude"'`;
    const launchArgs = `${resolveCodexLaunchArgs(input.settings.launchArgs, environment)} ${shellFilter}`;
    const client = yield* factory.open({
      ...input,
      settings: { ...input.settings, launchArgs },
      environment: { ...environment, T3CODE_CODEX_LAUNCH_ARGS: undefined },
    });

    const tokens = new Map<string, string>();
    const parents = new Map<string, string>();
    // A native subagent's calls act as the thread that started it.
    const threadToken = Effect.fnUntraced(function* (nativeThreadId: string) {
      yield* touch(bridgeThreadId);
      let id: string | undefined = nativeThreadId;
      while (id !== undefined && !tokens.has(id)) {
        if (!parents.has(id)) {
          const { thread } = yield* client.request("thread/read", { threadId: id });
          if (thread.parentThreadId == null) return undefined;
          parents.set(id, thread.parentThreadId);
        }
        id = parents.get(id);
      }
      return id === undefined ? undefined : tokens.get(id);
    });
    const bridgeToken = bearerToken(bridge.authorizationHeader);
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        bridges.set(bridgeToken, (nativeThreadId) =>
          threadToken(nativeThreadId).pipe(
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => undefined),
          ),
        ),
      ),
      () => Effect.sync(() => bridges.delete(bridgeToken)),
    );

    const pluginEnabled = Effect.fnUntraced(
      function* (load: {
        readonly cwd?: string | null | undefined;
        readonly threadId?: string | undefined;
      }) {
        if (override === true) return true;
        const cwd =
          load.cwd ??
          (load.threadId === undefined
            ? undefined
            : (yield* client.request("thread/read", { threadId: load.threadId })).thread.cwd);
        const { config } = yield* client.request("config/read", {
          ...(cwd === undefined ? {} : { cwd }),
          includeLayers: false,
        });
        const plugin = decodeEnabledCodexPlugin(config.plugins);
        return Option.isSome(plugin) && plugin.value[T3_MCP_PLUGIN_ID].enabled !== false;
      },
      Effect.catch((cause) =>
        Effect.logDebug("Could not read Codex's plugins.", { cause }).pipe(Effect.as(false)),
      ),
    );

    const withThreadLoads = <E, R>(
      send: (method: string, params: unknown) => Effect.Effect<unknown, E, R>,
    ) =>
      Effect.fnUntraced(function* (method: string, params: unknown) {
        const load = CODEX_THREAD_LOADS.has(method) ? decodeCodexLoad(params) : Option.none();
        if (Option.isNone(load) || !(yield* pluginEnabled(load.value))) {
          return yield* send(method, params);
        }
        const {
          [CODEX_T3_SERVER]: t3Server,
          [CODEX_T3_DIRECT_SERVER]: _direct,
          ...config
        } = load.value.config;
        const token = bearerToken(t3Server.http_headers.Authorization);
        yield* touch(bridgeThreadId);
        // A resumed thread can call a tool before its response arrives.
        if (method === "thread/resume" && load.value.threadId !== undefined) {
          tokens.set(load.value.threadId, token);
        }
        const response = yield* send(method, { ...(params as object), config });
        const loaded = decodeCodexThread(response);
        if (Option.isSome(loaded)) tokens.set(loaded.value.thread.id, token);
        return response;
      });
    return {
      ...client,
      request: withThreadLoads(client.request as never) as typeof client.request,
      raw: { ...client.raw, request: withThreadLoads(client.raw.request) },
    };
  });
  return { open };
});

const CLAUDE_PLUGIN_SERVER = "plugin:t3-code:t3-code";
const CLAUDE_T3_TOOL_PREFIX = "mcp__t3-code__";
const CLAUDE_PLUGIN_TOOL_PREFIX = "mcp__plugin_t3-code_t3-code__";
const adapterServerName = (name: string) => (name === CLAUDE_PLUGIN_SERVER ? T3_SERVER : name);

type ClaudeRunner = ClaudeAdapterSupport.ClaudeAgentSdkQueryRunnerShape;

export const withClaudeMcpPlugin = Effect.fn("mcpPlugin.withClaudeMcpPlugin")(function* (
  runner: ClaudeRunner,
): Effect.fn.Return<ClaudeRunner, never, FileSystem.FileSystem | Path.Path> {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;

  const pluginEnabled = Effect.fnUntraced(function* (
    cwd: string | undefined,
    environment: NodeJS.ProcessEnv,
  ) {
    const override = mcpPluginModeOverride(environment);
    if (override !== undefined) return override;
    const home = yield* resolveClaudeHomePath({ homePath: "" }, environment);
    const { enabledPlugins } = yield* readSkillSettings(home, cwd, environment, "");
    return enabledPlugins.get(T3_MCP_PLUGIN_ID) === true;
  }, Effect.provideContext(services));

  const open: ClaudeRunner["open"] = Effect.fnUntraced(function* (input) {
    const { options } = input;
    const environment = options.env ?? hostEnvironment;
    const { [T3_SERVER]: t3Server, ...mcpServers } = options.mcpServers ?? {};
    const authorizationHeader =
      t3Server?.type === "http" ? t3Server.headers?.Authorization : undefined;
    if (
      t3Server?.type !== "http" ||
      authorizationHeader === undefined ||
      !(yield* pluginEnabled(options.cwd, environment))
    ) {
      const env = withMcpPluginEnvironment(environment, undefined, path, platform);
      return yield* runner.open({ ...input, options: { ...options, env } });
    }
    const { allowedTools, onElicitation } = options;
    const session = yield* runner.open({
      ...input,
      options: {
        ...options,
        mcpServers,
        env: withMcpPluginEnvironment(
          environment,
          { endpoint: t3Server.url, authorizationHeader },
          path,
          platform,
        ),
        ...(allowedTools === undefined
          ? {}
          : {
              allowedTools: allowedTools.map((tool) =>
                tool.replace(CLAUDE_T3_TOOL_PREFIX, CLAUDE_PLUGIN_TOOL_PREFIX),
              ),
            }),
        // T3's own approval requests are recognized by the server that asks.
        ...(onElicitation === undefined
          ? {}
          : {
              onElicitation: (request, callback) =>
                onElicitation(
                  { ...request, serverName: adapterServerName(request.serverName) },
                  callback,
                ),
            }),
      },
    });
    return {
      ...session,
      mcpServerStatus: session.mcpServerStatus.pipe(
        Effect.map((statuses) =>
          statuses.map((status) => ({ ...status, name: adapterServerName(status.name) })),
        ),
      ),
    };
  });
  return { ...runner, open };
});

export const layerCodexClientFactory = Layer.effect(
  CodexAdapterSupport.CodexAppServerClientFactory,
  Effect.flatMap(CodexAdapterSupport.CodexAppServerClientFactory, withCodexMcpPlugin),
).pipe(Layer.provide(CodexAdapterSupport.layerAppServerClientFactory));

export const layerClaudeQueryRunner = Layer.effect(
  ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner,
  Effect.flatMap(ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner, withClaudeMcpPlugin),
).pipe(Layer.provide(ClaudeAdapterSupport.layerQueryRunner));
