// 당번 관리: 날짜별 당번 지정·현황, 당번 종류(이름·알림 시각·완료 기한) 관리.
// 쓸 수 있는 사람: 대표·부대표·회장(모든 사업장), 매니저·중간관리자(지정은 내 담당 직원만). 실제 권한은 서버 함수 duty 가 검사한다(화면의 숨김은 편의일 뿐).
// 사용: renderDuty(자리 요소, { onBack?, store? }) — store 를 주면 그 사업장만 보인다(사업장 화면).
// 다시 그려도 보던 자리를 그대로 둔다. 사용자가 쓴 글은 모두 글자로만 넣는다(innerHTML 안 씀). 당번 이름은 관리자 화면에서 한국어 원문으로 보인다.
import { api } from "../lib/api.js";
import { h, toast, modal, timeInput, bigToggle } from "../lib/ui.js";
import { labelMD, fmtHM, todayKST, addDays } from "../lib/kst.js";
import { t, tx } from "../lib/i18n.js";
import { isSafety, askSafety, isSafetyAsk } from "../lib/tr.js";

const SHORT = { gejang: "게장", ck: "CK", fnb: "F&B" };
const DAYS = 7;
// 상태: [화면 글(한국어 키), 배지 색]. 색만으로 구분하지 않게 글자를 항상 붙인다
const STATUS = { scheduled: ["예정", ""], unacked: ["미확인", "bad"], acked: ["확인함", "info"], overdue: ["완료 기한 지남", "warn"], done: ["완료", "ok"] };
const DONE_CHOICES = [30, 60, 120, 180, 360, 720, 1440];
const doneLabel = (m) => (m < 60 ? t("{n}분", { n: m }) : m === 1440 ? t("24시간") : t("{n}시간", { n: m / 60 }));
const HHMM = /^([01]\d|2[0-3]):[0-5][05]$/;

export async function renderDuty(root, opts = {}) {
  const only = opts.store?.id ?? null;
  let from = todayKST();
  let board = null, types = [], people = [], stores = [], err = "", sending = false, seq = 0;
  let createStores = null; // 새 종류를 등록할 수 있는 사업장 id 목록(null = 전체). 서버가 정한다
  // 새 종류를 만들 수 있는 사업장: 사업장 화면이면 그곳만, 그중에서 서버가 허용한 곳만
  const creatable = () => (only ? stores.filter((s) => s.id === only) : stores).filter((s) => !createStores || createStores.includes(s.id));

  const shortName = (storeId) => {
    const s = stores.find((x) => x.id === storeId);
    return s ? (SHORT[s.app_key] ? t(SHORT[s.app_key]) : s.display_name || s.name) : "";
  };
  const storePrefix = (storeId) => (only || !shortName(storeId) ? "" : shortName(storeId) + " · ");

  async function load() {
    const mine = ++seq; // 늦게 끝난 이전 요청이 새 화면을 덮지 않게
    try {
      const [b, ty, pp, st] = await Promise.all([
        api.dutyBoard(from, addDays(from, DAYS - 1), only),
        api.dutyTypes(only),
        api.dutyPeople(only),
        api.listStores().catch(() => []),
      ]);
      if (mine !== seq) return;
      board = b; types = ty.types; createStores = ty.create_stores ?? null; people = pp.people; stores = st; err = "";
    } catch (e) {
      if (mine !== seq) return;
      err = e.message;
    }
    draw();
  }
  const draw = () => { const y = scrollY; root.replaceChildren(view()); scrollTo(0, y); };

  /* ---------------- 지정 ---------------- */
  async function assign(date) {
    if (sending) return;
    const usable = types.filter((x) => x.active);
    if (!usable.length) { toast(t("먼저 당번 종류를 만들어 주세요"), 4000); return; }
    if (!people.length) { toast(t("당번으로 지정할 수 있는 직원이 없어요"), 4000); return; }
    const typeSel = h("select", { class: "inp" }, usable.map((x) => h("option", { value: x.id }, `${storePrefix(x.store_id)}${x.alarm_time} ${x.title}`)));
    const dateInp = h("input", { type: "date", class: "inp", value: date, min: todayKST() });
    const picked = new Set();
    const who = h("div", { class: "stack duty-who" });
    const drawWho = () => {
      const type = usable.find((x) => x.id === typeSel.value);
      const list = people.filter((p) => p.store_id === type?.store_id);
      for (const id of [...picked]) if (!list.some((p) => p.user_id === id)) picked.delete(id);
      who.replaceChildren(...(list.length ? list.map((p) => {
        const box = h("input", { type: "checkbox", value: p.user_id });
        box.checked = picked.has(p.user_id);
        box.addEventListener("change", () => { if (box.checked) picked.add(p.user_id); else picked.delete(p.user_id); });
        return h("label", { class: "duty-pick" }, box,
          h("span", null, `${p.display_name}${p.job_title ? " (" + p.job_title + ")" : ""}`),
          !p.push_on && h("span", { class: "badge warn" }, t("알림 꺼짐")));
      }) : [h("p", { class: "muted" }, t("이 사업장에 지정할 수 있는 직원이 없어요"))]));
    };
    typeSel.addEventListener("change", drawWho);
    drawWho();
    const content = h("div", { class: "stack" },
      h("label", { class: "lbl" }, t("당번 종류")), typeSel,
      h("label", { class: "lbl" }, t("날짜")), dateInp,
      h("label", { class: "lbl" }, t("당번 (여러 명 가능)")), who);
    for (;;) {
      if (!(await modal(t("당번 지정"), content, t("지정하기"), t("취소")))) return;
      if (!dateInp.value) { toast(t("날짜를 골라 주세요")); continue; }
      if (!picked.size) { toast(t("당번을 골라 주세요")); continue; }
      sending = true; draw();
      try {
        const r = await api.dutyAssign({ type_id: typeSel.value, date: dateInp.value, assignee_ids: [...picked] });
        sending = false;
        const off = r.push_off.map((id) => people.find((p) => p.user_id === id)?.display_name).filter(Boolean);
        if (off.length) toast(t("지정했어요. 알림이 꺼져 있어 못 받는 사람: {names}", { names: off.join(", ") }), 7000);
        else if (!r.created && r.skipped) toast(t("이미 지정돼 있어요"), 3000);
        else toast(t("{n}명을 지정했어요", { n: r.created }), 2500);
        // 지정한 날짜가 보이는 기간 밖이면 그 날짜부터 보여 준다
        if (dateInp.value < from || dateInp.value > addDays(from, DAYS - 1)) from = dateInp.value;
        await load();
        return;
      } catch (e) {
        sending = false; draw();
        toast(e.message, 4000); // 입력한 내용 그대로 창을 다시 연다
      }
    }
  }

  async function unassign(item) {
    const label = `${labelMD(item.duty_date)} ${fmtHM(item.alarm_at)} ${item.type?.title ?? ""} · ${item.assignee_name}`;
    if (!(await modal(t("이 당번을 취소할까요?"), h("p", null, label), t("당번 취소"), t("돌아가기")))) return;
    try { await api.dutyUnassign(item.id); toast(t("취소했어요"), 2000); } catch (e) { toast(e.message, 4000); }
    await load();
  }

  /* ---------------- 당번 종류 ---------------- */
  async function editType(old) {
    const choices = creatable();
    if (!old && !choices.length) { toast(t("사업장을 찾지 못했어요"), 4000); return; }
    const storeSel = h("select", { class: "inp" }, choices.map((s) => h("option", { value: s.id }, s.display_name || s.name)));
    const title = h("input", { type: "text", class: "inp", maxlength: "60", placeholder: t("당번 이름 (예: 마감 청소)"), value: old?.title ?? "" });
    const memo = h("textarea", { class: "inp", rows: "2", maxlength: "200", placeholder: t("자세한 설명 (선택)") });
    memo.value = old?.memo ?? "";
    let time = old?.alarm_time ?? "";
    const timeEl = timeInput(time, (v) => { time = v; });
    const doneNow = old?.done_within_min ?? 120;
    const doneSel = h("select", { class: "inp" }, [...new Set([...DONE_CHOICES, doneNow])].sort((a, b) => a - b).map((m) => h("option", { value: String(m) }, doneLabel(m))));
    doneSel.value = String(doneNow);
    let safety = old?.safety === true, active = old ? old.active : true;
    const toggles = h("div", { class: "stack" });
    const drawToggles = () => toggles.replaceChildren(...[
      bigToggle(t("안전 관련 (자동 번역 안 함)"), safety, (v) => { safety = v; drawToggles(); }),
      h("p", { class: "hint" }, t("락스 희석 비율·보관 온도처럼 틀리면 위험한 내용이면 켜 주세요. 번역하지 않고 한국어로만 보내요.")),
      old && bigToggle(t("이 당번 종류 사용"), active, (v) => { active = v; drawToggles(); }),
      old && !active && h("p", { class: "hint" }, t("끄면 아직 알림이 가지 않은 앞으로의 당번이 취소돼요."))].filter(Boolean));
    drawToggles();
    const content = h("div", { class: "stack" },
      old ? null : h("label", { class: "lbl" }, t("사업장")), old ? null : storeSel,
      title, memo,
      h("label", { class: "lbl" }, t("알림 시각 (5분 단위)")), timeEl,
      h("label", { class: "lbl" }, t("완료 기한 (알림 시각부터)")), doneSel,
      toggles);
    let flag = {};
    for (;;) {
      if (!(await modal(old ? t("당번 종류 수정") : t("새 당번 종류"), content, t("저장"), t("취소")))) return;
      if (!title.value.trim()) { toast(t("당번 이름을 입력해 주세요")); continue; }
      time = timeEl.value;
      if (!HHMM.test(time)) { toast(t("알림 시각은 5분 단위로 정해 주세요")); continue; }
      try {
        const f = { ...(old ? { id: old.id } : { store_id: storeSel.value }), title: title.value, memo: memo.value, alarm_time: time, done_within_min: Number(doneSel.value), safety, ...(old ? { active } : {}), ...flag };
        const r = await api.dutySaveType(f);
        if (isSafetyAsk(r)) {
          // 서버가 안전과 관련된 말을 찾았다 = 아직 저장되지 않았다
          const pick = await askSafety(r.words);
          if (!pick) continue;
          if (pick === "safe") { safety = true; flag = {}; } else { safety = false; flag = { safety_ack: true }; }
          drawToggles();
          const again = await api.dutySaveType({ ...f, safety, ...flag });
          if (isSafetyAsk(again)) throw new Error("저장하지 못했어요");
          report(again);
        } else report(r);
        await load();
        return;
      } catch (e) {
        flag = {};
        toast(e.message, 4000);
      }
    }
  }

  function report(r) {
    const lines = [t("저장했어요")];
    if (r.tr_state === "failed") lines.push(t("번역하지 못해 한국어로만 보여요. 다시 저장하면 번역을 다시 해요"));
    if (r.canceled) lines.push(t("앞으로의 당번 {n}건을 취소했어요", { n: r.canceled }));
    if (r.moved) lines.push(t("앞으로의 당번 {n}건의 시각을 바꿨어요", { n: r.moved }));
    if (r.kept) lines.push(t("새 시각이 이미 지난 {n}건은 예전 시각이에요", { n: r.kept }));
    toast(lines.join(" · "), lines.length > 1 ? 7000 : 2000);
  }

  /* ---------------- 화면 ---------------- */
  function boardRow(item) {
    const [label, cls] = STATUS[item.status] ?? STATUS.scheduled;
    return h("div", { class: "duty-row" },
      h("div", { class: "duty-row-main" },
        h("b", null, h("span", { class: "num" }, fmtHM(item.alarm_at)), " ", item.type?.title ?? ""),
        h("span", { class: "muted" }, storePrefix(item.store_id) + (item.assignee_name || t("(삭제된 계정)"))),
        h("span", { class: "duty-badges" },
          h("span", { class: "badge " + cls }, tx("당번상태", label)),
          item.type && isSafety(item.type) && h("span", { class: "badge bad" }, t("⚠ 안전 업무")),
          !item.push_on && item.status !== "done" && h("span", { class: "badge warn" }, t("알림 꺼짐")))),
      item.can_cancel && h("button", { class: "btn ghost slim duty-cancel", onclick: () => unassign(item) }, t("당번 취소")));
  }

  function daySection(date) {
    const items = board.items.filter((i) => i.duty_date === date);
    const past = date < board.today;
    return h("section", { class: "duty-day" },
      h("div", { class: "duty-day-head" },
        h("h2", null, labelMD(date), date === board.today ? h("span", { class: "badge info" }, t("오늘")) : null),
        !past && h("button", { class: "linkbtn", disabled: sending, "aria-label": `${labelMD(date)} ${t("당번 지정")}`, onclick: () => assign(date) }, t("+ 지정"))),
      items.length ? h("div", { class: "rowlist" }, items.map(boardRow)) : h("p", { class: "muted duty-empty" }, t("지정한 당번이 없어요")));
  }

  function typeRow(x) {
    return h("div", { class: "duty-row" },
      h("div", { class: "duty-row-main" },
        h("b", null, h("span", { class: "num" }, x.alarm_time), " ", x.title),
        h("span", { class: "muted" }, storePrefix(x.store_id) + t("완료 기한 {d}", { d: doneLabel(x.done_within_min) })),
        h("span", { class: "duty-badges" },
          !x.active && h("span", { class: "badge" }, t("사용 안 함")),
          isSafety(x) && h("span", { class: "badge bad" }, t("⚠ 안전 업무")),
          x.tr_state === "failed" && h("span", { class: "badge warn" }, t("번역 없음")))),
      x.can_edit && h("button", { class: "btn ghost slim duty-cancel", onclick: () => editType(x) }, t("수정")));
  }

  function view() {
    const dates = Array.from({ length: DAYS }, (_, i) => addDays(from, i));
    return h("div", { class: "page duty-page" },
      opts.onBack && h("button", { class: "linkbtn back", onclick: opts.onBack }, t("← 목록")),
      h("h1", null, tx("당번", "당번")),
      err && h("div", { class: "banner" }, t("불러오기 실패: {msg}", { msg: t(err) }), h("button", { class: "linkbtn", onclick: load }, t("다시 시도"))),
      !board && !err && h("p", { class: "muted" }, t("불러오는 중…")),
      board && h("div", null,
        h("button", { class: "btn primary", disabled: sending, onclick: () => assign(from < board.today ? board.today : from) }, sending ? t("지정하는 중…") : t("+ 당번 지정")),
        h("div", { class: "duty-nav" },
          h("button", { class: "btn ghost slim", onclick: () => { from = addDays(from, -DAYS); load(); } }, t("‹ 이전")),
          h("button", { class: "linkbtn", onclick: () => { from = todayKST(); load(); } }, `${labelMD(from)} ~ ${labelMD(addDays(from, DAYS - 1))}`),
          h("button", { class: "btn ghost slim", onclick: () => { from = addDays(from, DAYS); load(); } }, t("다음 ›"))),
        dates.map(daySection),
        h("section", { class: "sec" },
          h("h2", { class: "sec-title" }, t("당번 종류")),
          types.length ? h("div", { class: "rowlist" }, types.map(typeRow)) : h("p", { class: "muted" }, t("아직 당번 종류가 없어요")),
          creatable().length > 0 && h("button", { class: "btn ghost", onclick: () => editType(null) }, t("+ 당번 종류")))));
  }

  draw();
  await load();
}
