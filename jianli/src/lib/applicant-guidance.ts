// Only for generated copy. Keep evidence, source contents, IDs and links intact.
const fileId = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}([\\/])?/gi;
const inventoryNote = "文件存在不代表运行成功；记录真实性、业务覆盖和本人贡献仍未确认。";

const normalizeAdvice = (value?: string | null) => value?.replace(/\s+/g, "").replace(/[。！.!]+$/, "") ?? "";
const genericAdvice = new Set([
  "请补充能说明这项要求的项目代码或测试记录",
  "核对现有材料，补上缺少的实现或运行记录",
  "核对候选与要求的对应关系，补充直接相关的材料或经校验的AI引用解释",
]);

export function specificAdvice(value?: string | null, ...shown: (string | null | undefined)[]) {
  const text = normalizeAdvice(value);
  return !!text && !genericAdvice.has(text) && !shown.some(other => normalizeAdvice(other) === text);
}

export function applicantGuidance(value: string) {
  const text = value.trim().replace(fileId, (_, separator) => separator ? "" : "相关材料");
  if (text.startsWith("本项静态引用：")) return "";
  if (text === "核对候选与要求的对应关系，补充直接相关的材料或经校验的 AI 引用解释。") {
    return "请补充能说明这项要求的项目代码或测试记录。";
  }
  if (text === "引用包含规则识别出的实现及完整上下文；未使用旧分数换算。") return "";
  if (text === "仅有检索候选，尚未确认与该要求相关，不据此展示实践等级。") {
    return "现有材料还看不出你如何完成了这项要求。";
  }
  if (text === "当前规则不覆盖该要求。") return "这项要求需要人工核对。";

  // Older reports save the action and the entire file inventory as one string.
  const focus = /^先对照([^。]+)，逐条核对本项岗位要求。/.exec(text);
  if (focus) {
    const files = Array.from(text.matchAll(/已上传(?:测试命名文件|文本\/JSON材料)：([^；。]+)/g), match => match[1]);
    const subject = focus[1].replace(/^SQL读写/, "SQL 读写").replace(/^上述函数/, "函数");
    const references = files.length ? "可参考 " + files.join("、") + "。" : "";
    return "核对" + (/^SQL /.test(subject) ? " " : "") + subject + "，补充缺少的测试记录。" + references;
  }
  return text.replaceAll(inventoryNote, "").trim();
}
