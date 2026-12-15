# rOS application model

## 1. Purpose

rOS is intended to manage applications on a self-hosted Linux machine while keeping the owner in control of each application's access.

The application model is a proposed design. The current `ros.apps` registry is only a same-page JavaScript callback registry and does not implement the model described here.

## 2. Application identity

Every installed application should have a stable identifier, display name, version, publisher/source metadata, and runtime type.

A proposed manifest shape:

~~~yaml
id: example.media
name: Example Media
version: 1.0.0
runtime: oci

source:
  image: registry.example.invalid/example/media
  digest: sha256:REPLACE_WITH_VERIFIED_DIGEST

permissions:
  storage:
    - grant: media-library
      access: read-only
    - grant: media-state
      access: read-write

  network:
    inbound_ports: []
    outbound: true

  devices: []

resources:
  memory: 2G
  cpu: 2
~~~

This example is illustrative, not a committed schema. Field names, supported values, validation, and versioning must be designed before manifests become stable.

## 3. Permission requests

Applications may request capabilities, but they must not grant them to themselves.

The installation or first-run flow should:
1. Parse and validate the manifest.
2. Show the requested permissions in understandable terms.
3. Explain why each permission is required when that information is available.
4. Let the owner grant, deny, or narrow the request.
5. Record the decision.
6. Enforce the resulting policy at the host service/runtime boundary.
7. Allow the owner to review and revoke grants later.

A missing permission means denied. A UI prompt without host-side enforcement is not sufficient.

## 4. Runtime adapters

The app manager should depend on an rOS runtime interface, not directly on one runtime's API.

Potential future runtimes:

- First-party management/UI apps.
- Web application services.
- OCI containers through a later Docker or Podman adapter.
- Other runtimes only after their isolation and permission behaviour has been evaluated.

Docker/Podman integration is explicitly deferred until Stage 0 is complete and the subsequent core/storage/permission design has been reviewed. See `PLAN.md`.

## 5. Application lifecycle

The eventual manager should define stable operations and observable states, including:

- Available.
- Installed.
- Configured.
- Starting.
- Running.
- Stopping.
- Stopped.
- Updating.
- Failed.
- Removing.

Operations should be idempotent where practical and recover cleanly after interrupted installation or updates. The UI should distinguish desired state from observed runtime state.

## 6. Isolation requirements

- Applications must not execute untrusted code inside the privileged desktop page.
- Each application needs a distinct identity.
- Filesystem access must be limited to explicit grants.
- Network exposure must be explicit.
- Device access must be explicit and disabled by default.
- Resource limits should be applied where supported.
- Runtime features that bypass isolation must be disallowed by default and clearly surfaced as exceptional owner-approved settings.

## 7. Current implementation

`initrd/init/modules/apps.js` registers two built-in callbacks (`test` and `files`) and invokes them in the same JavaScript context. This remains a prototype mechanism for trusted bundled code. It is not a package manager, container manager, or security boundary.
