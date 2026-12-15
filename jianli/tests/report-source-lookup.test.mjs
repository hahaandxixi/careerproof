import assert from "node:assert/strict";
import test from "node:test";
import { answerFromSources, searchReportSources } from "../src/lib/report-source-lookup.ts";
import { answerAssistant } from "../src/lib/bubble-assistant.ts";

const project = { id: "v1", kind: "project", title: "订单", versionNumber: 1, materialRole: "reference" };
function source(path, content, material = project) {
  return { material, file: { id: path, relativePath: path, projectVersionId: material.id, content }, lines: content.split("\n") };
}
const code = source("tests/test_orders.py", [
  "def test_duplicate_order():", "    assert post().status_code == 201", "    assert post().status_code == 409",
  "", "def test_invalid_order():", "    assert post().status_code == 422",
].join("\n"));
const cases = source("用例.md", "| 重复提交 | 同一订单连续提交 | 第一次 201，再次 409 |\n| 无效输入 | 负数 | 422 |");
const log = source("pytest.txt", "tests/test_orders.py::test_duplicate_order PASSED [ 50%]\ntests/test_orders.py::test_invalid_order FAILED [100%]");
const lookup = (q, sources = [code, cases, log]) => answerFromSources(q, "r", sources);
const lines = (reply) => reply.actions.map(a => new URL(a.href, "http://localhost").searchParams.get("lineStart"));
for (const q of ["重复订单为什么返回 409", "同一个订单提交两次，哪段代码拦的，实际跑过吗？"]) {
  test(q, async () => {
    const reply = await answerAssistant(q, { pathname: "/reports/r", role: "student",
      readReport: async () => ({ materials: [project] }),
      searchSources: async (question, id, materials) => {
        assert.equal(id, "r"); assert.deepEqual(materials, [project]); return lookup(question);
      },
    });
    assert.deepEqual(lines(reply), ["3", "1", "1"]);
    assert.match(reply.text, /第三方参考材料/);
    assert.match(reply.text, /duplicate_order PASSED/);
    assert(reply.actions.every(a => a.openSource && a.href.includes("/project/v1?reportId=r")));
  });
}
test("different status and actual failed run", () => {
  const reply = lookup("无效输入为什么返回422？");
  assert.deepEqual(lines(reply), ["6", "2", "2"]); assert.match(reply.text, /invalid_order FAILED/);
  assert.doesNotMatch(reply.text, /PASSED/);
});
test("results must belong to same selected version, file and named test", () => {
  const other = { ...project, id: "v9", versionNumber: 9 };
  const wrongFiles = [source("pytest.log", "tests/test_orders.py::test_duplicate_order PASSED", other),
    source("pytest.log", "other/test_orders.py::test_duplicate_order PASSED\ntests/test_orders.py::test_other PASSED")];
  const reply = lookup("重复订单为什么返回 409", [code, cases, ...wrongFiles]);
  assert(reply.actions.every(a => !a.label.includes("运行记录")));
  assert.match(reply.text, /没有找到.*运行记录/);
});
test("unrelated topics and ambiguous tests do not receive definite explanations", () => {
  assert(!lookup("支付扣款为什么返回409").actions?.length);
  assert(!lookup("木星企鹅为什么会飞").actions?.length);
  const copy = source("else/test_orders.py", code.file.content);
  assert.match(lookup("重复订单为什么返回409", [code, copy, cases]).text, /多个可能/);
});
test("an unrelated project mentioning the topic cannot lend its topic to a test", () => {
  const notes = source("other.md", "支付扣款记录的保留时间为七天。", { ...project, id: "v2", title: "其他项目" });
  for (const question of ["支付扣款为什么返回409", "重复扣款为什么会失败"]) {
    const reply = lookup(question, [code, cases, log, notes]);
    assert(!reply.actions?.some(a => /断言代码|运行记录/.test(a.label)));
    assert.doesNotMatch(reply.text, /PASSED/);
  }
});
test("project-source reader is not available from enterprise or another page", async () => {
  for (const [pathname, role] of [["/reports/r", "enterprise"], ["/applications", "student"]]) {
    await answerAssistant("重复订单为什么返回409", { pathname, role, previousReportId:"r",
      readReport: () => assert.fail("unexpected material read"),
      searchSources: () => assert.fail("unexpected project lookup"),
    });
  }
});
test("reader uses frozen versions and rejects cross-version file content", async () => {
  const calls = [];
  const reader = {
    async listProjectFiles(id) {
      calls.push(id);
      return [{ id: "f", relativePath: "test_a.py", sizeBytes: 12 }];
    },
    async getProjectFile() { return { id: "f", projectVersionId: "other-version", relativePath: "test_a.py", content: "" }; },
  };
  await assert.rejects(searchReportSources("where?", "r", [{...project, kind:"resume"}, project], reader), /版本与原文不一致/);
  assert.deepEqual(calls, ["v1"]);
});
test("large project search bounds file reads and explicitly reports coverage", async () => {
  let count = 0;
  const files = Array.from({length: 55}, (_,i) => ({id: String(i), relativePath: i===54 ? "test_orders.py" : `misc/${i}.py`, sizeBytes: 100}));
  const reply = await searchReportSources("重复订单为什么返回409", "r", [project], {
    async listProjectFiles(){return files;},
    async getProjectFile(id){count++;return {...files[Number(id)], projectVersionId:"v1",content:id==="54"?code.file.content:""};},
  });
  assert.equal(count,40); assert.match(reply.text,/40\/55/); assert.match(reply.text,/409/);
});
