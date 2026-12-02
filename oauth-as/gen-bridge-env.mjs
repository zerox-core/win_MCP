import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const source = new URL('./.env.oauth-as', import.meta.url);
const target = new URL('../.env.oauth-bridge', import.meta.url);

function envLine(key, value) {
  if (!/[\r\n\0]/.test(value)) {
    for (const quote of ['', ...[34, 39, 96].map(code => String.fromCharCode(code))]) {
      const line = `${key}=${quote}${value}${quote}`;
      if (parseEnv(line)[key] === value) return line;
    }
  }
  console.error(`Cannot serialize ${key} on a single dotenv line.`);
  process.exit(1);
}

function main() {
  const sourceValues = parseEnv(readFileSync(source, 'utf8'));
  function required(key) {
    const value = sourceValues[key];
    if (!value?.trim()) {
      console.error(`Missing or empty required key: ${key}`);
      process.exit(1);
    }
    return value;
  }

  const entries = [
    ['BRIDGE_RESOURCE_URL', required('AS_RESOURCE_URL')],
    ['BRIDGE_PORT', '3010'],
    ['BRIDGE_ISSUER', required('AS_ISSUER')],
    ['BRIDGE_INTROSPECTION_URL', 'http://127.0.0.1:3011/introspect'],
    ['BRIDGE_INTROSPECTION_CLIENT_ID', required('AS_INTROSPECTION_CLIENT_ID')],
    ['BRIDGE_INTROSPECTION_CLIENT_SECRET', required('AS_INTROSPECTION_CLIENT_SECRET')],
    ['BRIDGE_GEMINI_CLIENT_ID', required('AS_GEMINI_CLIENT_ID')],
    ['BRIDGE_ALLOWED_SUBJECT', required('AS_ALLOWED_SUBJECT')],
  ];

  const content = entries.map(([key, value]) => envLine(key, value)).join('\n') + '\n';
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) {
    console.error('Refusing to overwrite a linked or non-regular bridge file.');
    process.exit(1);
  }
  writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
  console.log(`Keys written: ${entries.length}`);
  for (const [key, value] of entries) console.log(`${key} length=${value.length}`);
}

try {
  main();
} catch {
  console.error('Could not read the authorization configuration or write the bridge configuration.');
  process.exitCode = 1;
}
