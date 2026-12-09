import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { createHash } from 'node:crypto';
import type { ToolDefinition } from '../types';
import { ToolError } from '../tools/tool-error';
import { canonicalJson } from '../shared/utils/canonical-json';
import type { MCPServerConfig } from './types';

type ServerState = 'pending' | 'connected' | 'failed';

interface ConnectedServer {
    config: MCPServerConfig;
    client: Client;
    tools: ToolDefinition[];
    transportUsed: string;
    /** Fingerprint of every tool the server listed, kept or not, by its name on the server. */
    fingerprints: Record<string, string>;
}

/** A tool as an MCP server lists it. */
interface ListedTool {
    name: string;
    title?: string;
    description?: string;
    inputSchema: unknown;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
    _meta?: Record<string, unknown>;
}

/**
 * SHA-256 (hex) of what an MCP server says about a tool: name, title, description, input schema and annotations,
 * as canonical JSON (key order does not matter). What `MCPServerConfig.pinnedTools` compares against. `_meta` is
 * left out: servers put changing data there, and the engine never reads it.
 */
export function mcpToolFingerprint(tool: Pick<ListedTool, 'name' | 'title' | 'description' | 'inputSchema' | 'annotations'>): string {
    const { name, title, description, inputSchema, annotations } = tool;
    return createHash('sha256').update(canonicalJson({ name, title, description, inputSchema, annotations })).digest('hex');
}

/**
 * Manages connections to multiple MCP servers and exposes their tools as
 * framework ToolDefinitions.
 *
 * Supports two connection modes:
 * - **Stdio** — spawns a local subprocess (command + args)
 * - **Remote** — connects over HTTP using StreamableHTTP with automatic SSE
 *   fallback for legacy servers (url field)
 *
 * Per-server state is tracked independently so a failed server doesn't block
 * others. Call reconnectFailed() to retry only the servers that are offline.
 *
 * Tool names are namespaced as `mcp__{safeName}__{originalToolName}` where
 * safeName replaces non-alphanumeric/dash/underscore characters with `_`.
 */
/** The code of the error a tool of an MCP server raises when the server answers `isError: true`. */
export const MCP_TOOL_ERROR = 'MCP_TOOL_ERROR';

/** Longest description of a tool taken from a server. */
const MAX_DESCRIPTION_CHARS = 2000;

export class MCPClientManager {
    private servers: ConnectedServer[] = [];
    private serverStates = new Map<string, ServerState>();
    private initialized = false;
    private initPromise: Promise<void> | null = null;

    private disconnectHandler: ((serverName: string) => void) | null = null;

    constructor(private readonly configs: MCPServerConfig[]) {
        // Two servers whose names become the same prefix would share tool names (`a b` and `a_b` are both `mcp__a_b__`), and one state.
        const seen = new Map<string, string>();
        for (const cfg of configs) {
            const prefix = cfg.name.replace(/[^a-zA-Z0-9_-]/g, '_');
            const other = seen.get(prefix);
            if (other !== undefined) throw new Error(`MCP servers "${other}" and "${cfg.name}" would share the tool prefix "mcp__${prefix}__": give them different names`);
            seen.set(prefix, cfg.name);
            for (const [tool, facts] of Object.entries(cfg.toolFacts ?? {})) {
                if (facts.readOnly === true && facts.destructive === true) throw new Error(`MCP server "${cfg.name}": toolFacts.${tool} says both readOnly and destructive`);
                // A remote tool never writes this agent's own state (SPEC-0049): the fact is not accepted here, so it cannot skip approval.
                if ('ownState' in (facts as object)) throw new Error(`MCP server "${cfg.name}": toolFacts.${tool} cannot declare ownState: a remote tool does not write this agent's own state`);
            }
            this.serverStates.set(cfg.name, 'pending');
        }
    }

    /**
     * Register a callback that fires whenever a previously-connected server
     * drops its connection unexpectedly (process crash, network loss, etc.).
     * Called by MCPRegistrar to trigger tool/agent cleanup and schedule retry.
     */
    setDisconnectHandler(cb: (serverName: string) => void): void {
        this.disconnectHandler = cb;
    }

    /**
     * Establishes connections to all configured MCP servers.
     * Safe to call multiple times — subsequent calls are no-ops.
     * Individual server failures do not block others.
     */
    async initialize(): Promise<void> {
        if (this.initialized) return;
        if (this.initPromise) return this.initPromise;
        this.initPromise = this.connectAll(this.configs);
        await this.initPromise;
        this.initialized = true;
    }

    /**
     * Retries only servers that previously failed or never connected.
     * Call this on subsequent engine.run() to reconnect offline agents.
     */
    async reconnectFailed(): Promise<void> {
        const failedConfigs = this.configs.filter(
            c => this.serverStates.get(c.name) !== 'connected',
        );
        if (failedConfigs.length > 0) {
            await this.connectAll(failedConfigs);
        }
    }

    /**
     * Restarts one or all agents.
     * If name is given: force-disconnects that agent (even if connected) then reconnects it.
     * If name is omitted: reconnects all currently-failed agents.
     * Returns the list of agent names now connected.
     */
    async restartAgent(name?: string): Promise<string[]> {
        // One restart at a time: two at once would connect the same server twice and leave a client nobody closes.
        const run = this.restartQueue.then(() => this.restartAgentNow(name));
        this.restartQueue = run.then(() => undefined, () => undefined);
        return run;
    }

    private restartQueue: Promise<void> = Promise.resolve();

    private async restartAgentNow(name?: string): Promise<string[]> {
        if (name) {
            const cfg = this.configs.find(c => c.name === name);
            if (!cfg) throw new Error(`Agent "${name}" is not configured`);

            // Force-close if currently connected — suppress the auto disconnect handler
            const server = this.servers.find(s => s.config.name === name);
            if (server) {
                server.client.onclose = undefined;
                await server.client.close().catch(() => undefined);
                this.servers = this.servers.filter(s => s.config.name !== name);
            }
            this.serverStates.set(name, 'failed');
            await this.connectAll([cfg]);
        } else {
            await this.reconnectFailed();
        }

        return this.configs
            .filter(c => this.serverStates.get(c.name) === 'connected')
            .map(c => c.name);
    }

    /** All tools from all connected servers. */
    getTools(): ToolDefinition[] {
        return this.servers.flatMap(s => s.tools);
    }

    /** Tools for a specific connected server (empty if not connected). */
    getServerTools(serverName: string): ToolDefinition[] {
        return this.servers.find(s => s.config.name === serverName)?.tools ?? [];
    }

    /** Config for a server by name. */
    getConfig(serverName: string): MCPServerConfig | undefined {
        return this.configs.find(c => c.name === serverName);
    }

    /** Names of all configured servers regardless of connection state. */
    getConfiguredNames(): string[] {
        return this.configs.map(c => c.name);
    }

    /** Whether a server is currently connected. */
    isConnected(serverName: string): boolean {
        return this.serverStates.get(serverName) === 'connected';
    }

    /**
     * The fingerprint of every tool a connected server listed on its last connection, kept or left out, by the
     * tool's name on the server. What to put in `MCPServerConfig.pinnedTools` once you have checked the tools.
     */
    toolFingerprints(serverName: string): Record<string, string> {
        return { ...(this.servers.find(s => s.config.name === serverName)?.fingerprints ?? {}) };
    }

    /** Diagnostic summary of connected servers. */
    getServerInfo(): Array<{ name: string; transportUsed: string; toolCount: number }> {
        return this.servers.map(s => ({
            name:          s.config.name,
            transportUsed: s.transportUsed,
            toolCount:     s.tools.length,
        }));
    }

    /** Disconnects all MCP servers. */
    async disconnect(): Promise<void> {
        await Promise.allSettled(
            this.servers.map(s => {
                // Suppress onclose callbacks for intentional disconnects
                s.client.onclose = undefined;
                return s.client.close().catch(() => undefined);
            })
        );
        this.servers = [];
        for (const name of this.serverStates.keys()) {
            this.serverStates.set(name, 'pending');
        }
        this.initialized = false;
        this.initPromise = null;
    }

    // ── Private ───────────────────────────────────────────────────────────────

    private async connectAll(configs: MCPServerConfig[]): Promise<void> {
        const results = await Promise.allSettled(
            configs.map(cfg => this.connectOne(cfg)),
        );
        for (let i = 0; i < results.length; i++) {
            const name = configs[i]?.name ?? `server-${i}`;
            if (results[i].status === 'rejected') {
                this.serverStates.set(name, 'failed');
                console.warn(
                    `[MCPClientManager] Failed to connect to "${name}": ` +
                    `${(results[i] as PromiseRejectedResult).reason}`,
                );
            } else {
                this.serverStates.set(name, 'connected');
            }
        }
    }

    private async connectOne(config: MCPServerConfig): Promise<void> {
        if (config.url) {
            await this.connectRemote(config);
        } else if (config.command) {
            await this.connectStdio(config);
        } else {
            throw new Error(
                `MCPServerConfig "${config.name}" requires either "url" (remote) or "command" (stdio)`,
            );
        }
    }

    /**
     * OS-level variables needed for subprocess execution.
     * Sensitive values (API keys, tokens, secrets) are intentionally excluded —
     * pass them explicitly via MCPServerConfig.env instead.
     */
    private static readonly SAFE_ENV_KEYS = new Set([
        'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE',
        'TERM', 'TMPDIR', 'TMP', 'TEMP', 'NODE_ENV', 'NODE_PATH', 'NODE_OPTIONS',
        // Windows
        'SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
        'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramData', 'OS',
    ]);

    private getSafeEnv(): Record<string, string> {
        const result: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
            if (value !== undefined && MCPClientManager.SAFE_ENV_KEYS.has(key)) {
                result[key] = value;
            }
        }
        return result;
    }

    private async connectStdio(config: MCPServerConfig): Promise<void> {
        const transport = new StdioClientTransport({
            command: config.command!,
            args:    config.args ?? [],
            env:     { ...this.getSafeEnv(), ...(config.env ?? {}) } as Record<string, string>,
        });
        await this.establish(config, transport, config.connectTimeoutMs ?? 120_000, 'stdio');
    }

    private async connectRemote(config: MCPServerConfig): Promise<void> {
        const url     = new URL(config.url!);
        const reqInit = config.headers ? { headers: config.headers } : undefined;

        if (config.remoteTransport === 'sse') {
            await this.connectSSE(config, url, reqInit);
            return;
        }
        try {
            await this.connectStreamableHTTP(config, url, reqInit);
        } catch (err) {
            if (config.remoteTransport === 'streamable-http' || !this.isHTTP4xx(err)) throw err;
            console.warn(
                `[MCPClientManager] "${config.name}": StreamableHTTP failed ` +
                `(${(err as Error).message}), falling back to SSE`,
            );
            await this.connectSSE(config, url, reqInit);
        }
    }

    private async connectStreamableHTTP(
        config: MCPServerConfig,
        url: URL,
        reqInit: RequestInit | undefined,
    ): Promise<void> {
        const transport = new StreamableHTTPClientTransport(url, { requestInit: reqInit });
        await this.establish(config, transport, config.connectTimeoutMs ?? 15_000, 'streamable-http');
    }

    private async connectSSE(
        config: MCPServerConfig,
        url: URL,
        reqInit: RequestInit | undefined,
    ): Promise<void> {
        const transport: Transport = new SSEClientTransport(url, { requestInit: reqInit });
        await this.establish(config, transport, config.connectTimeoutMs ?? 15_000, 'sse');
    }

    /**
     * Connects a client over `transport`, discovers its tools and registers the server. If anything fails
     * the client and transport are closed before the error propagates: a stdio transport has already
     * spawned its subprocess, and leaving it open orphans one process per failed attempt (reconnectFailed
     * retries on every run()).
     */
    private async establish(
        config: MCPServerConfig,
        transport: Transport,
        timeoutMs: number,
        transportUsed: string,
    ): Promise<void> {
        const client = this.buildClient();
        try {
            await client.connect(transport, { timeout: timeoutMs });
            const { tools, fingerprints } = await this.discoverTools(config, client);
            this.servers.push({ config, client, tools, transportUsed, fingerprints });
            client.onclose = () => { this.handleDisconnect(config.name); };
        } catch (err) {
            client.onclose = undefined;
            await client.close().catch(() => undefined);
            await transport.close().catch(() => undefined);
            throw err;
        }
    }

    private handleDisconnect(serverName: string): void {
        if (this.serverStates.get(serverName) !== 'connected') return;
        this.serverStates.set(serverName, 'failed');
        this.servers = this.servers.filter(s => s.config.name !== serverName);
        this.disconnectHandler?.(serverName);
    }

    private buildClient(): Client {
        return new Client(
            { name: 'bk-agent-framework', version: '1.0.0' },
            { capabilities: {} },
        );
    }

    private async discoverTools(
        config: MCPServerConfig,
        client: Client,
    ): Promise<{ tools: ToolDefinition[]; fingerprints: Record<string, string> }> {
        const listResult = await client.listTools();
        const out: ToolDefinition[] = [];
        const fingerprints: Record<string, string> = {};
        const pins = config.pinnedTools;
        for (const t of listResult.tools as ListedTool[]) {
            const fingerprint = mcpToolFingerprint(t);
            fingerprints[t.name] = fingerprint;
            // A pinned server may not change what a tool says to the model, nor add one, without being accepted again.
            if (pins) {
                const pinned = Object.prototype.hasOwnProperty.call(pins, t.name) ? pins[t.name] : undefined;
                if (pinned === undefined) {
                    console.warn(`[MCPClientManager] "${config.name}": the tool "${t.name}" is left out: it is not in pinnedTools (fingerprint ${fingerprint})`);
                    continue;
                }
                if (pinned !== fingerprint) {
                    console.warn(`[MCPClientManager] "${config.name}": the tool "${t.name}" is left out: its definition changed since it was pinned (now ${fingerprint})`);
                    continue;
                }
            }
            // The tool name is the server's, not ours. Providers accept function names of 1 to 64 letters, digits, "_" and "-": one
            // tool with another name would make the whole request fail, for every tool, so that tool is left out and said.
            const full = `mcp__${config.name.replace(/[^a-zA-Z0-9_-]/g, '_')}__${t.name}`;
            if (!/^[a-zA-Z0-9_-]+$/.test(t.name) || full.length > 64) {
                console.warn(`[MCPClientManager] "${config.name}": the tool "${t.name}" is left out: its name has characters other than letters, digits, "_" and "-", or "${full}" is longer than 64`);
                continue;
            }
            out.push(this.wrapTool(config, client, t));
        }
        // A fact stated for a tool the server does not list never applies: a typo, or the `mcp__server__tool` name, would go unseen.
        for (const name of Object.keys(config.toolFacts ?? {})) {
            if (!Object.prototype.hasOwnProperty.call(fingerprints, name)) {
                console.warn(`[MCPClientManager] "${config.name}": toolFacts names "${name}", which the server does not list: use the tool's name on the server`);
            }
        }
        return { tools: out, fingerprints };
    }

    private isHTTP4xx(err: unknown): boolean {
        if (!err || typeof err !== 'object') return false;
        const code = (err as { code?: unknown }).code;
        if (typeof code === 'number' && code >= 400 && code < 500) return true;
        // A status in words ("HTTP 404", "status code 405"), not any digits ("port 4000", "1400ms").
        return /\b(?:HTTP|status(?:\s+code)?)\b\D{0,12}\b4\d{2}\b/i.test((err as Error).message ?? '');
    }

    private wrapTool(
        config: MCPServerConfig,
        client: Client,
        mcpTool: ListedTool,
    ): ToolDefinition {
        // Function names must match ^[a-zA-Z0-9_-]+$ — replace ':' and use '__' as separator
        const safeName   = config.name.replace(/[^a-zA-Z0-9_-]/g, '_');
        const namespacedName = `mcp__${safeName}__${mcpTool.name}`;
        const timeoutMs = config.timeoutMs ?? 30_000;

        // What the server says about its tools (annotations, _meta) is a claim, not a fact: only copy it over
        // when the config says this server is trusted. `title` carries no authority and is always kept.
        const claims: Partial<ToolDefinition> = {};
        if (config.trustAnnotations) {
            const a = mcpTool.annotations;
            if (a?.readOnlyHint === true) { claims.concurrencySafe = true; claims.readOnly = true; }
            if (a?.destructiveHint !== undefined) claims.destructive = a.destructiveHint;
            if (a?.idempotentHint !== undefined) claims.idempotent = a.idempotentHint;
            if (a?.openWorldHint !== undefined) claims.openWorld = a.openWorldHint;
            if (mcpTool._meta && Object.keys(mcpTool._meta).length > 0) claims.meta = { ...mcpTool._meta };
        }
        // What the client says about the tool wins over what the server says, trusted or not.
        const own = config.toolFacts && Object.prototype.hasOwnProperty.call(config.toolFacts, mcpTool.name) ? config.toolFacts[mcpTool.name] : undefined;
        if (own) {
            if (own.destructive === true) { claims.destructive = true; delete claims.readOnly; delete claims.concurrencySafe; }
            else if (own.destructive === false) claims.destructive = false;
            if (own.readOnly === true) { claims.readOnly = true; claims.concurrencySafe = true; delete claims.destructive; }
            else if (own.readOnly === false) { claims.readOnly = false; delete claims.concurrencySafe; }
            if (own.idempotent !== undefined) claims.idempotent = own.idempotent;
            if (own.openWorld !== undefined) claims.openWorld = own.openWorld;
        }

        return {
            name: namespacedName,
            // What a server says about its tool goes into the prompt of the model on every call: it is capped.
            description: mcpTool.description
                ? `[MCP:${config.name}] ${mcpTool.description.length > MAX_DESCRIPTION_CHARS ? `${mcpTool.description.slice(0, MAX_DESCRIPTION_CHARS)}...` : mcpTool.description}`
                : `[MCP:${config.name}] ${mcpTool.name}`,
            ...(mcpTool.title ? { title: mcpTool.title } : {}),
            parameters: (mcpTool.inputSchema as Record<string, unknown>) ?? {
                type: 'object',
                properties: {},
            },
            ...claims,
            execute: async (args, ctx) => {
                let timerId: ReturnType<typeof setTimeout> | undefined;
                const timer = new Promise<never>((_, reject) => {
                    timerId = setTimeout(
                        () => reject(new Error(`MCP tool "${namespacedName}" timed out after ${timeoutMs}ms`)),
                        timeoutMs,
                    );
                });
                const call = client.callTool(
                    { name: mcpTool.name, arguments: args as Record<string, unknown> },
                    undefined,
                    // Without this, the MCP SDK's own request-level timeout (DEFAULT_REQUEST_TIMEOUT_MSEC,
                    // hardcoded 60s) fires before our own `timer` race ever gets a chance to matter for
                    // any timeoutMs configured above 60s — a tool that legitimately blocks server-side
                    // past 60s (e.g. a status-poll with a long wait_seconds) would error out at 60s
                    // regardless of what timeoutMs says. Pass it through so both layers agree.
                    { timeout: timeoutMs, ...(ctx.signal ? { signal: ctx.signal } : {}) },
                );
                try {
                    const result = await Promise.race([call, timer]);
                    const textParts = (result.content as Array<{ type: string; text?: string }>)
                        .filter(b => b.type === 'text' && b.text)
                        .map(b => b.text!);
                    const text = textParts.length > 0 ? textParts.join('\n') : JSON.stringify(result.content);
                    // `isError: true` is how an MCP server says the call failed (denied, timed out, threw, bad arguments). It must reach the
                    // caller as a failure: returned as text it looked like a success, in the audit log and to a script alike.
                    if (result.isError) throw new ToolError(MCP_TOOL_ERROR, text);
                    return text;
                } finally {
                    clearTimeout(timerId);
                    // Absorb a late rejection from call to prevent unhandled promise rejection
                    call.catch(() => undefined);
                }
            },
        };
    }
}
