/**
 * ============================================================
 *  かりん予約BOT（専用の公式アカウント版）  第6段階（フォームでお客様の電話番号も登録）
 * ============================================================
 *  タスク管理BOTとは別の公式アカウント・別のGASで動く。既存BOTには一切触らない。
 *  新しいスプレッドシート「かりん予約台帳」の Apps Script にこのファイルだけ貼る。
 *
 *  できること
 *   1. 食べログ通知メール（新規・変更・キャンセル）を5分おきに「かりん_予約」シートへ取り込み
 *   2. グループLINEでの質問に即答
 *        「今日の予約」「明日の予約」「12/20の予約」
 *        「個室空いてる？」「12/20 個室」「テーブル空いてる？」
 *        「何日空いてる？」「何名まで入る？」「12/20 何名まで入る？」
 *   3. 電話予約の登録・修正は入力フォームからのみ（グループで普通に書いた文章では登録しない）
 *      フォームから送ると「【フォーム】予約 12/20 19:00 4名 田中 個室2 電話」がグループに届き、BOTが登録する
 *      取り消しはカードの「取り消す」ボタンから
 *      誰が追加・修正・取り消ししたかは「かりん_予約履歴」シートと各カードに残る
 *   4. 夕方に「電話予約の入力漏れ確認」＋「朝の食べログ一覧との照合結果」をグループへ送信
 *   5. 「使い方」で使い方を返す／「あいさつ1」で従業員向けの案内（アナウンス固定用）を返す
 *   6. 「予約フォーム」で電話予約の入力フォーム（LIFF）のボタンを返す
 *      （BOTの返事は応答メッセージなので通数にカウントされない）
 *
 *  はじめにやること
 *   ・スクリプトプロパティに CHANNEL_ACCESS_TOKEN（新しい公式アカウントのトークン）を保存
 *   ・ウェブアプリとしてデプロイし、URLをLINE DevelopersのWebhook URLに入れる
 *   ・karinSetupTriggers を1回実行（Gmailの許可画面が出るので許可する）
 *   ・karinImportPast を1回実行（過去60日分のメールを取り込む）
 *   ・BOTを予約用グループに招待し、グループで「予約BOT登録」と送る
 *   ・（フォームを使う場合）スクリプトプロパティ KARIN_LIFF_ID にLIFF IDを入れる
 *   ・（フォームに空きを出す場合）スクリプトプロパティ KARIN_LOGIN_CHANNEL_ID に
 *     LINEログインチャネルの「チャネルID」を入れる
 *
 *  席の重なり
 *   ・フォームで日付と時間を選ぶと、埋まっている席が灰色になり「18:00 田中」と出る
 *   ・登録の直前に食べログメールを取り込み直してから重なりを確認する
 *   ・あとから届いた食べログの予約が、登録済みの予約と重なったらグループに知らせる
 *   ・一覧や夕方のチェックで、重なっている予約に「⚠重なり」を付ける
 *
 *  ※食べログメールが届くGoogleアカウント（yamadaudemy555）で作ること
 *  触らないもの：既存のタスク管理BOT・食べログノート・客向け公式LINE
 *  電話番号はフォームで入力したものだけ保存する（食べログメールの電話番号は取り込まない）
 *  電話番号はグループのトークに数字を出さない（カードは一部を隠して表示し「電話する」ボタンで発信）
 * ============================================================
 */

// ===== 設定（ここだけ変えればOK） =====
const KARIN = {
  SHEET_NAME: 'かりん_予約',
  LOG_SHEET_NAME: 'かりん_予約メール取込ログ',
  HIST_SHEET_NAME: 'かりん_予約履歴',   // 誰が・いつ・何をしたかの記録
  GMAIL_FROM: 'owner_support@tabelog.com',
  OPEN: '17:00',          // 空き時間を計算するときの営業開始（要確認）
  CLOSE: '23:30',         // 空き時間を計算するときの最終（要確認）
  MIN_FREE_MIN: 60,       // これより短い空きは「空き」と出さない（分）
  DEFAULT_STAY_MIN: 120,  // 電話予約で滞在時間が分からないときの見込み（分）
  EVENING_HOUR: 16,       // 夕方チェックの時（要相談）
  EVENING_MINUTE: 30,     // 夕方チェックの分（GASの仕様で前後15分ずれることがある）
  // 夕方チェックの送り方
  //  'always'  … 毎日グループに送る
  //  'notice'  … 今日の予約0件・照合ズレなしの日は送らない（送信通数の節約）
  EVENING_MODE: 'always',
  IMPORT_EVERY_MIN: 5,    // 食べログメールを読みに行く間隔（分）。1・5・10・15・30から選ぶ
  TZ: 'Asia/Tokyo'
};

// グループIDは「予約BOT登録」でスクリプトプロパティに保存される
function karinGroupId_() {
  return PropertiesService.getScriptProperties().getProperty('KARIN_GROUP_ID') || '';
}

// 電話予約フォーム（LIFF）のURL。スクリプトプロパティ KARIN_LIFF_ID にLIFF IDを入れる
function karinFormUrl_() {
  const id = PropertiesService.getScriptProperties().getProperty('KARIN_LIFF_ID');
  return id ? 'https://liff.line.me/' + id : '';
}

// ============================================================
//  入口：LINEからのWebhook
// ============================================================
function doPost(e) {
  let body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    console.error(err);
  }
  // 入力フォームからの「空き状況ちょうだい」
  if (body.action === 'avail' || body.action === 'stashPhone') {
    let out;
    try {
      out = body.action === 'avail' ? karinApiAvail_(body) : karinApiStashPhone_(body);
    } catch (err) { console.error(err); out = { ok: false, error: String(err.message || err) }; }
    return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
  }
  // LINEからのWebhook
  (body.events || []).forEach(function (event) {
    try { karinHandleEvent(event); } catch (err) { console.error(err); }
  });
  return ContentService.createTextOutput('OK');
}

// ブラウザでURLを開いたとき用（動作確認）
function doGet() {
  return ContentService.createTextOutput('かりん予約BOT 稼働中');
}

// ===== 席の在庫マスタ =====
const KARIN_SEATS = {
  'テーブル1': 3, 'テーブル2': 5, 'テーブル3': 5, 'テーブル4': 5, 'テーブル5': 5,
  '個室1': 5, '個室2': 5, '個室3': 6, '個室4': 5, '個室5': 6
};
const KARIN_LINKS = [
  { name: 'テーブル1・2連結', seats: ['テーブル1', 'テーブル2'] },
  { name: 'テーブル3・4・5連結', seats: ['テーブル3', 'テーブル4', 'テーブル5'] },
  { name: '個室1・2・3連結', seats: ['個室1', '個室2', '個室3'] },
  { name: '個室4・5連結', seats: ['個室4', '個室5'] }
];

// ===== コース名の省略ルール（決まったら追加） =====
// 例: { re: /単品飲み放題/, short: '単品飲み放題' }
const KARIN_COURSE_RULES = [];

// ===== 予約シートの列 =====
const KARIN_COLS = ['予約ID', '日付', '来店時刻', '滞在時間(分)', '人数', '名前', '席種', 'コース',
  '経路', '状態', '登録者', '登録日時', '備考', '食べログ卓(原文)', '最終更新者', '最終更新日時', '電話番号'];
const KC = {}; KARIN_COLS.forEach(function (c, i) { KC[c] = i; });

const KARIN_WEEK = ['日', '月', '火', '水', '木', '金', '土'];

// 入力フォームから送られたメッセージの目印（これが付いたものだけ登録・修正する）
const KARIN_FORM_MARK = /^【フォーム】\s*/;

function karinHandleEvent(event) {
  if (!event || !event.source) return false;
  const src = event.source;

  // グループに招待されたとき
  if (event.type === 'join' && src.type === 'group') {
    karinReply_(event.replyToken, karinGroupId_()
      ? 'かりん予約BOTです。「使い方」で使い方を出します。'
      : 'かりん予約BOTです。このグループで使う場合は「予約BOT登録」と送ってください。');
    return true;
  }
  // カードのボタン（修正・取り消し・詳細）
  if (event.type === 'postback') {
    if (src.type !== 'group' || !karinGroupId_() || src.groupId !== karinGroupId_()) return false;
    let r;
    try { r = karinHandlePostback_(event); } catch (e) { console.error(e); r = '予約BOTでエラーが出ました: ' + e.message; }
    if (r) karinReply_(event.replyToken, r);
    return true;
  }

  if (event.type !== 'message' || !event.message || event.message.type !== 'text') return false;

  const text = karinZen2Han_(String(event.message.text || '')).trim();

  // 最初の1回だけ：このグループを予約BOTのグループとして登録
  if (/^予約BOT登録$/i.test(text)) {
    if (src.type !== 'group') { karinReply_(event.replyToken, 'グループの中で送ってください'); return true; }
    if (karinGroupId_() && karinGroupId_() !== src.groupId) {
      karinReply_(event.replyToken, '別のグループがすでに登録されています。変更はスクリプトプロパティ KARIN_GROUP_ID を消してからやり直してください');
      return true;
    }
    PropertiesService.getScriptProperties().setProperty('KARIN_GROUP_ID', src.groupId);
    karinReply_(event.replyToken, 'このグループを予約BOTのグループとして登録しました。\n「使い方」で使い方を出します。');
    return true;
  }

  // 登録したグループ以外では反応しない（予約情報を外に出さないため）
  if (src.type !== 'group' || !karinGroupId_() || src.groupId !== karinGroupId_()) return false;

  let reply;
  try {
    reply = karinRoute_(text, event);
  } catch (e) {
    console.error(e);
    reply = '予約BOTでエラーが出ました: ' + e.message;
  }
  if (reply === null || reply === undefined) return false;
  karinReply_(event.replyToken, reply);
  return true;
}

// 「あいさつ1」で返す、従業員向けの案内（グループのアナウンスに固定する用）
// 返事なのでメッセージ通数にはカウントされない。固定しやすいように普通の文字で送る
function karinStaffGuideText_() {
  const url = karinFormUrl_();
  return [
    '【かりん予約BOT 使い方】',
    '',
    '📞 電話予約を受けたら',
    '① 先に食べログノートに入力',
    '② 下のフォームから登録（ノートと同じ席を選ぶ）',
    url || '（フォーム未設定）',
    '※このグループのトークからタップして開いてください',
    '',
    '🔍 確認したいとき（このグループに送る）',
    '・今日の予約／明日の予約／12/20の予約',
    '・個室空いてる？／12/20 個室',
    '・何日空いてる？',
    '・何名まで入る？',
    '',
    '✏️ 直す・取り消す',
    '一覧のカードで予約をタップ →「直す」「取り消す」',
    '',
    '⚠ グループに「予約入れて」と書いても登録されません。登録は必ずフォームから'
  ].join('\n');
}

function karinHelpText_() {
  const url = karinFormUrl_();
  return [
    '【かりん予約BOTの使い方】',
    '■ 電話予約の登録（入力フォームのみ）',
    url ? url : '（フォーム未設定）',
    '・「予約フォーム」と送るとボタンが出ます',
    '■ 確認',
    '・今日の予約／明日の予約／12/20の予約',
    '・個室空いてる？／12/20 個室／土曜 テーブル',
    '・何日空いてる？（直近7日）',
    '・何名まで入る？／12/20 何名まで入る？',
    '■ 修正・取り消し',
    '・一覧や登録のカードで予約をタップ →「直す」「取り消す」',
    '・誰が追加・修正・取り消ししたかはカードと履歴シートに残ります',
    '■ 自動',
    '・食べログの予約・変更・キャンセルは自動で入ります',
    '・食べログの予約と席が重なったら知らせます',
    '・夕方に入力漏れ確認と食べログ一覧との照合を流します',
    '※グループで「予約入れて」などと書いても登録はされません'
  ].join('\n');
}

// 発言の振り分け（予約に関係ない発言は null を返す）
function karinRoute_(text, event) {
  const t = text.replace(/[?？!！。]+$/g, '').trim();

  if (/^あいさつ\s*1$/.test(t)) return karinStaffGuideText_();
  if (/^(使い方|ヘルプ|help|予約BOT)$/i.test(t)) return karinHelpText_();
  if (/^(予約フォーム|フォーム|入力フォーム|電話予約)$/.test(t)) return karinFormGuideMsg_('');
  // 入力フォームから届いたものだけ登録・修正する
  if (KARIN_FORM_MARK.test(t)) {
    const b = t.replace(KARIN_FORM_MARK, '');
    if (/^予約\s*(変更|修正)\s+/.test(b)) return karinCmdEdit_(b, event);
    if (/^予約\s+/.test(b)) return karinCmdRegister_(b, event);
    return null;
  }
  // 「予約 12/20 19時 4名 田中」のように登録の形で書かれたときだけ、フォームを案内する
  if (/^予約\s+/.test(t) && /\d+\s*(名|人)/.test(t) && /\d{1,2}(:\d{2}|時)/.test(t) && karinParseDateInText_(t)) {
    return karinFormGuideMsg_('登録は入力フォームからお願いします');
  }

  if (/(何名|何人|なんにん|なんめい)/.test(t) && /(入る|まで|いける|座れ|入れ|はいる)/.test(t)) {
    return karinCapacityText_(karinParseDateInText_(t));
  }

  const hasEmpty = /(空いて|空き|あいて|空いと|あいと|空いとる)/.test(t);
  const date = karinParseDateInText_(t);
  if (hasEmpty) {
    if (/(何日|いつ|今週|1週間|一週間|来週)/.test(t)) return karinWeekText_(karinToday_());
    const d = date || karinToday_();
    if (/テーブル/.test(t)) return karinSeatStatusText_(d, 'テーブル');
    if (/個室/.test(t)) return karinSeatStatusText_(d, '個室');
    return date ? karinSeatStatusText_(d, '全部') : karinWeekText_(karinToday_());
  }

  // 「12/20 個室」「明日 テーブル」のような短い問い合わせ
  if (date && t.length <= 15 && /(個室|テーブル)/.test(t) && !/^予約/.test(t)) {
    return karinSeatStatusText_(date, /個室/.test(t) ? '個室' : 'テーブル');
  }

  if (/予約/.test(t)) {
    // 「12/20に予約入れて」「予約お願い」などの頼みごとには反応しない
    if (/(入れて|いれて|取って|とって|お願い|おねがい|ほしい|欲しい|頼|しといて|しておいて|キャンセル|取消|取り消|変更|修正|追加)/.test(t)) return null;
    if (t === '予約' || /予約(一覧|は|確認|ある|入って|どう)/.test(t) || date) {
      return karinDayListText_(date || karinToday_());
    }
  }
  return null;
}


// 入力フォームの案内カード
function karinFormGuideMsg_(lead) {
  if (!karinFormUrl_()) return 'フォームはまだ設定されていません（スクリプトプロパティ KARIN_LIFF_ID が空です）';
  const body = [];
  if (lead) body.push(fxText_(lead, { weight: 'bold', color: FX.WARN }));
  body.push(fxText_('下のボタンから開いて入力してください。送ると自動で登録されます。', { size: 'sm' }));
  return fxMsg_('電話予約の入力フォーム ' + karinFormUrl_(), fxBubble_('📞 電話予約の入力フォーム', '', body, fxFormFooter_()));
}

// ============================================================
//  返答文をつくる
// ============================================================

// 指定日の予約一覧
function karinDayListText_(ymd) {
  const rows = karinActiveRowsOn_(ymd);
  const total = rows.reduce(function (s, r) { return s + (Number(r.people) || 0); }, 0);
  const conf = karinConflictIds_(rows);
  const body = [];
  if (Object.keys(conf).length) body.push(fxText_('⚠ 席が重なっている予約があります', { size: 'sm', color: FX.WARN, weight: 'bold' }));
  if (!rows.length) body.push(fxText_('予約はまだありません', { color: FX.SUB }));
  rows.forEach(function (r) { body.push(fxResRow_(r, conf[r.id])); });
  body.push(fxSep_());
  body.push(fxFreeLine_('個室', karinFreeAllDay_(rows, '個室', true)));
  body.push(fxFreeLine_('テーブル', karinFreeAllDay_(rows, 'テーブル', true)));
  const und = rows.filter(function (r) { return r.seat === '未定'; }).length;
  if (und) body.push(fxText_('※席未定の予約が' + und + '件あります', { size: 'xs', color: FX.WARN, margin: 'sm' }));
  if (rows.length) body.push(fxText_('予約をタップすると「直す」「取り消す」ができます', { size: 'xxs', color: FX.SUB, margin: 'md' }));
  const sub = rows.length ? rows.length + '件 ' + total + '名' : '0件';
  return fxMsg_(karinLabel_(ymd) + 'の予約 ' + sub, fxBubble_(karinLabel_(ymd) + 'の予約', sub, body));
}

// 個室／テーブルの時間帯ごとの空き
function karinSeatStatusText_(ymd, kind) {
  const rows = karinActiveRowsOn_(ymd);
  const seats = Object.keys(KARIN_SEATS).filter(function (s) {
    return kind === '全部' || s.indexOf(kind) === 0;
  });
  const body = [];
  seats.forEach(function (seat, i) {
    if (i) body.push(fxSep_());
    const busy = karinBusy_(rows, seat);
    const right = [];
    if (!busy.length) {
      right.push(fxText_('空き（終日）', { color: FX.OK, weight: 'bold' }));
    } else {
      busy.forEach(function (b) {
        right.push(fxText_(karinMinToHm_(b.s) + '-' + karinMinToHm_(b.e) + '  ' + b.row.name + '様 ' + b.row.people + '名'));
      });
      const free = karinFree_(busy);
      right.push(fxText_(free.length ? '空き ' + free.map(function (f) {
        return karinMinToHm_(f[0]) + '-' + karinMinToHm_(f[1]);
      }).join(' / ') : '空きなし', { size: 'xs', color: free.length ? FX.OK : FX.WARN }));
    }
    body.push(fxBox_('horizontal', [
      fxBox_('vertical', [
        fxText_(seat, { weight: 'bold' }),
        fxText_(KARIN_SEATS[seat] + '名まで', { size: 'xxs', color: FX.SUB })
      ], { flex: 3 }),
      fxBox_('vertical', right, { flex: 7 })
    ], { spacing: 'md', margin: 'md' }));
  });
  const undecided = rows.filter(function (r) { return r.seat === '未定'; });
  if (undecided.length) {
    body.push(fxSep_());
    body.push(fxHeading_('席未定の予約'));
    undecided.forEach(function (r) { body.push(fxResRow_(r)); });
  }
  const title = karinLabel_(ymd) + (kind === '全部' ? 'の席' : 'の' + kind);
  return fxMsg_(title + 'の空き状況', fxBubble_(title, '空き状況', body));
}

// 直近7日の要約
function karinWeekText_(startYmd) {
  const cell = function (v) { return v === '1・2・3・4・5' ? '全部空き' : v; };
  const body = [fxBox_('horizontal', [
    fxText_('日付', { flex: 3, size: 'xxs', color: FX.SUB }),
    fxText_('予約', { flex: 3, size: 'xxs', color: FX.SUB }),
    fxText_('個室', { flex: 3, size: 'xxs', color: FX.SUB }),
    fxText_('テーブル', { flex: 3, size: 'xxs', color: FX.SUB })
  ], { spacing: 'sm' })];
  for (let i = 0; i < 7; i++) {
    const ymd = karinAddDays_(startYmd, i);
    const rows = karinActiveRowsOn_(ymd);
    const total = rows.reduce(function (s, r) { return s + (Number(r.people) || 0); }, 0);
    const und = rows.filter(function (r) { return r.seat === '未定'; }).length;
    const ko = cell(karinFreeAllDay_(rows, '個室', true));
    const te = cell(karinFreeAllDay_(rows, 'テーブル', true));
    body.push(fxSep_());
    body.push(fxBox_('horizontal', [
      fxText_(karinLabel_(ymd), { flex: 3, weight: 'bold' }),
      fxText_(rows.length + '件' + total + '名' + (und ? '\n未定' + und : ''), { flex: 3, size: 'xs' }),
      fxText_(ko, { flex: 3, size: 'xs', color: ko === 'なし' ? FX.WARN : FX.OK }),
      fxText_(te, { flex: 3, size: 'xs', color: te === 'なし' ? FX.WARN : FX.OK })
    ], { spacing: 'sm', margin: 'sm' }));
  }
  body.push(fxText_('※空き＝その日に予約が1件もない席。時間ごとの空きは「12/20 個室」で確認できます', { size: 'xxs', color: FX.SUB, margin: 'md' }));
  return fxMsg_('直近7日の空き状況', fxBubble_('直近7日の空き状況', karinLabel_(startYmd) + '〜', body));
}

// 最大人数
function karinCapacityText_(ymd) {
  const all = Object.keys(KARIN_SEATS);
  const sum = function (seats) { return seats.reduce(function (s, k) { return s + KARIN_SEATS[k]; }, 0); };
  const lines = [
    '最大人数の目安',
    '・テーブル1: 3名／テーブル2〜5: 各5名',
    '・個室1・2・4: 各5名／個室3・5: 各6名'
  ];
  KARIN_LINKS.forEach(function (l) { lines.push('・' + l.name + ': ' + sum(l.seats) + '名'); });
  lines.push('・貸切（全席）: ' + sum(all) + '名');

  if (ymd) {
    const rows = karinActiveRowsOn_(ymd);
    const freeSeat = function (seat) { return karinBusy_(rows, seat).length === 0; };
    const cands = [];
    all.forEach(function (s) { if (freeSeat(s)) cands.push({ name: s, n: KARIN_SEATS[s] }); });
    KARIN_LINKS.forEach(function (l) {
      if (l.seats.every(freeSeat)) cands.push({ name: l.name, n: sum(l.seats) });
    });
    if (rows.length === 0) cands.push({ name: '貸切（全席）', n: sum(all) });
    cands.sort(function (a, b) { return b.n - a.n; });
    lines.push('');
    if (cands.length) {
      lines.push(karinLabel_(ymd) + 'に丸ごと空いている中で一番大きいのは');
      lines.push('→ ' + cands[0].name + '（' + cands[0].n + '名まで）');
    } else {
      lines.push(karinLabel_(ymd) + 'は丸ごと空いている席がありません。時間帯は「' +
        karinMd_(ymd) + ' 個室」で確認してください');
    }
  }
  return lines.join('\n');
}

// ============================================================
//  一言投げの登録・取り消し
// ============================================================
// 「12/20 19:00 4名 田中 個室2 コース 電話 備考:誕生日」を読む
function karinParseResTokens_(tokens) {
  const o = { date: null, time: null, people: null, seat: null, wish: '', course: '', route: '', telKey: '', rest: [] };
  tokens.forEach(function (tk0) {
    const tk = tk0.replace(/\((日|月|火|水|木|金|土)\)/g, '');
    let v, m;
    // 電話番号はトークに出さず、フォームが先にBOTへ預けた番号の「引換番号」だけが届く
    if ((m = tk.match(/^TEL:#([A-Za-z0-9]{4,20})$/))) { o.telKey = m[1]; return; }
    if (/^電話番号あり$/.test(tk)) return;
    if (!o.date && (v = karinParseDateToken_(tk))) { o.date = v; return; }
    if (!o.time && (v = karinParseTimeToken_(tk))) { o.time = v; return; }
    if (!o.people && (m = tk.match(/^(\d{1,3})(名|人)様?$/))) { o.people = Number(m[1]); return; }
    if (!o.seat && (v = karinParseSeatToken_(tk))) { o.seat = v.seat; o.wish = v.wish; return; }
    if (/^コース/.test(tk) && !/(なし|無し|無)/.test(tk)) { o.course = 'コース'; return; }
    if (/^(席のみ|コースなし|コース無し)$/.test(tk)) { o.course = ''; return; }
    if (/^(電話|LINE|ライン|食べログ|その他)$/i.test(tk)) {
      o.route = /^(LINE|ライン)$/i.test(tk) ? 'LINE' : tk; return;
    }
    o.rest.push(tk.replace(/^備考[:]?/, ''));
  });
  return o;
}

function karinMissing_(o) {
  const missing = [];
  if (!o.date) missing.push('日付');
  if (!o.time) missing.push('時間');
  if (!o.people) missing.push('人数');
  if (!o.rest.length || !o.rest[0]) missing.push('名前');
  return missing;
}

function karinNow_() { return Utilities.formatDate(new Date(), KARIN.TZ, 'yyyy/MM/dd HH:mm:ss'); }

function karinCmdRegister_(text, event) {
  const o = karinParseResTokens_(text.replace(/^予約\s*/, '').split(/\s+/).filter(Boolean));
  const missing = karinMissing_(o);
  if (missing.length) {
    return '登録できませんでした（' + missing.join('・') + 'が読み取れません）\n'
      + '例: 予約 12/20 19時 4名 田中 個室2';
  }
  karinImportQuiet_();   // 直前に入った食べログ予約も確認してから重なりを見る
  const name = o.rest[0].replace(/(様|さん)$/, '');
  const note = [o.wish, o.rest.slice(1).join(' ')].filter(Boolean).join(' ');
  const seat = o.seat || '未定';

  // 同じ予約の二重登録を防ぐ
  const same = karinActiveRowsOn_(o.date).filter(function (r) { return r.name === name && r.time === o.time; });
  if (same.length) return karinResCardMsg_(same[0], 'すでに同じ予約があります（登録していません）', FX.WARN);

  const who = karinDisplayName_(event);
  const now = karinNow_();
  const rec = {
    id: 'P' + Utilities.formatDate(new Date(), KARIN.TZ, 'yyyyMMddHHmmss') + Math.floor(Math.random() * 90 + 10),
    date: o.date, time: o.time, stay: KARIN.DEFAULT_STAY_MIN, people: o.people, name: name,
    seat: seat, course: o.course, route: o.route || '電話', status: '確定',
    registrant: who, registeredAt: now, note: note, rawSeat: '', lastEditor: who, lastEditedAt: now,
    phone: karinTakePhone_(o.telKey)
  };
  const warns = karinSeatWarnings_(rec, null);
  if (o.telKey && !rec.phone) warns.push('⚠ 電話番号を受け取れませんでした。「直す」から入れ直してください');

  karinWithLock_(function () {
    karinUpsert_(rec);
    karinLog_('追加', rec, who, karinResSummary_(rec) + (rec.phone ? ' 電話番号あり' : ''));
  });

  const extra = [];
  if (seat === '未定' && o.wish) {
    const kind = o.wish.indexOf('個室') === 0 ? '個室' : 'テーブル';
    extra.push(fxText_(kind + 'で予約がない席: ' + karinFreeAllDay_(karinActiveRowsOn_(o.date), kind, true), { size: 'xs', color: FX.OK, margin: 'md' }));
  }
  warns.forEach(function (w) { extra.push(fxText_(w, { size: 'xs', color: FX.WARN, margin: 'sm' })); });
  extra.push(fxText_('※食べログノートへの記入もお願いします', { size: 'xxs', color: FX.SUB, margin: 'md' }));
  return karinResCardMsg_(rec, '✅ ' + (rec.route === '電話' ? '電話予約' : rec.route + 'の予約') + 'を登録しました', FX.OK, extra);
}

// 「予約変更 ID:P2026… 12/20 19:00 4名 田中 個室2 …」（フォームの「直す」から届く）
function karinCmdEdit_(text, event) {
  const tokens = text.replace(/^予約\s*(変更|修正)\s*/, '').split(/\s+/).filter(Boolean);
  const idTok = tokens.filter(function (t) { return /^ID:/i.test(t); })[0];
  if (!idTok) return '修正するには、予約のカードの「直す」ボタンから開いてください';
  const id = idTok.replace(/^ID:/i, '');
  const cur = karinFindById_(id);
  if (!cur) return '修正する予約が見つかりませんでした';
  if (cur.status === 'キャンセル') return '取り消し済みの予約なので修正できません';

  const o = karinParseResTokens_(tokens.filter(function (t) { return t !== idTok; }));
  const missing = karinMissing_(o);
  if (missing.length) return '修正できませんでした（' + missing.join('・') + 'が読み取れません）';
  karinImportQuiet_();

  const who = karinDisplayName_(event);
  const next = Object.assign({}, cur, {
    date: o.date, time: o.time, people: o.people,
    name: o.rest[0].replace(/(様|さん)$/, ''),
    seat: o.seat || '未定',
    // 食べログのコース名は「コースあり」のままなら残す
    course: o.course === 'コース' && cur.course ? cur.course : o.course,
    route: o.route || cur.route,
    note: [o.wish, o.rest.slice(1).join(' ')].filter(Boolean).join(' '),
    lastEditor: who, lastEditedAt: karinNow_()
  });
  // 電話番号は入れ直したときだけ変える（何も入れなければ今の番号のまま）
  let telLost = false;
  if (o.telKey) {
    const ph = karinTakePhone_(o.telKey);
    if (ph) next.phone = ph; else telLost = true;
  }

  const diffs = karinDiff_(cur, next);
  if (!diffs.length && !telLost) return karinResCardMsg_(cur, '変更はありませんでした', FX.SUB);

  const warns = karinSeatWarnings_(next, cur.id);
  if (telLost) warns.push('⚠ 電話番号を受け取れませんでした。もう一度「直す」から入れてください');
  karinWithLock_(function () {
    karinWriteRow_(cur.rowIndex, next);
    karinLog_('修正', next, who, diffs.join(' / '));
  });

  const extra = [fxSep_(), fxHeading_('変えたところ')];
  diffs.forEach(function (d) { extra.push(fxText_(d, { size: 'xs' })); });
  warns.forEach(function (w) { extra.push(fxText_(w, { size: 'xs', color: FX.WARN, margin: 'sm' })); });
  if (cur.route === '食べログ') extra.push(fxText_('※食べログの予約です。食べログノート側も直してください', { size: 'xxs', color: FX.SUB, margin: 'md' }));
  return karinResCardMsg_(next, '✏️ ' + who + 'さんが予約を修正しました', FX.EDIT, extra);
}


function karinDoCancel_(r, who) {
  const now = karinNow_();
  karinWithLock_(function () {
    const next = Object.assign({}, r, { status: 'キャンセル', lastEditor: who, lastEditedAt: now });
    karinWriteRow_(r.rowIndex, next);
    karinLog_('取り消し', next, who, karinResSummary_(r));
  });
  const done = Object.assign({}, r, { status: 'キャンセル', lastEditor: who, lastEditedAt: now });
  const extra = r.route === '食べログ'
    ? [fxText_('※食べログの予約です。食べログ側の取り消しもお願いします', { size: 'xs', color: FX.WARN, margin: 'md' })]
    : [];
  return karinResCardMsg_(done, '🗑 ' + who + 'さんが予約を取り消しました', FX.SUB, extra);
}

// カードのボタンが押されたとき
function karinHandlePostback_(event) {
  const q = {};
  String(event.postback.data || '').split('&').forEach(function (kv) {
    const i = kv.indexOf('=');
    if (i > 0) q[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
  });
  const r = q.id ? karinFindById_(q.id) : null;
  if (q.a === 'noop') return null;
  if (!r) return 'その予約が見つかりませんでした';

  if (q.a === 'show') return karinResCardMsg_(r, '予約の詳細', FX.MAIN);

  if (q.a === 'cancelAsk') {
    if (r.status === 'キャンセル') return karinResCardMsg_(r, 'この予約はすでに取り消されています', FX.SUB);
    return fxMsg_('この予約を取り消しますか？', fxBubble_('この予約を取り消しますか？', '', [
      fxText_(karinLabel_(r.date) + ' ' + r.time, { weight: 'bold' }),
      fxText_(r.people + '名 ' + r.name + '様 ' + karinSeatShort_(r.seat))
    ], fxBox_('horizontal', [
      { type: 'button', style: 'secondary', height: 'sm',
        action: { type: 'postback', label: 'やめる', data: 'a=noop' } },
      { type: 'button', style: 'primary', color: FX.WARN, height: 'sm',
        action: { type: 'postback', label: '取り消す', data: 'a=cancelDo&id=' + encodeURIComponent(r.id),
          displayText: karinMd_(r.date) + ' ' + r.name + '様の予約を取り消す' } }
    ], { spacing: 'md', paddingAll: '10px' }), FX.WARN));
  }

  if (q.a === 'cancelDo') {
    if (r.status === 'キャンセル') return karinResCardMsg_(r, 'この予約はすでに取り消されています', FX.SUB);
    return karinDoCancel_(r, karinDisplayName_(event));
  }
  return null;
}

// 重なり・人数オーバーの注意（exceptId の予約は除く）
function karinSeatWarnings_(rec, exceptId) {
  const warns = karinSeatConflicts_(rec, exceptId).map(function (c) {
    return '⚠ ' + c.seat + 'は ' + karinMinToHm_(c.s) + '-' + karinMinToHm_(c.e) + ' ' + c.row.name + '様の予約と重なっています';
  });
  if (rec.seat === '未定') return warns;
  const cap = karinSeatList_(rec.seat).reduce(function (a, st) { return a + (KARIN_SEATS[st] || 0); }, 0);
  if (rec.seat !== '貸切' && cap && rec.people > cap) warns.push('⚠ ' + karinSeatShort_(rec.seat) + 'は' + cap + '名までです（' + rec.people + '名）');
  return warns;
}

// rec と同じ席・重なる時間の予約（exceptId の予約は除く）
function karinSeatConflicts_(rec, exceptId) {
  const out = [];
  if (rec.seat === '未定' || rec.status === 'キャンセル') return out;
  const rows = karinActiveRowsOn_(rec.date).filter(function (r) { return r.id !== exceptId && r.id !== rec.id; });
  const s = karinHmToMin_(rec.time), e = s + (Number(rec.stay) || KARIN.DEFAULT_STAY_MIN);
  karinSeatList_(rec.seat).forEach(function (st) {
    karinBusy_(rows, st).forEach(function (b) {
      if (s < b.e && b.s < e) out.push({ seat: st, s: b.s, e: b.e, row: b.row });
    });
  });
  return out;
}

// その日の予約の中で、席が重なっているものの予約ID
function karinConflictIds_(rows) {
  const ids = {};
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i], b = rows[j];
      const sa = karinSeatList_(a.seat), sb = karinSeatList_(b.seat);
      if (!sa.some(function (x) { return sb.indexOf(x) >= 0; })) continue;
      const as = karinHmToMin_(a.time), ae = as + (Number(a.stay) || KARIN.DEFAULT_STAY_MIN);
      const bs = karinHmToMin_(b.time), be = bs + (Number(b.stay) || KARIN.DEFAULT_STAY_MIN);
      if (as < be && bs < ae) { ids[a.id] = true; ids[b.id] = true; }
    }
  }
  return ids;
}

function karinResSummary_(r) {
  return karinMd_(r.date) + ' ' + r.time + ' ' + r.people + '名 ' + r.name + '様 ' + karinSeatShort_(r.seat)
    + (r.course ? ' コース' : '') + (karinUserNote_(r.note) ? ' 備考:' + karinUserNote_(r.note) : '');
}

function karinDiff_(a, b) {
  const out = [];
  const f = [['日付', 'date', function (v) { return karinLabel_(v); }], ['時刻', 'time'], ['人数', 'people', function (v) { return v + '名'; }],
    ['お名前', 'name'], ['席', 'seat', karinSeatShort_], ['コース', 'course', function (v) { return v ? (v === 'コース' ? 'あり' : v) : 'なし'; }],
    ['受付', 'route'], ['備考', 'note', function (v) { return karinUserNote_(v) || 'なし'; }]];
  f.forEach(function (x) {
    const fmt = x[2] || function (v) { return String(v); };
    const va = fmt(a[x[1]]), vb = fmt(b[x[1]]);
    if (va !== vb) out.push(x[0] + ': ' + va + ' → ' + vb);
  });
  // 電話番号は履歴やトークに数字を残さない
  if ((a.phone || '') !== (b.phone || '')) out.push('電話番号: ' + (a.phone ? '変更' : '追加'));
  return out;
}

// 自動で付くメモ（食べログで変更…など）を除いた、人が書いた備考
function karinUserNote_(note) {
  return String(note || '').split(' / ').filter(function (x) {
    return x && !/^(食べログで|LINEで取消)/.test(x);
  }).join(' ');
}

// 「直す」ボタンで開くフォームのURL（今の内容を入れた状態で開く）
function karinEditUrl_(r) {
  const base = karinFormUrl_();
  if (!base) return '';
  const q = { edit: r.id, d: r.date, t: r.time, p: r.people, n: r.name, s: r.seat,
    c: r.course ? '1' : '', r: r.route, no: karinUserNote_(r.note), tel: r.phone ? '1' : '' };
  return base + '?' + Object.keys(q).map(function (k) { return k + '=' + encodeURIComponent(q[k]); }).join('&');
}

// 予約1件のカード（詳細・登録・修正・取り消しで共通）
function karinResCardMsg_(r, title, color, extra) {
  const cancelled = r.status === 'キャンセル';
  const body = [
    fxPair_('日時', karinLabel_(r.date) + ' ' + r.time, cancelled ? { decoration: 'line-through', color: FX.SUB } : null),
    fxPair_('人数', r.people + '名'),
    fxPair_('お名前', r.name + '様'),
    fxPair_('席', karinSeatShort_(r.seat), r.seat === '未定' ? { color: FX.WARN } : null)
  ];
  if (r.course) body.push(fxPair_('コース', r.course === 'コース' ? 'あり' : r.course));
  if (karinUserNote_(r.note)) body.push(fxPair_('備考', karinUserNote_(r.note)));
  if (r.phone) body.push(fxPair_('電話', karinMaskPhone_(r.phone)));
  body.push(fxPair_('受付', r.route || '-'));
  if (cancelled) body.push(fxPair_('状態', '取り消し済み', { color: FX.WARN }));

  // 誰が・いつ
  body.push(fxSep_());
  body.push(fxText_('登録: ' + (r.registrant || '-') + '（' + karinShortDt_(r.registeredAt) + '）', { size: 'xxs', color: FX.SUB }));
  if (r.lastEditor && (r.lastEditedAt !== r.registeredAt || r.lastEditor !== r.registrant)) {
    body.push(fxText_('最終更新: ' + r.lastEditor + '（' + karinShortDt_(r.lastEditedAt) + '）', { size: 'xxs', color: FX.SUB }));
  }
  (extra || []).forEach(function (x) { body.push(x); });

  let footer = null;
  if (!cancelled) {
    const btns = [];
    const url = karinEditUrl_(r);
    if (url) btns.push({ type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label: '直す', uri: url } });
    btns.push({ type: 'button', style: 'secondary', height: 'sm',
      action: { type: 'postback', label: '取り消す', data: 'a=cancelAsk&id=' + encodeURIComponent(r.id) } });
    const rowsF = [];
    if (r.phone) {
      rowsF.push({ type: 'button', style: 'primary', color: FX.OK, height: 'sm',
        action: { type: 'uri', label: '📞 電話する', uri: 'tel:' + r.phone } });
    }
    rowsF.push(fxBox_('horizontal', btns, { spacing: 'md' }));
    footer = fxBox_('vertical', rowsF, { spacing: 'md', paddingAll: '10px' });
  }
  return fxMsg_(title + ' ' + karinResSummary_(r), fxBubble_(title, '', body, footer, color));
}

function karinShortDt_(v) {
  const m = String(v || '').match(/\d{4}\/(\d{2})\/(\d{2})\s+(\d{2}:\d{2})/);
  return m ? Number(m[1]) + '/' + Number(m[2]) + ' ' + m[3] : String(v || '-');
}

// ============================================================
//  食べログ通知メールの取り込み
// ============================================================
function karinImportMailsTrigger() { karinImportMails(3); }   // 定期実行（トリガー用）
function karinImportPast() { karinImportMails(60, true); }    // 初回に1回だけ手で実行（重なりの知らせは出さない）

function karinImportMails(days, noAlert) {
  const alerts = [];
  karinWithLock_(function () {
    const logSh = karinGetLogSheet_();
    const done = {};
    const logVals = logSh.getDataRange().getValues();
    for (let i = 1; i < logVals.length; i++) done[String(logVals[i][0])] = true;

    const q = 'from:' + KARIN.GMAIL_FROM + ' subject:食べログネット予約 newer_than:' + (days || 3) + 'd';
    const msgs = [];
    let start = 0;
    while (true) {
      const threads = GmailApp.search(q, start, 100);
      threads.forEach(function (th) {
        th.getMessages().forEach(function (m) {
          if (done[m.getId()]) return;
          if (m.getFrom().indexOf(KARIN.GMAIL_FROM) < 0) return; // 転送したコピーは無視
          msgs.push(m);
        });
      });
      if (threads.length < 100) break;
      start += 100;
    }
    // 古い順に処理（新規→変更→キャンセルの順番を守る）
    msgs.sort(function (a, b) { return a.getDate() - b.getDate(); });

    const logRows = [];
    const today = karinToday_();
    msgs.forEach(function (m) {
      const res = karinHandleMail_(m);
      logRows.push([m.getId(), res.type, res.id || '',
        Utilities.formatDate(m.getDate(), KARIN.TZ, 'yyyy/MM/dd HH:mm'),
        Utilities.formatDate(new Date(), KARIN.TZ, 'yyyy/MM/dd HH:mm:ss')]);
      // 新しく入った・変わった食べログ予約が、すでにある予約と重なっていないか
      if (res.rec && res.rec.status !== 'キャンセル' && res.rec.date >= today) {
        const c = karinSeatConflicts_(res.rec, null);
        if (c.length) alerts.push({ rec: res.rec, conflicts: c, type: res.type });
      }
    });
    if (logRows.length) {
      logSh.getRange(logSh.getLastRow() + 1, 1, logRows.length, logRows[0].length).setValues(logRows);
    }
    console.log('取り込み: ' + logRows.length + '通');
  });
  if (!noAlert) alerts.forEach(function (a) { karinPushConflictAlert_(a); });
  return alerts.length;
}

// 登録・修正の直前に、届いたばかりの食べログメールを読む（失敗しても登録は続ける）
function karinImportQuiet_() {
  try { karinImportMails(1); } catch (e) { console.error('直前の取り込みに失敗: ' + e); }
}

// あとから入った食べログ予約が重なったときの知らせ
function karinPushConflictAlert_(a) {
  const body = [
    fxHeading_('食べログから' + (a.type === '変更' ? '変更' : '新しく') + '入った予約'),
    fxResRow_(a.rec, true),
    fxSep_(),
    fxHeading_('重なっている予約')
  ];
  const seen = {};
  a.conflicts.forEach(function (c) {
    if (seen[c.row.id]) return;
    seen[c.row.id] = true;
    body.push(fxResRow_(c.row, true));
  });
  body.push(fxText_('どちらかをタップして席を直してください。食べログの予約の席を変えたときは、食べログノート側も直してください。',
    { size: 'xxs', color: FX.SUB, margin: 'md' }));
  karinPush_(fxMsg_('⚠ 食べログの予約と席が重なっています ' + karinResSummary_(a.rec),
    fxBubble_('⚠ 席が重なっています', karinLabel_(a.rec.date) + ' ' + a.rec.time + '〜', body, null, FX.WARN)));
}

function karinHandleMail_(msg) {
  const subj = msg.getSubject();
  let type = '対象外';
  if (subj.indexOf('【新規予約】') >= 0) type = '新規';
  else if (subj.indexOf('【予約変更】') >= 0) type = '変更';
  else if (subj.indexOf('【予約キャンセル】') >= 0) type = 'キャンセル';
  else if (subj.indexOf('【本日のご来店一覧】') >= 0) type = '一覧';
  if (type !== '新規' && type !== '変更' && type !== 'キャンセル') return { type: type };

  const rec = karinParseBookingMail_(msg.getPlainBody(), msg.getDate());
  if (!rec) return { type: type + '(読取失敗)' };
  rec.status = type === 'キャンセル' ? 'キャンセル' : '確定';
  if (type === '変更') rec.note = '食べログで変更 ' + Utilities.formatDate(msg.getDate(), KARIN.TZ, 'M/d');
  if (type === 'キャンセル') rec.note = '食べログでキャンセル ' + Utilities.formatDate(msg.getDate(), KARIN.TZ, 'M/d');
  rec.lastEditor = '食べログ';
  rec.lastEditedAt = rec.registeredAt;
  karinUpsert_(rec);
  karinLog_('食べログ' + type, rec, '食べログ', karinResSummary_(rec));
  return { type: type, id: rec.id, rec: rec };
}

function karinParseBookingMail_(rawBody, mailDate) {
  const body = karinZen2Han_(rawBody);
  const idm = body.match(/bookingId=(net:\d+)/);
  const get = function (label) {
    const m = body.match(new RegExp('^\\s*' + label + '\\s*:\\s*(.*)$', 'm'));
    if (!m) return '';
    const v = m[1].trim();
    return v.indexOf('→') >= 0 ? v.split('→').pop().trim() : v; // 変更メールは矢印の右側
  };
  const mdText = get('日付');
  const md = mdText.match(/(\d{1,2})\/(\d{1,2})/);
  if (!idm || !md) return null;

  const baseYmd = Utilities.formatDate(mailDate, KARIN.TZ, 'yyyy/MM/dd');
  const rawSeat = get('卓');
  return {
    id: idm[1],
    date: karinInferYear_(Number(md[1]), Number(md[2]), baseYmd),
    time: karinNormHm_(get('来店時刻')),
    stay: karinParseStay_(get('滞在可能時間')),
    people: Number((get('人数').match(/\d+/) || [0])[0]),
    name: karinCleanName_(get('お名前')),
    seat: karinMapSeat_(rawSeat),
    course: karinShortCourse_(get('コース')),
    route: '食べログ',
    status: '確定',
    registrant: '食べログメール',
    registeredAt: Utilities.formatDate(mailDate, KARIN.TZ, 'yyyy/MM/dd HH:mm:ss'),
    note: '',
    rawSeat: rawSeat
  };
}



// ============================================================
//  お客様の電話番号
//  フォームは番号をトークに書かず、先にBOTへ預けて「引換番号」だけをトークに送る
// ============================================================
function karinNormPhone_(v) {
  const d = karinZen2Han_(String(v || '')).replace(/\D/g, '');
  return /^0\d{9,10}$/.test(d) ? d : '';
}

function karinMaskPhone_(p) {
  const d = String(p || '');
  if (d.length < 8) return d ? '****' : '';
  return d.slice(0, 3) + '-****-' + d.slice(-4);
}

// 引換番号から番号を受け取る（1回きり）
function karinTakePhone_(key) {
  if (!key) return '';
  const cache = CacheService.getScriptCache();
  const v = cache.get('tel_' + key);
  if (v) cache.remove('tel_' + key);
  return karinNormPhone_(v);
}

// フォームから「この番号を預かって」（グループのメンバーだけ）
function karinApiStashPhone_(body) {
  const uid = karinVerifyFormUser_(body.token);
  if (!uid) return { ok: false, error: 'このグループのメンバーだけが使えます' };
  const phone = karinNormPhone_(body.phone);
  if (!phone) return { ok: false, error: '電話番号の形が正しくありません（0から始まる10〜11桁）' };
  const key = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
  CacheService.getScriptCache().put('tel_' + key, phone, 3600);  // 1時間で消える
  return { ok: true, key: key };
}

// ============================================================
//  入力フォーム向け：その日の予約（席の埋まり）を返す
//  グループのメンバーだけが見られるように、LINEのログイン情報を確かめる
// ============================================================
function karinApiAvail_(body) {
  const uid = karinVerifyFormUser_(body.token);
  if (!uid) return { ok: false, error: 'このグループのメンバーだけが使えます' };
  karinImportQuiet_();
  const date = karinToYmd_(String(body.date || '').replace(/-/g, '/'));
  if (!date) return { ok: false, error: '日付が読めません' };
  const rows = karinActiveRowsOn_(date).map(function (r) {
    return { id: r.id, time: r.time, stay: Number(r.stay) || KARIN.DEFAULT_STAY_MIN,
      people: r.people, name: r.name, seat: r.seat, route: r.route };
  });
  return { ok: true, date: date, open: KARIN.OPEN, close: KARIN.CLOSE, defaultStay: KARIN.DEFAULT_STAY_MIN, reservations: rows };
}

// フォームのLINEログイン情報から、本人がグループのメンバーか確かめる（30分覚えておく）
function karinVerifyFormUser_(token) {
  if (!token) return '';
  const cache = CacheService.getScriptCache();
  const key = 'u_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)).slice(0, 40);
  const hit = cache.get(key);
  if (hit) return hit;

  const channelId = PropertiesService.getScriptProperties().getProperty('KARIN_LOGIN_CHANNEL_ID');
  if (!channelId) throw new Error('スクリプトプロパティ KARIN_LOGIN_CHANNEL_ID が空です');
  const v = UrlFetchApp.fetch('https://api.line.me/oauth2/v2.1/verify?access_token=' + encodeURIComponent(token), { muteHttpExceptions: true });
  if (v.getResponseCode() !== 200) return '';
  if (String(JSON.parse(v.getContentText()).client_id) !== String(channelId)) return '';

  const pr = UrlFetchApp.fetch('https://api.line.me/v2/profile', { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
  if (pr.getResponseCode() !== 200) return '';
  const uid = JSON.parse(pr.getContentText()).userId;

  const mem = UrlFetchApp.fetch('https://api.line.me/v2/bot/group/' + karinGroupId_() + '/member/' + uid, {
    headers: { Authorization: 'Bearer ' + karinToken_() }, muteHttpExceptions: true
  });
  if (mem.getResponseCode() !== 200) return '';
  cache.put(key, uid, 1800);
  return uid;
}

// ============================================================
//  夕方の確認（入力漏れ確認＋朝の一覧との照合）
// ============================================================
function karinEveningCheck() {
  karinImportMails(3);
  const today = karinToday_();
  const rows = karinActiveRowsOn_(today);
  const total = rows.reduce(function (s, r) { return s + (Number(r.people) || 0); }, 0);
  const list = karinFindListMail_(today);
  const diffs = list ? karinCompareWithList_(today, list, rows) : [];

  if (KARIN.EVENING_MODE === 'notice' && rows.length === 0 && list && diffs.length === 0) {
    console.log('今日は予約0件・ズレなしのため送信しません');
    return;
  }

  const conf = karinConflictIds_(rows);
  const body = [fxHeading_('今日の予約 ' + rows.length + '件 ' + total + '名')];
  if (Object.keys(conf).length) body.push(fxText_('⚠ 席が重なっている予約があります。タップして直してください', { size: 'sm', color: FX.WARN, weight: 'bold' }));
  if (!rows.length) body.push(fxText_('予約はありません', { color: FX.SUB }));
  rows.forEach(function (r) { body.push(fxResRow_(r, conf[r.id])); });

  body.push(fxSep_());
  body.push(fxHeading_('食べログの朝の一覧との照合'));
  if (!list) {
    body.push(fxText_('今朝の一覧メールが見つからないため、照合していません', { size: 'xs', color: FX.SUB }));
  } else if (!diffs.length) {
    body.push(fxText_('✅ 一致しています（一覧 ' + list.entries.length + '件）', { color: FX.OK, weight: 'bold' }));
  } else {
    diffs.forEach(function (d) { body.push(fxText_('⚠ ' + d, { size: 'xs', color: FX.WARN })); });
    body.push(fxText_('食べログノートで確認してください', { size: 'xxs', color: FX.SUB }));
  }

  body.push(fxSep_());
  body.push(fxText_('📞 今日受けた電話予約、入力漏れはありませんか？', { weight: 'bold', margin: 'md' }));
  if (rows.length) body.push(fxText_('予約をタップすると「直す」「取り消す」ができます', { size: 'xxs', color: FX.SUB }));
  if (!karinFormUrl_()) body.push(fxText_('（入力フォームが未設定です）', { size: 'xs', color: FX.SUB }));

  karinPush_(fxMsg_('夕方の予約チェック ' + karinMd_(today) + ' ' + rows.length + '件' + total + '名',
    fxBubble_('夕方の予約チェック', karinLabel_(today), body, fxFormFooter_())));
}

function karinFindListMail_(ymd) {
  const p = ymd.split('/');
  const key = Number(p[1]) + '月' + Number(p[2]) + '日';
  const threads = GmailApp.search('from:' + KARIN.GMAIL_FROM + ' subject:本日のご来店一覧 newer_than:2d', 0, 20);
  let found = null;
  threads.forEach(function (th) {
    th.getMessages().forEach(function (m) {
      if (m.getFrom().indexOf(KARIN.GMAIL_FROM) < 0) return;
      if (m.getSubject().indexOf(key) < 0) return;
      if (!found || m.getDate() > found.getDate()) found = m;
    });
  });
  if (!found) return null;
  const body = karinZen2Han_(found.getPlainBody());
  const entries = [];
  body.split(/\r?\n/).forEach(function (line) {
    const m = line.trim().match(/^(\d{1,2}:\d{2})\s*[~〜～]\s*(\d+)名\s*(.+?)様/);
    if (m) entries.push({ time: karinNormHm_(m[1]), people: Number(m[2]), name: karinCleanName_(m[3]) });
  });
  return { entries: entries, at: Utilities.formatDate(found.getDate(), KARIN.TZ, 'yyyy/MM/dd HH:mm:ss') };
}

function karinCompareWithList_(ymd, list, rows) {
  const diffs = [];
  const tabelog = rows.filter(function (r) { return r.route === '食べログ'; });
  const used = {};
  list.entries.forEach(function (e) {
    const hit = tabelog.filter(function (r) { return !used[r.id] && r.name === e.name && r.time === e.time; })[0]
      || tabelog.filter(function (r) { return !used[r.id] && r.name === e.name; })[0];
    if (!hit) { diffs.push(e.time + ' ' + e.people + '名 ' + e.name + '様: 一覧にあるが台帳にない'); return; }
    used[hit.id] = true;
    if (hit.time !== e.time) diffs.push(e.name + '様: 時間が違う（一覧' + e.time + '／台帳' + hit.time + '）');
    if (Number(hit.people) !== e.people) diffs.push(e.name + '様 ' + e.time + ': 人数が違う（一覧' + e.people + '名／台帳' + hit.people + '名）');
  });
  tabelog.forEach(function (r) {
    if (used[r.id]) return;
    if (String(r.registeredAt) < list.at) {  // 一覧より前に入っていたのに一覧に無い
      diffs.push(r.time + ' ' + r.people + '名 ' + r.name + '様: 台帳にあるが一覧にない（キャンセル済み？）');
    }
  });
  return diffs;
}

// ============================================================
//  トリガー設定・テスト
// ============================================================
function karinSetupTriggers() {
  const names = ['karinImportMailsTrigger', 'karinEveningCheck'];
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (names.indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t); // かりん分だけ消す
  });
  ScriptApp.newTrigger('karinImportMailsTrigger').timeBased().everyMinutes(KARIN.IMPORT_EVERY_MIN).create();
  ScriptApp.newTrigger('karinEveningCheck').timeBased()
    .atHour(KARIN.EVENING_HOUR).nearMinute(KARIN.EVENING_MINUTE).everyDays(1).inTimezone(KARIN.TZ).create();
  karinGetSheet_();
  karinGetLogSheet_();
  karinGetHistSheet_();
  console.log('かりん予約BOTのトリガーを設定しました');
}

// LINEに送らず、返答内容をログに出すだけ（登録はしない）
function karinTestQuery() {
  ['使い方', '今日の予約', '明日の予約', '12/20の予約', '個室空いてる？', '12/20 個室',
    '何日空いてる？', '何名まで入る？', '12/26 何名まで入る？'].forEach(function (q) {
    console.log('▼ ' + q + '\n' + karinAlt_(karinRoute_(karinZen2Han_(q), {})));
  });
}

// 夕方のメッセージをLINEに送らずログで確認
function karinTestEvening() {
  const today = karinToday_();
  const list = karinFindListMail_(today);
  console.log(list ? JSON.stringify(list.entries) : '一覧メールなし');
  if (list) console.log(karinCompareWithList_(today, list, karinActiveRowsOn_(today)).join('\n') || '差分なし');
}

// ============================================================
//  シート操作
// ============================================================
function karinGetSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(KARIN.SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(KARIN.SHEET_NAME);
    sh.getRange('A:C').setNumberFormat('@');   // 予約ID・日付・時刻は文字として保存
    sh.getRange('L:L').setNumberFormat('@');
    sh.getRange('P:Q').setNumberFormat('@');
    sh.setFrozenRows(1);
  }
  // 列が足りなければ見出しを足す（前のバージョンからの引き継ぎ用）
  const head = sh.getRange(1, 1, 1, KARIN_COLS.length).getValues()[0];
  if (head.join('|') !== KARIN_COLS.join('|')) {
    sh.getRange(1, 1, 1, KARIN_COLS.length).setValues([KARIN_COLS]).setFontWeight('bold');
    sh.getRange('P:Q').setNumberFormat('@');   // 電話番号の先頭の0が消えないように文字で保存
  }
  return sh;
}

function karinGetHistSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(KARIN.HIST_SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(KARIN.HIST_SHEET_NAME);
    sh.getRange(1, 1, 1, 6).setValues([['日時', '操作', '誰が', '予約ID', '予約', '内容']]).setFontWeight('bold');
    sh.getRange('A:A').setNumberFormat('@');
    sh.getRange('D:D').setNumberFormat('@');
    sh.setFrozenRows(1);
  }
  return sh;
}

// 履歴に1行残す
function karinLog_(action, rec, who, detail) {
  karinGetHistSheet_().appendRow([karinNow_(), action, who, rec.id,
    karinMd_(rec.date) + ' ' + rec.time + ' ' + rec.name + '様', detail || '']);
}

function karinFindById_(id) {
  return karinReadAll_().filter(function (r) { return r.id === String(id); })[0] || null;
}

function karinWriteRow_(rowIndex, rec) {
  karinGetSheet_().getRange(rowIndex, 1, 1, KARIN_COLS.length).setValues([karinRecToRow_(rec)]);
}

function karinGetLogSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(KARIN.LOG_SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(KARIN.LOG_SHEET_NAME);
    sh.getRange(1, 1, 1, 5).setValues([['メールID', '種類', '予約ID', 'メール日時', '取込日時']]).setFontWeight('bold');
    sh.getRange('A:A').setNumberFormat('@');
    sh.setFrozenRows(1);
  }
  return sh;
}

function karinReadAll_() {
  const vals = karinGetSheet_().getDataRange().getValues();
  const out = [];
  for (let i = 1; i < vals.length; i++) {
    const v = vals[i];
    if (!v[KC['予約ID']] && !v[KC['日付']]) continue;
    out.push({
      rowIndex: i + 1,
      id: String(v[KC['予約ID']]),
      date: karinToYmd_(v[KC['日付']]),
      time: karinNormHm_(v[KC['来店時刻']]),
      stay: Number(v[KC['滞在時間(分)']]) || KARIN.DEFAULT_STAY_MIN,
      people: Number(v[KC['人数']]) || 0,
      name: String(v[KC['名前']]),
      seat: String(v[KC['席種']] || '未定'),
      course: String(v[KC['コース']] || ''),
      route: String(v[KC['経路']] || ''),
      status: String(v[KC['状態']] || '確定'),
      registrant: String(v[KC['登録者']] || ''),
      registeredAt: v[KC['登録日時']] instanceof Date
        ? Utilities.formatDate(v[KC['登録日時']], KARIN.TZ, 'yyyy/MM/dd HH:mm:ss') : String(v[KC['登録日時']] || ''),
      note: String(v[KC['備考']] || ''),
      rawSeat: String(v[KC['食べログ卓(原文)']] || ''),
      lastEditor: String(v[KC['最終更新者']] || ''),
      lastEditedAt: v[KC['最終更新日時']] instanceof Date
        ? Utilities.formatDate(v[KC['最終更新日時']], KARIN.TZ, 'yyyy/MM/dd HH:mm:ss') : String(v[KC['最終更新日時']] || ''),
      phone: karinNormPhone_(v[KC['電話番号']])
    });
  }
  return out;
}

function karinActiveRowsOn_(ymd) {
  return karinReadAll_()
    .filter(function (r) { return r.date === ymd && r.status !== 'キャンセル'; })
    .sort(function (a, b) { return karinHmToMin_(a.time) - karinHmToMin_(b.time); });
}

function karinUpsert_(rec) {
  const sh = karinGetSheet_();
  const ids = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), 1).getValues();
  let row = -1;
  for (let i = 1; i < ids.length; i++) if (String(ids[i][0]) === rec.id) { row = i + 1; break; }

  if (row < 0) {
    sh.appendRow(karinRecToRow_(rec));
    return 'added';
  }
  // 既存行の更新：登録者・登録日時は最初のまま、備考は追記
  const cur = sh.getRange(row, 1, 1, KARIN_COLS.length).getValues()[0];
  const next = karinRecToRow_(rec);
  next[KC['登録者']] = cur[KC['登録者']] || next[KC['登録者']];
  next[KC['登録日時']] = cur[KC['登録日時']] || next[KC['登録日時']];
  next[KC['電話番号']] = next[KC['電話番号']] || cur[KC['電話番号']] || '';   // 食べログの変更メールで消さない
  next[KC['備考']] = [cur[KC['備考']], rec.note].filter(function (s) { return s; })
    .filter(function (s, i, a) { return a.indexOf(s) === i; }).join(' / ');
  sh.getRange(row, 1, 1, KARIN_COLS.length).setValues([next]);
  return 'updated';
}

function karinRecToRow_(r) {
  const row = new Array(KARIN_COLS.length).fill('');
  row[KC['予約ID']] = r.id;
  row[KC['日付']] = r.date;
  row[KC['来店時刻']] = r.time;
  row[KC['滞在時間(分)']] = r.stay;
  row[KC['人数']] = r.people;
  row[KC['名前']] = r.name;
  row[KC['席種']] = r.seat;
  row[KC['コース']] = r.course;
  row[KC['経路']] = r.route;
  row[KC['状態']] = r.status;
  row[KC['登録者']] = r.registrant;
  row[KC['登録日時']] = r.registeredAt;
  row[KC['備考']] = r.note;
  row[KC['食べログ卓(原文)']] = r.rawSeat || '';
  row[KC['最終更新者']] = r.lastEditor || '';
  row[KC['最終更新日時']] = r.lastEditedAt || '';
  row[KC['電話番号']] = r.phone || '';
  return row;
}

function karinWithLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}

// ============================================================
//  席・空きの計算
// ============================================================
function karinSeatList_(seat) {
  if (seat === '貸切') return Object.keys(KARIN_SEATS);
  return String(seat).split('+').filter(function (s) { return KARIN_SEATS[s]; });
}

function karinBusy_(rows, seat) {
  return rows.filter(function (r) { return karinSeatList_(r.seat).indexOf(seat) >= 0; })
    .map(function (r) {
      const s = karinHmToMin_(r.time);
      return { s: s, e: s + (Number(r.stay) || KARIN.DEFAULT_STAY_MIN), row: r };
    })
    .sort(function (a, b) { return a.s - b.s; });
}

function karinFree_(busy) {
  const open = karinHmToMin_(KARIN.OPEN), close = karinHmToMin_(KARIN.CLOSE);
  const out = [];
  let cur = open;
  busy.forEach(function (b) {
    if (b.s - cur >= KARIN.MIN_FREE_MIN) out.push([cur, b.s]);
    cur = Math.max(cur, b.e);
  });
  if (close - cur >= KARIN.MIN_FREE_MIN) out.push([cur, close]);
  return out;
}

// その日に予約が1件もない席（kind = '個室' / 'テーブル'）
function karinFreeAllDay_(rows, kind, short) {
  const free = Object.keys(KARIN_SEATS).filter(function (s) {
    return s.indexOf(kind) === 0 && karinBusy_(rows, s).length === 0;
  }).map(function (s) { return s.replace(kind, ''); });
  if (!free.length) return 'なし';
  return short ? free.join('・') : kind + free.join('・');
}

function karinRowLine_(r) {
  return r.time + ' ' + r.people + '名 ' + r.name + '様 ' + r.seat
    + (r.course ? ' ' + r.course : '') + '（' + (r.route || '不明') + '）';
}

// ============================================================
//  読み取り（日付・時刻・席・名前・コース）
// ============================================================
function karinParseDateInText_(text) {
  const t = karinZen2Han_(text);
  let m;
  if ((m = t.match(/(\d{1,2})\s*[\/月]\s*(\d{1,2})日?/))) return karinInferYear_(Number(m[1]), Number(m[2]), karinToday_());
  if (/(明後日|あさって)/.test(t)) return karinAddDays_(karinToday_(), 2);
  if (/(明日|あした|あす)/.test(t)) return karinAddDays_(karinToday_(), 1);
  if (/(今日|本日|きょう)/.test(t)) return karinToday_();
  if ((m = t.match(/(?:^|[^\d])(\d{1,2})日/))) return karinDayOfMonth_(Number(m[1]));
  if ((m = t.match(/(日|月|火|水|木|金|土)曜/))) return karinNextWeekday_(KARIN_WEEK.indexOf(m[1]));
  return null;
}

function karinParseDateToken_(tk) {
  let m;
  if ((m = tk.match(/^(\d{1,2})[\/月](\d{1,2})日?$/))) return karinInferYear_(Number(m[1]), Number(m[2]), karinToday_());
  if (/^(今日|本日)$/.test(tk)) return karinToday_();
  if (/^(明日|あした)$/.test(tk)) return karinAddDays_(karinToday_(), 1);
  if (/^(明後日|あさって)$/.test(tk)) return karinAddDays_(karinToday_(), 2);
  if ((m = tk.match(/^(\d{1,2})日$/))) return karinDayOfMonth_(Number(m[1]));
  if ((m = tk.match(/^(日|月|火|水|木|金|土)曜日?$/))) return karinNextWeekday_(KARIN_WEEK.indexOf(m[1]));
  return null;
}

function karinParseTimeToken_(tk) {
  let m;
  if ((m = tk.match(/^(\d{1,2}):(\d{2})(~|から)?$/))) return karinPad_(m[1]) + ':' + m[2];
  if ((m = tk.match(/^(\d{1,2})時(半|(\d{1,2})分)?(~|から)?$/))) {
    const min = m[2] === '半' ? 30 : (m[3] ? Number(m[3]) : 0);
    return karinPad_(m[1]) + ':' + karinPad_(min);
  }
  return null;
}

function karinParseSeatToken_(tk) {
  let m;
  if (/^貸切$/.test(tk)) return { seat: '貸切', wish: '' };
  if ((m = tk.match(/^(個室|テーブル|卓|T)([\d・+,、]+)$/i))) {
    const kind = m[1] === '個室' ? '個室' : 'テーブル';
    const seats = (m[2].match(/\d/g) || []).map(function (d) { return kind + d; })
      .filter(function (s) { return KARIN_SEATS[s]; });
    if (seats.length) return { seat: seats.join('+'), wish: '' };
  }
  if (/^個室$/.test(tk)) return { seat: '未定', wish: '個室希望' };
  if (/^(テーブル|テーブル席)$/.test(tk)) return { seat: '未定', wish: 'テーブル希望' };
  return null;
}

// 「１Fテーブル1 (テーブル席)[喫煙]」「２F個室3 (完全個室)」→ テーブル1 / 個室3
function karinMapSeat_(raw) {
  const s = karinZen2Han_(raw || '');
  if (/貸切/.test(s)) return '貸切';
  const found = [];
  const re = /(テーブル|個室)\s*(\d)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const k = m[1] + m[2];
    if (KARIN_SEATS[k] && found.indexOf(k) < 0) found.push(k);
  }
  return found.length ? found.join('+') : '未定';
}

function karinShortCourse_(raw) {
  if (!raw || /お席のみ/.test(raw)) return '';
  for (let i = 0; i < KARIN_COURSE_RULES.length; i++) {
    if (KARIN_COURSE_RULES[i].re.test(raw)) return KARIN_COURSE_RULES[i].short;
  }
  const s = raw.split(/[◆◇■□★☆「【]/)[0].trim();
  return s.length > 16 ? s.slice(0, 16) + '…' : s;
}

function karinCleanName_(s) {
  return String(s || '').replace(/\(.*?\)/g, '').replace(/（.*?）/g, '').replace(/様/g, '').replace(/\s+/g, '').trim();
}

function karinParseStay_(s) {
  const t = karinZen2Han_(s || '');
  const h = t.match(/(\d+(?:\.\d+)?)\s*時間/), mi = t.match(/(\d+)\s*分/);
  const v = (h ? Number(h[1]) * 60 : 0) + (mi ? Number(mi[1]) : 0);
  return v || KARIN.DEFAULT_STAY_MIN;
}

// ============================================================
//  日付・時刻の小道具
// ============================================================
function karinToday_() { return Utilities.formatDate(new Date(), KARIN.TZ, 'yyyy/MM/dd'); }

function karinYmdParts_(ymd) { return ymd.split('/').map(Number); }

function karinAddDays_(ymd, n) {
  const p = karinYmdParts_(ymd);
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return d.getUTCFullYear() + '/' + karinPad_(d.getUTCMonth() + 1) + '/' + karinPad_(d.getUTCDate());
}

function karinInferYear_(month, day, baseYmd) {
  const y = karinYmdParts_(baseYmd)[0];
  const cand = y + '/' + karinPad_(month) + '/' + karinPad_(day);
  return cand < karinAddDays_(baseYmd, -60) ? (y + 1) + '/' + karinPad_(month) + '/' + karinPad_(day) : cand;
}

function karinDayOfMonth_(day) {
  const p = karinYmdParts_(karinToday_());
  if (day >= p[2]) return p[0] + '/' + karinPad_(p[1]) + '/' + karinPad_(day);
  const d = new Date(Date.UTC(p[0], p[1], day)); // 来月
  return d.getUTCFullYear() + '/' + karinPad_(d.getUTCMonth() + 1) + '/' + karinPad_(d.getUTCDate());
}

function karinNextWeekday_(w) {
  const today = karinToday_();
  const cur = karinWeekday_(today);
  return karinAddDays_(today, (w - cur + 7) % 7);
}

function karinWeekday_(ymd) {
  const p = karinYmdParts_(ymd);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
}

function karinMd_(ymd) { const p = karinYmdParts_(ymd); return p[1] + '/' + p[2]; }
function karinLabel_(ymd) { return karinMd_(ymd) + '（' + KARIN_WEEK[karinWeekday_(ymd)] + '）'; }

function karinToYmd_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, KARIN.TZ, 'yyyy/MM/dd');
  const m = String(v || '').match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  return m ? m[1] + '/' + karinPad_(m[2]) + '/' + karinPad_(m[3]) : '';
}

function karinNormHm_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, KARIN.TZ, 'HH:mm');
  const m = karinZen2Han_(String(v || '')).match(/(\d{1,2}):(\d{2})/);
  return m ? karinPad_(m[1]) + ':' + m[2] : '';
}

function karinHmToMin_(hm) {
  const m = String(hm || '').match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

function karinMinToHm_(min) { return karinPad_(Math.floor(min / 60)) + ':' + karinPad_(min % 60); }
function karinPad_(n) { return ('0' + n).slice(-2); }

// 全角英数・記号を半角に（「１２／２０」「１９：００」なども読めるように）
function karinZen2Han_(s) {
  return String(s || '')
    .replace(/[\uFF01-\uFF5E]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
    .replace(/\u3000/g, ' ');
}


// ============================================================
//  見た目（カード型のFlexメッセージ）
//  スマホで読みやすいように、時刻・人数・名前・席を列でそろえる
// ============================================================
const FX = { MAIN: '#B3261E', SUB: '#888888', OK: '#1E8E3E', WARN: '#C5221F', EDIT: '#1A73E8', LINE: '#EEEEEE', TEXT: '#222222' };

function fxText_(text, opt) {
  const t = String(text === undefined || text === null ? '' : text);
  return Object.assign({ type: 'text', text: t === '' ? '-' : t, size: 'sm', wrap: true, color: FX.TEXT }, opt || {});
}
function fxBox_(layout, contents, opt) {
  return Object.assign({ type: 'box', layout: layout, contents: contents }, opt || {});
}
function fxSep_() { return { type: 'separator', margin: 'md', color: FX.LINE }; }
function fxHeading_(t) { return fxText_(t, { size: 'xs', color: FX.SUB, weight: 'bold', margin: 'md' }); }

function fxPair_(label, value, opt) {
  return fxBox_('horizontal', [
    fxText_(label, { flex: 2, size: 'xs', color: FX.SUB }),
    fxText_(value, Object.assign({ flex: 6, weight: 'bold' }, opt || {}))
  ], { spacing: 'sm' });
}

function fxFreeLine_(kind, v) {
  return fxBox_('horizontal', [
    fxText_(kind + 'の空き', { flex: 3, size: 'xs', color: FX.SUB }),
    fxText_(v === '1・2・3・4・5' ? '全部空き' : v, { flex: 5, weight: 'bold', color: v === 'なし' ? FX.WARN : FX.OK })
  ], { margin: 'sm' });
}

// 予約1件 = 1行目「時刻 人数 名前 席」、2行目「経路・コース・備考」
function fxResRow_(r, conflict) {
  const who = [];
  if (r.route !== '食べログ' && r.registrant) who.push('登録:' + r.registrant);
  if (r.lastEditor && r.lastEditor !== '食べログ' && (r.lastEditor !== r.registrant || r.lastEditedAt !== r.registeredAt)) {
    who.push('修正:' + r.lastEditor);
  }
  const sub = [r.route, r.course ? (r.course === 'コース' ? 'コース' : r.course) : '', karinUserNote_(r.note)]
    .concat(who).filter(function (x) { return x; }).join('・');
  const rows = [fxBox_('horizontal', [
    fxText_(r.time, { flex: 3, weight: 'bold' }),
    fxText_(r.people + '名', { flex: 2, align: 'end' }),
    fxText_(r.name + '様', { flex: 5 }),
    fxText_((conflict ? '⚠' : '') + karinSeatShort_(r.seat), { flex: 4, align: 'end',
      color: (r.seat === '未定' || conflict) ? FX.WARN : FX.TEXT, weight: conflict ? 'bold' : 'regular' })
  ], { spacing: 'sm' })];
  if (conflict) rows.push(fxText_('⚠重なり（同じ席・同じ時間帯に別の予約）', { size: 'xxs', color: FX.WARN }));
  if (sub) rows.push(fxText_(sub, { size: 'xxs', color: FX.SUB }));
  // 行をタップすると、その予約のカード（直す・取り消す）が出る
  return fxBox_('vertical', rows, { margin: 'md',
    action: { type: 'postback', label: '詳細', data: 'a=show&id=' + encodeURIComponent(r.id) } });
}

function fxBubble_(title, sub, body, footer, color) {
  const head = [fxText_(title, { color: '#FFFFFF', weight: 'bold', size: 'md' })];
  if (sub) head.push(fxText_(sub, { color: '#FFFFFF', size: 'xs' }));
  const b = {
    type: 'bubble', size: 'giga',
    header: fxBox_('vertical', head, { backgroundColor: color || FX.MAIN, paddingAll: '12px' }),
    body: fxBox_('vertical', body.length ? body : [fxText_('なし')], { spacing: 'sm', paddingAll: '12px' })
  };
  if (footer) b.footer = footer;
  return b;
}

function fxFormFooter_() {
  const url = karinFormUrl_();
  if (!url) return null;
  return fxBox_('vertical', [{
    type: 'button', style: 'primary', color: FX.MAIN, height: 'sm',
    action: { type: 'uri', label: '電話予約を入力する', uri: url }
  }], { paddingAll: '10px' });
}

function fxMsg_(alt, bubble) {
  return { type: 'flex', altText: String(alt).slice(0, 300), contents: bubble };
}

// 「個室1+個室2」→「個室1+2」
function karinSeatShort_(seat) {
  return String(seat || '未定').replace(/\+(個室|テーブル)/g, '+');
}

// ============================================================
//  LINE送信
// ============================================================
function karinToken_() {
  return PropertiesService.getScriptProperties().getProperty('CHANNEL_ACCESS_TOKEN');
}

function karinReply_(replyToken, msg) {
  if (!replyToken) { console.log(karinAlt_(msg)); return; }
  UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + karinToken_() },
    payload: JSON.stringify({ replyToken: replyToken, messages: [karinMsg_(msg)] })
  });
}

function karinPush_(msg) {
  if (!karinGroupId_()) { console.log('グループ未登録のため送信しません\n' + karinAlt_(msg)); return; }
  const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + karinToken_() },
    payload: JSON.stringify({ to: karinGroupId_(), messages: [karinMsg_(msg)] })
  });
  if (res.getResponseCode() !== 200) console.error('送信失敗: ' + res.getContentText());
}

// 文字ならテキストメッセージ、それ以外（カード）はそのまま
function karinMsg_(x) {
  return typeof x === 'string' ? { type: 'text', text: x.slice(0, 4900) } : x;
}
function karinAlt_(x) {
  return typeof x === 'string' ? x : '[カード] ' + x.altText + '\n' + JSON.stringify(x.contents).slice(0, 3000);
}

function karinDisplayName_(event) {
  try {
    const uid = event.source && event.source.userId;
    if (!uid) return 'LINE';
    const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/group/' + karinGroupId_() + '/member/' + uid, {
      headers: { Authorization: 'Bearer ' + karinToken_() }, muteHttpExceptions: true
    });
    if (res.getResponseCode() === 200) return JSON.parse(res.getContentText()).displayName || uid;
    return uid;
  } catch (e) {
    return 'LINE';
  }
}
