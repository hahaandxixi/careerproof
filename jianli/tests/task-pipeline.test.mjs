import test from "node:test";
import assert from "node:assert/strict";
import { buildTaskStages } from "../src/lib/task-pipeline.ts";

const labelsOf = task => buildTaskStages(task).map(stage => stage.label);
const statesOf = task => buildTaskStages(task).map(stage => stage.state);

test("each task type keeps its own ordered stage names", () => {
  assert.deepEqual(labelsOf({ taskType: "job_match", status: "pending", progress: 0 }),
    ["读取材料", "检索证据", "AI 证据核验", "生成报告"]);
  assert.deepEqual(labelsOf({ taskType: "resume_parse", status: "pending", progress: 0 }),
    ["读取简历", "提取与 OCR", "结构化切片"]);
  assert.deepEqual(labelsOf({ taskType: "project_scan", status: "pending", progress: 0 }),
    ["扫描文件", "解析源码单元", "建立检索索引"]);
  assert.deepEqual(labelsOf({ taskType: "career_plan", status: "pending", progress: 0 }),
    ["汇总材料", "岗位匹配", "生成职业规划"]);
});

test("an unknown or absent task type falls back to the generic pipeline", () => {
  const fallback = ["任务排队", "执行分析", "保存结果"];
  for (const taskType of [undefined, "", "unknown_task", "toString", "constructor"]) {
    assert.deepEqual(labelsOf({ taskType, status: "pending", progress: 0 }), fallback, String(taskType));
  }
});

test("a pending task claims no started stage", () => {
  assert.deepEqual(statesOf({ taskType: "job_match", status: "pending", progress: 0 }),
    ["pending", "pending", "pending", "pending"]);
  // A stale progress value does not turn a queued task into a running one.
  assert.deepEqual(statesOf({ taskType: "job_match", status: "pending", progress: 60 }),
    ["pending", "pending", "pending", "pending"]);
});

test("a running task marks finished stages done, the reported one current, the rest pending", () => {
  assert.deepEqual(statesOf({ taskType: "job_match", status: "running", progress: 0 }),
    ["current", "pending", "pending", "pending"]);
  assert.deepEqual(statesOf({ taskType: "job_match", status: "running", progress: 25 }),
    ["done", "current", "pending", "pending"]);
  assert.deepEqual(statesOf({ taskType: "job_match", status: "running", progress: 76 }),
    ["done", "done", "current", "pending"]);
  assert.deepEqual(statesOf({
    taskType: "job_match", status: "running", progress: 76,
    steps: [{ name: "模型证据分析", eventType: "tool.completed" }],
  }), ["done", "done", "done", "current"]);
  // The last stage stays current until the task itself reports completion.
  assert.deepEqual(statesOf({ taskType: "job_match", status: "running", progress: 100 }),
    ["done", "done", "done", "current"]);
});

test("a completed task marks every stage done regardless of the stored progress", () => {
  assert.deepEqual(statesOf({ taskType: "resume_parse", status: "completed", progress: 100 }),
    ["done", "done", "done"]);
  assert.deepEqual(statesOf({ taskType: "project_scan", status: "completed", progress: 40 }),
    ["done", "done", "done"]);
});

test("a failed task never blames stage 1 when progress reset to zero without recorded steps", () => {
  assert.deepEqual(statesOf({ taskType: "resume_parse", status: "failed", progress: 50 }),
    ["done", "failed", "pending"]);
  assert.deepEqual(statesOf({ taskType: "job_match", status: "failed", progress: 0 }),
    ["pending", "pending", "pending", "pending"]);
  assert.deepEqual(statesOf({ taskType: "job_match", status: "cancelled", progress: 75 }),
    ["done", "done", "failed", "pending"]);
});

test("out-of-range or missing progress cannot address a stage that does not exist", () => {
  const count = 4;
  for (const progress of [-20, -0.1, Number.NaN, Number.POSITIVE_INFINITY, 1000]) {
    const stages = buildTaskStages({ taskType: "job_match", status: "running", progress });
    assert.equal(stages.length, count);
    assert.equal(stages.filter(stage => stage.state === "current").length, 1, String(progress));
  }
  assert.equal(buildTaskStages({ taskType: "job_match", status: "running", progress: Number.NaN })[0].state, "current");
  assert.equal(buildTaskStages({ taskType: "job_match", status: "running", progress: 1000 })[3].state, "current");
});

test("stages expose only the display contract and keep stable unique keys", () => {
  const stages = buildTaskStages({ taskType: "job_match", status: "running", progress: 40, currentStep: "检索证据" });
  for (const stage of stages) assert.deepEqual(Object.keys(stage).sort(), ["key", "label", "state"]);
  assert.equal(new Set(stages.map(stage => stage.key)).size, stages.length);
  // currentStep is descriptive text, not a state input: the same progress decides the state.
  assert.deepEqual(statesOf({ taskType: "job_match", status: "running", progress: 40, currentStep: "任意文本" }),
    statesOf({ taskType: "job_match", status: "running", progress: 40 }));
});
