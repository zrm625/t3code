// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads the checked-in plugin manifests
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { claudeMcpQueryOverrides } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { codexThreadRuntimeParams } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import {
  CLAUDE_PLUGIN_T3_MCP_TOOL_PREFIX,
  T3_MCP_AUTHORIZATION_ENV,
  T3_MCP_ENDPOINT_ENV,
  T3_MCP_PLUGIN_MODE_ENV,
  isClaudeMcpPluginEnabled,
  withMcpPluginEnvironment,
} from "./mcpPlugin.ts";

const pluginRoot = new URL("../../../../packaging/mcp-plugin/plugin/", import.meta.url);
const readJson = (relativePath: string) =>
  JSON.parse(NodeFS.readFileSync(new URL(relativePath, pluginRoot), "utf8"));
const without = (value: {} | null, ...keys: ReadonlyArray<string>) =>
  Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !keys.includes(key)));

const mcpSession = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  providerSessionId: "session",
  providerInstanceId: ProviderInstanceId.make("provider"),
  endpoint: "http://127.0.0.1:3773/mcp",
  authorizationHeader: "Bearer token",
  browserToolsAvailable: true,
};

describe("T3 Code MCP plugin", () => {
  it("serves the same T3 servers through `t3 mcp-bridge` that thread config would", () => {
    const { config } = codexThreadRuntimeParams({
      threadId: mcpSession.threadId,
      mcpSession,
      backgroundCompaction: false,
      lateBackgroundCompaction: false,
    });
    const servers = Object.entries(config).filter(([key]) => key.startsWith("mcp_servers."));
    const codexPlugin = readJson("plugins/t3-code/codex.mcp.json").mcpServers;
    expect(Object.keys(codexPlugin)).toEqual(servers.map(([key]) => key.slice(12)));
    for (const [key, server] of servers) {
      const pluginServer = codexPlugin[key.slice(12)];
      expect(pluginServer.command).toBe("t3");
      expect(pluginServer.args).toEqual(["mcp-bridge"]);
      expect(pluginServer.env_vars).toEqual([T3_MCP_ENDPOINT_ENV, T3_MCP_AUTHORIZATION_ENV]);
      if (key === "mcp_servers.t3-code-direct") {
        expect(server).toMatchObject({ http_headers: { "t3-direct-tools": "1" } });
        expect(pluginServer.env).toEqual({ T3_MCP_DIRECT_TOOLS: "1" });
      } else {
        expect(pluginServer.env).toBeUndefined();
      }
      expect(without(pluginServer, "command", "args", "env_vars", "env")).toEqual(
        without(server, "url", "http_headers"),
      );
    }
    expect(
      Object.keys(
        codexThreadRuntimeParams({
          threadId: mcpSession.threadId,
          mcpSession,
          usePluginMcp: true,
          backgroundCompaction: false,
          lateBackgroundCompaction: false,
        }).config,
      ).filter((key) => key.startsWith("mcp_servers.")),
    ).toEqual([]);

    const claudeServer = claudeMcpQueryOverrides({ mcpSession, readOnlySandbox: false })
      .mcpServers?.["t3-code"];
    const claudePlugin = readJson("plugins/t3-code/.mcp.json").mcpServers["t3-code"];
    expect(claudePlugin.command).toBe("t3");
    expect(claudePlugin.args).toEqual(["mcp-bridge"]);
    expect(without(claudePlugin, "command", "args")).toEqual(
      without(claudeServer ?? {}, "type", "url", "headers"),
    );
    expect(readJson("policy/claude/managed-settings.json").allowedMcpServers).toEqual([
      { serverCommand: ["t3", "mcp-bridge"] },
    ]);
    expect(
      claudeMcpQueryOverrides({ mcpSession, readOnlySandbox: false, usePluginMcp: true }),
    ).toEqual({
      allowedTools: [`${CLAUDE_PLUGIN_T3_MCP_TOOL_PREFIX}*`],
      pluginMcp: { endpoint: mcpSession.endpoint, authorizationHeader: "Bearer token" },
    });
  });

  it("keeps thread tool settings when the plugin supplies T3's tools", () => {
    const session = {
      ...mcpSession,
      tools: {
        servers: [
          {
            name: "docs",
            transport: { type: "http" as const, url: "https://docs.example/mcp", headers: [] },
          },
        ],
        disabledSkills: ["some-skill"],
        disabledAgentMcpServers: ["legacy"],
        fingerprint: "docs",
      },
    };
    const { config } = codexThreadRuntimeParams({
      threadId: session.threadId,
      mcpSession: session,
      usePluginMcp: true,
      backgroundCompaction: false,
      lateBackgroundCompaction: false,
      mcpServerNames: { stdio: [], all: ["legacy"], defaultCompactLimit: true },
    });
    expect(Object.keys(config).filter((key) => key.startsWith("mcp_servers."))).toEqual([
      "mcp_servers.docs",
      "mcp_servers.legacy.enabled",
    ]);
    expect(config["mcp_servers.legacy.enabled"]).toBe(false);
    expect(config.skills).toEqual({ config: [{ name: "some-skill", enabled: false }] });

    const overrides = claudeMcpQueryOverrides({
      mcpSession: session,
      readOnlySandbox: false,
      usePluginMcp: true,
    });
    expect(overrides.mcpServers).toEqual({
      docs: { type: "http", url: "https://docs.example/mcp", headers: {} },
    });
    expect(overrides.sdkSettings).toEqual({
      skillOverrides: { "some-skill": "off" },
      deniedMcpServers: [{ serverName: "legacy" }],
    });
  });

  it.effect("detects the plugin in any Claude settings layer and honors T3CODE_MCP_PLUGIN", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const claudeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-plugin-home-" });
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-plugin-cwd-" });
      const enabled = (environment: NodeJS.ProcessEnv = {}) =>
        isClaudeMcpPluginEnabled(claudeHome, workspace, environment);

      expect(yield* enabled()).toBe(false);
      expect(yield* enabled({ [T3_MCP_PLUGIN_MODE_ENV]: "1" })).toBe(true);
      yield* fs.makeDirectory(path.join(workspace, ".claude"));
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.json"),
        JSON.stringify({ enabledPlugins: { "t3-code@t3": true } }),
      );
      expect(yield* enabled()).toBe(true);
      expect(yield* enabled({ [T3_MCP_PLUGIN_MODE_ENV]: "0" })).toBe(false);
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.local.json"),
        JSON.stringify({ enabledPlugins: { "t3-code@t3": false } }),
      );
      expect(yield* enabled()).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("passes only this thread's credential to the plugin, with this install's `t3`", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const outer = {
        PATH: "/usr/bin",
        T3CODE_CLI_PATH: "/opt/t3/bin/t3",
        [T3_MCP_ENDPOINT_ENV]: "http://127.0.0.1:1/mcp",
        [T3_MCP_AUTHORIZATION_ENV]: "Bearer outer-thread",
      };
      expect(withMcpPluginEnvironment(outer, undefined, path, "linux")).toEqual({
        PATH: "/usr/bin",
        T3CODE_CLI_PATH: "/opt/t3/bin/t3",
      });
      expect(withMcpPluginEnvironment(outer, mcpSession, path, "linux")).toEqual({
        PATH: "/opt/t3/bin:/usr/bin",
        T3CODE_CLI_PATH: "/opt/t3/bin/t3",
        [T3_MCP_ENDPOINT_ENV]: mcpSession.endpoint,
        [T3_MCP_AUTHORIZATION_ENV]: "Bearer token",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
