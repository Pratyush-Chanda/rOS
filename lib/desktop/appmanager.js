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
  let text = `${root}${path} — ${access}`;
  if (request.kind === "network" && Number.isInteger(request.port) && request.port > 0) {
    // Stage 4: every published port lands on 127.0.0.1 (loopback) only; the
    // notice tells the approver the app is not reachable from other machines.
    text += ` · publishes port ${request.port} on 127.0.0.1 (loopback only)`;
  }
  return text;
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

    const isAdmin = () =>
      Array.isArray(client.permissions) && client.permissions.includes("system.admin");

    // The caller may manage an application when they own it, or are an administrator.
    const mayManage = (app) => isAdmin() || app.owner === client.user;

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

    const tabs = el("div", null, { display: "flex", gap: "6px", borderBottom: "1px solid rgba(128,128,128,0.25)", marginBottom: "6px" });
    const tabPanels = el("div", null, { flex: "1 1 auto", overflowY: "auto", display: "flex", flexDirection: "column", gap: "10px" });

    const catalogueSection = el("div", null, { flex: "1 1 auto", overflowY: "auto" });
    const catalogueHeading = el("div", "Available applications", { fontWeight: "600" });
    const catalogueList = el("div", "", {});
    catalogueSection.append(catalogueHeading, catalogueList);

    const installedSection = el("div", null, { flex: "1 1 auto", overflowY: "auto" });
    const installedHeading = el("div", "Installed applications", { fontWeight: "600" });
    const installedList = el("div", "", {});
    installedSection.append(installedHeading, installedList);

    const sharedSection = el("div", null, { flex: "1 1 auto", overflowY: "auto" });
    const sharedHeading = el("div", "Shared with me", { fontWeight: "600" });
    const sharedList = el("div", "", {});
    sharedSection.append(sharedHeading, sharedList);

    const importSection = el("div", null, { flex: "1 1 auto", overflowY: "auto" });
    const importHeading = el("div", "Import a CasaOS/Compose application", { fontWeight: "600" });
    const importHint = el("div", "Paste a Compose file (services pinned to image digests, ports published to 127.0.0.1 only, bind mounts inside configured storage roots).", { fontSize: "11px", opacity: "0.7", marginBottom: "6px" });
    const composeInput = el("textarea", null, { width: "100%", height: "120px", fontFamily: "monospace", fontSize: "12px", resize: "vertical", marginBottom: "6px" });
    composeInput.placeholder = "services:\n  web:\n    image: nginx@sha256:...\n    ports:\n      - \"8080:80\"\n";
    const translateButton = el("button", "Translate");
    translateButton.type = "button";
    const translateStatus = el("div", "", { fontSize: "11px", opacity: "0.85", marginBottom: "6px" });
    const importPreview = el("div", "", { fontSize: "12px", marginBottom: "6px" });
    const importButton = el("button", "Import selected");
    importButton.type = "button";
    importButton.disabled = true;
    const importResults = el("div", "", { fontSize: "12px", marginTop: "6px" });
    importSection.append(importHeading, importHint, composeInput, translateButton, translateStatus, importPreview, importButton, importResults);

    const message = el("div", "", { fontSize: "11px", opacity: "0.85" });

    content.append(toolbar, signIn, tabs, tabPanels, message);

    const win = ros.windows.open({ title: "Applications", content, width: 700, height: 600 });

    const setStatus = (text) => {
      status.textContent = text;
    };

    let selectedTab = "catalogue";
    const activateTab = (name) => {
      selectedTab = name;
      for (const button of tabs.querySelectorAll("button")) {
        button.style.fontWeight = button.dataset.tab === name ? "600" : "normal";
        button.style.opacity = button.dataset.tab === name ? "1" : "0.6";
      }
      for (const panel of tabPanels.children) panel.hidden = true;
      const panel = document.getElementById(`appmanager-${name}`);
      if (panel) panel.hidden = false;
    };

    const tabButton = (label, name) => {
      const button = el("button", label);
      button.type = "button";
      button.dataset.tab = name;
      button.addEventListener("click", () => {
        activateTab(name);
        refresh();
      });
      return button;
    };
    tabs.append(tabButton("Catalogue", "catalogue"), tabButton("Installed", "installed"), tabButton("Shared with me", "shared"), tabButton("Import Compose", "import"));

    for (const [name, section] of [["catalogue", catalogueSection], ["installed", installedSection], ["shared", sharedSection], ["import", importSection]]) {
      section.id = `appmanager-${name}`;
      section.hidden = true;
      tabPanels.append(section);
    }
    activateTab("catalogue");

    // --- shared dialogs -----------------------------------------------------------

    /** Open a transient modal dialog over the window content. */
    const openDialog = ({ title, content: dialogContent, onClose }) => {
      const overlay = el("div", null, {
        position: "fixed",
        inset: "0",
        background: "rgba(0,0,0,0.35)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: "1000",
      });
      const panel = el("div", null, {
        background: "#fff",
        border: "1px solid rgba(0,0,0,0.2)",
        borderRadius: "6px",
        padding: "12px 16px",
        width: "420px",
        boxSizing: "border-box",
      });
      const head = el("div", title, { fontWeight: "600", fontSize: "13px", marginBottom: "8px" });
      const close = el("button", "Close");
      close.type = "button";
      const finish = () => {
        window.removeEventListener("keydown", handleKey);
        overlay.remove();
        onClose?.();
      };
      const handleKey = (event) => { if (event.key === "Escape") finish(); };
      close.addEventListener("click", finish);
      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) finish();
      });
      window.addEventListener("keydown", handleKey);
      panel.append(head, dialogContent, close);
      overlay.append(panel);
      document.body.append(overlay);
      return { close: finish };
    };

    // --- catalogue ----------------------------------------------------------------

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

    /** Share/transfer dialog controls common to manageable applications. */
    const shareDialog = (app) => {
      const access = Array.isArray(app.access) ? app.access.slice() : [];
      const container = el("div", null, { display: "flex", flexDirection: "column", gap: "8px" });
      const list = el("div", null, { display: "flex", flexDirection: "column", gap: "4px" });
      const render = () => {
        list.textContent = "";
        if (access.length === 0) {
          list.append(el("div", "Not shared with anyone else.", { fontSize: "12px", opacity: "0.7" }));
        }
        for (const name of access) {
          const row = el("div", null, { display: "flex", gap: "6px", alignItems: "center" });
          row.append(el("span", name, { fontSize: "12px" }));
          const remove = el("button", "Remove");
          remove.type = "button";
          remove.addEventListener("click", async () => {
            remove.disabled = true;
            const result = await client.setAppAccess(app.id, { add: [], remove: [name] });
            remove.disabled = false;
            if (result.ok) {
              access.splice(access.indexOf(name), 1);
              render();
            } else {
              message.textContent = `${name} could not be unshared: ${result.reason ?? "unknown error"}.`;
            }
          });
          row.append(remove);
          list.append(row);
        }
      };
      render();
      const input = el("input");
      input.type = "text";
      input.placeholder = "User name to share with";
      const add = el("button", "Share");
      add.type = "button";
      add.addEventListener("click", async () => {
        const name = String(input.value ?? "").trim();
        input.value = "";
        if (!name) return;
        add.disabled = true;
        const result = await client.setAppAccess(app.id, { add: [name], remove: [] });
        add.disabled = false;
        if (result.ok) {
          if (!access.includes(name)) access.push(name);
          render();
        } else {
          message.textContent = `${name} could not be shared: ${result.reason ?? "unknown error"}.`;
        }
      });
      container.append(el("div", "Shared with:", { fontSize: "12px", fontWeight: "600", marginBottom: "4px" }), list, input, add);
      return { close: openDialog({ title: `Sharing ${app.name}`, content: container }) };
    };

    const transferDialog = (app) => {
      const container = el("div", null, { display: "flex", flexDirection: "column", gap: "8px" });
      const hint = el("div", "Ownership moves to the named user. Their application quota is checked first.", { fontSize: "11px", opacity: "0.7" });
      const input = el("input");
      input.type = "text";
      input.placeholder = "New owner user name";
      const transfer = el("button", "Transfer ownership");
      transfer.type = "button";
      transfer.addEventListener("click", async () => {
        const owner = String(input.value ?? "").trim();
        input.value = "";
        if (!owner) return;
        transfer.disabled = true;
        const result = await client.transferAppOwner(app.id, owner);
        transfer.disabled = false;
        if (result.ok) {
          message.textContent = `${app.name} is now owned by ${owner}.`;
        } else {
          message.textContent = `Could not transfer ${app.name}: ${result.reason ?? "unknown error"}.`;
        }
      });
      container.append(hint, input, transfer);
      return { close: openDialog({ title: `Transfer ${app.name}`, content: container }) };
    };

    /** One installed-application card. `manageable` gates owner-only controls. */
    const renderAppCard = (app, runtimes, manageable) => {
      if (!app || typeof app !== "object") return null;
      const id = app.id ?? "?";
      const name = app.name ?? id;

      const card = el("div", null, {
        padding: "6px 0",
        borderBottom: "1px solid rgba(128,128,128,0.25)",
      });
      const head = el("div", null, { display: "flex", gap: "8px", alignItems: "center" });
      const chips = el("div", null, { display: "flex", gap: "6px", alignItems: "center", marginLeft: "auto" });
      if (app.source === "compose") {
        chips.append(el("span", "compose import", { fontSize: "10px", opacity: "0.7", padding: "1px 4px", border: "1px solid rgba(0,0,0,0.15)", borderRadius: "3px" }));
      }
      if (app.owner === client.user) chips.append(el("span", "you own this", { fontSize: "10px", opacity: "0.7" }));
      const title = el("span", `${name} ${app.version ?? "?"} — ${app.state ?? "unknown"}`, {
        flex: "1 1 auto",
        fontSize: "12px",
        fontWeight: "600",
      });
      head.append(title, chips);
      card.append(head);

      const ports = Array.isArray(app.allocatedPorts) ? app.allocatedPorts : [];
      const portLinks = el("div", null, { display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "2px" });
      for (const port of ports) {
        const link = el("a", `Open http://127.0.0.1:${port}/`);
        link.type = "button";
        link.href = `http://127.0.0.1:${port}/`;
        link.target = "_blank";
        link.rel = "noreferrer noopener";
        Object.assign(link.style, { fontSize: "11px", padding: "1px 6px", border: "1px solid rgba(0,0,0,0.25)", borderRadius: "3px", textDecoration: "none", color: "inherit" });
        portLinks.append(link);
      }
      if (ports.length > 0) card.append(portLinks);

      const buttons = el("div", null, { display: "flex", gap: "6px", marginTop: "6px" });
      const action = (label, run) => {
        const button = el("button", label);
        button.type = "button";
        button.addEventListener("click", async () => {
          button.disabled = true;
          message.textContent = `${label.toLowerCase()}ing ${name}…`;
          const result = await run();
          button.disabled = false;
          message.textContent = result.ok ? `${name} ${label.toLowerCase()}ed.` : `${name} could not be ${label.toLowerCase()}ed: ${result.reason ?? "unknown error"}.`;
          if (result.ok) await refresh();
        });
        return button;
      };

      const startButton = action("Start", () => client.startApp(id));
      const stopButton = action("Stop", () => client.stopApp(id));
      buttons.append(startButton, stopButton);

      if (manageable) {
        buttons.append(action("Update", () => client.updateApp(id)));
        buttons.append(action("Rollback", () => client.rollbackApp(id)));
        buttons.append(action("Remove", () => client.removeApp(id)));
        const shareButton = el("button", "Share");
        shareButton.type = "button";
        shareButton.addEventListener("click", () => shareDialog(app));
        buttons.append(shareButton);
        const transferButton = el("button", "Transfer");
        transferButton.type = "button";
        transferButton.addEventListener("click", () => transferDialog(app));
        buttons.append(transferButton);
      }
      card.append(buttons);

      const details = el("div", "", { fontSize: "11px", opacity: "0.85", marginTop: "2px" });
      details.append(
        el("div", `runtime ${app.runtime?.kind ?? "none"} — ${describeRuntime(app.runtime?.kind ?? "none", runtimes)}`),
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
          const networkNotice = request.kind === "network" && Number.isInteger(request.port) && request.port > 0;
          row.append(
            el("span", `${describeRequest(request)} — ${request.decision ?? "pending"}`, {
              flex: "1 1 auto",
              fontSize: "12px",
            }),
          );
          if (networkNotice) {
            row.append(
              el("span", "loopback only", {
                fontSize: "10px",
                opacity: "0.6",
                marginLeft: "6px",
                padding: "1px 4px",
                border: "1px solid rgba(0,0,0,0.15)",
                borderRadius: "3px",
              }),
            );
          }
          if (request.decision === "pending" && manageable) {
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
            row.append(el("span", formatTime(request.decidedAt), { fontSize: "11px", opacity: "0.7" }));
          }
          list.append(row);
        }
        card.append(list);
      }

      installedList.append(card);
      return card;
    };

    const renderInstalled = (apps, runtimes) => {
      installedList.textContent = "";
      if (!Array.isArray(apps) || apps.length === 0) {
        installedList.append(el("div", "No applications are installed."));
        return;
      }
      for (const app of apps) renderAppCard(app, runtimes, mayManage(app));
    };

    const renderShared = (apps, runtimes) => {
      sharedList.textContent = "";
      if (!Array.isArray(apps) || apps.length === 0) {
        sharedList.append(el("div", "No applications are shared with you."));
        return;
      }
      for (const app of apps) renderAppCard(app, runtimes, mayManage(app));
    };

    // --- Compose import -----------------------------------------------------------

    let importServices = [];

    const renderImportPreview = () => {
      importPreview.textContent = "";
      if (!Array.isArray(importServices) || importServices.length === 0) {
        importPreview.append(el("div", "Translated services appear here."));
        importButton.disabled = true;
        return;
      }
      let selected = 0;
      for (const service of importServices) {
        const manifest = service.manifest;
        const row = el("div", null, {
          display: "flex",
          gap: "8px",
          alignItems: "start",
          padding: "4px 0",
          borderBottom: "1px solid rgba(128,128,128,0.15)",
        });
        const checked = service.selected !== false;
        if (checked) selected += 1;
        const box = el("input");
        box.type = "checkbox";
        box.checked = checked;
        box.addEventListener("change", () => {
          service.selected = box.checked;
          importButton.disabled = importServices.every((s) => s.selected === false);
        });
        const text = el("span", null, { flex: "1 1 auto", fontSize: "12px" });
        const lines = [`${manifest.name ?? service.name} (${manifest.id ?? service.name})`];
        lines.push(`image ${manifest.provenance?.image ?? manifest.runtime?.image ?? "?"}`);
        const inbound = Array.isArray(manifest.permissions?.network?.inboundPorts) ? manifest.permissions.network.inboundPorts : [];
        const ports = inbound.map((entry) => (typeof entry === "number" ? entry : entry.hostPort));
        if (ports.length > 0) lines.push(`ports ${ports.join(", ")} on 127.0.0.1`);
        const grants = Array.isArray(manifest.permissions?.storage) ? manifest.permissions.storage : [];
        if (grants.length > 0) lines.push(`storage ${grants.map((g) => `${g.root}:${g.path || "/"}`).join(", ")}`);
        text.textContent = lines.join("  ·  ");
        const status = el("span", "", { fontSize: "11px", opacity: "0.7", marginLeft: "8px", minWidth: "140px", display: "inline-block" });
        row.append(box, text, status);
        service.statusNode = status;
        importPreview.append(row);
      }
      importButton.disabled = selected === 0;
    };

    const setImportStatus = (name, text) => {
      for (const service of importServices) {
        if (service.name === name && service.statusNode) service.statusNode.textContent = text;
      }
    };

    translateButton.addEventListener("click", async () => {
      const compose = composeInput.value;
      if (!compose) {
        translateStatus.textContent = "Paste a Compose document first.";
        return;
      }
      translateButton.disabled = true;
      translateStatus.textContent = "Translating…";
      importPreview.textContent = "";
      importResults.textContent = "";
      importServices = [];
      importButton.disabled = true;
      try {
        const result = await client.translateCompose(compose);
        if (!result.ok) {
          translateStatus.textContent = `Translation refused: ${result.reason}${result.detail ? `: ${result.detail}` : ""}.`;
          translateButton.disabled = false;
          return;
        }
        const manifests = Array.isArray(result.data?.manifests) ? result.data.manifests : [];
        importServices = manifests.map((entry) => ({ name: entry.name, manifest: entry.manifest, selected: true }));
        translateStatus.textContent = `Translated ${importServices.length} service(s).`;
        renderImportPreview();
      } catch (error) {
        translateStatus.textContent = `Translation failed: ${error?.message ?? "unknown error"}.`;
      } finally {
        translateButton.disabled = false;
      }
    });

    importButton.addEventListener("click", async () => {
      const selected = importServices.filter((service) => service.selected !== false);
      importResults.textContent = "";
      importButton.disabled = true;
      let completed = 0;
      for (const service of selected) {
        const id = service.manifest.id;
        setImportStatus(id, "importing…");
        const document = {
          version: 1,
          kind: "application",
          id,
          manifest: service.manifest,
          permissions: [],
          provenance: service.manifest.provenance ?? { image: null, digest: null },
        };
        let result = await client.importDocument(document);
        if (result.ok) {
          setImportStatus(id, "imported — applying…");
          result = await client.applyImportCandidate(id);
        }
        if (result.ok) {
          setImportStatus(id, "installing…");
          result = await client.installApp(id);
        }
        if (result.ok) {
          setImportStatus(id, "installed.");
          completed += 1;
        } else {
          setImportStatus(id, `failed: ${result.reason ?? "unknown error"}.`);
        }
      }
      importResults.textContent = `Imported ${completed} of ${selected.length} service(s).`;
      if (completed > 0) await refresh();
      importButton.disabled = false;
    });

    // --- refresh ------------------------------------------------------------------

    const refresh = async () => {
      setStatus("Loading…");
      if (!client.authenticated) {
        setStatus("unavailable — not signed in");
        catalogueList.textContent = "Sign in above to manage applications.";
        installedList.textContent = "";
        sharedList.textContent = "";
        return;
      }
      const [catalogue, apps, runtimes, shared] = await Promise.all([
        client.listCatalogue(),
        client.listApps(),
        client.listRuntimes(),
        client.listApps({ mine: false, shared: true }),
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

      if (shared.ok) {
        renderShared(Array.isArray(shared.data?.apps) ? shared.data.apps : [], runtimeList);
      } else {
        sharedList.textContent = `The shared applications could not be read: ${shared.reason ?? "unknown error"}.`;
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
