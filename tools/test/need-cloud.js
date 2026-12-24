'use strict';
// 开源导出版（tools/export-public.js）不带 cloud/ 和内部文档。用到它们的测试从这里取跳过条件，原因写明，跳过只在这一处登记。
//   整份要 cloud/：if (!require('../../tools/test/need-cloud.js')(__filename)) return;
//   某条要内部文档：test('…', require('./need-cloud.js').privateDoc('docs/xxx.md'), () => { … })
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
function has(root = ROOT) {
  const { kind } = JSON.parse(fs.readFileSync(path.join(root, 'tools/test/repository.json'), 'utf8'));
  if (!['private', 'public'].includes(kind)) throw Error('未知的测试仓库类型');
  const dir = path.join(root, 'cloud');
  try { fs.lstatSync(dir); }
  catch (e) {
    if (e.code === 'ENOENT' && kind === 'public') return false;
    throw e;
  }
  const file = path.join(dir, 'server.js');
  if (!fs.statSync(file).isFile()) throw Error('缺少云端入口文件 ' + file);
  fs.accessSync(file, fs.constants.R_OK);
  return true;
}
const skipped = (why) => ({ skip: why });

function needCloud(file) {
  if (has()) return true;
  require('node:test').test(path.basename(file) + '：要用云端代码', skipped('没有 cloud/（开源导出版不带云端），跳过'), () => {});
  return false;
}

// 读私有仓库内部文档（审查报告、计划、调研数据）的断言：文件在就照跑，不在就跳过
const privateDoc = (rel) => (fs.existsSync(path.join(ROOT, rel)) ? {} : skipped(`没有 ${rel}（内部文档不进开源导出版），跳过`));

module.exports = needCloud;
module.exports.hasCloud = has;
module.exports.privateDoc = privateDoc;
