// permissions.js — "Permissions" window for the rOS host service.
// Loaded as a userspace component. Grant data comes from the host service and is
// untrusted input: every value is rendered as text, never as HTML.

console.log("[permissions] Module loaded");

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

/** One line describing a grant, built from untrusted values as plain text. */
function describeGrant(grant) {
  if (!grant || typeof grant !== "object") return "unknown grant";
  const subject = grant.subject && typeof grant.subject === "object"
    ? `${grant.subject.type}:${grant.subject.id}`
    : "unknown subject";
  const object = grant.object && typeof grant.object === "object"
    ? `${grant.object.rootId}${grant.object.path ? `/${grant.object.path}` : ""}`
    : "unknown target";
  const actions = Array.isArray(grant.actions) ? grant.actions.join(", ") : "none";
  const mode = grant.mode ?? "unknown";
  const state = grant.revokedAt ? "revoked" : "active";
  return `${subject} — ${object} — ${actions} (${mode}) — ${state}`;
}

ros.permissions = {
  /** Open the Permissions window. */
  open() {
    const client = ros.hostclient;
    if (!client) {
      console.warn("[permissions] Host client module is not available");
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

    const rootsSection = el("div", null, {});
    const rootsHeading = el("div", "Storage roots", { fontWeight: "600" });
    const rootsList = el("div", "", { fontSize: "12px", opacity: "0.9" });
    rootsSection.append(rootsHeading, rootsList);

    const grantsSection = el("div", null, { flex: "1 1 auto", overflowY: "auto" });
    const grantsHeading = el("div", "Grants", { fontWeight: "600" });
    const grantsList = el("div", "", {});
    grantsSection.append(grantsHeading, grantsList);

    const message = el("div", "", { fontSize: "11px", opacity: "0.85" });

    content.append(toolbar, signIn, rootsSection, grantsSection, message);

    const win = ros.windows.open({ title: "Permissions", content, width: 560, height: 440 });

    const setStatus = (text) => {
      status.textContent = text;
    };

    const renderRoots = (roots) => {
      rootsList.textContent = "";
      if (!Array.isArray(roots) || roots.length === 0) {
        rootsList.textContent = "No storage roots are visible to this account.";
        return;
      }
      for (const root of roots) {
        if (!root || typeof root !== "object") continue;
        const kind = root.kind ?? "unknown";
        const scope = root.readOnly ? "read-only" : "read-write";
        const owner = root.owner ? ` — owner ${root.owner}` : "";
        rootsList.append(el("div", `${root.id ?? "?"}: ${root.label ?? root.id ?? "?"} (${kind}, ${scope})${owner}`));
      }
    };

    const renderGrants = (grants, canRevoke) => {
      grantsList.textContent = "";
      if (!Array.isArray(grants) || grants.length === 0) {
        grantsList.append(el("div", "No grants have been issued."));
        return;
      }
      for (const grant of grants) {
        if (!grant || typeof grant !== "object") continue;
        const row = el("div", null, {
          display: "flex",
          gap: "8px",
          alignItems: "center",
          padding: "3px 0",
          borderBottom: "1px solid rgba(128,128,128,0.25)",
        });
        const text = el("span", describeGrant(grant), { flex: "1 1 auto", fontSize: "12px" });
        row.append(text);
        if (!grant.revokedAt && canRevoke) {
          const revoke = el("button", "Revoke");
          revoke.type = "button";
          revoke.addEventListener("click", async () => {
            revoke.disabled = true;
            message.textContent = "Revoking…";
            const result = await client.revokeGrant(grant.id, "revoked from the desktop");
            revoke.disabled = false;
            if (result.ok) {
              message.textContent = "Grant revoked.";
              await refresh();
            } else {
              message.textContent = `The grant could not be revoked: ${result.reason ?? "unknown error"}.`;
            }
          });
          row.append(revoke);
        } else if (grant.revokedAt) {
          row.append(el("span", `revoked ${formatTime(grant.revokedAt)}`, { fontSize: "11px", opacity: "0.7" }));
        }
        grantsList.append(row);
      }
    };

    const refresh = async () => {
      setStatus("Loading…");
      if (!client.authenticated) {
        setStatus("unavailable — not signed in");
        rootsList.textContent = "Sign in above to review permissions.";
        grantsList.textContent = "";
        return;
      }
      const [roots, grants] = await Promise.all([client.listStorageRoots(), client.listGrants()]);
      if (!roots.ok) {
        rootsList.textContent = `Storage roots could not be read: ${roots.reason ?? "unknown error"}.`;
      } else {
        renderRoots(roots.data?.roots);
      }
      if (!grants.ok) {
        grantsList.textContent = `Grants could not be read: ${grants.reason ?? "unknown error"}.`;
      } else {
        const list = Array.isArray(grants.data?.grants) ? grants.data.grants : [];
        renderGrants(list, true);
      }
      setStatus(`updated ${new Date().toISOString()}`);
    };

    refreshButton.addEventListener("click", () => {
      refresh().catch((error) => console.warn("[permissions] Refresh failed:", error));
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

    refresh().catch((error) => console.warn("[permissions] Refresh failed:", error));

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
  ros.apps?.register("permissions", () => ros.permissions.open());
} catch (error) {
  console.warn("[permissions] Application registration failed:", error);
}
