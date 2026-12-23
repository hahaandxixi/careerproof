// Only for generated copy. Keep evidence, source contents, IDs and links intact.
const fileId = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}([\\/])?/gi;
const inventoryNote = "文件存在不代表运行成功；记录真实性、业务覆盖和本人贡献仍未确认。";

const normalizeAdvice = (value?: string | null) => value?.replace(/\s+/g, "").replace(/[。！.!]+$/, "") ?? "";
const missingMaterial = "补充与要求直接相关的材料";
const genericAdvice = new Set([
  missingMaterial,
  "请补充能说明这项要求的项目代码或测试记录",
  "核对现有材料，补上缺少的实现或运行记录",
  "核对候选与要求的对应关系，补充直接相关的材料或经校验的AI引用解释",
]);

/** Only illustrate an explicit operation, its object and the condition to handle. */
export function missingMaterialGuidance(gap: string, title: string, hasAdvice: boolean) {
  if (normalizeAdvice(gap) !== missingMaterial) return gap;
  const missing = "现有材料中还没找到这项要求的依据。";
  if (hasAdvice || /禁止|不|无需|避免|禁用|关闭|取消/.test(title)) return missing;
  const update = /缓存([\p{Script=Han}\w]{1,16})[，,]\s*说明缓存(?:过期|失效)和更新方式/u.exec(title);
  if (update) return `建议补上读取${update[1]}的代码，并说明旧数据过期后，程序怎样取得新数据。`;
  const task = /(缓存|查询|读取|加载)\s*([\p{Script=Han}\w]{1,16}?)\s*[，,、]?\s*(?:并且?|以及|和)?(?:处理|验证|应对)\s*\1(失效|过期|超时|失败)/u.exec(title);
  if (!task) return missing;
  const [, operation, subject, condition] = task;
  if (operation === "缓存" && (condition === "失效" || condition === "过期")) {
    return `建议补一段缓存${condition}后重新读取${subject}的代码，并附上测试结果。`;
  }
  return `建议补一段${operation}${subject}${condition}时的处理代码，并附上测试结果。`;
}

export function specificAdvice(value?: string | null, ...shown: (string | null | undefined)[]) {
  const text = normalizeAdvice(value);
  return !!text && !genericAdvice.has(text) && !shown.some(other => normalizeAdvice(other) === text);
}

/** Deduplicate complete sentences only. Leave the cited AI text and saved files untouched. */
export function additionalReportText(value: string | null | undefined, ...shown: (string | null | undefined)[]) {
  if (!value?.trim()) return "";
  const sentences = (text: string) => text.split(/(?<=[。！？\n])/);
  const key = (text: string) => text.trim()
    .replace(/^(?:当前缺口|下一步|补证建议|改进建议)[：:]\s*/, "")
    .replace(/^(?:请|建议)(?=补充|补交|提供|提交|上传|核对)/, "")
    .replace(/\s+/g, " ").replace(/\s*[。！!]+$/, "");
  const seen = new Set(shown.flatMap(text => text
    ? sentences(text.replace(/\bR\d+-E\d+\b/g, "")).map(key) : []));
  const kept = sentences(value).filter(sentence => {
    const id = key(sentence);
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return kept.join("").trim();
}

/** “缺少 X” adds nothing if the next line already says “补充 X”. Keep qualifications. */
export function repeatsRequestedMaterial(gap: string, next?: string | null) {
  const needed = gap.trim().match(/^(?:还|仍)?缺少([^，。！？；\n]+)[。]?$/)?.[1];
  const requested = next?.trim().match(/^(?:请|建议)?(?:补充|补交|提供|提交|上传)([^，。！？；\n]+)[。]?$/)?.[1];
  return !!needed && needed.trim() === requested?.trim();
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
