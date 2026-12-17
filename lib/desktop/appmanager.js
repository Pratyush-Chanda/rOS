// appmanager.js — "Applications" window for the rOS host service (Stage 4).
// Loaded as a userspace component. Catalogue entries and application records come
// from the host service and are untrusted input: every value is rendered as text,
// never as HTML.

console.log("[appmanager] Module loaded");

const STATE = Object.freeze({
  LIVE: "live",
  UNAVAILABLE: "unavailable",
});

function el(tag, text, styles = {}) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  Object.assign(node.style, styles);
  return node;
}

function formatTime(value) {
  if (typeof value !== "string" || !value) return "unknown";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
}

/** One line describing a permission request, built from untrusted values as text. */
function describeRequest(request) {
  if (!request || typeof request !== "object") return "unknown request";
  const root = request.root ?? "?";
  const path = request.path ? `/${request.path}` : "";
  const access = request.access ?? "unknown";
  return `${root}${path} — ${access}`;
}

/** The state of a runtime, described honestly for the owner. */
function describeRuntime(kind, runtimes) {
  const match = Array.isArray(runtimes)
    ? runtimes.find((entry) => entry && entry.kind === kind)
    : null;
  if (!match) return "not available";
  const boundary = match.isolation?.boundary ?? "unknown";
  const enforced = match.isolation?.enforced === true ? "enforced" : "not enforced";
  return `${boundary} (${enforced})`;
}

ros.appmanager = {
  /** Open the Applications window. */
  open() {
    const client = ros.hostclient;
    if (!client) {
      console.warn("[appmanager] Host client module is not available");
      return null;
    }

    const content = document.createElement("div");
    Object.assign(content.style, {
      padding: "10px",
      fontFamily: "Segoe UI, sans-serif",
      fontSize: "13px",
      display: "flex",
      flexDirection: "column",
      gap: "8px",
      height: "100%",
      boxSizing: "border-box",
    });

    const toolbar = el("div", null, { display: "flex", gap: "8px", alignItems: "center" });
    const refreshButton = el("button", "Refresh");
    refreshButton.type = "button";
    const status = el("span", "Loading…", { fontSize: "11px", opacity: "0.8" });
    toolbar.append(refreshButton, status);

    // Sign-in form. The password is used for this request only and is never stored.
    const signIn = el("form", null, { display: "flex", gap: "6px", alignItems: "center" });
    const userInput = el("input");
    userInput.type = "text";
    userInput.placeholder = "User name";
    userInput.autocomplete = "username";
    userInput.name = "username";
    const passwordInput = el("input");
    passwordInput.type = "password";
    passwordInput.placeholder = "Password";
    passwordInput.autocomplete = "current-password";
    passwordInput.name = "password";
    const signInButton = el("button", "Sign in");
    signInButton.type = "submit";
    signIn.append(userInput, passwordInput, signInButton);

    const catalogueSection = el("div", null, { flex: "1 1 auto", overflowY: "auto" });
    const catalogueHeading = el("div", "Available applications", { fontWeight: "600" });
    const catalogueList = el("div", "", {});
    catalogueSection.append(catalogueHeading, catalogueList);

    const installedSection = el("div", null, { flex: "1 1 auto", overflowY: "auto" });
    const installedHeading = el("div", "Installed applications", { fontWeight: "600" });
    const installedList = el("div", "", {});
    installedSection.append(installedHeading, installedList);

    const message = el("div", "", { fontSize: "11px", opacity: "0.85" });

    content.append(toolbar, signIn, catalogueSection, installedSection, message);

    const win = ros.windows.open({ title: "Applications", content, width: 600, height: 520 });

    const setStatus = (text) => {
      status.textContent = text;
    };

    // --- catalogue ---------------------------------------------------------------

    const renderCatalogue = (entries, errors, runtimes, installed) => {
      catalogueList.textContent = "";
      if (errors && errors.length > 0) {
        catalogueList.append(
          el("div", `${errors.length} catalogue file(s) were refused.`, {
            fontSize: "11px",
            opacity: "0.85",
          }),
        );
        for (const error of errors) {
          catalogueList.append(
            el("div", `${error.file ?? "?"}: ${error.reason ?? "unknown reason"}`, {
              fontSize: "11px",
              opacity: "0.7",
            }),
          );
        }
      }
      if (!Array.isArray(entries) || entries.length === 0) {
        catalogueList.append(el("div", "The catalogue is empty."));
        return;
      }
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const manifest = entry.manifest && typeof entry.manifest === "object" ? entry.manifest : {};
        const id = manifest.id ?? "?";
        const name = manifest.name ?? id;
        const version = manifest.version ?? "?";
        const kind = manifest.runtime?.kind ?? "none";

        const row = el("div", null, {
          display: "flex",
          gap: "8px",
          alignItems: "center",
          padding: "4px 0",
          borderBottom: "1px solid rgba(128,128,128,0.25)",
        });
        const text = el("span", `${name} ${version} — runtime ${describeRuntime(kind, runtimes)}`, {
          flex: "1 1 auto",
          fontSize: "12px",
        });
        row.append(text);
        if (!installed.has(id)) {
          const install = el("button", "Install");
          install.type = "button";
          install.addEventListener("click", async () => {
            install.disabled = true;
            message.textContent = `Installing ${name}…`;
            const result = await client.installApp(id);
            install.disabled = false;
            if (result.ok) {
              message.textContent = `${name} installed. Review its permission requests below.`;
              await refresh();
            } else {
              message.textContent = `${name} could not be installed: ${result.reason ?? "unknown error"}.`;
            }
          });
          row.append(install);
        } else {
          row.append(el("span", "installed", { fontSize: "11px", opacity: "0.7" }));
        }
        catalogueList.append(row);
      }
    };

    // --- installed applications --------------------------------------------------

    const renderInstalled = (apps, runtimes) => {
      installedList.textContent = "";
      if (!Array.isArray(apps) || apps.length === 0) {
        installedList.append(el("div", "No applications are installed."));
        return;
      }
      for (const app of apps) {
        if (!app || typeof app !== "object") continue;
        const id = app.id ?? "?";
        const name = app.name ?? id;

        const card = el("div", null, {
          padding: "6px 0",
          borderBottom: "1px solid rgba(128,128,128,0.25)",
        });
        const head = el("div", null, { display: "flex", gap: "8px", alignItems: "center" });
        const title = el("span", `${name} ${app.version ?? "?"} — ${app.state ?? "unknown"}`, {
          flex: "1 1 auto",
          fontSize: "12px",
          fontWeight: "600",
        });
        head.append(title);

        const start = el("button", "Start");
        start.type = "button";
        start.addEventListener("click", async () => {
          start.disabled = true;
          message.textContent = `Starting ${name}…`;
          const result = await client.startApp(id);
          start.disabled = false;
          message.textContent = result.ok
            ? `${name} started.`
            : `${name} could not be started: ${result.reason ?? "unknown error"}.`;
          await refresh();
        });

        const stop = el("button", "Stop");
        stop.type = "button";
        stop.addEventListener("click", async () => {
          stop.disabled = true;
          message.textContent = `Stopping ${name}…`;
          const result = await client.stopApp(id);
          stop.disabled = false;
          message.textContent = result.ok
            ? `${name} stopped.`
            : `${name} could not be stopped: ${result.reason ?? "unknown error"}.`;
          await refresh();
        });

        const update = el("button", "Update");
        update.type = "button";
        update.addEventListener("click", async () => {
          update.disabled = true;
          message.textContent = `Updating ${name}…`;
          const result = await client.updateApp(id);
          update.disabled = false;
          message.textContent = result.ok
            ? `${name} updated.`
            : `${name} could not be updated: ${result.reason ?? "unknown error"}.`;
          await refresh();
        });

        const remove = el("button", "Remove");
        remove.type = "button";
        remove.addEventListener("click", async () => {
          remove.disabled = true;
          message.textContent = `Removing ${name}…`;
          const result = await client.removeApp(id);
          remove.disabled = false;
          message.textContent = result.ok
            ? `${name} removed. Its grants were revoked.`
            : `${name} could not be removed: ${result.reason ?? "unknown error"}.`;
          await refresh();
        });

        head.append(start, stop, update, remove);
        card.append(head);

        const details = el("div", "", { fontSize: "11px", opacity: "0.85", marginTop: "2px" });
        details.append(
          el("div", `runtime ${app.runtime ?? "none"} — ${describeRuntime(app.runtime ?? "none", runtimes)}`),
        );
        if (app.failureReason) {
          details.append(el("div", `failed: ${app.failureReason}`));
        }
        card.append(details);

        // The permission requests, with the approval controls.
        const requests = Array.isArray(app.permissions) ? app.permissions : [];
        if (requests.length > 0) {
          const list = el("div", "", { marginTop: "4px" });
          for (const request of requests) {
            if (!request || typeof request !== "object") continue;
            const row = el("div", null, {
              display: "flex",
              gap: "8px",
              alignItems: "center",
              padding: "2px 0",
            });
            const decision = request.decision ?? "pending";
            row.append(
              el("span", `${describeRequest(request)} — ${decision}`, {
                flex: "1 1 auto",
                fontSize: "12px",
              }),
            );
            if (decision === "pending") {
              const approve = el("button", "Approve");
              approve.type = "button";
              approve.addEventListener("click", async () => {
                approve.disabled = true;
                message.textContent = `Approving ${describeRequest(request)}…`;
                const result = await client.decideAppPermissions(id, [
                  { key: request.key, decision: "approved" },
                ]);
                approve.disabled = false;
                message.textContent = result.ok
                  ? "The permission was approved. A grant was created."
                  : `The permission could not be approved: ${result.reason ?? "unknown error"}.`;
                await refresh();
              });
              const deny = el("button", "Deny");
              deny.type = "button";
              deny.addEventListener("click", async () => {
                deny.disabled = true;
                message.textContent = `Denying ${describeRequest(request)}…`;
                const result = await client.decideAppPermissions(id, [
                  { key: request.key, decision: "denied" },
                ]);
                deny.disabled = false;
                message.textContent = result.ok
                  ? "The permission was denied."
                  : `The permission could not be denied: ${result.reason ?? "unknown error"}.`;
                await refresh();
              });
              row.append(approve, deny);
            } else if (request.decidedAt) {
              row.append(
                el("span", formatTime(request.decidedAt), { fontSize: "11px", opacity: "0.7" }),
              );
            }
            list.append(row);
          }
          card.append(list);
        }

        installedList.append(card);
      }
    };

    // --- refresh -----------------------------------------------------------------

    const refresh = async () => {
      setStatus("Loading…");
      if (!client.authenticated) {
        setStatus("unavailable — not signed in");
        catalogueList.textContent = "Sign in above to manage applications.";
        installedList.textContent = "";
        return;
      }
      const [catalogue, apps, runtimes] = await Promise.all([
        client.listCatalogue(),
        client.listApps(),
        client.listRuntimes(),
      ]);
      const runtimeList = runtimes.ok && Array.isArray(runtimes.data?.runtimes)
        ? runtimes.data.runtimes
        : [];

      if (catalogue.ok) {
        const entries = Array.isArray(catalogue.data?.entries) ? catalogue.data.entries : [];
        const errors = Array.isArray(catalogue.data?.errors) ? catalogue.data.errors : [];
        const installed = new Set(
          (Array.isArray(apps.data?.apps) ? apps.data.apps : [])
            .map((app) => app?.id)
            .filter((id) => typeof id === "string"),
        );
        renderCatalogue(entries, errors, runtimeList, installed);
      } else {
        catalogueList.textContent = `The catalogue could not be read: ${catalogue.reason ?? "unknown error"}.`;
      }

      if (apps.ok) {
        renderInstalled(Array.isArray(apps.data?.apps) ? apps.data.apps : [], runtimeList);
      } else {
        installedList.textContent = `The installed applications could not be read: ${apps.reason ?? "unknown error"}.`;
      }

      setStatus(`updated ${new Date().toISOString()}`);
    };

    refreshButton.addEventListener("click", () => {
      refresh().catch((error) => console.warn("[appmanager] Refresh failed:", error));
    });

    signIn.addEventListener("submit", async (event) => {
      event.preventDefault();
      const username = userInput.value.trim();
      const password = passwordInput.value;
      // The password is used for this request and then dropped from the field.
      passwordInput.value = "";
      setStatus("Signing in…");
      const result = await client.login(username, password);
      if (result.state === client.STATE.LIVE) {
        message.textContent = `Signed in as ${client.user ?? username}.`;
        await refresh();
      } else {
        message.textContent = `Sign-in failed: ${result.reason ?? "unknown error"}.`;
        setStatus("unavailable — not signed in");
      }
    });

    refresh().catch((error) => console.warn("[appmanager] Refresh failed:", error));

    // Stop polling when the window closes.
    const timer = setInterval(() => {
      refresh().catch(() => {});
    }, 15000);
    const unsubscribe = ros.events?.on?.("ros:window:closed", (event) => {
      if (event?.id === win?.dataset?.winId) {
        clearInterval(timer);
        unsubscribe?.();
      }
    });

    return win;
  },
};

// Register as a built-in app so it appears in the application launcher.
try {
  ros.apps?.register("applications", () => ros.appmanager.open());
} catch (error) {
  console.warn("[appmanager] Application registration failed:", error);
}
