// BB Studio fork: the headless approver's sign-in page, served by the server
// at /api/v1/fork/headless so it needs nothing from the app bundle.
export const HEADLESS_PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export const HEADLESS_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BB Studio passkey</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 28rem; margin: 3rem auto; padding: 0 1rem; color: #222; background: #fafafa; }
  @media (prefers-color-scheme: dark) { body { color: #eee; background: #161616; } input { color: #eee; background: #222; border-color: #444; } }
  h1 { font-size: 1.3rem; }
  button, input { font: inherit; padding: .5rem .75rem; border-radius: .4rem; }
  input { border: 1px solid #bbb; width: 100%; box-sizing: border-box; margin: .25rem 0 .75rem; }
  button { border: 0; background: #3b5bdb; color: #fff; cursor: pointer; margin-right: .5rem; }
  button.secondary { background: transparent; color: inherit; border: 1px solid #888; }
  section[hidden] { display: none; }
  #message { min-height: 1.5em; }
  ul { padding-left: 1.2rem; }
</style>
<script src="/api/v1/fork/headless/page.js" defer></script>
</head>
<body>
<h1>BB Studio passkey</h1>
<p id="state">Loading…</p>
<section id="enroll" hidden>
  <label for="code">Enrollment code</label>
  <input id="code" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false">
  <label for="name">Passkey name</label>
  <input id="name" value="Passkey">
  <button id="enroll-button" type="button">Create passkey</button>
</section>
<section id="signin" hidden>
  <button id="signin-button" type="button">Sign in with passkey</button>
</section>
<section id="signed-in" hidden>
  <button id="add-button" type="button" class="secondary">Add another passkey</button>
  <button id="signout-button" type="button" class="secondary">Sign out</button>
  <p><a href="/">Open BB Studio</a></p>
</section>
<p id="message" role="status"></p>
<ul id="passkeys"></ul>
</body>
</html>
`;

export const HEADLESS_PAGE_SCRIPT = `"use strict";
(() => {
  const API = "/api/v1/fork/headless";
  const $ = (id) => document.getElementById(id);
  const b64 = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const bytes = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const say = (text) => { $("message").textContent = text; };
  async function post(path, body) {
    const response = await fetch(API + path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || data.message || "Request failed (" + response.status + ")");
    return data;
  }
  async function load() {
    const status = await (await fetch(API + "/status", { credentials: "same-origin" })).json();
    $("enroll").hidden = !status.enrollmentOpen || status.signedIn;
    $("signin").hidden = status.passkeys.length === 0 || status.signedIn;
    $("signed-in").hidden = !status.signedIn;
    $("state").textContent = status.signedIn ? "Signed in. This browser can answer approvals and use app-only actions." : status.passkeys.length === 0 ? (status.enrollmentOpen ? "No passkey yet." : "No passkey yet. Enrollment is closed; restart the server for a new code.") : "Signed out.";
    $("passkeys").replaceChildren(...status.passkeys.map((key) => { const li = document.createElement("li"); li.textContent = key.name + " · " + new Date(key.createdAt).toLocaleString(); return li; }));
  }
  async function enroll(withCode) {
    say("");
    const code = withCode ? $("code").value : undefined;
    const options = await post("/register/options", { code });
    const credential = await navigator.credentials.create({ publicKey: {
      challenge: bytes(options.challenge),
      rp: { id: options.rpId, name: "BB Studio" },
      user: { id: bytes(options.userId), name: "bb-studio", displayName: "BB Studio" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -8 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
      excludeCredentials: options.exclude.map((id) => ({ type: "public-key", id: bytes(id) })),
      attestation: "none",
      timeout: 120000,
    } });
    const response = credential.response;
    await post("/register", {
      code,
      challenge: options.challenge,
      credentialId: b64(credential.rawId),
      clientDataJSON: b64(response.clientDataJSON),
      authenticatorData: b64(response.getAuthenticatorData()),
      publicKey: b64(response.getPublicKey()),
      algorithm: response.getPublicKeyAlgorithm(),
      name: $("name").value || "Passkey",
    });
    say("Passkey created.");
    if (withCode) await signIn();
    await load();
  }
  async function signIn() {
    say("");
    const options = await post("/login/options");
    const credential = await navigator.credentials.get({ publicKey: {
      challenge: bytes(options.challenge),
      rpId: options.rpId,
      allowCredentials: options.allow.map((id) => ({ type: "public-key", id: bytes(id) })),
      userVerification: "required",
      timeout: 120000,
    } });
    const response = credential.response;
    await post("/login", {
      challenge: options.challenge,
      credentialId: b64(credential.rawId),
      clientDataJSON: b64(response.clientDataJSON),
      authenticatorData: b64(response.authenticatorData),
      signature: b64(response.signature),
    });
    say("Signed in.");
    await load();
  }
  const run = (task) => () => task().catch((error) => say(error.message || String(error)));
  document.addEventListener("DOMContentLoaded", () => {
    $("enroll-button").addEventListener("click", run(() => enroll(true)));
    $("add-button").addEventListener("click", run(() => enroll(false)));
    $("signin-button").addEventListener("click", run(signIn));
    $("signout-button").addEventListener("click", run(async () => { await post("/logout"); say("Signed out."); await load(); }));
    run(load)();
  });
})();
`;
