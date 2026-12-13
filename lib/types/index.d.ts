/**
 * dsh-restart-button — host half.
 *
 * Serves one fenced HTTP channel (`/_dsh-restart-button`, prefix-mounted on the
 * web server) with two endpoints:
 *   - `status`  → `{ ok: true, value: { boot } }` (the boot id changes after a
 *     restart; the row polls it to know when the replacement host is up)
 *   - `restart` → `{ ok: true, value: { boot, ... } }` then restarts the host
 *
 * Transport is the Connection unary-RPC envelope the browser half already
 * speaks: `{ type: 'client-request', rpcId, method, payload }` answered with
 * `{ type: 'server-response', rpcId, result }`, where `result` is the
 * `{ ok, value }` / `{ ok: false, error }` pair validated on the client.
 *
 * Why this half mounts the route itself instead of calling
 * `ctx.connection.rpc.handle(channel, handler)`:
 * on 0.1.5 that registry registers through `owner.webServer.register(...)`,
 * where `owner` is the Connection *service's own* context — the one whose
 * inject map holds only `credentials`. Service access is inject-gated, so the
 * call throws `cannot get property "webServer" without inject`; inside the
 * `ctx.inject()` child fiber this plugin needs (it must wait for `connection`)
 * that throw only fails the child fiber, leaving the plugin entry `active`
 * while the channel is silently absent. Passing `webServer` in the caller's
 * inject list does not help: the gated context is the service's, not the
 * caller's. A `webServer` route owned by this plugin is therefore the
 * arrangement.
 *
 * Who applies the Host/Origin fence and the browser credential on that route
 * changed under us, so the handler asks the host rather than assuming:
 *   - DSH 0.2.3+ resolves the route's `auth` policy (default: `required`)
 *     inside WebServer and passes the admitted Peer as the handler's third
 *     argument. A handler that receives one is already past the fence.
 *   - Older hosts call `(req, res)` and leave the fence to the plugin, which
 *     reaches it through `connection.requestRejection(req)` (up to
 *     0.2.2-rc.5) or `connection.admit(req)` (0.2.3+). See `legacyAdmission`.
 *
 * 0.3.0-rc.1 deleted `requestRejection` outright (upgrade guide
 * `v0.2.2-rc.2/connection-page-peer`), and this route called it
 * unconditionally: every request threw `TypeError: requestRejection is not a
 * function`, which WebServer's per-request guard turned into a bare HTTP 400
 * with no journal line, so the row read "restart failed" while nothing at all
 * had been logged. The `typeof` probe in `legacyAdmission` is what keeps that
 * from coming back on the next host.
 *
 * Re-verified on DSH 0.3.0-rc.1: `ctx.connection.rpc.handle()` still mounts
 * nothing from a plugin (the service-scoped `webServer` read fails the child
 * fiber silently), so this hand-rolled route remains the arrangement.
 *
 * Restart semantics:
 *   - Under a supervisor (systemd sets INVOCATION_ID/JOURNAL_STREAM): SIGTERM
 *     to self, then let the supervisor relaunch (this host: the dsh-web
 *     systemd user unit, Restart=always, RestartSec=5). SIGTERM is what
 *     `systemctl --user restart dsh-web` sends, and it is what runs the
 *     launcher's graceful teardown — see `scheduleExit`. Never spawn a
 *     detached replacement here — it races the supervisor for the port and
 *     escapes its supervision.
 *   - Without a supervisor (bare terminal / `pnpm dev`): detached node helper
 *     waits for the port to free, then spawns the same invocation (pattern
 *     ported from dshmarket/lib/restart.js).
 *
 * Sessions are persisted per-event under ~/.dsh/sessions; a restart does not
 * lose them. A running turn is interrupted, and in-flight approval questions
 * do not survive (stated in the row's UI copy).
 */
import type { Context } from '@deepseek-ai/cordis';
export declare const name = "dsh-restart-button";
/** Both services are resolved lazily through ctx.inject below. */
export declare const inject: string[];
export declare const CHANNEL = "/_dsh-restart-button";
export declare function apply(ctx: Context): void;
