vendor/anthropic/sdk.js — esbuild browser ESM bundle of the official @anthropic-ai/sdk 1.17.0 (Apache-2.0).
Exports: default (Anthropic class) + all named exports (Anthropic.AuthenticationError etc. are static on the class).
Rebuild: npm i @anthropic-ai/sdk esbuild
  printf "export { default, default as Anthropic } from '@anthropic-ai/sdk';\nexport * from '@anthropic-ai/sdk';\n" > e.js
  npx esbuild e.js --bundle --format=esm --platform=browser --minify --legal-comments=eof --outfile=sdk.js
