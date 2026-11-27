# autoOCS

网页端的 **OCS（Operational Combat Series）** 对战平台：补给、铁路、ZOC、战斗、炮兵、
空军、预备/反应/进击等规则由确定性规则引擎结算，玩家只做决策。

当前可玩剧本（The Third Winter）：

| 剧本 | 规模 | 说明 |
|---|---|---|
| TTW Scenario 1: The Dnepr Battles | 4 图幅 / 8682 格 / 814 个在板算子 | 未导入素材也可开局 |
| SO11 Kirovograd | 147 个算子 | 需要先导入 VASSAL 素材 |

## 环境要求

- **Node.js 22.6+**（用 `--experimental-strip-types` 直接运行 TypeScript）
- 运行游戏不需要安装任何 npm 依赖

## 启动

Windows：双击根目录的 `启动游戏.bat`，浏览器会打开

```text
http://127.0.0.1:8766/web/index.html
```

手动启动（任意平台）：

```bash
node --experimental-strip-types tools/engine-server.ts
```

也可以 `npm start`。

> 不要直接双击 `web/index.html`：`file://` 页面会被浏览器拦截对规则 API 的请求。

进入后在主菜单选择 **新建游戏 → 剧本 → Solo → 开始游戏**。
存档保存在浏览器本地（localStorage），可随时“保存游戏 / 加载存档”。

## 素材（重要）

本仓库**不包含**官方规则书、地图、算子图或 VASSAL 模块。地图与算子图属于版权方素材，
请自备正版 **The Third Winter** VASSAL 模块后导入：

```powershell
powershell -ExecutionPolicy Bypass -File tools/setup-assets.ps1 `
  -Source "D:\path\to\OCS_The_Third_Winter_1_15.zip"
```

支持 `.zip`、`.vmod` 或已解压的模块目录，会展开到 `OCS_The_Third_Winter_1_15/`
（该目录不会被提交）。没有素材时平台仍可启动，地图为空白、算子显示为阵营色占位点，
页面顶部会提示导入方式。

## 目录结构

```
engine/src/      规则引擎
data/titles/     作品规则包
data/scenarios/  剧本与初设
data/maps/       地图网格、TEC、地形、道路/铁路
web/             前端（原生 JS，无构建步骤）
tools/           引擎服务、素材导入、启动脚本
启动游戏.bat     Windows 一键启动
```

本仓库只包含运行所需文件；设计文档、测试和数据生成脚本不在发布包内。

## 版权声明

- 本项目为个人学习/研究项目，与 MMP、GMT 或 VASSAL 官方无关。
- 仓库不包含任何官方规则书、地图、算子美术、VASSAL 模块或其派生图片。
- 使用前请自行购买并遵守相应作品的授权条款；请勿将官方素材提交到本仓库。
