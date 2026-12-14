"use strict";

const assert = require("node:assert/strict");
const {test} = require("node:test");
const {focusedLayout, needsResize} = require("./layout");

/** 按尺寸生成同级分栏，既可表示读取的像素，也可表示写入的占比。 */
function panes(...sizes) {
  return sizes.map(size => ({size}));
}

test("左右等宽时只平分右侧，左侧保留一半", () => {
  const original = {orientation: 0, groups: panes(800, 800)};
  const plan = focusedLayout(original, 2, 2, false);
  assert.deepEqual(plan, {orientation: 0, groups: panes(0.5, 0.25, 0.25)});
  assert.deepEqual(original.groups, panes(800, 800));
  assert.equal(needsResize(plan, {orientation: 0, groups: panes(533, 533, 534)}), true);
  assert.equal(needsResize(plan, {orientation: 0, groups: panes(799, 400, 401)}), false);
});

test("上下分屏保留手动调过的高度，改变方向时交给 VS Code", () => {
  const original = {orientation: 1, groups: panes(600, 400)};
  const plan = focusedLayout(original, 2, 1, true);
  assert.deepEqual(plan, {orientation: 1, groups: panes(0.3, 0.3, 0.4)});
  assert.equal(focusedLayout(original, 2, 2, false), undefined);
});

test("定位到嵌套分栏后只平分该格，保留其他各层手动调整过的比例", () => {
  const original = {orientation: 0, groups: [
    {size: 600, groups: panes(100, 300)},
    {size: 900, groups: panes(200, 200)},
  ]};
  const plan = focusedLayout(original, 4, 4, true);
  assert.deepEqual(plan, {orientation: 0, groups: [
    {size: 0.4, groups: panes(0.25, 0.75)},
    {size: 0.6, groups: panes(0.5, 0.25, 0.25)},
  ]});
  const actual = {orientation: 0, groups: [
    {size: 600, groups: panes(100, 300)},
    {size: 900, groups: panes(133, 133, 134)},
  ]};
  assert.equal(needsResize(plan, actual), true);
  actual.groups[1].groups = panes(200, 100, 100);
  assert.equal(needsResize(plan, actual), false);
});

test("分栏数或排列不符、尺寸不可用时，不重写布局", () => {
  const original = {orientation: 0, groups: panes(700, 500)};
  assert.equal(focusedLayout(original, 3, 2, false), undefined);
  const plan = focusedLayout(original, 2, 2, false);
  assert.equal(needsResize(plan, {orientation: 1, groups: panes(400, 400, 400)}), false);
  assert.equal(needsResize(plan, {orientation: 0, groups: panes(400, 400)}), false);
  assert.equal(needsResize(plan, {orientation: 0, groups: panes(400, 0, 400)}), false);
  assert.equal(needsResize(plan, {orientation: 0, groups: [
    {size: 400, groups: panes(200, 200)}, ...panes(400, 400),
  ]}), false);
});
