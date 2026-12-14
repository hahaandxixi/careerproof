import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildSkillPanorama, skillRecordMeasure } from '../src/lib/skill-panorama.ts';
const require=createRequire(import.meta.url), React=require('react'), jsx=require('react/jsx-runtime'), {transform}=require('sucrase');
function fixture(skills, selected='python', chart='radar') {
 let page=0, picked, prevented=false, browsed=false;
 const modules={react:{useState:()=>[page,v=>{page=typeof v==='function'?v(page):v;}],useEffect:()=>{}}, 'react/jsx-runtime':jsx,
  '@/lib/skill-panorama':{skillRecordMeasure}, './SkillPanorama.module.css':{__esModule:true,default:new Proxy({},{get:(_,key)=>key})}};
 const mod={exports:{}}; const source=readFileSync(new URL('../src/components/SkillOverviewRadar.tsx',import.meta.url),'utf8');
 new Function('require','module','exports',transform(source,{transforms:['typescript','jsx','imports'],jsxRuntime:'automatic',production:true}).code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
 const render=()=>mod.exports.default({skills,selected,chart,onSelect:key=>{picked=key;},onBrowseGroup:()=>{browsed=true;}});
 const nodes=n=>!n||typeof n!=='object'?[]:[n,...React.Children.toArray(n.props?.children).flatMap(nodes)];
 return {render,nodes,get picked(){return picked},get browsed(){return browsed},get prevented(){return prevented},key(node,key){node.props.onKeyDown({key,preventDefault(){prevented=true}})}};
}
const report=(id,items)=>({id,jobId:'job-'+id,jobTitle:'岗位',createdAt:'2026-11-01',materials:[],items});
const item=(id,skill,verdict,extra={})=>({requirementId:id,skill,verdict,requirementTitle:id,...extra});
test('polygon grid uses full record counts and preserves unknown and review independently',()=>{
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
 assert.match(axes[0].props['aria-label'],/Python，有证据支持 1\/2 条，未评估 1 条，需复核 1 条/);
 assert.ok(!axes.some(axis=>/^(SQL|Git)，/.test(axis.props['aria-label'])));
 const fastApi=axes.find(axis=>axis.props['aria-label'].startsWith('FastAPI，'));
 const focusFrame=f.nodes(fastApi).find(node=>node.props.className==='radarAxisFocus');
 assert.equal(focusFrame.type,'rect');assert.equal(focusFrame.props['aria-hidden'],'true');assert.equal(fastApi.props.tabIndex,0);
 fastApi.props.onClick();assert.equal(f.picked,'fastapi');
 f.key(axes.find(axis=>axis.props['aria-label'].startsWith('pytest，')),'Enter');assert.equal(f.picked,'pytest');assert.equal(f.prevented,true);
 f.key(axes[0],' ');assert.equal(f.picked,'python');
 for(const axis of axes) {
   const children=f.nodes(axis);
   assert.ok(children.some(node=>node.type==='text'&&node.props.className==='radarLabel'));
   const hit=children.find(node=>node.type==='line'&&node.props.stroke==='transparent');
   assert.ok(hit && hit.props.strokeWidth>=24);
   const {x1,y1,x2,y2}=hit.props;
   const approach=Math.hypot(x1-250,y1-225)/Math.hypot(x2-250,y2-225);
   assert.ok(approach>0 && approach<0.5);
   assert.ok(Math.abs(x1-250-(x2-250)*approach)<0.01 && Math.abs(y1-225-(y2-225)*approach)<0.01);
 }
});
test('more than ten skills have explicit pages, and fewer than three do not invent axes',()=>{
 const skills=buildSkillPanorama([report('a',Array.from({length:12},(_,i)=>item('r'+i,'skill-'+i,'supported')))]).skills;
 const f=fixture(skills,null);let nodes=f.nodes(f.render());assert.equal(nodes.filter(n=>n.type==='g'&&n.props.role==='button').length,10);
 const next=nodes.find(n=>n.type==='button'&&n.props.children==='下一组');assert.ok(next);next.props.onClick();nodes=f.nodes(f.render());
 assert.equal(f.browsed,true);
 assert.equal(nodes.filter(n=>n.type==='g'&&n.props.role==='button').length,0);
 const small=nodes.filter(n=>n.type==='button'&&typeof n.props['aria-pressed']==='boolean');
 assert.equal(small.length,2);
 assert.deepEqual(small.map(node=>node.props.children[0].props.children),skills.slice(10).map(skill=>skill.name));
 assert.ok(small.every(node=>node.props.children[1].props.children.props.style.width==='100%'));
 assert.ok(small.every(node=>node.props.children[2].props.children.slice(0,3).join('')==='1 / 1'));
 small[1].props.onClick();
 assert.equal(f.picked,skills[11].key);
});

test('a single assessed skill keeps the selected state and a true zero without adding axes',()=>{
 const skills=buildSkillPanorama([report('one',[item('only','SQL','claimed_only')])]).skills;
 const f=fixture(skills,'sql');
 const nodes=f.nodes(f.render());
 assert.ok(!nodes.some(node=>node.type==='svg'));
 const sql=nodes.find(node=>node.type==='button'&&node.props['aria-pressed']===true);
 assert.equal(sql.props.children[0].props.children,'SQL');
 assert.equal(sql.props.children[1].props.children.props.style.width,'0%');
 assert.equal(sql.props.children[2].props.children.slice(0,3).join(''),'0 / 1');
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

test('ten axes are on a single page and the same buttons become bars without changing record fractions', () => {
 const rows = Array.from({length:10},(_,i)=>item('r'+i,'skill-'+i,'supported'));
 const skills=buildSkillPanorama([report('a',rows),report('b',[item('xx','skill-5','gap')])]).skills;
 const f=fixture(skills,'skill-5');
 const axes=f.nodes(f.render()).filter(n=>n.type==='g'&&n.props.role==='button');
 assert.equal(axes.length,10); assert.ok(axes[5].props['aria-pressed']);
 f.key(axes[2],' ');assert.equal(f.picked,'skill-2');
 const b=fixture(skills,'skill-5','bars');
 const nodes=b.nodes(b.render());
 assert.equal(nodes.filter(n=>n.type==='svg').length,0);
 const bars=nodes.filter(n=>n.type==='button'&&n.props.className==='barRow');
 assert.equal(bars.length,10);assert.ok(bars[5].props['aria-pressed']);
 assert.equal(bars[5].props.children[1].props.children.props.style.width,'50%');
 bars[7].props.onClick();assert.equal(b.picked,'skill-7');
});
