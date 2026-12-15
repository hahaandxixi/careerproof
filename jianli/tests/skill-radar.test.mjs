import { test } from "node:test";
import assert from "node:assert/strict";
import { radarScore, radarPointKind, radarSegments, radarSelection, radarLabelPosition } from "../src/lib/skill-radar.ts";
const d = (id, verdict, score) => ({ requirementId:id, title:id, skill:id, verdict, score, weight:1 });
test("missing material never creates a point; unavailable and invalid scores are not invented zeros", () => {
  assert.equal(radarPointKind(d("gap","gap",0)),"none");
  assert.equal(radarPointKind(d("claim","claimed_only",20)),"claimed");
  assert.equal(radarPointKind(d("real-zero","supported",0)),"backed");
  for (const score of [null,undefined,NaN,Infinity,-1,101,"75"]) assert.equal(radarScore(d("bad","supported",score)),null);
  assert.equal(radarScore(d("na","unsupported",75)),null);
  assert.equal(radarScore(d("future","future",75)),null);
});
test("segments stop at gaps, self claims and unavailable axes instead of filling a misleading area", () => {
  // 传智杯48：正常数据改为 evidence-v3 单项可达值 65/40/15/10
  const dims=[d("a","supported",65),d("b","partial",40),d("c","gap",0),d("d","claimed_only",10)];
  assert.deepEqual(radarSegments(dims),[[0,1]]);
  assert.deepEqual(radarSegments(dims.slice(0,2)),[]);
});
test("selection joins only by requirement identity and never carries a missing citation from another requirement", () => {
  const dims=[d("first","supported",65),d("second","gap",0)];
  const items=[{requirementId:"first",evidenceList:[{citationId:"A-E1"}]}];
  assert.equal(radarSelection(dims,"second",items).item,undefined);
  assert.equal(radarSelection(dims,"first",items).item,items[0]);
  assert.equal(radarSelection(dims,"old-id",items).dimension,dims[0]);
  assert.equal(radarSelection([],"old-id",items).item,undefined);
  const newItems=[{requirementId:"first",evidenceList:[{citationId:"B-E1"}]}];
  assert.equal(radarSelection(dims,"first",newItems).item,newItems[0]);
});
test("label boxes stay clear of the outer radar ring, each other, and SVG viewBox for 3 to 8 axes", () => {
  const configs = [
    { hw: 68, hh: 24, clearance: 128, vb: [-74, 4, 548, 392] },
    { hw: 58, hh: 18, clearance: 124, vb: [-52, 16, 504, 368] },
  ];
  for (const { hw, hh, clearance, vb } of configs) {
    const [vx, vy, vw, vh] = vb;
    for (let count = 3; count <= 8; count++) {
      const boxes = [];
      for (let i = 0; i < count; i++) {
        const pos = radarLabelPosition(i, count, hw, hh, clearance);
        const qx = Math.max(0, Math.abs(pos.x - 200) - hw);
        const qy = Math.max(0, Math.abs(pos.y - 200) - hh);
        assert.ok(Math.hypot(qx, qy) >= clearance - 1e-9, `ring clearance failed for count=${count} i=${i}`);
        assert.ok(pos.x - hw > vx && pos.x + hw < vx + vw, `x out of viewBox for count=${count} i=${i}`);
        assert.ok(pos.y - hh > vy && pos.y + hh < vy + vh, `y out of viewBox for count=${count} i=${i}`);
        boxes.push({ x1: pos.x - hw, x2: pos.x + hw, y1: pos.y - hh, y2: pos.y + hh });
      }
      for (let i = 0; i < count; i++) {
        for (let j = i + 1; j < count; j++) {
          const overlapX = Math.min(boxes[i].x2, boxes[j].x2) - Math.max(boxes[i].x1, boxes[j].x1);
          const overlapY = Math.min(boxes[i].y2, boxes[j].y2) - Math.max(boxes[i].y1, boxes[j].y1);
          assert.ok(!(overlapX > 0 && overlapY > 0), `label boxes overlap for count=${count} (${i},${j})`);
        }
      }
    }
  }
});
