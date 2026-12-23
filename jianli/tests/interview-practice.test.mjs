import test from "node:test";
import assert from "node:assert/strict";
import {
  learnerText, practiceQuestion, practiceFeedbackPreview, practiceReviewRows, practiceStrength,
  PRACTICE_DRAFT_PREFIX, activePracticeView, canRetryFeedback, canSubmit, consentItems, draftKey, issueBasisId, locatePracticeAnswerQuote, locatePracticeOriginAnswerQuote, newClientToken, openTurn,
  feedbackStatusLabel, practiceIssueSources, practiceKnowledgeCaption, practiceStatusLabel, practiceTurnSources, selectedPracticeTurn, questionRetryNote, savedSubmission, summaryLine, tokenKey, turnLabel, turnNotice, visibleSummaryNextStep,
} from "../src/lib/interview-practice.ts";

test("practice views separate context without losing conditions or splitting multiple questions", () => {
  assert.deepEqual(practiceQuestion("只剩最后一个名额。你会如何防止超额报名？"), {
    context: "只剩最后一个名额。", prompt: "你会如何防止超额报名？",
  });
  for (const prompt of ["如果扣减成功、写入失败，怎样回滚？", "如何校验？怎样测试？", "版本为 1.5。订单处理异常。"]) {
    assert.deepEqual(practiceQuestion(prompt), { context: "", prompt });
  }
});

test("practice highlights skip literal answer echoes without rewriting advice or hiding a follow-up", () => {
  const answer = "先查订单号。我用 UNIQUE 防止重复预约。";
  const feedback = { covered: ["你提到“我用 UNIQUE 防止重复预约”。", "先查订单号。"], missing: [], inconsistent: [] };
  const before = structuredClone(feedback);
  const next = { kind: "follow_up", question: "那两个人同时提交时会怎样？" };
  assert.deepEqual(practiceFeedbackPreview(feedback, next, answer), {
    strength: "", nextLabel: "拓展练习", improvement: next.question,
  });
  assert.equal(practiceStrength([...feedback.covered, "你解释了如何处理冲突。"], answer), "你解释了如何处理冲突。");
  assert.equal(practiceStrength(["你说“先查订单号”，但也考虑到写入时的冲突。"], answer), "你说“先查订单号”，但也考虑到写入时的冲突。");
  assert.deepEqual(feedback, before);
});

test("feedback uses the recorded follow-up, prioritizes a conflict, and never invents a strength", () => {
  const feedback = { covered: ["学生解释了并发。另有一个例子。", "学生提出条件更新。"], missing: ["学生还未说明回滚。"],
    reviewSuggestion: "补充事务范围。说明回滚。", inconsistent: [] };
  const before = structuredClone(feedback);
  const next = { kind: "follow_up", question: "你提过事务。如果写入失败，如何回滚？" };
  assert.deepEqual(practiceFeedbackPreview(feedback, next), {
    strength: "你解释了并发。", nextLabel: "再想一步", improvement: "如果写入失败，如何回滚？",
  });
  assert.equal(practiceFeedbackPreview(feedback).improvement, "你还未说明回滚。");
  const conflict = { ...feedback, covered: [], inconsistent: ["需核对"], conflictDetails: [{ reason: "事务边界不一致。" }] };
  assert.deepEqual(practiceFeedbackPreview(conflict, next), {
    strength: "", nextLabel: "先核对这一点", improvement: "事务边界不一致。",
  });
  assert.equal(learnerText("学生表里有学生编号。学生指出了冲突。"), "学生表里有学生编号。你指出了冲突。");
  assert.deepEqual(feedback, before);
  const empty = { covered: [], missing: [], inconsistent: [], reviewSuggestion: "" };
  assert.equal(practiceFeedbackPreview({ ...feedback, missing: [] }, next).nextLabel, "拓展练习");
  assert.equal(practiceFeedbackPreview(empty).strength, "");
  assert.equal(practiceFeedbackPreview(empty).improvement, "");
});

test("feedback preview chooses an intact short point and keeps worked examples in the full text", () => {
  const feedback = {
    covered: [
      "两个请求同时读到剩余名额为 1，都通过检查并各写入一条报名，最后都把名额写成 0，导致两人占用同一个名额。",
      "同一用户连续点击两次可能写入两条记录。",
    ],
    missing: [], inconsistent: [],
    reviewSuggestion: "建议补充说明事务隔离级别与锁行为：例如在可重复读下，条件更新会加排他锁，唯一约束冲突时回滚可以恢复名额。",
  };
  assert.deepEqual(practiceFeedbackPreview(feedback), {
    strength: feedback.covered[1], nextLabel: "可以再补充", improvement: "建议补充说明事务隔离级别与锁行为。",
  });
  const next = { kind: "follow_up", question: "如果条件更新成功但写入失败，你怎么保证名额不丢失？请给出具体步骤。" };
  assert.equal(practiceFeedbackPreview(feedback, next).improvement, "如果条件更新成功但写入失败，你怎么保证名额不丢失？");
  assert.match(next.question, /请给出具体步骤/);
  assert.match(feedback.reviewSuggestion, /条件更新会加排他锁/);
});

test("practice source caption lists the stored version and section once and keeps a distinct source label", () => {
  const source = { sourceLabel: "PostgreSQL 16 文档：聚合函数", sourceVersion: "PostgreSQL 16", section: "函数与运算符 · 聚合函数" };
  assert.equal(practiceKnowledgeCaption(source), "PostgreSQL 16 · 函数与运算符 · 聚合函数");
  assert.equal(practiceKnowledgeCaption({ ...source, sourceLabel: "译注" }), "译注 · PostgreSQL 16 · 函数与运算符 · 聚合函数");
});

test("issue-specific basis stays with its original and follow-up rounds", () => {
  const conflict = id => ({answerQuote:"原话",reason:"说明",basisId:id});
  const issue = {origin:{issueId:"0:inconsistent:0",conflict:conflict("first")},turnIndex:1,conflict:conflict("second")};
  assert.equal(issueBasisId(issue,0),"first");
  assert.equal(issueBasisId(issue,1),"second");
  assert.equal(issueBasisId({...issue,answerQuote:"补答"},1),undefined);
  assert.equal(issueBasisId({...issue,answerQuote:"补答"},0),"first");
});
const evidence = (id, path = "version-1/test_pipeline.py") => ({
  citationId: id, filePath: path, lineStart: 3, lineEnd: 4, snippet: "assert True", provenance: "portfolio",
});
const turn = (turnIndex, state, kind = "first") => ({
  turnIndex, kind, question: `question ${turnIndex}`, focus: "", state, answerText: null,
  answeredAt: null, failureReason: null, citations: [], knowledge: [], feedback: null,
});
test("a summary answer quote locates exactly one verbatim passage in its own saved turn", () => {
  const quote = "先判断输入类型";
  const turns = [0, 1].map(turnIndex => ({ ...turn(turnIndex, "reviewed"), answerText: "我会" + quote + "。"}));
  for (const turnIndex of [0, 1]) {
    assert.deepEqual(locatePracticeAnswerQuote({ turnIndex, answerQuote: quote }, turns), { turnIndex, start: 2, text: quote });
  }
  const issue = { turnIndex: 1, answerQuote: quote, questionQuote: quote };
  for (const answerText of [null, "先判断 输入类型", quote + "，" + quote]) {
    assert.equal(locatePracticeAnswerQuote(issue, [turns[0], { ...turns[1], answerText }]), null);
  }
  for (const turnIndex of [null, undefined, 2]) {
    assert.equal(locatePracticeAnswerQuote({ ...issue, turnIndex }, turns), null);
  }
  for (const answerQuote of [undefined, null, "", "  "]) {
    assert.equal(locatePracticeAnswerQuote({ ...issue, answerQuote }, turns), null);
  }
  assert.equal(locatePracticeAnswerQuote({ turnIndex: 0, answerQuote: "aa" }, [{ ...turns[0], answerText: "aaa" }]), null);
});
test("only the current round's unresolved conflict can locate an incorrect answer", () => {
  const conflict = answerQuote => ({ answerQuote, reason: "计数口径有误", basisId: "sql-count" });
  const first = { ...turn(0, "feedback"), answerText: "COUNT 不统计任何行" };
  const second = { ...turn(1, "feedback", "follow_up"), answerText: "COUNT 不统计任何行，AVG 统计全部行" };
  const issue = { issueId: "1:inconsistent:0", kind: "inconsistent", turnIndex: 1, answerQuote: null,
    conflict: conflict("AVG 统计全部行"), origin: { issueId: "0:inconsistent:0", conflict: conflict(first.answerText) } };
  const turns = [first, second];
  const locate = patch => locatePracticeAnswerQuote({ ...issue, ...patch }, turns);
  assert.deepEqual(locate({}), { turnIndex: 1, start: second.answerText.indexOf("AVG"), text: "AVG 统计全部行" });
  assert.deepEqual(locate({ issueId: "0:inconsistent:0", turnIndex: 0, conflict: issue.origin.conflict }),
    { turnIndex: 0, start: 0, text: first.answerText });
  assert.equal(locate({ conflict: null }), null);
  assert.equal(locate({ kind: "missing" }), null);
  assert.equal(locate({ issueId: "0:inconsistent:0", conflict: issue.origin.conflict }), null);
  assert.equal(locatePracticeAnswerQuote(issue, [first, { ...second, answerText: second.answerText + second.answerText }]), null);
  // Resolved items retain their older conflict and issue ID, while turnIndex points to the new answer.
  const resolved = { issueId: "0:inconsistent:0", answerQuote: "统计全部行", conflict: issue.origin.conflict };
  assert.deepEqual(locate(resolved), { turnIndex: 1, start: second.answerText.indexOf("统计全部行"), text: "统计全部行" });
  assert.equal(locate({ ...resolved, answerQuote: "没有保存在本轮的补答" }), null);
});

test("a corrected issue locates its original conflict and correction in their own saved answers", () => {
  const original = "COUNT ignores NULL.";
  const correction = "COUNT includes all rows.";
  const conflict = { answerQuote: original, reason: "计数口径有误", basisId: "count-basis" };
  const issueId = "0:inconsistent:0";
  const origin = { issueId, text: conflict.reason, conflict, questionQuote: original };
  const issue = { issueId, kind: "inconsistent", origin, turnIndex: 1, conflict, answerQuote: correction };
  const first = { ...turn(0, "feedback"), question: original, answerText: "原话：" + original };
  const second = { ...turn(1, "feedback", "follow_up"), answerText: correction + " 我之前误说过：" + original };
  const turns = [first, second];

  assert.deepEqual(locatePracticeOriginAnswerQuote(issue, turns), { turnIndex: 0, start: 3, text: original });
  assert.deepEqual(locatePracticeAnswerQuote(issue, turns), { turnIndex: 1, start: 0, text: correction });
  assert.equal(locatePracticeAnswerQuote({ ...issue, answerQuote: null }, turns), null);
  for (const answerText of [null, "COUNT ignores  NULL.", original + " 再说一次：" + original]) {
    assert.equal(locatePracticeOriginAnswerQuote(issue, [{ ...first, answerText }, second]), null);
  }
  assert.equal(locatePracticeOriginAnswerQuote(issue, [second]), null);
  assert.equal(locatePracticeOriginAnswerQuote({ ...issue, origin: { ...origin, conflict: null } }, turns), null);
  assert.equal(locatePracticeOriginAnswerQuote({ ...issue, origin: { ...origin, issueId: ":inconsistent:0" } }, turns), null);
  assert.equal(locatePracticeOriginAnswerQuote({ ...issue, turnIndex: null }, turns), null);
  const sameRound = { ...issue, turnIndex: 0, answerQuote: null };
  assert.equal(locatePracticeOriginAnswerQuote(sameRound, turns), null);
  assert.deepEqual(locatePracticeAnswerQuote(sameRound, turns), { turnIndex: 0, start: 3, text: original });
});

const session = (overrides = {}) => ({
  id: "session-1", status: "in_progress", reportId: "report-1", requirementId: "req-1",
  requirementTitle: "编写可复现的 pytest 测试", skill: "pytest", jobTitle: "数据工程实习生",
  materials: [{ kind: "project", id: "version-1", title: "数据清洗脚本", versionNumber: 2, contentHash: "h" }],
  evidence: [evidence("R3-E1")], knowledge: [{ knowledgeId: "tech-pytest-assertion-specific", title: "断言要具体" }],
  consentAt: "2026-11-10T00:00:00Z", consentScope: "scope", currentTurn: 0, maxTurns: 2,
  summary: null, failureReason: null, createdAt: "", updatedAt: "", turns: [turn(0, "question")],
  ...overrides,
});

test("drafts and submit tokens are isolated per account and session", () => {
  assert.notEqual(draftKey("user-a", "session-1", 0), draftKey("user-b", "session-1", 0));
  assert.notEqual(draftKey("user-a", "session-1", 0), draftKey("user-a", "session-2", 0));
  assert.ok(draftKey("user-a", "session-1", 0).startsWith(PRACTICE_DRAFT_PREFIX));
  assert.notEqual(tokenKey("user-a", "session-1", 0), draftKey("user-a", "session-1", 0));
});

test("a fresh client token is unique and never a fixed constant", () => {
  const first = newClientToken();
  const second = newClientToken();
  assert.match(first, /^practice-/);
  assert.notEqual(first, second);
});

test("only the in-progress unanswered turn accepts a submission", () => {
  assert.equal(openTurn(session())?.turnIndex, 0);
  assert.equal(canSubmit(session(), openTurn(session())), true);
  assert.equal(canSubmit({ ...session(), knowledgeOutdated: true }, openTurn(session())), false);
  assert.equal(openTurn(session({ status: "completed" })), null);
  assert.equal(canSubmit(session(), turn(0, "feedback")), false);
  assert.equal(canSubmit(session(), turn(0, "answered")), false);
  assert.equal(canSubmit(session({ status: "draft" }), turn(0, "question")), false);
});

test("the consent list states the sent scope without exposing principles", () => {
  const items = consentItems(session());
  const joined = items.join("\n");
  assert.match(joined, /当前问题/);
  assert.match(joined, /你在本轮输入的回答/);
  assert.match(joined, /test_pipeline\.py/);
  assert.match(joined, /1 处/);
  assert.match(joined, /技术知识条目（1 条/);
  assert.doesNotMatch(joined, /参考要点|principle|答案/);
});

test("empty knowledge is omitted without losing the material or question scope", () => {
  const withFile = consentItems(session({ knowledge: [] })).join(" ");
  assert.match(withFile, /test_pipeline\.py/);
  assert.doesNotMatch(withFile, /技术知识条目|0 条/);
  const jobOnly = consentItems(session({ knowledge: [], evidence: [] })).join(" ");
  assert.match(jobOnly, /当前要求的岗位原文/);
  assert.doesNotMatch(jobOnly, /技术知识条目|0 条/);
});

test("failed turns keep the saved answer and never claim a finished critique", () => {
  assert.match(turnNotice(turn(0, "failed")), /点评未生成/);
  assert.match(turnNotice({ ...turn(0, "failed"), failureReason: "模型响应超时，回答已保存，可稍后重试" }), /超时/);
  const legacy = turn(0, "answered");
  const pending = { ...legacy, feedbackTask: { status: "pending" } };
  assert.match(turnNotice(legacy), /尚未生成/);
  assert.equal(canRetryFeedback(legacy), true);
  assert.match(turnNotice(pending), /等待点评/);
  assert.equal(canRetryFeedback(pending), false);
  assert.match(turnNotice({ ...pending, feedbackTask: { status: "running" } }), /正在生成点评/);
  assert.equal(turnNotice(turn(0, "feedback")), "");
});

test("a delayed response can only clear the exact saved submission", () => {
  const result = session({ turns: [{ ...turn(0, "answered"), answerText: "原回答" }] });
  assert.ok(savedSubmission(result, 0, "原回答"));
  assert.ok(!savedSubmission(result, 0, "后来编辑的回答"));
  assert.ok(!savedSubmission(result, 1, "原回答"));
});

test("labels distinguish the first question from a follow-up and the summary caveat", () => {
  assert.equal(turnLabel(turn(0, "question")), "第 1 问");
  assert.equal(turnLabel(turn(1, "question", "follow_up")), "追问");
  assert.equal(practiceStatusLabel("draft"), "等待确认发送范围");
  assert.equal(practiceStatusLabel("completed"), "练习已完成");
  assert.match(summaryLine({ answeredTurns: 2, covered: [], inconsistent: [], remaining: [], nextStep: "", note: "" }), /不改变报告判断/);
  assert.equal(summaryLine(null), "");
});

test("summary hides only a suggestion already visible in the current round", () => {
  const nextStep = "解释空金额处理，再补一条测试。";
  const summary = { nextStep, covered: ["校验 ID"], remaining: ["金额边界"], inconsistent: [] };
  const latest = { feedback: { reviewSuggestion: " 解释空金额处理，再补一条测试。 " } };
  const earlier = { feedback: { reviewSuggestion: "展示重复 ID 的更新逻辑。" } };
  assert.equal(visibleSummaryNextStep(summary, latest), "");
  assert.equal(visibleSummaryNextStep(summary, earlier), nextStep);
  assert.equal(visibleSummaryNextStep(summary, null), nextStep);
  assert.deepEqual(summary.remaining, ["金额边界"]);
});

test("a session that recorded consent but has no question offers a retry, not a blank page", () => {
  assert.equal(questionRetryNote(session()), "");
  assert.equal(questionRetryNote(session({ status: "draft", turns: [] })), "");
  assert.match(
    questionRetryNote(session({ turns: [], failureReason: "模型输出未通过校验，请重试" })),
    /未通过校验/,
  );
  assert.match(questionRetryNote(session({ turns: [], failureReason: null })), /首问还没有生成/);
});


test("round feedback status follows its saved task and feedback rather than the session status",()=>{
 const saved={...turn(1,"answered"),answerText:"原回答"};
 assert.equal(feedbackStatusLabel(saved),"点评尚未生成");
 assert.equal(feedbackStatusLabel({...saved,feedbackTask:{status:"pending"}}),"点评等待处理");
 assert.equal(feedbackStatusLabel({...saved,feedbackTask:{status:"running"}}),"正在生成点评");
 assert.equal(feedbackStatusLabel({...saved,feedbackTask:{status:"failed"}}),"点评未生成");
 assert.equal(feedbackStatusLabel({...saved,feedback:{covered:[]},feedbackTask:{status:"completed"}}),"点评已生成");
});

test("reading a historical turn leaves the unanswered turn and its draft identity unchanged", () => {
  const previous = turn(0, "feedback");
  const current = turn(1, "question", "follow_up");
  const practice = session({ turns: [previous, current], currentTurn: 1 });
  assert.equal(selectedPracticeTurn(practice, null), current);
  assert.equal(selectedPracticeTurn(practice, 0), previous);
  assert.equal(openTurn(practice), current);
  assert.equal(canSubmit(practice, selectedPracticeTurn(practice, 0)), false);
  assert.equal(selectedPracticeTurn(practice, 99), current);
});

test("saved feedback sources stay scoped to the selected turn, even if its citations are empty", () => {
  const firstFile = evidence("first");
  const citedFile = evidence("feedback", "version-2/service.py");
  const topic = { knowledgeId: "topic", title: "事务边界" };
  const first = { ...turn(0, "feedback"), feedback: { citations: [citedFile], knowledge: [] } };
  const followUp = { ...turn(1, "question", "follow_up"), citations: [firstFile], knowledge: [topic] };
  const practice = session({ turns: [first, followUp] });
  assert.deepEqual(practiceTurnSources(selectedPracticeTurn(practice, 0), practice), {
    kind: "feedback", citations: [citedFile], knowledge: [],
  });
  assert.deepEqual(practiceTurnSources(selectedPracticeTurn(practice, null), practice), {
    kind: "first-related", citations: [firstFile], knowledge: [topic],
  });
  assert.deepEqual(practiceTurnSources({ ...followUp, feedback: { citations: [], knowledge: [topic] } }, practice), {
    kind: "feedback", citations: [], knowledge: [topic],
  });
});

test("before the first question the confirmed scope can be reviewed from saved session material", () => {
  const practice = session({ status: "draft", turns: [] });
  assert.deepEqual(practiceTurnSources(selectedPracticeTurn(practice, null), practice), {
    kind: "session", citations: practice.evidence, knowledge: practice.knowledge,
  });
});

test("the default view follows the open answer until a completed summary is saved", () => {
 const summary = {answeredTurns:2};
 const turns = [turn(0,"feedback"),turn(1,"question","follow_up")];
 assert.equal(activePracticeView(session({turns,summary}),null),1);
 assert.equal(activePracticeView(session({turns,summary}),0),0);
 assert.equal(activePracticeView(session({turns,summary}),"summary"),"summary");
 assert.equal(activePracticeView(session({turns,status:"completed",summary}),null),"summary");
 assert.equal(activePracticeView(session({turns,status:"completed",summary:{answeredTurns:0}}),null),1);
 assert.equal(activePracticeView(session({turns,status:"completed"}),null),1);
});

test("one issue shows only its linked basis within each round and never borrows a question source", () => {
 const conflict = basisId => ({answerQuote:"原话",reason:"说明",basisId});
 const issue = {origin:{issueId:"0:inconsistent:0",conflict:conflict("file1")},turnIndex:1,conflict:conflict("topic2")};
 const first = {...turn(0,"feedback"),feedback:{citations:[evidence("file1"),evidence("other")],knowledge:[]}};
 const second = {...turn(1,"feedback","follow_up"),feedback:{citations:[evidence("file2")],knowledge:[{knowledgeId:"topic2"}]}};
 const result=practiceIssueSources(issue,session({turns:[first,second]}),null);
 assert.deepEqual(result.map(source=>[source.turnIndex,source.basisId,source.citations.map(item=>item.citationId),source.knowledge.map(item=>item.knowledgeId)]),[[0,"file1",["file1"],[]],[1,"topic2",[],["topic2"]]]);
 const [origin,followUp]=practiceIssueSources({...issue,answerQuote:"补答"},session({turns:[first,{...second,feedback:null,citations:[evidence("file1")]}]}),null);
 assert.equal(origin.basisId,"file1");
 assert.deepEqual(followUp,{turnIndex:1,basisId:undefined,kind:"feedback",citations:[],knowledge:[]});
});

test("a uniquely located follow-up answer puts its whole-round basis first, with repeated citation IDs scoped to each round", () => {
  const quote = "先区分字符串和列表";
  const issue = { issueId: "0:missing:0", kind: "missing", origin: { issueId: "0:missing:0" }, turnIndex: 1, answerQuote: quote };
  const first = { ...turn(0, "feedback"), answerText: quote,
    feedback: { citations: [evidence("R1-E1", "first/pipeline.py")], knowledge: [] } };
  const second = { ...turn(1, "feedback", "follow_up"), answerText: `我会${quote}。`,
    feedback: { citations: [evidence("R1-E1", "second/pipeline.py")], knowledge: [] } };
  const sourcePaths = (point, turns) => practiceIssueSources(point, session({ turns }), locatePracticeAnswerQuote(point, turns)).map(
    source => [source.turnIndex, source.basisId, source.citations.map(item => item.filePath)],
  );
  const expected = [[1, undefined, ["second/pipeline.py"]], [0, undefined, ["first/pipeline.py"]]];
  assert.deepEqual(sourcePaths(issue, [first, second]), expected);

  const originalOrder = [...expected].reverse();
  assert.deepEqual(sourcePaths({ ...issue, answerQuote: null }, [first, second]), originalOrder);
  for (const answerText of ["没有保存这句话", `${quote}。再次：${quote}。`]) {
    assert.deepEqual(sourcePaths(issue, [first, { ...second, answerText }]), originalOrder);
  }
  assert.deepEqual(sourcePaths({ ...issue, turnIndex: null }, [first, second]), [originalOrder[0]]);
});

test("a follow-up answer keeps original explicit basis ahead and never uses a sibling round to fill a missing reference", () => {
  const quote = "我已补答";
  const conflict = { answerQuote: "原话", reason: "说明", basisId: "same-id" };
  const issue = { issueId: "0:inconsistent:0", kind: "inconsistent", origin: { issueId: "0:inconsistent:0", conflict },
    turnIndex: 1, conflict, answerQuote: quote };
  const other = evidence("other");
  const firstEvidence = evidence("same-id", "first/pipeline.py");
  const followUpEvidence = evidence("same-id", "second/pipeline.py");
  const first = { ...turn(0, "feedback"), feedback: { citations: [firstEvidence, other], knowledge: [] } };
  const second = { ...turn(1, "feedback", "follow_up"), answerText: quote,
    feedback: { citations: [followUpEvidence, other], knowledge: [] } };
  const sourceRows = origin => {
    const turns = [origin, second];
    return practiceIssueSources(issue, session({ turns }), locatePracticeAnswerQuote(issue, turns))
      .map(source => [source.turnIndex, source.basisId, source.citations]);
  };
  assert.deepEqual(sourceRows(first), [[0, "same-id", [firstEvidence]], [1, undefined, [followUpEvidence, other]]]);
  assert.deepEqual(sourceRows({ ...first, feedback: { citations: [other], knowledge: [] } }),
    [[0, "same-id", []], [1, undefined, [followUpEvidence, other]]]);
});

test("a verbatim follow-up moves ahead only when its own saved feedback has sources", () => {
  const quote = "先写复现步骤";
  const issue = { origin: { issueId: "0:missing:0" }, turnIndex: 1, answerQuote: quote };
  const first = { ...turn(0, "feedback"), feedback: { citations: [evidence("first")], knowledge: [] } };
  const second = { ...turn(1, "feedback", "follow_up"), answerText: quote, citations: [evidence("question")] };
  const order = turns => practiceIssueSources(issue, session({ turns }), locatePracticeAnswerQuote(issue, turns))
    .map(source => [source.turnIndex, source.citations.length, source.knowledge.length]);
  const emptyFeedback = { citations: [], knowledge: [] };
  assert.deepEqual(order([first, second]), [[0, 1, 0], [1, 0, 0]]);
  assert.deepEqual(order([first, { ...second, feedback: emptyFeedback }]), [[0, 1, 0], [1, 0, 0]]);
  const savedKnowledge = { ...emptyFeedback, knowledge: [{ knowledgeId: "saved-follow-up" }] };
  assert.deepEqual(order([{ ...first, feedback: null }, { ...second, feedback: savedKnowledge }]), [[1, 0, 1], [0, 0, 0]]);
});


test("a practice review avoids restating the preview and preserves specific corrections", () => {
  const original = { covered: ["候选人说明了去重。", "你说明了去重", "说明了数据来源。原始表是订单表。"],
    missing: ["没有比较时间。"], inconsistent: [], reviewSuggestion: "比较两次数据的时间戳。" };
  const rows = practiceReviewRows(original, { state: "question" }, "先取订单。");
  assert.equal(rows.strength, "你说明了去重。");
  assert.equal(rows.highlight, "没有比较时间。");
  assert.deepEqual(rows.covered, ["说明了数据来源。原始表是订单表。"]);
  assert.deepEqual(rows.missing, []);
  assert.equal(rows.suggestion, "");
  assert.equal(practiceReviewRows(original, { state: "feedback" }).suggestion, original.reviewSuggestion);
  assert.equal(original.covered.length, 3);
  const detail = { basisId: "real-source", answerQuote: "三行", reason: "原文为两行。" };
  const corrected = practiceReviewRows({ ...original, inconsistent: [detail.reason], conflictDetails: [detail] });
  assert.equal(corrected.highlight, detail.reason);
  assert.deepEqual(corrected.inconsistent, []);
  assert.deepEqual(corrected.conflictDetails, [detail]);
});
