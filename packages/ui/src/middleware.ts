import { auth } from "@/auth";
import { isBypassableHost, isDevAuthBypass } from "@/lib/devAuth";

// Gate every page + non-auth API route. `auth` from NextAuth v5 wraps a
// handler that injects req.auth; here we use it directly as middleware, which
// makes unauthenticated requests redirect to the configured sign-in page.
const gatedMiddleware = auth((req) => {
  if (req.auth) return;

  // For API routes, return JSON 401 instead of an HTML redirect so the
  // browser doesn't follow it and break fetch() callers.
  if (req.nextUrl.pathname.startsWith("/api/")) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  const signInUrl = new URL("/signin", req.nextUrl.origin);
  signInUrl.searchParams.set("callbackUrl", req.nextUrl.pathname + req.nextUrl.search);
  return Response.redirect(signInUrl);
});

// DEV-ONLY bypass, checked per request — deliberately NOT resolved once at
// module load, so this gate and the /api/backend proxy gate always agree even
// if the module stays warm across an env change. Returning undefined is the
// same "allow" signal the gated handler above uses for an authenticated
// request.
//
// When bypassing we never invoke `gatedMiddleware`, so NextAuth resolves no
// session and the app runs with no AUTH_SECRET and no Google OAuth client.
// `isDevAuthBypass()` requires AUTH_DEV_BYPASS=true AND a non-production
// build, so a production image always falls through to the gated handler.
export default function middleware(
  ...args: Parameters<typeof gatedMiddleware>
): ReturnType<typeof gatedMiddleware> | undefined {
  // Requests whose Host is neither loopback nor explicitly allow-listed fall
  // through to the normal gate, so a bypassed dev server is not an open door
  // for the whole network by default.
  if (isDevAuthBypass() && isBypassableHost(args[0]?.headers?.get("host"))) {
    return undefined;
  }
  return gatedMiddleware(...args);
}

// Exclude Auth.js's own routes, Next internals, static assets, and exactly
// `/signin` (with optional trailing slash). Using `signin/?` rather than the
// looser `signin` keeps unrelated paths like `/signin-help` gated.
export const config = {
  matcher: ["/((?!api/auth|_next/static|_next/image|favicon.ico|signin/?$).*)"],
};
