// 수금 대조 화면(대표 전용): 받을 돈 vs 통장 입금을 매일 확인하고 빠진 곳을 독촉한다.
import { api } from "../lib/api.js";
import { h, toast, copyText, confirmDialog, modal } from "../lib/ui.js";
import { t, tx } from "../lib/i18n.js";
import { todayKST, addDays } from "../lib/kst.js";
import { parseBankStatement } from "../lib/bank.js";
import { parseInvoices } from "../lib/invoice-match.js";
import { SOURCES, won, partyName, reconcile, summarize, parseBank, parseInvoice, parseSettle, parseDolsoe, parseGrip, dunText, toDate, naverFileKind, naverSalesAmount, parseNaverOriginals, compareSaved, talkFileKind, parseTalkOriginals, staleEstimates } from "../lib/settle.js";

const XLSX_URL = "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js";
let xlsxP;
function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return (xlsxP ??= new Promise((ok, no) => {
    const s = h("script", { src: XLSX_URL });
    s.onload = () => ok(window.XLSX); s.onerror = () => { xlsxP = null; no(new Error(t("엑셀 읽기 도구를 불러오지 못했어요. 인터넷을 확인해 주세요"))); };
    document.head.append(s);
  }));
}
async function readBook(file) { // 모든 시트를 2차원 배열의 배열로
  const X = await loadXlsx();
  const wb = X.read(await file.arrayBuffer(), { type: "array", cellDates: true });
  return wb.SheetNames.map((n) => X.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: "" }));
}
async function readSheet(file) { return (await readBook(file))[0]; } // 첫 시트

// 화면 언어에 따라 글자가 바뀌어서 함수로 둔다(모듈이 불러와질 때는 아직 화면 언어가 정해지기 전이다)
const statusOf = (s) => ({
  overdue: [t("미입금"), "err"], diff: [t("금액 다름"), "err"], waiting: [t("입금 대기"), "muted"],
  paid: [t("입금 확인"), "ok-text"], paid_late: [t("늦게 입금"), "ok-text"], closed: [tx("상태", "종결"), "muted"],
}[s]);
const tabList = () => [["overdue", "🚨 " + t("미입금")], ["diff", "⚠ " + t("금액 다름")], ["waiting", "⏳ " + t("대기")], ["done", "✅ " + t("완료")]];

export async function renderSettle(root, onBack) {
  const today = todayKST();
  let recv = [], deps = [], tab = "overdue", termDays = 30, busy = false, loadErr = null;
  let unmatchedOpen = false; // '어느 건에도 안 맞는 입금' 목록을 펼쳐 뒀는지(다시 그려도 그대로)

  async function load() {
    try { [recv, deps] = await Promise.all([api.stRecv(), api.stDeps()]); loadErr = null; } catch (e) { loadErr = e.message; }
    draw();
  }

  function compute() {
    // 최근 400일치만 대조(오래된 입금이 새 건에 잘못 붙는 것 방지)
    return reconcile(recv, deps, { today });
  }

  async function pickFile(accept, handler, allSheets = false) {
    const inp = h("input", { type: "file", accept, style: "display:none" });
    inp.onchange = async () => {
      const f = inp.files[0]; if (!f) return;
      busy = true; draw();
      try { await handler(allSheets ? await readBook(f) : await readSheet(f)); } catch (e) { toast(e.message, 6000); }
      busy = false; await load();
    };
    document.body.append(inp); inp.click(); setTimeout(() => inp.remove(), 60000);
  }

  // 통장 거래내역: 입금은 수금 대조·매출에, 출금은 지출 분석에 쓴다. 시트가 여러 개거나 겹쳐도 중복 없이 한 번만 반영한다.
  const upBank = () => pickFile(".xlsx,.xls,.csv,.nxl", async (sheets) => {
    const r = parseBankStatement(sheets);
    const nIn = await api.stAddDeps(r.deposits.map((d) => ({ date: d.date, amount: d.amount, memo: d.memo, ref: d.ref })));
    const nOut = await api.stAddWds(r.withdrawals);
    toast(t("입금 {a}건 중 새로 {b}건, 출금 {c}건 중 새로 {d}건 반영했어요", { a: r.deposits.length, b: nIn, c: r.withdrawals.length, d: nOut }), 6000);
  }, true);
  // 홈택스 매입 (세금)계산서 — 계산서·세금계산서 파일을 한꺼번에 골라도 된다(승인번호로 중복 제거)
  const upInvs = () => {
    const inp = h("input", { type: "file", accept: ".xlsx,.xls,.csv", multiple: true, style: "display:none" });
    inp.onchange = async () => {
      const fs = [...inp.files]; if (!fs.length) return;
      busy = true; draw();
      try {
        const list = parseInvoices((await Promise.all(fs.map(readBook))).flat());
        const added = await api.stAddInvs(list);
        toast(t("매입 계산서 {n}건 중 새로 {m}건 반영했어요 (매출·지출 화면의 '계산서 대조'에서 확인)", { n: list.length, m: added }), 7000);
      } catch (e) { toast(e.message, 6000); }
      busy = false; await load();
    };
    document.body.append(inp); inp.click(); setTimeout(() => inp.remove(), 60000);
  };
  const toastSettle = (source, n, m) => toast(t("{src} 정산 {n}일치 중 새로 {m}건 반영했어요", { src: partyName(SOURCES[source].label), n, m }));
  const saveSettle = async (rows, source) => {
    const list = parseSettle(rows, source);
    toastSettle(source, list.length, await api.stAddRecv(list));
  };
  // 네이버·톡딜: 원본 2개를 함께 고르면 계산 결과를 보여 준 뒤 저장한다. 파일 1개는 예전 방식.
  const pickSheets = (handler) => () => {
    const inp = h("input", { type: "file", accept: ".xlsx,.xls,.csv", multiple: true, style: "display:none" });
    inp.onchange = async () => {
      const fs = [...inp.files]; if (!fs.length) return;
      busy = true; draw();
      try { await handler(await Promise.all(fs.map(readSheet))); } catch (e) { toast(e.message, 7000); }
      busy = false; await load();
    };
    document.body.append(inp); inp.click(); setTimeout(() => inp.remove(), 60000);
  };
  const upNaver = pickSheets(readNaver), upTalk = pickSheets(readTalk);
  const hasSettleRows = (rows) => { try { return parseSettle(rows, "naver").length > 0; } catch { return false; } }; // 예전 방식으로 올릴 줄이 있는지(저장하지 않음)
  // 확인창에서 저장을 누르면 새 건·추정 건을 저장한다. stale(지울 예전 추정 건)은 확인창에 적은 것만 지운다.
  async function confirmAndSave(source, title, body, items, stale = []) {
    const fresh = items.filter((x) => x.state === "new" || x.state === "update");
    const todo = fresh.length > 0 || stale.length > 0;
    if (!(await modal(title, body, todo ? t("저장") : t("확인"), t("취소"))) || !todo) return;
    const added = await api.stAddRecv(fresh.map(({ state, savedAmount, ...r }) => r));
    for (const r of stale) await api.stDelete(r.id); // 저장이 실패하면 여기까지 오지 않는다
    if (!stale.length) return toastSettle(source, items.length, added);
    toast(t("{src} {m}건을 반영하고, 남아 있던 추정 {k}건을 지웠어요", { src: partyName(SOURCES[source].label), m: added, k: stale.length }), 6000);
  }
  async function readNaver(sheets) {
    const kinds = sheets.map(naverFileKind);
    const names = { a: "건별 정산내역", b: "혜택정산 상세내역" }; // 네이버에서 받는 파일 이름은 한국어 그대로
    if (sheets.length === 1) {
      // "정산예정금액" 건별 표 1개는 아직 정산 전인 줄이 있으면 예전 방식(추정)으로 올린다
      if (!kinds[0] || (naverSalesAmount(sheets[0]) === "정산예정금액" && hasSettleRows(sheets[0]))) return saveSettle(sheets[0], "naver");
      throw new Error(kinds[0] === "sales" ? t("'{b}' 파일도 함께 골라 주세요. 건별 파일만으로는 혜택 공제가 빠져 입금액과 달라요", names) : t("'{a}' 파일도 함께 골라 주세요", names));
    }
    const s = kinds.indexOf("sales"), b = kinds.indexOf("benefit");
    if (sheets.length !== 2 || s < 0 || b < 0) throw new Error(t("'{a}' 파일 1개와 '{b}' 파일 1개를 함께 골라 주세요", names));
    const res = parseNaverOriginals(sheets[s], sheets[b], deps);
    const items = compareSaved(res.records, recv);
    await confirmAndSave("naver", t("네이버 입금 예정액 확인"), settlePreview(res, items, {
      read: t("건별 정산 {a}줄, 혜택 공제 {b}줄을 읽었어요", { a: res.salesCount, b: res.benefitCount }),
      found: t("통장에서 같은 금액의 네이버 입금을 찾은 날: {a} / {b}일", { a: res.matched.size, b: items.length }),
      warn: naverWarnings(res), files: { sales: names.a, benefit: names.b },
    }), items);
  }
  async function readTalk(sheets) {
    const kinds = sheets.map(talkFileKind);
    const names = { a: "구매결정상세", b: "기타정산/공제" }; // 카카오에서 받는 파일 이름은 한국어 그대로
    if (sheets.length === 1) {
      if (kinds[0] === "deduct") throw new Error(t("'{a}' 파일도 함께 골라 주세요", names));
      if (kinds[0] === "sales" && !(await confirmDialog(t("'{b}' 파일 없이 올릴까요?", names), [t("'{b}' 파일 없이 올리면 공제가 빠진 추정 금액이라 '금액 다름'이나 '미입금'이 뜰 수 있어요", names)], t("취소"), t("그래도 올리기")))) return;
      return saveSettle(sheets[0], "talkdeal");
    }
    const s = kinds.indexOf("sales"), d = kinds.indexOf("deduct");
    if (sheets.length !== 2 || s < 0 || d < 0) throw new Error(t("'{a}' 파일 1개와 '{b}' 파일 1개를 함께 골라 주세요", names));
    const res = parseTalkOriginals(sheets[s], sheets[d], deps);
    const items = compareSaved(res.records, recv);
    const stale = staleEstimates(res, recv);
    await confirmAndSave("talkdeal", t("톡딜 입금 예정액 확인"), settlePreview(res, items, {
      read: t("판매 정산 {a}줄, 기타정산·공제 {b}줄을 읽었어요", { a: res.salesCount, b: res.deductCount }),
      found: t("통장에서 같은 금액의 카카오 입금을 찾은 날: {a} / {b}일", { a: res.matched.size, b: items.length }),
      warn: talkWarnings(res, stale), files: { sales: names.a, deduct: names.b },
    }), items, stale);
  }
  function talkWarnings(res, stale) {
    const days = (list) => list.map((x) => `${x.expected_date ?? x.date} ${won(x.amount)}`).join(", ");
    const kept = recv.filter((r) => r.source === "talkdeal" && r.estimated && !r.closed && res.noPay.some((d) => r.ref === `talkdeal:${d.date}`) && !stale.includes(r));
    const { before } = res, skippedBefore = before.n - before.appliedN;
    return [
      res.noPay.length && t("공제가 더 커서 입금 없이 다음으로 넘긴 날: {list}", { list: days(res.noPay) }),
      stale.length && t("저장하면 입금 없는 날에 남아 있는 추정 {n}건을 지워요: {list}", { n: stale.length, list: days(stale) }),
      kept.length && t("추정 {n}건은 남겨 둬요. 넘긴 금액이 통장에서 확인되면 지울 수 있어요: {list}", { n: kept.length, list: days(kept) }),
      before.appliedN > 0 && t("첫 정산일 앞의 공제 {n}줄({amt})은 첫 입금이 통장과 정확히 맞아서 함께 뺐어요", { n: before.appliedN, amt: won(before.appliedSum) }),
      skippedBefore > 0 && before.verified && t("그보다 앞선 공제 {n}줄({amt})은 빼지 않았어요(첫 입금은 통장과 맞아요)", { n: skippedBefore, amt: won(before.sum - before.appliedSum) }),
      skippedBefore > 0 && !before.verified && t("첫 정산일 앞의 공제 {n}줄({amt})은 빼야 하는지 통장으로 확인하지 못해 빼지 않았어요. 첫 입금은 추정으로 저장해요", { n: before.n, amt: won(before.sum) }),
      res.leftover !== 0 && t("다음 정산일이 파일에 없어 아직 반영하지 못한 금액: {amt}", { amt: won(res.leftover) }),
      unproven(res),
      res.unconfirmed && t("'확정후'가 아닌 줄이 있는 날짜가 {n}일 들어 있어요", { n: res.unconfirmed }),
      res.mismatch.n && t("계산이 안 맞는 판매 줄 {n}개: 판매정산금액과 차이 {amt}", { n: res.mismatch.n, amt: won(res.mismatch.sum) }),
      res.positive && t("더해지는(+) 기타정산 줄 {n}개도 반영했어요. 확인해 주세요", { n: res.positive }),
    ].filter(Boolean);
  }
  function naverWarnings(res) {
    return [
      res.blocked.length && t("저장하지 않는 날(공제가 정산액 이상): {list}", { list: res.blocked.map((d) => `${d.date} (${won(d.amount)})`).join(", ") }),
      res.pending.n && t("다음 정산일이 파일에 없어 아직 못 뺀 공제 {n}줄: {amt}", { n: res.pending.n, amt: won(res.pending.sum) }),
      res.before.n && t("첫 정산일보다 앞선 공제 {n}줄({amt})은 빼지 않았어요", { n: res.before.n, amt: won(res.before.sum) }),
      unproven(res),
      res.mismatch.n && t("계산이 안 맞는 건별 줄 {n}개: 정산예정입금액과 차이 {amt}", { n: res.mismatch.n, amt: won(res.mismatch.sum) }),
      res.otherState && t("정산상태가 '{s}'이 아닌 줄 {n}개도 합계에 넣었어요. 확인해 주세요", { s: "일반정산", n: res.otherState }),
      res.positive && t("더해지는(+) 혜택 줄 {n}개도 합계에 넣었어요. 확인해 주세요", { n: res.positive }),
    ].filter(Boolean);
  }
  // 통장에서 확인되지 않은 날은 추정으로 저장된다는 안내
  function unproven(res) {
    const n = res.records.filter((x) => x.estimated).length;
    return n > 0 && t("통장에서 같은 금액을 확인하지 못한 {n}일은 추정으로 저장해요. 통장 내역을 먼저 올렸는지, 두 파일의 기간이 같은지 확인해 주세요", { n });
  }
  // 저장 전 확인창: 날짜별 금액과, 사람이 알아야 할 것(못 뺀 공제·계산이 안 맞는 줄·뺀 줄)
  function settlePreview(res, items, { read, found, warn, files }) {
    const { matched } = res;
    const stateText = (x) => ({ new: t("새로 저장"), update: t("추정 금액을 갱신"), same: t("이미 저장됨"), differs: t("저장된 {amt}과 달라 바꾸지 않아요", { amt: won(x.savedAmount) }) }[x.state]);
    const reason = { total: t("합계 줄"), nodate: t("날짜 없음"), noamount: t("금액을 못 읽음") };
    return h("div", null,
      h("p", null, h("b", null, t("{n}일 · 합계 {amt}", { n: items.length, amt: won(items.reduce((sum, x) => sum + x.amount, 0)) }))),
      h("p", { class: "muted" }, read),
      h("p", { class: "muted" }, found),
      warn.length > 0 && h("div", { class: "banner" }, h("ul", { style: "margin:0" }, warn.map((w) => h("li", null, w)))),
      items.map((x) => {
        const d = res.days.find((y) => y.date === x.expected_date);
        return h("div", { class: "lrow" },
          h("span", null, h("b", null, x.expected_date), ` ${stateText(x)}${x.estimated ? " " + t("(추정)") : ""}`,
            h("div", { class: "muted" }, t("정산 {a} · 공제 {b}", { a: won(d.sales), b: won(d.deduct) })),
            h("div", { class: matched.has(x.expected_date) ? "ok-text" : "muted" }, matched.has(x.expected_date) ? "✓ " + t("입금 확인") : t("통장에 같은 금액 없음")),
            d.carried !== 0 && h("div", { class: "muted" }, t("앞 날짜에서 넘어온 공제 {amt} 포함", { amt: won(d.carried) }))),
          h("b", { class: "num" }, won(x.amount)));
      }),
      res.skipped.map((k) => h("p", { class: "muted" }, t("'{file}' 파일에서 뺀 줄 {n}개: {reason}", { file: files[k.file], n: k.n, reason: reason[k.reason] }))));
  }
  // 돌쇠네 정산서: 입금일 규칙이 파일에 없어 "정산기간 끝 + N일"로 둔다 (경미 주임께 확인 후 바꾸면 됨)
  let dolsoeDays = 5;
  const upDolsoe = () => pickFile(".xlsx,.xls", async (rows) => {
    const list = parseDolsoe(rows, dolsoeDays);
    const added = await api.stAddRecv(list);
    toast(t("돌쇠 정산 {amt} ({date} 입금 예정) — {n}건 반영했어요", { amt: won(list[0].amount), date: list[0].expected_date, n: added }), 6000);
  });
  const upGrip = () => pickFile(".xlsx,.xls", async (rows) => {
    const list = parseGrip(rows);
    const added = await api.stAddRecv(list);
    toast(t("착밀 정산 {n}일치 중 새로 {m}건 반영했어요 (추정 금액)", { n: list.length, m: added }), 6000);
  });
  const upInvoice = () => pickFile(".xlsx,.xls,.csv", async (rows) => {
    const list = parseInvoice(rows, termDays);
    const added = await api.stAddRecv(list);
    toast(t("세금계산서 {n}건 중 새로 {m}건 반영했어요", { n: list.length, m: added }));
  });

  async function addManual() {
    const cp = h("input", { class: "inp", placeholder: t("거래처 (예: 돌쇠)") });
    const dt = h("input", { class: "inp", type: "date", value: today });
    const am = h("input", { class: "inp", inputmode: "numeric", placeholder: t("받을 금액(원)") });
    const ov = h("div", { class: "overlay" }, h("div", { class: "dialog" }, h("h2", null, t("받을 돈 직접 추가")), cp, dt, am,
      h("button", { class: "btn primary", onclick: async () => {
        const amount = Number(am.value.replace(/[^\d]/g, "")); const d = toDate(dt.value);
        if (!cp.value.trim() || !d || !(amount > 0)) return toast(t("거래처·날짜·금액을 확인해 주세요"));
        ov.remove();
        try { await api.stAddRecv([{ source: "manual", counterparty: cp.value.trim(), expected_date: d, amount, ref: `manual:${Date.now()}`, estimated: false }]); toast(t("추가했어요")); } catch (e) { toast(e.message, 5000); }
        load();
      } }, t("추가")),
      h("button", { class: "btn ghost", onclick: () => ov.remove() }, t("취소"))));
    document.body.append(ov);
  }

  async function act(r, kind) {
    try {
      if (kind === "dun") { await copyText(dunText(r)); await api.stPatch(r.id, { dunned_at: new Date().toISOString() }); toast(t("독촉 문구를 복사했어요. 카톡·문자에 붙여넣으세요")); }
      else if (kind === "close") { if (!(await confirmDialog(t("입금 확인으로 종결할까요?"), [`${partyName(r.counterparty)} ${won(r.amount)}`, t("통장에 안 잡혀도 받았다면 종결")], t("취소"), t("종결")))) return; await api.stPatch(r.id, { closed: true }); }
      else if (kind === "reopen") await api.stPatch(r.id, { closed: false });
      else if (kind === "del") { if (!(await confirmDialog(t("이 건을 지울까요?"), [`${partyName(r.counterparty)} ${won(r.amount)}`], t("취소"), t("지우기")))) return; await api.stDelete(r.id); }
    } catch (e) { toast(e.message, 5000); }
    load();
  }

  function rowView(r) {
    const [label, cls] = statusOf(r.status);
    const sub = r.status === "overdue" ? t("예정일 {date} · {n}일 지남", { date: r.expected_date, n: r.overdueDays })
      : r.status === "diff" ? t("예정 {plan} → 입금 {paid} ({diff})", { plan: won(r.amount), paid: won(r.paid), diff: (r.diff > 0 ? "+" : "") + won(r.diff) })
      : r.status === "waiting" ? t("예정일 {date}", { date: r.expected_date }) + (r.estimated ? " " + t("(추정)") : "")
      : r.status === "paid_late" ? t("{n}일 늦게 입금", { n: r.lateDays }) : t("예정일 {date}", { date: r.expected_date });
    return h("div", { class: "card", style: "margin:8px 0;padding:12px" },
      h("div", { style: "display:flex;justify-content:space-between;gap:8px" },
        h("b", null, `${partyName(r.counterparty || SOURCES[r.source].label)}`), h("b", { class: "num" }, won(r.amount))),
      h("div", { class: cls, style: "font-size:.85rem;margin:2px 0" }, `${label} · ${sub}`),
      r.dunned_at && h("div", { class: "muted" }, t("마지막 독촉 {date}", { date: r.dunned_at.slice(0, 10) })),
      h("div", { style: "display:flex;gap:6px;flex-wrap:wrap;margin-top:6px" },
        (r.status === "overdue" || r.status === "diff") && h("button", { class: "btn ghost slim", onclick: () => act(r, "dun") }, "📋 " + t("독촉 문구 복사")),
        r.status !== "closed" && r.status !== "paid" && r.status !== "paid_late" && h("button", { class: "btn ghost slim", onclick: () => act(r, "close") }, t("받았음(종결)")),
        r.status === "closed" && h("button", { class: "btn ghost slim", onclick: () => act(r, "reopen") }, t("다시 열기")),
        h("button", { class: "linkbtn", onclick: () => act(r, "del") }, t("삭제"))));
  }

  function draw() {
    const { rows, unmatchedDeposits } = compute();
    const s = summarize(rows);
    const group = (k) => (k === "done" ? rows.filter((r) => ["paid", "paid_late", "closed"].includes(r.status)) : rows.filter((r) => r.status === k));
    const list = group(tab).sort((a, b) => (tab === "done" ? b.expected_date.localeCompare(a.expected_date) : a.expected_date.localeCompare(b.expected_date)));
    const lastDep = deps.map((d) => d.date).sort().at(-1);
    const stale = !lastDep || lastDep < addDays(today, -1);
    const card = (label, v, sub, cls) => h("div", { class: "acc", style: "flex:1;min-width:120px" },
      h("div", { class: "muted" }, label), h("b", { class: cls }, v), h("div", { class: "muted" }, sub));
    const term = h("input", { class: "inp", type: "number", min: "0", value: String(termDays), style: "width:70px;display:inline-block", onchange: (e) => { termDays = Number(e.target.value) || 0; } });
    const unitDay = tx("단위", "일"); // 일(日) 수를 세는 단위

    root.replaceChildren(h("div", { class: "page" },
      onBack && h("button", { class: "linkbtn back", onclick: onBack }, t("← 목록")),
      h("h1", null, "💰 " + t("통장·수금")),
      loadErr && h("p", { class: "err" }, t("불러오기 실패: {err} (settle.sql을 실행했는지 확인)", { err: t(loadErr) })),
      stale && h("div", { class: "banner" }, lastDep ? t("통장 내역이 {date}까지예요. 오늘 내역을 올려야 정확해요", { date: lastDep }) : t("통장 거래내역 엑셀을 먼저 올려 주세요")),
      // 받을 돈(네이버·톡딜·돌쇠·착밀·매출 계산서)이 하나도 없으면 미입금 현황은 빈 숫자라서 숨긴다
      recv.length > 0 && h("div", { style: "display:flex;gap:8px;flex-wrap:wrap" },
        card(t("미입금"), t("{n}건", { n: s.overdue }), won(s.overdueAmt), s.overdue ? "err" : "ok-text"),
        card(t("금액 다름"), t("{n}건", { n: s.diff }), won(s.diffAmt), s.diff ? "err" : "ok-text"),
        card(t("입금 대기"), t("{n}건", { n: s.waiting }), won(s.waitingAmt), "muted")),
      h("h2", { class: "sec-title" }, t("자료 올리기")),
      h("div", { style: "display:flex;gap:6px;flex-wrap:wrap" },
        h("button", { class: "btn primary slim", disabled: busy, onclick: upBank }, "🏦 " + t("통장 거래내역")),
        h("button", { class: "btn ghost slim", disabled: busy, onclick: upNaver }, t("네이버 정산내역")),
        h("button", { class: "btn ghost slim", disabled: busy, onclick: upTalk }, t("톡딜 정산내역")),
        h("button", { class: "btn ghost slim", disabled: busy, onclick: upDolsoe }, t("돌쇠네 정산서")),
        h("button", { class: "btn ghost slim", disabled: busy, onclick: upGrip }, t("착밀(Grip) 정산")),
        h("button", { class: "btn ghost slim", disabled: busy, onclick: upInvs }, "🧾 " + t("매입 계산서 (홈택스)")),
        h("button", { class: "btn ghost slim", disabled: busy, onclick: upInvoice }, t("매출 세금계산서")),
        h("button", { class: "btn ghost slim", onclick: addManual }, t("＋ 직접 추가"))),
      h("p", { class: "muted" }, t("세금계산서 입금기한: 작성일 +") + " ", term, unitDay + " · " + t("돌쇠 입금: 정산기간 끝 +") + " ",
        h("input", { class: "inp", type: "number", min: "0", value: String(dolsoeDays), style: "width:60px;display:inline-block", onchange: (e) => { dolsoeDays = Number(e.target.value) || 0; } }), unitDay + "  " + t("(같은 파일을 다시 올려도 중복되지 않아요)")),
      h("p", { class: "muted" }, t("네이버는 '{a}'과 '{b}' 두 파일을 한꺼번에 고르면 혜택 공제까지 계산해요. 저장하기 전에 날짜별 금액을 먼저 보여 줘요.", { a: "건별 정산내역", b: "혜택정산 상세내역" })),
      h("p", { class: "muted" }, t("톡딜은 '{a}'와 '{b}' 두 파일을 한꺼번에 고르면 공제와 이월까지 계산해요. 저장하기 전에 날짜별 금액을 먼저 보여 줘요.", { a: "구매결정상세", b: "기타정산/공제" })),
      busy && h("p", { class: "muted" }, t("읽는 중…")),
      recv.length === 0
        ? h("p", { class: "muted", style: "margin-top:16px" }, t("받을 돈 자료(네이버·톡딜 정산, 돌쇠, 착밀, 매출 계산서)를 올리면 미입금·금액 차이를 여기서 찾아 드려요. 지금은 통장 내역과 매입 계산서만 올려도 매출·지출 보고에 쓰여요."))
        : [
          h("h2", { class: "sec-title" }, t("확인하기")),
          h("div", { class: "tabs" }, tabList().map(([k, l]) => h("button", { class: "tab" + (tab === k ? " on" : ""), onclick: () => { tab = k; draw(); } }, `${l} ${group(k).length}`))),
          list.length ? list.map(rowView) : h("p", { class: "muted" }, tab === "overdue" ? t("미입금 건이 없어요 🎉") : t("해당 건이 없어요")),
          tab === "done" && unmatchedDeposits.length > 0 && h("details", { style: "margin-top:12px", open: unmatchedOpen, ontoggle: (e) => { unmatchedOpen = e.target.open; } },
            h("summary", null, t("어느 건에도 안 맞는 입금 {n}건 (참고)", { n: unmatchedDeposits.length })),
            unmatchedDeposits.slice().sort((a, b) => b.date.localeCompare(a.date)).slice(0, 60).map((d) => h("div", { class: "muted" }, `${d.date}  ${won(d.amount)}  ${d.memo}`))),
        ]));
  }

  draw();
  await load();
}
