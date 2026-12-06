vendor/clone — offline voice cloning runtime (owned by the clone engineer)

transformers-chatterbox.js   esbuild ESM bundle of @huggingface/transformers 4.3.2
                             (exports: env, AutoTokenizer, PreTrainedTokenizer, ChatterboxModel, Tensor) incl. onnxruntime-web JS
ort-wasm-simd-threaded.asyncify.{mjs,wasm}
                             onnxruntime-web 1.31.0-dev.20260914 WASM runtime (used for WebGPU + WASM EP)
Model weights are NOT here: onnx-community/chatterbox-multilingual-ONNX (MIT) is downloaded once from
huggingface.co into Cache Storage "voice-studio-clone-v1" by js/engine/backends/clone-local.js.

Rebuild: npm i @huggingface/transformers@4.3.2 esbuild
  echo "export { env, AutoTokenizer, PreTrainedTokenizer, ChatterboxModel, Tensor } from '@huggingface/transformers';" > e.js
  npx esbuild e.js --bundle --format=esm --platform=browser --minify --legal-comments=eof --outfile=transformers-chatterbox.js
  cp node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.{mjs,wasm} .
