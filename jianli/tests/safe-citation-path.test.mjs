import { test } from "node:test";
import assert from "node:assert/strict";
import { safeCitationPath } from "../src/lib/safe-citation-path.ts";

test("引用只展示相对文件位置，保留中文并统一分隔符", () => {
  assert.equal(safeCitationPath("项目\\src\\订单 (1).ts"), "项目/src/订单 (1).ts");
  assert.equal(safeCitationPath("src/api_v2/order.py"), "src/api_v2/order.py");
});
test("无效地址、隐私文件、路径穿越与内部标识一律不截取显示", () => {
  for (const value of [
    undefined, {}, "", " ", "//server/local", "C:\\users\\me.ts", "D:file.txt",
    "/home/name/data", "..\\test", "docs/ ../abc", "docs/./path", "https://site.com",
    "site.cn/docs/file", "user@site.com", "a%2Fb", "src/\u202Ets.ts", "src/name\n",
    "private/.env.local", "src/.env/test", "certs/name.pem", "id_rsa", "secrets.json",
    "abcdefabcdefabcdef.py", "file-76be7510-10c0-4f7f-ace6-9b38c7b73567",
    "x".repeat(181),
  ]) assert.equal(safeCitationPath(value), null, String(value));
});
