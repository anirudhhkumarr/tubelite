// mdLoader.js
// Node.js ESM loader hook so `import template from './prompts/*.md'` works in `node --test`
// the same way Wrangler's `[[rules]] type = "Text"` bundles Markdown files on Cloudflare Workers.

import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file://') && url.endsWith('.md')) {
      const content = readFileSync(fileURLToPath(url), 'utf8');
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(content)};`
      };
    }
    return nextLoad(url, context);
  }
});
