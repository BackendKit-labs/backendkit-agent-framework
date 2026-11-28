import http from 'http';
import crypto from 'crypto';

/**
 * Handles a webhook. Returning exactly `false` (synchronously) refuses it for now: the sender gets 503 with Retry-After and can
 * send it again. Anything else accepts it (202) and the work goes on in the background.
 */
type WebhookHandler = (body: unknown, headers: Record<string, string>) => unknown;

interface Route {
    path: string;
    secret?: string;
    handler: WebhookHandler;
}

const DEFAULT_MAX_BODY_BYTES = 1 * 1024 * 1024; // 1 MB

/**
 * Lightweight HTTP server that routes POST requests to registered webhook handlers.
 * Supports GitHub-style HMAC-SHA256 signature verification.
 */
export class WebhookServer {
    private readonly routes: Route[] = [];
    private server: http.Server | null = null;
    private readonly maxBodyBytes: number;

    private readonly host: string | undefined;

    /** `host`: the address to listen on. Default: every interface (what a public webhook needs); pass '127.0.0.1' behind a proxy. */
    constructor(private readonly port: number, opts?: { maxBodyBytes?: number; host?: string }) {
        this.maxBodyBytes = opts?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
        this.host = opts?.host;
    }

    /**
     * Registers a handler. A route needs a `secret`: without one anyone who reaches the port can make the agent
     * run a prompt. Pass `allowUnsigned: true` only for a port that is not reachable by untrusted callers.
     */
    register(path: string, handler: WebhookHandler, secret?: string, opts?: { allowUnsigned?: boolean }): void {
        if (!secret && !opts?.allowUnsigned) {
            throw new Error(
                `Webhook "${path}" has no secret. Set \`secret\` to verify X-Hub-Signature-256, or \`allowUnsigned: true\` to accept unsigned requests.`,
            );
        }
        this.routes.push({ path, secret, handler });
    }

    start(): Promise<void> {
        return new Promise((resolve, reject) => {
            this.server = http.createServer((req, res) => {
                this.handleRequest(req, res).catch(err => {
                    if (!res.headersSent) {
                        const status = (err as { code?: number }).code === 413 ? 413 : 500;
                        res.writeHead(status);
                        res.end(status === 413 ? 'Payload Too Large' : 'Internal Server Error');
                    }
                    if ((err as { code?: number }).code !== 413) {
                        console.error('[WebhookServer]', err);
                    }
                });
            });
            this.server.once('error', reject);
            if (this.host) this.server.listen(this.port, this.host, () => resolve());
            else this.server.listen(this.port, () => resolve());
        });
    }

    stop(): Promise<void> {
        return new Promise((resolve, reject) => {
            if (!this.server) { resolve(); return; }
            const server = this.server;
            this.server = null;
            server.close(err => err ? reject(err) : resolve());
            server.closeAllConnections?.();     // keep-alive sockets would hold close() open
        });
    }

    // ── Private ────────────────────────────────────────────────────────────────

    private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (req.method !== 'POST') {
            res.writeHead(405);
            res.end('Method Not Allowed');
            return;
        }

        const route = this.routes.find(r => r.path === (req.url ?? '').split('?')[0]);
        if (!route) {
            res.writeHead(404);
            res.end('Not Found');
            return;
        }

        const rawBody = await this.readBody(req);
        const headers = this.normalizeHeaders(req.headers);

        if (route.secret) {
            const sig = headers['x-hub-signature-256'];
            if (!sig || !this.verifySignature(route.secret, rawBody, sig)) {
                res.writeHead(401);
                res.end('Unauthorized');
                return;
            }
        }

        let body: unknown;
        try { body = JSON.parse(rawBody); } catch { body = rawBody; }

        // The handler says at once whether it takes the event; the work itself goes on after the answer. 202 used to go
        // out first, so an event dropped because the agent was busy looked delivered and was never sent again (audit D-11).
        // A handler that throws, or an async one that rejects, must not take the process down.
        let accepted: unknown;
        try {
            accepted = route.handler(body, headers);
            if (accepted instanceof Promise) accepted.catch(err => console.error('[WebhookServer] handler failed:', err));
        } catch (err) {
            console.error('[WebhookServer] handler failed:', err);
            res.writeHead(500);
            res.end('Handler failed');
            return;
        }
        if (accepted === false) {
            res.writeHead(503, { 'Retry-After': '30' });
            res.end('Busy: send it again later');
            return;
        }
        res.writeHead(202);
        res.end('Accepted');
    }

    private readBody(req: http.IncomingMessage): Promise<string> {
        return new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            req.on('data', (chunk: Buffer) => {
                totalBytes += chunk.length;
                if (totalBytes > this.maxBodyBytes) {
                    req.destroy();
                    reject(Object.assign(new Error('Request body too large'), { code: 413 }));
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
            req.on('error', reject);
        });
    }

    private normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw)) {
            if (typeof v === 'string') out[k] = v;
            else if (Array.isArray(v)) out[k] = v.join(', ');
        }
        return out;
    }

    private verifySignature(secret: string, body: string, signature: string): boolean {
        const expected = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
        try {
            return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
        } catch {
            return false;
        }
    }
}
