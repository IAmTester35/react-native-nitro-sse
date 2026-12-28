// `bob build` always emits declaration maps, but the package publishes neither them nor the sources they
// point to. Removes the maps from lib/typescript, and the comments that reference them. Runs after `bob build`.
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'lib', 'typescript');

let cleaned = 0;
for (const name of readdirSync(output, { recursive: true })) {
  const file = join(output, name);
  if (name.endsWith('.d.ts.map')) {
    rmSync(file);
  } else if (name.endsWith('.d.ts')) {
    const text = readFileSync(file, 'utf8');
    const withoutComment = text.replace(/\/\/# sourceMappingURL=\S+\s*$/, '');
    if (withoutComment !== text) {
      writeFileSync(file, withoutComment);
      cleaned++;
    }
  }
}
console.log(
  `Removed the declaration map reference from ${cleaned} files of lib/typescript`
);
