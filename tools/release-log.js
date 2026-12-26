#!/usr/bin/env node
'use strict';
// 打包流程（.github/workflows/windows.yml）发完版，把这一版的校验信息记进公开仓库的 RELEASES.md，新的在上面：
//   node tools/release-log.js <目录> <打包任务网址>
const fs = require('fs');
const path = require('path');

const HEAD = `# 发布记录

每一版都由 GitHub Actions 从本仓库的源码打包，这张表也由它自动写。下载后可以自己核对：

\`\`\`powershell
Get-FileHash .\\Loop-Setup-<版本>.exe          # 和表里的 SHA-256 比
gh attestation verify .\\Loop-Setup-<版本>.exe -R gouzikit/loop   # 确认是从本仓库打出来的
\`\`\`

| 版本 | 日期 | 源码提交 | 安装包 SHA-256 | 代码签名 | 打包记录 |
|---|---|---|---|---|---|
`;

// 同一版重打就换掉那一行
function addRow(text, { version, date, commit, sha256, signed, url }) {
  const rows = String(text || '').split(/\r?\n/).filter((l) => /^\| \d+\.\d+\.\d+ \|/.test(l) && !l.startsWith(`| ${version} |`));
  return HEAD + [`| ${version} | ${date} | \`${commit.slice(0, 12)}\` | \`${sha256}\` | ${signed ? '已签' : '未签'} | [查看](${url}) |`, ...rows].join('\n') + '\n';
}

module.exports = { addRow };
if (require.main === module) {
  const [dir, url] = process.argv.slice(2), file = path.resolve('RELEASES.md');
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'latest.unsigned.json'), 'utf8')), b = JSON.parse(fs.readFileSync(path.join(dir, 'build.json'), 'utf8'));
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.writeFileSync(file, addRow(old, { version: m.version, date: m.date, commit: b.commit, sha256: m.sha256, signed: Boolean(process.env.VPSC_SIGNED_BY), url })); // guard:ok 仓库里的文档，不是状态文件
}
