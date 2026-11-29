// 직원 화면의 "내 당번" 카드: 당번 알림을 받은 사람이 [확인]하고, 일을 마치면 [완료]한다.
// 보여 줄 당번이 없거나 불러오지 못하면(서버에 당번 기능이 아직 없을 때 포함) 아무것도 그리지 않는다(높이 0, 토스트 없음, 콘솔에는 코드만).
// 사용: mountMyDuty(자리 요소, profile) — 직원·매니저·중간관리자의 첫 화면(main.js tabbedHome). 대표·부대표·회장은 당번 대상이 아니라 마운트하지 않는다.
// 알림을 눌러 앱으로 돌아오면(화면이 다시 보이면) 새로 읽는다. 자리 요소가 화면에서 사라지면(로그아웃·다시 그리기) 스스로 멈춘다.
import { api } from "../lib/api.js";
import { h, toast, modal } from "../lib/ui.js";
import { labelMD, fmtHM, addDays } from "../lib/kst.js";
import { t, tx } from "../lib/i18n.js";
import { pickTr, trNote, flip } from "../lib/tr.js";

const NOT_ASSIGNABLE = ["owner", "deputy", "chairman"];
const REFRESH_MS = 60000;

export function mountMyDuty(host, profile) {
  if (!host || !profile || NOT_ASSIGNABLE.includes(profile.role)) return;
  let data = null, shown = "", loading = false;
  const busy = new Set();      // 처리 중인 당번 id (두 번 눌리지 않게)
  const orig = new Set();      // 한국어 원문으로 보는 당번 종류 id

  async function load(force = false) {
    if (loading) return;
    loading = true;
    try {
      const next = await api.dutyMine();
      // 바뀐 것이 없으면 다시 그리지 않는다(누르려던 단추가 사라지지 않게)
      const key = JSON.stringify(next);
      data = next;
      if (force || key !== shown) { shown = key; draw(); }
    } catch (e) {
      console.warn("[당번] 불러오지 못했어요:", e?.code ?? "");
    } finally { loading = false; }
  }

  async function ack(item) {
    if (busy.has(item.id)) return;
    busy.add(item.id); draw();
    try { await api.dutyAck(item.id); toast(t("확인했어요. 일을 마치면 [완료]를 눌러 주세요"), 3000); }
    catch (e) { toast(e.message, 4000); }
    busy.delete(item.id);
    await load(true);
  }

  async function done(item, title) {
    if (busy.has(item.id)) return;
    // 완료는 되돌릴 수 없어서 한 번 더 묻는다
    if (!(await modal(t("완료로 기록할까요?"), h("p", null, title), tx("당번", "완료"), t("돌아가기")))) return;
    busy.add(item.id); draw();
    try { await api.dutyDone(item.id); toast(t("완료로 기록했어요"), 2000); }
    catch (e) { toast(e.message, 4000); }
    busy.delete(item.id);
    await load(true);
  }

  const dayLabel = (d) => (d === data.today ? t("오늘") : d === addDays(data.today, 1) ? t("내일") : labelMD(d));

  function itemView(item) {
    const ty = item.type ?? { id: "", title: "", memo: "" };
    const v = pickTr(ty, ["title", "memo"], orig);
    const time = fmtHM(item.alarm_at);
    const off = busy.has(item.id);
    const waiting = !item.done_at && !item.acked_at && !item.can_ack; // 알림 시각 전
    return h("div", { class: "duty-me-item" + (item.can_ack ? " now" : "") },
      h("div", { class: "duty-me-line" },
        h("span", { class: "num duty-me-when" }, `${dayLabel(item.duty_date)} ${time}`),
        h("b", { lang: v.lang }, v.values.title)),
      v.values.memo ? h("p", { class: "duty-me-memo", lang: v.lang }, v.values.memo) : null,
      trNote(ty, v, () => { flip(orig, ty.id); draw(); }),
      item.done_at ? h("p", { class: "ok-text duty-me-state" }, "✓ " + t("완료했어요"))
        : item.acked_at ? h("p", { class: "duty-me-state" }, t("확인했어요. 일을 마치면 [완료]를 눌러 주세요"))
        : waiting ? h("p", { class: "muted duty-me-state" }, t("{time}에 알림이 와요", { time: `${dayLabel(item.duty_date)} ${time}` }))
        : null,
      item.can_ack ? h("button", { class: "btn primary slim", disabled: off, onclick: () => ack(item) }, tx("당번", "확인"))
        : item.can_done ? h("button", { class: "btn " + (item.acked_at ? "primary" : "ghost") + " slim", disabled: off, onclick: () => done(item, v.values.title) }, item.acked_at ? tx("당번", "완료") : t("미리 완료"))
        : null);
  }

  function draw() {
    const items = data?.items ?? [];
    if (!items.length) { host.replaceChildren(); return; }
    const y = scrollY;
    host.replaceChildren(h("div", { class: "card duty-me" },
      h("b", null, h("span", { "aria-hidden": "true" }, "🧹 "), t("내 당번")),
      items.map(itemView)));
    scrollTo(0, y);
  }

  host.classList.add("duty-me-host");
  const onVisible = () => { if (!host.isConnected) stop(); else if (document.visibilityState === "visible") load(); };
  const timer = setInterval(onVisible, REFRESH_MS);
  const stop = () => { clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  document.addEventListener("visibilitychange", onVisible);
  load(true);
}
