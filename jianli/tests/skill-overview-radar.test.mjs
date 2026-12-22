import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parse } from 'postcss';
import { buildSkillPanorama, skillRecordMeasure } from '../src/lib/skill-panorama.ts';
const require=createRequire(import.meta.url), React=require('react'), jsx=require('react/jsx-runtime'), {transform}=require('sucrase');
function fixture(skills, selected='python') {
 let page=0, picked, prevented=false, browsed=false;
 const modules={react:{useState:()=>[page,v=>{page=typeof v==='function'?v(page):v;}],useEffect:()=>{}}, 'react/jsx-runtime':jsx,
  '@/lib/skill-panorama':{skillRecordMeasure}, './SkillPanorama.module.css':{__esModule:true,default:new Proxy({},{get:(_,key)=>key})}};
 const mod={exports:{}}; const source=readFileSync(new URL('../src/components/SkillOverviewRadar.tsx',import.meta.url),'utf8');
 new Function('require','module','exports',transform(source,{transforms:['typescript','jsx','imports'],jsxRuntime:'automatic',production:true}).code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
 const render=()=>mod.exports.default({skills,selected,onSelect:key=>{picked=key;},onBrowseGroup:()=>{browsed=true;}});
 const nodes=n=>!n||typeof n!=='object'?[]:[n,...React.Children.toArray(n.props?.children).flatMap(nodes)];
 return {render,nodes,get picked(){return picked},get browsed(){return browsed},get prevented(){return prevented},key(node,key){node.props.onKeyDown({key,preventDefault(){prevented=true}})}};
}
const report=(id,items)=>({id,jobId:'job-'+id,jobTitle:'岗位',createdAt:'2026-11-01',materials:[],items});
const item=(id,skill,verdict,extra={})=>({requirementId:id,skill,verdict,requirementTitle:id,...extra});
test('polygon grid uses current assessed counts and preserves unknown and review independently',()=>{
 const a=report('a',[item('1','Python','supported',{confirmationStatus:'rejected'}),item('2','SQL','unsupported'),item('3','pytest','gap'),item('5','FastAPI','claimed_only'),item('6','Git','unsupported')]);
 const b=report('b',[item('4','Python','unsupported')]);
 const skills=buildSkillPanorama([a,b,a]).skills, f=fixture(skills); const nodes=f.nodes(f.render());
 assert.deepEqual(nodes.filter(n=>n.type==='circle'&&n.props.className==='radarRing').map(n=>n.props.r),[28,56,84,112]);
 const grid=nodes.filter(n=>n.type==='path'&&n.props.className==='radarGridPoly');
 assert.equal(grid.length,4);
 assert.ok(grid.every(path=>/^M .+ L .+ L .+ Z$/.test(path.props.d)));
 assert.equal(nodes.some(n=>n.props.className==='radarTick'),false);
 assert.equal(nodes.filter(n=>n.type==='circle'&&n.props.className==='radarPoint').length,1);
 assert.equal(nodes.filter(n=>n.type==='circle'&&n.props.className==='radarZeroPoint').length,2);
 assert.equal(nodes.some(n=>n.type==='polygon'),true);
 const axes=nodes.filter(n=>n.type==='g'&&n.props.role==='button');assert.equal(axes.length,3);
 assert.match(axes[0].props['aria-label'],/Python，项目里有依据 1\/1 条，另有 1 项还没识别或核对，需复核 1 条/);
 assert.ok(!axes.some(axis=>/^(SQL|Git)，/.test(axis.props['aria-label'])));
 const fastApi=axes.find(axis=>axis.props['aria-label'].startsWith('FastAPI，'));
 const focusFrame=f.nodes(fastApi).find(node=>node.props.className==='radarAxisFocus');
 assert.equal(focusFrame.type,'rect');assert.equal(focusFrame.props['aria-hidden'],'true');assert.equal(fastApi.props.tabIndex,0);
 fastApi.props.onClick();assert.equal(f.picked,'fastapi');
 f.key(axes.find(axis=>axis.props['aria-label'].startsWith('pytest，')),'Enter');assert.equal(f.picked,'pytest');assert.equal(f.prevented,true);
});
test('more than ten skills have explicit pages, and fewer than three do not invent axes',()=>{
 const skills=buildSkillPanorama([report('a',Array.from({length:12},(_,i)=>item('r'+i,'skill-'+i,'supported')))]).skills;
 const f=fixture(skills,null);let nodes=f.nodes(f.render());assert.equal(nodes.filter(n=>n.type==='g'&&n.props.role==='button').length,10);
 const first=nodes.filter(n=>n.type==='button'&&typeof n.props['aria-pressed']==='boolean');
 assert.deepEqual(first.map(button=>button.props.children[0].props.children),skills.slice(0,10).map(skill=>skill.name));
 const next=nodes.find(n=>n.type==='button'&&n.props.children==='下一组');assert.ok(next);next.props.onClick();nodes=f.nodes(f.render());
 assert.equal(f.browsed,true);
 assert.equal(nodes.filter(n=>n.type==='g'&&n.props.role==='button').length,0);
 assert.deepEqual(nodes.filter(n=>n.type==='ul').map(n=>n.props.className),['axisList']);
 const small=nodes.filter(n=>n.type==='button'&&typeof n.props['aria-pressed']==='boolean');
 assert.equal(small.length,2);
 assert.deepEqual(small.map(node=>node.props.children[0].props.children),skills.slice(10).map(skill=>skill.name));
 assert.ok(small.every(node=>node.props.children[1].props.children.join('').includes('100% · 项目里有依据 1/1 条')));
 small[1].props.onClick();
 assert.equal(f.picked,skills[11].key);
});

test('窄屏读数与当前雷达共用技能顺序、选中项、完整名称和真实计数', () => {
 const longName = '分布式数据处理与结果核验';
 const skills = buildSkillPanorama([report('record', [
  item('a', longName, 'supported', { confirmationStatus: 'rejected' }),
  item('b', longName, 'gap'),
  item('c', longName, 'unsupported'),
  item('d', 'Python', 'supported'),
  item('e', 'SQL', 'claimed_only'),
  item('f', 'Docker', 'unsupported'),
 ])]).skills;
 const f = fixture(skills, 'sql');
 const nodes = f.nodes(f.render());
 const axes = nodes.filter(n => n.type === 'g' && n.props.role === 'button');
 const lists = nodes.filter(n => n.type === 'ul');
 assert.equal(lists.length, 1);
 assert.equal(lists[0].props.className, 'axisList withRadar');
 const buttons = f.nodes(lists[0]).filter(n => n.type === 'button');
 assert.equal(buttons.length, 3);
 assert.equal(buttons.length, axes.length);
 for (const [index, button] of buttons.entries()) {
  const axis = axes[index];
  const [name, status] = button.props.children;
  assert.equal(button.props.type, 'button');
  assert.equal(button.props['aria-pressed'], axis.props['aria-pressed']);
  assert.ok(axis.props['aria-label'].startsWith(name.props.children + '，'));
  axis.props.onClick();
  const axisKey = f.picked;
  axes[(index + 1) % axes.length].props.onClick();
  assert.notEqual(f.picked, axisKey);
  button.props.onClick();
  assert.equal(f.picked, axisKey);
  const text = status.props.children.join('');
  if (name.props.children === longName) {
   assert.match(text, /50% · 项目里有依据 1\/2 条 · 另有 1 项还没识别或核对 · 需复核 1 条/);
  } else if (name.props.children === 'SQL') {
   assert.equal(button.props['aria-pressed'], true);
   assert.match(text, /暂无充分依据 · 项目里有依据 0\/1 条/);
  }
 }
 assert.deepEqual(buttons.map(n => n.props.children[0].props.children).sort(), [longName, 'Python', 'SQL'].sort());
 const unassessed = fixture(buildSkillPanorama([report('none', [item('x', 'Docker', 'unsupported')])]).skills);
 assert.ok(!unassessed.nodes(unassessed.render()).some(n => n.type === 'svg' || n.type === 'ul'));
});

test('桌面隐藏补充读数及其焦点，560px 以内保留可读按钮与正文宽度', () => {
 const css = parse(readFileSync(new URL('../src/components/SkillPanorama.module.css', import.meta.url), 'utf8'));
 function style(selector, max) {
  const scope = max ? css.nodes.find(node => node.type === 'atrule' && node.params === '(max-width: ' + max + 'px)') : css;
  const rules = scope.nodes.filter(node => node.type === 'rule' && node.selectors.includes(selector));
  return Object.fromEntries(rules.flatMap(rule => rule.nodes.map(({ prop, value }) => [prop, value])));
 }
 assert.equal(style('.axisList').display, 'grid');
 assert.equal(style('.axisList.withRadar').display, 'none');
 assert.equal(style('.axisList.withRadar', 560).display, 'grid');
 assert.equal(style('.axisList button')['min-block-size'], '44px');
 assert.equal(style('.axisList.withRadar .skillName', 560)['font-size'], '14px');
 assert.equal(style('.axisList button')['overflow-wrap'], 'anywhere');
 const frame = ':global(main#main-content):has(.panorama)';
 assert.equal(style(frame, 840)['padding-inline-end'], '1.5rem');
 assert.equal(style(frame, 639)['padding-inline-end'], '1rem');
 const desktop = css.nodes.find(node => node.type === 'atrule' && node.params === '(min-width: 1051px)');
 const footer = desktop.nodes.find(node => node.selector === '.skillFooter > span:first-child');
 assert.ok(footer.nodes.some(node => node.prop === 'word-break' && node.value === 'keep-all'));
});

test('a single assessed skill keeps the selected state and a true zero without adding axes',()=>{
 const skills=buildSkillPanorama([report('one',[item('only','SQL','claimed_only')])]).skills;
 const f=fixture(skills,'sql');
 const nodes=f.nodes(f.render());
 assert.ok(!nodes.some(node=>node.type==='svg'));
 const sql=nodes.find(node=>node.type==='button'&&node.props['aria-pressed']===true);
 assert.equal(sql.props.children[0].props.children,'SQL');
 assert.ok(sql.props.children[1].props.children.join('').includes('暂无充分依据 · 项目里有依据 0/1 条'));
 sql.props.onClick();assert.equal(f.picked,'sql');
});

test('complete records shade the real area including a known zero', () => {
 const skills=buildSkillPanorama([report('a',[item('1','Python','supported'),item('2','SQL','claimed_only'),item('3','pytest','supported')])]).skills;
 const f=fixture(skills); const polygon=f.nodes(f.render()).find(node=>node.type==='polygon');
 assert.ok(polygon.props.points.split(' ').includes('250,225'));
 assert.equal(polygon.props.fill, 'var(--radar-data)');
 assert.equal(polygon.props.fillOpacity, 0.16);
});

test('the TypeScript axis displays its full label', () => {
 const skills=buildSkillPanorama([report('a',[item('1','Python','supported'),item('2','TypeScript','supported'),item('3','pytest','supported')])]).skills;
 const f=fixture(skills);
 const labels=f.nodes(f.render()).filter(node=>node.type==='text'&&node.props.className==='radarLabel');
 assert.ok(labels.some(node=>node.props.children==='TypeScript'));
});

test('axis captions fit six CJK visual units and preserve short Latin names', () => {
 const latin = ['FastAPI', 'pytest', 'SQL', 'Docker', 'Redis', 'Python', 'Pandas', 'TypeScript'];
 const captions = names => {
  const skills = buildSkillPanorama([report('captions', names.map(name => item(name, name, 'supported')))]).skills;
  const f = fixture(skills, null);
  return f.nodes(f.render()).filter(node => node.props.className === 'radarLabel').map(node => node.props.children);
 };
 assert.deepEqual(captions(['分布式数据处理', '分布式数据集', 'FastAPI']).sort(), ['分布式数据…', '分布式数据集', 'FastAPI'].sort());
 assert.deepEqual(captions(latin).sort(), [...latin].sort());
});
