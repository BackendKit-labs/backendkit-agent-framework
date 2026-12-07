import * as crypto from 'crypto';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { AgentEngine, AgentEvent, Transport } from '@backendkit-labs/agent-core';
import { HeadlessTransport } from '../transport/HeadlessTransport';
import type { MonitorBus } from '../monitor/MonitorBus';

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * Engine factory signature compatible with TriggerBus (and createEnterpriseSetup).
 * Uses the base Transport interface so HeadlessTransport can be passed.
 */
export type TriggerEngineFactory = (sessionId: string, transport: Transport) => AgentEngine;

export interface TriggerResult {
    sessionId:   string;
    triggerName: string;
    firedAt:     Date;
    durationMs:  number;
    /** The agent's final answer (`RunResult.text`), as the output guardrails left it: not the raw streamed tokens. */
    output:      string;
    events:      AgentEvent[];
    /**
     * The run went over its cost budget. With `abortOnBudget` such a run is stopped and reaches `onError` instead; without it
     * the run finished, and this tells you it cost more than the budget.
     */
    budgetExceeded: boolean;
    /** Always false here: an aborted run reaches `onError`. */
    aborted:     boolean;
    /** Always empty here: a run that ended with an error reaches `onError`. */
    errors:      string[];
}

export interface TriggerDefinition {
    /** Human-readable name — shown in logs and MonitorBus. */
    name: string;
    /**
     * Build the agent prompt from the trigger payload.
     * For cron triggers payload is undefined; for webhooks it's the parsed body.
     */
    buildPrompt: (payload?: unknown) => string | Promise<string>;
    /** Called after a run that finished: not one that ended with an error, was aborted or was stopped by its budget. */
    onComplete?: (result: TriggerResult) => void | Promise<void>;
    /**
     * Called when the run fails: it throws, ends with an error (`RunResult.errors`, e.g. the provider refused the key), is
     * aborted, or is stopped by its budget (`abortOnBudget`). For a queue job, the job is then marked failed.
     */
    onError?: (err: Error, triggerName: string) => void | Promise<void>;
}

export interface CronTriggerDef extends TriggerDefinition {
    /** Standard 5-field cron expression (e.g. '0 9 * * 1-5'). */
    schedule: string;
    /** If true, fire once immediately when TriggerBus.start() is called. */
    runOnStart?: boolean;
}

export interface WebhookTriggerDef extends TriggerDefinition {
    /**
     * Fastify route path (e.g. '/triggers/github').
     * Must start with '/'.
     */
    path: string;
    /** HTTP method accepted. Default: 'POST'. */
    method?: 'GET' | 'POST' | 'PUT';
    /**
     * Optional HMAC secret.  When set, validates the incoming request against
     * X-Hub-Signature-256 (GitHub-compatible) before firing the trigger. Required unless `allowUnsigned` is set.
     */
    secret?: string;
    /**
     * Accept requests without a signature. Without a `secret` anyone who reaches the route makes the agent run a prompt: set this only
     * for a route that untrusted callers cannot reach.
     */
    allowUnsigned?: boolean;
}

/**
 * Redis connection options — compatible with BullMQ / ioredis.
 * Pass a URL string (e.g. 'redis://localhost:6379') or a connection object.
 */
export type QueueConnection =
    | string
    | { host?: string; port?: number; password?: string; username?: string; db?: number; tls?: object };

export interface QueueTriggerDef extends TriggerDefinition {
    /** BullMQ queue name to consume jobs from. */
    queueName: string;
    /**
     * Redis connection — URL string or ioredis options object.
     * @example 'redis://localhost:6379'
     * @example { host: 'localhost', port: 6379, password: 'secret' }
     */
    connection: QueueConnection;
    /**
     * Maximum number of jobs processed concurrently by this worker.
     * Default: 1.
     */
    concurrency?: number;
}

// ── TriggerBus ────────────────────────────────────────────────────────────────

/**
 * Orchestrates autonomous agent runs triggered by cron schedules or
 * inbound HTTP webhooks.
 *
 * Integrates with AgentServer via the `triggers` option so webhook routes
 * are registered on the same Fastify instance and cron jobs start alongside
 * the server.  Can also be used standalone (no AgentServer required).
 *
 * All runs are broadcast to the MonitorBus (if supplied) so the kanban board
 * shows autonomous runs alongside interactive chat sessions.
 *
 * Usage:
 * ```ts
 * const triggers = new TriggerBus(enterprise.engineFactory)
 *   .addCron({
 *     name:        'daily-report',
 *     schedule:    '0 9 * * 1-5',
 *     buildPrompt: () => 'Generate the daily ops summary.',
 *     onComplete:  ({ output }) => console.log(output),
 *   })
 *   .addWebhook({
 *     name:        'github-issue',
 *     path:        '/triggers/github',
 *     secret:      process.env.GITHUB_WEBHOOK_SECRET,
 *     buildPrompt: (body) => `New GitHub issue: ${JSON.stringify(body)}`,
 *   });
 *
 * const server = new AgentServer({ port: 4001, engineFactory, triggers });
 * await server.start();
 * ```
 */
export class TriggerBus {
    private readonly cronDefs:    CronTriggerDef[]    = [];
    private readonly webhookDefs: WebhookTriggerDef[] = [];
    private readonly queueDefs:   QueueTriggerDef[]   = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private cronTasks:    any[] = [];  // node-cron ScheduledTask — loaded lazily
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private queueWorkers: any[] = [];  // BullMQ Worker[] — loaded lazily
    private started = false;

    constructor(
        private readonly engineFactory: TriggerEngineFactory,
        private readonly monitorBus?: MonitorBus,
    ) {}

    addCron(def: CronTriggerDef): this {
        this.cronDefs.push(def);
        return this;
    }

    addWebhook(def: WebhookTriggerDef): this {
        // Without a secret anyone who reaches the route makes the agent run a prompt: that has to be said, not forgotten.
        if (!def.secret && !def.allowUnsigned) {
            throw new Error(`Webhook "${def.name}" has no secret. Set \`secret\` to verify X-Hub-Signature-256, or \`allowUnsigned: true\` to accept unsigned requests.`);
        }
        this.webhookDefs.push(def);
        return this;
    }

    /**
     * Whether a request is for one of the webhook routes. Those are authenticated by their HMAC signature, not by the server's
     * `auth` hook (a sender like GitHub has no JWT), and they come from wherever the sender is, not from loopback.
     */
    isWebhookRoute(method: string, url: string): boolean {
        const path = url.split('?')[0];
        return this.webhookDefs.some(d => d.path === path && (d.method ?? 'POST').toUpperCase() === method.toUpperCase());
    }

    addQueue(def: QueueTriggerDef): this {
        this.queueDefs.push(def);
        return this;
    }

    // ── Fastify integration ───────────────────────────────────────────────────

    /** Register webhook routes on a Fastify instance. Called by AgentServer. */
    registerRoutes(app: FastifyInstance): void {
        // Senders (GitHub and others) sign the EXACT bytes of the body. Re-serializing the parsed
        // body changes whitespace and key order and breaks the signature, so keep the raw bytes.
        if (this.webhookDefs.some(d => d.secret) && typeof app.addContentTypeParser === 'function') {
            try {
                app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
                    (req as FastifyRequest & { rawBody?: Buffer }).rawBody = body as Buffer;
                    const text = (body as Buffer).toString('utf8');
                    if (text.length === 0) {
                        done(Object.assign(new Error("Body cannot be empty when content-type is set to 'application/json'"), { statusCode: 400 }), undefined);
                        return;
                    }
                    try {
                        // The reviver drops "__proto__" keys, as Fastify's own parser refuses them.
                        done(null, JSON.parse(text, (k, v) => (k === '__proto__' ? undefined : v)));
                    } catch (err) {
                        done(Object.assign(err as Error, { statusCode: 400 }), undefined);
                    }
                });
            } catch {
                // The host already installed its own JSON parser: signatures fall back to the re-serialized body.
            }
        }

        for (const def of this.webhookDefs) {
            const method = (def.method ?? 'POST').toLowerCase() as 'get' | 'post' | 'put';
            app[method](def.path, async (req: FastifyRequest, reply: FastifyReply) => {
                if (def.secret) {
                    const sig = (req.headers['x-hub-signature-256'] ?? '') as string;
                    const rawBody = (req as FastifyRequest & { rawBody?: Buffer }).rawBody ?? JSON.stringify(req.body) ?? '';
                    if (!verifyHmac(rawBody, sig, def.secret)) {
                        return reply.code(401).send({ error: 'Invalid webhook signature' });
                    }
                }
                // Fire async — respond immediately so the caller doesn't time out
                void this.fire(def, req.body).catch(err =>
                    def.onError?.(err instanceof Error ? err : new Error(String(err)), def.name),
                );
                return reply.code(202).send({ queued: true, trigger: def.name });
            });
        }
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    start(): void {
        if (this.started) return;
        this.started = true;
        this.startCrons();
        this.startQueues();
    }

    async close(): Promise<void> {
        for (const task of this.cronTasks) {
            try { task.stop(); } catch { /* already stopped */ }
        }
        this.cronTasks = [];

        await Promise.allSettled(
            this.queueWorkers.map(w => (w.close() as Promise<void>).catch(() => undefined)),
        );
        this.queueWorkers = [];

        this.started = false;
    }

    // ── Internal ──────────────────────────────────────────────────────────────

    private startCrons(): void {
        let nodeCron: typeof import('node-cron') | null = null;
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            nodeCron = require('node-cron') as typeof import('node-cron');
        } catch {
            if (this.cronDefs.length > 0) {
                console.warn('[TriggerBus] node-cron not found — cron triggers disabled. Run: npm i node-cron');
            }
            return;
        }

        for (const def of this.cronDefs) {
            if (!nodeCron.validate(def.schedule)) {
                console.error(`[TriggerBus] Invalid cron schedule for "${def.name}": ${def.schedule}`);
                continue;
            }
            const task = nodeCron.schedule(def.schedule, () => {
                void this.fire(def).catch(err =>
                    def.onError?.(err instanceof Error ? err : new Error(String(err)), def.name),
                );
            });

            this.cronTasks.push(task);

            if (def.runOnStart) {
                void this.fire(def).catch(err =>
                    def.onError?.(err instanceof Error ? err : new Error(String(err)), def.name),
                );
            }
        }
    }

    private startQueues(): void {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let BullMQ: typeof import('bullmq') | null = null;
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            BullMQ = require('bullmq') as typeof import('bullmq');
        } catch {
            if (this.queueDefs.length > 0) {
                console.warn('[TriggerBus] bullmq not found — queue triggers disabled. Run: npm i bullmq');
            }
            return;
        }

        for (const def of this.queueDefs) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const worker = new BullMQ.Worker(
                def.queueName,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                async (job: any) => {
                    try {
                        await this.fire(def, job.data);
                    } catch (err) {
                        await def.onError?.(
                            err instanceof Error ? err : new Error(String(err)),
                            def.name,
                        );
                        throw err;  // Rethrow so BullMQ marks the job as failed
                    }
                },
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                { connection: def.connection as any, concurrency: def.concurrency ?? 1 },
            );
            this.queueWorkers.push(worker);
            console.info(
                `[TriggerBus] Queue worker "${def.name}" listening on "${def.queueName}" ` +
                `(concurrency: ${def.concurrency ?? 1})`,
            );
        }
    }

    private async fire(def: TriggerDefinition, payload?: unknown): Promise<void> {
        const sessionId = `trigger-${randomUUID()}`;
        const firedAt   = new Date();
        const startMs   = Date.now();

        const transport = new HeadlessTransport();

        // Fan out to MonitorBus so the kanban shows autonomous runs
        if (this.monitorBus) {
            const bus = this.monitorBus;
            const origEmit = transport.emit.bind(transport);
            transport.emit = (event: AgentEvent) => {
                origEmit(event);
                bus.broadcast(sessionId, event);
            };
            bus.notifySessionOpen(sessionId);
        }

        try {
            const engine = this.engineFactory(sessionId, transport);
            // Each firing starts from an empty conversation: an engine that keeps its history on disk (`historyPath`)
            // would otherwise hand it what earlier firings said.
            engine.clearHistory();
            const prompt  = await def.buildPrompt(payload);

            const run = await engine.run(prompt);
            // engine.run() does not throw when the run fails: it says so in the result. A failed run is not a completed one.
            if (run.errors.length > 0) throw new Error(run.errors[0]);
            if (run.budgetExceeded && run.aborted) throw new Error('The run was stopped: it went over its cost budget.');
            if (run.aborted) throw new Error('The run was stopped before it finished.');

            const result: TriggerResult = {
                sessionId,
                triggerName: def.name,
                firedAt,
                durationMs:  Date.now() - startMs,
                // The final answer, as the output guardrails left it; the transport's tokens may still carry what they redacted.
                output:      run.text,
                events:      transport.getEvents(),
                budgetExceeded: run.budgetExceeded,
                aborted:     run.aborted,
                errors:      run.errors,
            };

            await def.onComplete?.(result);
        } finally {
            this.monitorBus?.notifySessionClose(sessionId);
            transport.close();
        }
    }
}

// ── HMAC helper ───────────────────────────────────────────────────────────────

function verifyHmac(body: string | Buffer, signature: string, secret: string): boolean {
    if (!signature) return false;
    const expected = `sha256=${crypto
        .createHmac('sha256', secret)
        .update(body)
        .digest('hex')}`;
    try {
        return crypto.timingSafeEqual(
            Buffer.from(signature, 'utf8'),
            Buffer.from(expected, 'utf8'),
        );
    } catch {
        return false;
    }
}
