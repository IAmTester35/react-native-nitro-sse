// Checks the built output in lib. Run `yarn prepare` first.
// 1. Every relative specifier in lib/module is fully specified and names an existing file (strict ESM).
// 2. The Web entry imports in Node and never reaches the native packages.
// 3. The package and its `/web` subpath import by name in Node, as in server-side rendering: `exports` picks
//    the Web entry for both.
// 4. No built file points at a source map: the package does not publish them.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'lib', 'module');
const entries = ['index.js', 'index.native.js', 'index.web.js'];
const webEntry = 'index.web.js';
const nativePackages = ['react-native', 'react-native-nitro-modules'];
const jsExtensions = ['.js', '.mjs', '.cjs', '.json'];

// `import`/`export ... from` statements and side-effect imports, then `import()` and `require()`
const specifierPatterns = [
  /^[ \t]*(?:import|export)\b(?:[^'";]*?\bfrom)?[ \t\n]*['"]([^'"\n]+)['"]/gm,
  /\b(?:import|require)\s*\(\s*['"]([^'"\n]+)['"]/g,
];

const failures = [];
const show = (file) => relative(output, file);
const isFile = (file) => existsSync(file) && statSync(file).isFile();

function specifiersOf(file) {
  // Comments may quote import statements (usage examples)
  const code = readFileSync(file, 'utf8').replace(
    /^[ \t]*(?:\/\*[\s\S]*?\*\/|\/\/.*)/gm,
    ''
  );
  return specifierPatterns.flatMap((pattern) =>
    Array.from(code.matchAll(pattern), (match) => match[1])
  );
}

/** Modules and packages reachable from `entry` through relative imports. */
function graphOf(entry) {
  const modules = new Set([join(output, entry)]);
  const packages = new Map();
  for (const file of modules) {
    for (const specifier of specifiersOf(file)) {
      if (!specifier.startsWith('.')) {
        packages.set(specifier, show(file));
        continue;
      }
      const target = resolve(dirname(file), specifier);
      // Also follow an extensionless specifier the way lenient bundlers do
      const found = [target, `${target}.js`].find(isFile);
      if (found) modules.add(found);
    }
  }
  return { modules: [...modules].map(show), packages };
}

if (!isFile(join(output, webEntry))) {
  console.error(`check-esm-entry: ${output} is not built. Run yarn prepare.`);
  process.exit(1);
}

const files = readdirSync(output, { recursive: true })
  .filter((name) => name.endsWith('.js'))
  .map((name) => join(output, name));
let relativeCount = 0;
for (const file of files) {
  for (const specifier of specifiersOf(file)) {
    if (!specifier.startsWith('.')) continue;
    relativeCount++;
    if (
      !jsExtensions.includes(extname(specifier)) ||
      !isFile(resolve(dirname(file), specifier))
    ) {
      failures.push(
        `${show(file)}: '${specifier}' is not a fully specified path to a file`
      );
    }
  }
}
console.log(
  `Checked ${relativeCount} relative specifiers in ${files.length} files of lib/module`
);

for (const entry of entries) {
  const { modules, packages } = graphOf(entry);
  console.log(`\nGraph of ${entry}:`);
  console.log(`  modules: ${modules.sort().join(', ')}`);
  console.log(`  packages: ${[...packages.keys()].sort().join(', ')}`);
  if (entry !== webEntry) continue;
  for (const [specifier, importer] of packages) {
    if (
      nativePackages.some(
        (name) => specifier === name || specifier.startsWith(`${name}/`)
      )
    ) {
      failures.push(`${webEntry} reaches '${specifier}' through ${importer}`);
    }
  }
}

try {
  await import(pathToFileURL(join(output, webEntry)).href);
  console.log(`\nImported ${webEntry} in Node`);
} catch (error) {
  failures.push(`${webEntry} cannot be imported: ${error.message}`);
}

const { name: packageName } = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf8')
);
for (const specifier of [packageName, `${packageName}/web`]) {
  try {
    const entry = import.meta.resolve(specifier);
    if (entry !== pathToFileURL(join(output, webEntry)).href) {
      failures.push(`Node resolves '${specifier}' to ${entry}, not ${webEntry}`);
    }
    await import(specifier);
    console.log(`Imported '${specifier}' in Node`);
  } catch (error) {
    failures.push(`'${specifier}' cannot be imported: ${error.message}`);
  }
}

const lib = join(root, 'lib');
const pointingAtMap = readdirSync(lib, { recursive: true }).filter(
  (name) =>
    /\.(js|d\.ts)$/.test(name) &&
    readFileSync(join(lib, name), 'utf8').includes('//# sourceMappingURL=')
);
if (pointingAtMap.length > 0) {
  failures.push(
    `${pointingAtMap.length} built files point at a source map that is not published, e.g. ${pointingAtMap[0]}`
  );
}

if (failures.length > 0) {
  console.error(`\ncheck-esm-entry failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log('check-esm-entry passed');
