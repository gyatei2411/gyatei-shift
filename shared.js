/* ぎゃあてい シフト調整アプリ 共通ロジック
 *
 * Firebase Realtime Database 統合 + localStorage フォールバック
 * - firebase-config.js が存在し window.FIREBASE_CONFIG が設定されていれば
 *   回答は Firebase 経由でリアルタイム同期される
 * - 未設定の場合は localStorage に保存（旧挙動）
 */

const App = {
  // テンプレ525シートの実在メンバー（24名）
  DEFAULT_STAFF: [
    '青木','渡邉','山口','兼松','西川','駒原','一谷','舩井',
    '山口大','加藤康','安原','工藤','中島','岩本','大橋','藤田',
    '上野','鉄尾','田茂井','盛重','北川','羽生田','浅賀','米村'
  ],

  DOW_LABELS: ['月', '火', '水', '木', '金', '土', '日'],
  DOW_LABELS_FULL: ['月曜日', '火曜日', '水曜日', '木曜日', '金曜日', '土曜日', '日曜日'],

  SYMBOLS: {
    o: { mark: '○', label: '出勤可', color: '#10B981', bg: '#D1FAE5' },
    t: { mark: '△', label: '条件付き', color: '#D97706', bg: '#FEF3C7' },
    x: { mark: '✕', label: '不可', color: '#DC2626', bg: '#FEE2E2' },
    m: { mark: '未', label: '未定', color: '#7C3AED', bg: '#EDE9FE' }
  },

  /* ===== 日付ユーティリティ ===== */

  toDateStr(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
  },

  weekStart(from) {
    const d = from ? new Date(from + 'T00:00:00') : new Date();
    const dow = d.getDay();
    const diff = dow === 0 ? -6 : 1 - dow;
    d.setDate(d.getDate() + diff);
    return App.toDateStr(d);
  },

  weekDates(ws) {
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(ws + 'T00:00:00');
      d.setDate(d.getDate() + i);
      return App.toDateStr(d);
    });
  },

  shiftWeek(ws, n) {
    const d = new Date(ws + 'T00:00:00');
    d.setDate(d.getDate() + 7 * n);
    return App.toDateStr(d);
  },

  fmtMD(ds) {
    const d = new Date(ds + 'T00:00:00');
    return `${d.getMonth() + 1}/${d.getDate()}`;
  },

  toMMDD(ds) {
    const d = new Date(ds + 'T00:00:00');
    return String(d.getMonth() + 1) + String(d.getDate()).padStart(2, '0');
  },

  weekLabel(ws) {
    const dates = App.weekDates(ws);
    return `${App.fmtMD(dates[0])}(月)〜${App.fmtMD(dates[6])}(日)`;
  },

  toExcelSerial(ds) {
    const d = new Date(ds + 'T00:00:00Z');
    const epoch = Date.UTC(1899, 11, 30);
    return Math.floor((d.getTime() - epoch) / 86400000);
  },

  /* ===== URL codec ===== */

  encodeBase64Url(obj) {
    const json = JSON.stringify(obj);
    const utf8 = new TextEncoder().encode(json);
    let bin = '';
    utf8.forEach(b => bin += String.fromCharCode(b));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },

  decodeBase64Url(str) {
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice(0, (4 - str.length % 4) % 4);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  },

  // Firebase につながっていれば ?id= だけの短いURL（中身は reply.html が Firebase から読む）。
  // つながっていないときは従来どおり依頼の中身を丸ごと ?r= に入れる
  buildRequestUrl(baseUrl, payload) {
    if (App.fbReady && payload.id) return `${baseUrl}?id=${encodeURIComponent(payload.id)}`;
    return `${baseUrl}?r=${App.encodeBase64Url(payload)}`;
  },

  parseUrl() {
    const params = new URLSearchParams(location.search);
    if (params.has('r')) {
      try { return { type: 'request', data: App.decodeBase64Url(params.get('r')) }; }
      catch (e) { return { type: 'error', error: e.message }; }
    }
    if (params.get('id')) return { type: 'requestId', id: params.get('id') };
    return { type: 'none' };
  },

  // 短いURL（?id=）用。依頼の中身を Firebase から1回だけ読む。無ければ null
  fetchRequest(id) {
    if (!App.fbReady) return Promise.resolve(App.getRequest(id) || null);
    return App.fbDB.ref('requests/' + id).once('value').then(sn => {
      const v = sn.val();
      if (!v || !v.ws || !v.staff) return null;
      return { v: 1, id, ws: v.ws, shop: v.shop, staff: Object.values(v.staff), closed: v.closed ? Object.values(v.closed) : [] };
    });
  },

  /* ===== 祝日 =====
     ネットに見に行かずに計算で出す（2020年以降の制度。春分・秋分は2099年まで有効）
     振替休日と国民の休日（例: 9/22のシルバーウィーク）も出す */
  _holCache: {},

  _pad2(n) { return String(n).padStart(2, '0'); },

  // その年の祝日を { 'YYYY-MM-DD': '名前' } で返す
  holidaysOf(year) {
    if (App._holCache[year]) return App._holCache[year];
    const key = (m, d) => `${year}-${App._pad2(m)}-${App._pad2(d)}`;
    // その月の n 番目の月曜日
    const nthMon = (m, n) => {
      const first = new Date(year, m - 1, 1).getDay();   // 0=日
      return 1 + ((8 - first) % 7) + (n - 1) * 7;
    };
    const eq = (base) => Math.floor(base + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));

    const h = {};
    h[key(1, 1)]            = '\u5143\u65e5';
    h[key(1, nthMon(1, 2))] = '\u6210\u4eba\u306e\u65e5';
    h[key(2, 11)]           = '\u5efa\u56fd\u8a18\u5ff5\u306e\u65e5';
    h[key(2, 23)]           = '\u5929\u7687\u8a95\u751f\u65e5';
    h[key(3, eq(20.8431))]  = '\u6625\u5206\u306e\u65e5';
    h[key(4, 29)]           = '\u662d\u548c\u306e\u65e5';
    h[key(5, 3)]            = '\u61b2\u6cd5\u8a18\u5ff5\u65e5';
    h[key(5, 4)]            = '\u307f\u3069\u308a\u306e\u65e5';
    h[key(5, 5)]            = '\u3053\u3069\u3082\u306e\u65e5';
    h[key(7, nthMon(7, 3))] = '\u6d77\u306e\u65e5';
    h[key(8, 11)]           = '\u5c71\u306e\u65e5';
    h[key(9, nthMon(9, 3))] = '\u656c\u8001\u306e\u65e5';
    h[key(9, eq(23.2488))]  = '\u79cb\u5206\u306e\u65e5';
    h[key(10, nthMon(10, 2))] = '\u30b9\u30dd\u30fc\u30c4\u306e\u65e5';
    h[key(11, 3)]           = '\u6587\u5316\u306e\u65e5';
    h[key(11, 23)]          = '\u52e4\u52b4\u611f\u8b1d\u306e\u65e5';

    const fmt = (d) => `${d.getFullYear()}-${App._pad2(d.getMonth() + 1)}-${App._pad2(d.getDate())}`;

    // 振替休日：日曜と重なったら、次の祝日でない日
    Object.keys(h).sort().forEach(k => {
      const d = new Date(k + 'T00:00:00');
      if (d.getDay() !== 0) return;
      const n = new Date(d);
      do { n.setDate(n.getDate() + 1); } while (h[fmt(n)]);
      h[fmt(n)] = '\u632f\u66ff\u4f11\u65e5';
    });

    // 国民の休日：祝日にはさまれた平日（例: 2026/9/22）
    const d = new Date(year, 0, 1);
    while (d.getFullYear() === year) {
      const k = fmt(d);
      if (!h[k] && d.getDay() !== 0) {
        const prev = new Date(d); prev.setDate(prev.getDate() - 1);
        const next = new Date(d); next.setDate(next.getDate() + 1);
        if (h[fmt(prev)] && h[fmt(next)]) h[k] = '\u56fd\u6c11\u306e\u4f11\u65e5';
      }
      d.setDate(d.getDate() + 1);
    }

    App._holCache[year] = h;
    return h;
  },

  // 'YYYY-MM-DD' が祝日なら名前を返す。違えば ''
  holidayName(ds) {
    const t = String(ds || '');
    const y = parseInt(t.slice(0, 4), 10);
    if (!y) return '';
    return App.holidaysOf(y)[t] || '';
  },

  /* ===== Firebase / localStorage ハイブリッド ===== */

  // 今日の日付（端末の時計で）。UTCだと日本では朝9時まで前日になる
  todayLocal() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  },

  // その週がもう終わっているか（日曜日を過ぎたか）
  isPastWeek(ws, today) {
    const days = App.weekDates(ws);
    return days[6] < (today || App.todayLocal());
  },

  // アプリのバージョン（更新したらここを書き換える）
  VERSION: '2027.01.02',
  lastSyncAt: null,   // Firebase から最後に受け取った時刻

  KEYS: {
    requests: 'sa_v4_requests',
    replies:  'sa_v4_replies',
    staff:    'sa_v4_staff',
    active:   'sa_v4_active',
    manual:   'sa_v4_manual',
    staffmeta: 'sa_v4_staffmeta',
    confirmed: 'sa_v4_confirmed',
    seenWelcome: 'sa_v4_seen_welcome',
    morningBase: 'sa_v4_morning_base',
    yosan: 'sa_v4_yosan'
  },

  // 0部(9:00-9:30 の朝の準備)のポジション
  //   1部の仕事の前にやる仕事。シフト表では 1部/2部 の左の枠に書く
  POSITIONS0: ['C', '1F', 'Rj', 'Tj', 'm'],
  POSITIONS0_FULL: {
    'C':  'クリーン（廊下の掃除）・1日 1人',
    '1F': '一階の準備・1日 1人',
    'Rj': 'レストラン準備ヘルプ（2Fの準備 9:30〜10:30）・自動ではつけない',
    'Tj': 'テイクアウト準備・1部に T の人がいない日。1F と兼ねてよい（「Tj・1F」）',
    'm':  '盛り付け・時間は問わない（他の0部と兼任可）・自動ではつけない'
  },
  // 時刻ではなく仕事の中身で決まるポジション（9時出勤でなくてもよい）
  POSITIONS0_ANYTIME: ['m'],
  // 朝の人数が足りない日にだけ発生するポジション
  POSITIONS0_SHORT: ['Rj', 'Tj'],

  // 朝（9時出勤）の基準人数。前は「これを下回った日は Rj・Tj を立てる」に使っていた。
  //   2027/1/2 から自動割り当ては使っていない（Rj は立てず、Tj は1部に T の人がいない日）。設定の値は残している
  getMorningBase() {
    const v = App._read(App.KEYS.morningBase, null);
    const n = parseInt(v, 10);
    return (isNaN(n) || n < 0) ? 6 : n;
  },
  setMorningBase(n) {
    const v = Math.max(0, Math.min(20, parseInt(n, 10) || 0));
    App._write(App.KEYS.morningBase, v);
    App._pushSetting('morningBase', v);
    return v;
  },

  // 1部(9-16)のポジション
  POSITIONS: ['K', 'R2', 'R1', 'W', 'T'],

  /* d（デシャップ）
     以前は「R2d」という1部のポジションとして表に出していたが、表記はやめて
     **その人ができるかどうかの印**（staffmeta.desh）にした。
     仕事そのものは残っているので、シフトを組むときは
     **1日1人以上、d ができる人を 1部R2 に入れる**（shift-view.html の第4パス） */
  canDesh(meta, name) {
    const m = (meta || {})[name] || {};
    // 古い設定（できるポジションに R2d が残っている人）も d ができる人として扱う
    return !!(m.desh || (m.positions || []).indexOf('R2d') >= 0);
  },

  /* ホールリーダー（2026/10/16）
     d と同じく「その人の印」（staffmeta.hallLeader）。表には出さない。
     自動割り当てでは、ホールリーダーが1人でも出勤する日は
     **そのうち最低1人を 1部R2 に入れる**（shift-view.html の「1部を決めたあとの手当て」） */
  isHallLeader(meta, name) {
    return !!(((meta || {})[name] || {}).hallLeader);
  },

  // 表示用。古い週に残っている「R2d」は「R2」として見せる（データは書き換えない）
  normPos(v) { return String(v == null ? '' : v).replace(/R2d/g, 'R2'); },

  /* 1部（「→」の左）のポジションの頭文字。K / R / W / T のどれか。
     「R2→（T」なら R、「（T」なら T。当てはまらなければ空 */
  posHead(main) {
    const h = App.normPos(main).split('\u2192')[0].replace(/[\uff08(\uff09)\s]/g, '').charAt(0).toUpperCase();
    return (h && 'KRWT'.indexOf(h) >= 0) ? h : '';
  },

  // 1日の基本人数。これを下回るとシフト表で色が付く
  POS_BASE: { K: 3, R: 3, W: 2, T: 1 },

  /* 定数ごとの1部の型（2027/1/2 社長「入れるスタッフ人数は定数と同じだけ」。1/4 からの手組みに合わせた）
     〜7人 K3 R2 W1 F1 ／ 8人 K3 R3 W2 ／ 9人 K3 R3 W2 T1 ／ 10人 K3 R3 W2 T1 F1（6人は K3 R2 W1）
     前の枠ほど大事（人が足りない日は後ろの枠が空く）。自動割り当て・シフト表の赤い印・配置の確認で使う */
  slotsOf(t) {
    t = Math.max(0, Math.round(Number(t) || 0));
    if (t <= 7) return ['K', 'K', 'K', 'R2', 'R2', 'W', 'F'].slice(0, t);
    const s = ['K', 'K', 'K', 'R2', 'R2', 'W', 'R2', 'W', 'T', 'F'];
    while (s.length < t) s.push(s.length % 2 ? 'W' : 'R2');   // 11人以上（まだ無い）は R2・W を足す
    return s.slice(0, t);
  },
  // 定数 t の日の持ち場ごとの人数 { K, R, W, T, F }。定数が無ければ null
  posBaseOf(t) {
    if (!t || isNaN(t)) return null;
    const out = { K: 0, R: 0, W: 0, T: 0, F: 0 };
    App.slotsOf(t).forEach(p => { out[p.charAt(0)]++; });
    return out;
  },

  // その日の1部の人数を数える（欠勤・有給の人は数えない）
  posCounts(cells, names, day) {
    const out = { K: 0, R: 0, W: 0, T: 0 };
    (names || []).forEach(n => {
      if (App.isOff(cells, n, day)) return;
      const h = App.posHead(cells[App._safeCellKey(`s_${n}_${day}_main`)] || '');
      if (h) out[h]++;
    });
    return out;
  },
  // 2部(16-L)のポジション
  POSITIONS2: ['W', 'T'],

  /* ===== 当日欠勤（欠） =====
     急に休みになった人。シフトはそのまま残して「欠」と表示し、出勤人数からは外す
     確定シフトのスナップショットには入れない（当日の出来事なので、シフトの修正ではない） */
  absKey(name, d) { return `s_${name}_${d}_abs`; },
  isAbsent(cells, name, d) {
    return (cells || {})[App._safeCellKey(App.absKey(name, d))] === '1';
  },
  setAbsent(reqId, name, d, on) {
    App.setManualCell(reqId, App.absKey(name, d), on ? '1' : '');
  },

  /* ===== 有給（有）（2026/12/9） =====
     その日を有給休暇にした人。欠勤と同じく、シフトは残して「有」と表示し、出勤人数からは外す。
     シフトが入っていない日にも付けられる（休みの日を有給にすることがあるため）。
     有給の管理ページ（yukyu.html）がこの印を数えて、残りの日数から引く。
     欠勤と同じく確定シフトのスナップショットには入れない */
  yqKey(name, d) { return `s_${name}_${d}_yq`; },
  isYukyu(cells, name, d) {
    return (cells || {})[App._safeCellKey(App.yqKey(name, d))] === '1';
  },
  setYukyu(reqId, name, d, on) {
    App.setManualCell(reqId, App.yqKey(name, d), on ? '1' : '');
  },
  // その日は出勤しない（欠勤か有給）。人数・まかないから外すときに使う
  isOff(cells, name, d) {
    return App.isAbsent(cells, name, d) || App.isYukyu(cells, name, d);
  },
  // 有給の印を全部拾う（定休日の印は数えない。勤怠集計と同じ）。{ 名前: ['2026-12-10', ...] }
  yukyuDays() {
    const out = {};
    App.getRequests().forEach(req => {
      const dates = App.weekDates(req.ws);
      const live = App.getManual(req.id);
      const closed = new Set(req.closed || []);
      Object.keys(live).forEach(k => {
        const m = k.match(/^s_(.+)_(\d)_yq$/);
        if (!m || live[k] !== '1' || closed.has(Number(m[2]))) return;
        (out[m[1]] || (out[m[1]] = [])).push(dates[Number(m[2])]);
      });
    });
    Object.keys(out).forEach(n => { out[n] = Array.from(new Set(out[n])).sort(); });
    return out;
  },

  /* ===== 勤怠チェック =====
     その日、シフトどおりに出勤したかを確かめたら付ける印（1日に1つ）。
     当日の確認なので、確定シフトのスナップショットには入れない（欠勤・UPと同じ） */
  OPEN_HOUR: 9,   // 店が始まる時刻（入りの時刻が書いていない希望は ここから とみなす）
  kinKey(d) { return `kin_${d}`; },
  isKinChecked(cells, d) {
    return (cells || {})[App._safeCellKey(App.kinKey(d))] === '1';
  },
  setKin(reqId, d, on) {
    App.setManualCell(reqId, App.kinKey(d), on ? '1' : '');
  },

  /* ===== 売上予算・定数・実売（2026/12/18） =====
     settings/yosan/{YYYY-MM-DD} = { b: 予算（万円・5万円きざみ）, t: 定数（その日のスタッフの人数）, u: 実売（その日の実際の売上・円） }
     b・t はクロコが売上予算表（経営企画部/売上分析）から入れ、店用モード・シフト表でも直せる（直すと元の値を b0・t0 に残す）。u はタブレットの店用モードで入れる。
     日付で持つので、シフトの週（依頼）が無い日でも予算は入っている */
  yosanAll() { return App._read(App.KEYS.yosan, {}) || {}; },
  yosanOf(ds) { return App.yosanAll()[ds] || null; },
  uriMan(yen) { return Math.floor(yen / 10000); },   // 実売は万円（1万円未満は切り捨て。予算表の「昨年」と同じ）
  // 打った売上を円にする。「473200」「473,200円」は円、「47.3」「47万」は万円とみなす（1000より小さい数は万円）。空なら null、読めなければ NaN
  parseUri(txt) {
    let s = String(txt == null ? '' : txt).replace(/[０-９．]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[,，、\s円]/g, '');
    if (!s) return null;
    const man = /万$/.test(s);
    s = s.replace(/万$/, '');
    if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
    const v = parseFloat(s);
    return Math.round((man || v < 1000) ? v * 10000 : v);
  },
  setUri(ds, yen) {
    const all = App.yosanAll();
    const cur = Object.assign({}, all[ds] || {});
    if (yen == null) delete cur.u; else cur.u = yen;
    all[ds] = cur;
    App._write(App.KEYS.yosan, all);
    if (!App.fbReady) return Promise.resolve();
    return App.fbDB.ref('settings/yosan/' + ds + '/u').set(yen == null ? null : yen);
  },
  // 予算（万円）から定数（人）を出す。売上予算表と同じ決まり（30万以下 7名／35〜55万 8名／60〜75万 9名／80万以上 10名）
  teisuOf(b) {
    if (b == null || isNaN(b)) return null;
    return b <= 30 ? 7 : b < 60 ? 8 : b < 80 ? 9 : 10;
  },
  /* 予算・定数・実売をまとめて書く（2026/12/18 社長「来店動向は随時変わるので予算・定数も直せるように」）。
     v = { b, t, u }（null なら消す）。予算・定数を初めて直したときは、もとの値を b0・t0 に残す（売上予算表で決めた値） */
  setYosan(ds, v) {
    const all = App.yosanAll();
    const cur = Object.assign({}, all[ds] || {});
    const up = {};
    const changedBT = (v.b !== (cur.b == null ? null : cur.b)) || (v.t !== (cur.t == null ? null : cur.t));
    if (changedBT && cur.b0 == null && cur.b != null) { up.b0 = cur.b; up.t0 = cur.t == null ? null : cur.t; }
    ['b', 't', 'u'].forEach(k => { up[k] = v[k] == null ? null : v[k]; });
    if (changedBT) up.at = new Date().toISOString();
    Object.keys(up).forEach(k => { if (up[k] == null) delete cur[k]; else cur[k] = up[k]; });
    all[ds] = cur;
    App._write(App.KEYS.yosan, all);
    if (!App.fbReady) return Promise.resolve();
    return App.fbDB.ref('settings/yosan/' + ds).update(up);
  },

  /* 予算・定数・実売を直す画面（タブレットの店用モードとシフト表で使う）。
     opts = { ds: 'YYYY-MM-DD', focus: 'b' | 'u', onSave } */
  openYosanEditor(opts) {
    if (!App._yoEd) {
      const st = document.createElement('style');
      st.textContent = `
        .yo-ed { position: fixed; inset: 0; z-index: 10050; display: none; align-items: center; justify-content: center;
                 background: rgba(15,23,42,.55); font-family: inherit; }
        .yo-ed.open { display: flex; }
        .yo-sheet { background: #fff; color: #0F172A; border-radius: 16px; padding: 18px 20px 16px; width: min(440px, 94vw);
                    box-shadow: 0 20px 50px rgba(0,0,0,.35); }
        .yo-title { font-size: 22px; font-weight: 900; margin-bottom: 12px; }
        .yo-row { display: flex; align-items: center; gap: 8px; margin: 10px 0; }
        .yo-row label { width: 64px; font-size: 20px; font-weight: 900; }
        .yo-row input { width: 110px; font-size: 26px; font-weight: 900; text-align: center; padding: 6px 4px;
                        border: 2px solid #CBD5E1; border-radius: 10px; }
        .yo-row input.wide { width: 170px; }
        .yo-row input::placeholder { font-size: 15px; font-weight: 600; color: #94A3B8; }
        .yo-row .u { font-size: 18px; font-weight: 700; color: #475569; min-width: 40px; }
        .yo-row button { width: 52px; height: 52px; font-size: 28px; font-weight: 900; border-radius: 12px;
                         border: 2px solid #A5B4FC; background: #EEF2FF; color: #3730A3; cursor: pointer; }
        .yo-hint { font-size: 13px; color: #475569; line-height: 1.5; margin: 2px 0 8px; }
        .yo-orig { font-size: 14px; color: #6D28D9; font-weight: 700; margin: 4px 0; }
        .yo-man { font-size: 14px; color: #0F766E; font-weight: 700; margin-left: 72px; min-height: 18px; }
        .yo-btns { display: flex; gap: 10px; margin-top: 14px; }
        .yo-btns button { flex: 1; height: 54px; font-size: 20px; font-weight: 900; border-radius: 12px; cursor: pointer; border: 0; }
        .yo-cancel { background: #E2E8F0; color: #334155; }
        .yo-save { background: #4F46E5; color: #fff; }
        .yo-row.yo-u { border-top: 1px dashed #CBD5E1; padding-top: 12px; margin-top: 14px; }`;
      document.head.appendChild(st);
      const el = document.createElement('div');
      el.className = 'yo-ed';
      el.innerHTML = `<div class="yo-sheet">
        <div class="yo-title" id="yo-title"></div>
        <div class="yo-row"><label>予算</label>
          <button type="button" data-yoed="b-">−</button><input id="yo-b" inputmode="numeric" autocomplete="off">
          <button type="button" data-yoed="b+">＋</button><span class="u">万円</span></div>
        <div class="yo-row"><label>定数</label>
          <button type="button" data-yoed="t-">−</button><input id="yo-t" inputmode="numeric" autocomplete="off">
          <button type="button" data-yoed="t+">＋</button><span class="u">名</span></div>
        <div class="yo-hint">予算を変えると、定数も決まりどおりに変わります（30万以下 7名／35〜55万 8名／60〜75万 9名／80万以上 10名）。そのあと定数だけ直してもかまいません。</div>
        <div class="yo-orig" id="yo-orig"></div>
        <div class="yo-row yo-u"><label>実</label>
          <input id="yo-u" class="wide" inputmode="decimal" autocomplete="off" placeholder="473200 か 47.3"><span class="u">円・万円</span></div>
        <div class="yo-man" id="yo-man"></div>
        <div class="yo-btns"><button type="button" class="yo-cancel">やめる</button><button type="button" class="yo-save">保存</button></div>
      </div>`;
      document.body.appendChild(el);
      const $ = (id) => document.getElementById(id);
      const num = (s) => {
        const t = String(s || '').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\s/g, '');
        return /^\d+$/.test(t) ? parseInt(t, 10) : (t === '' ? null : NaN);
      };
      const showMan = () => {
        const y = App.parseUri($('yo-u').value);
        $('yo-man').textContent = y == null ? '' : Number.isNaN(y) ? '数字で入れてください' : `＝ ${y.toLocaleString()}円（${App.uriMan(y)}万）`;
      };
      const setB = (b) => {
        $('yo-b').value = b == null ? '' : b;
        const t = App.teisuOf(b);
        if (t != null) $('yo-t').value = t;
      };
      el.addEventListener('click', (e) => {
        e.stopPropagation();   // 下の画面（タブレットの店用モードのタップなど）に届かせない
        if (e.target === el) { App.closeYosanEditor(); return; }
        const b = e.target.closest('[data-yoed]');
        if (b) {
          const k = b.dataset.yoed;
          if (k[0] === 'b') {
            const cur = num($('yo-b').value) || 0;
            setB(Math.max(0, k[1] === '+' ? (Math.floor(cur / 5) + 1) * 5 : (Math.ceil(cur / 5) - 1) * 5));
          } else {
            const cur = num($('yo-t').value) || 0;
            $('yo-t').value = Math.max(0, cur + (k[1] === '+' ? 1 : -1));
          }
          return;
        }
        if (e.target.closest('.yo-cancel')) { App.closeYosanEditor(); return; }
        if (e.target.closest('.yo-save')) {
          const bv = num($('yo-b').value), tv = num($('yo-t').value), uv = App.parseUri($('yo-u').value);
          if (Number.isNaN(bv) || Number.isNaN(tv)) { alert('予算と定数は数字で入れてください'); return; }
          if (Number.isNaN(uv)) { alert('実は数字で入れてください（例：473200 または 47.3）'); return; }
          const o = App._yoEd.opts;
          App.setYosan(o.ds, { b: bv, t: tv, u: uv }).catch(() => App.toast && App.toast('保存できませんでした', 'error'));
          App.closeYosanEditor();
          if (o.onSave) o.onSave();
        }
      });
      $('yo-b').addEventListener('input', () => {
        const b = num($('yo-b').value);
        if (b != null && !Number.isNaN(b)) { const t = App.teisuOf(b); if (t != null) $('yo-t').value = t; }
      });
      $('yo-u').addEventListener('input', showMan);
      App._yoEd = { el, opts: null, showMan };
    }
    const ed = App._yoEd;
    ed.opts = opts;
    const yo = App.yosanOf(opts.ds) || {};
    const wd = '日月火水木金土'[new Date(opts.ds + 'T00:00:00').getDay()];
    document.getElementById('yo-title').textContent = `${App.fmtMD(opts.ds)}（${wd}）の予算・定数・実`;
    document.getElementById('yo-b').value = yo.b == null ? '' : yo.b;
    document.getElementById('yo-t').value = yo.t == null ? '' : yo.t;
    document.getElementById('yo-u').value = yo.u == null ? '' : yo.u;
    document.getElementById('yo-orig').textContent = (yo.b0 != null && (yo.b0 !== yo.b || yo.t0 !== yo.t))
      ? `はじめ（売上予算表）：予算 ${yo.b0}・定数 ${yo.t0 == null ? '−' : yo.t0}` : '';
    ed.showMan();
    ed.el.classList.add('open');
    if (opts.focus === 'u') setTimeout(() => { const f = document.getElementById('yo-u'); f.focus(); f.select(); }, 50);
  },
  closeYosanEditor() {
    if (App._yoEd) { App._yoEd.el.classList.remove('open'); App._yoEd.opts = null; }
  },

  /* ===== UPの日 =====
     忙しかった日の売上に応じて時給を上げる日。500円 / 1000円 / 1500円の3種類（1500円は 2026/11/22 に追加） */
  UP_LEVELS: ['500', '1000', '1500'],
  upKey(d) { return `up_${d}`; },
  upOf(cells, d) {
    const v = String((cells || {})[App._safeCellKey(App.upKey(d))] || '');
    return App.UP_LEVELS.indexOf(v) >= 0 ? v : '';
  },
  setUp(reqId, d, v) {
    const t = String(v == null ? '' : v);
    App.setManualCell(reqId, App.upKey(d), App.UP_LEVELS.indexOf(t) >= 0 ? t : '');
  },
  // 押すたびに なし → 500 → 1000 → 1500 → なし
  nextUp(v) {
    const i = App.UP_LEVELS.indexOf(String(v || ''));
    return i < 0 ? App.UP_LEVELS[0] : (App.UP_LEVELS[i + 1] || '');
  },

  // メモ欄の「まか○○」= スタッフ・家族以外でその日まかないを食べる人
  //   「まかゆうま」→ 1名（ゆうま）
  //   「まかゆうま まかみき」→ 2名
  //   「まか2」「まか2人」「まか2名」→ 2名
  //   「まか-2名」→ **2名減らす**（急に来なくなった等で数を減らしたいとき）
  //   「まかないゆうま」も同じ（「ない」はあってもなくてもよい）
  extraMakanai(txt) {
    const t = String(txt || '').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
    const out = { count: 0, names: [] };
    const re = /まか(?:ない)?[\s　]*([^\s　、。,，・／\/+＋]*)/g;
    let m;
    while ((m = re.exec(t)) !== null) {
      const rest = (m[1] || '').trim();
      // 数だけのときは人数として足し引きする。頭にマイナスが付いていれば減らす
      const num = rest.match(/^([-−ー－]?)\s*(\d+)\s*[人名]?$/);
      if (num) {
        const n = (parseInt(num[2], 10) || 0) * (num[1] ? -1 : 1);
        out.count += n;
        if (n) out.names.push((n < 0 ? '−' : '') + Math.abs(n) + '名');
      } else {
        out.count += 1;
        out.names.push(rest || 'まかない');
      }
      if (re.lastIndex === m.index) re.lastIndex++;
    }
    out.count = Math.max(-20, Math.min(20, out.count));
    return out;
  },

  // スタッフのメモから「○曜は後回し」を読む → [0..6]（月=0）
  //   「土曜は後回し」「土日は優先しない」「土・日 後回し」など
  //   その曜日だけ、自動割り当ての並びで一番後ろに回る（枠が余れば入る）
  parseNoPriorityDays(note) {
    const t = String(note || '');
    const out = [];
    const re = /([\u6708\u706b\u6c34\u6728\u91d1\u571f\u65e5][\u6708\u706b\u6c34\u6728\u91d1\u571f\u65e5\u66dc\u30fb\u3001,\uff65\s\u3000]*)(?:\u306f|\u306e\u307f|\u3060\u3051)?\s*(?:\u512a\u5148\u3057\u306a\u3044|\u512a\u5148\u305b\u305a|\u512a\u5148\u306a\u3057|\u5f8c\u56de\u3057|\u3042\u3068\u307e\u308f\u3057)/g;
    let m;
    while ((m = re.exec(t)) !== null) {
      // 「土曜日は後回し」の「曜日」の日を日曜と読まない（2026/10/16 まで 土・日 になっていた）
      for (const c of m[1].replace(/曜日/g, '曜')) {
        const i = App.DOW_LABELS.indexOf(c);
        if (i >= 0 && out.indexOf(i) < 0) out.push(i);
      }
    }
    return out.sort((a, b) => a - b);
  },

  // 家族（役職）。まかないの人数に含める
  //   店=店長 / 若奥=若奥さん / 奥=奥さん / 会=会長
  FAMILY: ['\u5e97', '\u82e5\u5965', '\u5965', '\u4f1a'],
  FAMILY_FULL: { '\u5e97': '\u5e97\u9577', '\u82e5\u5965': '\u82e5\u5965\u3055\u3093', '\u5965': '\u5965\u3055\u3093', '\u4f1a': '\u4f1a\u9577' },

  // 休む家族の**人数**を返す。誰か分からないときは「1人」「2人」と数字で書ける
  //   例: '会奥' → 2 / '若' → 1 / '1人' → 1 / '2' → 2 / '店 1人' → 2 / '' → 0
  familyOffCount(txt) {
    const t = String(txt || '').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
    const names = App.parseFamilyOff(t);
    let rest = t;
    // 名前（略記含む）を全部取り除いてから数字を拾う
    ['\u82e5\u5965', '\u82e5', '\u5e97', '\u5965', '\u4f1a'].forEach(k => { rest = rest.split(k).join(''); });
    let num = 0;
    const m = rest.match(/\d+/g);
    if (m) m.forEach(x => { num += parseInt(x, 10) || 0; });
    return Math.max(0, Math.min(App.FAMILY.length, names.length + num));
  },

  // 休む家族の書き方。「若奥」は「若」だけでもよい
  FAMILY_ALIAS: { '\u82e5': '\u82e5\u5965' },

  // 「会奥」のような文字列から、その日休む家族を拾う
  //   ※ 「若奥」「若」を先に取る（「奥」と間違えないため）
  parseFamilyOff(txt) {
    let t = String(txt || '');
    const off = [];
    ['\u82e5\u5965', '\u82e5'].forEach(k => {
      if (off.indexOf('\u82e5\u5965') < 0 && t.indexOf(k) >= 0) {
        off.push('\u82e5\u5965'); t = t.split(k).join('');
      }
    });
    ['\u5e97', '\u5965', '\u4f1a'].forEach(k => { if (t.indexOf(k) >= 0) off.push(k); });
    return off;
  },

  // Firebase が初期化済みかどうか
  fbReady: false,
  fbDB: null,
  fbListeners: {},  // requestId -> unsubscribe

  initFirebase() {
    if (App.fbReady) return true;
    if (typeof firebase === 'undefined') return false;
    if (typeof FIREBASE_CONFIG === 'undefined' || !FIREBASE_CONFIG || !FIREBASE_CONFIG.databaseURL) return false;
    try {
      if (!firebase.apps || !firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
      App.fbDB = firebase.database();
      App.fbReady = true;
      return true;
    } catch (e) {
      console.error('Firebase init failed:', e);
      return false;
    }
  },

  isOnline() { return App.fbReady; },

  _read(key, def) {
    try { return JSON.parse(localStorage.getItem(key) || JSON.stringify(def)); }
    catch (e) { return def; }
  },
  _write(key, val) { localStorage.setItem(key, JSON.stringify(val)); },

  /* ===== requests (依頼) ===== */

  getRequests() { return App._read(App.KEYS.requests, []); },
  saveRequest(req) {
    const all = App.getRequests();
    const i = all.findIndex(r => r.id === req.id);
    if (i >= 0) all[i] = req; else all.push(req);
    App._write(App.KEYS.requests, all);
    App.setActiveRequest(req.id);
    // Firebase にもメタを書いておく（update: 手入力データ manual を消さないため）
    if (App.fbReady) {
      App.fbDB.ref('requests/' + req.id).update({
        ws: req.ws, shop: req.shop, staff: req.staff,
        closed: req.closed || [], createdAt: req.createdAt
      }).catch(e => console.error('FB save request failed', e));
    }
    return req;
  },
  getRequest(id) { return App.getRequests().find(r => r.id === id); },
  deleteRequest(id) {
    App._write(App.KEYS.requests, App.getRequests().filter(r => r.id !== id));
    App._write(App.KEYS.replies, App._read(App.KEYS.replies, []).filter(r => r.id !== id));
    const manualAll = App._read(App.KEYS.manual, {});
    delete manualAll[id];
    App._write(App.KEYS.manual, manualAll);
    if (App.getActiveRequest() === id) App._write(App.KEYS.active, null);
    if (App.fbReady) {
      App.fbDB.ref('requests/' + id).remove().catch(()=>{});
      App.fbDB.ref('replies/' + id).remove().catch(()=>{});
    }
    if (App.fbListeners[id]) { App.fbListeners[id](); delete App.fbListeners[id]; }
    if (App.fbListeners['m_' + id]) { App.fbListeners['m_' + id](); delete App.fbListeners['m_' + id]; }
  },

  /* ===== replies (回答) ===== */

  getReplies(id) {
    const all = App._read(App.KEYS.replies, []);
    return id ? all.filter(r => r.id === id) : all;
  },

  // ローカルキャッシュに保存（Firebaseとは独立）
  _saveReplyLocal(reply) {
    if (!reply.receivedAt) reply.receivedAt = new Date().toISOString();
    const all = App._read(App.KEYS.replies, []);
    const i = all.findIndex(r => r.id === reply.id && r.name === reply.name);
    let isUpdate = false;
    if (i >= 0) { all[i] = reply; isUpdate = true; }
    else all.push(reply);
    App._write(App.KEYS.replies, all);
    return { reply, isUpdate };
  },

  // スタッフ側: 回答を送信（Firebase優先）
  submitReply(reply) {
    if (!reply.receivedAt) reply.receivedAt = new Date().toISOString();
    if (App.fbReady) {
      const safeName = encodeURIComponent(reply.name);
      return App.fbDB.ref(`replies/${reply.id}/${safeName}`).set({
        name: reply.name,
        ws: reply.ws,
        d: reply.d,
        dnotes: reply.dnotes || {},   // 曜日ごとの出勤可能時間 { "1": "11-15:30" }
        gnote: reply.gnote || '',
        receivedAt: reply.receivedAt
      }).then(() => ({ ok: true, online: true }));
    }
    return Promise.resolve({ ok: false, online: false });
  },

  // 管理者側: Firebase の回答を購読し、ローカルに反映
  subscribeReplies(reqId, onUpdate) {
    if (!App.fbReady) return null;
    if (App.fbListeners[reqId]) App.fbListeners[reqId]();
    const ref = App.fbDB.ref('replies/' + reqId);
    const cb = (snap) => {
      const data = snap.val() || {};
      // Firebaseの結果でローカルキャッシュを更新
      const all = App._read(App.KEYS.replies, []).filter(r => r.id !== reqId);
      Object.values(data).forEach(r => {
        all.push({
          id: reqId, name: r.name, ws: r.ws, d: r.d,
          dnotes: r.dnotes || {}, gnote: r.gnote || '', receivedAt: r.receivedAt
        });
      });
      App._write(App.KEYS.replies, all);
      onUpdate && onUpdate();
    };
    ref.on('value', cb);
    App.fbListeners[reqId] = () => ref.off('value', cb);
    return App.fbListeners[reqId];
  },

  /* ===== 手入力データ (シフト表の直接編集) ===== */

  // FBキーに使えない文字を除去
  _safeCellKey(key) {
    return String(key).replace(/[.#$\/\[\]]/g, '_');
  },

  getManual(reqId) {
    const all = App._read(App.KEYS.manual, {});
    return all[reqId] || {};
  },

  setManualCell(reqId, key, val) {
    const safeKey = App._safeCellKey(key);
    const all = App._read(App.KEYS.manual, {});
    if (!all[reqId]) all[reqId] = {};
    if (val === '' || val == null) delete all[reqId][safeKey];
    else all[reqId][safeKey] = val;
    App._write(App.KEYS.manual, all);
    if (App.fbReady) {
      const ref = App.fbDB.ref(`requests/${reqId}/manual/${safeKey}`);
      (val === '' || val == null ? ref.remove() : ref.set(val)).catch(e => console.error('FB manual save failed', e));
    }
  },

  // 手入力データのFirebase購読（他端末との同期）
  subscribeManual(reqId, onUpdate) {
    if (!App.fbReady) return null;
    const lkey = 'm_' + reqId;
    if (App.fbListeners[lkey]) App.fbListeners[lkey]();
    const ref = App.fbDB.ref(`requests/${reqId}/manual`);
    const cb = (snap) => {
      const data = snap.val() || {};
      const all = App._read(App.KEYS.manual, {});
      all[reqId] = data;
      App._write(App.KEYS.manual, all);
      onUpdate && onUpdate();
    };
    ref.on('value', cb);
    App.fbListeners[lkey] = () => ref.off('value', cb);
    return App.fbListeners[lkey];
  },

  /* ===== スタッフ別設定 (できるポジション・メモ) ===== */

  // { 名前: { positions:['K','R2'], positions2:['W','T'], t2always:false, t2extra:false, note:'', priority:false } }
  // positions0 … 0部(9:00-9:30 朝の準備)でできるポジション（C / 1F / Rj / Tj / m）
  // positions  … 1部(9-16)でできるポジション
  // positions2 … 2部(16-L)でできるポジション（W / T）
  // t2always   … 出勤日は必ず2部T
  // t2extra    … 仕事が終わり次第2部Tに合流（3人の枠外）
  // rank       … 'top'(★★最優先) / 'priority'(★優先) / 'housewife'(主婦) / ''(無印) / 'student'(学生)
  //              優先順位: ★★最優先 > ★優先 > 主婦 > 無印 > 学生
  // daysMin/Max … 週の希望出勤回数（例: 2〜3回）。Max が自動割り当ての上限
  // priority   … 旧データ互換（rank が無ければ priority=true を ★優先 とみなす）
  getStaffMeta() {
    return App._read(App.KEYS.staffmeta, {});
  },

  setStaffMeta(name, meta) {
    const all = App.getStaffMeta();
    all[name] = meta;
    App._write(App.KEYS.staffmeta, all);
    if (App.fbReady) {
      const safeName = App._safeCellKey(encodeURIComponent(name));
      App.fbDB.ref(`staffmeta/${safeName}`).set({ name, ...meta })
        .catch(e => console.warn('FB staffmeta save failed (ルール未設定の可能性):', e.message));
    }
  },

  // スタッフ別設定を消す（名前変更のときの旧キー削除用）
  removeStaffMeta(name) {
    const all = App.getStaffMeta();
    delete all[name];
    App._write(App.KEYS.staffmeta, all);
    if (App.fbReady) {
      const safeName = App._safeCellKey(encodeURIComponent(name));
      App.fbDB.ref(`staffmeta/${safeName}`).remove().catch(() => {});
    }
  },

  /* ===== スタッフの名前を変える ===== */
  //  名前はキーとしてあちこちで使われているので、全部まとめて置き換える。
  //  （名簿 / スタッフ別設定 / 依頼の対象者 / シフト表のセル / 確定シフト / 回答）
  //  ※ 変更履歴の本文はそのときの記録なので書き換えない
  renameStaff(oldName, newName) {
    const res = { ok: false, msg: '', staff: 0, meta: 0, cells: 0, confirmed: 0, replies: 0 };
    oldName = String(oldName || '').trim();
    newName = String(newName || '').trim();
    if (!oldName || !newName) { res.msg = '名前が空です'; return res; }
    if (oldName === newName) { res.msg = '名前が変わっていません'; return res; }

    const list = App.getStaff();
    if (list.indexOf(newName) >= 0) { res.msg = `「${newName}」はすでに名簿にあります`; return res; }

    // 1) 名簿
    const i = list.indexOf(oldName);
    if (i >= 0) { list[i] = newName; App.setStaff(list); res.staff = 1; }

    // 2) スタッフ別設定
    const meta = App.getStaffMeta()[oldName];
    if (meta) { App.setStaffMeta(newName, meta); App.removeStaffMeta(oldName); res.meta = 1; }

    const oldPre = App._safeCellKey('s_' + oldName + '_');
    const newPre = App._safeCellKey('s_' + newName + '_');

    App.getRequests().forEach(req => {
      // 3) 依頼の対象者
      const si = (req.staff || []).indexOf(oldName);
      if (si >= 0) { req.staff[si] = newName; App.saveRequest(req); }

      // 4) シフト表の手入力セル
      const man = App.getManual(req.id);
      Object.keys(man).forEach(k => {
        if (k.indexOf(oldPre) !== 0) return;
        App.setManualCell(req.id, newPre + k.slice(oldPre.length), man[k]);
        App.setManualCell(req.id, k, '');
        res.cells++;
      });

      // 5) 確定シフト
      const conf = App.getConfirmed(req.id);
      if (conf) {
        let ch = false;
        const cells = {};
        Object.keys(conf.cells || {}).forEach(k => {
          if (k.indexOf(oldPre) === 0) { cells[newPre + k.slice(oldPre.length)] = conf.cells[k]; ch = true; }
          else cells[k] = conf.cells[k];
        });
        (conf.avail || []).forEach(a => { if (a && a.n === oldName) { a.n = newName; ch = true; } });
        if (ch) { conf.cells = cells; App.saveConfirmed(req.id, conf); res.confirmed++; }
      }

      // 6) 回答
      const reps = App._read(App.KEYS.replies, []);
      let rch = false;
      reps.forEach(r => { if (r.id === req.id && r.name === oldName) { r.name = newName; rch = true; } });
      if (rch) {
        App._write(App.KEYS.replies, reps);
        res.replies++;
        if (App.fbReady) {
          const encOld = encodeURIComponent(oldName), encNew = encodeURIComponent(newName);
          App.fbDB.ref(`replies/${req.id}/${encOld}`).once('value').then(sn => {
            const v = sn.val();
            if (!v) return null;
            v.name = newName;
            return App.fbDB.ref(`replies/${req.id}/${encNew}`).set(v)
              .then(() => App.fbDB.ref(`replies/${req.id}/${encOld}`).remove());
          }).catch(e => console.warn('FB reply rename failed', e && e.message));
        }
      }
    });

    res.ok = true;
    return res;
  },

  // Firebase から staffmeta を購読（ルール設定済みの場合のみ動作）
  subscribeStaffMeta(onUpdate) {
    if (!App.fbReady) return null;
    const lkey = 'staffmeta';
    if (App.fbListeners[lkey]) App.fbListeners[lkey]();
    const ref = App.fbDB.ref('staffmeta');
    const cb = (snap) => {
      const data = snap.val();
      if (!data) return;  // ルール未設定・データなしなら localStorage を維持
      const all = {};
      Object.values(data).forEach(m => {
        if (!m || !m.name) return;
        // 知らないフィールドも落とさない。
        //   以前は拾う項目を列挙していたため、新しく増やした
        //   rookie（新人）や hours（出勤可能時間）が同期のたびに消えていた
        const o = Object.assign({}, m);
        delete o.name;
        o.positions0 = m.positions0 || [];
        o.positions  = m.positions  || [];
        o.positions2 = m.positions2 || [];
        o.t2always = !!m.t2always;
        o.t2extra  = !!m.t2extra;
        o.rookie   = !!m.rookie;
        o.priority = !!m.priority;
        o.rank  = m.rank  || '';
        o.note  = m.note  || '';
        o.hours = m.hours || '';
        o.daysMin = (m.daysMin === undefined || m.daysMin === '') ? null : m.daysMin;
        o.daysMax = (m.daysMax === undefined || m.daysMax === '') ? null : m.daysMax;
        all[m.name] = o;
      });
      App._write(App.KEYS.staffmeta, all);
      onUpdate && onUpdate();
    };
    ref.on('value', cb, () => {});  // 権限エラーは無視
    App.fbListeners[lkey] = () => ref.off('value', cb);
    return App.fbListeners[lkey];
  },

  /* ===== スタッフマスタ ===== */

  getStaff() {
    const stored = App._read(App.KEYS.staff, null);
    if (stored && stored.length) return stored;
    App._write(App.KEYS.staff, App.DEFAULT_STAFF.slice());
    return App.DEFAULT_STAFF.slice();
  },
  setStaff(list) {
    App._write(App.KEYS.staff, list);
    App._pushSetting('staff', list);
  },
  resetStaffToDefault() {
    App._write(App.KEYS.staff, App.DEFAULT_STAFF.slice());
    App._pushSetting('staff', App.DEFAULT_STAFF.slice());
    return App.DEFAULT_STAFF.slice();
  },

  /* ===== 端末間で共有する設定（スタッフ名簿・朝の基準人数） ===== */
  //  スタッフ名簿はもともとその端末の中だけに保存されていたので、
  //  スマホで開くと初期名簿のままになっていた。settings に入れて全端末で共有する
  _pushSetting(key, val) {
    if (!App.fbReady) return;
    App.fbDB.ref('settings/' + key).set(val)
      .catch(e => console.warn('FB settings save failed (ルール未設定の可能性):', e.message));
  },

  subscribeSettings(onUpdate) {
    if (!App.fbReady) return null;
    const lkey = 'settings';
    if (App.fbListeners[lkey]) App.fbListeners[lkey]();
    const ref = App.fbDB.ref('settings');
    const cb = (snap) => {
      const d = snap.val() || {};
      let changed = false;
      const list = Array.isArray(d.staff) ? d.staff.filter(Boolean) : null;
      if (list && list.length) {
        App._write(App.KEYS.staff, list);
        changed = true;
      } else {
        // Firebase にまだ名簿がない → この端末の名簿が初期値と違うなら初回登録する
        //（初期名簿のままの端末からは上書きしない）
        const local = App._read(App.KEYS.staff, null);
        if (local && local.length && local.join('|') !== App.DEFAULT_STAFF.join('|')) {
          App._pushSetting('staff', local);
        }
      }
      if (d.morningBase != null && !isNaN(parseInt(d.morningBase, 10))) {
        App._write(App.KEYS.morningBase, parseInt(d.morningBase, 10));
        changed = true;
      }
      // 売上予算・定数・実売（日付ごと）
      if (d.yosan && typeof d.yosan === 'object') {
        App._write(App.KEYS.yosan, d.yosan);
        changed = true;
      }
      App.lastSyncAt = new Date();
      if (changed) onUpdate && onUpdate();
    };
    ref.on('value', cb, () => {});
    App.fbListeners[lkey] = () => ref.off('value', cb);
    return App.fbListeners[lkey];
  },

  // アプリのファイルを強制的に取り直してから再読み込み
  //（スマホは古い HTML/JS を抛え込むことがあるため）
  forceUpdate() {
    const files = ['shared.js', 'xlsx-export.js', 'firebase-config.js', 'style.css',
                   'admin.html', 'shift-view.html', 'board.html', 'reply.html', 'memo.html', 'zaiko.html',
                   'zaiko-items.js', 'zaiko-list.html', 'zaiko-edit.html', 'check.html', 'yukyu.html', 'allergy.html', 'kitchen.html'];
    return Promise.all(files.map(f => fetch(f, { cache: 'reload' }).catch(() => {})))
      .then(() => { location.reload(); });
  },

  getActiveRequest() { return App._read(App.KEYS.active, null); },
  setActiveRequest(id) { App._write(App.KEYS.active, id); },

  newRequestId() {
    return 'req_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  },

  /* ===== 共通ユーティリティ ===== */

  copyToClipboard(text) {
    return navigator.clipboard.writeText(text).then(() => true).catch(() => {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); document.body.removeChild(ta); return true; }
      catch (e) { document.body.removeChild(ta); return false; }
    });
  },


  /* ===== 確定シフト（スナップショット＋修正履歴） ===== */

  // { reqId: { version, at, cells:{...}, history:[{v, at, changes:[...]}] } }
  // スタッフの区分を数値にする（小さいほど優先）
  //   0=★★最優先  1=★優先  2=主婦  3=無印  4=学生
  //   最優先は 2026/10/5 に追加。優先の中でも先に決めたい人を分けるため
  //   （同じ★優先どうしだと、どちらが16:30上がりになるか決められなかった）
  RANK_ORDER: { top: 0, priority: 1, housewife: 2, '': 3, student: 4 },
  // 「押し込んででも入れる」区分（autoAssign の第3パスの対象）＝ 最優先 と ★優先
  RANK_PUSH_MAX: 1,
  RANK_LABEL: { top: '\u2605\u2605\u6700\u512a\u5148', priority: '\u2605\u512a\u5148', housewife: '\u4e3b\u5a66', student: '\u5b66\u751f' },
  rankOf(meta) {
    const m = meta || {};
    const r = m.rank || (m.priority ? 'priority' : '');
    // 知らない区分は「無印」と同じ扱い
    return App.RANK_ORDER[r] !== undefined ? App.RANK_ORDER[r] : App.RANK_ORDER[''];
  },
  rankKey(meta) {
    const m = meta || {};
    return m.rank || (m.priority ? 'priority' : '');
  },

  getConfirmedAll() { return App._read(App.KEYS.confirmed, {}); },
  getConfirmed(reqId) { return App.getConfirmedAll()[reqId] || null; },

  saveConfirmed(reqId, snap) {
    const all = App.getConfirmedAll();
    all[reqId] = snap;
    App._write(App.KEYS.confirmed, all);
    if (App.fbReady) {
      App.fbDB.ref('requests/' + reqId + '/confirmed').set(snap)
        .catch(e => console.error('FB confirmed save failed', e));
    }
  },

  // 確定を取り消す（履歴ごと削除）
  clearConfirmed(reqId) {
    const all = App.getConfirmedAll();
    delete all[reqId];
    App._write(App.KEYS.confirmed, all);
    if (App.fbReady) App.fbDB.ref('requests/' + reqId + '/confirmed').remove().catch(() => {});
  },

  subscribeConfirmed(reqId, onUpdate) {
    if (!App.fbReady) return null;
    const lkey = 'c_' + reqId;
    if (App.fbListeners[lkey]) App.fbListeners[lkey]();
    const ref = App.fbDB.ref('requests/' + reqId + '/confirmed');
    const cb = (snap) => {
      const data = snap.val();
      const all = App.getConfirmedAll();
      if (data) {
        data.cells = data.cells || {};
        data.history = data.history || [];
        all[reqId] = data;
      } else {
        delete all[reqId];
      }
      App._write(App.KEYS.confirmed, all);
      onUpdate && onUpdate();
    };
    ref.on('value', cb, () => {});
    App.fbListeners[lkey] = () => ref.off('value', cb);
    return App.fbListeners[lkey];
  },

  // 依頼一覧をFirebaseから読み込む（タブレット表示など、依頼を作っていない端末用）
  subscribeRequests(onUpdate, onError) {
    if (!App.fbReady) return null;
    const lkey = 'reqlist';
    if (App.fbListeners[lkey]) App.fbListeners[lkey]();
    const ref = App.fbDB.ref('requests');
    const cb = (snap) => {
      const data = snap.val() || {};
      const confirmedAll = App.getConfirmedAll();
      const manualAll = App._read(App.KEYS.manual, {});
      // ローカルの依頼は消さず、Firebase 側の内容を上書きマージする
      const byId = {};
      App.getRequests().forEach(r => { byId[r.id] = r; });
      Object.keys(data).forEach(id => {
        const r = data[id] || {};
        if (!r.ws) return;
        byId[id] = { id, ws: r.ws, shop: r.shop || '', staff: r.staff || [], closed: r.closed || [], createdAt: r.createdAt || '' };
        manualAll[id] = r.manual || {};
        if (r.confirmed) {
          const c = r.confirmed;
          c.cells = c.cells || {};
          c.history = c.history || [];
          confirmedAll[id] = c;
        } else {
          delete confirmedAll[id];
        }
      });
      // 他の端末で削除された依頼をこちらでも消す
      //   Firebase に中身があるときだけやる（空の読み取りで全滅しないため）
      const fbIds = Object.keys(data);
      if (fbIds.length) {
        Object.keys(byId).forEach(id => {
          if (fbIds.indexOf(id) >= 0) return;
          delete byId[id];
          delete manualAll[id];
          delete confirmedAll[id];
        });
      }
      const reqs = Object.keys(byId).map(k => byId[k]);
      App._write(App.KEYS.requests, reqs);
      App._write(App.KEYS.manual, manualAll);
      App._write(App.KEYS.confirmed, confirmedAll);
      App.lastSyncAt = new Date();
      onUpdate && onUpdate();
    };
    ref.on('value', cb, (err) => {
      console.warn('FB requests read failed:', err && err.message);
      onError && onError(err);
    });
    App.fbListeners[lkey] = () => ref.off('value', cb);
    return App.fbListeners[lkey];
  },

  /* ===== 勤怠の集計（20日締め） ===== */

  // y年m月の締め期間。20日締めなら (m-1)月21日 〜 m月20日
  closingRange(y, m, cut) {
    const c = Math.max(1, Math.min(28, parseInt(cut, 10) || 20));
    return {
      from: App.toDateStr(new Date(y, m - 2, c + 1)),
      to:   App.toDateStr(new Date(y, m - 1, c))
    };
  },

  // from〜to の出勤回数と UP日の回数を人ごとに数える
  //   出勤 = ポジションか時刻が入っている日。欠勤（欠）の日は数えない
  countAttendance(from, to) {
    const rows = {};
    const touch = (n) => rows[n] || (rows[n] = {
      name: n, days: 0, up500: 0, up1000: 0, up1500: 0, absent: 0, yukyu: 0, bonus: 0, upCount: 0, detail: []
    });
    App.getRequests().forEach(req => {
      const dates = App.weekDates(req.ws);
      if (dates[6] < from || dates[0] > to) return;
      const conf = App.getConfirmed(req.id);
      const live = App.getManual(req.id);
      const base = conf ? (conf.cells || {}) : live;   // 確定済みなら確定版を数える
      const closed = new Set(req.closed || []);
      const g = (n, d, f) => base[App._safeCellKey(`s_${n}_${d}_${f}`)] || '';
      const names = (req.staff || []).slice();
      // 名簿から外れた人でも、シフトが入っていれば数える
      Object.keys(base).forEach(k => {
        const m = k.match(/^s_(.+)_\d_(?:main|start|end)$/);
        if (m && names.indexOf(m[1]) < 0) names.push(m[1]);
      });
      Object.keys(live).forEach(k => {
        const m = k.match(/^s_(.+)_\d_yq$/);
        if (m && names.indexOf(m[1]) < 0) names.push(m[1]);
      });
      for (let d = 0; d < 7; d++) {
        const ds = dates[d];
        if (closed.has(d) || ds < from || ds > to) continue;
        const up = App.upOf(live, d);
        names.forEach(n => {
          // 有給はシフトが入っていない日にも付けられるので、先に数える（出勤には数えない）
          if (App.isYukyu(live, n, d)) { touch(n).yukyu++; return; }
          if (!(g(n, d, 'main') || g(n, d, 'start') || g(n, d, 'end'))) return;
          const r = touch(n);
          if (App.isAbsent(live, n, d)) { r.absent++; return; }
          r.days++;
          if (up === '500') r.up500++;
          else if (up === '1000') r.up1000++;
          else if (up === '1500') r.up1500++;
          r.detail.push({ date: ds, up: up, pos: g(n, d, 'main') });
        });
      }
    });
    const order = App.getStaff();
    // 名簿の人は 出勤0日でも1行出す（2026/10/21）。
    //   勤怠のExcel（担当者名の並び）にそのまま貼るので、行がずれないようにするため
    order.forEach(n => touch(n));
    const list = Object.keys(rows).map(n => rows[n]);
    list.forEach(r => {
      r.bonus = r.up500 * 500 + r.up1000 * 1000 + r.up1500 * 1500;
      // 繁忙手当の回数。給与の勤怠記入表は「＠500×回数」なので 500円の日=1回・1000円の日=2回・1500円の日=3回
      r.upCount = r.up500 + r.up1000 * 2 + r.up1500 * 3;
      r.detail.sort((a, b) => a.date < b.date ? -1 : 1);
    });
    list.sort((a, b) => {
      const ia = order.indexOf(a.name), ib = order.indexOf(b.name);
      return (ia < 0 ? 9999 : ia) - (ib < 0 ? 9999 : ib) || (a.name < b.name ? -1 : 1);
    });
    return list;
  },

  // その期間のUP日一覧（日付順）
  upDaysIn(from, to) {
    const out = [];
    App.getRequests().forEach(req => {
      const dates = App.weekDates(req.ws);
      if (dates[6] < from || dates[0] > to) return;
      const live = App.getManual(req.id);
      const closed = new Set(req.closed || []);
      for (let d = 0; d < 7; d++) {
        const ds = dates[d];
        if (closed.has(d) || ds < from || ds > to) continue;
        const up = App.upOf(live, d);
        if (up) out.push({ date: ds, up: up });
      }
    });
    out.sort((a, b) => a.date < b.date ? -1 : 1);
    return out;
  },

  /* ===== 同じ週に依頼が2つあるとき =====
     間違って作り直した空の依頼が混ざることがある。
     その場合は **中身のある方**を見せる（空の方を開いて「消えた」とならないように） */

  // 依頼の「中身の濃さ」。確定済み > マスが多い > 回答が多い
  requestScore(r) {
    if (!r) return -1;
    const c = App.getConfirmed(r.id);
    const cells = Object.keys((c && c.cells) || App.getManual(r.id) || {}).length;
    return (c ? 1000000 : 0) + cells * 100 + App.getReplies(r.id).length;
  },

  // その週の代表の1件
  bestOfWeek(ws) {
    const list = App.getRequests().filter(r => r.ws === ws);
    if (!list.length) return null;
    return list.slice().sort((a, b) =>
      App.requestScore(b) - App.requestScore(a) ||
      ((a.createdAt || '') < (b.createdAt || '') ? -1 : 1))[0];
  },

  // 週ごとに1件だけ、週の順に並べる（前の週/次の週の移動に使う）
  weekList() {
    const by = {};
    App.getRequests().forEach(r => {
      if (!by[r.ws] || App.requestScore(r) > App.requestScore(by[r.ws])) by[r.ws] = r;
    });
    return Object.keys(by).sort().map(k => by[k]);
  },

  // 同じ週の他の依頼（重複）
  duplicatesOfWeek(ws, exceptId) {
    return App.getRequests().filter(r => r.ws === ws && r.id !== exceptId);
  },

  /* ===== セル編集パネル（シフト表とタブレットの共通） =====
     順番は実際の決め方に合わせてある。
       1部（その日の一番大きな役割）→ 2部（何時まで）→ 出勤時間 → 決定
       そのあとで 0部（微調整）と、本人の希望（参考） */

  CE_P1: ['K', 'R2', 'R1', 'W', 'T'],
  CE_P2: ['W', 'T', 'K'],
  CE_P0: ['C', '1F', 'Rj', 'Tj', 'm', 'C\u30fbm', '1F\u30fbm', 'Rj\u30fbm', 'Tj\u30fbm'],

  // 「R2→（T」のような表記を 1部 / 2部 / 早上がり に分解する
  parseMain(txt) {
    const t = String(txt || '').trim();
    if (!t) return { p1: '', p2: '', early: false };
    const seg = t.split('\u2192');
    if (seg.length > 1) {
      let b = seg.slice(1).join('\u2192');
      const early = /[\uff08(]/.test(b);
      b = b.replace(/[\uff08(\uff09)]/g, '').trim();
      return { p1: seg[0].trim(), p2: b, early };
    }
    const early = /[\uff08(]/.test(t);
    const p = t.replace(/[\uff08(\uff09)]/g, '').trim();
    return early ? { p1: p, p2: p, early: true } : { p1: p, p2: '', early: false };
  },

  composeMain(p1, p2, early) {
    p1 = String(p1 || '').trim();
    p2 = String(p2 || '').trim();
    if (!p1 && !p2) return '';
    if (!p2) return p1;
    if (!p1) return (early ? '\uff08' : '') + p2;
    if (p1 === p2) return early ? `\uff08${p2}` : p1;
    return early ? `${p1}\u2192\uff08${p2}` : `${p1}\u2192${p2}`;
  },

  // 本人の備考（曜日ごと ＋ 全体）
  noteText(reply) {
    if (!reply) return '';
    const parts = [];
    const dn = reply.dnotes || {};
    Object.keys(dn).map(Number).sort((a, b) => a - b).forEach(i => {
      if (dn[i]) parts.push(`${App.DOW_LABELS[i]}:${dn[i]}`);
    });
    if (reply.gnote) parts.push(reply.gnote);
    return parts.join(' / ');
  },

  _ce: null,

  _ceBuild() {
    if (App._ce) return App._ce;
    const css = document.createElement('style');
    css.textContent = `
      #ce-back { display:none; position:fixed; inset:0; z-index:4000;
        background:rgba(15,23,42,0.6); align-items:flex-end; justify-content:center;
        font-family:"Yu Gothic","Hiragino Kaku Gothic ProN","Meiryo",sans-serif; }
      #ce-back.open { display:flex; }
      #ce-back * { box-sizing:border-box; }
      .ce-sheet { background:#fff; color:#0F172A; width:100%; max-width:560px;
        border-radius:18px 18px 0 0; padding:14px 16px 20px; max-height:94vh; overflow-y:auto;
        box-shadow:0 -6px 30px rgba(0,0,0,0.35); -webkit-overflow-scrolling:touch; }
      @media (min-width:640px){ #ce-back{align-items:center} .ce-sheet{border-radius:18px} }
      .ce-head { display:flex; align-items:center; gap:10px; margin-bottom:8px;
        position:sticky; top:-14px; background:#fff; padding:10px 0 8px; z-index:2; }
      .ce-head .ce-name { font-size:1.35rem; font-weight:900; }
      .ce-head .ce-day { font-size:1rem; font-weight:800; color:#64748B; }
      .ce-head .ce-close { margin-left:auto; background:#F1F5F9; border:none; border-radius:10px;
        padding:10px 16px; font-size:0.95rem; font-weight:800; cursor:pointer; font-family:inherit; }
      .ce-hint { font-size:0.82rem; color:#475569; margin:0 0 10px; line-height:1.6;
        background:#F8FAFC; border-radius:8px; padding:8px 10px; }
      .ce-hint:empty { display:none; }
      .ce-field { margin-bottom:14px; }
      .ce-field > label { display:block; font-size:0.88rem; font-weight:900; color:#1E293B; margin-bottom:6px; }
      .ce-field > label .sub { font-weight:600; color:#64748B; font-size:0.78rem; }
      .ce-field input, .ce-field select { width:100%; font-size:1.15rem; font-weight:800;
        padding:13px 12px; border:1.5px solid #CBD5E1; border-radius:12px; background:#fff;
        font-family:inherit; color:#0F172A; }
      .ce-field input:focus, .ce-field select:focus { outline:none; border-color:#4F46E5; }
      .ce-2col { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
      .ce-chips { display:flex; flex-wrap:wrap; gap:8px; margin-top:8px; }
      .ce-chips button { background:#F1F5F9; border:1.5px solid #CBD5E1; border-radius:10px;
        padding:11px 16px; font-size:1.05rem; font-weight:800; cursor:pointer;
        font-family:inherit; color:#334155; min-width:56px; }
      .ce-chips button.on { background:#4F46E5; border-color:#4F46E5; color:#fff; }
      .ce-check { display:flex; align-items:center; gap:10px; font-size:1rem; font-weight:800;
        color:#334155; margin-top:10px; }
      .ce-check input { width:26px; height:26px; }
      .ce-actions { display:flex; gap:10px; margin:18px 0 6px; }
      .ce-actions button { flex:1; border:none; border-radius:12px; padding:16px;
        font-size:1.1rem; font-weight:900; cursor:pointer; font-family:inherit; }
      .ce-actions .ce-clear { background:#FEE2E2; color:#B91C1C; flex:0 0 38%; }
      .ce-actions .ce-ok { background:#4F46E5; color:#fff; }
      .ce-abs { width:100%; padding:14px; border-radius:12px; border:2px solid #FCA5A5;
        background:#fff; color:#B91C1C; font-weight:900; font-size:1rem; cursor:pointer;
        font-family:inherit; margin-bottom:14px; }
      .ce-abs.on { background:#DC2626; border-color:#DC2626; color:#fff; }
      .ce-yq { width:100%; padding:14px; border-radius:12px; border:2px solid #86EFAC;
        background:#fff; color:#15803D; font-weight:900; font-size:1rem; cursor:pointer;
        font-family:inherit; margin-bottom:14px; }
      .ce-yq.on { background:#16A34A; border-color:#16A34A; color:#fff; }
      .ce-later { border-top:2px dashed #E2E8F0; margin-top:6px; padding-top:14px; }
      .ce-later > h4 { font-size:0.82rem; font-weight:900; color:#64748B; margin:0 0 10px; }
    `;
    document.head.appendChild(css);

    const back = document.createElement('div');
    back.id = 'ce-back';
    back.innerHTML = `
      <div class="ce-sheet">
        <div class="ce-head">
          <span class="ce-name" id="ce-name"></span>
          <span class="ce-day" id="ce-day"></span>
          <button class="ce-close" id="ce-close">\u9589\u3058\u308b</button>
        </div>
        <div class="ce-hint" id="ce-hint"></div>
        <div class="ce-field">
          <label>1\u90e8\u3000<span class="sub">9:00\u301c16:00\u3000\u307e\u305a\u3053\u3053\u304b\u3089\u6c7a\u3081\u307e\u3059</span></label>
          <input id="ce-p1" placeholder="\u4f8b: K / R2 / W" autocomplete="off">
          <div class="ce-chips" id="ce-p1-chips"></div>
        </div>

        <div class="ce-field">
          <label>2\u90e8\u3000<span class="sub">16:00\u301cL\u3002\u540c\u3058\u30dd\u30b8\u30b7\u30e7\u30f3\u3092\u7d9a\u3051\u308b\u306a\u3089\u7a7a\u6b04\u3067OK</span></label>
          <input id="ce-p2" placeholder="\u4f8b: W / T" autocomplete="off">
          <div class="ce-chips" id="ce-p2-chips"></div>
          <label class="ce-check">
            <input type="checkbox" id="ce-early">16:30\u3067\u5148\u306b\u4e0a\u304c\u308b
          </label>
        </div>

        <div class="ce-field ce-2col">
          <div>
            <label>\u59cb\u696d</label>
            <input id="ce-start" placeholder="9 / 930 / 10" autocomplete="off" inputmode="numeric">
          </div>
          <div>
            <label>\u7d42\u696d</label>
            <input id="ce-end" placeholder="-16 / -1630 / -L" autocomplete="off">
          </div>
        </div>

        <div class="ce-actions">
          <button class="ce-clear" id="ce-clear">\u3053\u306e\u65e5\u3092\u7a7a\u306b</button>
          <button class="ce-ok" id="ce-ok">\u6c7a\u5b9a</button>
        </div>

        <div class="ce-later">
          <h4>\u2193 \u3053\u3053\u304b\u3089\u306f\u3042\u3068\u3067\u3088\u3044\u3082\u306e</h4>
          <div class="ce-field">
            <label>0\u90e8\u3000<span class="sub">9:00\u301c9:30 \u671d\u306e\u6e96\u5099\u3002\u5168\u90e8\u6c7a\u307e\u3063\u3066\u304b\u3089\u3067OK</span></label>
            <input id="ce-p0" placeholder="\u4f8b: C / C\u30fbm" autocomplete="off">
            <div class="ce-chips" id="ce-p0-chips"></div>
          </div>
          <div class="ce-field ce-2col">
            <div>
              <label>\u51fa\u52e4\u53ef\u5426</label>
              <select id="ce-sym">
                <option value="">\u30fb</option>
                <option value="\u25cb">\u25cb \u7d42\u65e5\u53ef</option>
                <option value="\u25b3">\u25b3 \u6761\u4ef6\u4ed8\u304d</option>
                <option value="\u2715">\u2715 \u4e0d\u53ef</option>
                <option value="\u672a">\u672a \u672a\u5b9a</option>
              </select>
            </div>
            <div>
              <label>\u5e0c\u671b\u6642\u523b\u3000<span class="sub">\u672c\u4eba\u306e\u7533\u544a</span></label>
              <input id="ce-time" placeholder="\u4f8b: 930-16" autocomplete="off">
              <label class="ce-check">
                <input type="checkbox" id="ce-time-none">\u7a7a\u306b\u3059\u308b
              </label>
            </div>
          </div>

          <button type="button" class="ce-abs" id="ce-abs"></button>
          <button type="button" class="ce-yq" id="ce-yq"></button>
        </div>
      </div>`;
    document.body.appendChild(back);

    back.addEventListener('click', (e) => { if (e.target === back) App.closeCellEditor(); });
    back.querySelector('#ce-close').onclick = () => App.closeCellEditor();
    // 「空にする」を押したら入力欄は使わない（手で空にした、という意思表示）
    back.querySelector('#ce-time-none').onchange = (e) => {
      const i = document.getElementById('ce-time');
      if (e.target.checked) i.value = '';
      i.disabled = e.target.checked;
    };
    back.querySelector('#ce-ok').onclick = () => App._ceApply();
    back.querySelector('#ce-clear').onclick = () => App._ceClear();
    // 欠勤と有給はどちらか一方（片方を押すともう片方は外れる）
    back.querySelector('#ce-abs').onclick = () => {
      App._ce.abs = !App._ce.abs; if (App._ce.abs) App._ce.yq = false; App._ceRenderAbs();
    };
    back.querySelector('#ce-yq').onclick = () => {
      App._ce.yq = !App._ce.yq; if (App._ce.yq) App._ce.abs = false; App._ceRenderAbs();
    };

    App._ce = { el: back, target: null, abs: false, yq: false, onSave: null };
    return App._ce;
  },

  _ceRenderAbs() {
    const b = document.getElementById('ce-abs');
    if (!b) return;
    b.classList.toggle('on', !!App._ce.abs);
    b.textContent = App._ce.abs
      ? '\u26a0 \u5f53\u65e5\u6b20\u52e4\uff08\u6b20\uff09\u3000\u2190 \u3082\u3046\u4e00\u5ea6\u62bc\u3059\u3068\u623b\u3057\u307e\u3059'
      : '\u26a0 \u5f53\u65e5\u6b20\u52e4\u306b\u3059\u308b\uff08\u6b20\uff09';
    const y = document.getElementById('ce-yq');
    if (!y) return;
    y.classList.toggle('on', !!App._ce.yq);
    y.textContent = App._ce.yq
      ? '🌴 有給（有）　← もう一度押すと戻します'
      : '🌴 有給にする（有）';
  },

  _ceChips(list, inputId, boxId) {
    const box = document.getElementById(boxId);
    box.innerHTML = list.map(v => `<button type="button" data-v="${v}">${v}</button>`).join('') +
                    `<button type="button" data-v="">\u7a7a\u306b</button>`;
    box.querySelectorAll('button').forEach(b => {
      b.onclick = () => { document.getElementById(inputId).value = b.dataset.v; App._ceMark(); };
    });
  },

  _ceMark() {
    [['ce-p1', 'ce-p1-chips'], ['ce-p2', 'ce-p2-chips'], ['ce-p0', 'ce-p0-chips']].forEach(([i, c]) => {
      const v = (document.getElementById(i).value || '').trim();
      document.getElementById(c).querySelectorAll('button').forEach(b => {
        b.classList.toggle('on', b.dataset.v === v);
      });
    });
  },

  // opts: { reqId, name, day, ws, onSave }
  openCellEditor(opts) {
    const ce = App._ceBuild();
    ce.target = opts;
    ce.onSave = opts.onSave || null;

    const cells = App.getManual(opts.reqId);
    const g = (f) => cells[App._safeCellKey(`s_${opts.name}_${opts.day}_${f}`)] || '';
    const m = App.parseMain(App.normPos(g('main')));
    const dates = App.weekDates(opts.ws);

    document.getElementById('ce-name').textContent = opts.name;
    document.getElementById('ce-day').textContent =
      `${App.fmtMD(dates[opts.day])}\uff08${App.DOW_LABELS[opts.day]}\uff09`;

    const rep = App.getReplies(opts.reqId).find(r => r.name === opts.name);
    const meta = App.getStaffMeta()[opts.name] || {};
    const can = [];
    if ((meta.positions || []).length) can.push(`1\u90e8: ${meta.positions.filter(p => p !== 'R2d').join(',')}`);
    if (App.canDesh(App.getStaffMeta(), opts.name)) can.push('d\uff08\u30c7\u30b7\u30e3\u30c3\u30d7\uff09\u3067\u304d\u308b');
    if ((meta.positions2 || []).length) can.push(`2\u90e8: ${meta.positions2.join(',')}`);
    if ((meta.positions0 || []).length) can.push(`0\u90e8: ${meta.positions0.join(',')}`);
    if (meta.hours) can.push(`\u51fa\u52e4\u53ef\u80fd: ${meta.hours}`);
    const nt = App.noteText(rep);
    const esc = (t) => String(t).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
    document.getElementById('ce-hint').innerHTML =
      (can.length ? esc(can.join(' / ')) : '') + (nt ? `<br>\u672c\u4eba\u306e\u5099\u8003 \u2026 ${esc(nt)}` : '');

    document.getElementById('ce-p1').value = m.p1;
    document.getElementById('ce-p2').value = m.p2;
    document.getElementById('ce-early').checked = m.early;
    document.getElementById('ce-start').value = g('start');
    document.getElementById('ce-end').value = g('end');
    document.getElementById('ce-p0').value = g('sub');
    // 希望時刻は手入力がなければ本人の申告を自動で出している（紫の斜体）。
    //   出勤できなくなったときに自動の値を消す手段がなかったので、
    //   App.TIME_NONE（'なし'）を入れて「手で空にした」を表せるようにした
    const tnBox = document.getElementById('ce-time-none');
    const tnInp = document.getElementById('ce-time');
    tnBox.checked = (g('time') === App.TIME_NONE);
    tnInp.value = tnBox.checked ? '' : g('time');
    tnInp.disabled = tnBox.checked;

    const ms = cells[App._safeCellKey(`s_${opts.name}_${opts.day}_sym`)];
    const auto = rep ? (rep.d[opts.day] || '') : '';
    document.getElementById('ce-sym').value = (ms !== undefined && ms !== '') ? ms
      : (auto === 'o' ? '\u25cb' : auto === 't' ? '\u25b3' : auto === 'x' ? '\u2715' : auto === 'm' ? '\u672a' : '');

    ce.abs = App.isAbsent(cells, opts.name, opts.day);
    ce.yq = App.isYukyu(cells, opts.name, opts.day);
    App._ceRenderAbs();
    App._ceChips(App.CE_P1, 'ce-p1', 'ce-p1-chips');
    App._ceChips(App.CE_P2, 'ce-p2', 'ce-p2-chips');
    App._ceChips(App.CE_P0, 'ce-p0', 'ce-p0-chips');
    App._ceMark();

    ce.el.classList.add('open');
    ce.el.querySelector('.ce-sheet').scrollTop = 0;
    // 希望時刻のマスから開いたときは、その欄まで送る
    //（下の「あとでよいもの」にあるので、開いた位置からでは見えない）
    if (opts.focus === 'time') {
      setTimeout(() => {
        const f = document.getElementById('ce-time');
        if (!f) return;
        (f.closest('.ce-field') || f).scrollIntoView({ block: 'center' });
        if (!f.disabled) f.focus();
      }, 60);
    }
  },

  closeCellEditor() {
    if (App._ce) { App._ce.el.classList.remove('open'); App._ce.target = null; }
  },

  _ceClear() {
    ['ce-p1', 'ce-p2', 'ce-p0', 'ce-start', 'ce-end'].forEach(i => document.getElementById(i).value = '');
    document.getElementById('ce-early').checked = false;
    App._ce.abs = false;
    App._ce.yq = false;
    App._ceRenderAbs();
    App._ceMark();
    App._ceApply();
  },

  _ceApply() {
    const ce = App._ce;
    if (!ce || !ce.target) return;
    const { reqId, name, day } = ce.target;
    const v = (i) => document.getElementById(i).value.trim();
    const set = (f, val) => App.setManualCell(reqId, `s_${name}_${day}_${f}`, val);
    set('main', App.composeMain(v('ce-p1'), v('ce-p2'), document.getElementById('ce-early').checked));
    set('sub', v('ce-p0'));
    set('start', v('ce-start'));
    set('end', v('ce-end'));
    set('time', document.getElementById('ce-time-none').checked ? App.TIME_NONE : v('ce-time'));
    set('sym', v('ce-sym'));
    set('abs', ce.abs ? '1' : '');
    set('yq', ce.yq ? '1' : '');
    const cb = ce.onSave;
    App.closeCellEditor();
    if (cb) cb();
  },

  /* ===== 出勤可能時間（スタッフマスタ） =====
     毎週の希望と組み合わせて使う。
     例：駒原さんの出勤可能時間が 930-1630 なら、
           備考に「-1630」だけ書いてあっても 930-1630 と判断できる */

  // '930-1630' / '9:30-16:30' / '10-L' → { start, end }。読めなければ null
  parseHours(txt) {
    const t = String(txt || '').trim();
    if (!t) return null;
    const n = t.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
    const m = n.match(/^(\d{1,2})(?::|：|時)?([0-5]\d)?\s*[-〜～~−ー－]\s*(L|l|Ｌ|ラスト|(\d{1,2})(?::|：|時)?([0-5]\d)?)$/);
    if (!m) return null;
    const start = parseInt(m[1], 10) + (m[2] ? parseInt(m[2], 10) / 60 : 0);
    const end = m[4] ? parseInt(m[4], 10) + (m[5] ? parseInt(m[5], 10) / 60 : 0) : 99;
    if (isNaN(start) || isNaN(end)) return null;
    return { start: Math.round(start * 2) / 2, end: end >= 99 ? 99 : Math.round(end * 2) / 2 };
  },

  staffHours(meta, name) {
    return App.parseHours(((meta || {})[name] || {}).hours);
  },

  // 時刻を表記に戻す（9.5 → '930' / 99 → 'L'）
  fmtHour(t, isEnd) {
    if (t >= 99) return isEnd ? 'L' : '';
    return t % 1 === 0.5 ? `${Math.floor(t)}30` : String(t);
  },
  fmtRange(c) {
    if (!c) return '';
    const a = (c.start > 0) ? App.fmtHour(c.start, false) : '';
    const b = (c.end < 99) ? App.fmtHour(c.end, true) : (c.start > 0 ? 'L' : '');
    if (!a && !b) return '';
    return `${a}-${b}`;
  },

  // 新人かどうか
  isRookie(meta, name) { return !!((meta || {})[name] || {}).rookie; },

  /* ===== 希望時間のパース =====
   * スタッフが備考に書いた「9時半〜16時半」「16時まで」などを
   * { start: 9.5, end: 16.5 } の形にする。
   * シフト表の自動割り当てと、タブレットの希望時間表示で同じものを使う */

  // 時刻1つ分のパターン: "9" "9:30" "9時" "9時半" "930" "9時30分"
  // → 3つのキャプチャ（時 / 分パターンA / 分パターンB）を持つ
  // 「1500まで」「1630まで」のようにコロンなしで分をつける書き方も読む
  //（以前は 30分と半だけだったので「1500まで」が 0時 になっていた）
  TIME_TOKEN: '(\\d{1,2})(?:[:：時]\\s*(\\d{1,2}|半)\\s*分?|時|([0-5]\\d|半))?',
  SEP: '\\s*(?:[-−ー－〜～~]+|から)\\s*',

  // 分を時間（小数）にする。「:00」は0分なので足さない
  //（30分単位でない半端な分は、始業は遅い側・終業は早い側に丸めて安全側に寄せる）
  _minOf(a, b, isStart) {
    const v = (a === undefined || a === null || a === '') ? b : a;
    if (v === undefined || v === null || v === '') return 0;
    if (v === '半') return 0.5;
    const mm = parseInt(v, 10);
    if (isNaN(mm) || mm === 0) return 0;
    if (mm === 30) return 0.5;
    return isStart ? (mm < 30 ? 0.5 : 1) : (mm < 30 ? 0 : 0.5);
  },

  // 戻り値: { 0: {start: 9, end: 15}, ..., _default: {...} }
  //   (day index → 制約。end=99 は「ラストまでOK」。
  //    _default = 曜日指定なしの時間 → ○△をつけた全日に適用)
  parseTimeConstraints(gnote) {
    const T = App.TIME_TOKEN, SEP = App.SEP, minOf = App._minOf;
    const result = {};
    if (!gnote) return result;
    // 全角数字を半角に正規化
    gnote = String(gnote).replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
    const dowMap = { '月': 0, '火': 1, '水': 2, '木': 3, '金': 4, '土': 5, '日': 6 };
    // 文をスラッシュ・改行・読点で分割
    const parts = gnote.split(/[\/\n、。]/);
    for (const part of parts) {
      // 曜日の抽出（複数曜日対応: 「火・木は…」）
      const days = [];
      // 「月:9:30-16」「土日は…」のような書き方も拾う
      const dowMatches = part.match(/[月火水木金土日](?=[月火水木金土日]|曜|[はの・、:：]|$)/g) || part.match(/[月火水木金土日]曜/g);
      if (dowMatches) dowMatches.forEach(m => { const d = dowMap[m[0]]; if (d !== undefined && !days.includes(d)) days.push(d); });

      let start = null, end = null;
      // "9-15" "9時-15時半" "9:30-16" "930-16" "11時から15時" パターン
      let m = part.match(new RegExp(T + SEP + T));
      if (m) {
        start = parseFloat(m[1]) + minOf(m[2], m[3], true);
        end = parseFloat(m[4]) + minOf(m[5], m[6], false);
      } else if ((m = part.match(new RegExp(T + SEP + '(?:L|l|Ｌ|ラスト|ラストまで|最後)')))) {
        // "9-L" "9時〜ラスト" → 終業はラストまで
        start = parseFloat(m[1]) + minOf(m[2], m[3], true);
        end = 99;
      } else {
        // "17時以降" "17時半から" パターン
        m = part.match(new RegExp(T + '\\s*分?\\s*(?:以降|以後|から)'));
        if (m) { start = parseFloat(m[1]) + minOf(m[2], m[3], true); end = 99; }
        else {
          // "15時まで" パターン
          m = part.match(new RegExp(T + '\\s*分?\\s*(?:まで|迄)'));
          if (m) { start = 0; end = parseFloat(m[1]) + minOf(m[2], m[3], false); }
          else {
            // 「-1630」「～16:30」のように **終わりだけ** 書かれた場合。
            //   始業はスタッフマスタの「出勤可能時間」で埋める
            m = part.match(new RegExp('(?:^|[^0-9])[-−ー－〜～~]\\s*' + T + '\\s*$'));
            if (m) { start = 0; end = parseFloat(m[1]) + minOf(m[2], m[3], false); }
            else {
              // 「1600」「16時」のように **時刻だけ** 書かれた場合。
              //   12時以降なら上がりの時刻（朝は9時から）、それより前なら入りの時刻とみなす
              //   △や「でお願いします」は外して、残りが時刻だけのときに限る（「週2」などを拾わない）
              const bare = part.replace(/[\s　△▲○◯]/g, '')
                .replace(/(?:で)?(?:お願い(?:します|いたします)?)?[。!！]*$/, '');
              m = bare.match(new RegExp('^' + T + '$'));
              const hh = m ? parseInt(m[1], 10) : NaN;
              if (m && hh >= 12 && hh <= 23) { start = 0; end = hh + minOf(m[2], m[3], false); }
              else if (m && hh >= 7 && hh < 12) { start = hh + minOf(m[2], m[3], true); end = 99; }
            }
          }
        }
      }
      if (start === null && end === null) continue;
      const cons = { start: start ?? 0, end: end ?? 99 };
      if (days.length) {
        days.forEach(d => { result[d] = cons; });
      } else {
        // 曜日指定なし → ○△をつけた全日のデフォルト制約
        result._default = cons;
      }
    }
    return result;
  },

  // 回答1件分の時間制約を組み立てる（曜日ごと備考 > 全体備考 の優先順）
  buildTimeCons(reply, meta) {
    const result = App.parseTimeConstraints(reply.gnote);
    const dn = reply.dnotes || {};
    Object.keys(dn).forEach(k => {
      const i = Number(k);
      if (isNaN(i) || !dn[k]) return;
      const p = App.parseTimeConstraints(dn[k]);
      // 曜日ごと欄は曜日名なしで書かれる想定（"9:30-16"）。曜日名が書かれていても拾う
      const cons = p[i] || p._default || Object.values(p)[0] || null;
      if (cons) result[i] = cons;
    });
    // 書いてない側を、スタッフマスタの「出勤可能時間」で埋める
    //   例）駒原 930-1630 で、備考が「-1630」だけ → 930-1630 とする
    const h = App.staffHours(meta || App.getStaffMeta(), reply.name);
    if (h) {
      Object.keys(result).forEach(k => {
        const c = result[k];
        // 書いてない側だけ埋める。その週の希望が書いてあればそちらを優先
        if (!c.start) c.start = h.start;
        if (c.end >= 99) c.end = h.end;
      });
    }
    // それでも入りの時刻がなければ、店が始まる 朝9時から とみなす
    //   「1600」「16時まで」だけの人 → 9-16
    Object.keys(result).forEach(k => { if (!result[k].start) result[k].start = App.OPEN_HOUR; });
    return result;
  },

  // その日の制約を取り出す（曜日指定 > 曜日なしデフォルト の順）
  consOfDay(cons, day) {
    if (!cons) return null;
    return cons[day] || cons._default || null;
  },

  // 本人の希望時刻を文字にする（'930-17' / '-16' / ''）
  //   曜日を書かずに「9時半〜17時でお願いします」とだけ書いた人は _default に入るので、
  //   その日だけの指定がなければ _default を使う
  wishTimeText(reply, day, meta) {
    if (!reply || !reply.d) return '';
    const s = reply.d[day];
    if (s !== 't' && s !== 'o') return '';
    return App.fmtRange(App.consOfDay(App.buildTimeCons(reply, meta), day));
  },

  // 希望時刻の欄に出す文字を決める。
  //   手入力があればそれ、無ければ本人の申告（自動）。
  //   手入力が TIME_NONE なら「手で空にした」ので何も出さない
  //   （出勤できなくなった人の申告時間を消すため。2026/10/5 に追加）
  TIME_NONE: 'なし',
  // 出勤可否を手でこれにした日は、自動の希望時刻を出さない
  //   （出られないと決まった人の申告時間が残っていても意味がないため）
  NO_WISH_SYM: ['✕', '×', '未'],
  timeCellText(manualVal, autoVal, manualSym) {
    const mv = String(manualVal == null ? '' : manualVal).trim();
    if (mv === App.TIME_NONE) return '';
    if (mv) return mv;                       // 手で書いた時間はいつでも出す
    const sy = String(manualSym == null ? '' : manualSym).trim();
    if (sy && App.NO_WISH_SYM.indexOf(sy) >= 0) return '';
    return String(autoVal || '');
  },

  lineShareUrl(text) {
    return 'https://line.me/R/share?text=' + encodeURIComponent(text);
  },

  toast(msg, kind = 'info') {
    const el = document.createElement('div');
    el.className = 'toast toast-' + kind;
    el.textContent = msg;
    document.body.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 300);
    }, 3000);
  }
};

// Firebase の自動初期化（HTML側で firebase SDK を読み込んでいれば）
if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    App.initFirebase();
  });
}
