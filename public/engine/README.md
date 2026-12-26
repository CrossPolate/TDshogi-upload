# 第三方组件：Fairy-Stockfish（WASM）

本目录是 [Fairy-Stockfish](https://github.com/fairy-stockfish/Fairy-Stockfish) 的 WebAssembly 构建，
按 **GPL-3.0** 授权（全文见 `Copying.txt`，作者见 `AUTHORS`），不适用仓库根目录的 MIT 许可证。

- 来源：npm 包 `fairy-stockfish-nnue.wasm@1.1.12`，`stockfish.js` / `.wasm` / `.worker.js` 未做修改
- 对应源码：https://github.com/fairy-stockfish/fairy-stockfish.wasm
  （该版本的提交 `b2e693ef1e111233ce3fb40685921708b3276ed6`）

引擎只在浏览器的 Web Worker 里运行，与主程序通过消息通信。更新引擎时请同步修改上面的版本号与提交号。
