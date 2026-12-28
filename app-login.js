/**
 * [APP-SHELL-001] アプリの殻のログインの中継ページ（app-login.html）。
 *
 * アプリ（iOS は ASWebAuthenticationSession、Android はシステムのブラウザ）が
 * `app-login.html?nonce=<アプリが作った値>` を開く。GIS で ID トークンを取り、
 * nonce が一致することを確かめてから、固定のスキーム `com.says1000.haedashboard:/auth#id_token=...` へ移る。
 * - 戻り先は固定（URL の引数から戻り先を受けない＝任意の場所へトークンを送らせない）。
 * - トークンはこのページに保存しない（sessionStorage にも置かない）。
 * - 自動で移れないブラウザのために「アプリへ戻る」リンクも出す。
 * - 自動選択（auto_select・One Tap）は使わない。ボタンを押したときだけ発行する
 *   （誰でもこのページへのリンクを作れるので、本人の操作なしにトークンを出さない。アカウントも選び直せる）。
 */
(function () {
  'use strict';
  var CALLBACK = 'com.says1000.haedashboard:/auth';
  // [APP-AUTH-001] いまのアプリの nonce。この形のトークンは端末の登録にしか使えない（登録は知らせのメールと一覧に残る）
  var NONCE_RE = /^hd1_[A-Za-z0-9_-]{43}$/;
  // 古い版のアプリの nonce を受けるか。全端末が新しい版になったら false にして公開する（APP-SHELL-001_design §9.3）。
  // true の間は、登録の記録に残らない 1 時間のトークンを出せてしまう
  var ACCEPT_LEGACY_NONCE = true;
  var LEGACY_NONCE_RE = /^[A-Za-z0-9_-]{32,128}$/;
  var cfg = window.DASH_PAGES_CONFIG || {};

  function readNonce(search, acceptLegacy) {
    var m = /[?&]nonce=([^&#]*)/.exec(search || '');
    var v = m ? decodeURIComponent(m[1]) : '';
    if (NONCE_RE.test(v)) return v;
    return (acceptLegacy === true && v.indexOf('hd1_') !== 0 && LEGACY_NONCE_RE.test(v)) ? v : '';
  }

  function decodeClaims(token) {
    try {
      var part = String(token).split('.')[1];
      var b64 = part.replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      var bin = atob(b64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) { return null; }
  }

  /** 戻り先の URL を作る（テストから呼ぶ）。nonce が合わないトークンは返さない。 */
  function callbackUrl(token, nonce) {
    var c = decodeClaims(token);
    if (!c || !nonce || c.nonce !== nonce) return '';
    return CALLBACK + '#id_token=' + encodeURIComponent(token);
  }

  function hideButton() {
    var b = document.getElementById('al-button');
    if (b) b.hidden = true;
  }

  function isDark() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches); } catch (e) { return false; }
  }

  function msg(text, isError) {
    var el = document.getElementById('al-msg');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('al-msg--error', !!isError);
  }

  var nonce = readNonce(location.search, ACCEPT_LEGACY_NONCE);

  function onCredential(resp) {
    var url = resp && resp.credential ? callbackUrl(resp.credential, nonce) : '';
    if (!url) { msg('ログインの結果を確かめられませんでした。アプリからもう一度お試しください。', true); return; }
    msg('アプリへ戻ります…');
    var a = document.getElementById('al-back');
    if (a) { a.setAttribute('href', url); document.getElementById('al-back-wrap').hidden = false; }
    location.href = url;
  }

  function start() {
    if (!nonce) { hideButton(); msg('このページはアプリから開きます。アプリの「Google でログイン」を押してください。', true); return; }
    if (!cfg.clientId) { hideButton(); msg('接続先が未設定です。', true); return; }
    var gid = window.google && window.google.accounts && window.google.accounts.id;
    if (!gid) { hideButton(); msg('Google のログイン部品を読み込めません。通信の状態を確認して、もう一度お試しください。', true); return; }
    gid.initialize({
      client_id: cfg.clientId,
      callback: onCredential,
      nonce: nonce,
      auto_select: false
    });
    gid.renderButton(document.getElementById('al-button'), {
      type: 'standard', theme: isDark() ? 'filled_black' : 'outline', size: 'large', text: 'signin_with', shape: 'pill', locale: 'ja'
    });
  }

  function boot() {
    var s = document.getElementById('gis-client');
    if (window.google && window.google.accounts) { start(); return; }
    if (s) {
      s.addEventListener('load', start);
      s.addEventListener('error', function () { hideButton(); msg('Google のログイン部品を読み込めません。通信の状態を確認して、もう一度お試しください。', true); });
    }
  }

  if (window.__APP_LOGIN_TEST__ === true) {
    window.__appLogin = { readNonce: readNonce, callbackUrl: callbackUrl, CALLBACK: CALLBACK };
    return;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
