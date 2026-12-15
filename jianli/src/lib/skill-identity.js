// Whole-label equivalents only. A related tool, version or requirement is not an alias.
// The matcher decides support independently for every requirement.
const families = [
  ["JavaScript", "JS"], ["TypeScript", "TS"], ["Node.js", "Node", "NodeJS", "Node JS"],
  ["React", "React.js", "ReactJS"], ["Vue", "Vue.js", "VueJS"],
  ["Spring Boot", "SpringBoot"], ["FastAPI", "Fast API"], ["pytest", "py.test"],
  ["PostgreSQL", "Postgres", "PostgreSQL数据库"], ["Kubernetes", "K8s"],
  ["REST API", "RESTful API"], ["CI/CD", "CI / CD"],
  ["机器学习", "Machine Learning"], ["深度学习", "Deep Learning"],
  ["数据清洗", "Data Cleaning"], ["数据分析", "Data Analysis"],
  ["数据可视化", "Data Visualization"], ["单元测试", "Unit Testing"],
];
const spellings = new Map();
for (const [name, ...aliases] of families) {
  for (const spelling of [name, ...aliases]) spellings.set(spelling.toLowerCase(), name);
}

/** @param {string} raw */
export function skillIdentity(raw) {
  const text = raw.replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .trim().replace(/\s+/g, " ");
  const name = spellings.get(text.toLowerCase()) ?? text;
  return { key: name.toLowerCase(), name };
}
