/**
 * Stage 6 tests: secure remote access and reverse-proxy integration.
 *
 * The checks here are the adversarial ones. A wildcard origin with a credential
 * cookie would let any page call the API as the signed-in user, so it is refused. A
 * forwarded header from a peer that is not a trusted proxy is a claim, not a fact,
 * so it is ignored. The service stays on loopback, and the generated proxy
 * configuration must not expose it.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { createRemoteService, isValidProxyEntry } from "../remote.js";

let workspace;
let stateDir;

const CONFIG = {
  host: "127.0.0.1",
  port: 8787,
  allowedOrigins: ["http://127.0.0.1:8766"],
};

function makeService(config = CONFIG) {
  return createRemoteService({
    stateDir,
    config,
    logger: { info() {}, warn() {}, error() {} },
  });
}

before(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ros-remote-"));
  stateDir = path.join(workspace, "state");
  fs.mkdirSync(stateDir, { recursive: true });
});

after(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

describe("remote — trusted proxies", () => {
  it("accepts a plain IPv4 address", () => {
    const service = makeService();
    const result = service.addTrustedProxy("127.0.0.1");
    assert.equal(result.ok, true);
    assert.deepEqual(result.trustedProxies, ["127.0.0.1"]);
  });

  it("accepts a CIDR range", () => {
    const service = makeService();
    const result = service.addTrustedProxy("10.0.0.0/8");
    assert.equal(result.ok, true);
  });

  it("refuses an entry that is not an address", () => {
    const service = makeService();
    const result = service.addTrustedProxy("proxy.example.com");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_proxy_entry");
  });

  it("refuses an address with an out-of-range octet", () => {
    const service = makeService();
    const result = service.addTrustedProxy("999.1.1.1");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_proxy_entry");
  });

  it("refuses a CIDR prefix that is out of range", () => {
    const service = makeService();
    const result = service.addTrustedProxy("10.0.0.0/33");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_proxy_entry");
  });

  it("refuses an empty entry", () => {
    const service = makeService();
    const result = service.addTrustedProxy("");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_proxy_entry");
  });

  it("validates proxy entries the same way", () => {
    assert.equal(isValidProxyEntry("127.0.0.1"), true);
    assert.equal(isValidProxyEntry("10.0.0.0/8"), true);
    assert.equal(isValidProxyEntry("nope"), false);
    assert.equal(isValidProxyEntry("10.0.0.0/40"), false);
  });

  it("removes a trusted proxy", () => {
    const service = makeService();
    service.addTrustedProxy("127.0.0.1");
    const result = service.removeTrustedProxy("127.0.0.1");
    assert.equal(result.ok, true);
    assert.equal(result.trustedProxies.length, 0);
  });

  it("refuses to remove a proxy that is not there", () => {
    const service = makeService();
    const result = service.removeTrustedProxy("127.0.0.1");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_found");
  });
});

describe("remote — the client address", () => {
  it("ignores the forwarded header from an untrusted peer", () => {
    const service = makeService();
    const result = service.clientAddress({
      peerAddress: "203.0.113.9",
      forwardedFor: "1.2.3.4",
    });
    assert.equal(result.address, "203.0.113.9");
    assert.equal(result.forwarded, false);
  });

  it("believes the forwarded header from a trusted peer", () => {
    const service = makeService();
    service.addTrustedProxy("127.0.0.1");
    const result = service.clientAddress({
      peerAddress: "127.0.0.1",
      forwardedFor: "1.2.3.4",
    });
    assert.equal(result.address, "1.2.3.4");
    assert.equal(result.forwarded, true);
  });

  it("believes a forwarded header from a peer inside a trusted range", () => {
    const service = makeService();
    service.addTrustedProxy("10.0.0.0/8");
    const result = service.clientAddress({
      peerAddress: "10.1.2.3",
      forwardedFor: "1.2.3.4",
    });
    assert.equal(result.address, "1.2.3.4");
    assert.equal(result.forwarded, true);
  });

  it("ignores a peer outside a trusted range", () => {
    const service = makeService();
    service.addTrustedProxy("10.0.0.0/8");
    const result = service.clientAddress({
      peerAddress: "192.168.1.1",
      forwardedFor: "1.2.3.4",
    });
    assert.equal(result.address, "192.168.1.1");
    assert.equal(result.forwarded, false);
  });

  it("uses the first entry of a forwarded chain", () => {
    const service = makeService();
    service.addTrustedProxy("127.0.0.1");
    const result = service.clientAddress({
      peerAddress: "127.0.0.1",
      forwardedFor: "1.2.3.4, 5.6.7.8",
    });
    assert.equal(result.address, "1.2.3.4");
  });

  it("falls back to the peer when a trusted proxy sends no header", () => {
    const service = makeService();
    service.addTrustedProxy("127.0.0.1");
    const result = service.clientAddress({ peerAddress: "127.0.0.1", forwardedFor: null });
    assert.equal(result.address, "127.0.0.1");
    assert.equal(result.forwarded, false);
  });
});

describe("remote — origins", () => {
  it("refuses a wildcard origin", () => {
    const service = makeService();
    const result = service.addOrigin("*");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "wildcard_origin_refused");
  });

  it("refuses an origin that is not an origin", () => {
    const service = makeService();
    const result = service.addOrigin("not an origin");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_origin");
  });

  it("refuses a scheme that is not http or https", () => {
    const service = makeService();
    const result = service.addOrigin("ftp://example.test");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_origin");
  });

  it("accepts an https origin", () => {
    const service = makeService();
    const result = service.addOrigin("https://ros.example.test");
    assert.equal(result.ok, true);
  });

  it("never treats a wildcard as allowed", () => {
    const service = makeService();
    assert.equal(service.originAllowed("*"), false);
  });

  it("allows a configured origin", () => {
    const service = makeService();
    assert.equal(service.originAllowed("http://127.0.0.1:8766"), true);
  });

  it("does not allow an origin that was never configured", () => {
    const service = makeService();
    assert.equal(service.originAllowed("https://elsewhere.test"), false);
  });

  it("removes an origin", () => {
    const service = makeService();
    service.addOrigin("https://ros.example.test");
    const result = service.removeOrigin("https://ros.example.test");
    assert.equal(result.ok, true);
    assert.equal(service.originAllowed("https://ros.example.test"), false);
  });
});

describe("remote — the generated proxy configuration", () => {
  it("forwards to the loopback address", () => {
    const service = makeService();
    const text = service.nginxConfig({ publicHost: "ros.example.test" });
    assert.ok(text.includes("proxy_pass http://127.0.0.1:8787;"));
  });

  it("does not listen on a public address", () => {
    const service = makeService();
    const text = service.nginxConfig({ publicHost: "ros.example.test" });
    assert.ok(text.includes("listen 443 ssl http2;"));
    assert.equal(text.includes("listen 0.0.0.0"), false);
  });

  it("redirects plain http to https", () => {
    const service = makeService();
    const text = service.nginxConfig({ publicHost: "ros.example.test" });
    assert.ok(text.includes("return 301 https://$host$request_uri;"));
  });

  it("generates a caddy configuration that forwards to loopback", () => {
    const service = makeService();
    const text = service.caddyConfig({ publicHost: "ros.example.test" });
    assert.ok(text.includes("reverse_proxy 127.0.0.1:8787"));
    assert.ok(text.includes("ros.example.test"));
  });

  it("does not put the service port on a public interface in the caddy file", () => {
    const service = makeService();
    const text = service.caddyConfig({ publicHost: "ros.example.test" });
    assert.equal(text.includes("0.0.0.0:8787"), false);
  });
});

describe("remote — the readiness report", () => {
  it("is not ready when nothing has been configured", () => {
    const service = makeService();
    const report = service.readinessReport();
    assert.equal(report.ready, false);
    assert.ok(report.checks.length >= 5);
    assert.ok(report.checks.every((check) => check.ok === false || check.ok === true));
  });

  it("names the missing things", () => {
    const service = makeService();
    const report = service.readinessReport();
    const failed = report.checks.filter((check) => !check.ok).map((check) => check.name);
    assert.ok(failed.includes("tls_terminated_by_proxy"));
    assert.ok(failed.includes("public_host_set"));
    assert.ok(failed.includes("trusted_proxy_configured"));
  });

  it("is not ready when the public origin is not allowed", () => {
    const service = makeService();
    service.setTlsTerminated(true);
    service.setPublicHost("ros.example.test");
    service.addTrustedProxy("127.0.0.1");
    const report = service.readinessReport();
    assert.equal(report.ready, false);
    const failed = report.checks.filter((check) => !check.ok).map((check) => check.name);
    assert.ok(failed.includes("public_origin_allowed"));
  });

  it("says that the cookie arrangement cannot work across host names", () => {
    const service = makeService();
    service.setPublicHost("ros.example.test");
    assert.equal(service.sameSiteUsable("ros.example.test"), false);
    const report = service.readinessReport();
    const failed = report.checks.filter((check) => !check.ok).map((check) => check.name);
    assert.ok(failed.includes("same_site_cookies_usable"));
  });

  it("is ready when every check passes", () => {
    // Behind a reverse proxy the service still binds to loopback; it is reached
    // at the public host name.
    const service = makeService({
      ...CONFIG,
      host: "127.0.0.1",
      allowedOrigins: ["https://ros.example.test"],
    });
    service.setTlsTerminated(true);
    service.setPublicHost("ros.example.test");
    service.addTrustedProxy("127.0.0.1");
    service.addOrigin("https://ros.example.test");
    const report = service.readinessReport();
    assert.equal(report.ready, true);
    assert.ok(report.checks.every((check) => check.ok));
  });

  it("reports that the service must stay on loopback", () => {
    const service = makeService({ ...CONFIG, host: "0.0.0.0" });
    const report = service.readinessReport();
    const failed = report.checks.filter((check) => !check.ok).map((check) => check.name);
    assert.ok(failed.includes("service_stays_on_loopback"));
  });
});

describe("remote — persistence", () => {
  it("keeps the trusted proxies across a restart", () => {
    const service = makeService();
    service.addTrustedProxy("127.0.0.1");
    const restarted = makeService();
    assert.deepEqual(restarted.describe().trustedProxies, ["127.0.0.1"]);
  });

  it("keeps the public host across a restart", () => {
    const service = makeService();
    service.setPublicHost("ros.example.test");
    const restarted = makeService();
    assert.equal(restarted.describe().publicHost, "ros.example.test");
  });

  it("writes the state file owner-readable only", () => {
    const service = makeService();
    service.setPublicHost("ros.example.test");
    const mode = fs.statSync(service.stateFile).mode & 0o777;
    assert.equal(mode, 0o600);
  });

  it("refuses a public host that is not a host name", () => {
    const service = makeService();
    const result = service.setPublicHost("not a host name");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_public_host");
  });

  it("refuses a public host that tries to be an origin", () => {
    const service = makeService();
    const result = service.setPublicHost("https://ros.example.test/path");
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_public_host");
  });
});
