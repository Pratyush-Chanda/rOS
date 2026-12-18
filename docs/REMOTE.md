# Secure remote access and reverse-proxy integration (Stage 6)

This document describes the fifth track of Stage 6: how an rOS installation is
reached from outside the machine it runs on.

## The shape of the deployment

The host service **binds to 127.0.0.1 and stays there**. Remote access is provided
by a reverse proxy that the operator runs on the same machine:

```
        the internet
              |
       TLS terminates here
              |
     reverse proxy (nginx, Caddy, ...)
              |
       http://127.0.0.1:8787
              |
        the rOS service
```

This module does **not** implement a tunnel, a VPN, or a proxy of its own, and it
does not change how the service binds. `host/config.js` still refuses any `host`
that is not a loopback address.

What this module provides is the policy that makes such a deployment safe, plus
the generated configuration and an honest readiness report.

## The trusted proxy list

A reverse proxy sends the original client address in `X-Forwarded-For`. That header
is only believable when the peer that sent it is a proxy the operator configured.

A forwarded header from an **untrusted** peer is ignored entirely: it is a claim
about who the caller is, made by a party that has no standing to make it. The
client address is then the peer's own address.

A trusted proxy entry is an IPv4 address (`127.0.0.1`) or an IPv4 CIDR range
(`10.0.0.0/8`). A hostname is refused: the list would then depend on a name
resolution the service does not control.

```js
service.clientAddress({ peerAddress: "203.0.113.9", forwardedFor: "1.2.3.4" });
// -> { address: "203.0.113.9", forwarded: false }   (untrusted peer)

service.addTrustedProxy("127.0.0.1");
service.clientAddress({ peerAddress: "127.0.0.1", forwardedFor: "1.2.3.4" });
// -> { address: "1.2.3.4", forwarded: true }          (trusted peer)
```

When a trusted proxy sends a chain, the first entry is used.

## The origin list

The origin list decides which browser origins may call the API. It is the
configured `allowedOrigins` plus the origins this service was told about.

A wildcard origin is **refused**. A wildcard origin together with a credential
cookie is the one combination that lets any page on the internet call the API as
the signed-in user, and the session cookie is a credential.

An origin that is not an origin at all is refused. Only `http` and `https` are
accepted.

## The SameSite constraint

The session cookie is `SameSite=Strict`, so the desktop and the API have to be
reached at the **same host name**. Behind a reverse proxy both are reached at the
public host name, so the deployment works when the public host is in the allowed
origin list. When it is not, the readiness report says so rather than leaving the
operator to discover it as a 401.

This is the same constraint `host/server.js` reports at startup for a local
deployment.

## The generated proxy configuration

The service **generates text**. It never writes the proxy's own configuration and
never restarts a proxy. The text is a starting point for an operator to review.

```js
service.nginxConfig({ publicHost: "ros.example.test" });
service.caddyConfig({ publicHost: "ros.example.test" });
```

Both generated files forward to `127.0.0.1:8787`. The nginx file listens on 443
and 80 and redirects plain http to https; neither file puts the service port on a
public interface. The nginx file sets `X-Forwarded-For` to `$remote_addr` rather
than to an unvalidated client-supplied value.

The certificate paths in the generated nginx file are placeholders for the
operator's own certificate.

## The readiness report

```js
const report = service.readinessReport();
report.ready;   // false until every check passes
report.checks;  // [{ name, ok, detail }, ...]
```

The checks are:

| Check | What it means |
| --- | --- |
| `tls_terminated_by_proxy` | TLS is terminated at the proxy, not in the clear |
| `public_host_set` | The public host name of the deployment is known |
| `trusted_proxy_configured` | At least one proxy is trusted, so the client address is not always the proxy |
| `public_origin_allowed` | The public origin is in the allowed origin list |
| `same_site_cookies_usable` | The desktop and the API are on the same site |
| `service_stays_on_loopback` | The service is bound to a loopback address |

The report says "not ready" while anything is missing, and it says **why**. It does
not report a deployment as ready on the strength of the configuration alone: an
operator still has to install the proxy and the certificate.

## The API

| Method | Path | Permission |
| --- | --- | --- |
| `GET` | `/api/v1/remote` | `remote.manage` |
| `POST` | `/api/v1/remote/trusted-proxies` | `remote.manage` |
| `DELETE` | `/api/v1/remote/trusted-proxies/{entry}` | `remote.manage` |
| `POST` | `/api/v1/remote/origins` | `remote.manage` |
| `DELETE` | `/api/v1/remote/origins/{origin}` | `remote.manage` |
| `POST` | `/api/v1/remote/public-host` | `remote.manage` |
| `POST` | `/api/v1/remote/tls` | `remote.manage` |
| `GET` | `/api/v1/remote/readiness` | `remote.manage` |
| `GET` | `/api/v1/remote/proxy-config?kind=nginx\|caddy` | `remote.manage` |

Every route requires `remote.manage`. This is the administration of a remote
deployment, not something an ordinary desktop user may do.

The configuration is stored in `<stateDir>/remote.json`, written atomically with
mode `0600`.

## Security notes

- The service does not listen on a public interface, and this module does not
  change that.
- A forwarded header is believed only from a trusted proxy.
- A wildcard origin is refused.
- The generated configuration binds the proxy to the public interface and forwards
  to loopback; it does not expose the service directly.
- The readiness report refuses to call a deployment ready while any of its checks
  fails.

## What is not implemented

- A tunnel, a VPN, or a built-in proxy.
- Certificate issuance or renewal. The operator's own tool does that.
- Authentication in front of the proxy. The rOS session is the authentication.
- Rate limiting by client address. The service's rate limiter keys on the session
  id, or on the peer address for an anonymous request; a trusted-proxy client
  address is not yet used as the rate-limit key.

## Verification

`host/test/remote.test.js` — 39 checks:

- a plain IPv4 address and a CIDR range are accepted; a hostname, an out-of-range
  octet, an out-of-range prefix, and an empty entry are refused;
- the forwarded header from an untrusted peer is ignored, and from a trusted peer
  (by address or by range) is believed; the first entry of a chain is used;
- a trusted proxy that sends no header falls back to the peer address;
- a wildcard origin is refused, an origin that is not an origin is refused, a
  non-http scheme is refused, and a wildcard is never allowed;
- the generated nginx and Caddy configurations forward to loopback, do not put the
  service port on a public interface, and redirect plain http to https;
- the readiness report is not ready with nothing configured, names the missing
  checks, is not ready when the public origin is not allowed, and reports that the
  cookie arrangement cannot work across host names;
- the readiness report is ready when every check passes, and reports that the
  service must stay on loopback when it does not;
- the trusted proxies and the public host survive a restart, and the state file is
  mode `0600`;
- a public host that is not a host name, or that tries to be an origin, is refused.

Run it with:

```
node --test host/test/remote.test.js
```
