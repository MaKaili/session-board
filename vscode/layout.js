"use strict";

/** VS Code 按布局树中的先后顺序给分栏编号，每往下一层就切换横竖方向。 */
function focusedLayout(layout, groupCount, viewColumn, below) {
  let column = 0, split = false;

  /** 读取的尺寸是像素，写回时每层都要转换为同级分栏中的占比。 */
  function divide(nodes, vertical) {
    const total = nodes.reduce((sum, node) => sum + node.size, 0);
    return nodes.flatMap(node => {
      const size = node.size / total;
      if (node.groups) return {size, groups: divide(node.groups, !vertical)};
      // 垂直于已有排列方向时，VS Code 自己就只拆当前格。
      if (++column !== viewColumn || vertical !== below) return {size};
      split = true;
      return [{size: size / 2}, {size: size / 2}];
    });
  }

  const groups = divide(layout.groups, layout.orientation === 1);
  // 例如另有浮动窗口时，主窗口布局可能无法对应所有分栏，不能覆盖它。
  if (split && column === groupCount) return {orientation: layout.orientation, groups};
}

/** 仅在新栏位置与预期一致、且 VS Code 确实挤占了其他格子的空间时校正尺寸。 */
function needsResize(planned, actual) {
  let changed = false;
  /** 允许像素取整产生的微小差异，避免无意义地重建编辑区。 */
  function sameShape(expected, current) {
    if (expected.length !== current.length) return false;
    const total = current.reduce((sum, node) => sum + node.size, 0);
    return expected.every((node, i) => {
      const target = current[i];
      if (!Number.isFinite(node.size) || node.size <= 0 || !(target.size > 0)) return false;
      if (Math.abs(node.size * total - target.size) > 2) changed = true;
      if (node.groups && target.groups) return sameShape(node.groups, target.groups);
      return !node.groups && !target.groups;
    });
  }

  return planned.orientation === actual.orientation && sameShape(planned.groups, actual.groups) && changed;
}

module.exports = {focusedLayout, needsResize};
