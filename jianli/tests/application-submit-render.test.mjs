import { consentModule, consentRuntime } from "./helpers/consent-field.mjs";
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import * as presentation from "../src/lib/demo-display-identity.js";
import {safeCitationPath} from "../src/lib/safe-citation-path.ts";
import {createApplicationSubmitSession} from '../src/lib/application-submit-session.ts';
import {TRACKING_HREF} from '../src/lib/notification-session.ts';
import * as reportTimestampModule from '../src/lib/report-timestamp.ts';

// Real component/session, controlled hooks and API. Not browser acceptance.
const require=createRequire(import.meta.url), React=require('react'), {transform}=require('sucrase');
const nodes=n=>!n||typeof n!=='object'?[]:[n,...React.Children.toArray(n.props?.children).flatMap(nodes)];
const text=n=>typeof n==='string'||typeof n==='number'?String(n):React.Children.toArray(n?.props?.children).map(text).join('');
const button = (tree, label) => nodes(tree).find(n => n.type === 'button' && text(n) === label);
const checkbox = tree => nodes(tree).find(n => n.type === 'input' && n.props.type === 'checkbox');
class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function mount(overrides={}) {
  let cursor=0, calls=[], lookups=[], refreshes=0, props={blocked:false,onRefresh:()=>refreshes++};
  let report={items:[{evidence:{projectVersionId:"unrelated-project",filePath:"main.py",lineStart:1,lineEnd:2}}],id:'r',jobId:overrides.reportJobId??'selected-job',candidateId:'owner',jobTitle:overrides.reportTitle??'同名岗位',reviewRevision:3,createdAt:overrides.reportDate??'2026-11-20T08:00:00Z',materials:overrides.noResume?[{kind:'project',id:'unrelated-project',title:'项目',versionNumber:5}]:[
    {kind:'resume',id:overrides.resumeId??'older-resume',title:'简历',versionNumber:2},
    {kind:'project',id:'unrelated-project',title:'项目',versionNumber:5},
  ]};
  const cells=[], effects=[];
  const changed=(a,b)=>!a||a.length!==b.length||a.some((v,i)=>!Object.is(v,b[i]));
  const hooks={
    useState(initial){const i=cursor++;if(!(i in cells))cells[i]=initial;return[cells[i],v=>cells[i]=typeof v==='function'?v(cells[i]):v];},
    useRef(initial){const i=cursor++;return cells[i] ??= {current:initial};},
    useMemo(fn,deps){const i=cursor++;if(changed(cells[i]?.deps,deps))cells[i]={deps,value:fn()};return cells[i].value;},
    useEffect(fn,deps){const i=cursor++;if(changed(cells[i]?.deps,deps)){cells[i]?.cleanup?.();cells[i]={deps};effects.push(()=>cells[i].cleanup=fn());}},
  };
  const api = {
    async getJob(id) {
      lookups.push(['job', id]);
      if (overrides.getJob) return overrides.getJob(id);
      if (overrides.jobError) throw overrides.jobError;
      return { id: overrides.jobId ?? id, title: overrides.recipientTitle ?? '同名岗位',
        companyName: overrides.organizationName ?? '绑定企业',
        enterpriseId: overrides.unassigned ? null : (overrides.organizationId ?? 'enterprise') };
    },
    async createApplication(...args) {
      assert.deepEqual(args[2],{confirmedMaterialIds:report.materials.map(m => m.id)});
      calls.push(args.slice(0,2));
      if (overrides.error) throw overrides.error;
      return { id: overrides.applicationId ?? 'a' };
    },
  };
  const modules={react:hooks,'react/jsx-runtime':consentRuntime,'./ConsentField':consentModule,'next/link':{__esModule:true,default:(props)=>React.createElement('a',{href:props.href},props.children)},'@/lib/application-submit-session':{createApplicationSubmitSession},'@/lib/matching-funnel':{appliedReport:()=>{}}, '@/lib/notification-session':{TRACKING_HREF}, '@/lib/demo-display-identity.js':presentation, '@/lib/api/client':{api, ApiError, errorMessage:e=>e.message}};
  modules['@/lib/safe-citation-path']={safeCitationPath};
  modules['@/lib/report-timestamp']=reportTimestampModule;
  modules['./ConsentSources']={__esModule:true,default:()=>null};
  const source=readFileSync(new URL('../src/components/ApplicationSubmit.tsx',import.meta.url),'utf8');
  const mod={exports:{}};
  new Function('require','module','exports',transform(source,{transforms:['typescript','jsx','imports'],jsxRuntime:'automatic',production:true}).code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
  const render=()=>{cursor=0;return mod.exports.default({...props,report});};
  const settle=async()=>{for(let i=0;i<6;i++){render();while(effects.length)effects.shift()();await Promise.resolve();}return render();};
  return {render,settle,setProps(next){const {reviewRevision,materials,reportId,...other}=next;props={...props,...other};if ("reviewRevision" in next) report={...report,reviewRevision};if ("materials" in next) report={...report,materials,items:[]};if ("reportId" in next) report={...report,id:reportId};},receipt(record){return mod.exports.ReportAuthorization({...props,report,delivery:{checking:false,record,reload(){}}});},get lookups(){return lookups;},get calls(){return calls;},get refreshes(){return refreshes;},check(tree){nodes(tree).find(n=>n.type==='input').props.onChange({target:{checked:true}});},submit(tree){return nodes(tree).find(n=>n.type==='button'&&text(n)==='确认投递');}};
}

test('missing/null/nonpositive/noninteger revision fails closed even if event is invoked',async()=>{
  for(const revision of [undefined,null,0,-1,1.5,NaN,Infinity]) {
    const h=mount();h.setProps({reviewRevision:revision});let tree=await h.settle();
    assert.equal(nodes(tree).find(n=>n.type==='input').props.disabled,true);
    h.check(tree);tree=h.render();assert.equal(h.submit(tree).props.disabled,true);h.submit(tree).props.onClick();await h.settle();assert.equal(h.calls.length,0);
  }
});
test('a synchronized consent submits the displayed revision exactly once while busy',async()=>{
  const h=mount();h.check(await h.settle());let tree=h.render();assert.equal(h.submit(tree).props.disabled,false);
  h.submit(tree).props.onClick();h.submit(tree).props.onClick();tree=await h.settle();assert.deepEqual(h.calls,[['r', 3]]);assert.equal(h.calls[0].length,2);assert.match(text(tree),/投递已确认/);
  const progress=nodes(tree).find(n=>n.props?.href&&String(n.props.href).includes('#application-a'));assert.ok(progress,'成功入口必须定位新建投递');
});
test('leaving the full-page authorization clears the check without submitting', async () => {
  const h = mount();
  h.check(await h.settle());
  assert.equal(h.submit(h.render()).props.disabled, false);
  h.setProps({ active: false });
  h.submit(await h.settle()).props.onClick();
  h.setProps({ active: true });
  const tree = await h.settle();
  assert.equal(checkbox(tree).props.checked, false);
  assert.equal(h.submit(tree).props.disabled, true);
  assert.equal(h.calls.length, 0);
});
test('review synchronization revokes consent; successful reread needs another explicit check',async()=>{
  const h=mount();h.check(await h.settle());h.setProps({blocked:true});let tree=await h.settle();
  assert.equal(h.submit(tree).props.disabled,true);assert.equal(nodes(tree).find(n=>n.type==='input').props.checked,false);
  h.submit(tree).props.onClick();h.setProps({blocked:false,reviewRevision:4});tree=await h.settle();assert.equal(h.submit(tree).props.disabled,true);assert.equal(h.calls.length,0);
  h.check(tree);h.submit(h.render()).props.onClick();await h.settle();assert.deepEqual(h.calls,[['r', 4]]);
});
test('a revision change invalidates old consent without automatically submitting',async()=>{
  const h=mount();h.check(await h.settle());h.setProps({reviewRevision:5});const tree=await h.settle();assert.equal(h.submit(tree).props.disabled,true);assert.equal(h.calls.length,0);
});
test('version rejection offers read-only recovery and clears consent without a second POST',async()=>{
  const h=mount({error:new ApiError('报告已更新，请重新读取并核对最新版本后再授权投递',409,4098)});h.check(await h.settle());h.submit(h.render()).props.onClick();let tree=await h.settle();
  assert.match(text(tree),/已更新/);assert.equal(nodes(tree).find(n=>n.type==='input').props.checked,false);assert.equal(h.submit(tree).props.disabled,true);nodes(tree).find(n=>n.type==='button'&&text(n)==='重新读取报告后确认').props.onClick();tree=await h.settle();
  assert.equal(h.refreshes,1);assert.equal(h.calls.length,1);assert.equal(h.submit(tree).props.disabled,true);
});

test('the sharing section keeps explicit consent and actionable risks in the form', async () => {
  const h = mount();
  const tree = await h.settle();
  assert.match(text(tree), /投递后内容固定/);
  assert.match(text(tree), /查看报告后可下载简历原件/);
  assert.match(text(tree), /负责初筛的部门成员和初筛通过后负责约面的 HR 可查看/);
  assert.match(text(tree), /我同意向绑定企业分享以上内容/);
  assert.match(text(tree), /已下载的副本无法收回/);
  assert.doesNotMatch(text(tree), /其他分享说明与限制|打开求职工作台/);
  assert.equal(nodes(tree).find(n => n.type === 'input').props.checked, false);
  assert.equal(h.submit(tree).props.disabled, true);
});


test('the exact job shows every fixed material and only the resume is downloadable', async () => {
  const h=mount(), tree=await h.settle();
  assert.deepEqual(h.lookups,[['job','selected-job']]);
  assert.match(text(tree),/绑定企业 · 同名岗位/);
  assert.match(text(tree),/简历 · 第 2 版/);
  assert.match(text(tree),/简历 · 第 2 版.*联系方式.*查看报告后可下载简历原件/);
  assert.match(text(tree),/项目 · 第 5 版.*项目证据.*仅看引用片段，不可下载/);
  assert.match(text(tree),/负责初筛的部门成员和初筛通过后负责约面的 HR 可查看完整报告、评分和引用片段，只能下载简历原件/);
  assert.match(text(tree),/匹配报告及评分.*可查看.*投递授权书.*全部报告评分/);
  assert.equal(nodes(tree).filter(n=>n.type==='button'&&n.props?.['aria-pressed']!==undefined).length,0);
  assert.equal(nodes(tree).filter(n=>n.type==='input'&&n.props.type==='checkbox').length,1);
  assert.doesNotMatch(text(tree),/已选|部分授权|不共享|本次不授权/);
  assert.equal(text(tree).match(/同名岗位/g).length, 1);
  assert.doesNotMatch(text(tree),/可下载项目|报告第 3 版/);
  assert.equal(h.calls.length,0);
});

test("project-only consent does not promise resume downloads or warn about copies that cannot exist", async () => {
  const h = mount({ noResume: true });
  const shown = text(await h.settle());
  assert.match(shown, /负责初筛的部门成员和初筛通过后负责约面的 HR 可查看完整报告、评分和引用片段，不能下载材料/);
  assert.doesNotMatch(shown, /简历原件|联系方式|已下载的副本/);
});

test("a published job waiting for its team retains matching but cannot collect consent", async () => {
  for (const staffingStatus of ["pending_assignment", "missing_hr", "missing_reviewer"]) {
    const h = mount({ getJob: id => ({ id, title: "测试岗位", enterpriseId: "org",
      companyName: "接收方", status: "published", staffingStatus }) });
    const tree = await h.settle();
    assert.match(text(tree), /暂停接收新投递，原报告仍可查看/);
    assert.equal(checkbox(tree), undefined);
    assert.equal(h.submit(tree), undefined);
    assert.equal(h.calls.length, 0);
  }
});

test("a team change after authorization clears consent before retry", async () => {
  const paused = "企业正在安排招聘人员，暂不接收新投递。报告已保留，请稍后再试。";
  const h = mount({error: new ApiError(paused, 409, 4097)});
  h.check(await h.settle());
  h.submit(h.render()).props.onClick();
  let tree = await h.settle();
  assert.equal(checkbox(tree), undefined);
  assert.equal(h.submit(tree), undefined);
  assert.ok(text(tree).includes(paused));
  button(tree, "重试读取接收方").props.onClick();
  tree = await h.settle();
  assert.equal(checkbox(tree).props.checked, false);
  assert.equal(h.calls.length, 1);
});

test("an explicitly closed job cannot be submitted even when its recipient is known", async () => {
  const h = mount({getJob: id => ({id,title:"测试岗位",enterpriseId:"org",companyName:"绑定企业",status:"closed"})});
  const tree = await h.settle();
  assert.match(text(tree), /暂停接收新投递，原报告仍可查看/);
  assert.equal(checkbox(tree), undefined);
  assert.equal(button(tree, "确认投递"), undefined);
  assert.equal(h.calls.length, 0);
});

test('switching reports with empty or unavailable materials clears the old resume and consent', async () => {
  const h = mount();
  const resume = [{ kind: 'resume', id: 'older-resume', title: '简历', versionNumber: 2 }];
  for (const [reportId, materials] of [['empty', []], ['null', null], ['absent', undefined]]) {
    h.setProps({ reportId: `prior-${reportId}`, materials: resume });
    const prior = await h.settle();
    assert.match(text(prior), /简历 · 第 2 版/);
    h.check(prior);
    assert.equal(h.submit(h.render()).props.disabled, false);

    h.setProps({ reportId, materials });
    const current = await h.settle();
    assert.match(text(current), /材料版本无法核对/);
    assert.doesNotMatch(text(current), /可下载简历原件/);
    assert.doesNotMatch(text(current), /简历 · 第 2 版/);
    assert.equal(checkbox(current).props.checked, false);
    assert.equal(h.submit(current).props.disabled, true);
    assert.deepEqual(h.calls, []);
  }
});

test('an existing same-report receipt opens the returned original application', async () => {
  const h=mount({ applicationId:'existing' });
  h.check(await h.settle());h.submit(h.render()).props.onClick();const tree=await h.settle();
  assert.equal(h.submit(tree),undefined);
  assert.match(text(tree),/该次授权时固定的内容/);
  assert.doesNotMatch(text(tree),/最新版|已更新/);
  assert.ok(nodes(tree).some(n=>n.props?.href==='/applications#application-existing'));
  assert.deepEqual(h.calls,[['r', 3]]);
});

test('unavailable recipients cannot be authorized even when the handler is called directly', async () => {
  for (const [overrides,expected] of [
    [{jobId:'another-job'},/接收方暂未核对/],
    [{jobError:new Error('read failed')},/接收方暂未核对/],
    [{jobError:new ApiError('其他未找到',404,4049)},/接收方暂未核对/],
    [{jobError:new ApiError('服务暂不可用',503,5000)},/接收方暂未核对/],
    [{getJob:id=>({id, enterpriseId:'enterprise'})},/接收方暂未核对/],
    [{unassigned:true},/该岗位未记录接收企业/],
  ]) {
    const h=mount(overrides), tree=await h.settle();
    assert.equal(h.submit(tree).props.disabled,true);
    assert.equal(checkbox(tree).props.disabled,true);
    assert.match(text(tree),expected);
    assert.match(text(tree),/简历 · 第 2 版/);
    assert.doesNotMatch(text(tree),/绑定企业/);
    h.check(tree);assert.equal(h.submit(h.render()).props.disabled,true);
    h.submit(h.render()).props.onClick();await h.settle();assert.deepEqual(h.calls,[]);
  }
});

test('consent waits for recipient verification while optional report labels may be missing', async () => {
  let verify;
  const lookup = new Promise(resolve => { verify = resolve; });
  const h = mount({ getJob: () => lookup, noResume:true, reportDate:'', reportTitle:'' });
  let tree = await h.settle();
  assert.match(text(tree), /正在读取接收方.*仅看引用片段，不可下载.*生成时间未记录/);
  assert.doesNotMatch(text(tree), /可下载简历原件/);
  assert.equal(checkbox(tree).props.disabled, true);
  h.check(tree);
  h.submit(tree).props.onClick();
  assert.deepEqual(h.calls, []);
  verify({ id: 'selected-job', title: '同名岗位', companyName: '绑定企业', enterpriseId: 'enterprise' });
  tree = await h.settle();
  assert.equal(checkbox(tree).props.disabled, false);
  assert.equal(checkbox(tree).props.checked, false);
  h.check(tree);
  h.submit(h.render()).props.onClick();
  await h.settle();
  assert.deepEqual(h.calls, [['r', 3]]);
});

test('when the response is unknown, the form links to progress without issuing another POST', async () => {
  for (const error of [new Error('连接中断'), new ApiError('服务暂不可用',503,5000)]) {
    const h=mount({error});
    h.check(await h.settle());h.submit(h.render()).props.onClick();const tree=await h.settle();
    assert.match(text(tree),/投递结果尚未确认/);
    assert.ok(nodes(tree).some(n=>n.props?.href===TRACKING_HREF&&text(n)==='查看投递记录'));
    assert.equal(h.submit(tree), undefined);
    assert.equal(nodes(tree).some(n => n.type === 'input'), false);
    assert.deepEqual(h.calls,[['r', 3]]);
  }
});

test('the bound job 4040 replaces consent with the original short message until a retry can verify it', async () => {
  const missing = '岗位不存在或尚未公开';
  const overrides = { jobError: new ApiError(missing, 404, 4040) };
  const h = mount(overrides);
  let tree = await h.settle();
  assert.equal(text(nodes(tree).find(n => n.props?.role === 'status')), missing);
  assert.equal(checkbox(tree), undefined);
  assert.equal(h.submit(tree), undefined);
  assert.doesNotMatch(text(tree), /已关闭/);

  overrides.jobError = new Error('连接中断');
  button(tree, '重试读取接收方').props.onClick();
  tree = await h.settle();
  assert.match(text(tree), /岗位不存在或尚未公开/);
  assert.equal(checkbox(tree), undefined);

  overrides.jobError = null;
  overrides.recipientTitle = '';
  button(tree, '重试读取接收方').props.onClick();
  tree = await h.settle();
  assert.doesNotMatch(text(tree), /岗位不存在或尚未公开/);
  assert.equal(checkbox(tree).props.checked, false);
  assert.equal(h.submit(tree).props.disabled, true);
  assert.equal(checkbox(tree).props.disabled, true);
  assert.deepEqual(h.calls, []);
  overrides.recipientTitle = '同名岗位';
  button(tree, '重试读取接收方').props.onClick();
  tree = await h.settle();
  h.check(tree);
  h.submit(h.render()).props.onClick();
  await h.settle();
  assert.deepEqual(h.calls, [['r', 3]]);
});

test('a closure POST receipt clears verified consent and a fresh successful read requires consent again', async () => {
  const closed = '岗位已关闭，不能投递';
  const overrides = { error: new ApiError(closed, 409, 4098) };
  const h = mount(overrides);
  h.check(await h.settle());
  h.submit(h.render()).props.onClick();
  let tree = await h.settle();
  assert.equal(checkbox(tree), undefined);
  assert.equal(h.submit(tree), undefined);
  assert.equal(text(nodes(tree).find(n => n.props?.role === 'status')), closed);
  overrides.error = null;
  button(tree, '重试读取接收方').props.onClick();
  tree = await h.settle();
  assert.doesNotMatch(text(tree), /岗位已关闭/);
  assert.equal(checkbox(tree).props.checked, false);
  assert.equal(h.submit(tree).props.disabled, true);
  assert.deepEqual(h.calls, [['r', 3]]);
  h.check(tree);
  h.submit(h.render()).props.onClick();
  tree = await h.settle();
  assert.match(text(tree), /投递已确认/);
  assert.deepEqual(h.calls, [['r', 3], ['r', 3]]);
});

test('the recipient uses the display alias for historical and fresh organization IDs', async () => {
  const sample = {reportJobId:'6c8ad563-ebf8-427c-b4a3-82905f37dbd0', organizationName:'验收企业（合成）',
    reportTitle:'数据工程实习生 · 本地合成验收', recipientTitle:'数据工程实习生 · 本地合成验收',
    resumeId:'d18b3087-99dc-4657-9a0d-7d26dc9d1a84'};
  const verified = mount({...sample, organizationId:'015bf297-5cf8-46d1-94bb-cc1cb0e12a60'});
  const html = text(await verified.settle());
  assert.match(html,/云栈科技 · 数据工程实习生/);
  assert.equal(html.match(/数据工程实习生/g).length,1);
  assert.match(html,/报告生成于/);
  assert.match(html,/数据工程方向简历 · 第 2 版/);
  assert.doesNotMatch(html,/本地合成验收|验收企业（合成）/);
  const namesake = mount({...sample, organizationId:'different-organization'});
  const namesakeText = text(await namesake.settle());
  assert.match(namesakeText,/云栈科技 · 数据工程实习生/);
  assert.doesNotMatch(namesakeText,/验收企业（合成）/);
});
test('no material switches or partial choices remain; one explicit consent covers the full report', async () => {
  const h = mount();
  const tree = await h.settle();
  assert.equal(nodes(tree).filter(n => n.type === 'button' && n.props?.['aria-pressed'] !== undefined).length, 0);
  assert.equal(nodes(tree).filter(n => n.type === 'input').length, 1);
  assert.equal(checkbox(tree).props.type, 'checkbox');
  assert.equal(checkbox(tree).props.checked, false);
  assert.equal(checkbox(tree).props.disabled, false);
  assert.match(text(tree), /简历 · 第 2 版.*联系方式.*查看报告后可下载简历原件/);
  assert.match(text(tree), /项目 · 第 5 版.*项目证据.*仅看引用片段，不可下载/);
  assert.match(text(tree), /匹配报告及评分.*可查看.*投递授权书.*全部报告评分/);
  assert.match(text(tree), /负责初筛的部门成员和初筛通过后负责约面的 HR 可查看/);
  assert.match(text(tree), /投递后内容固定/);
  assert.match(text(tree), /已下载的副本无法收回.*重新授权/);
  assert.match(text(tree), /核对报告与引用范围/);
  assert.doesNotMatch(text(tree), /已选|部分授权|不共享|本次不授权|取消选择材料后/);
  h.check(tree);
  h.submit(h.render()).props.onClick();
  await h.settle();
  assert.deepEqual(h.calls, [['r', 3]]);
  assert.equal(h.calls[0].length, 2);
});

test('missing, invalid or duplicate materials fail closed and never fall back to partial sharing', async () => {
  for (const materials of [
    undefined, null, [], [null],
    [{ kind: 'resume', id: '', title: '简历', versionNumber: 1 }],
    [{ kind: 'resume', id: 'resume-x', title: '简历', versionNumber: 0 }],
    [{ kind: 'resume', id: 'resume-x', title: '简历' }],
    [{ kind: 'resume', id: 'same', title: '简历', versionNumber: 1 }, { kind: 'project', id: 'same', title: '项目', versionNumber: 2 }],
  ]) {
    const h = mount();
    h.setProps({ materials });
    const tree = await h.settle();
    assert.equal(checkbox(tree).props.disabled, true);
    assert.equal(checkbox(tree).props.checked, false);
    assert.equal(h.submit(tree).props.disabled, true);
    assert.match(text(tree), /材料版本无法核对/);
    assert.doesNotMatch(text(tree), /已选|部分授权|不共享/);
    h.check(tree);
    h.submit(h.render()).props.onClick();
    await h.settle();
    assert.deepEqual(h.calls, []);
  }
});

test('full consent is bound to fixed material versions and clears after a scope change', async () => {
  const h = mount();
  h.check(await h.settle());
  assert.equal(h.submit(h.render()).props.disabled, false);
  h.setProps({ materials: [{ id: 'new', kind: 'resume', title: '简历', versionNumber: 4 }] });
  let tree = await h.settle();
  assert.equal(checkbox(tree).props.checked, false);
  assert.equal(h.submit(tree).props.disabled, true);
  assert.match(text(tree), /简历 · 第 4 版/);
  h.check(tree);
  h.submit(h.render()).props.onClick();
  await h.settle();
  assert.deepEqual(h.calls, [['r', 3]]);
});

test('delivered receipt shows the complete fixed materials and never reports a partial share', async () => {
  const h = mount();
  const record = {
    id: 'a1', reportId: 'r', jobId: 'selected-job', companyName: '绑定企业', jobTitle: '同名岗位',
    canDownloadResume: true, sharedMaterialIds: ['older-resume', 'unrelated-project'],
  };
  const tree = h.receipt(record);
  const shown = text(tree);
  assert.match(shown, /已投递 · 查看授权/);
  assert.match(shown, /简历 · 第 2 版.*可下载原件，可能含联系方式/);
  assert.match(shown, /项目 · 第 5 版.*仅看引用片段，不可下载/);
  assert.match(shown, /负责初筛的部门成员和初筛通过后负责约面的 HR 可查看完整报告、评分和引用片段，只能下载简历原件/);
  assert.match(shown, /重新授权/);
  assert.doesNotMatch(shown, /未共享|部分授权|不共享/);
  assert.ok(nodes(tree).some(n => n.props?.href === `${TRACKING_HREF}#application-a1`));
});

test('an unmatched receipt never describes other versions as authorized', () => {
  const h = mount();
  for (const ids of [undefined, ['older-resume'], ['newer-resume', 'unrelated-project']]) {
    const tree = h.receipt({
      id: 'a1', reportId: 'r', jobId: 'selected-job', companyName: '绑定企业', jobTitle: '同名岗位',
      canDownloadResume: true, sharedMaterialIds: ids,
    });
    assert.match(text(tree), /暂时无法核对投递版本/);
    assert.doesNotMatch(text(tree), /已共享|可下载原件|简历 · 第/);
    assert.ok(nodes(tree).some(n => n.props?.href === `${TRACKING_HREF}#application-a1`));
  }
});

test('saved report timestamps preserve bare UTC across midnight and keep explicit offsets and invalid fallback', async () => {
  for (const [raw, expected] of [
    ['2026-12-15T17:31:14.123456', '2026-12-15T17:31:14.123456Z'],
    ['2026-12-15T17:31:14Z', '2026-12-15T17:31:14Z'],
    ['2026-12-16T01:31:14.123456+08:00', '2026-12-16T01:31:14.123456+08:00'],
  ]) {
    const h = mount({ reportDate: raw });
    const tree = await h.settle();
    const time = nodes(tree).find(n => n.type === 'time');
    assert.ok(time);
    assert.equal(time.props.dateTime, expected);
    const shown = new Date(expected).toLocaleString('zh-CN');
    assert.equal(text(time), shown);
    assert.ok(text(tree).includes(`生成于 ${shown}`));
  }
  for (const raw of ['', 'not-a-date']) {
    const h = mount({ reportDate: raw });
    const tree = await h.settle();
    assert.equal(nodes(tree).find(n => n.type === 'time'), undefined);
    assert.match(text(tree), /生成时间未记录/);
    assert.doesNotMatch(text(tree), /Invalid Date/);
  }
});
