// oxlint-disable effecttsgo/node-builtin-import -- reads the checked-in plugin manifests and fakes stdio
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  claudeMcpQueryOverrides,
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryRunnerShape,
} from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CodexAdapter from "../orchestration-v2/Adapters/CodexAdapter.ts";
import {
  CODEX_DEFAULT_INSTANCE_ID,
  type CodexAppServerClientOpenInput,
} from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { makeFakeCodexClient } from "../orchestration-v2/Adapters/CodexFakeClient.ts";
import { codexAppServerArgs } from "../provider/codexLaunchArgs.ts";
import { ServerConfig } from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexSampleUsage from "../usage/CodexSampleUsage.ts";
import * as McpSessionRegistryTestkit from "./McpSessionRegistry.testkit.ts";
import {
  MCP_NATIVE_THREAD_HEADER,
  T3_MCP_PLUGIN_MODE_ENV,
  resolveMcpPluginToken,
  withMcpPluginEnvironment,
} from "./mcpPlugin.ts";
import { mcpPluginFetch, runOfflineMcpBridge } from "./mcpPluginBridge.ts";
import { withClaudeMcpPlugin, withCodexMcpPlugin } from "./mcpPluginProviders.ts";

const pluginRoot = new URL("../../../../packaging/mcp-plugin/plugin/", import.meta.url);
const readJson = (relativePath: string) =>
  JSON.parse(NodeFS.readFileSync(new URL(relativePath, pluginRoot), "utf8"));
const without = (value: object, ...keys: ReadonlyArray<string>) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

const threadId = ThreadId.make("thread-plugin");
const mcpSession = {
  environmentId: EnvironmentId.make("environment"),
  threadId,
  providerSessionId: "session",
  providerInstanceId: ProviderInstanceId.make("codex"),
  endpoint: "http://127.0.0.1:3773/mcp",
  authorizationHeader: "Bearer thread-token",
  browserToolsAvailable: true,
  tools: {
    servers: [
      {
        name: "docs",
        transport: { type: "http" as const, url: "https://docs.example/mcp", headers: [] },
      },
    ],
    disabledSkills: [],
    fingerprint: "docs",
  },
};
const codexSettings = Schema.decodeSync(CodexSettings)({ launchArgs: "--enable goals" });
const selection = { instanceId: CODEX_DEFAULT_INSTANCE_ID, model: "gpt-5.4" };
const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});

/** Starts one thread through the real Codex adapter and returns what Codex was sent. */
const startCodexThread = Effect.fnUntraced(function* (plugins: unknown) {
  yield* (yield* McpProviderSessions.McpProviderSessions).set(mcpSession);
  const { client, controller } = yield* makeFakeCodexClient({
    onRequest: (method, params, _controller, fallback) => {
      if (method === "config/read") return Effect.succeed({ config: { plugins }, origins: {} });
      const { threadId } = params as { readonly threadId?: string };
      if (method !== "thread/read" || threadId === "fake-codex-thread-1") return fallback();
      return Effect.succeed({
        thread: {
          id: threadId,
          parentThreadId: threadId === "child" ? "fake-codex-thread-1" : null,
        },
      });
    },
  });
  let opened: CodexAppServerClientOpenInput | undefined;
  const clientFactory = yield* withCodexMcpPlugin({
    open: (input) =>
      Effect.sync(() => {
        opened = input;
        return client;
      }),
  });
  const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig("mcp-plugin").pipe(
    Effect.orDie,
  );
  const adapter = yield* CodexAdapter.makeCodexAdapter({
    instanceId: CODEX_DEFAULT_INSTANCE_ID,
    settings: codexSettings,
    environment: { PATH: "/usr/bin" },
    clientFactory,
    digest: yield* Digest.Digest,
    fileSystem: yield* FileSystem.FileSystem,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    serverConfig,
    sampleUsage: yield* CodexSampleUsage.CodexSampleUsage.pipe(
      Effect.provide(CodexSampleUsage.layer),
      Effect.provideService(ServerConfig, serverConfig),
    ),
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("codex-session"),
    modelSelection: selection,
    runtimePolicy,
  });
  yield* harness.ensureThread({ threadId, modelSelection: selection, runtimePolicy });
  const start = controller.requests().find(({ method }) => method === "thread/start")!;
  const { config } = start.params as { readonly config: Record<string, object> };
  const servers = Object.fromEntries(
    Object.entries(config).flatMap(([key, value]) =>
      key.startsWith("mcp_servers.") ? [[key.slice("mcp_servers.".length), value]] : [],
    ),
  );
  return { opened: opened!, servers };
});

const layerCodexTest = Layer.mergeAll(
  AdapterHarness.testLayer(),
  ServerSettings.layerTest(),
  McpSessionRegistryTestkit.layer,
);

describe("T3 Code MCP plugin on Codex", () => {
  it.effect("moves T3's servers from the thread to the plugin and keeps the user's", () =>
    Effect.gen(function* () {
      const stock = yield* startCodexThread({});
      const plugin = yield* startCodexThread({ "t3-code@t3": { enabled: true } });
      const { docs, ...t3Servers } = stock.servers;
      expect(plugin.servers).toEqual({ docs });

      const manifest = readJson("plugins/t3-code/codex.mcp.json").mcpServers;
      expect(Object.keys(manifest)).toEqual(Object.keys(t3Servers));
      for (const [name, server] of Object.entries(t3Servers)) {
        const direct = Object.hasOwn(
          (server as { http_headers: object }).http_headers,
          "t3-direct-tools",
        );
        expect(manifest[name]).toEqual({
          command: "t3",
          args: ["mcp-bridge"],
          env_vars: ["T3_MCP_ENDPOINT", "T3_MCP_AUTHORIZATION"],
          ...(direct ? { env: { T3_MCP_DIRECT_TOOLS: "1" } } : {}),
          ...without(server, "url", "http_headers"),
        });
      }
    }).pipe(Effect.scoped, Effect.provide(layerCodexTest)),
  );

  it.effect("runs each call as the thread it names, and a subagent's as its parent", () =>
    Effect.gen(function* () {
      const bridgeToken = yield* Effect.scoped(
        Effect.gen(function* () {
          const { opened } = yield* startCodexThread({ "t3-code@t3": {} });
          expect(codexAppServerArgs(opened.settings.launchArgs).slice(-4)).toEqual([
            "--enable",
            "goals",
            "-c",
            'shell_environment_policy.filters.T3_MCP_*="exclude"',
          ]);
          const token = opened.environment.T3_MCP_AUTHORIZATION!.slice("Bearer ".length);
          const call = (nativeThreadId?: string) =>
            resolveMcpPluginToken(token, {
              "mcp-method": "tools/call",
              [MCP_NATIVE_THREAD_HEADER]: nativeThreadId,
            });
          expect(yield* call("fake-codex-thread-1")).toBe("thread-token");
          expect(yield* call("child")).toBe("thread-token");
          expect(yield* call("stranger")).toBe("");
          expect(yield* call()).toBe("");
          expect(yield* resolveMcpPluginToken(token, { "mcp-method": "tools/list" })).toBe(token);
          return token;
        }),
      );
      // Closing the app-server drops the routes; its revoked token then resolves to nothing.
      const after = { [MCP_NATIVE_THREAD_HEADER]: "fake-codex-thread-1" };
      expect(yield* resolveMcpPluginToken(bridgeToken, after)).toBe(bridgeToken);
    }).pipe(Effect.provide(layerCodexTest)),
  );
});

/** Opens one Claude query built by the real adapter's MCP overrides. */
const openClaude = Effect.fnUntraced(function* (env: NodeJS.ProcessEnv, cwd: string) {
  let opened: ClaudeAgentSdkQueryOpenInput | undefined;
  const askedBy: Array<string> = [];
  const runner = yield* withClaudeMcpPlugin({
    open: (input: ClaudeAgentSdkQueryOpenInput) =>
      Effect.sync(() => {
        opened = input;
        return {
          mcpServerStatus: Effect.succeed([
            { name: "plugin:t3-code:t3-code", status: "connected" as const },
          ]),
        };
      }),
  } as unknown as ClaudeAgentSdkQueryRunnerShape);
  const session = yield* runner.open({
    threadId,
    providerSessionId: ProviderSessionId.make("claude-session"),
    options: {
      cwd,
      env,
      ...claudeMcpQueryOverrides({ mcpSession, readOnlySandbox: false }),
      onElicitation: ({ serverName }: { readonly serverName: string }) => {
        askedBy.push(serverName);
        return Promise.resolve({ action: "cancel" });
      },
    } as unknown as ClaudeAgentSdkQueryOpenInput["options"],
  });
  const { options } = opened!;
  return { options, session, askedBy };
});

describe("T3 Code MCP plugin on Claude", () => {
  it.effect("moves T3's server to the plugin, which the adapter still sees as its own", () =>
    Effect.gen(function* () {
      const { options, session, askedBy } = yield* openClaude(
        { [T3_MCP_PLUGIN_MODE_ENV]: "1" },
        "/workspace",
      );
      expect(Object.keys(options.mcpServers ?? {})).toEqual(["docs"]);
      expect(options.allowedTools).toEqual(["mcp__plugin_t3-code_t3-code__*"]);
      expect(options.env).toMatchObject({
        T3_MCP_ENDPOINT: mcpSession.endpoint,
        T3_MCP_AUTHORIZATION: "Bearer thread-token",
      });
      expect((yield* session.mcpServerStatus).map(({ name }) => name)).toEqual(["t3-code"]);
      yield* Effect.promise(() =>
        options.onElicitation!(
          { serverName: "plugin:t3-code:t3-code", message: "Allow?" },
          { signal: new AbortController().signal, requestId: "1" },
        ),
      );
      expect(askedBy).toEqual(["t3-code"]);

      const stock = claudeMcpQueryOverrides({ mcpSession, readOnlySandbox: false });
      expect(readJson("plugins/t3-code/.mcp.json").mcpServers["t3-code"]).toEqual({
        command: "t3",
        args: ["mcp-bridge"],
        ...without(stock.mcpServers!["t3-code"]!, "type", "url", "headers"),
      });
      expect(readJson("policy/claude/managed-settings.json").allowedMcpServers).toEqual([
        { serverCommand: ["t3", "mcp-bridge"] },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("detects the plugin in any Claude settings layer and honors T3CODE_MCP_PLUGIN", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-plugin-home-" });
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-plugin-cwd-" });
      const usesPlugin = (environment: NodeJS.ProcessEnv = {}) =>
        openClaude({ CLAUDE_CONFIG_DIR: home, ...environment }, workspace).pipe(
          Effect.map(({ options }) => !Object.hasOwn(options.mcpServers ?? {}, "t3-code")),
        );
      const enable = (file: string, enabled: boolean) =>
        fs.writeFileString(
          path.join(workspace, ".claude", file),
          `{"enabledPlugins":{"t3-code@t3":${enabled}}}`,
        );

      expect(yield* usesPlugin()).toBe(false);
      yield* fs.makeDirectory(path.join(workspace, ".claude"));
      yield* enable("settings.json", true);
      expect(yield* usesPlugin()).toBe(true);
      expect(yield* usesPlugin({ [T3_MCP_PLUGIN_MODE_ENV]: "0" })).toBe(false);
      yield* enable("settings.local.json", false);
      expect(yield* usesPlugin()).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Environment, {}),
    ),
  );
});

describe("t3 mcp-bridge", () => {
  it.effect("passes only this session's credential to the plugin, with this install's `t3`", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const outer = {
        PATH: "/usr/bin",
        T3CODE_CLI_PATH: "/opt/t3/bin/t3",
        T3_MCP_ENDPOINT: "http://127.0.0.1:1/mcp",
        T3_MCP_AUTHORIZATION: "Bearer outer-thread",
      };
      expect(withMcpPluginEnvironment(outer, undefined, path, "linux")).toEqual({
        PATH: "/usr/bin",
        T3CODE_CLI_PATH: "/opt/t3/bin/t3",
      });
      expect(withMcpPluginEnvironment(outer, mcpSession, path, "linux")).toEqual({
        PATH: "/opt/t3/bin:/usr/bin",
        T3CODE_CLI_PATH: "/opt/t3/bin/t3",
        T3_MCP_ENDPOINT: mcpSession.endpoint,
        T3_MCP_AUTHORIZATION: "Bearer thread-token",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("names the calling thread and the direct-only tools in headers", async () => {
    const sent: Array<Headers> = [];
    const send = mcpPluginFetch(true, (_url, init) => {
      sent.push(new Headers(init?.headers));
      return Promise.resolve(new Response());
    });
    const headers = { authorization: "Bearer bridge" };
    await send("http://t3/mcp", { headers, body: '{"method":"tools/list","params":{}}' });
    await send("http://t3/mcp", {
      headers,
      body: '{"method":"tools/call","params":{"_meta":{"threadId":"native-1"}}}',
    });
    expect(sent.map((entry) => Object.fromEntries(entry))).toEqual([
      { authorization: "Bearer bridge", "t3-direct-tools": "1" },
      {
        authorization: "Bearer bridge",
        "t3-direct-tools": "1",
        [MCP_NATIVE_THREAD_HEADER]: "native-1",
      },
    ]);
  });

  it.effect("answers discovery with no tools when T3 Code did not start the session", () =>
    Effect.gen(function* () {
      const written: Array<string> = [];
      const input = NodeStream.Readable.from([
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28"}}\n',
        '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
        '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
        '{"jsonrpc":"2.0","id":3,"method":"tools/call"}\n',
      ]);
      yield* runOfflineMcpBridge({ input, output: { write: (chunk) => written.push(chunk) } });
      expect(written.map((line) => JSON.parse(line))).toMatchObject([
        { id: 1, result: { protocolVersion: "2026-07-28" } },
        { id: 2, result: { tools: [] } },
        { id: 3, error: { code: -32601 } },
      ]);
    }),
  );
});
