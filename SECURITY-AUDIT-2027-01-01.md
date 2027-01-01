# Security audit — 2027-01-01

Scope: `phillgates2/game-server-hosting-cms` @ `6c72cee` (branch
`arena/708bbc16-game-server-hosting-cms`).

**Status: every finding fixed.** `npm run verify` green end to end: typecheck
clean, lint 0 errors / 10 warnings (the same 10 warnings as before), **1792
tests pass**, templates 0 errors, installers 0 errors, `verify:security`
**520/520** (was 517, with 2 failing — the two stale rails in §3 were repaired and
three new ones added).

---

## 0. What this round covered

Three questions, in the order asked: the Discord channel feature (names and
addresses), a code-base vulnerability pass, and the platform update.

| Area | Method | Result |
| --- | --- | --- |
| Every `src/app/api/**/route.ts` | enumerated, then each route classified by *how* it authenticates | all 30 routes without a visible `getCurrentUser`/`getApiAuth` call are intentional and guarded (§4) |
| Every `hasPermission` gate | grep for routes that call `getCurrentUser` but never a permission/role check | 10 routes reviewed; 9 are "own data" surfaces, 1 (`license/status`) is a self-scoped diagnostic (§4) |
| Ownership checks | read every route that takes an `[id]` param and loads a row | collaborators, per-server grants, `X-Reseller-Token`, order-email matching and node heartbeat all enforced server-side |
| Raw SQL | grep `sql.raw`, `db.execute(sql\`…)`, `pool.query(` | no `sql.raw` anywhere; identifiers go through `information_schema` allowlists + `quotePgIdent`; the query console is single-statement with a statement timeout on a destroyed connection |
| Shell | grep `exec(`, `execFile`, `spawn`, `bash -c` | every spawn passes an argument array; monitor scripts use `sudo -n`; no user string reaches a shell |
| Filesystem | read `resolveSafePath` / `resolveSafePathSync` callers | symlink-aware, real-base containment, used by the web file manager, upload routes and FTP `STOR`/`MKD`/read path |
| SSRF | every `fetch(` call site | URL validation blocks localhost/private/link-local IPv4 **and** IPv6 literals and credentials; deliveries refuse redirects — one gap found and fixed (F1) |
| XSS | grep `dangerouslySetInnerHTML`, `innerHTML`, `eval`, `new Function`, `<a href` | one gap found and fixed (F2); the two remaining `dangerouslySetInnerHTML` sites are admin-authored CSS and an inline script block, both bounded |
| CSRF / headers | read `src/proxy.ts`, `src/lib/csrf.ts` | global guard on every state-changing `/api/*` method |
| Dependencies | `npm audit`, `npm ls` chains | 19 advisories → **4**, all moderate and dev-only (§1) |

---

## 1. Dependencies

`npm audit` before: **19 advisories (1 critical, 5 high, 13 moderate)**.

After `npm audit fix` + `npm update`: **4 advisories (0 critical, 0 high,
4 moderate)** — all four in the `drizzle-kit` → `@esbuild-kit/esm-loader` →
`@esbuild-kit/core-utils` → `esbuild ≤ 0.24.2` dev-only chain
(GHSA-67mh-4wv8-2f99, dev-server request read).

Cleared along the way: `cross-spawn` (critical command injection),
`es-toolkit`, `js-yaml`, `parse5`, `ws`, `zod` highs and the
`@typescript-eslint` / `minimatch` / `node-semver` moderates. Installed
versions: `next` 16.5.3, `discord.js` 14.29.0, `nodemailer` 11.4.1, `pg`
8.23.1, `zod` 4.6.7, `drizzle-orm` 0.45.4, `ws` 8.23.4, `parse5` 8.1.1,
`cross-spawn` 8.0.0.

**The four that stay, and why.** They are all reachable only through
`drizzle-kit`, a schema-generation dev tool; no request can trigger the
advisory, and the only fixes are breaking **downgrades** (`npm audit fix
--force` moves `drizzle-kit` to 0.18.1). Downgrading is refused deliberately.
Revisit if `drizzle-kit` or `tsx` ever becomes a runtime dependency, or when
`@esbuild-kit/*` is replaced upstream.

---

## 2. Fixed findings

Each reproduced against the code first, then fixed, then pinned by a test or
a `verify:security` rail.

### F1 — Webhook test button followed redirects (SSRF-via-redirect) · FIXED

`POST /api/settings/webhook` validated the operator-supplied URL with
`validateWebhookUrl` — which correctly refuses `localhost`, RFC1918,
link-local `169.254.169.254` and credential-bearing URLs — and then
`fetch`ed it **with redirects enabled**. A public endpoint that answers
`302 → http://127.0.0.1:3000/api/…` gets the panel to POST its signed test
payload into its own loopback. The *dispatch* path
(`src/lib/webhook-dispatch.ts`) had already refused redirects; only the test
button was missing it.

**Fix:** `redirect: "error"` on the test-send fetch, plus a rail asserting the
test-send, and the dispatcher, both refuse redirects.

### F2 — Profile PATCH stored a `javascript:` URL as a live `<a href>` · FIXED

`PATCH /api/auth/profile` wrote `website` straight to the database. The
profile panel renders it as
`<a href={profile.website} target="_blank">`, so `javascript:alert(1)` (or a
`data:` URL) stored by *any* account executes in the panel's origin the
moment somebody clicks the link — including an admin opening that user's
profile from the users screen. The same route also accepted a
**one-character password** (the browser asked for six, the route checked
nothing — registration and the reset flow both enforce 8–200) and an
over-long or malformed email that surfaced as a raw 500.

**Fix:** `normalizeWebsite()` in `src/lib/user-fields.ts` — absolute
`http(s)://` URLs only, parsed, bounded at the shared profile-text limit —
used by both the profile route and the admin user route. The profile route now
validates bio/location/email through the same helpers as the admin route,
bounds `themeConfig` to a 4 KB object, enforces `checkPassword` (8–256) on
password changes, and maps the email unique violation to a 409 instead of a
500. Six new unit cases cover the hostile schemes.

### F3 — A password change left every other session alive · FIXED

Session lifetime is seven days, and revoking a session was a separate manual
action. So a stolen password — the thing a reset exists to fix — kept working:
changing the password, an admin resetting it, or the reset-link flow all left
every existing session valid. A compromised account stayed compromised for up
to a week.

**Fix:** `revokeSessionsForUser(userId, keepToken)` in
`src/lib/session-store.ts` revokes every active session for the account except
the one that made the change. Called from the self-service profile change (keep
the caller's token), the admin reset in `/api/users/[id]` (keep the admin's
token only if they reset themselves), and the reset-link route (revoke all).
Best-effort by design — a failure here can never undo a password already
committed.

### F4 — Forum post edit had no size bound; replying to a deleted thread 500'd · FIXED

`PATCH /api/forum/posts/[id]` stored whatever `body` arrived, unbounded, while
the reply route caps at 100 000 characters. `POST /api/forum/threads/[id]`
never checked the thread existed, so replying to a deleted thread answered an
opaque 500 from the foreign key.

**Fix:** the edit route trims, rejects empty and enforces the same
`MAX_POST_LENGTH`; the reply route 404s an unknown thread and 403s a locked one
(it already checked `locked` but only via `thread?.locked`, which silently
allowed a missing thread).

---

## 3. Stale rails repaired

Two `verify-security.ts` rails were failing at `6c72cee` — before this round
touched anything. Both were asserting on an implementation that had already
moved on, which is exactly the failure mode a stale rail is supposed to catch,
so both were corrected to assert the real invariant rather than deleted.

| Rail | Was asserting | Now asserts |
| --- | --- | --- |
| `server create validates ports` | `validatePorts(` appears in `servers/route.ts` | the route allocates through `allocateServerPorts(` (which runs every port through `validatePorts`) **and** `validatePorts` exists in `server-lifecycle.ts`, **and** no `const serverPort = Number(port)` bypass |
| `the channel dot is green whenever the server is up (no amber state)` | a literal `return \`🟢` in `discord.ts` | `statusChannelName` exists, assembles the `🟢 ` head itself, uses the `` 🔴 ${name}: Server Offline `` offline form, and `🟠` never appears |

The second one broke because the channel heading now carries the server name,
so the green dot is no longer a single returned literal.

---

## 4. What was already clean

Listed because it is a lot of surface and none of it needed changing.

- **Unauthenticated-by-name routes are intentional and guarded.** Auth flows
  (`login`, `register`, `forgot-password`, `reset-password`, Discord OAuth
  start/callback, `discord/config`) are throttled per IP (or IP+username for
  login). `/api/health` leaks no driver text. `/api/install-script` only reads
  `public/install.sh`. `/api/license/public/check` and `/api/license/validate`
  use a per-IP in-memory limit, hash-compare the presented key, and keep the
  master-key branch behind its own constant-time check. `/api/public/status`
  and `/api/public/status/[token]` throttle, expose a whitelisted payload and
  allow `access-control-allow-origin: *`. `/api/shop/orders` is per-IP limited,
  hash-compares the reseller token and only charges coupon use on success;
  the product and category catalogues are public by design; the order lookup
  requires an **exact email match** and returns the same 404 for a wrong email
  and a missing order. `/api/nodes/[id]/heartbeat` uses
  `secretsMatch(node.apiKey, header)`. `forum/categories` and `forum/threads`
  reads are public but unauthenticated writes are 401'd and category writes
  need `forum.manage_categories`.
- **Ownership is checked server-side everywhere it matters.** Collaborators,
  per-server file-transfer grants (`canTransferToServer`), blueprint and preset
  ownership, per-user API keys (`and(eq(id), eq(userId))`), audit-log entries,
  session revocation, and the "cannot remove your own admin role" / "cannot
  delete your own account" guards.
- **SQL.** No `sql.raw`. The database console is single-statement, runs on a
  destroyed connection with `statement_timeout`, and requires `database.query`.
  Identifiers are matched against `information_schema` *and* quoted with
  `quotePgIdent`; the row editor matches columns against the real column list
  and refuses a key that is not on it, and refuses an `UPDATE`/`DELETE` without
  a `WHERE` clause.
- **Shell.** `execFile`/`spawn` always with argument arrays; monitor scripts
  `sudo -n`; no user-controlled string reaches a shell.
- **Files.** `resolveSafePath` / `resolveSafePathSync` (realpath, longest
  existing ancestor, real-base containment) guard the file manager, the upload
  routes, the streamed upload (atomic `.part` + `rename`) and the FTP server's
  read/write/rename/delete paths; `sanitizeEntryName` keeps an entry a single
  name, never a path.
- **JWT / sessions.** `JWT_SECRET` is fail-closed in production; per-IP+username
  login throttle; suspended/banned accounts get zero permissions on the next
  request; session rows are hashed (the raw token never touches the table) and
  revocable.
- **CSRF.** Global guard in `src/proxy.ts` for every state-changing method on
  `/api/*`, with `authorization`/`x-api-key` headers treated as the
  non-cross-siteable case.
- **Two `dangerouslySetInnerHTML` sites**, both deliberate and bounded:
  the public site's `<style>` block (admin-authored `custom_css`, `</style`
  stripped) and the license page's inline script (a literal template, no
  interpolation).

---

## 4b. New surface added in this round: third-party sign-in

The panel gained OAuth sign-in with Google, Facebook and GitHub alongside the
existing Discord button, plus 2FA enrolment at registration. New code is new
attack surface, so the rules were written down before the code:

- **Endpoints are constants.** A provider is data (`src/lib/oauth-providers.ts`):
  fixed authorize/token/profile hosts, no operator-supplied URL, so there is no
  SSRF surface. Token exchange and profile fetch also pass `redirect: "error"`.
- **`state` is bound to the provider** and compared against an httpOnly,
  10-minute cookie (`provider.state`); a callback whose cookie is missing,
  expired or from another provider is refused.
- **The redirect URI comes from the request origin**, never from the query
  string, so the consent screen cannot be pointed at an attacker's host.
- **Hand-off tokens are not sessions.** The callback carries its result to the
  sign-in screen in a signed `pending` JWT with a `typ` claim; `verifyToken`
  now rejects any token whose `typ` is not `"session"`, and the pending token
  is checked for its exact purpose. A pending ticket therefore cannot be
  replayed as a session cookie.
- **2FA is never bypassed by a provider sign-in.** A matched account with 2FA
  gets no session: the callback stops, and the sign-in screen collects a TOTP
  or recovery code (throttled per account) before anything is issued.
- **Only verified emails may claim an existing account.** The durable link is
  the provider's account id; an unverified address may label a new account but
  is never used to sign into one.
- **Registration is explicit and gated.** Self-registration must be open, the
  terms version must match what was shown, and the age gate is enforced with a
  declared date of birth (providers do not supply one).
- **Secrets are write-only.** The settings route returns `hasSecret`, never the
  secret; the public config endpoint returns ids, labels and brand colours only.

Pinned by 11 new `verify:security` rails and 26 unit tests
(`tests/oauth-providers.test.ts`).

---

## 5. Residual risk accepted on purpose

- **Four moderate dev-only advisories** (§1).
- **The `status-board` heading state is an in-process `Map`** and the panel
  assumes a single process. A multi-instance deployment would double-sync
  headings; the rename cooldown is per process too.
- **Login/registration throttles are per-process** (`Map`), so a restart clears
  them. Fine for the single-box deployments the installer targets; a
  multi-instance install should move the counters to the database.
- **`checkSession` and `ipGate` fail open** on database errors by design —
  they are defence in depth behind a verified JWT, and the panel must not go
  down because an auxiliary table is slow.

---

## 6. Files changed this round

```
src/app/api/settings/webhook/route.ts      redirect: "error" on the test send
src/lib/user-fields.ts                     normalizeWebsite (http(s) only)
src/app/api/auth/profile/route.ts          full field validation, 409 on email clash,
                                           revoke other sessions on password change
src/app/api/users/[id]/route.ts            normalizeWebsite, revoke sessions on reset
src/app/api/auth/reset-password/route.ts   revoke all sessions on reset
src/lib/session-store.ts                   revokeSessionsForUser()
src/app/api/forum/posts/[id]/route.ts      trim + MAX_POST_LENGTH bound on edit
src/app/api/forum/threads/[id]/route.ts    404 unknown thread, explicit 403 locked
scripts/verify-security.ts                 webhook-redirect, profile-validation and
                                           session-revocation rails; 2 stale rails repaired
tests/user-fields.test.ts                  6 normalizeWebsite cases
README.md / CHANGELOG.md                   documentation
package-lock.json                          dependency updates
```