// Notifications when an agent waits for you, on this device (Web Push; push.py on the server,
// the rest in sw.js). Uses app.js globals: $, store, toast, hosts, goTo, overview.
"use strict";
const pushBtn = $("pushmode"), pushNote = $("pushnote");
let pushOn = store.get("push", false);  // you turned them on here
let pushBusy = false;

// Why this browser can't, or "".
function pushMissing() {
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) return "";
  return /iPhone|iPad/.test(navigator.userAgent) ? "On an iPhone or iPad, add this page to the Home Screen first, then turn them on in there."
    : "This browser doesn't support notifications here. They need https.";
}
function showPush(problem = "") {
  const missing = pushMissing(), denied = !missing && Notification.permission === "denied";
  pushBtn.textContent = pushBusy ? "…" : pushOn && !missing && !denied ? "on" : "off";
  pushBtn.setAttribute("aria-pressed", String(pushOn && !missing && !denied));
  pushBtn.disabled = !!missing || pushBusy;
  pushNote.textContent = problem || missing || (denied ? "They're blocked for this site: allow them in the browser's site settings." : "When an agent needs you, also with the app closed. They go through your browser maker's push service, encrypted.");
  pushNote.classList.toggle("err", !!problem);
}
const fromB64 = (t) => Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
async function pushPost(body) {
  const r = await fetch("/api/push", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(r.status === 400 ? await r.text() : `the server said ${r.status}`);
  return r.json();
}
// The browser's subscription for this server, new if it has none or the server's key changed.
async function pushSubscribe() {
  const reg = await navigator.serviceWorker.ready, r = await fetch("/api/push", { cache: "no-store" });
  if (!r.ok) throw new Error(`the server said ${r.status}`);
  const { key, error } = await r.json();
  if (!key) throw new Error(error || "the server isn't set up for them");
  const want = fromB64(key);
  let sub = await reg.pushManager.getSubscription();
  const has = sub?.options?.applicationServerKey && new Uint8Array(sub.options.applicationServerKey);
  if (sub && (!has || has.length !== want.length || has.some((b, i) => b !== want[i]))) { await sub.unsubscribe(); sub = null; }
  return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
}
pushBtn.onclick = async () => {
  if (pushBusy) return;
  // Asked first, right in the tap: browsers ignore it later.
  const allowed = pushOn || Notification.requestPermission();
  pushBusy = true;
  showPush();
  let problem = "";
  try {
    if (pushOn && Notification.permission === "granted") {
      const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      pushOn = false;
      if (sub) { await pushPost({ off: sub.endpoint }); await sub.unsubscribe(); }
    } else if (await allowed === "granted") {
      const { ok } = await pushPost({ sub: await pushSubscribe(), test: true });
      pushOn = true;
      if (!ok) problem = "They're on, but the test couldn't be sent: see the server's log.";
    } else pushOn = false;
  } catch (e) {
    problem = `That didn't work: ${e.message}`;
  }
  store.set("push", pushOn);
  pushBusy = false;
  showPush(problem);
};
// Browsers replace a subscription now and then, and the server may have lost it.
async function pushRenew() {
  if (!pushOn || pushMissing() || Notification.permission !== "granted") return;
  try { await pushPost({ sub: await pushSubscribe() }); } catch { /* next time */ }
}
// What you've dealt with, here or elsewhere, needn't stay in the phone's list.
async function clearNotifications() {
  if (!pushOn || pushMissing() || document.visibilityState !== "visible") return;
  const reg = await navigator.serviceWorker.getRegistration();
  for (const n of await reg?.getNotifications() || []) {
    const { host: h, win } = n.data || {}, o = overview[h];
    if (!o?.ok) continue;
    const w = o.windows.find((x) => x.index === win), here = h === host && win === currentWindow(h);
    if (here || !w || !["approve", "question", "done"].includes(w.state)) n.close();
  }
}
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (e) => {
    const go = e.data?.go;
    if (go && hosts.includes(go.host)) goTo(go.host, go.win);
  });
}
document.addEventListener("visibilitychange", clearNotifications);
showPush();
setTimeout(pushRenew, 5000);
