// Dev-only authentication bypass.
//
// The UI is normally gated by Google sign-in at two independent points:
// `src/middleware.ts` (redirects unauthenticated page loads to /signin) and
// `src/app/api/backend/[...path]/route.ts` (401s unauthenticated proxy calls
// and stamps the caller identity upstream). Both require a configured Google
// OAuth client, which is real friction for a local proof-of-concept.
//
// When this bypass is active, those two call sites skip NextAuth entirely —
// they never invoke `auth()`, so no AUTH_SECRET and no OAuth client are
// needed to run the app locally.
//
// SAFETY: three conditions must ALL hold — an explicit opt-in env var, a
// non-production build, and a loopback Host. `process.env.NODE_ENV` is
// "production" for any `next build` output, so the standalone image
// (docker/Dockerfile.ui, and the Fly UI app) cannot turn this on with an env
// var at all. That is NOT true of docker/docker-compose.yml, which runs
// `npm run dev`; there the loopback condition and the port binding are what
// contain it. Default is OFF: with no vars set, behavior is byte-for-byte the
// normal auth flow.
//
// KNOWN LIMITATION: a bypassed server needs no credential, so it also forfeits
// the SameSite-cookie CSRF protection of the normal path. A hostile page the
// developer visits can drive same-origin-looking requests at localhost. Do not
// run this while browsing untrusted sites.

// Fallback identity used when AUTH_DEV_BYPASS_EMAIL is not set. The backend
// resolves this to a Person row (Honcho per-person memory, per-user filtering
// on /audit, /today). Point AUTH_DEV_BYPASS_EMAIL at an email on your roster
// to exercise those per-person paths.
const DEFAULT_BYPASS_EMAIL = "dev@localhost";

// Log the warning once per *module instance* rather than once per request —
// the bypass must never be on silently, but it also shouldn't drown the log.
// Note this is per runtime bundle, not per process: middleware.ts runs in the
// Edge runtime and the /api/backend proxy forces `runtime = "nodejs"`, so each
// gets its own copy of this flag and the banner can legitimately appear twice
// (once per gate). That is intended — two gates, two announcements.
let warned = false;

/**
 * True only when the dev auth bypass is explicitly enabled AND this is not a
 * production build. Read per-call rather than captured at module load, so both
 * gates evaluate the same predicate at the same time and cannot drift apart.
 *
 * Caveat: Next inlines `process.env.*` into the Edge middleware bundle at build
 * time, so in a built image this is a build-time constant rather than a live
 * read. That is harmless — such an image is NODE_ENV=production, where the flag
 * is dead either way.
 *
 * NOTE: callers must AND this with `isLoopbackHost(...)`. This function
 * deliberately does not check the host itself, because the host lives on the
 * request and this is also called from contexts that have none.
 */
export function isDevAuthBypass(): boolean {
  const enabled =
    process.env.AUTH_DEV_BYPASS === "true" &&
    process.env.NODE_ENV !== "production";

  if (enabled && !warned) {
    warned = true;
    const extraHosts = bypassAllowedHosts();
    console.warn(
      "\n" +
        "  ############################################################\n" +
        "  #  AUTH_DEV_BYPASS IS ACTIVE — THE UI IS COMPLETELY OPEN.  #\n" +
        "  #  Every page and every /api/backend proxy call is served  #\n" +
        "  #  without a session. Local development only — never       #\n" +
        "  #  expose this process to an untrusted network.            #\n" +
        `  #  Caller identity stamped upstream: ${devBypassEmail()}\n` +
        (extraHosts.length > 0
          ? "  #                                                          #\n" +
            "  #  !! NON-LOOPBACK ACCESS IS ALLOW-LISTED. The app is    !!#\n" +
            "  #  !! reachable WITHOUT AUTHENTICATION from anything     !!#\n" +
            "  #  !! that can route to the hosts below.                 !!#\n" +
            `  #  allowed: ${extraHosts.join(", ")}\n`
          : "") +
        "  ############################################################\n",
    );
  }

  return enabled;
}

/**
 * Synthetic caller identity stamped on upstream requests while the bypass is
 * active. Sourced only from server-side env — never from a client-supplied
 * header — so the proxy's anti-spoofing guarantee is preserved.
 */
export function devBypassEmail(): string {
  const raw = process.env.AUTH_DEV_BYPASS_EMAIL?.trim().toLowerCase();
  return raw && raw.length > 0 ? raw : DEFAULT_BYPASS_EMAIL;
}

/**
 * True when the request's Host header names the loopback interface.
 *
 * Second, independent condition on the bypass. `next dev` binds 0.0.0.0 and
 * the compose file publishes :3000 on every interface, so without this a
 * bypassed UI is an open relay for the whole LAN — and it is reachable by
 * drive-by CSRF from any page the developer happens to visit. Requiring
 * loopback keeps the bypass to the machine it was enabled on.
 *
 * This deliberately does NOT consult X-Forwarded-Host: that header is
 * attacker-controlled, and trusting it would defeat the check.
 *
 * Be clear about what this is worth: `Host` is itself client-controlled, so a
 * LAN client can forge `Host: localhost` and satisfy it. This is defence in
 * depth, NOT an authentication or network boundary. The control that actually
 * holds is refusing to publish the port off-host (bind 127.0.0.1), which the
 * PoC compose overlay does. The bypass additionally never forwards
 * BACKEND_SHARED_SECRET (see the proxy route), so it cannot become a relay
 * holding a real credential — though that matters only when the upstream is
 * actually secret-protected.
 */
/**
 * Extra Host values the bypass accepts beyond loopback, from
 * AUTH_DEV_BYPASS_ALLOWED_HOSTS (comma-separated, e.g.
 * "192.168.2.46:3000,box.lan:3000"). Empty by default.
 *
 * This exists for the headless-box case: developing on a machine with no
 * browser and reaching the UI from a second machine on the same network,
 * without an SSH tunnel. It is an explicit, per-host opt-in precisely because
 * it gives up the containment that loopback provides — naming a host here
 * makes the app reachable, WITHOUT AUTHENTICATION, from anything that can
 * route to it. Only do this on a network you control.
 *
 * Matching is exact on the full `host:port` string (after lowercasing and
 * trimming), not a prefix or suffix, so a value here cannot accidentally
 * widen to a domain you did not name.
 */
function bypassAllowedHosts(): string[] {
  return (process.env.AUTH_DEV_BYPASS_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);
}

/**
 * Whether the bypass may apply to a request with this Host.
 *
 * Loopback always qualifies. Anything else must be named explicitly in
 * AUTH_DEV_BYPASS_ALLOWED_HOSTS. This is the function the gates should call —
 * `isLoopbackHost` alone is the stricter default, kept separate so the
 * loopback rule stays independently testable.
 */
export function isBypassableHost(host: string | null | undefined): boolean {
  if (isLoopbackHost(host)) return true;
  if (!host) return false;
  return bypassAllowedHosts().includes(host.trim().toLowerCase());
}

export function isLoopbackHost(host: string | null | undefined): boolean {
  if (!host) return false;

  let hostname: string;
  if (host.startsWith("[")) {
    // Bracketed IPv6 literal ("[::1]:3000"). A missing closing bracket is
    // malformed, not loopback — without this guard indexOf returns -1 and
    // slice(1, -1) silently accepts "[::1X". Anything after the bracket must
    // be empty or a ":port", never a trailing hostname ("[::1]evil.com").
    const close = host.indexOf("]");
    if (close === -1) return false;
    const rest = host.slice(close + 1);
    if (rest !== "" && !/^:\d+$/.test(rest)) return false;
    hostname = host.slice(1, close);
  } else {
    const parts = host.split(":");
    // More than one colon outside brackets is a bare IPv6 literal or garbage;
    // either way it is not a form we accept.
    if (parts.length > 2) return false;
    if (parts.length === 2 && !/^\d+$/.test(parts[1])) return false;
    hostname = parts[0];
  }

  // Exact match only — no suffix logic, so "localhost.evil.com" and
  // "127.0.0.1.nip.io" are correctly rejected. Trailing dot is the FQDN form
  // of the same name, so it is normalised away rather than rejected.
  const h = hostname.trim().toLowerCase().replace(/\.$/, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}
