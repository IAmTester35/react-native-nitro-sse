// Adjusts the type files `bob build` writes to lib/typescript. Runs after `bob build`.
// 1. Removes the declaration maps, and the comments that reference them: they are always emitted, but the package
//    publishes neither them nor the sources they point to.
// 2. Adds the file extension to relative imports. The files are ES modules, so with `moduleResolution` `node16`
//    or `nodenext` TypeScript does not find a module without it. An import of a directory is left as it is: `src`
//    has none, and `yarn check:esm` would fail on it.
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'lib', 'typescript');

const relativeSpecifier = /(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.[^'"\n]*)\2/g;

let changed = 0;
for (const name of readdirSync(output, { recursive: true })) {
  const file = join(output, name);
  if (name.endsWith('.d.ts.map')) {
    rmSync(file);
  } else if (name.endsWith('.d.ts')) {
    const text = readFileSync(file, 'utf8');
    const fixed = text
      .replace(/\/\/# sourceMappingURL=\S+\s*$/, '')
      .replace(relativeSpecifier, (match, before, quote, specifier) =>
        existsSync(resolve(dirname(file), `${specifier}.d.ts`))
          ? `${before}${quote}${specifier}.js${quote}`
          : match
      );
    if (fixed !== text) {
      writeFileSync(file, fixed);
      changed++;
    }
  }
}
console.log(`Adjusted ${changed} type files of lib/typescript`);
