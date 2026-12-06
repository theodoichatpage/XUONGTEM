const fs = require('node:fs');
const path = require('node:path');
const { deflateRawSync } = require('node:zlib');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'extension');
const output = path.join(root, 'web');
const files = fs.readdirSync(source, { withFileTypes: true })
  .filter(entry => entry.isFile() && /^(manifest\.json|[a-z0-9-]+\.(js|css|html))$/.test(entry.name))
  .map(entry => entry.name)
  .sort();
const manifest = JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'), 'utf8'));

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Write conventional ZIP records with fixed timestamps so builds are reproducible.
function zip(names) {
  const entries = [];
  const directory = [];
  let offset = 0;
  for (const file of names) {
    const name = Buffer.from('Xuong-Tem-Extension/' + file);
    const input = fs.readFileSync(path.join(source, file));
    const data = deflateRawSync(input);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc32(input), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(input.length, 22);
    header.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4, 30);
    record.writeUInt32LE(offset, 42);
    entries.push(header, name, data);
    directory.push(record, name);
    offset += header.length + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.reduce((length, item) => length + item.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, ...directory, end]);
}

fs.writeFileSync(path.join(output, 'extension-latest.zip'), zip(files));
fs.writeFileSync(path.join(output, 'extension-version.json'), JSON.stringify({ version: manifest.version }) + '\n');
