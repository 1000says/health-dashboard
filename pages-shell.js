/*
 * [DASH-PAGES-001] GitHub Pages 版ダッシュボードのシム。
 *
 * GAS 版の dashboard_scripts.html は google.script.run.withSuccessHandler(..).withFailureHandler(..)[name](args)
 * でサーバを呼ぶ。ここではその呼び出し方をそのまま受け、GAS の JSON API（doPost action=api）へ fetch で送る。
 * 認証は Google Identity Services の ID トークン（GAS 側で tokeninfo 検証 → ALLOWED_EMAILS と照合）。
 *
 * - トークンは sessionStorage に置く（タブを閉じれば消える）。期限の 60 秒前から無効として扱う。
 * - ログイン前に呼ばれた API は待たせ、ログイン後に順に送る。
 * - 120 秒待っても応答が無ければ失敗として返す（自動では送り直さない）。
 * - unauthenticated が返ったらトークンを捨てて再ログインを求め、1 回だけ送り直す。
 *
 * [APP-AUTH-001] アプリの殻の中だけは、ID トークンの代わりに端末ごとの合言葉で送る（期限 90 日・使うたびに延びる）。
 * 合言葉はネイティブの暗号化した保管から読み、この関数の中の変数だけに置く（window・sessionStorage に写さない）。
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

  function showEmailText(text) {
    var el = document.getElementById('dash-user-email');
    if (el) el.textContent = text || '';
  }
  function showEmail(token) {
    var c = token ? decodeClaims(token) : null;
    showEmailText(c && c.email);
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
    renderGateScore();
    setLater(false);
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
  var NATIVE_HINT = '最初の 1 回だけ、ブラウザの画面でログインします。使っている間はログインが切れません。入れるのは @1000says.com の Google アカウントだけで、個人の Gmail では入れません。';
  var NATIVE_LABEL = 'Google でログイン';
  var NATIVE_BACK_MS = 1500;  // ブラウザから戻っても結果が来なければ、ボタンを押せる状態へ戻す（Android は取り消しが届かない）
  function nativeAuth() {
    var C = window.Capacitor;
    if (!C || typeof C.isNativePlatform !== 'function' || !C.isNativePlatform()) return null;
    if (typeof C.nativePromise !== 'function') return null;
    return function (method, args) { return C.nativePromise('HaeAuth', method, args || {}); };
  }

  function renderNativeButton(host, nat) {
    if (host.querySelector('.pages-gate-native')) return;
    while (host.firstChild) host.removeChild(host.firstChild);
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'pages-gate-native';
    b.textContent = NATIVE_LABEL;
    var pending = false;
    var registering = false;  // 登録の応答待ち。戻りのタイマーで押せる状態に戻さない（二重のログインを防ぐ）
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
      if (pending || registering) return;
      var my = ++attempt;
      setBusy(true);
      setGateMessage('ブラウザでログインしています…');
      nat('login').then(function (r) {
        // トークンは古い試行のものでも有効なので受け取る（ブラウザでログインを済ませた結果）
        if (r && r.token && r.verifier && r.device) {
          setGateMessage('この端末を登録しています…');
          var newer = pending && my !== attempt;   // 古い試行の結果で、新しい試行がまだ続いている
          registering = true;
          setBusy(true);
          registerDevice(nat, r, true).then(function (failMsg) {
            registering = false;
            if (!newer || failMsg) setBusy(false);
            if (failMsg) setGateMessage(failMsg, true);
          });
          return;
        }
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
          if (!pending || registering || my !== attempt) return;
          setBusy(false);
          setGateMessage('ログインが済んでいなければ、もう一度押してください。');
        }, NATIVE_BACK_MS);
      });
    }
    host.appendChild(b);
  }

  // ---------------------------------------------------------------- device token (APP-AUTH-001)
  var device = null;          // { token, email }。保管から読むか、ログインで得る
  var storeReady = false;     // 保管を読み終えたか（読み終えるまでは、呼び出しを待たせてログイン画面を出さない）
  var lastScore = null;       // { email, at, result }。最後に受け取ったスコア 1 回分
  var epoch = 0;              // ログアウト・取り消しで増やす。前の世代の応答で保管を書き戻さない
  var shown = false;          // この起動で一度でもデータを出せたか（出せていれば、切れても画面を消さない）
  var STORE_RETRY_MS = [1000, 3000];
  var SCORE_FN = 'api_getHealthScore';
  var SETTING_RE = /^api_dashSet/;   // スコアの計算が変わる保存
  var sendSeq = 0;            // 送った順の番号。応答は前後して届くので、時刻や受けた順では比べない
  var scoreSeq = 0;           // lastScore を取った要求の番号（保管から読んだものは 0）
  var settingSeq = 0;         // 最後に設定を保存できたときの番号。それより前に送った読み取りは、保存より前の値
  var logouts = 0;            // ログアウトした回数。待っていた登録・読み込みを捨てるのはログアウトのときだけ
  var KEEP_MS = 12 * 3600000; // 置いたままの画面でも期限が延びるよう、この間隔で軽い要求を送る

  function parseJson(s) {
    try { var o = JSON.parse(s); return (o && typeof o === 'object') ? o : null; } catch (e) { return null; }
  }

  function noop() {}

  /** 保管から合言葉と最後のスコアを読む。読めない（一時的）ときは、無いことにせず読み直す。 */
  function loadStore(nat, tries) {
    var mine = logouts;
    nat('load').then(function (r) {
      if (device) return;     // 読む前にログインが済んだ
      var d = parseJson(r && r.device), s = parseJson(r && r.score);
      if (mine !== logouts) { if (d && d.token) revokeOnServer(d.token); return; }   // 読む前にログアウトした
      if (s && s.result && s.at) lastScore = s;
      storeReady = true;
      if (d && d.token) {
        device = d;
        showEmailText(d.email);
        closeGate();
        flushQueue();
        return;
      }
      openGate();
    }, function () {
      if (device || mine !== logouts) return;
      if (tries < STORE_RETRY_MS.length) { setTimeout(function () { if (mine === logouts) loadStore(nat, tries + 1); }, STORE_RETRY_MS[tries]); return; }
      storeReady = true;
      openGate('保管したログインを読めませんでした。アプリを開き直しても直らなければ、もう一度ログインしてください。', true);
    });
  }

  /** サーバの記録も取り消す（届かなくても端末からは消えている。残った記録は設定の一覧から外せる）。 */
  function revokeOnServer(token) {
    postBody({ action: 'api', fn: 'deviceLogout', deviceToken: token }).then(null, noop);
  }

  /** 合言葉を保管する。失敗したら知らせ、次に応答を受けたときにもう一度保管する（sendNative）。 */
  function saveDevice(nat) {
    var d = device;
    nat('save', { key: 'device', value: JSON.stringify(d) }).then(function () {
      if (device !== d) return;
      saveFailed = false;
      if (barKind === 'save') hideBar();
    }, function () {
      if (device !== d) return;
      // 保存できなくても、開いている間は使える。次に開くとログインが要ることだけ伝える
      saveFailed = true;
      if (!barKind || barKind === 'save') showBar(SAVE_TEXT, 'save');
    });
  }

  /** ログインの結果を合言葉に替える。成功なら空文字、失敗なら画面に出す文を返す（通信の失敗は 1 回だけ送り直す）。 */
  function registerDevice(nat, r, mayRetry) {
    var mine = logouts;
    return postBody({ action: 'api', fn: 'deviceIssue', idToken: r.token,
      args: { verifier: r.verifier, label: r.label || '', platform: r.platform || '' } }).then(function (body) {
      if (body && body.ok === true && body.result) {
        if (mine !== logouts) { revokeOnServer(r.device); return ''; }   // 待つ間にログアウトした
        var d = { token: r.device, email: body.result.email || '' };
        if (lastScore && lastScore.email !== d.email) { lastScore = null; scoreSeq = 0; nat('clear', { key: 'score' }).then(null, noop); }
        device = d;
        storeReady = true;
        hideBar();
        saveDevice(nat);
        showEmailText(d.email);
        closeGate();
        focusMain();
        flushQueue();
        return '';
      }
      var err = (body && body.error) || 'unknown';
      if (err === 'forbidden') {
        var c = decodeClaims(r.token);
        return (c && c.email ? c.email : 'このアカウント') + ' には閲覧権限がありません。許可されたアカウントでログインしてください。';
      }
      if (err === 'unknown_fn') return 'サーバの準備ができていません。時間をおいて、もう一度お試しください。';
      if (body && TRANSIENT.indexOf(body.reason) >= 0) return 'ログインの確認が混み合っています。少し待ってから、もう一度お試しください。';
      return 'ログインできませんでした。もう一度お試しください。';
    }, function () {
      if (mine !== logouts) { revokeOnServer(r.device); return ''; }   // 届いて登録だけ済んでいることがある
      if (mayRetry) return registerDevice(nat, r, false);
      return '通信に失敗しました。接続を確認して、もう一度お試しください。';
    });
  }

  /** 端末からログインを消す。wipeScore なら最後のスコアも消す（ログアウト・取り消し）。 */
  function dropDevice(nat, wipeScore) {
    epoch++;
    saveFailed = false;
    device = null;
    showEmailText('');
    if (wipeScore) { lastScore = null; scoreSeq = 0; nat('logout').then(null, noop); }
    else nat('clear', { key: 'device' }).then(null, noop);
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function scoreTime(s) {
    var t = new Date((s.result && s.result.generated_at) || s.at);
    if (isNaN(t.getTime())) t = new Date(s.at);
    return (t.getMonth() + 1) + '/' + t.getDate() + ' ' + t.getHours() + ':' + pad2(t.getMinutes());
  }

  function rememberScore(nat, result, seq) {
    if (!result || result.ok === false || !result.weekly || !device) return;
    if (seq < scoreSeq) return;   // 後から送った要求のスコアを、先に受けている
    scoreSeq = seq;
    lastScore = { email: device.email, at: Date.now(), result: result };
    nat('save', { key: 'score', value: JSON.stringify(lastScore) }).then(null, noop);
  }

  // 帯の左に置く線画（圏外・鍵・端末）。文と対で使うので、読み上げからは外す
  var BAR_ICONS = {
    offline: 'M3 3l18 18M8.5 15.5a5 5 0 0 1 7 0M5 12a10 10 0 0 1 4-2.4M19 12a10 10 0 0 0-5.2-2.8M12 19h.01',
    login: 'M6 11h12v9H6zM9 11V7.5a3 3 0 0 1 6 0V11',
    save: 'M8 3h8v18H8zM11 18h2'
  };
  var barKind = '';           // いま出している帯の種類（無ければ空）
  var saveFailed = false;     // この起動でログインを保存できなかったか（スコアが取れても、この知らせは消さない）
  var SAVE_TEXT = 'この端末にログインを保存できませんでした。次に開いたときに、もう一度ログインが必要です。';

  /** 帯の置き場。読み上げに気づかれるよう、中身より先に role="status" の器だけを画面に置く。 */
  function barHost() {
    var host = document.getElementById('pages-bar-live');
    var main = document.querySelector('.dash-main');
    if (host || !main) return host;
    host = document.createElement('div');
    host.id = 'pages-bar-live';
    host.setAttribute('role', 'status');
    main.insertBefore(host, main.firstChild);
    return host;
  }

  /** 画面を消さずに出す知らせの帯。kind は offline・login・save。login だけ「ログインする」を添える。 */
  function showBar(text, kind) {
    var host = barHost();
    if (!host) return;
    var key = kind + '|' + text;
    if (host.firstChild && host.barKey === key) return;   // 同じ知らせなら作り直さない（ボタンの焦点を保つ）
    hideBar();
    host.barKey = key;
    barKind = kind;
    var bar = document.createElement('div');
    bar.className = 'pages-bar';
    if (document.createElementNS) {
      var NS = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
      svg.setAttribute('class', 'pages-bar-icon');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('aria-hidden', 'true');
      p.setAttribute('d', BAR_ICONS[kind]);
      svg.appendChild(p);
      bar.appendChild(svg);
    }
    var t = document.createElement('span');
    t.className = 'pages-bar-text';
    t.textContent = text;
    bar.appendChild(t);
    if (kind === 'login') {
      var b = document.createElement('button');
      b.type = 'button';
      b.id = 'pages-bar-login';
      b.className = 'pages-bar-login';
      b.textContent = 'ログインする';
      b.addEventListener('click', function () { openGate(); setLater(true); });
      bar.appendChild(b);
    }
    host.appendChild(bar);
  }

  /** ログインが要るときの帯。理由と、いま出ているスコアがいつのものかを添える。 */
  function showLoginBar(why) {
    showBar(why + 'スコアの更新が止まっています。' + (lastScore ? 'スコアは ' + scoreTime(lastScore) + ' 時点のものです。' : ''), 'login');
  }

  /** ログイン画面を閉じた後の焦点を、行き先のある要素へ移す（押したボタンごと消えるため）。 */
  function focusAfterGate(el) {
    if (el && el.focus) el.focus();
  }
  function focusMain() {
    var main = document.querySelector('.dash-main');
    if (!main) return;
    main.setAttribute('tabindex', '-1');
    focusAfterGate(main);
  }

  /** ログイン画面の「あとで」。画面にデータが出ているときに、ログインせずに戻れるようにする。 */
  function setLater(on) {
    var l = document.getElementById('pages-gate-later');
    if (l) l.hidden = !on;
  }
  function hideBar() {
    barKind = '';
    var host = document.getElementById('pages-bar-live');
    while (host && host.firstChild) host.removeChild(host.firstChild);
  }

  /** ログイン画面に、最後のスコアを時刻つきで出す（本人の決定・設計書 §9 の 6）。無ければ何も出さない。 */
  function renderGateScore() {
    var box = document.getElementById('pages-gate-score');
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    var wk = lastScore && lastScore.result && lastScore.result.weekly;
    box.hidden = !wk;
    if (!wk) return;
    var head = document.createElement('p');
    head.className = 'pages-gate-score-head';
    head.textContent = '直近 7 日のスコア（' + scoreTime(lastScore) + ' 時点）';
    box.appendChild(head);
    var dl = document.createElement('dl');
    [['総合', wk.overall], ['回復', wk.recovery], ['活動', wk.activity], ['体組成', wk.body], ['トレ', wk.training]].forEach(function (x) {
      var cell = document.createElement('div');
      var dt = document.createElement('dt'); dt.textContent = x[0];
      var dd = document.createElement('dd');
      dd.textContent = (typeof x[1] === 'number' && isFinite(x[1])) ? String(Math.round(x[1])) : '—';
      cell.appendChild(dt); cell.appendChild(dd); dl.appendChild(cell);
    });
    box.appendChild(dl);
  }

  /** 送れなかった・受けられなかったとき。スコアは最後の 1 回分を時刻つきで返し、ほかは失敗として返す。 */
  function failSoft(job, msg, withLogin) {
    // 保存の直後の取り直しには、保存より前のスコアを使わない。再読み込みボタン（同じ nocache）では時刻つきで出す
    var fresh = job.args && job.args.nocache && lastScore && settingSeq > scoreSeq;
    if (job.fn === SCORE_FN && fresh) settingSeq = 0;   // 失敗を返すのは、保存の後の 1 回だけ
    if (job.fn === SCORE_FN && !fresh && lastScore) {
      if (withLogin) showLoginBar('ログインを確かめられず、');
      else showBar('通信できません。スコアは ' + scoreTime(lastScore) + ' 時点のものです。', 'offline');
      job.ok(lastScore.result);
      return;
    }
    if (withLogin) showLoginBar('ログインを確かめられず、');
    job.ng({ message: msg });
  }

  /** アプリの殻の中の送信。合言葉を捨てるのは、サーバが取り消し・期限切れとはっきり答えたときだけ。 */
  function sendNative(nat, job) {
    if (!device) {
      // 切れたまま置いた画面の定期の読み直しで、待ち行列を伸ばさない（関数も引数も同じ読み取りは新しい方だけ残す）
      if (!WRITE_FN_RE.test(job.fn)) {
        var key = JSON.stringify(job.args || {});
        queue = queue.filter(function (q) { return !shown || q.fn !== job.fn || JSON.stringify(q.args || {}) !== key; });
      }
      queue.push(job);
      if (storeReady && !shown) openGate();
      return;
    }
    var myEpoch = epoch;
    var sent = device.token;
    var seq = ++sendSeq;
    // 応答が届いたとき、送ったときの合言葉のままか（入り直した後に届いた古い応答で、新しい合言葉を消さない）
    function current() { return myEpoch === epoch && !!device && device.token === sent; }
    postBody({ action: 'api', deviceToken: sent, fn: job.fn, args: job.args || {} }).then(function (body) {
      if (body && body.ok === true) {
        if (SETTING_RE.test(job.fn) && !(body.result && body.result.ok === false)) settingSeq = ++sendSeq;
        if (current()) {
          shown = true;
          if (job.fn === SCORE_FN) { rememberScore(nat, body.result, seq); if (saveFailed) showBar(SAVE_TEXT, 'save'); else hideBar(); }
          if (saveFailed) saveDevice(nat);
        }
        job.ok(body.result);
        return;
      }
      var err = (body && body.error) || 'unknown';
      var reason = body && body.reason;
      if (err === 'unauthenticated' && (reason === 'device_revoked' || reason === 'device_expired')) {
        queue.push(job);                          // ログインし直したら送る
        if (!current()) {                         // 別の呼び出しが先に片づけた。入り直した後なら、新しい合言葉で送り直す
          if (device) flushQueue();
          return;
        }
        var revoked = reason === 'device_revoked';
        dropDevice(nat, revoked);
        if (revoked) { shown = false; openGate('この端末のログインは取り消されました。使うには、もう一度ログインしてください。'); }
        else if (shown) showLoginBar('ログインの期限が切れたため、');
        else openGate('90 日使わなかったため、ログインの期限が切れました。もう一度ログインしてください。');
        return;
      }
      if (err === 'unauthenticated' && TRANSIENT.indexOf(reason) >= 0) {
        failSoft(job, 'ログインの確認が混み合っています。少し待ってから再読み込みしてください。', false);
        return;
      }
      // 前の合言葉への拒否が、入り直した後に届いた。新しい合言葉で送り直す
      if ((err === 'unauthenticated' || err === 'forbidden') && !current() && device) { queue.push(job); flushQueue(); return; }
      // 理由の無い拒否（サーバが古い版へ戻った・許可リストの不調）では、合言葉を残したまま知らせる
      if (err === 'unauthenticated') { failSoft(job, 'ログインを確かめられませんでした。', true); return; }
      if (err === 'forbidden') { failSoft(job, (device && device.email ? device.email : 'このアカウント') + ' には閲覧権限がありません。', true); return; }
      job.ng({ message: errorMessage(err) });
    }, function (e) { failSoft(job, transportMessage(job, e), false); });
  }

  /** 触らずに置いた画面でも合言葉の期限が延びるよう、12 時間ごとに軽い要求を送る。取り消されていれば、ここで気づいて消す。 */
  function keepAlive(nat) {
    setTimeout(function () {
      keepAlive(nat);
      if (device) sendNative(nat, { fn: 'api_getDevices', args: {}, ok: noop, ng: noop });
    }, KEEP_MS);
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
    return postBody({ action: 'api', idToken: token, fn: fn, args: args || {} });
  }

  function postBody(payload) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, REQUEST_TIMEOUT_MS);
    function done() { clearTimeout(timer); }
    var req = fetch(cfg.apiUrl, {
      method: 'POST',
      signal: ctl.signal,
      // text/plain＝CORS の単純リクエスト（GAS は OPTIONS を受けられない）
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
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

  function errorMessage(err) {
    return err === 'disabled' ? 'ダッシュボードは停止中です。' : 'サーバでエラーが起きました（' + err + '）。';
  }

  function transportMessage(job, e) {
    if (e && e.timeout) {
      var sec = Math.round(REQUEST_TIMEOUT_MS / 1000);
      return WRITE_FN_RE.test(job.fn)
        ? 'サーバから ' + sec + ' 秒以内に応答がありませんでした。保存されている場合があります。再読み込みして内容を確かめてから、必要ならもう一度保存してください。'
        : 'サーバから ' + sec + ' 秒以内に応答がありませんでした。時間をおいて、もう一度読み込んでください。';
    }
    return '通信に失敗しました。接続を確認して再読み込みしてください。（' + (e && e.message ? e.message : e) + '）';
  }

  function send(job) {
    if (EXCLUDED.indexOf(job.fn) >= 0) { job.ng({ message: EXCLUDED_MSG }); return; }
    var nat = nativeAuth();
    if (nat) { sendNative(nat, job); return; }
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
        showEmail(null);
        openGate((c && c.email ? c.email : 'このアカウント') + ' には閲覧権限がありません。許可されたアカウントでログインしてください。', true);
        job.ng({ message: 'アクセス権限がありません。' });
        return;
      }
      job.ng({ message: errorMessage(err) });
    }, function (e) { job.ng({ message: transportMessage(job, e) }); });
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
      if (nat) {
        logouts++;
        storeReady = true;
        if (device) revokeOnServer(device.token);
        dropDevice(nat, true);
        shown = false;
        hideBar();
      }
      // 自動選択だけ止める（同意は取り消さない＝次回は同じボタンで戻れる）
      try { window.google.accounts.id.disableAutoSelect(); } catch (e) { /* GIS 未読込でもトークンは消えている */ }
      openGate('ログアウトしました。');
    });
  }

  function boot() {
    wireLogout();
    var nat = nativeAuth();
    if (nat) {
      // アプリでは GIS を読まない。保管済みの合言葉（Keychain／Keystore）で始める
      document.documentElement.classList.add('dash-app');  // 安全域の余白（pages-shell.css）
      syncSystemBars();
      if (typeof window.MutationObserver === 'function') {
        new window.MutationObserver(syncSystemBars).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
      }
      var hint = document.querySelector && document.querySelector('.pages-gate-hint');
      if (hint) hint.textContent = NATIVE_HINT;
      var later = document.getElementById('pages-gate-later');
      if (later) later.addEventListener('click', function () { closeGate(); focusAfterGate(document.getElementById('pages-bar-login')); });
      barHost();
      closeGate();            // 保管を読み終えるまでログイン画面を出さない（開くたびに一瞬見えるのを避ける）
      loadStore(nat, 0);
      keepAlive(nat);
      return;
    }
    var t = readToken();
    if (t) { showEmail(t); closeGate(); } else { openGate(); }
    setTimeout(function () { window.__dashOnGisError(); }, GIS_TIMEOUT_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  // テスト用（_verify_pages_build.js が __DASH_TEST__ を立てたときだけ内部関数を出す）
  if (window.__DASH_TEST__ === true) {
    window.__dashPagesShell = { decodeClaims: decodeClaims, readToken: readToken, saveToken: saveToken, queue: function () { return queue; }, flushQueue: flushQueue, EXCLUDED: EXCLUDED };
  }
})();
