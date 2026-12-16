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

The registry contract implemented today is as follows.

### Identity and registration

- `ros.apps.register(name, launchFn)` requires a name matching `^[a-z0-9][a-z0-9._-]{0,63}$` (1–64 characters) and a function argument. Anything else throws a `TypeError`.
- Registering an existing name throws an `Error`; the existing registration is never silently replaced.
- A successful registration emits `ros:app:registered` with the app name.

### Launch and failure behaviour

- `ros.apps.launch(name)` for an unknown name logs a warning, emits no events, and returns `null`.
- A launch creates a simulated task (`ros.proc.addTask`) with a generated `pid`, state `starting`, and a `startedAt` timestamp, then emits `ros:app:starting`.
- The launch handler may return a DOM element or a promise. If the resolved element carries a `data-win-id` attribute, the task is bound to that window: state becomes `running` and `ros:app:started` is emitted with the window id.
- If the handler resolves without a window, the task state becomes `completed`, the task is removed from `ros.proc`, and `ros:app:completed` is emitted.
- If the handler throws or returns a rejected promise, the task state becomes `failed`, the error message is recorded on the task, the task is removed from `ros.proc`, the error is logged to the console, and `ros:app:failed` is emitted. `launch()` does not rethrow; it returns `null`.
- There is no user-facing error dialog for a failed launch yet. Failures are observable through the console and the `ros:app:failed` event only.

### Windows, events, and cleanup

- Window-backed apps are tied to their window: when `ros:window:closed` fires for that window id, the task is removed and `ros:app:stopped` is emitted.
- The application opens and closes windows through the window manager (`ros.windows.open`, `ros.windows.close`). The window manager owns window DOM, event listeners, and object URLs; an application is responsible for any listeners, timers, or DOM nodes it creates outside the window it opened.
- The full event set is `ros:app:registered`, `ros:app:starting`, `ros:app:started`, `ros:app:completed`, `ros:app:failed`, and `ros:app:stopped`.

### Trust boundary

Registration and launch happen in the privileged desktop page context. Only trusted, bundled code may be registered. This is explicitly **not** an isolation mechanism, and no third-party application may be added to the registry in its current form.
