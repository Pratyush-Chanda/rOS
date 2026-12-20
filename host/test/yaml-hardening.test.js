/**
 * Hardening checks for the vendored YAML parser used by the Compose-to-manifest
 * translator (host/compose.js). Every value in a Compose document is untrusted
 * input: malformed or hostile documents must be refused, never crash the parser
 * or execute anything.
 *
 * These checks exercise the translator's input boundary, not the js-yaml library
 * itself: js-yaml 4.1.1 is vendored at host/vendor/js-yaml-4.1.1.cjs (MIT licence,
 * published 2025-11-12, zero runtime dependencies) and loaded through an ESM
 * wrapper at host/vendor/js-yaml.js that exposes only the safe schema.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { translateCompose } from "../compose.js";

const ROOTS = [{ id: "appdata", path: "/srv/rOS/app-data" }];
const PINNED_IMAGE = "registry.example.com/org/app@sha256:" + "a".repeat(64);

function service(overrides = {}) {
  return {
    image: PINNED_IMAGE,
    ports: ["8080:80"],
    volumes: ["/srv/rOS/app-data/db:/data:ro"],
    ...overrides,
  };
}

function validDocument(overrides = {}) {
  return { version: "3.8", services: { app: service(overrides) } };
}

describe("compose YAML hardening", () => {
  it("translates a valid document with the vendored safe parser", async () => {
    const result = translateCompose(
      "version: \"3.8\"\nservices:\n  app:\n    image: " +
        PINNED_IMAGE +
        "\n    ports:\n      - \"8080:80\"\n",
      { storageRoots: ROOTS },
    );
    assert.equal(result.ok, true);
    assert.equal(result.services.length, 1);
    assert.equal(result.services[0].name, "app");
  });

  it("refuses an executable tag (!!js/function)", async () => {
    const result = translateCompose(
      "services:\n  app:\n    image: !!js/function >-\n      function () { return 1; }\n",
      { storageRoots: ROOTS },
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_compose");
  });

  it("refuses an unknown custom tag", async () => {
    const result = translateCompose(
      "services:\n  app:\n    image: !!ros/exec " + PINNED_IMAGE + "\n",
      { storageRoots: ROOTS },
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_compose");
  });

  it("refuses more than one YAML document", async () => {
    const result = translateCompose(
      "services:\n  app:\n    image: " + PINNED_IMAGE + "\n---\nservices:\n  app:\n    image: " + PINNED_IMAGE + "\n",
      { storageRoots: ROOTS },
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_compose");
  });

  it("refuses a document over the size cap", async () => {
    const tooBig = "x: " + "y".repeat(1024 * 1024) + "\n";
    const result = translateCompose(tooBig, { storageRoots: ROOTS });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "compose_too_large");
  });

  it("refuses deep nesting instead of overflowing", async () => {
    // 100,000 nested arrays exceed the parser's call stack; the translator must
    // refuse rather than let the process crash.
    const bomb = "[".repeat(100000) + "]".repeat(100000) + "\n";
    const result = translateCompose(bomb, { storageRoots: ROOTS });
    // A parser stack overflow is caught and refused as invalid_compose; if the
    // stack somehow holds, a top-level array is not a Compose mapping and is
    // refused as compose_not_an_object. Either way it is refused, never executed.
    assert.equal(result.ok, false);
    assert.ok(
      result.reason === "invalid_compose" || result.reason === "compose_not_an_object",
      "unexpected refusal reason: " + result.reason,
    );
  });

  it("refuses duplicate keys instead of silently accepting either value", async () => {
    const result = translateCompose(
      "services:\n  app:\n    image: " +
        PINNED_IMAGE +
        "\n    image: registry.example.com/other@sha256:" +
        "b".repeat(64) +
        "\n",
      { storageRoots: ROOTS },
    );
    // Duplicate mapping keys are a parser error in js-yaml: neither value wins,
    // and the document is refused before any business rule sees it.
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_compose");
  });

  it("refuses an anchor-alias document that is not a Compose mapping", async () => {
    const result = translateCompose(
      "defaults: &defaults\n  image: " +
        PINNED_IMAGE +
        "\nservices:\n  app:\n    <<: *defaults\n    ports:\n      - \"8080:80\"\n",
      { storageRoots: ROOTS },
    );
    assert.equal(result.ok, false);
  });
});
