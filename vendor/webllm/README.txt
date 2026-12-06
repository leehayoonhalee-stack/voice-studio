@mlc-ai/web-llm 0.2.89 — browser ESM bundle, Apache-2.0 (LICENSE.txt). Runs the optional "기기 안 AI".
Local change: Cache Storage scope names renamed 'webllm/{model,wasm,config}' → 'voice-studio-llm-v1/{model,wasm,config}'
so the app's caches are clearly named and sw.js can keep them (keep every cache whose name starts with 'voice-studio-llm-v1').

libs/*.wasm — compiled MLC model library for Gemma 4 E2B (the chosen "기기 안 AI" model) (WebGPU) copied unchanged from
  https://github.com/mlc-ai/binary-mlc-llm-libs (web-llm-models/v0_2_87/base/), Apache-2.0,
so nothing is fetched from GitHub at runtime. Weights are NOT re-hosted: they load at runtime from the official
mlc-ai repos on Hugging Face, pinned to a commit (see js/engine/llm/local.js LOCAL_MODELS).

Rebuild:
  npm i @mlc-ai/web-llm@0.2.89 esbuild
  echo 'export { WebWorkerMLCEngine, CreateWebWorkerMLCEngine, WebWorkerMLCEngineHandler, MLCEngine, prebuiltAppConfig, hasModelInCache, deleteModelAllInfoInCache } from "@mlc-ai/web-llm";' > entry.mjs
  npx esbuild entry.mjs --bundle --format=esm --platform=browser --minify --legal-comments=eof --outfile=out.js
  sed -e 's#"webllm/config"#"voice-studio-llm-v1/config"#g; s#"webllm/model"#"voice-studio-llm-v1/model"#g; s#"webllm/wasm"#"voice-studio-llm-v1/wasm"#g' out.js > web-llm.js
