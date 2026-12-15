# rOS development guide

## 1. Prerequisites

For the current browser prototype:

- A modern browser with ES module support.
- Python 3 or another simple static HTTP server.
- A text editor and Git.

The repository currently has no package manifest, dependency installation step, bundler, build command, or automated test command.

## 2. Run locally

From the repository root:

~~~sh
python3 -m http.server 8000
~~~

Open `http://localhost:8000/`. Serve the files over HTTP rather than opening `index.html` directly from the filesystem. Localhost is generally treated as a secure context by browsers for APIs such as Web Crypto.

## 3. Module loading

`vmlinuz.js` imports `initrd/init/modules/init.js` first. It then reads `etc/modules.json` and imports entries in array order.

- A string such as `fs` resolves to `./initrd/init/modules/fs.js`.
- An object entry specifies a name and a path, as currently used for the desktop and panel modules.
- Required modules are treated as fatal if loading fails.
- Optional userspace modules log a warning and allow boot to continue.

Maintain dependency order. Do not introduce timing-based assumptions where explicit dependency declarations or readiness events are more appropriate.

## 4. Current source map

| Path | Responsibility |
| --- | --- |
| `index.html` | Entry point and splash screen |
| `vmlinuz.js` | JavaScript bootstrapper |
| `etc/modules.json` | Ordered module list |
| `etc/theme.json` | Theme configuration |
| `initrd/init/modules/init.js` | `ros` namespace and panic handler |
| `initrd/init/modules/boot.js` | Final boot event hooks |
| `initrd/init/modules/window_manager.js` | Window lifecycle and window controls |
| `initrd/init/modules/apps.js` | Prototype app registry |
| `initrd/init/modules/diskman.js` | `.rdi` create/load/login workflow |
| `initrd/init/modules/crypto.js` | Password-based `.rdi` encryption |
| `initrd/init/modules/libarchive.js` | Archive packing/unpacking wrapper |
| `initrd/init/modules/fs.js` | In-memory file map |
| `initrd/init/modules/memfs.js` | In-memory named mounts |
| `initrd/init/modules/proc.js` | Simulated process/task information |
| `initrd/init/modules/shell.js` | Demonstration shell commands |
| `initrd/init/modules/theme.js` | Theme loading and CSS variables |
| `initrd/init/modules/power.js` | Browser-level restart/close actions |
| `initrd/init/modules/tauri.js` | Optional Tauri detection/window controls |
| `lib/desktop/desktop.js` | Desktop icons, file browser, previews, app dock |
| `lib/desktop/panel.js` | Panel, clock, taskbar, power menu |
| `tests/run.html`, `tests/run.js` | Browser-side logic test runner |

## 5. Browser logic checks

With the local HTTP server running, open `http://localhost:8000/tests/run.html`. The page exercises the INI parser, in-memory filesystem replacement, and bounded TAR archive handling. It reports individual passes and failures in the browser. This runner is not wired into CI and does not exercise the complete desktop interface.

## 6. Manual smoke checks

The browser logic runner does not replace interactive checks. For changes that affect the corresponding area, check:

- The page starts from a local HTTP server.
- Required modules load in the intended order.
- The crash screen displays a useful message if a required module cannot load.
- The desktop starts after the diskette flow completes.
- Nested folders can be opened recursively from Home, Documents, and the desktop.
- Desktop icons and file-browser rows can be focused and activated with Enter or Space.
- Windows open, move, resize, minimise, restore, maximise, and close.
- Taskbar entries track window state.
- Theme configuration and fallback styling work.
- `.rdi` creation and export work.
- Valid `.rdi` files load, and invalid files or passwords fail safely.
- File and folder views handle empty, binary, and text content.
- Browser console has no new uncaught errors or unhandled rejections.

Record browser/version and exact steps when reporting a failure.

## 7. Change guidelines

- Keep changes focused.
- Update `docs/STATUS.md` when implemented behaviour changes.
- Update `docs/SECURITY.md` when new input or trust boundaries are introduced.
- Update `docs/ARCHITECTURE.md` when modules or service boundaries change.
- Keep proposed APIs visibly marked as proposals until implemented and tested.
- Do not introduce Docker/Podman or container runtime work before the Stage 0 exit gate in `PLAN.md`.
