'use strict';
// 12-25 给 dispatch 加了 maxDiffLines、forbidPaths 和任务说明里的一句话。
// 逐项拿掉这几处，其余的名字、顺序、参数、描述继续对照原摘要，别的改动照样会被发现。
const assert = require('node:assert/strict');
const LIMITS = ['maxDiffLines', 'forbidPaths'];

module.exports = function withoutLimits(tools) {
  return tools.map((tool) => {
    if (tool.name !== 'dispatch') return tool;
    const properties = { ...tool.inputSchema.properties };
    for (const name of LIMITS) { assert.ok(properties[name], 'dispatch 应有 ' + name); delete properties[name]; }
    assert.equal(properties.prompt.description, '完整任务说明。写明是小修还是完整重构、大概该花多久，执行者据此决定查多深');
    properties.prompt = { ...properties.prompt, description: '完整任务说明' };
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  });
};
