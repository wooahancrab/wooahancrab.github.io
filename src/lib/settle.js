// 수금 대조 — 순수 로직(화면·DB 없음). 받을 돈(receivable)과 통장 입금(deposit)을 맞춰 본다.
// receivable: { id, source, counterparty, expected_date, amount, estimated, closed, ... }
// deposit:    { id, date, amount, memo }
import { addDays } from "./kst.js";
import { t, tx, fmtNum } from "./i18n.js";

// SOURCES 의 label 은 거래처 이름으로 DB 에 저장되는 값이라 한국어 그대로 둔다. 화면에 보일 때는 partyName() 을 거친다.
export const SOURCES = {
  naver: { label: "네이버 스토어", alias: ["네이버", "NAVER", "naver", "네이버페이", "스마트스토어정"], grace: 3 }, // "스마트스토어정"은 은행 적요에서 잘린 글자
  talkdeal: { label: "톡딜", alias: ["카카오", "KAKAO", "kakao", "톡딜", "카카오페이"], grace: 3 },
  coupang: { label: "쿠팡", alias: ["쿠팡", "COUPANG", "coupang"], grace: 3 },
  invoice: { label: "세금계산서", alias: [], grace: 5 },
  manual: { label: "직접 입력", alias: [], grace: 3 },
};

// 화면에 보이는 원화 금액: 한국어 1,234원 · 영어 KRW 1,234 · 베트남어 1.234 won
export const won = (n) => { const r = Math.round(n); return t("{n}원", { n: Number.isFinite(r) ? fmtNum(r) : r.toLocaleString("ko-KR") }); }; // 숫자가 아닌 값은 예전처럼 NaN원 (fmtNum 은 "-" 를 돌려줘서 한국어 화면이 달라진다)
// 카톡·문자로 내보내는 글은 화면 언어와 상관없이 한국어
const wonKo = (n) => Math.round(n).toLocaleString("ko-KR") + "원";

// 화면에 보이는 거래처 이름: 시스템이 정한 이름(채널·플랫폼)만 번역하고, 사람이 입력한 이름은 그대로 둔다
const SYSTEM_PARTIES = new Set(["네이버 스토어", "톡딜", "쿠팡", "세금계산서", "직접 입력", "돌쇠", "착밀(Grip)", "기타"]);
export const partyName = (s) => (SYSTEM_PARTIES.has(s) ? tx("거래처", s) : s); // "직접 입력"은 출퇴근 화면에서는 다른 뜻이라 "거래처::직접 입력"으로 따로 둔다

export function daysBetween(a, b) { // b - a (YYYY-MM-DD)
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
}

const has = (memo, words) => words.some((w) => memo.toLowerCase().includes(w.toLowerCase()));

// 이 입금이 이 받을 돈의 거래처 것으로 보이는지(적요에 거래처명·플랫폼명이 있는가). 단서가 없으면 null.
function nameHit(r, d) {
  const memo = d.memo ?? "";
  const words = [...(SOURCES[r.source]?.alias ?? [])];
  if (r.counterparty) words.push(r.counterparty, ...(r.aliases ?? []));
  const key = words.filter(Boolean);
  if (!key.length) return null;
  return has(memo, key);
}

/**
 * 대조. opts: { today, windowBefore=3, windowAfter=45, tolerance=0 }
 * 반환: 받을 돈마다 { ...r, status, deposits:[], paid, diff, lateDays, overdueDays }
 * status: paid(입금확인) | paid_late | diff(금액 다름) | overdue(미입금) | waiting(예정일 전/유예) | closed(수동 종결)
 */
export function reconcile(receivables, deposits, opts = {}) {
  const today = opts.today;
  const before = opts.windowBefore ?? 3;
  const after = opts.windowAfter ?? 45;
  const used = new Set();
  const res = new Map(receivables.map((r) => [r.id, { ...r, deposits: [], paid: 0 }]));
  const inWin = (r, d) => d.date >= addDays(r.expected_date, -before) && d.date <= addDays(r.expected_date, after);
  const free = () => deposits.filter((d) => !used.has(d.id) && d.amount > 0);
  const order = receivables.filter((r) => !r.closed).slice().sort((a, b) => a.expected_date.localeCompare(b.expected_date));
  const take = (r, ds) => { const x = res.get(r.id); for (const d of ds) { used.add(d.id); x.deposits.push(d); x.paid += d.amount; } };
  const cmpHit = (r) => (a, b) => {
    const ha = nameHit(r, a) ? 0 : 1, hb = nameHit(r, b) ? 0 : 1;
    return ha - hb || Math.abs(daysBetween(r.expected_date, a.date)) - Math.abs(daysBetween(r.expected_date, b.date));
  };

  // 1) 금액이 정확히 같은 입금 (이름 단서가 맞는 것·예정일에 가까운 것 우선)
  const done = new Set();
  for (const r of order) {
    const pick = free().filter((d) => d.amount === r.amount && inWin(r, d)).sort(cmpHit(r))[0];
    if (pick) { take(r, [pick]); done.add(r.id); }
  }
  // 2) 같은 거래처의 받을 돈 여러 건을 한 번에 입금한 경우 (합계 일치, 최대 6건 연속)
  const byParty = new Map();
  for (const r of order) if (!done.has(r.id)) { const k = r.source + "|" + (r.counterparty ?? ""); (byParty.get(k) ?? byParty.set(k, []).get(k)).push(r); }
  for (const list of byParty.values()) {
    for (let i = 0; i < list.length; i++) {
      if (done.has(list[i].id)) continue;
      let sum = 0; const grp = [];
      for (let j = i; j < Math.min(list.length, i + 6); j++) {
        if (done.has(list[j].id)) break;
        sum += list[j].amount; grp.push(list[j]);
        if (grp.length < 2) continue;
        const d = free().filter((d) => d.amount === sum && grp.every((g) => inWin(g, d)) && nameHit(grp[0], d) !== false).sort(cmpHit(grp[0]))[0];
        if (d) { used.add(d.id); for (const g of grp) { const x = res.get(g.id); x.deposits.push({ ...d, shared: true }); x.paid += g.amount; done.add(g.id); } break; }
      }
    }
  }
  // 3) 금액이 조금 다른 입금 — 이름 단서가 맞고 허용오차(기본 10%) 안이면 '금액 다름'으로 잡아 둔다
  const tol = opts.tolerance ?? 0.1;
  for (const r of order) {
    if (done.has(r.id)) continue;
    const c = free().filter((d) => nameHit(r, d) === true && inWin(r, d) && Math.abs(d.amount - r.amount) <= r.amount * tol).sort(cmpHit(r))[0];
    if (c) { take(r, [c]); done.add(r.id); }
  }

  const out = [];
  for (const r of receivables) {
    const x = res.get(r.id);
    const last = x.deposits.map((d) => d.date).sort().at(-1);
    x.diff = x.deposits.length ? x.paid - r.amount : 0;
    if (r.closed) x.status = "closed";
    else if (x.deposits.length) {
      x.lateDays = Math.max(0, daysBetween(r.expected_date, last));
      x.status = x.diff !== 0 ? "diff" : x.lateDays > (SOURCES[r.source]?.grace ?? 3) ? "paid_late" : "paid";
    } else {
      x.overdueDays = today ? daysBetween(r.expected_date, today) : 0;
      const grace = SOURCES[r.source]?.grace ?? 3;
      x.status = x.overdueDays > grace ? "overdue" : "waiting";
    }
    out.push(x);
  }
  return { rows: out, unmatchedDeposits: deposits.filter((d) => d.amount > 0 && !used.has(d.id)) };
}

export function summarize(rows) {
  const s = { overdue: 0, overdueAmt: 0, diff: 0, diffAmt: 0, waiting: 0, waitingAmt: 0, paid: 0, paidAmt: 0 };
  for (const r of rows) {
    if (r.status === "overdue") { s.overdue++; s.overdueAmt += r.amount; }
    else if (r.status === "diff") { s.diff++; s.diffAmt += r.diff; }
    else if (r.status === "waiting") { s.waiting++; s.waitingAmt += r.amount; }
    else if (r.status === "paid" || r.status === "paid_late") { s.paid++; s.paidAmt += r.amount; }
  }
  return s;
}

/* ---------------- 엑셀 읽기 (표 → 레코드) ---------------- */
const norm = (v) => String(v ?? "").replace(/[\s \n\r_·()\[\]]/g, "").toLowerCase();
const num = (v) => {
  if (typeof v === "number") return v;
  const t = String(v ?? "").replace(/[,원\s]/g, "");
  return t && /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
};
export function toDate(v) { // 엑셀 날짜(숫자/Date/문자열) → YYYY-MM-DD
  if (v instanceof Date && !isNaN(v)) return v.getFullYear() + "-" + String(v.getMonth() + 1).padStart(2, "0") + "-" + String(v.getDate()).padStart(2, "0");
  if (typeof v === "number" && v > 30000 && v < 80000) { const d = new Date(Date.UTC(1899, 11, 30) + v * 86400000); return d.toISOString().slice(0, 10); }
  const m = String(v ?? "").match(/(\d{4})\D{0,2}(\d{1,2})\D{0,2}(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : null;
}

const COLS = {
  bank: {
    date: ["거래일시", "거래일자", "거래일", "일자", "날짜", "입금일", "승인일시"],
    deposit: ["입금액", "입금금액", "입금", "맡기신금액", "입금(원)", "받은금액", "입금액(원)"],
    memo: ["적요", "내용", "기재내용", "거래내용", "보낸분", "보낸분받는분", "입금자", "의뢰인", "거래기록사항", "송금인", "메모"],
    amount: ["거래금액", "금액"], kind: ["구분", "입출금구분", "거래구분"],
  },
  invoice: {
    date: ["작성일자", "발급일자", "작성일", "전송일자"],
    party: ["공급받는자상호", "공급받는자", "상호", "거래처", "공급받는자법인명"],
    total: ["합계금액", "합계", "총금액", "총액"],
    supply: ["공급가액"], tax: ["세액"], no: ["승인번호", "국세청승인번호"],
  },
  settle: {
    // 같은 표에 후보가 여러 개면 앞쪽 이름을 우선한다 (예: 톡딜 대금지급현황은 "최종정산금액"이 실제 입금액)
    date: ["정산예정일", "정산확정예정일", "입금예정일", "지급예정일", "송금예정일", "정산일", "정산기준일"],
    amount: ["최종정산금액", "정산예정금액", "정산금액", "입금예정금액", "정산예정액", "지급예정금액", "정산액", "실지급액", "판매정산금액"],
    done: ["정산완료일", "송금완료일"],
    order: ["상품주문번호", "주문번호"], party: ["스토어", "판매자", "채널"],
  },
};

function findHeader(rows, spec) {
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    const cells = (rows[i] ?? []).map(norm);
    const map = {}; let hit = 0;
    for (const [k, names] of Object.entries(spec)) {
      const want = names.map(norm);
      let idx = -1;
      for (const w of want) { idx = cells.indexOf(w); if (idx >= 0) break; } // 앞쪽 이름 우선
      if (idx < 0) idx = cells.findIndex((c) => c && want.some((w) => w.length > 1 && c.includes(w)));
      if (idx >= 0) { map[k] = idx; hit++; }
    }
    if (hit >= 2 && ("date" in map)) return { row: i, map, cells };
  }
  return null;
}

// 통장 거래내역 → [{date, amount(입금만), memo}]
export function parseBank(rows) {
  const hd = findHeader(rows, COLS.bank);
  if (!hd) throw new Error(t("입금 열을 못 찾았어요. 헤더에 '{a}'와 '{b}'이 있는 표인지 확인해 주세요", { a: "거래일자", b: "입금액" })); // 엑셀 열 이름은 한국어 그대로
  const { map } = hd;
  const memoCols = hd.cells.map((c, i) => [c, i]).filter(([c]) => COLS.bank.memo.map(norm).some((w) => c && (c === w || c.includes(w)))).map(([, i]) => i);
  const out = [];
  for (const r of rows.slice(hd.row + 1)) {
    const date = toDate(r[map.date]); if (!date) continue;
    let amt = map.deposit != null ? num(r[map.deposit]) : NaN;
    if (!(amt > 0) && map.amount != null && map.kind != null && /입금/.test(String(r[map.kind]))) amt = num(r[map.amount]);
    if (!(amt > 0)) continue;
    out.push({ date, amount: amt, memo: memoCols.map((i) => String(r[i] ?? "").trim()).filter(Boolean).join(" ") });
  }
  if (!out.length) throw new Error(t("입금 내역이 한 건도 없어요"));
  return out;
}

// 홈택스 세금계산서(매출) → 받을 돈. termDays: 작성일 + N일을 입금 예정일로 본다
export function parseInvoice(rows, termDays = 30) {
  const hd = findHeader(rows, COLS.invoice);
  if (!hd || hd.map.total == null && hd.map.supply == null) throw new Error(t("세금계산서 표가 아니에요. '{a}'와 '{b}' 열이 필요해요", { a: "작성일자", b: "합계금액" }));
  const { map } = hd; const out = [];
  for (const r of rows.slice(hd.row + 1)) {
    const date = toDate(r[map.date]); if (!date) continue;
    let amt = map.total != null ? num(r[map.total]) : NaN;
    if (!(amt > 0) && map.supply != null) amt = num(r[map.supply]) + (map.tax != null ? num(r[map.tax]) || 0 : 0);
    if (!(amt > 0)) continue;
    const party = String(r[map.party] ?? "").trim();
    out.push({ source: "invoice", counterparty: party, expected_date: addDays(date, termDays), amount: amt, ref: map.no != null && r[map.no] ? "inv:" + r[map.no] : `inv:${date}:${party}:${amt}`, estimated: false, note: `계산서 ${date}` });
  }
  if (!out.length) throw new Error(t("세금계산서 내역이 없어요"));
  return out;
}

// 네이버·톡딜 등 정산내역 → 정산예정일별 합계 1건씩
export function parseSettle(rows, source) {
  const hd = findHeader(rows, COLS.settle);
  if (!hd || hd.map.amount == null) throw new Error(t("정산 표가 아니에요. '{a}'과 '{b}' 열이 필요해요", { a: "정산예정일", b: "정산금액" }));
  const { map } = hd; const by = new Map();
  // 건별 표(네이버 "정산예정금액", 톡딜 "판매정산금액")는 아직 확정 전이라 추정으로 본다.
  // 이미 정산 완료된 건은 일별 정산 표(정산금액)로 받는 게 정확해서(혜택 정산 등이 빠진 값) 네이버 건별 표에서는 뺀다.
  const perOrder = ["정산예정금액", "판매정산금액"].includes(hd.cells[map.amount]);
  const doneCol = hd.cells.findIndex((c) => COLS.settle.done.map(norm).includes(c));
  for (const r of rows.slice(hd.row + 1)) {
    const date = toDate(r[map.date]); const amt = num(r[map.amount]);
    if (!date || !(amt > 0)) continue;
    if (perOrder && doneCol >= 0 && String(r[doneCol] ?? "").trim() && source === "naver") continue;
    const x = by.get(date) ?? by.set(date, { n: 0, sum: 0 }).get(date);
    x.n++; x.sum += amt;
  }
  if (!by.size) throw new Error(t("정산할 내역이 없어요. 이미 정산 완료된 건만 있다면 일별 정산 표({a})를 올려 주세요", { a: "정산확정금액" }));
  return [...by].map(([date, x]) => ({ source, counterparty: SOURCES[source].label, expected_date: date, amount: x.sum, ref: `${source}:${date}`, estimated: perOrder, note: `${x.n}건 합계${perOrder ? " (추정)" : ""}` }));
}

/* ---------------- 네이버 원본 2개: 건별 정산내역 + 혜택정산 상세내역 ---------------- */
// 우아한F&B 온라인 정산 기준서: 하루 입금 예정 = 그날 정산예정인 "정산예정입금액" 합 + 그날 정산완료된 혜택 공제(음수).
// 판매 정산이 없는 날의 공제는 다음 정산일에서 뺀다. 설명되지 않는 것과 뺀 줄은 버리지 않고 결과에 담는다.
// 필요한 열만 읽는다(구매자·상품 이름은 읽지 않는다). 혜택 줄은 내용이 똑같아도 각각 실제 공제라서 합치지 않는다.
const NAVER_COLS = {
  sales: ["상품주문번호", "정산예정일"], // 금액 열은 NAVER_SALES_AMOUNT 중 하나
  benefit: ["정산완료일", "혜택구분", "금액"],
};
const NAVER_SALES_AMOUNT = ["정산예정입금액", "정산예정금액"]; // 내려받는 양식에 따라 이름이 다르다(둘 다 수수료를 뺀 금액)
const SALES_PARTS = ["정산기준금액", "Npay 수수료", "매출 연동 수수료 합계", "무이자할부 수수료", "혜택금액"]; // 다 더하면 위 금액

// 열 이름이 모두 그대로 있는 줄을 머리글로 본다(부분 일치는 쓰지 않는다)
function namedHeader(rows, names) {
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    const cells = (rows[i] ?? []).map(norm);
    if (names.every((n) => cells.includes(norm(n)))) return { row: i, col: (n) => cells.indexOf(norm(n)) };
  }
  return null;
}

/** 건별 정산내역의 금액 열 이름. 건별 정산내역이 아니면 null */
export function naverSalesAmount(rows) {
  return NAVER_SALES_AMOUNT.find((name) => namedHeader(rows, [...NAVER_COLS.sales, name])) ?? null;
}

/** 시트가 어느 원본인지: "sales"(건별 정산내역) | "benefit"(혜택정산 상세내역) | null */
export function naverFileKind(rows) {
  if (naverSalesAmount(rows)) return "sales";
  return namedHeader(rows, NAVER_COLS.benefit) ? "benefit" : null;
}

// 날짜와 금액을 읽을 수 있는 줄만 거래로 센다. 뺀 줄은 이유별로 건수를 모은다(파일 아래 합계 줄 포함).
function readOriginalRows(rows, kind, need, dateName, amountOf) {
  const hd = namedHeader(rows, need);
  const iDate = hd.col(dateName);
  const ok = [], bad = [];
  for (const r of rows.slice(hd.row + 1)) {
    if (!(r ?? []).some((c) => String(c ?? "").trim())) continue;
    const date = toDate(r[iDate]), amount = amountOf(r, hd);
    if (date && Number.isFinite(amount)) ok.push({ date, amount, r });
    else bad.push(amount);
  }
  const total = ok.reduce((s, x) => s + x.amount, 0);
  const skipped = new Map();
  for (const amount of bad) {
    const reason = !Number.isFinite(amount) ? "noamount" : Math.abs(amount - total) < 0.5 ? "total" : "nodate";
    const e = skipped.get(reason) ?? skipped.set(reason, { file: kind, reason, n: 0, sum: 0 }).get(reason);
    e.n++; if (Number.isFinite(amount)) e.sum += amount;
  }
  return { hd, ok, skipped: [...skipped.values()] };
}

// 원본으로 계산한 날짜별 금액은 통장에서 원 단위까지 확인된 것만 "확정"으로 둔다. 파일을 중간 날짜부터 받으면
// 그 전에서 넘어온 공제가 빠져도 파일만으로는 알 수 없기 때문이다. "추정"은 다음에 올리는 파일로 고쳐진다.
export function parseNaverOriginals(salesRows, benefitRows, deposits = []) {
  const column = (name) => (r, hd) => num(r[hd.col(name)]);
  const amountName = naverSalesAmount(salesRows);
  if (!amountName) throw new Error(t("'{a}' 파일에 읽을 수 있는 줄이 없어요", { a: "건별 정산내역" }));
  const sales = readOriginalRows(salesRows, "sales", [...NAVER_COLS.sales, amountName], "정산예정일", column(amountName));
  const benefit = readOriginalRows(benefitRows, "benefit", NAVER_COLS.benefit, "정산완료일", column("금액"));
  if (!sales.ok.length) throw new Error(t("'{a}' 파일에 읽을 수 있는 줄이 없어요", { a: "건별 정산내역" }));

  const parts = SALES_PARTS.map((n) => sales.hd.col(n)), iState = sales.hd.col("정산상태");
  const mismatch = { n: 0, sum: 0 };
  let otherState = 0;
  const byDate = new Map();
  for (const x of sales.ok) {
    const d = byDate.get(x.date) ?? byDate.set(x.date, { date: x.date, n: 0, sales: 0, deductN: 0, deduct: 0, carried: 0 }).get(x.date);
    d.n++; d.sales += x.amount; // 취소처럼 음수인 줄도 그대로 더한다
    if (parts.every((i) => i >= 0)) {
      const gap = x.amount - parts.reduce((s, i) => s + (num(x.r[i]) || 0), 0);
      if (Math.abs(gap) >= 0.5) { mismatch.n++; mismatch.sum += gap; }
    }
    const state = iState >= 0 ? String(x.r[iState] ?? "").trim() : "";
    if (state && state !== "일반정산") otherState++;
  }
  const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const first = days[0].date;

  // 공제는 완료일이 같거나 그 뒤인 첫 정산일에서 뺀다. 첫 정산일보다 앞선 공제는 이미 빠졌는지 파일만으로 알 수 없어 빼지 않는다.
  const before = { n: 0, sum: 0 }, pending = { n: 0, sum: 0 };
  let positive = 0;
  for (const x of benefit.ok) {
    if (x.amount > 0) positive++;
    const day = x.date < first ? null : days.find((d) => d.date >= x.date);
    if (!day) { const k = x.date < first ? before : pending; k.n++; k.sum += x.amount; continue; }
    day.deductN++; day.deduct += x.amount;
    if (day.date !== x.date) day.carried += x.amount;
  }

  const records = [], blocked = [], matched = new Set(), used = new Set();
  for (const d of days) {
    d.amount = d.sales + d.deduct;
    if (!(d.amount > 0)) { blocked.push(d); continue; } // 남은 공제를 네이버가 어떻게 처리하는지 몰라 짐작하지 않는다
    const dep = depositAfter(deposits, "naver", d.date, d.amount, used);
    if (dep) { used.add(dep); matched.add(d.date); }
    d.estimated = !dep;
    records.push({ source: "naver", counterparty: SOURCES.naver.label, expected_date: d.date, amount: d.amount, ref: `naver:${d.date}`, estimated: d.estimated, note: `${d.n}건 합계${d.deductN ? `, 혜택 공제 ${wonKo(d.deduct)} 반영` : ""}${d.estimated ? " (추정)" : ""}` });
  }
  return { days, records, blocked, matched, before, pending, mismatch, otherState, positive, skipped: [...sales.skipped, ...benefit.skipped], salesCount: sales.ok.length, benefitCount: benefit.ok.length };
}

/**
 * 저장 전에 이미 있는 받을 돈과 비교한다. 같은 날짜의 같은 판매처 건이 있으면 새로 넣지 않는다.
 * state: new(새로 저장) | update(저장된 추정 금액을 갱신) | same(이미 저장됨) | differs(저장된 금액과 다름: 바꾸지 않음)
 */
export function compareSaved(records, saved) {
  return records.map((p) => {
    const old = saved.filter((r) => r.source === p.source && r.expected_date === p.expected_date);
    if (!old.length) return { ...p, state: "new" };
    const mine = old.find((r) => r.ref === p.ref);
    if (mine?.estimated && (!p.estimated || Number(mine.amount) !== p.amount)) return { ...p, state: "update", savedAmount: Number(mine.amount) };
    const sum = old.reduce((s, r) => s + Number(r.amount), 0);
    return sum === p.amount ? { ...p, state: "same" } : { ...p, state: "differs", savedAmount: sum };
  });
}

const PAY_WITHIN = 7; // 정산 예정일부터 며칠 안의 입금을 그 지급분으로 본다

// 그 날짜부터 일주일 안에 금액이 정확히 같고 적요에 판매처 단서가 있는 입금
function depositAfter(deposits, source, date, amount, used) {
  const last = addDays(date, PAY_WITHIN);
  return deposits.find((d) => !used.has(d) && d.amount === amount && d.date >= date && d.date <= last && has(d.memo ?? "", SOURCES[source].alias));
}

/* ---------------- 톡딜 원본 2개: 구매결정상세 + 기타정산/공제 ---------------- */
// 2026년 10월 원본으로 확인한 규칙: 하루 지급 = 그날(정산확정예정일) "판매정산금액" 합 + 그날 기타정산(+) − 기타공제(−).
// 판매 정산이 없는 날의 공제와, 공제가 더 커서 생긴 마이너스는 다음 정산일로 넘어간다. 입금은 보통 다음 영업일.
// 필요한 열만 읽는다(구매자 정보·메모는 읽지 않는다).
const TALK_COLS = {
  sales: ["주문번호", "정산확정예정일", "정산기준금액", "판매정산금액"],
  deduct: ["정산확정예정일", "정산금액(+)", "공제금액(-)"],
};
const TALK_PARTS = [["정산기준금액", 1], ["선불배송비", 1], ["반품배송비", 1], ["수수료합계", -1]]; // 이렇게 더하고 빼면 판매정산금액

/** 시트가 어느 원본인지: "sales"(구매결정상세) | "deduct"(기타정산/공제) | null(대금지급현황 등은 예전 방식) */
export function talkFileKind(rows) {
  if (namedHeader(rows, ["최종정산금액"])) return null;
  return Object.keys(TALK_COLS).find((k) => namedHeader(rows, TALK_COLS[k])) ?? null;
}

export function parseTalkOriginals(salesRows, deductRows, deposits = []) {
  const sales = readOriginalRows(salesRows, "sales", TALK_COLS.sales, "정산확정예정일", (r, hd) => num(r[hd.col("판매정산금액")]));
  const other = readOriginalRows(deductRows, "deduct", TALK_COLS.deduct, "정산확정예정일", (r, hd) => {
    const [plus, minus] = ["정산금액(+)", "공제금액(-)"].map((n) => r[hd.col(n)]);
    const blank = (v) => String(v ?? "").trim() === "";
    return blank(plus) && blank(minus) ? NaN : (blank(plus) ? 0 : num(plus)) - (blank(minus) ? 0 : num(minus));
  });
  if (!sales.ok.length) throw new Error(t("'{a}' 파일에 읽을 수 있는 줄이 없어요", { a: "구매결정상세" }));

  const unconfirmed = new Set(); // "확정후"가 아닌 줄이 있는 날짜
  const noteState = (hd, x) => { const i = hd.col("정산확정상태"); const s = i < 0 ? "" : String(x.r[i] ?? "").trim(); if (s && s !== "확정후") unconfirmed.add(x.date); };
  const parts = TALK_PARTS.map(([n, sign]) => [sales.hd.col(n), sign]);
  const mismatch = { n: 0, sum: 0 };
  const byDate = new Map();
  for (const x of sales.ok) {
    const d = byDate.get(x.date) ?? byDate.set(x.date, { date: x.date, n: 0, sales: 0 }).get(x.date);
    d.n++; d.sales += x.amount;
    if (parts.every(([i]) => i >= 0)) {
      const gap = x.amount - parts.reduce((s, [i, sign]) => s + sign * (num(x.r[i]) || 0), 0);
      if (Math.abs(gap) >= 0.5) { mismatch.n++; mismatch.sum += gap; }
    }
    noteState(sales.hd, x);
  }
  const extra = new Map(); // 날짜별 기타정산(+) − 기타공제(−)
  let positive = 0;
  for (const x of other.ok) {
    if (x.amount > 0) positive++;
    const o = extra.get(x.date) ?? extra.set(x.date, { n: 0, sum: 0 }).get(x.date);
    o.n++; o.sum += x.amount;
    noteState(other.hd, x);
  }

  const first = [...byDate.keys()].sort()[0];
  const earlier = [...extra.keys()].filter((d) => d < first).sort();
  const dates = [...new Set([...byDate.keys(), ...[...extra.keys()].filter((d) => d >= first)])].sort();
  // opening: 첫 정산일 앞에서 넘어온 금액. 돌려주는 days 는 판매 정산이 있는 날, leftover 는 끝까지 못 뺀 금액
  const walk = (opening) => {
    let balance = opening;
    const days = [];
    for (const date of dates) {
      const day = byDate.get(date), o = extra.get(date)?.sum ?? 0;
      if (!day) { balance += o; continue; }
      const deduct = balance + o, amount = day.sales + deduct;
      days.push({ ...day, deduct, carried: balance, amount });
      balance = amount > 0 ? 0 : amount;
    }
    return { days, leftover: balance };
  };

  // 첫 정산일 앞의 공제는 어디까지 빼야 하는지 파일만으로 알 수 없다. "안 뺌"과 "가까운 날부터 차례로 더 뺌" 가운데
  // 첫 지급액이 통장 입금과 정확히 맞는 것이 하나뿐일 때만 그대로 하고, 아니면 빼지 않는다.
  const tail = (k) => earlier.slice(earlier.length - k).reduce((a, d) => ({ n: a.n + extra.get(d).n, sum: a.sum + extra.get(d).sum }), { n: 0, sum: 0 });
  const proven = new Map();
  for (let k = 0; k <= earlier.length; k++) {
    const c = tail(k), pay = walk(c.sum).days.find((d) => d.amount > 0);
    if (pay && !proven.has(c.sum) && depositAfter(deposits, "talkdeal", pay.date, pay.amount, new Set())) proven.set(c.sum, c);
  }
  const verified = proven.size === 1;
  const opening = verified ? [...proven.values()][0] : { n: 0, sum: 0 };
  const all = tail(earlier.length);
  const before = { n: all.n, sum: all.sum, appliedN: opening.n, appliedSum: opening.sum, verified };

  const { days, leftover } = walk(opening.sum);
  const records = [], noPay = [], matched = new Set(), used = new Set();
  for (const d of days) {
    if (!(d.amount > 0)) { noPay.push({ ...d }); continue; }
    const dep = depositAfter(deposits, "talkdeal", d.date, d.amount, used);
    if (dep) { used.add(dep); matched.add(d.date); }
    d.estimated = !dep; // 통장에서 확인된 금액만 확정
    records.push({ source: "talkdeal", counterparty: SOURCES.talkdeal.label, expected_date: d.date, amount: d.amount, ref: `talkdeal:${d.date}`, estimated: d.estimated, note: `${d.n}건 합계${d.deduct ? `, 기타정산·공제 ${wonKo(d.deduct)} 반영` : ""}${d.estimated ? " (추정)" : ""}` });
  }
  // 입금 없이 넘긴 날: 넘긴 금액까지 반영한 다음 지급이 통장과 맞아야 "확인됨"
  for (const d of noPay) {
    const next = records.find((r) => r.expected_date > d.date);
    d.settled = !!next && matched.has(next.expected_date);
  }
  return { days, records, noPay, matched, before, leftover, unconfirmed: unconfirmed.size, mismatch, positive, skipped: [...sales.skipped, ...other.skipped], salesCount: sales.ok.length, deductCount: other.ok.length };
}

/** 입금 없이 넘긴 날에 남아 있는 "추정" 건(구매결정상세만 올려 생긴 것). 넘긴 금액이 통장으로 확인된 날만 지울 대상이다. */
export function staleEstimates(res, saved) {
  const refs = new Set(res.noPay.filter((d) => d.settled).map((d) => `talkdeal:${d.date}`));
  return saved.filter((r) => r.source === "talkdeal" && r.estimated && !r.closed && refs.has(r.ref));
}

// 돌쇠네 정산서(공급사 정산서) → 받을 돈 1건. 입금일 규칙이 파일에 없어서 입금 예정일은 기간 끝 + payDays 일로 둔다.
export function parseDolsoe(rows, payDays = 5) {
  let period = null, total = null;
  for (const r of rows) {
    const cells = r ?? [];
    for (let i = 0; i < cells.length; i++) {
      const t = norm(cells[i]);
      if (t === "정산기간" && !period) { const m = String(cells[i + 1] ?? "").match(/(\d{4}-\d{2}-\d{2})\D+(\d{4}-\d{2}-\d{2})/); if (m) period = [m[1], m[2]]; }
      if (t === "총정산금액" && total == null) { for (let j = i + 1; j < cells.length; j++) { const n = num(cells[j]); if (n > 0) { total = n; break; } } }
    }
  }
  if (!period || !(total > 0)) throw new Error(t("돌쇠네 정산서가 아니에요. {a}과 {b}이 있는 첫 시트가 필요해요", { a: "정산기간", b: "총 정산금액" }));
  return [{ source: "manual", counterparty: "돌쇠", expected_date: addDays(period[1], payDays), amount: total, ref: `dolsoe:${period[0]}~${period[1]}`, estimated: false, note: `정산기간 ${period[0]} ~ ${period[1]}` }];
}

// 착밀(Grip) 정산 상세(구매확정 시트) → 정산일별 합계. 건별 실수령 = 상품금액 + 배송비 − (판매수수료·결제망 + 유입수수료 + 착밀수수료 + VAT).
// 실제 입금액과 다를 수 있어 추정으로 표시한다. 반품·수기조정 시트는 반영하지 않는다.
export function parseGrip(rows) {
  const hd = findHeader(rows, { date: ["정산일"], gross: ["최종상품금액"], ship: ["최종배송비"], fee1: ["기본판매수수료+결제망이용료", "기본판매수수료결제망이용료"], fee2: ["유입수수료"], fee3: ["착밀수수료"], vat: ["vat"] });
  if (!hd || hd.map.gross == null) throw new Error(t("착밀(Grip) 정산 상세 표가 아니에요. {a}과 {b} 열이 필요해요", { a: "정산일", b: "최종 상품금액" }));
  const { map } = hd; const by = new Map();
  const v = (r, k) => (map[k] == null ? 0 : num(r[map[k]]) || 0);
  for (const r of rows.slice(hd.row + 1)) {
    const date = toDate(r[map.date]); if (!date) continue;
    const net = v(r, "gross") + v(r, "ship") - v(r, "fee1") - v(r, "fee2") - v(r, "fee3") - v(r, "vat");
    const x = by.get(date) ?? by.set(date, { n: 0, sum: 0 }).get(date);
    x.n++; x.sum += net;
  }
  const out = [...by].filter(([, x]) => x.sum > 0).map(([date, x]) => ({ source: "manual", counterparty: "착밀(Grip)", expected_date: date, amount: Math.round(x.sum), ref: `grip:${date}`, estimated: true, note: `${x.n}건 합계 (수수료 계산 추정)` }));
  if (!out.length) throw new Error(t("정산 내역이 없어요"));
  return out;
}

// 독촉 문구(복사용). 거래처에 한국어로 보내는 글이라 화면 언어와 상관없이 한국어(금액도 wonKo)
export function dunText(r) {
  const who = r.counterparty || SOURCES[r.source]?.label || "";
  return `안녕하세요, 우아한F&B입니다.\n${r.expected_date} 입금 예정이던 ${who} ${wonKo(r.amount)} 건이 아직 확인되지 않습니다.\n확인 후 회신 부탁드립니다. 감사합니다.`;
}
