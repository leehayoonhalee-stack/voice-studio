// llm/local.worker.js — runs WebLLM (MLC) inference off the main thread. All logic lives in local.js;
// this file only hosts the engine handler. Library: vendor/webllm/web-llm.js (@mlc-ai/web-llm 0.2.89,
// Apache-2.0, cache scopes renamed to 'voice-studio-llm-v1/*').
import { WebWorkerMLCEngineHandler } from '../../../vendor/webllm/web-llm.js';

const handler = new WebWorkerMLCEngineHandler();
self.onmessage = (msg) => handler.onmessage(msg);
