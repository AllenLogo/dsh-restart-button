import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
export const name = 'dsh-restart-button';
/** Both services are resolved lazily through ctx.inject below. */
export const inject = [];
export const CHANNEL = '/_dsh-restart-button';
const BOOT_ID = `${process.pid}-${Date.now()}`;
/** Request bodies here are two-field commands; anything larger is rejected. */
const MAX_BODY_BYTES = 64 * 1024;
const JSON_CONTENT_TYPE = 'application/json';
/** Narrow one `requestRejection` answer to a status; anything else admitted. */
function rejectionOf(answer) {
    return answer === 401 || answer === 403 || answer === 503 ? answer : undefined;
}
/**
 * Apply the fence for a host that called this route as `(req, res)`.
 *
 * Two generations of the Connection service are reachable here, and the one
 * this plugin was originally written against (`requestRejection`) is gone from
 * 0.3.0 — calling it blind is what broke this route on the 0.3 upgrade. Probe
 * both, newest first, and refuse when neither exists: this channel restarts
 * the host, so an unverifiable caller is an assembly failure, not a guest.
 * @param connection - the Connection service, structurally typed.
 * @param request - the raw Node request.
 * @returns the status to refuse with, or undefined when the request may run.
 */
function legacyAdmission(connection, request) {
    const requestRejection = connection?.requestRejection;
    if (typeof requestRejection === 'function') {
        return rejectionOf(requestRejection.call(connection, request));
    }
    const admit = connection?.admit;
    if (typeof admit === 'function') {
        const answer = admit.call(connection, request);
        // `admit` answers `{ peer }` or `{ rejection }`; no answer at all means a
        // service still initializing or already disposed — never an admission.
        if (answer === undefined || answer === null)
            return 503;
        const rejection = rejectionOf(answer.rejection);
        if (rejection !== undefined)
            return rejection;
        return answer.peer === undefined ? 403 : undefined;
    }
    return 503;
}
/** Whether the host is supervised (systemd sets both markers on its services). */
function supervised(env = process.env) {
    return (env.INVOCATION_ID ?? '') !== '' || (env.JOURNAL_STREAM ?? '') !== '';
}
/** Port the web server serves on, read off DSH_WEB_URL when available. */
function servingPort() {
    const url = process.env.DSH_WEB_URL;
    if (typeof url === 'string') {
        try {
            const port = Number(new URL(url).port);
            if (Number.isInteger(port) && port > 0 && port < 65536)
                return port;
        }
        catch {
            /* fall through */
        }
    }
    return 3080;
}
/**
 * Supervised restart: hand this process the very same SIGTERM a
 * `systemctl --user restart dsh-web` would send, then let the supervisor
 * bring the host back.
 *
 * `process.exit(0)` — what this used to do — is NOT graceful. It returns
 * from the event loop on the spot, so the launcher's shutdown controller
 * (`createProcessShutdown`, installed by dsh's profile boot) never reaches
 * its `dispose()` step. That step is the whole teardown: it disposes the
 * plugin tree, which is where the projection-cache checkpoints are taken at
 * the live-to-cold moment and the open session logs get their final flush.
 * The controller bounds it at PROCESS_SHUTDOWN_TIMEOUT_MS (5s) and then
 * force-exits, so asking for it costs at most five extra seconds.
 *
 * Two things are observable when it is skipped, both seen on this host on
 * 2026-09-16 22:02: the journal shows no `Stopping ...` line, only systemd's
 * `Scheduled restart job, restart counter is at 1` (the signature of a main
 * process that exited by itself), and the next boot re-folds session
 * projections that a graceful stop would have checkpointed — 49 of 106
 * records / 98MB of session logs on that occasion.
 *
 * A host with no SIGTERM handler is not a regression: the default action for
 * SIGTERM terminates the process exactly as `process.exit(0)` did.
 */
function scheduleExit(delayMs) {
    setTimeout(() => {
        // Written to stderr so `journalctl --user -u dsh-web` answers "did this
        // restart take the graceful path?" after the fact.
        process.stderr.write(`[dsh-restart-button] graceful restart: SIGTERM -> pid ${process.pid}\n`);
        process.kill(process.pid, 'SIGTERM');
    }, delayMs);
    return { pid: process.pid, delayMs, signal: 'SIGTERM' };
}
/** Source of the detached helper that relaunches the host (supervisor-less). */
function helperSource(logOut, logErr, port, extraMs) {
    const file = JSON.stringify(process.execPath);
    const args = JSON.stringify([...process.execArgv, ...process.argv.slice(2)]);
    const cwd = JSON.stringify(process.cwd());
    return [
        "const { spawn } = require('node:child_process')",
        "const fs = require('node:fs')",
        "const net = require('node:net')",
        `const file = ${file}`,
        `const args = ${args}`,
        `const cwd = ${cwd}`,
        `const logOut = ${JSON.stringify(logOut)}`,
        `const logErr = ${JSON.stringify(logErr)}`,
        `const port = ${JSON.stringify(port)}`,
        `const extraMs = ${JSON.stringify(extraMs)}`,
        'const sleep = (ms) => new Promise((r) => setTimeout(r, ms))',
        'const note = (line) => { try { fs.appendFileSync(logErr, `[dsh-restart-button] ${line}\\n`) } catch {} }',
        'const listening = () => new Promise((resolve) => {',
        '  const probe = net.connect({ host: "127.0.0.1", port })',
        '  const done = (value) => { probe.destroy(); resolve(value) }',
        '  probe.on("connect", () => done(true))',
        '  probe.on("error", () => done(false))',
        '  setTimeout(() => done(false), 500)',
        '})',
        'const main = async () => {',
        '  if (port) {',
        '    const until = Date.now() + 30000',
        '    while (Date.now() < until && await listening()) await sleep(250)',
        '    await sleep(300)',
        '  } else {',
        '    await sleep(extraMs)',
        '  }',
        '  let child',
        '  try {',
        '    const out = fs.openSync(logOut, "a")',
        '    const err = fs.openSync(logErr, "a")',
        '    child = spawn(file, args, { cwd, detached: true, stdio: ["ignore", out, err], env: process.env })',
        '    child.on("error", (error) => note(`could not start the replacement: ${error?.message ?? String(error)}`))',
        '    child.unref()',
        '  } catch (error) {',
        '    note(`could not start the replacement: ${error instanceof Error ? error.message : String(error)}`)',
        '    return',
        '  }',
        '  if (port) {',
        '    const upBy = Date.now() + 20000',
        '    while (Date.now() < upBy && !(await listening())) await sleep(500)',
        '    if (!(await listening())) note(`the replacement did not bind port ${port} within 20s`)',
        '  }',
        '}',
        'main()',
    ].join('\n');
}
/** Supervisor-less restart: detached helper, then SIGTERM this process. */
function scheduleHelper(delayMs, port) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const logOut = join(tmpdir(), `dsh-restart-button-${stamp}.out.log`);
    const logErr = join(tmpdir(), `dsh-restart-button-${stamp}.err.log`);
    const helper = spawn(process.execPath, ['-e', helperSource(logOut, logErr, port, delayMs + 800)], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
    });
    helper.unref();
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), delayMs);
    return { helperPid: helper.pid ?? 0, logOut, logErr };
}
/**
 * Channel-relative endpoint on the mounted prefix, mirroring the Connection
 * route grammar: one or more non-empty, non-dot segments.
 * @param pathname - request pathname.
 * @returns endpoint, or undefined when the path is not below the channel.
 */
function endpointOf(pathname) {
    if (!pathname.startsWith(`${CHANNEL}/`))
        return undefined;
    const endpoint = pathname.slice(CHANNEL.length + 1);
    const segments = endpoint.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
        return undefined;
    if (segments.some((segment) => !/^[A-Za-z0-9_$.-]+$/.test(segment)))
        return undefined;
    return endpoint;
}
/** Write one JSON envelope response. */
function respond(res, status, body) {
    res.writeHead(status, { 'content-type': JSON_CONTENT_TYPE, 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
}
/** Read a bounded JSON request body. */
async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const buffer = chunk;
        size += buffer.length;
        if (size > MAX_BODY_BYTES)
            throw new Error('request body too large');
        chunks.push(buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
/**
 * Serve one decoded request through the endpoint handler, answering in the
 * Connection envelope so the browser half stays transport-agnostic.
 */
async function serveEndpoint(req, res, handler) {
    const endpoint = endpointOf(new URL(req.url ?? '/', 'http://dsh.invalid').pathname);
    if (req.method !== 'POST' || endpoint === undefined) {
        res.writeHead(404);
        res.end('not found');
        return;
    }
    if ((req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() !== JSON_CONTENT_TYPE) {
        res.writeHead(415);
        res.end('content type must be application/json');
        return;
    }
    let body;
    try {
        body = await readJson(req);
    }
    catch {
        res.writeHead(400);
        res.end('body is not JSON');
        return;
    }
    const envelope = body;
    if (typeof envelope !== 'object' ||
        envelope === null ||
        envelope.type !== 'client-request' ||
        typeof envelope.rpcId !== 'string' ||
        typeof envelope.method !== 'string') {
        respond(res, 200, {
            type: 'server-response',
            rpcId: 'invalid-request',
            result: {
                ok: false,
                error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: {} },
            },
        });
        return;
    }
    if (envelope.method !== endpoint) {
        respond(res, 200, {
            type: 'server-response',
            rpcId: envelope.rpcId,
            result: {
                ok: false,
                error: {
                    code: 'gateway/bad-request',
                    message: `method ${JSON.stringify(envelope.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
                    details: {},
                },
            },
        });
        return;
    }
    try {
        const result = await handler(endpoint, envelope.payload);
        respond(res, 200, { type: 'server-response', rpcId: envelope.rpcId, result });
    }
    catch (error) {
        res.writeHead(500);
        res.end(`handler failure: ${String(error)}`);
    }
}
export function apply(ctx) {
    ctx.inject(['connection', 'webServer'], (hostCtx) => {
        const host = hostCtx;
        hostCtx.effect(() => {
            const handler = (endpoint, payload) => {
                if (endpoint === 'status') {
                    return Promise.resolve({ ok: true, value: { boot: BOOT_ID } });
                }
                if (endpoint !== 'restart') {
                    return Promise.resolve({
                        ok: false,
                        error: { code: 'bad-request', message: `unknown endpoint: ${endpoint}`, details: {} },
                    });
                }
                const delayMs = typeof payload?.delayMs === 'number'
                    ? payload.delayMs
                    : 1500;
                const result = supervised() ? scheduleExit(delayMs) : scheduleHelper(delayMs, servingPort());
                return Promise.resolve({ ok: true, value: { boot: BOOT_ID, ...result } });
            };
            const route = {
                kind: 'prefix',
                path: CHANNEL,
                handler: async (req, res, peer) => {
                    // Same fence as the shared `/api` route — trusted Host/Origin
                    // authority plus the browser session cookie — but applied by
                    // whoever owns it on this host. From 0.2.3 the WebServer resolves
                    // the route's `auth` policy (default `required`) itself and hands
                    // the admitted Peer here, so a request arriving with one was
                    // already fenced before a single request byte was decoded.
                    if (peer === undefined) {
                        const rejection = legacyAdmission(host.connection, req);
                        if (rejection !== undefined) {
                            res.writeHead(rejection);
                            res.end(rejection === 401
                                ? 'unauthorized'
                                : rejection === 503
                                    ? 'authentication unavailable'
                                    : 'forbidden');
                            return;
                        }
                    }
                    await serveEndpoint(req, res, handler);
                },
            };
            const unregister = host.webServer.register(route);
            return () => {
                unregister();
            };
        }, 'dsh-restart-button: rpc channel');
    });
}
//# sourceMappingURL=index.js.map