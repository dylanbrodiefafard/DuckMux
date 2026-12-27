// Notifications when an agent waits for you, on this device (Web Push; push.py on the server,
// the rest in sw.js). Uses app.js globals: $, store, toast, hosts, goTo, overview.
"use strict";
const pushBtn = $("pushmode"), pushNote = $("pushnote");
let pushOn = store.get("push", false);  // you turned them on here
let pushBusy = false, pushProblem = "";

// Why this browser can't, or "".
function pushMissing() {
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) return "";
  return /iPhone|iPad/.test(navigator.userAgent) ? "On an iPhone or iPad, add this page to the Home Screen first, then turn them on in there."
    : "This browser doesn't support notifications here. They need https.";
}
function showPush(problem = pushProblem) {
  pushProblem = problem;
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
  const reg = await inTime(navigator.serviceWorker.ready, "the page's service worker didn't start"), r = await fetch("/api/push", { cache: "no-store" });
  if (!r.ok) throw new Error(`the server said ${r.status}`);
  const { key, error } = await r.json();
  if (!key) throw new Error(error || "the server isn't set up for them");
  const want = fromB64(key);
  let sub = await reg.pushManager.getSubscription();
  const has = sub?.options?.applicationServerKey && new Uint8Array(sub.options.applicationServerKey);
  if (sub && (!has || has.length !== want.length || has.some((b, i) => b !== want[i]))) { await sub.unsubscribe(); sub = null; }
  return sub || inTime(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want }), "the browser's push service didn't answer");
}
const inTime = (promise, problem) => Promise.race([promise, new Promise((_, no) => { setTimeout(() => no(new Error(problem)), 20000); })]);
async function pushTurnOn() {
  const { ok } = await pushPost({ sub: await pushSubscribe(), test: true });
  pushOn = true;
  return ok ? "" : "They're on, but the test couldn't be sent: see the server's log.";
}
// Only this browser knows why it can't: put it in the server's log too.
function pushFailed(e) {
  pushPost({ problem: `${e.name}: ${e.message}` }).catch(() => {});
  return `That didn't work: ${e.message}`;
}
pushBtn.onclick = async () => {
  if (pushBusy) return;
  // Asked first, right in the tap: browsers ignore it later.
  const allowed = pushOn || Notification.requestPermission();
  pushBusy = true;
  showPush("");
  let problem = "";
  try {
    if (pushOn && Notification.permission === "granted") {
      const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
      pushOn = false;
      store.set("pushoff", true);
      if (sub) { await pushPost({ off: sub.endpoint }); await sub.unsubscribe(); }
    } else if (await allowed === "granted") {
      store.set("pushoff", false);
      problem = await pushTurnOn();
    } else pushOn = false;
  } catch (e) {
    problem = pushFailed(e);
  }
  store.set("push", pushOn);
  pushBusy = false;
  showPush(problem);
};
// Browsers replace a subscription now and then, and the server may have lost it.
async function pushRenew() {
  if (pushMissing() || pushBusy || Notification.permission !== "granted") return;
  if (!pushOn) return pushAllowed();
  try { await pushPost({ sub: await pushSubscribe() }); } catch { /* next time */ }
}
// Allowed in the phone's own settings, not here: that's a yes too, unless you turned them off here.
async function pushAllowed() {
  if (store.get("pushoff", false) || pushProblem) return;
  pushBusy = true;
  showPush();
  let problem = "";
  try { problem = await pushTurnOn(); store.set("push", true); } catch (e) { problem = pushFailed(e); }
  pushBusy = false;
  showPush(problem);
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
document.addEventListener("visibilitychange", () => { if (!document.hidden && !pushOn) pushRenew(); });
showPush();
const pushTimer = setTimeout(pushRenew, 5000);  // the tests stop it
