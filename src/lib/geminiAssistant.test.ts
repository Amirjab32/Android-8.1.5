import test from "node:test";
import assert from "node:assert/strict";
import {
  AI_PATCH_REF_MAP_KEY,
  AI_PATCH_REF_TTL_MS,
  applyExternalAiPatch,
  buildExternalAiBriefing,
  extractAllPatchJsonCandidates,
  formatHabitCurrentShamsiMonthLine,
  getPersistedPatchRefMap,
  mergeExternalAiPatches,
  parseExternalAiPatch,
  savePersistedPatchRefEntries,
} from "./geminiAssistant";
import {
  HabitGroupStore,
  HabitStore,
  MotivationStore,
  NoteFolderStore,
  NoteStore,
  PlannerPresetStore,
  PlannerStore,
  RecurringActivityStore,
  TaskStore,
  TimelineEntryStore,
  TopicStore,
  getDeletedItems,
} from "./store";
import { addDays, getGregorianToday, gregorianToJalali, jalaliToGregorian } from "./shamsi";

function createMockLocalStorage() {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

function resetStorage() {
  const mockStorage = createMockLocalStorage();
  (globalThis as any).localStorage = mockStorage;
  return mockStorage;
}

test("extractAllPatchJsonCandidates and mergeExternalAiPatches handle multi-block and raw JSON outputs", () => {
  resetStorage();
  const today = getGregorianToday();
  const tomorrow = addDays(today, 1);

  const rawText = [
    "این هم بخش اول پچ شما:",
    "```json",
    JSON.stringify({
      format: "focusflow_patch_v2",
      summary: "بخش اول: ساخت تسک",
      create_tasks: [
        { client_ref: "math_1", title: "مرور حد و پیوستگی", priority: "high", scheduled_date: today },
      ],
      update_planner: [
        {
          date: today,
          slots: [
            { entryId: "slot-1", time_slot: "08:00 - 09:30", plan_main: "90", plan_rest: "15", subject: "قدیمی" },
          ],
        },
      ],
    }),
    "```",
    "و بخش دوم بدون فنس:",
    JSON.stringify({
      format: "focusflow_patch_v2",
      summary: "بخش دوم: پلنر و انگیزه",
      update_planner: [
        {
          date: today,
          slots: [
            {
              entryId: "slot-1",
              time_slot: "08:00 - 09:30",
              plan_main: "90",
              plan_rest: "15",
              subject: "به‌روزرسانی‌شده",
              task_id: "@ref:math_1",
            },
            {
              time_slot: "10:00 - 11:30",
              plan_main: "90",
              plan_rest: "15",
              subject: "فیزیک",
            },
          ],
        },
        {
          date: tomorrow,
          slots: [{ time_slot: "08:00 - 09:30", plan_main: "90", plan_rest: "15", subject: "فردا" }],
        },
      ],
      update_motivation: {
        add_memories: [
          { title: "قول جدید", description: "شروع به موقع" },
          { title: "قول جدید", description: "شروع به موقع" },
        ],
      },
    }),
  ].join("\n\n");

  const candidates = extractAllPatchJsonCandidates(rawText);
  assert.equal(candidates.length, 2);

  const merged = mergeExternalAiPatches(candidates);
  assert.equal(merged.format, "focusflow_patch_v2");
  assert.equal(merged.create_tasks.length, 1);
  assert.equal(merged.update_planner.length, 2);
  // slot-1 should be replaced rather than duplicated
  assert.equal(merged.update_planner[0].slots.length, 2);
  assert.equal(merged.update_planner[0].slots[0].subject, "به‌روزرسانی‌شده");
  assert.equal(merged.update_planner[0].slots[0].task_id, "@ref:math_1");
  // duplicate add_memories should be deduplicated
  assert.equal(merged.update_motivation.add_memories.length, 1);
});

test("create_tasks resolves activity_name case-insensitively and client_ref works both inline and across separate patch applies with TTL", async () => {
  resetStorage();
  const today = getGregorianToday();
  const tomorrow = addDays(today, 1);

  const act = RecurringActivityStore.create({ name: "Math Study", color: "#6366f1" });

  // Part 1 applied separately
  const part1Parsed = parseExternalAiPatch(
    JSON.stringify({
      format: "focusflow_patch_v2",
      create_tasks: [
        {
          client_ref: "ref_part1",
          title: "حل تست مشتق",
          priority: "high",
          scheduled_date: today,
          tags: ["#ریاضی", "تست"],
          activity_name: "math study",
          description: "[ ] سری اول\n[x] مرور فرمول",
        },
      ],
    })
  );
  assert.equal(part1Parsed.ok, true);
  assert.equal(part1Parsed.preview.createTasks[0].resolvedActivityId, act.id);

  const apply1 = await applyExternalAiPatch(part1Parsed.patch!);
  assert.equal(apply1.tasksCreated, 1);
  const createdTaskId = apply1.createdTaskRefMap?.ref_part1;
  assert.ok(createdTaskId);

  const createdTask = TaskStore.list().find((t) => t.id === createdTaskId);
  assert.ok(createdTask);
  assert.equal(createdTask.activity_id, act.id);
  assert.deepEqual(createdTask.tags, ["ریاضی", "تست"]);

  // Verify persisted ref map in localStorage works for Part 2 applied later
  const persisted = getPersistedPatchRefMap();
  assert.equal(persisted.ref_part1, createdTaskId);

  const part2Parsed = parseExternalAiPatch(
    JSON.stringify({
      format: "focusflow_patch_v2",
      update_planner: [
        {
          date: tomorrow,
          slots: [
            {
              time_slot: "08:00 - 09:30",
              plan_main: "90",
              plan_rest: "15",
              subject: "مشتق",
              task_id: "@ref:ref_part1",
            },
          ],
        },
      ],
    })
  );
  assert.equal(part2Parsed.ok, true);
  assert.equal(part2Parsed.preview.plannerDays[0].slotRefResolutions?.[0]?.found, true);
  assert.equal(part2Parsed.preview.plannerDays[0].slotRefResolutions?.[0]?.resolvedTitle, "حل تست مشتق");

  const apply2 = await applyExternalAiPatch(part2Parsed.patch!);
  assert.equal(apply2.plannerSlotsUpdated, 1);
  const tomorrowSlots = PlannerStore.listByDate(tomorrow);
  assert.ok(tomorrowSlots.some((s) => s.task_id === createdTaskId && s.subject === "مشتق"));

  // Test TTL pruning
  const now = Date.now();
  savePersistedPatchRefEntries({ temp_ref: "task_123" }, now);
  assert.equal(getPersistedPatchRefMap(now + AI_PATCH_REF_TTL_MS - 1000).temp_ref, "task_123");
  assert.equal(getPersistedPatchRefMap(now + AI_PATCH_REF_TTL_MS + 1000).temp_ref, undefined);
  assert.ok(localStorage.getItem(AI_PATCH_REF_MAP_KEY) === null);
});

test("Strict opt-in delete protection for delete_tasks, manage_habits (system habit lock), manage_srs, and update_motivation", async () => {
  resetStorage();
  const today = getGregorianToday();

  const t1 = TaskStore.create({
    title: "تسک قابل حذف",
    priority: "medium",
    status: "todo",
    kanban_column: "todo",
    elapsed_seconds: 0,
    timer_started_at: null,
    timeline_slot: null,
    timeline_date: null,
    intervals: [],
    activity_id: null,
  });
  const t2 = TaskStore.create({
    title: "تسک محافظت‌شده",
    priority: "low",
    status: "todo",
    kanban_column: "todo",
    elapsed_seconds: 0,
    timer_started_at: null,
    timeline_slot: null,
    timeline_date: null,
    intervals: [],
    activity_id: null,
  });

  // Ensure system habit exists
  const habits = HabitStore.list();
  const sysHabit = habits.find((h) => h.id === "system-habit-stay-in-study");
  assert.ok(sysHabit);
  const customHabit = HabitStore.create({
    name: "عادت تستی",
    color: "#10b981",
    completed_dates: [],
  });

  const topic = TopicStore.create({
    title: "مبحث آزمون",
    last_reviewed_date: today,
    next_review_date: addDays(today, 2),
    current_interval: 1,
    review_count: 0,
    total_stages: 4,
  });

  const motMem = MotivationStore.addMemory("خاطره تستی", "توضیح");

  const parsed = parseExternalAiPatch(
    JSON.stringify({
      format: "focusflow_patch_v2",
      delete_tasks: [
        { taskId: t1.id, reason: "تکراری" },
        { taskId: t2.id, reason: "لغو" },
      ],
      manage_habits: [
        { op: "delete", habitId: "system-habit-stay-in-study" },
        { op: "delete", habitId: customHabit.id },
      ],
      manage_srs: [{ op: "delete", topicId: topic.id }],
      update_motivation: {
        konkur_date: "2027-07-01",
        delete_memory_ids: [motMem.id],
      },
    })
  );
  assert.equal(parsed.ok, true);
  // System habit delete must be marked invalid & protected
  const sysPreview = parsed.preview.manageHabits.find(
    (h) => h.item.habitId === "system-habit-stay-in-study"
  );
  assert.equal(sysPreview?.isSystemProtected, true);
  assert.equal(sysPreview?.valid, false);

  // Apply WITHOUT opt-in flags -> zero deletions must happen, only konkur_date updates
  const safeApply = await applyExternalAiPatch(parsed.patch!);
  assert.equal(safeApply.tasksDeleted, 0);
  assert.equal(safeApply.habitsChanged, 0);
  assert.equal(safeApply.srsChanged, 0);
  assert.equal(TaskStore.list().length, 2);
  assert.equal(HabitStore.list().some((h) => h.id === customHabit.id), true);
  assert.equal(TopicStore.list().length, 1);
  assert.equal(MotivationStore.getMemories().some((m) => m.id === motMem.id), true);
  assert.equal(MotivationStore.getKonkurDate(), "2027-07-01");

  // Apply WITH explicit opt-in & specific IDs (only t1, customHabit, topic, motMem)
  const confirmedApply = await applyExternalAiPatch(parsed.patch!, {
    deleteTasks: true,
    selectedDeleteTaskIds: [t1.id],
    allowHabitDeletes: true,
    selectedDeleteHabitIds: ["system-habit-stay-in-study", customHabit.id],
    allowSrsDeletes: true,
    selectedDeleteTopicIds: [topic.id],
    allowMotivationMemoryDeletes: true,
    selectedDeleteMemoryIds: [motMem.id],
  });
  assert.equal(confirmedApply.tasksDeleted, 1);
  assert.equal(confirmedApply.habitsChanged, 1);
  assert.equal(confirmedApply.srsChanged, 1);
  assert.equal(TaskStore.list().some((t) => t.id === t1.id), false);
  assert.equal(TaskStore.list().some((t) => t.id === t2.id), true);
  assert.equal(HabitStore.list().some((h) => h.id === "system-habit-stay-in-study"), true);
  assert.equal(HabitStore.list().some((h) => h.id === customHabit.id), false);
  assert.equal(TopicStore.list().length, 0);
  assert.equal(MotivationStore.getMemories().some((m) => m.id === motMem.id), false);
  // Verify tombstone recorded for t1
  assert.ok(getDeletedItems().focusflow_tasks?.some((rec) => rec.id === t1.id));
});

test("update_planner_preset updates/activates preset and refreshes untouched future tpl_* days while preserving custom/actual days", async () => {
  resetStorage();
  const today = getGregorianToday();
  const tomorrow = addDays(today, 1);
  const dayAfter = addDays(today, 2);

  // Create initial preset and activate it
  const initialPreset = PlannerPresetStore.save("الگوی اولیه", [
    {
      time_slot: "08:00 - 09:00",
      is_checked: false,
      plan_main: "60",
      plan_rest: "10",
      actual_main: "",
      actual_rest: "",
      subject: "قدیمی",
      order: 0,
    },
  ]);
  PlannerPresetStore.setActivePreset(initialPreset.id);

  // Populate untouched tomorrow tpl_* entries and a custom-applied dayAfter entry
  const tomorrowInitial = PlannerStore.listByDate(tomorrow);
  assert.equal(tomorrowInitial[0].subject, "قدیمی");

  localStorage.setItem(`focusflow_custom_applied_${dayAfter}`, "1");
  PlannerStore.create(dayAfter, {
    time_slot: "10:00 - 11:00",
    plan_main: "45",
    plan_rest: "15",
    subject: "برنامه اختصاصی",
  });

  // Apply update_planner_preset (update_active)
  const patchRes = parseExternalAiPatch(
    JSON.stringify({
      format: "focusflow_patch_v2",
      update_planner_preset: {
        mode: "update_active",
        name: "الگوی جدید پاییز",
        activate: true,
        slots: [
          { time_slot: "07:30 - 09:00", plan_main: "90", plan_rest: "15", subject: "ریاضی صبح" },
          { time_slot: "09:15 - 10:45", plan_main: "90", plan_rest: "15", subject: "فیزیک" },
        ],
      },
    })
  );
  assert.equal(patchRes.ok, true);
  assert.equal(patchRes.preview.plannerPreset?.currentPresetComparison?.name, "الگوی اولیه");
  assert.equal(patchRes.preview.plannerPreset?.totalPlanMainMinutes, 180);

  const applied = await applyExternalAiPatch(patchRes.patch!);
  assert.equal(applied.plannerPresetUpdated, true);

  const updatedPreset = PlannerPresetStore.list().find((p) => p.id === initialPreset.id);
  assert.equal(updatedPreset?.name, "الگوی جدید پاییز");
  assert.equal(updatedPreset?.slots.length, 2);

  // Untouched tomorrow must now regenerate from the updated preset
  const tomorrowRefreshed = PlannerStore.listByDate(tomorrow);
  assert.equal(tomorrowRefreshed.length, 2);
  assert.equal(tomorrowRefreshed[0].subject, "ریاضی صبح");
  assert.equal(tomorrowRefreshed[1].subject, "فیزیک");

  // Custom dayAfter must remain untouched
  const dayAfterPreserved = PlannerStore.listByDate(dayAfter);
  assert.equal(dayAfterPreserved.length, 1);
  assert.equal(dayAfterPreserved[0].subject, "برنامه اختصاصی");
});

test("formatHabitCurrentShamsiMonthLine and buildExternalAiBriefing include Shamsi matrix, 15 timeline items, all open tasks with subtask timings, 3-day planner, presets, folders, activities, SRS, and v2 contract", () => {
  resetStorage();
  const today = getGregorianToday();
  const [ty, tm, td] = today.split("-").map(Number);
  const [jy, jm, jd] = gregorianToJalali(ty, tm, td);
  const day1Greg = jalaliToGregorian(jy, jm, 1);

  const group = HabitGroupStore.create({ name: "مطالعه", color: "#6366f1" });
  const habit = HabitStore.create({
    name: "تست روزانه",
    color: "#6366f1",
    completed_dates: [day1Greg],
    group_id: group.id,
    is_pinned: true,
  });

  const habitLine = formatHabitCurrentShamsiMonthLine(habit, new Map([[group.id, group.name]]), today);
  assert.ok(habitLine.includes(`habitId=${habit.id}`));
  assert.ok(habitLine.includes("group=مطالعه"));
  assert.ok(habitLine.includes("pinned=true"));
  assert.ok(habitLine.includes("01✓"));
  if (jd >= 2) {
    assert.ok(habitLine.includes("02✗"));
  }
  assert.ok(habitLine.includes(`ماهانه: 1/${jd}`));

  // Seed 18 timeline entries (briefing should keep latest 15)
  const act = RecurringActivityStore.create({ name: "زبان", color: "#10b981" });
  for (let i = 1; i <= 18; i++) {
    TimelineEntryStore.create({
      date: today,
      from_time: `${String(Math.floor(i / 2) + 8).padStart(2, "0")}:${i % 2 === 0 ? "30" : "00"}`,
      to_time: `${String(Math.floor(i / 2) + 8).padStart(2, "0")}:${i % 2 === 0 ? "50" : "20"}`,
      slot_ids: [],
      activity_id: act.id,
      note: `تایم‌لاین شماره ${i}`,
      tags: [],
    });
  }

  // Seed 24 open tasks (first task has subtask with 22m timing; tasks 21-24 appear compactly)
  const tFirst = TaskStore.create({
    title: "تسک اول با زمان ساب‌تسک",
    priority: "high",
    scheduled_date: addDays(today, -1), // overdue so sorted first
    status: "todo",
    kanban_column: "todo",
    elapsed_seconds: 1320,
    timer_started_at: null,
    timeline_slot: null,
    timeline_date: null,
    intervals: [],
    activity_id: act.id,
    description: "[ ] خواندن فصل اول",
    subtask_timings: {
      "خواندن فصل اول": {
        text: "خواندن فصل اول",
        spent_seconds: 1320,
        completed: false,
        completed_at: null,
        mode: "active",
      },
    },
  });
  for (let i = 2; i <= 24; i++) {
    TaskStore.create({
      title: `تسک باز شماره ${i}`,
      priority: "medium",
      scheduled_date: addDays(today, i),
      status: "todo",
      kanban_column: "todo",
      elapsed_seconds: 0,
      timer_started_at: null,
      timeline_slot: null,
      timeline_date: null,
      intervals: [],
      activity_id: null,
    });
  }

  const folder = NoteFolderStore.create({ name: "فیزیک" });
  const note = NoteStore.create({
    title: "نکات دینامیک",
    content: "متن خلاصه",
    folder: folder.id,
    folder_id: folder.id,
    tags: [],
    is_pinned: true,
  });
  const srs = TopicStore.create({
    title: "الکتریسیته ساکن",
    last_reviewed_date: today,
    next_review_date: today,
    current_interval: 1,
    review_count: 1,
    total_stages: 4,
  });
  const mem = MotivationStore.addMemory("خاطره کنکور", "توضیح مهم");
  const preset = PlannerPresetStore.save("برنامه عادی", [
    {
      time_slot: "08:00 - 09:30",
      is_checked: false,
      plan_main: "90",
      plan_rest: "15",
      actual_main: "",
      actual_rest: "",
      subject: "دینامیک",
      order: 0,
    },
  ]);
  PlannerPresetStore.setActivePreset(preset.id);

  const briefing = buildExternalAiBriefing({ selectedNoteIds: [note.id], strictMode: true });
  assert.ok(briefing.includes("focusflow_patch_v2"));
  assert.ok(briefing.includes("@ref:<client_ref>"));
  assert.ok(briefing.includes("۱۵ فعالیت تایم‌لاین اخیر:"));
  assert.ok(briefing.includes("تایم‌لاین شماره 18"));
  assert.ok(!briefing.includes("تایم‌لاین شماره 1\n"));
  assert.ok(briefing.includes(`[memoryId=${mem.id}`));
  assert.ok(briefing.includes(`[taskId=${tFirst.id}`));
  assert.ok(briefing.includes("[ ] خواندن فصل اول (22د)"));
  assert.ok(briefing.includes("تسک باز شماره 24"));
  assert.ok(briefing.includes("پلنر امروز"));
  assert.ok(briefing.includes("پلنر فردا"));
  assert.ok(briefing.includes("پلنر پس‌فردا"));
  assert.ok(briefing.includes(`presetId=${preset.id}`));
  assert.ok(briefing.includes(`folderId=${folder.id}`));
  assert.ok(briefing.includes(`activityId=${act.id}`));
  assert.ok(briefing.includes(`topicId=${srs.id}`));
});

test("focusflow_patch_v1 backward compatibility and #tag normalization in bulk_reschedule_by_tags", async () => {
  resetStorage();
  const today = getGregorianToday();
  const nextWeek = addDays(today, 7);

  const mathTask = TaskStore.create({
    title: "تمرین ریاضی",
    priority: "medium",
    scheduled_date: today,
    tags: ["ریاضی"],
    status: "todo",
    kanban_column: "todo",
    elapsed_seconds: 0,
    timer_started_at: null,
    timeline_slot: null,
    timeline_date: null,
    intervals: [],
    activity_id: null,
  });

  const v1Patch = parseExternalAiPatch(
    JSON.stringify({
      format: "focusflow_patch_v1",
      summary: "پچ سازگار نسخه ۱",
      edit_tasks: [{ taskId: mathTask.id, priority: "high" }],
      bulk_reschedule_by_tags: [{ tags: ["#ریاضی"], newScheduledDate: nextWeek }],
    })
  );
  assert.equal(v1Patch.ok, true);
  assert.equal(v1Patch.patch?.format, "focusflow_patch_v1");
  assert.equal(v1Patch.preview.bulkReschedules[0].matchedTaskCount, 1);

  const applied = await applyExternalAiPatch(v1Patch.patch!);
  assert.equal(applied.tasksEdited, 1);
  assert.equal(applied.tasksRescheduled, 1);

  const updated = TaskStore.list().find((t) => t.id === mathTask.id);
  assert.equal(updated?.priority, "high");
  assert.equal(updated?.scheduled_date, nextWeek);
});
