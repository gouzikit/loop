# 发布记录

每一版都由 GitHub Actions 从本仓库的源码打包，这张表也由它自动写。下载后可以自己核对：

```powershell
Get-FileHash .\Loop-Setup-<版本>.exe          # 和表里的 SHA-256 比
gh attestation verify .\Loop-Setup-<版本>.exe -R gouzikit/loop   # 确认是从本仓库打出来的
```

| 版本 | 日期 | 源码提交 | 安装包 SHA-256 | 代码签名 | 打包记录 |
|---|---|---|---|---|---|
| 1.2.86 | 2026-12-29 | `1f95c2da0387` | `faf0354cf762b630ed57234ed4df25cdc2562a2b9dfa21df8c82ec3f8653906e` | 未签 | [查看](https://github.com/gouzikit/loop/actions/runs/52492225953) |
| 1.2.85 | 2026-12-27 | `972a83f036ad` | `2f3c1c010c3f2c302b40274d8788595632fce8a064be58d3e0e68ea43298e412` | 未签 | [查看](https://github.com/gouzikit/loop/actions/runs/52100076887) |
| 1.2.84 | 2026-12-27 | `3d883a728bd5` | `dd0f78f1719337c0d912cbd9ba2fd568672de00ef981bd5b1e22b5294e5d8a6c` | 未签 | [查看](https://github.com/gouzikit/loop/actions/runs/52089879089) |
| 1.2.83 | 2026-12-27 | `fd98714792e0` | `cf0afcc0bfa00f2f074300bd37b15e7cf9039df36a9167191dc1fcf06be15376` | 未签 | [查看](https://github.com/gouzikit/loop/actions/runs/52075285065) |
| 1.2.82 | 2026-12-27 | `ceb401d36b5a` | `35e88104d868d0375dffa863365b538da16ef5839bf578c4eabb5b3a71898fa5` | 未签 | [查看](https://github.com/gouzikit/loop/actions/runs/52069089529) |
| 1.2.81 | 2026-12-26 | `b3aada02ad83` | `ab4ad31f90b17d42cd469e6674c8210ef46ba3b94a39413b911a684f9c6c8018` | 未签 | [查看](https://github.com/gouzikit/loop/actions/runs/51915838079) |
| 1.2.80 | 2026-12-26 | `f68de6a83b9f` | `cd43ea397bf088c4b7ac5172b9fca5da0d45d924ccf08ff2a0b6a0da6c1ffdf9` | 未签 | [查看](https://github.com/gouzikit/loop/actions/runs/51899337543) |
