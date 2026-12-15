import test from "node:test";
import assert from "node:assert/strict";
import {
  appendDictatedText, buildFeedbackSpeechText, buildQuestionSpeechText, detectSpeechCapabilities, speechErrorMessage,
} from "../src/lib/speech-practice.ts";

test("speech capabilities report false outside a browser and follow the host object", () => {
  assert.deepEqual(detectSpeechCapabilities(), { tts: false, stt: false });
  assert.deepEqual(detectSpeechCapabilities(null), { tts: false, stt: false });
  assert.deepEqual(detectSpeechCapabilities({}), { tts: false, stt: false });
  assert.deepEqual(detectSpeechCapabilities({ speechSynthesis: {} }), { tts: false, stt: false });
  const synth = { speak() {} };
  assert.deepEqual(detectSpeechCapabilities({ speechSynthesis: synth }), { tts: true, stt: false });
  assert.deepEqual(detectSpeechCapabilities({ speechSynthesis: synth, SpeechRecognition: function Recognizer() {} }),
    { tts: true, stt: true });
  assert.deepEqual(detectSpeechCapabilities({ webkitSpeechRecognition: function Recognizer() {} }),
    { tts: false, stt: true });
});

test("dictation appends to an empty draft, a finished sentence and a trailing newline", () => {
  assert.equal(appendDictatedText("", "  你好  "), "你好");
  assert.equal(appendDictatedText("", ""), "");
  assert.equal(appendDictatedText("   ", "你好"), "你好");
  assert.equal(appendDictatedText("我负责对账", "每天核对金额"), "我负责对账 每天核对金额");
  assert.equal(appendDictatedText("我负责对账。", "每天核对金额"), "我负责对账。每天核对金额");
  assert.equal(appendDictatedText("我负责对账。\n", "每天核对金额"), "我负责对账。\n每天核对金额");
  assert.equal(appendDictatedText("我负责对账", "，并复核"), "我负责对账，并复核");
  assert.equal(appendDictatedText("已有内容", ""), "已有内容");
});

test("dictation never exceeds the answer cap and never splits a surrogate pair", () => {
  const capped = appendDictatedText("a".repeat(3998), "bcdef");
  assert.equal(capped.length, 4000);
  assert.ok(capped.startsWith("a".repeat(3998)));
  assert.ok(capped.endsWith(" b"));
  assert.equal(appendDictatedText("", "0123456789", 4), "0123");
  assert.equal(appendDictatedText("", "😀😀😀", 3), "😀");
  const full = appendDictatedText("a".repeat(3999), "b");
  assert.equal(full, "a".repeat(3999));
  assert.equal(full.length, 3999);
  const spacedAtLimit = "a".repeat(3999) + " ";
  assert.equal(appendDictatedText(spacedAtLimit, "b"), spacedAtLimit);
});

test("question speech text reads the prompt and only a meaningful focus point", () => {
  assert.equal(buildQuestionSpeechText("如何保证测试可复现？", "边界值"),
    "面试问题：如何保证测试可复现。关注点：边界值。");
  assert.equal(buildQuestionSpeechText("如何保证测试可复现", "追问"), "面试问题：如何保证测试可复现。");
  assert.equal(buildQuestionSpeechText("用   SQL\n解释这个查询", null), "面试问题：用 SQL 解释这个查询。");
  assert.equal(buildQuestionSpeechText("", "边界值"), "");
  assert.equal(buildQuestionSpeechText("   ", undefined), "");
});

test("feedback speech text summarises counts, actionable items and the suggestion", () => {
  assert.equal(buildFeedbackSpeechText({
    covered: ["说明了幂等写入", "给出了验证方式"], missing: ["金额为空时的处理"], inconsistent: [], reviewSuggestion: "补一条空金额测试。",
  }), "本轮回答诊断：已讲清 2 点，待补充 1 点，需修正 0 点。待补充：金额为空时的处理。改进建议：补一条空金额测试。");
  assert.equal(buildFeedbackSpeechText({
    missing: ["一", "二", "三", "四"], inconsistent: ["结论与代码不一致"],
  }), "本轮回答诊断：已讲清 0 点，待补充 4 点，需修正 1 点。待补充：一；二；三 等 4 项。需修正：结论与代码不一致。");
  assert.equal(buildFeedbackSpeechText({ reviewSuggestion: "再讲一次具体做法。" }), "本轮回答诊断：已讲清 0 点，待补充 0 点，需修正 0 点。改进建议：再讲一次具体做法。");
  assert.equal(buildFeedbackSpeechText({ covered: [], missing: [], inconsistent: [], reviewSuggestion: "" }), "");
  assert.equal(buildFeedbackSpeechText(), "");
});

test("speech errors map to plain Chinese notices with a safe fallback", () => {
  assert.match(speechErrorMessage("not-allowed"), /麦克风/);
  assert.match(speechErrorMessage("service-not-allowed"), /麦克风/);
  assert.match(speechErrorMessage("no-speech"), /声音/);
  assert.match(speechErrorMessage("audio-capture"), /麦克风/);
  assert.match(speechErrorMessage("network"), /网络/);
  assert.match(speechErrorMessage("aborted"), /已停止/);
  assert.match(speechErrorMessage("NOT-ALLOWED"), /麦克风/);
  assert.match(speechErrorMessage("something-new"), /暂时不可用/);
  assert.match(speechErrorMessage(""), /暂时不可用/);
  assert.doesNotMatch(speechErrorMessage("no-speech"), /not-allowed|undefined/);
});
