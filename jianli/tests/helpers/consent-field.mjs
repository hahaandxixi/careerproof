import { readFileSync } from "node:fs";
import { transform } from "sucrase";
import * as runtime from "react/jsx-runtime";

const source = readFileSync(new URL("../../src/components/ConsentField.tsx", import.meta.url), "utf8");
const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
const mod = { exports: {} };
new Function("require", "module", "exports", code)(id => {
  if (id === "react/jsx-runtime") return runtime;
  throw new Error(id);
}, mod, mod.exports);
export const consentModule = mod.exports;

// These single-component harnesses walk JSX without mounting child components.
function element(type, props, key) {
  return type === consentModule.default ? type(props) : runtime.jsx(type, props, key);
}
export const consentRuntime = { ...runtime, jsx: element, jsxs: element };
