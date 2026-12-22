window.SQUADLINK_FIREBASE = {
  apiKey: "AIzaSyC9V2EJpDG5rRMIiyDCETEO757GkxUMDZU",
  authDomain: "squadlink-a7cfc.firebaseapp.com",
  projectId: "squadlink-a7cfc",
  messagingSenderId: "910777578359",
  appId: "1:910777578359:web:72b3238a0424736c39a772"
};
/* Firebase console > Project settings > Cloud Messaging > Web Push certificates > Generate key pair */
window.SQUADLINK_VAPID = "BBs-vCyQ4P4JYp7N02ZiXtC5xmgjqb5uh0GJmk1Ymo_LBXc7tLzXiThIJMLW91D3eOauYeJvDHvvKrNfZFEcqUQ";

(function () {
  var $ = function (id) { return document.getElementById(id); };
  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  };
  var LOBBY_URL = location.origin + location.pathname;
  var STYLES = ["Friendly", "Competitive"];
  var LEVELS = ["Any level", "Beginner", "Intermediate", "Advanced"];
  var KEEP_MS = 900000;      /* rooms stay in the database 15 min past expiry, then TTL removes them */
  var FLAG_KEEP_MS = 10800000;
  var EF_PACKAGE = "jp.konami.pesam";  /* eFootball's Android package name. Change here if it ever differs. */

  var db = null, myId = null, canWrite = true, loaded = false, flagsLoaded = false, busy = false;
  var rooms = [], flagDocs = [], flags = new Map(), nextExpiry = Infinity, noteKind = "";
  var notified = new Set(), dismissed = new Set(), expiring = new Set();
  var firstSnap = true, cleaned = false;
  var linkId = (location.hash.match(/^#room=([\w-]+)/) || [])[1] || "", linkDone = false;
  var audioCtx = null, titleTimer = null, username = "", baseTitle = "Squadlink";
  var wakeLock = null, keepNode = null, hostingWait = false;
  var prefs = { sound: true, vibe: true, lobby: "off" };
  try { Object.assign(prefs, JSON.parse(store.get("sl_prefs") || "{}")); } catch (e) {}
  function savePrefs() { store.set("sl_prefs", JSON.stringify(prefs)); }
  var lastLobbyAt = 0, invited = new Set(), openNow = [];
  try { JSON.parse(store.get("sl_done") || "[]").forEach(function (k) { dismissed.add(k); }); } catch (e) {}

  function ts(ms) { return firebase.firestore.Timestamp.fromMillis(ms); }

  function h(tag, props) {
    var el = document.createElement(tag);
    if (props) for (var k in props) {
      var v = props[k];
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.indexOf("on") === 0) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (var i = 2; i < arguments.length; i++) {
      var kid = arguments[i];
      if (kid == null) continue;
      if (Array.isArray(kid)) kid.forEach(function (x) { if (x != null) el.append(x); });
      else el.append(kid);
    }
    return el;
  }
  function fmt(ms) {
    var s = Math.max(0, Math.ceil(ms / 1000));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }
  function avatar(name) {
    var hue = 0;
    for (var i = 0; i < name.length; i++) hue = (hue * 31 + name.charCodeAt(i)) % 360;
    var a = h("span", { class: "avatar", "aria-hidden": "true", text: (name.trim()[0] || "?").toUpperCase() });
    a.style.background = "hsl(" + hue + " 52% 40%)";
    return a;
  }
  function toast(msg, kind) {
    var t = h("div", { class: "toast " + (kind || ""), text: msg });
    $("toasts").append(t);
    setTimeout(function () { t.remove(); }, 6500);
  }
  function setNote(msg, kind) {
    noteKind = msg ? (kind || "") : "";
    $("note").hidden = !msg;
    $("note").textContent = msg || "";
  }
  function myTag() { return username; }
  function requireTag() {
    if (username.length >= 2) return true;
    openName();
    return false;
  }
  function levelOf(r) { return r.level || "Any level"; }
  function metaOf(r) { return r.style + " · " + levelOf(r) + " · " + (r.platform || "Mobile"); }
  function tag(t) { return h("span", { class: "tag", text: t }); }
  function reservedNow(r) { return !!(r.reservedFor && r.reservedUntil > Date.now()); }
  function reduceMotion() { try { return matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { return false; } }
  function nextMatch(r) {
    dismissed.add(r.id + ":" + r.joinedAt);
    var lv = levelOf(r);
    $("levelFilter").value = lv === "Any level" ? "all" : lv;
    render();
    var first = document.querySelector("#list .room:not(.skel):not(.leaving)");
    $("openCol").scrollIntoView({ block: "start", behavior: "smooth" });
    if (first) { first.classList.add("pick"); setTimeout(function () { first.classList.remove("pick"); }, 4000); }
    else toast("No open rooms at your level yet. Turn on new-room alerts in Alerts & sound and we'll tell you.", "warn");
  }

  /* Alerts for the host */
  function ensureAudio() {
    try {
      if (!audioCtx) { var AC = window.AudioContext || window.webkitAudioContext; if (AC) audioCtx = new AC(); }
      if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
    } catch (e) {}
  }
  function beep() {
    if (!prefs.sound) return;
    try {
      ensureAudio();
      if (!audioCtx) return;
      var t = audioCtx.currentTime;
      [660, 880, 660, 880].forEach(function (f, i) {
        var o = audioCtx.createOscillator(), g = audioCtx.createGain(), s = t + i * 0.2;
        o.type = "sine"; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, s);
        g.gain.exponentialRampToValueAtTime(0.3, s + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, s + 0.17);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(s); o.stop(s + 0.19);
      });
    } catch (e) {}
  }
  function vibrate(p) { try { if (prefs.vibe && navigator.vibrate) navigator.vibrate(p); } catch (e) {} }
  function alertHost(name) {
    beep();
    vibrate([200, 100, 200, 100, 200]);
    if (!document.hidden) return;
    var n = 0;
    clearInterval(titleTimer);
    titleTimer = setInterval(function () {
      n++;
      document.title = n % 2 ? name + " joined your room" : baseTitle;
      if (n % 3 === 0) beep();
      if (!document.hidden || n > 60) { clearInterval(titleTimer); document.title = baseTitle; }
    }, 1000);
  }
  function tone(list, gap, vol) {
    if (!prefs.sound) return;
    try {
      ensureAudio();
      if (!audioCtx) return;
      var t = audioCtx.currentTime;
      list.forEach(function (f, i) {
        var o = audioCtx.createOscillator(), g = audioCtx.createGain(), st = t + i * gap;
        o.type = "sine"; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, st);
        g.gain.exponentialRampToValueAtTime(vol, st + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, st + gap + 0.08);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(st); o.stop(st + gap + 0.1);
      });
    } catch (e) {}
  }
  function chime() { tone([523, 784], 0.12, 0.25); }
  function ping() { tone([880], 0.12, 0.18); }
  function flashTitle(msg) {
    if (!document.hidden) return;
    var n = 0;
    clearInterval(titleTimer);
    titleTimer = setInterval(function () {
      n++;
      document.title = n % 2 ? msg : baseTitle;
      if (!document.hidden || n > 30) { clearInterval(titleTimer); document.title = baseTitle; }
    }, 1000);
  }
  function lobbyAlert(d) {
    if (prefs.lobby === "off" || hostingWait) return;
    if (prefs.lobby !== "any" && levelOf(d) !== "Any level" && levelOf(d) !== prefs.lobby) return;
    if (Date.now() - lastLobbyAt < 8000) return;
    lastLobbyAt = Date.now();
    ping(); vibrate(60);
    toast(d.hostTag + " just opened a room (" + levelOf(d) + ").", "good");
    flashTitle(d.hostTag + " opened a room");
  }
  async function holdScreen(on) {
    try {
      if (on && navigator.wakeLock && !wakeLock && !document.hidden) {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener("release", function () { wakeLock = null; });
      } else if (!on && wakeLock) {
        var w = wakeLock; wakeLock = null; await w.release();
      }
    } catch (e) { wakeLock = null; }
  }
  function keepAlive(on) {
    try {
      if (on && audioCtx && !keepNode) {
        var o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.frequency.value = 30; g.gain.value = 0.0008;
        o.connect(g); g.connect(audioCtx.destination); o.start();
        keepNode = { o: o, g: g };
      } else if (!on && keepNode) {
        keepNode.o.stop(); keepNode.g.disconnect(); keepNode = null;
      }
    } catch (e) { keepNode = null; }
  }

  /* Push alerts: the device token is saved in hosts/{myId}; a Cloud Function sends the push when someone joins */
  async function enablePush() {
    try {
      var vapid = window.SQUADLINK_VAPID;
      if (!db || !("Notification" in window) || !("serviceWorker" in navigator) || !firebase.messaging.isSupported()) {
        toast("This browser doesn't support push alerts. On iPhone, add Squadlink to your Home Screen first.", "warn"); return;
      }
      if (!vapid || /^PASTE/.test(vapid)) { toast("Push alerts aren't set up yet.", "warn"); return; }
      if (await Notification.requestPermission() !== "granted") {
        toast("Alerts are off. You can allow them in your browser settings.", "warn"); return;
      }
      var reg = await navigator.serviceWorker.register("firebase-messaging-sw.js");
      var token = await firebase.messaging().getToken({ vapidKey: vapid, serviceWorkerRegistration: reg });
      await firebase.firestore().doc("hosts/" + myId).set({ token: token, at: Date.now() });
      store.set("sl_push", "1");
      toast("Push alerts are on for this device.", "good");
      render();
    } catch (ex) {
      toast("Couldn't turn on push alerts. Try again.", "bad");
    }
  }

  /* Who's online: each open page writes a heartbeat; the count is everyone seen in the last 90 seconds */
  function beat() {
    if (!db || !canWrite || document.hidden) return Promise.resolve();
    var now = Date.now();
    return firebase.firestore().doc("presence/" + myId).set({ lastSeen: now, expireAt: ts(now + 600000) })
      .catch(function (e) { console.error("Squadlink: presence write failed. Check the presence rules.", e); });
  }
  /* Real count: a server-side count of everyone with a heartbeat in the last 70 seconds.
     The Firebase compat SDK has no count(), so this calls Firestore's aggregation endpoint directly
     (billed as about 1 read per poll). If that fails, it falls back to reading at most 100 docs. */
  async function countPresence(cut) {
    var user = firebase.auth().currentUser;
    if (!user) throw new Error("not signed in");
    var tok = await user.getIdToken();
    var r = await fetch("https://firestore.googleapis.com/v1/projects/" + window.SQUADLINK_FIREBASE.projectId + "/databases/(default)/documents:runAggregationQuery", {
      method: "POST",
      headers: { "Authorization": "Bearer " + tok, "Content-Type": "application/json" },
      body: JSON.stringify({ structuredAggregationQuery: {
        structuredQuery: { from: [{ collectionId: "presence" }], where: { fieldFilter: { field: { fieldPath: "lastSeen" }, op: "GREATER_THAN", value: { integerValue: String(cut) } } } },
        aggregations: [{ alias: "n", count: {} }]
      } })
    });
    if (!r.ok) throw new Error("count http " + r.status);
    var j = await r.json();
    return Number(j[0].result.aggregateFields.n.integerValue);
  }
  async function countOnline() {
    if (!db || document.hidden) return;
    var cut = Date.now() - 70000, n, more = false;
    try { n = await countPresence(cut); }
    catch (e1) {
      try {
        var snap = await firebase.firestore().collection("presence").where("lastSeen", ">", cut).limit(100).get();
        n = snap.size; more = snap.size >= 100;
      } catch (e2) { console.error("Squadlink: couldn't read the online count. Check the presence rules.", e2); }
    }
    if (typeof n !== "number" || isNaN(n)) n = 1;
    n = Math.max(1, n); /* you are on the site, so at least 1 */
    var label = n === 1 ? "1 person online" : n.toLocaleString() + (more ? "+" : "") + " people online";
    var el = $("onlineN");
    if (el.textContent !== label) {
      el.textContent = label;
      var pill = $("online");
      pill.classList.remove("bump"); void pill.offsetWidth; pill.classList.add("bump");
    }
  }
  function leave() {
    try { if (db && canWrite && myId) firebase.firestore().doc("presence/" + myId).delete(); } catch (e) {}
  }

  /* Open the eFootball app after a code is copied (Android only; elsewhere we show a hint). */
  function openGame() {
    if (/android/i.test(navigator.userAgent || "")) {
      toast("Code copied. Opening eFootball. Paste it in, then come back here.", "good");
      setTimeout(function () {
        location.href = "intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=" + EF_PACKAGE + ";end";
      }, 350);
    } else {
      toast("Code copied. Open eFootball and paste it in the room code box.", "good");
    }
  }

  /* Copy helpers */
  function fallbackCopy(text) {
    try {
      var ta = h("textarea", { class: "sr", readonly: "" });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      var ok = document.execCommand && document.execCommand("copy");
      ta.remove();
      return !!ok;
    } catch (e) { return false; }
  }
  function copyButton(getText, label, doneLabel, extra, onCopied) {
    var b = h("button", { class: "btn ghost " + (extra || ""), type: "button", text: label });
    function done(msg) { b.textContent = msg; setTimeout(function () { b.textContent = label; }, 1800); }
    b.addEventListener("click", async function () {
      var text = getText(), ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch (e) { ok = fallbackCopy(text); }
      done(ok ? doneLabel : "Press and hold to copy");
      if (ok && onCopied) onCopied();
    });
    return b;
  }
  function codeRow(code, launch) {
    var codeEl = h("code", { class: "code", text: code });
    return h("div", { class: "ticket" },
      h("div", { class: "ticket-main" }, h("span", { class: "mini", text: "Room code" }), codeEl),
      launch
        ? copyButton(function () { return code; }, "Copy & open game", "Copied", "copy", openGame)
        : copyButton(function () { return code; }, "Copy", "Copied", "copy"));
  }
  function meter(r) {
    return h("div", { class: "meter" }, h("i", { "data-meter": r.expiresAt, "data-total": r.minutes * 60000 }));
  }
  function timeEl(r) {
    return h("span", { class: "time", role: "timer", "data-exp": r.expiresAt, text: fmt(r.expiresAt - Date.now()) });
  }
  function shareMsg(r) {
    return "I'm hosting an eFootball room on Squadlink right now (" + r.style + ", " + levelOf(r) + ", " + (r.platform || "Mobile") + "). Join before the code expires.";
  }
  function shareText(r) { return shareMsg(r) + " " + LOBBY_URL + "#room=" + r.id; }

  /* Flags ("Code didn't work") */
  function flagCount(r) {
    var s = flags.get(r.id);
    if (!s) return 0;
    var n = 0; s.forEach(function (by) { if (by !== r.hostId) n++; });
    return n;
  }
  function flaggedByMe(r) { var s = flags.get(r.id); return !!(s && s.has(myId)); }

  /* Cards */
  function roomCard(r) {
    var join = h("button", { class: "btn primary", type: "button", text: "I've used the code", onclick: function () { joinRoom(r); } });
    var bad = h("button", { class: "btn ghost", type: "button", text: "Code didn't work", onclick: function () { reportRoom(r); } });
    if (!canWrite || !db) { join.disabled = true; bad.disabled = true; }
    var inv = reservedNow(r) && r.reservedFor === myId;
    return h("article", { class: "room" + (r.id === linkId ? " pick" : "") + (inv ? " invite" : ""), id: "room-" + r.id },
      inv ? h("span", { class: "state good" }, h("span", { class: "dot pulse", "aria-hidden": "true" }), "Rematch invite. Held for you.") : null,
      h("div", { class: "room-top" }, avatar(r.hostTag),
        h("div", { class: "who" }, h("strong", { text: r.hostTag }), h("span", { class: "tags" }, tag(r.style), tag(levelOf(r)), tag(r.platform || "Mobile"))),
        timeEl(r)),
      meter(r), codeRow(r.code, true),
      h("div", { class: "btns" }, join, bad));
  }
  function myRoomCard(r) {
    if (r.status === "joined") {
      return h("article", { class: "room joined" },
        h("span", { class: "state good" }, h("span", { class: "dot", "aria-hidden": "true" }), "Player joined"),
        h("h3", { text: r.joinedTag + " is in your room" }),
        h("p", { class: "muted", text: "Open eFootball and start the match. After the game, tap Rematch to hold your room for the same player, or open it to anyone." }),
        codeRow(r.code),
        h("div", { class: "btns" },
          h("button", { class: "btn primary", type: "button", text: "Rematch " + r.joinedTag, onclick: function () { playAgain(r, true); } }),
          h("button", { class: "btn ghost", type: "button", text: "Open to anyone", onclick: function () { playAgain(r, false); } }),
          h("button", { class: "btn quiet", type: "button", text: "End room", onclick: function () { closeRoom(r.id); } })),
        h("p", { class: "hint", text: "If eFootball gave you a new code, tap End room and post it fresh." }));
    }
    return h("article", { class: "room" },
      h("div", { class: "room-top" },
        h("span", { class: "state" }, h("span", { class: "dot pulse", "aria-hidden": "true" }), "Waiting for a player"),
        h("span", { class: "grow" }), timeEl(r)),
      meter(r), codeRow(r.code),
      reservedNow(r) ? h("p", { class: "hint", text: "Rematch invite sent to " + r.reservedTag + ". It opens to everyone after 30 seconds." }) : null,
      store.get("sl_push") ? null : h("button", { class: "btn ghost sm", type: "button", text: "Alert me when someone joins", onclick: enablePush }),
      h("p", { class: "mini", text: "Invite players" }),
      h("div", { class: "share-row" },
        h("a", { class: "btn ghost sm", href: "https://wa.me/?text=" + encodeURIComponent(shareText(r)), target: "_blank", rel: "noopener", text: "WhatsApp" }),
        navigator.share ? h("button", { class: "btn ghost sm", type: "button", text: "Share…", onclick: function () {
          navigator.share({ title: "Join my eFootball room", text: shareMsg(r), url: LOBBY_URL + "#room=" + r.id }).catch(function () {});
        } }) : null,
        copyButton(function () { return LOBBY_URL + "#room=" + r.id; }, "Copy link", "Copied", "sm"),
        copyButton(function () { return shareText(r); }, "Copy for Discord", "Copied", "sm")),
      h("button", { class: "btn quiet", type: "button", text: "Close room", onclick: function () { closeRoom(r.id); } }));
  }
  function matchedCard(r) {
    return h("article", { class: "room joined" },
      h("span", { class: "state good" }, h("span", { class: "dot", "aria-hidden": "true" }), "You're in"),
      h("h3", { text: "Enter " + r.hostTag + "'s code in eFootball" }),
      h("p", { class: "muted", text: metaOf(r) + ". Once you're in the room, you're ready to play." }),
      codeRow(r.code, true),
      h("div", { class: "btns" },
        h("button", { class: "btn primary", type: "button", text: "Find next match", onclick: function () { nextMatch(r); } }),
        h("button", { class: "btn ghost", type: "button", text: "Done", onclick: function () { dismissed.add(r.id + ":" + r.joinedAt); render(); } })));
  }
  function emptyState(hasRoom, filteredOut) {
    var title = !loaded ? "Loading rooms…" : filteredOut ? "No rooms at this level right now" : "No open rooms yet";
    var body = !loaded ? "Fetching the latest rooms." :
      filteredOut ? "Try All levels, or host a room yourself." :
      "Post yours and it shows here for 2 or 5 minutes. Players who are online right now can copy the code and join.";
    var kids = [h("strong", { text: title }), h("p", { text: body })];
    if (loaded && !hasRoom) kids.push(h("button", { class: "btn primary", type: "button", text: "Host a room", onclick: function () { var c = $("code"); c.scrollIntoView({ block: "center" }); c.focus(); } }));
    return h("div", { class: "empty" }, kids);
  }

  function render() {
    store.set("sl_done", JSON.stringify(Array.from(dismissed).slice(-30)));
    var now = Date.now();
    var live = rooms.filter(function (r) { return r.status === "open" && r.expiresAt > now && flagCount(r) < 2; });
    var others = live.filter(function (r) { return r.hostId !== myId && !flaggedByMe(r) && (!reservedNow(r) || r.reservedFor === myId); });
    var f = $("levelFilter").value;
    var open = others.filter(function (r) { return f === "all" || levelOf(r) === "Any level" || levelOf(r) === f; })
      .sort(function (a, b) {
        var ai = reservedNow(a) && a.reservedFor === myId ? 1 : 0, bi = reservedNow(b) && b.reservedFor === myId ? 1 : 0;
        return (bi - ai) || (b.createdAt - a.createdAt);
      });
    var mine = rooms.find(function (r) { return r.hostId === myId && (r.status === "joined" || r.expiresAt > now); });

    $("count").textContent = !loaded ? "Checking the lobby…" :
      live.length ? live.length + (live.length === 1 ? " room open now" : " rooms open now") : "No rooms open right now";

    var list = $("list");
    var prevNodes = Array.from(list.children).filter(function (n) { return n.id && n.id.indexOf("room-") === 0; });
    list.replaceChildren();
    if (!loaded) list.append(h("div", { class: "room skel", "aria-hidden": "true" }), h("div", { class: "room skel", "aria-hidden": "true" }));
    else if (open.length) open.forEach(function (r) { list.append(roomCard(r)); });
    else list.append(emptyState(!!mine, others.length > 0));
    if (!reduceMotion() && loaded) {
      var nowIds = new Set(open.map(function (r) { return "room-" + r.id; }));
      prevNodes.forEach(function (n, i) {
        if (nowIds.has(n.id)) return;
        var g = n.cloneNode(true);
        g.removeAttribute("id"); g.classList.add("leaving"); g.setAttribute("aria-hidden", "true");
        g.querySelectorAll("button, a").forEach(function (x) { x.tabIndex = -1; });
        list.insertBefore(g, list.children[Math.min(i, list.children.length)] || null);
        setTimeout(function () { g.remove(); }, 600);
      });
    }
    if (linkId && loaded && !linkDone) {
      linkDone = true;
      var linked = document.getElementById("room-" + linkId);
      if (linked) linked.scrollIntoView({ block: "center", behavior: "smooth" });
      else toast(linkId === myId ? "That's your own room." : "That room has closed. Here are the rooms open now.", "warn");
    }

    openNow = open;
    $("quickJoin").hidden = !loaded || !open.length;
    $("hostForm").hidden = !!mine;
    $("lobby").classList.toggle("hosting", !!mine);
    $("hostCta").hidden = !!mine || !loaded || !open.length;
    hostingWait = !!(mine && mine.status === "open");
    holdScreen(hostingWait); keepAlive(hostingWait);
    $("hostH").textContent = mine ? "Your room" : "Host a room";
    var box = $("myRoom"); box.replaceChildren();
    if (mine) box.append(myRoomCard(mine));

    var mm = $("matched"); mm.replaceChildren();
    rooms.filter(function (r) { return r.status === "joined" && r.joinedId === myId && !dismissed.has(r.id + ":" + r.joinedAt); })
      .forEach(function (r) { mm.append(matchedCard(r)); });

    nextExpiry = Infinity;
    open.concat(mine && mine.status === "open" ? [mine] : []).forEach(function (r) { nextExpiry = Math.min(nextExpiry, r.expiresAt); });
    rooms.forEach(function (r) { if (r.reservedUntil > now) nextExpiry = Math.min(nextExpiry, r.reservedUntil); });

    var mineOpenAll = rooms.find(function (r) { return r.hostId === myId && r.status === "open" && r.expiresAt > now; });
    if (db && loaded && flagsLoaded && mineOpenAll && flagCount(mineOpenAll) >= 2 && !expiring.has(mineOpenAll.id)) {
      expiring.add(mineOpenAll.id);
      closeRoom(mineOpenAll.id, true);
      toast("Two players reported that your code didn't work, so your room was taken down. Check the code and post it again.", "warn");
    }
    tick(true);
  }

  function tick(fromRender) {
    var now = Date.now();
    document.querySelectorAll("[data-exp]").forEach(function (el) {
      var rem = Math.max(0, +el.dataset.exp - now);
      el.textContent = fmt(rem);
      el.classList.toggle("low", rem < 30000);
    });
    document.querySelectorAll("[data-meter]").forEach(function (el) {
      var pct = (+el.dataset.meter - now) / +el.dataset.total * 100;
      el.style.width = Math.max(0, Math.min(100, pct)) + "%";
      el.classList.toggle("low", +el.dataset.meter - now < 30000);
    });
    if (fromRender === true) return;
    var m = rooms.find(function (r) { return r.hostId === myId && r.status === "open" && r.expiresAt <= now && !expiring.has(r.id); });
    if (m && db) {
      expiring.add(m.id);
      closeRoom(m.id, true);
      toast("Your code expired. Post a new room when you're ready.", "warn");
    }
    if (now >= nextExpiry) render();
  }

  /* Actions */
  async function createRoom(e) {
    e.preventDefault();
    var err = $("formErr"); err.hidden = true;
    if (busy) return;
    if (!db || !canWrite) {
      err.textContent = "Rooms can't be posted right now. Please try again in a minute.";
      err.hidden = false; return;
    }
    if (!requireTag()) return;
    var code = $("code").value.trim();
    if (!/^[A-Za-z0-9-]{3,16}$/.test(code)) {
      err.textContent = "Enter the room code from eFootball. Use 3 to 16 letters or numbers.";
      err.hidden = false; $("code").focus(); return;
    }
    var wait = 20000 - (Date.now() - Number(store.get("sl_last") || 0));
    if (wait > 0) { err.textContent = "Please wait " + Math.ceil(wait / 1000) + " seconds before posting again."; err.hidden = false; return; }
    ensureAudio();
    var mins = Number(document.querySelector('input[name="mins"]:checked').value);
    var now = Date.now();
    busy = true; $("post").disabled = true;
    try {
      await db.doc("rooms/" + myId).delete().catch(function () {});
      await db.doc("rooms/" + myId).set({
        game: "efootball", hostId: myId, hostTag: myTag(), code: code,
        style: $("style").value, level: $("level").value, platform: $("platform").value,
        minutes: mins, createdAt: now, expiresAt: now + mins * 60000, status: "open",
        expireAt: ts(now + mins * 60000 + KEEP_MS)
      });
      $("code").value = "";
      store.set("sl_last", String(Date.now()));
      toast("Room posted. Your code is live for " + mins + " minutes. You'll get an alert when someone joins.", "good");
    } catch (ex) {
      err.textContent = (await isBanned()) ? "Your account is blocked from posting rooms." : "Couldn't post the room. Check your connection and try again.";
      err.hidden = false;
    } finally { busy = false; $("post").disabled = !canWrite; }
  }

  /* One transaction: read the room, check it is still open, then claim it. Two players can't both win. */
  async function isBanned() {
    try { var b = await firebase.firestore().doc("bans/" + myId).get(); return !!b.exists; } catch (e) { return false; }
  }
  async function joinRoom(r) {
    if (!db || busy || !requireTag()) return false;
    busy = true;
    try {
      var fs = firebase.firestore();
      var ref = fs.doc("rooms/" + r.id);
      var room = await fs.runTransaction(async function (tx) {
        var s = await tx.get(ref);
        var d = s.exists ? s.data() : null;
        if (!d || d.status !== "open" || d.expiresAt <= Date.now()) return null;
        if (d.reservedFor && d.reservedUntil > Date.now() && d.reservedFor !== myId) return "reserved";
        tx.update(ref, { status: "joined", joinedId: myId, joinedTag: myTag(), joinedAt: Date.now() });
        tx.set(fs.doc("stats/global"), { matches: firebase.firestore.FieldValue.increment(1) }, { merge: true });
        return d;
      });
      if (room === "reserved") { toast("That room is held for a rematch for a few more seconds. Try another one.", "warn"); return false; }
      if (!room) { toast("That room just closed. Pick another one.", "warn"); return false; }
      chime(); vibrate([40, 60, 40]);
      toast("You're in. Enter " + room.hostTag + "'s code in eFootball.", "good");
      return true;
    } catch (ex) {
      toast((await isBanned()) ? "Your account is blocked from Squadlink." : "Couldn't join that room. Check your connection and try again.", "bad");
      return false;
    } finally { busy = false; }
  }

  async function reportRoom(r) {
    if (!db || !canWrite) return;
    try {
      var now = Date.now();
      await db.doc("flags/" + r.id + "_" + myId).set({ roomId: r.id, by: myId, at: now, expireAt: ts(now + FLAG_KEEP_MS) });
      toast("Thanks. That room is hidden for you. If another player reports it too, it comes down.", "good");
    } catch (ex) {
      toast("Couldn't send that report. Try again.", "bad");
    }
  }

  async function playAgain(r, rematch) {
    if (!db || busy) return;
    ensureAudio();
    busy = true;
    try {
      var now = Date.now();
      await db.doc("rooms/" + r.id).delete();
      var doc = {
        game: "efootball", hostId: myId, hostTag: myTag() || r.hostTag, code: r.code,
        style: r.style, level: levelOf(r), platform: r.platform || "Mobile", minutes: r.minutes,
        createdAt: now, expiresAt: now + r.minutes * 60000, status: "open",
        expireAt: ts(now + r.minutes * 60000 + KEEP_MS)
      };
      var invite = !!(rematch && r.joinedId);
      if (invite) { doc.reservedFor = r.joinedId; doc.reservedTag = r.joinedTag; doc.reservedUntil = now + 30000; }
      await db.doc("rooms/" + myId).set(doc);
      toast(invite ? "Rematch invite sent to " + r.joinedTag + ". Your room opens to everyone in 30 seconds if they don't take it." : "Room posted again with the same code for " + r.minutes + " minutes.", "good");
    } catch (ex) {
      toast("Couldn't post the room again. Try again.", "bad");
    } finally { busy = false; }
  }

  async function closeRoom(id, silent) {
    if (!db) return;
    try { await db.doc("rooms/" + id).delete(); } catch (ex) { if (!silent) toast("Couldn't close the room. Try again.", "bad"); }
  }

  /* Backup cleanup. Firestore TTL on expireAt does the main job, but it can lag by up to a day. */
  async function cleanup() {
    if (cleaned || !canWrite || !db || !loaded || !flagsLoaded) return;
    cleaned = true;
    var now = Date.now();
    var stale = rooms.filter(function (r) {
      return (r.status === "open" && r.expiresAt < now - 900000) || r.createdAt < now - 10800000;
    }).slice(0, 10);
    for (var i = 0; i < stale.length; i++) {
      try { await db.doc("rooms/" + stale[i].id).delete(); } catch (e) { break; }
    }
    var ids = new Set(rooms.map(function (r) { return r.id; }));
    var orphans = flagDocs.filter(function (f) { return !ids.has(f.roomId); }).slice(0, 10);
    for (var j = 0; j < orphans.length; j++) {
      try { await db.doc("flags/" + orphans[j].id).delete(); } catch (e) { break; }
    }
  }

  /* Live data */
  function onSnap(snap) {
    var definitive = !snap.metadata.fromCache;
    rooms = snap.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); })
      .filter(function (r) { return typeof r.expiresAt === "number" && typeof r.createdAt === "number" && r.code && r.hostTag; });
    snap.docChanges().forEach(function (ch) {
      if (ch.type === "removed") return;
      var d = ch.doc.data();
      if (ch.type === "added" && loaded && !ch.doc.metadata.hasPendingWrites && d.hostId !== myId && d.status === "open" && d.expiresAt > Date.now()) {
        if (d.reservedFor === myId && d.reservedUntil > Date.now()) {
          var ik = ch.doc.id + ":" + d.reservedUntil;
          if (!invited.has(ik)) {
            invited.add(ik);
            chime(); vibrate([60, 60, 60]);
            toast(d.hostTag + " wants a rematch. Their room is held for you.", "good");
            flashTitle(d.hostTag + " wants a rematch");
          }
        } else if (!(d.reservedFor && d.reservedUntil > Date.now())) lobbyAlert(d);
      }
      if (d.hostId !== myId || d.status !== "joined") return;
      var k = ch.doc.id + ":" + d.joinedId + ":" + d.joinedAt;
      if (notified.has(k)) return;
      notified.add(k);
      if (!firstSnap && !ch.doc.metadata.hasPendingWrites) {
        toast(d.joinedTag + " joined your room. Open eFootball and start the match.", "good");
        alertHost(d.joinedTag);
      }
    });
    firstSnap = false;
    if (definitive && !loaded) {
      loaded = true;
      if (noteKind === "slow") setNote("");
    }
    render();
    if (definitive) cleanup();
  }
  function onFlagSnap(snap) {
    flagDocs = []; flags = new Map();
    snap.docs.forEach(function (d) {
      var x = d.data();
      if (!x || !x.roomId || !x.by) return;
      flagDocs.push({ id: d.id, roomId: x.roomId });
      if (!flags.has(x.roomId)) flags.set(x.roomId, new Set());
      flags.get(x.roomId).add(x.by);
    });
    if (!snap.metadata.fromCache) flagsLoaded = true;
    render();
    cleanup();
  }

  /* Username popup */
  function openName() {
    var has = username.length >= 2;
    $("wTitle").textContent = has ? "Change your username" : "Welcome to Squadlink";
    $("wIntro").hidden = has;
    $("wCancel").hidden = !has;
    $("wtag").value = username;
    $("wtag").removeAttribute("aria-invalid");
    $("wErr").hidden = true;
    $("app").inert = true;
    $("nameModal").hidden = false;
    setTimeout(function () { $("wtag").focus(); }, 0);
  }
  function closeName() {
    $("nameModal").hidden = true;
    $("app").inert = false;
  }
  function saveWelcome(e) {
    e.preventDefault();
    var v = $("wtag").value.trim();
    if (v.length < 2 || v.length > 20) {
      $("wtag").setAttribute("aria-invalid", "true");
      $("wErr").hidden = false;
      $("wtag").focus();
      return;
    }
    username = v;
    store.set("sl_tag", v);
    closeName();
    toast("Username saved. Host a room or join one below.", "good");
  }

  /* Alerts & sound settings */
  function pushLabel() { $("pPush").textContent = store.get("sl_push") ? "Push alerts are on" : "Turn on push alerts"; }
  function openSettings() {
    $("pSound").checked = prefs.sound; $("pVibe").checked = prefs.vibe; $("pLobby").value = prefs.lobby;
    pushLabel();
    $("app").inert = true;
    $("setModal").hidden = false;
    setTimeout(function () { $("pSound").focus(); }, 0);
  }
  function closeSettings() { $("setModal").hidden = true; $("app").inert = false; }

  /* Database: Firebase Firestore */
  function connectDb() {
    var cfg = window.SQUADLINK_FIREBASE || {};
    if (!cfg.apiKey || !cfg.projectId || /^PASTE/.test(cfg.apiKey) || /^PASTE/.test(cfg.projectId)) {
      setNote("Squadlink is temporarily unavailable. Please try again soon.", "err");
      return null;
    }
    if (!window.firebase || !firebase.firestore) {
      setNote("Couldn't load the lobby. Check your connection and reload.", "err");
      return null;
    }
    try {
      if (!firebase.apps.length) firebase.initializeApp(cfg);
      var fs = firebase.firestore();
      return {
        collection: function (name) { return fs.collection(name); },
        doc: function (path) {
          var ref = fs.doc(path);
          return {
            get: function () { return ref.get(); },
            set: function (d) { return ref.set(d); },
            update: function (d) { return ref.update(d); },
            delete: function () { return ref.delete(); }
          };
        }
      };
    } catch (e) {
      setNote("Squadlink is temporarily unavailable. Please try again soon.", "err");
      return null;
    }
  }

  async function init() {
    STYLES.forEach(function (s) { $("style").append(h("option", { value: s, text: s })); });
    LEVELS.forEach(function (l) { $("level").append(h("option", { value: l, text: l })); });
    var saved = (store.get("sl_tag") || "").trim();
    username = saved.length >= 2 ? saved : "";
    $("how").open = !username;
    if (!username) openName();
    $("welcomeForm").addEventListener("submit", saveWelcome);
    $("wCancel").addEventListener("click", closeName);
    $("changeName").addEventListener("click", openName);
    $("openSettings").addEventListener("click", openSettings);
    $("setForm").addEventListener("submit", function (e) { e.preventDefault(); closeSettings(); });
    $("setModal").addEventListener("keydown", function (e) { if (e.key === "Escape") closeSettings(); });
    $("pSound").addEventListener("change", function () { prefs.sound = $("pSound").checked; savePrefs(); if (prefs.sound) { ensureAudio(); ping(); } });
    $("pVibe").addEventListener("change", function () { prefs.vibe = $("pVibe").checked; savePrefs(); if (prefs.vibe) vibrate(40); });
    $("pLobby").addEventListener("change", function () { prefs.lobby = $("pLobby").value; savePrefs(); ensureAudio(); });
    $("pPush").addEventListener("click", async function () { await enablePush(); pushLabel(); });
    $("pTest").addEventListener("click", function () { ensureAudio(); chime(); vibrate([40, 60, 40]); });
    baseTitle = document.title || "Squadlink";
    $("jumpHost").addEventListener("click", function () { var c = $("code"); c.scrollIntoView({ block: "center" }); c.focus(); });
    document.addEventListener("pointerdown", ensureAudio, { passive: true });
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) { ensureAudio(); holdScreen(hostingWait); beat().then(countOnline); }
    });
    $("nameModal").addEventListener("keydown", function (e) { if (e.key === "Escape" && username) closeName(); });
    $("wtag").addEventListener("input", function () { $("wtag").removeAttribute("aria-invalid"); $("wErr").hidden = true; });
    $("hostForm").addEventListener("submit", createRoom);
    $("quickJoin").addEventListener("click", async function () {
      var r = openNow[0];
      if (!r) { toast("No open rooms right now. Host one and players will come to you.", "warn"); return; }
      if (await joinRoom(r)) setTimeout(function () { $("matched").scrollIntoView({ block: "start", behavior: "smooth" }); }, 200);
    });
    $("levelFilter").addEventListener("change", render);
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("firebase-messaging-sw.js").catch(function () {});
    var inst = null, standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
    if (!standalone && /iphone|ipad|ipod/i.test(navigator.userAgent)) $("install").hidden = false;
    window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); inst = e; if (!standalone) $("install").hidden = false; });
    window.addEventListener("appinstalled", function () { $("install").hidden = true; });
    $("install").addEventListener("click", async function () {
      if (inst) { inst.prompt(); try { await inst.userChoice; } catch (e) {} inst = null; $("install").hidden = true; }
      else toast("Tap your browser's Share button, then choose Add to Home Screen.", "good");
    });

    myId = store.get("sl_uid");
    if (!myId) { myId = "g" + Math.random().toString(36).slice(2, 10); store.set("sl_uid", myId); }
    render();

    db = connectDb();
    if (!db) { render(); return; }
    try {
      var au = firebase.auth();
      var signIn = new Promise(function (res) { var off = au.onAuthStateChanged(function (x) { off(); res(x); }); })
        .then(function (x) { return x || au.signInAnonymously().then(function (c) { return c.user; }); });
      /* Don't let a stalled sign-in block the lobby from loading. */
      var u = await Promise.race([signIn, new Promise(function (res, rej) { setTimeout(function () { rej(new Error("sign-in timed out")); }, 8000); })]);
      myId = u.uid;
    } catch (ex) {
      console.error("Squadlink: sign-in failed", ex);
      canWrite = false;
      setNote("Couldn't sign you in. Check your connection and reload.", "err");
    }
    render();

    setTimeout(function () { if (!loaded) setNote("Taking longer than usual. Rooms shown may be out of date.", "slow"); }, 10000);
    db.collection("rooms").onSnapshot(onSnap, function (err) {
      console.error("Squadlink: rooms listener failed", err);
      setNote("Couldn't reach the lobby. Check your connection and reload.", "err");
    });
    db.collection("flags").onSnapshot(onFlagSnap, function () {});
    try {
      firebase.firestore().doc("stats/global").onSnapshot(function (s) {
        var n = s.exists ? (Number(s.data().matches) || 0) : 0;
        $("matchesN").textContent = n ? n.toLocaleString() : "";
        $("matchesT").textContent = n === 1 ? "match made" : n ? "matches made" : "No matches yet. Be the first!";
        $("matchesLine").hidden = false;
      }, function (e) { console.error("Squadlink: couldn't read the matches counter. Publish the new Firestore rules.", e); });
    } catch (e) {}
    setInterval(tick, 1000);
    beat().then(countOnline);
    setInterval(beat, 30000);
    setInterval(countOnline, 10000);
    window.addEventListener("pagehide", leave);
  }
  init();
})();
