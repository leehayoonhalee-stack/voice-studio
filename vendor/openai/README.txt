openai (official OpenAI JS SDK) 7.71.0 — browser ESM bundle, Apache-2.0 (LICENSE.txt).
Used by js/engine/llm/providers.js with { dangerouslyAllowBrowser: true }; the API key is the user's own and
stays on the device. Loaded lazily only when the GPT provider is used.

Rebuild:
  npm i openai@7.71.0 esbuild
  echo "export { default, OpenAI, APIError, APIConnectionError, APIConnectionTimeoutError, APIUserAbortError, AuthenticationError, PermissionDeniedError, NotFoundError, RateLimitError, BadRequestError, InternalServerError, UnprocessableEntityError, ConflictError } from 'openai';" > entry.mjs
  npx esbuild entry.mjs --bundle --format=esm --platform=browser --minify --legal-comments=eof --outfile=sdk.js
