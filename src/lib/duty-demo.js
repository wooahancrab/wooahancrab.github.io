// 데모 모드 당번 알림 (이 기기 localStorage 안에서만 동작, 서버 함수 duty 의 규칙을 단순화해 흉내 냄. 알림은 보내지 않는다)
// 서버와 같은 메서드·같은 반환 모양. 사람 이름은 api.js 의 데모 소속 자료(모두 가상)를 쓴다.
import { todayKST, addDays, kstIso } from "./kst.js";

const KEY = "woo_demo_duty";
const TOP = ["owner", "deputy", "chairman"];
const ASSIGNABLE = ["staff", "manager", "supervisor"];
// 데모 역할 → 데모 소속 자료의 사람
const ME = { owner: "owner", deputy: "fnb-deputy", chairman: "chairman", manager: "gj-m1", supervisor: "ck-sup", staff: "gj-s1" };
const SUPERVISES = { "gj-m1": ["gj-s1", "gj-s2"], "ck-sup": ["ck-s1"], "fnb-sup1": ["fnb-s1"] };
const PUSH_ON = new Set(["owner", "gj-m1", "gj-s1", "ck-s1"]); // 일부는 일부러 꺼 둔다("알림 꺼짐" 표시 확인용)

const err = (message, code = "error") => Object.assign(new Error(message), { code });
const load = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } };
const save = (s) => localStorage.setItem(KEY, JSON.stringify(s));
const alarmAt = (date, time) => kstIso(date, time);

function seed() {
  const today = todayKST(), now = new Date().toISOString();
  const type = (id, store_id, title, memo, alarm_time, extra) => ({ id, store_id, title, memo, alarm_time, done_within_min: 120, active: true, safety: false, tr_state: "auto", translated_at: now, title_vi: null, title_en: null, memo_vi: null, memo_en: null, ...extra });
  const types = [
    type("dt1", "demo-gejang", "오픈 준비", "홀 테이블과 수저 정리", "00:05", { title_vi: "Chuẩn bị mở cửa", memo_vi: "Dọn bàn và muỗng đũa ở sảnh", title_en: "Opening prep", memo_en: "Set up hall tables and cutlery" }),
    type("dt2", "demo-gejang", "마감 청소", "바닥 정리, 쓰레기 배출", "21:00", { title_vi: "Dọn vệ sinh đóng cửa", memo_vi: "Dọn sàn, đổ rác", title_en: "Closing cleanup", memo_en: "Clean floors, take out trash" }),
    type("dt3", "demo-ck", "작업대 락스 소독", "", "17:30", { safety: true, tr_state: "safety", translated_at: null }),
  ];
  let n = 0;
  const row = (type_id, store_id, duty_date, assignee_id, assigned_by) => ({ id: "da" + ++n, type_id, store_id, duty_date, assignee_id, assigned_by, alarm_at: alarmAt(duty_date, types.find((t) => t.id === type_id).alarm_time), acked_at: null, done_at: null, escalated_at: null, canceled_at: null });
  const rows = [
    row("dt1", "demo-gejang", today, "gj-s1", "gj-m1"),
    row("dt2", "demo-gejang", today, "gj-s2", "gj-m1"),
    row("dt2", "demo-gejang", addDays(today, 1), "gj-s1", "owner"),
    row("dt3", "demo-ck", today, "ck-s1", "owner"),
  ];
  return { seq: 100, types, rows };
}
const state = () => { let s = load(); if (!s) { s = seed(); save(s); } return s; };

function statusOf(r, ty, now) {
  if (r.done_at) return "done";
  const at = Date.parse(r.alarm_at);
  if (r.acked_at) return now >= at + (ty?.done_within_min ?? 120) * 60000 ? "overdue" : "acked";
  return now >= at ? "unacked" : "scheduled";
}

/** deps: { role(): 지금 데모 역할, people: 데모 소속 자료, findSafety(글): 안전 낱말 목록 } */
export function makeDutyDemo({ role, people, findSafety }) {
  const who = () => ({ role: role(), uid: ME[role()] ?? "gj-s1" });
  const person = (id) => people.find((p) => p.id === id);
  const manager = () => {
    const w = who();
    const isTop = TOP.includes(w.role), isLead = w.role === "manager" || w.role === "supervisor";
    if (!isTop && !isLead) throw err("권한이 없어요", "forbidden");
    return { ...w, isTop, isLead, staff: SUPERVISES[w.uid] ?? [], store: person(w.uid)?.store_id ?? null };
  };
  const own = (s, id) => {
    const r = s.rows.find((x) => x.id === id);
    if (!r) throw err("당번을 찾지 못했어요", "not_found");
    if (r.assignee_id !== who().uid) throw err("내 당번이 아니에요", "forbidden");
    if (r.canceled_at) throw err("취소된 당번이에요", "canceled");
    return r;
  };

  return {
    async dutyMine() {
      const s = state(), today = todayKST(), now = Date.now(), uid = who().uid;
      const items = s.rows.filter((r) => r.assignee_id === uid && !r.canceled_at && r.duty_date >= addDays(today, -1) && r.duty_date <= addDays(today, 7) && (r.duty_date >= today || !r.done_at))
        .sort((a, b) => a.alarm_at.localeCompare(b.alarm_at))
        .map((r) => {
          const ty = s.types.find((t) => t.id === r.type_id);
          return { id: r.id, duty_date: r.duty_date, alarm_at: r.alarm_at, acked_at: r.acked_at, done_at: r.done_at, type: { ...ty }, status: statusOf(r, ty, now), can_ack: !r.acked_at && !r.done_at && now >= Date.parse(r.alarm_at), can_done: !r.done_at && today >= r.duty_date };
        });
      return { today, items };
    },
    async dutyAck(id) {
      const s = state(), r = own(s, id);
      if (r.acked_at || r.done_at) return { ok: true, already: true };
      if (Date.now() < Date.parse(r.alarm_at)) throw err("알림 시각이 되면 확인할 수 있어요", "too_early");
      r.acked_at = new Date().toISOString(); save(s);
      return { ok: true };
    },
    async dutyDone(id) {
      const s = state(), r = own(s, id);
      if (r.done_at) throw err("이미 완료한 당번이에요", "already");
      if (todayKST() < r.duty_date) throw err("당번 날짜가 되면 완료할 수 있어요", "too_early");
      const now = new Date().toISOString();
      r.done_at = now; r.acked_at = r.acked_at ?? now; save(s);
      return { ok: true };
    },
    async dutyTypes(storeId) {
      const m = manager(), s = state();
      const mine = [m.store, ...m.staff.map((id) => person(id)?.store_id)];
      const types = s.types.filter((t) => (m.isTop ? !storeId || t.store_id === storeId : mine.includes(t.store_id)))
        .sort((a, b) => a.store_id.localeCompare(b.store_id) || a.alarm_time.localeCompare(b.alarm_time));
      return { types: types.map((t) => ({ ...t, can_edit: m.isTop || t.store_id === m.store })), create_stores: m.isTop ? null : [m.store].filter(Boolean) };
    },
    async dutySaveType(f) {
      const m = manager(), s = state();
      const old = f.id ? s.types.find((t) => t.id === f.id) : null;
      if (f.id && !old) throw err("당번 종류를 찾지 못했어요", "not_found");
      const storeId = old ? old.store_id : f.store_id;
      if (!storeId) throw err("사업장을 정해 주세요", "no_store");
      if (!m.isTop && storeId !== m.store) throw err("자기 사업장의 당번만 등록할 수 있어요", "forbidden");
      const title = String(f.title ?? old?.title ?? "").trim().slice(0, 60), memo = String(f.memo ?? old?.memo ?? "").trim().slice(0, 200);
      if (!title) throw err("당번 이름을 입력해 주세요", "bad_input");
      const alarm_time = String(f.alarm_time ?? old?.alarm_time ?? "");
      if (!/^([01]\d|2[0-3]):[0-5][05]$/.test(alarm_time)) throw err("알림 시각은 5분 단위로 정해 주세요", "bad_time");
      const done_within_min = f.done_within_min ?? old?.done_within_min ?? 120;
      const active = typeof f.active === "boolean" ? f.active : old ? old.active : true;
      const textSame = !!old && old.title === title && old.memo === memo;
      let safety = typeof f.safety === "boolean" ? f.safety : old?.safety === true;
      if (!safety && !(textSame && old.safety !== true)) {
        const words = f.safety_ack === true ? [] : findSafety(`${title}\n${memo}`);
        if (words.length) return { ok: false, code: "safety_suspect", words };
      }
      // 데모는 번역하지 않는다: 글이 바뀌면 번역을 비우고 한국어만 보인다
      const tr = safety ? { tr_state: "safety", translated_at: null, title_vi: null, title_en: null, memo_vi: null, memo_en: null }
        : textSame && !old.safety ? {} : { tr_state: "skipped", translated_at: null, title_vi: null, title_en: null, memo_vi: null, memo_en: null };
      const next = { store_id: storeId, title, memo, alarm_time, done_within_min, active, safety, ...tr };
      let moved = 0, kept = 0, canceled = 0;
      if (!old) {
        const id = "dt" + ++s.seq;
        s.types.push({ id, ...next }); save(s);
        return { ok: true, id, tr_state: next.tr_state, moved, kept, canceled };
      }
      const timeChanged = old.alarm_time !== alarm_time, turnedOff = old.active && !active, now = Date.now();
      Object.assign(old, next);
      if (timeChanged || turnedOff) {
        for (const r of s.rows.filter((x) => x.type_id === old.id && !x.canceled_at && !x.done_at && !x.acked_at && Date.parse(x.alarm_at) > now)) {
          if (turnedOff) { r.canceled_at = new Date().toISOString(); canceled++; continue; }
          const at = alarmAt(r.duty_date, alarm_time);
          if (Date.parse(at) <= now) kept++; else { r.alarm_at = at; moved++; }
        }
      }
      save(s);
      return { ok: true, id: old.id, tr_state: old.tr_state, moved, kept, canceled };
    },
    async dutyPeople(storeId) {
      const m = manager();
      const list = people.filter((p) => ASSIGNABLE.includes(p.role) && p.store_id && (!m.isLead || m.staff.includes(p.id)) && (!storeId || p.store_id === storeId))
        .sort((a, b) => a.display_name.localeCompare(b.display_name, "ko"))
        .map((p) => ({ user_id: p.id, display_name: p.display_name, role: p.role, job_title: p.job_title, store_id: p.store_id, push_on: PUSH_ON.has(p.id) }));
      return { people: list };
    },
    async dutyAssign({ type_id, date, assignee_ids }) {
      const m = manager(), s = state();
      const ty = s.types.find((t) => t.id === type_id);
      if (!ty) throw err("당번 종류를 찾지 못했어요", "not_found");
      if (!ty.active) throw err("사용하지 않는 당번 종류예요", "inactive");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) throw err("날짜를 골라 주세요", "bad_date");
      if (date > addDays(todayKST(), 366)) throw err("날짜가 너무 멀어요", "bad_date");
      const at = alarmAt(date, ty.alarm_time);
      if (Date.parse(at) <= Date.now()) throw err("이미 지난 시각에는 지정할 수 없어요", "past");
      const ids = [...new Set(assignee_ids ?? [])];
      if (!ids.length || ids.length > 20) throw err("당번을 골라 주세요", "bad_assignee");
      for (const id of ids) {
        if (person(id)?.store_id !== ty.store_id) throw err("이 사업장의 직원만 지정할 수 있어요", "bad_assignee");
        if (m.isLead && !m.staff.includes(id)) throw err("내 담당 직원만 지정할 수 있어요", "forbidden");
      }
      const created = [];
      let skipped = 0;
      for (const id of ids) {
        if (s.rows.some((r) => !r.canceled_at && r.type_id === ty.id && r.duty_date === date && r.assignee_id === id)) { skipped++; continue; }
        s.rows.push({ id: "da" + ++s.seq, type_id: ty.id, store_id: ty.store_id, duty_date: date, assignee_id: id, assigned_by: m.uid, alarm_at: at, acked_at: null, done_at: null, escalated_at: null, canceled_at: null });
        created.push(id);
      }
      save(s);
      return { ok: true, created: created.length, skipped, push_off: created.filter((id) => !PUSH_ON.has(id)) };
    },
    async dutyUnassign(id) {
      const m = manager(), s = state(), r = s.rows.find((x) => x.id === id);
      if (!r) throw err("당번을 찾지 못했어요", "not_found");
      if (m.isLead && r.assigned_by !== m.uid) throw err("내가 지정한 당번만 취소할 수 있어요", "forbidden");
      if (r.canceled_at) return { ok: true, already: true };
      if (r.done_at) throw err("완료한 당번은 취소할 수 없어요", "already");
      r.canceled_at = new Date().toISOString(); save(s);
      return { ok: true };
    },
    async dutyBoard(from, to, storeId) {
      const m = manager(), s = state(), now = Date.now();
      const items = s.rows.filter((r) => !r.canceled_at && r.duty_date >= from && r.duty_date <= to && (!storeId || r.store_id === storeId)
        && (m.isTop || r.assigned_by === m.uid || m.staff.includes(r.assignee_id)))
        .sort((a, b) => a.alarm_at.localeCompare(b.alarm_at))
        .map((r) => {
          const ty = s.types.find((t) => t.id === r.type_id);
          return { ...r, assignee_name: person(r.assignee_id)?.display_name ?? "", push_on: PUSH_ON.has(r.assignee_id), type: { ...ty }, status: statusOf(r, ty, now), can_cancel: !r.done_at && (m.isTop || r.assigned_by === m.uid) };
        });
      return { today: todayKST(), items };
    },
  };
}
