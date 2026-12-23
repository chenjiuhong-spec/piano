# homr-web（识谱引擎）

Uses homr (https://github.com/liebharc/homr), licensed under AGPL-3.0, with the homr app permission (LICENSE_EXCEPTION.md).

- 浏览器移植版：https://github.com/claudiamatosa/homr-web ，提交 `e00a5db3bc922916e5633c63ad7560901eabbe20`，源码未修改。
- 本目录由该提交构建：`npm ci`，运行 `scripts/build.ts` 生成 `dist/`，再用 Vite 把 `dist/index.js` 打包为 `homr-web.js`（`base: './'`，worker 为 ES 模块），并复制 `dist/pdfjs/`。
- homr model weights by the homr contributors, https://github.com/liebharc/homr, licensed under CC BY-SA 4.0（LICENSE_WEIGHTS.md）。模型首次识谱时从 Hugging Face 下载，不包含在本目录中。
- 其它组件：onnxruntime-web 1.31.1 (MIT, Copyright (c) Microsoft Corporation)、OpenCV.js 5.0.0 (Apache-2.0)、PDF.js 6.5.438 (Apache-2.0)，见 `licenses/`。
