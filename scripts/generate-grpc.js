#!/usr/bin/env node
// Generated codecs are committed and shipped, so consumers need no protoc.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const sdk = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const protoRoot = path.resolve(process.env.THREADIFY_PROTO_ROOT || path.join(sdk, '..', 'proto'));
const destination = path.join(sdk, 'src', 'generated');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'threadify-protobuf-'));
function files(directory, prefix = '') {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const relative = path.join(prefix, entry.name);
    return entry.isDirectory() ? files(path.join(directory, entry.name), relative) : [relative];
  }).sort();
}
try {
  execFileSync(process.env.PROTOC || 'protoc', [
    `--proto_path=${protoRoot}`,
    `--plugin=protoc-gen-ts=${path.join(sdk, 'node_modules', '@protobuf-ts', 'plugin', 'bin', 'protoc-gen-ts')}`,
    `--ts_out=${temporary}`,
    '--ts_opt=output_javascript,force_client_none,optimize_code_size,long_type_string',
    path.join(protoRoot, 'threadify', 'v1', 'sdk.proto')
  ], { stdio: 'inherit' });
  for (const file of files(temporary)) {
    const filename = path.join(temporary, file);
    // Native ESM requires explicit extensions; preserve identical declaration imports.
    const source = fs.readFileSync(filename, 'utf8').replace(/from (["'])(\.{1,2}\/[^"']+)(\1)/g,
      (_match, quote, name) => `from ${quote}${name.endsWith('.js') ? name : name + '.js'}${quote}`);
    fs.writeFileSync(filename, source);
  }
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(destination) || JSON.stringify(files(temporary)) !== JSON.stringify(files(destination)) ||
        files(temporary).some(file => !fs.readFileSync(path.join(temporary, file)).equals(fs.readFileSync(path.join(destination, file))))) {
      throw new Error('Generated gRPC codecs differ from the shared schema; run npm run generate:grpc');
    }
  } else {
    fs.rmSync(destination, { recursive: true, force: true });
    fs.cpSync(temporary, destination, { recursive: true });
  }
} finally { fs.rmSync(temporary, { recursive: true, force: true }); }
