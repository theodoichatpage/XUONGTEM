const { copyFileSync, mkdirSync, readdirSync } = require('node:fs');
const { dirname, join } = require('node:path');

const output = 'web/pixel/ocr-assets';
const library = dirname(require.resolve('tesseract.js/package.json'));
const core = dirname(require.resolve('tesseract.js-core/package.json'));
const vietnamese = dirname(require.resolve('@tesseract.js-data/vie/package.json'));

mkdirSync(output, { recursive: true });
for (const file of ['worker.min.js', 'tesseract.esm.min.js']) {
  copyFileSync(join(library, 'dist', file), join(output, file));
}

const coreFiles = readdirSync(core).filter(file => /-lstm\.wasm(?:\.js)?$/.test(file));
if (!coreFiles.some(file => file.endsWith('.wasm.js'))) throw Error('Missing OCR WebAssembly');
for (const file of coreFiles) copyFileSync(join(core, file), join(output, file));
copyFileSync(join(vietnamese, '4.0.0_best_int', 'vie.traineddata.gz'), join(output, 'vie.traineddata.gz'));
copyFileSync(join(library, 'LICENSE.md'), join(output, 'TESSERACT-LICENSE.md'));
