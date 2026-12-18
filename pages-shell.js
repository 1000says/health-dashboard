/*
 * [DASH-PAGES-001] GitHub Pages 版ダッシュボードのシム。
 *
 * GAS 版の dashboard_scripts.html は google.script.run.withSuccessHandler(..).withFailureHandler(..)[name](args)
 * でサーバを呼ぶ。ここではその呼び出し方をそのまま受け、GAS の JSON API（doPost action=api）へ fetch で送る。
 * 認証は Google Identity Services の ID トークン（GAS 側で tokeninfo 検証 → ALLOWED_EMAILS と照合）。
 *
 * - トークンは sessionStorage に置く（タブを閉じれば消える）。期限の 60 秒前から無効として扱う。
 * - ログイン前に呼ばれた API は待たせ、ログイン後に順に送る。
 * - 60 秒待っても応答が無ければ失敗として返す（自動では送り直さない）。
 * - unauthenticated が返ったらトークンを捨てて再ログインを求め、1 回だけ送り直す。
 */
(function () {
  'use strict';

  var cfg = window.DASH_PAGES_CONFIG || {};
  // ダッシュボード本体が Pages 上かを知る印（アクセス権限欄を案内に切り替える）
  window.DASH_HOST = 'pages';
  var TOKEN_KEY = 'dashIdToken';
  var EXP_MARGIN_SEC = 60;
  // GAS の起動待ちを含めた上限。T-071 の受入基準（90 秒）より短くしない（DASH-WORKERS-001 ③・本番の実測で見直す）
  var REQUEST_TIMEOUT_MS = 120000;
  // 書き込み系（設定の保存・投稿）。時間切れでもサーバ側では保存済みのことがあるので、文言を分ける。
  // src/dash_api.js の許可一覧で api_get 以外はすべてここに一致すること（_verify_pages_build.js S14g が突合）
  var WRITE_FN_RE = /^api_(?:dash)?(?:set|add|remove|save|update|delete|submit)/i;
  var GIS_TIMEOUT_MS = 15000;       // ログイン部品が読み込まれないと判断するまで
  var GIS_FAIL_MSG = 'Google のログイン部品を読み込めません。通信の状態か、広告ブロックなどの拡張機能を確認して、ページを再読み込みしてください。';
  var queue = [];          // ログイン待ちの呼び出し
  var gisReady = false;
  var gisInitialized = false;
  var gisFailed = false;

  // ---------------------------------------------------------------- token
  function decodeClaims(token) {
    try {
      var part = String(token).split('.')[1];
      var b64 = part.replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      var bin = atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
      return null;
    }
  }

  function readToken() {
    var t = null;
    try { t = sessionStorage.getItem(TOKEN_KEY); } catch (e) { t = null; }
    if (!t) t = window.__dashIdToken || null;
    if (!t) return null;
    var c = decodeClaims(t);
    if (!c || !c.exp || (c.exp - EXP_MARGIN_SEC) * 1000 <= Date.now()) { clearToken(); return null; }
    return t;
  }

  function saveToken(t) {
    window.__dashIdToken = t;
    try { sessionStorage.setItem(TOKEN_KEY, t); } catch (e) { /* 保存できなくてもメモリで続ける */ }
  }

  function clearToken() {
    window.__dashIdToken = null;
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* noop */ }
  }

  function showEmail(token) {
    var c = token ? decodeClaims(token) : null;
    var el = document.getElementById('dash-user-email');
    if (el) el.textContent = (c && c.email) ? c.email : '';
  }

  // ---------------------------------------------------------------- login panel
  function gate() { return document.getElementById('pages-gate'); }

  function setGateMessage(msg, isError) {
    var el = document.getElementById('pages-gate-msg');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('pages-gate-msg--error', !!isError);
  }

  // ログイン画面の背後（Tab で移れてはいけない要素）。開いている間は inert にする（uiux U3-1）
  var BEHIND = ['.dash-header', '.dash-main', '.dash-footer', '.dash-bottomnav'];
  function setBehindInert(on) {
    if (!document.querySelectorAll) return;
    BEHIND.forEach(function (sel) {
      Array.prototype.forEach.call(document.querySelectorAll(sel), function (el) {
        if (on) { el.setAttribute('inert', ''); el.setAttribute('aria-hidden', 'true'); }
        else { el.removeAttribute('inert'); el.removeAttribute('aria-hidden'); }
      });
    });
  }

  function openGate(msg, isError) {
    var g = gate();
    if (!g) return;
    var wasHidden = g.hidden;
    g.hidden = false;
    document.documentElement.classList.add('pages-locked');
    setBehindInert(true);
    setGateMessage(msg || '', isError);
    renderButton();
    if (wasHidden) {
      var panel = document.getElementById('pages-gate-panel');
      if (panel && panel.focus) panel.focus();
    }
  }

  function closeGate() {
    var g = gate();
    if (g) g.hidden = true;
    document.documentElement.classList.remove('pages-locked');
    setBehindInert(false);
  }

  function configMissing() {
    return !cfg.apiUrl || !cfg.clientId;
  }

  // ---------------------------------------------------------------- app shell (APP-SHELL-001)
  // アプリの殻（Capacitor）の中では GIS を使わない。Google は埋め込みの WebView からのサインインを拒むため、
  // ログインはネイティブの自作プラグイン HaeAuth（システムのブラウザ＋中継ページ app-login.html）に任せる。
  // ブラウザで開いたときは window.Capacitor が無いので、ここから下の分岐は一切働かない。
  var NATIVE_HINT = 'ログインはブラウザの画面で行います。入れるのは @1000says.com の Google アカウントだけで、個人の Gmail では入れません。ログインは約 1 時間有効です。';
  var NATIVE_LABEL = 'Google でログイン';
  var NATIVE_BACK_MS = 1500;  // ブラウザから戻っても結果が来なければ、ボタンを押せる状態へ戻す（Android は取り消しが届かない）
  function nativeAuth() {
    var C = window.Capacitor;
    if (!C || typeof C.isNativePlatform !== 'function' || !C.isNativePlatform()) return null;
    if (typeof C.nativePromise !== 'function') return null;
    return function (method) { return C.nativePromise('HaeAuth', method, {}); };
  }

  function renderNativeButton(host, nat) {
    if (host.querySelector('.pages-gate-native')) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'pages-gate-native';
    b.textContent = NATIVE_LABEL;
    var pending = false;
    var attempt = 0;  // 押すたびに増やす。古い試行の結果（Android の superseded など）と戻りのタイマーは捨てる
    function setBusy(on) {
      pending = on;
      b.textContent = on ? 'ブラウザで続けています…' : NATIVE_LABEL;
      // disabled にするとフォーカスが外れるので、aria で伝える
      if (typeof b.setAttribute === 'function') {
        b.setAttribute('aria-disabled', on ? 'true' : 'false');
        b.setAttribute('aria-busy', on ? 'true' : 'false');
      }
    }
    b.addEventListener('click', function () {
      if (pending) return;
      var my = ++attempt;
      setBusy(true);
      setGateMessage('ブラウザでログインしています…');
      nat('login').then(function (r) {
        // トークンは古い試行のものでも有効なので受け取る（ブラウザでログインを済ませた結果）
        if (r && r.token) { if (my === attempt) setBusy(false); onCredential({ credential: r.token }); return; }
        if (my !== attempt) return;
        setBusy(false);
        setGateMessage('ログインできませんでした。もう一度お試しください。', true);
      }, function (e) {
        if (my !== attempt || (e && e.code === 'superseded')) return;  // 新しい試行の処理中を壊さない
        setBusy(false);
        if (e && e.code === 'canceled') { setGateMessage('ログインを取り消しました。もう一度押すとやり直せます。'); return; }
        setGateMessage('ログインできませんでした。もう一度お試しください。', true);
      });
    });
    // Android はブラウザを閉じて戻っても取り消しが届かない。戻って少し待っても結果が無ければ、押せる状態へ戻す
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState !== 'visible' || !pending) return;
        var my = attempt;
        setTimeout(function () {
          if (!pending || my !== attempt) return;
          setBusy(false);
          setGateMessage('ログインが済んでいなければ、もう一度押してください。');
        }, NATIVE_BACK_MS);
      });
    }
    host.appendChild(b);
  }

  // 状態バーの文字色をテーマに合わせる（殻は画面の端まで描くため・SystemBars は Capacitor 本体の機能）
  function syncSystemBars() {
    var C = window.Capacitor;
    if (!C || typeof C.nativePromise !== 'function') return;
    var dark = document.documentElement.getAttribute && document.documentElement.getAttribute('data-theme') === 'dark';
    C.nativePromise('SystemBars', 'setStyle', { style: dark ? 'DARK' : 'LIGHT' }).then(null, function () {});
  }

  function initGis() {
    if (gisInitialized || !gisReady || configMissing()) return;
    var gid = window.google && window.google.accounts && window.google.accounts.id;
    if (!gid) return;
    gid.initialize({
      client_id: cfg.clientId,
      callback: onCredential,
      auto_select: true,
      cancel_on_tap_outside: false,
      use_fedcm_for_prompt: true
    });
    gisInitialized = true;
  }

  function renderButton() {
    var host = document.getElementById('pages-gate-button');
    if (!host) return;
    if (configMissing()) {
      setGateMessage('接続先が未設定です。web/pages-config.json に apiUrl と clientId を入れて再ビルドしてください。', true);
      return;
    }
    var nat = nativeAuth();
    if (nat) { renderNativeButton(host, nat); return; }
    initGis();
    if (!gisInitialized) {           // GIS 読込後に onGisLoad から呼び直す
      if (gisFailed) setGateMessage(GIS_FAIL_MSG, true);
      return;
    }
    while (host.firstChild) host.removeChild(host.firstChild);
    window.google.accounts.id.renderButton(host, {
      type: 'standard', theme: 'outline', size: 'large', text: 'signin_with', shape: 'pill', locale: 'ja'
    });
  }

  function onCredential(resp) {
    if (!resp || !resp.credential) { openGate('ログインできませんでした。もう一度お試しください。', true); return; }
    saveToken(resp.credential);
    showEmail(resp.credential);
    closeGate();
    flushQueue();
  }

  // 読めないまま黙っていると「枠は出るのにログインできない」画面になるので、理由を出す
  window.__dashOnGisError = function () {
    if (gisReady) return;
    gisFailed = true;
    var g = gate();
    if (g && !g.hidden) renderButton();
  };

  window.__dashOnGisLoad = function () {
    gisReady = true;
    if (gisFailed) { gisFailed = false; setGateMessage(''); }  // 遅れて読めたら案内を消す
    ensureScriptShim();
    initGis();
    var g = gate();
    if (g && !g.hidden) renderButton();
    if (!readToken() && gisInitialized) {
      // 以前にこのページへ同意したアカウントなら、ボタンを押さずに戻れる（FedCM の自動選択）。
      try { window.google.accounts.id.prompt(); } catch (e) { /* ボタンで続ける */ }
    }
  };

  // ---------------------------------------------------------------- transport
  function post(fn, args, token) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, REQUEST_TIMEOUT_MS);
    function done() { clearTimeout(timer); }
    var req = fetch(cfg.apiUrl, {
      method: 'POST',
      signal: ctl.signal,
      // text/plain＝CORS の単純リクエスト（GAS は OPTIONS を受けられない）
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'api', idToken: token, fn: fn, args: args || {} }),
      redirect: 'follow',
      credentials: 'omit'
    }).then(function (res) {
      if (!res.ok) throw new Error('サーバ応答 ' + res.status);
      return res.json();
    });
    req.then(done, done);
    return req.catch(function (e) {
      if (ctl.signal.aborted) { var t = new Error('timeout'); t.timeout = true; throw t; }
      throw e;
    });
  }

  // Pages の API が受け付けない関数（src/dash_api.js の DASH_API_PAGES_EXCLUDED_ と同じ一覧）。
  // アクセス権限の変更はオーナー権限で通すと乗っ取りに使えるため、GAS 版の画面（本人の権限）で行う。
  var EXCLUDED = ['api_accessGetSettings', 'api_accessAddEmail', 'api_accessRemoveEmail'];
  var EXCLUDED_MSG = 'アクセス権限の確認と変更は、GAS 版のダッシュボード（設定 › アクセス権限）で行います。';
  // 一時的な不調（検証先に届かない・混雑）は再ログインで直らないので、ログイン画面を出さない
  var TRANSIENT = ['verify_unavailable', 'rate_limited'];

  function send(job) {
    if (EXCLUDED.indexOf(job.fn) >= 0) { job.ng({ message: EXCLUDED_MSG }); return; }
    var token = readToken();
    if (!token) { queue.push(job); openGate(); return; }
    post(job.fn, job.args, token).then(function (body) {
      if (body && body.ok === true) { job.ok(body.result); return; }
      var err = (body && body.error) || 'unknown';
      if (err === 'unauthenticated' && TRANSIENT.indexOf(body.reason) >= 0) {
        job.ng({ message: 'ログインの確認が混み合っています。少し待ってから再読み込みしてください。' });
        return;
      }
      if (err === 'unauthenticated' && !job.retried) {
        job.retried = true;
        clearToken();
        queue.push(job);
        openGate('ログインの有効期限が切れました。もう一度ログインしてください。');
        return;
      }
      if (err === 'forbidden') {
        var c = decodeClaims(token);
        clearToken();
        // アプリでは保管（Keychain／専用の領域）も消す。残すと開き直すたびに同じトークンで拒否され続ける
        var natF = nativeAuth();
        if (natF) natF('logout').then(null, function () {});
        showEmail(null);
        openGate((c && c.email ? c.email : 'このアカウント') + ' には閲覧権限がありません。許可されたアカウントでログインしてください。', true);
        job.ng({ message: 'アクセス権限がありません。' });
        return;
      }
      if (err === 'disabled') { job.ng({ message: 'ダッシュボードは停止中です。' }); return; }
      job.ng({ message: 'サーバでエラーが起きました（' + err + '）。' });
    }, function (e) {
      if (e && e.timeout) {
        var sec = Math.round(REQUEST_TIMEOUT_MS / 1000);
        job.ng({ message: WRITE_FN_RE.test(job.fn)
          ? 'サーバから ' + sec + ' 秒以内に応答がありませんでした。保存されている場合があります。再読み込みして内容を確かめてから、必要ならもう一度保存してください。'
          : 'サーバから ' + sec + ' 秒以内に応答がありませんでした。時間をおいて、もう一度読み込んでください。' });
        return;
      }
      job.ng({ message: '通信に失敗しました。接続を確認して再読み込みしてください。（' + (e && e.message ? e.message : e) + '）' });
    });
  }

  function flushQueue() {
    var jobs = queue.splice(0, queue.length);
    jobs.forEach(send);
  }

  /** google.script.run 互換の呼び出しを作る（呼ぶたびに新しいハンドラ束を返す）。 */
  function makeRunner(onOk, onNg) {
    var target = {
      withSuccessHandler: function (fn) { return makeRunner(fn, onNg); },
      withFailureHandler: function (fn) { return makeRunner(onOk, fn); }
    };
    return new Proxy(target, {
      get: function (t, name) {
        if (Object.prototype.hasOwnProperty.call(t, name)) return t[name];
        if (typeof name !== 'string' || name === 'then') return undefined;
        return function (args) {
          send({
            fn: name,
            args: args,
            ok: function (r) { if (onOk) onOk(r); },
            ng: function (e) { if (onNg) onNg(e); }
          });
        };
      }
    });
  }

  var scriptShim = {};
  Object.defineProperty(scriptShim, 'run', { get: function () { return makeRunner(null, null); } });

  /** GIS の読込が window.google を作り直しても google.script を失わないようにする。 */
  function ensureScriptShim() {
    window.google = window.google || {};
    if (window.google.script !== scriptShim) window.google.script = scriptShim;
  }
  ensureScriptShim();

  // ---------------------------------------------------------------- page wiring
  function wireLogout() {
    var a = document.getElementById('dash-logout');
    if (!a) return;
    a.removeAttribute('target');
    a.setAttribute('href', '#');
    a.setAttribute('title', 'このページからログアウトする');
    a.addEventListener('click', function (ev) {
      ev.preventDefault();
      clearToken();
      showEmail(null);
      var nat = nativeAuth();
      if (nat) nat('logout').catch(function () { /* 保管が消えなくても画面のトークンは消えている */ });
      // 自動選択だけ止める（同意は取り消さない＝次回は同じボタンで戻れる）
      try { window.google.accounts.id.disableAutoSelect(); } catch (e) { /* GIS 未読込でもトークンは消えている */ }
      openGate('ログアウトしました。');
    });
  }

  function boot() {
    wireLogout();
    var t = readToken();
    var nat = nativeAuth();
    if (nat) {
      // アプリでは GIS を読まない。保管済みのトークン（Keychain／アプリ専用の領域）があれば使う
      document.documentElement.classList.add('dash-app');  // 安全域の余白（pages-shell.css）
      syncSystemBars();
      if (typeof window.MutationObserver === 'function') {
        new window.MutationObserver(syncSystemBars).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
      }
      var hint = document.querySelector && document.querySelector('.pages-gate-hint');
      if (hint) hint.textContent = NATIVE_HINT;
      if (t) { showEmail(t); closeGate(); return; }
      openGate();
      nat('getToken').then(function (r) {
        if (r && r.token && !readToken()) onCredential({ credential: r.token });
      }, function () { /* ボタンで続ける */ });
      return;
    }
    if (t) { showEmail(t); closeGate(); } else { openGate(); }
    setTimeout(function () { window.__dashOnGisError(); }, GIS_TIMEOUT_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  // テスト用（_verify_pages_build.js が __DASH_TEST__ を立てたときだけ内部関数を出す）
  if (window.__DASH_TEST__ === true) {
    window.__dashPagesShell = { decodeClaims: decodeClaims, readToken: readToken, saveToken: saveToken, queue: queue, flushQueue: flushQueue, EXCLUDED: EXCLUDED };
  }
})();
