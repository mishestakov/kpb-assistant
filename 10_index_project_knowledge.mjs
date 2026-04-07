import fs from 'node:fs';
import path from 'node:path';
import 'dotenv/config';
import OpenAI from '/Users/mikeshestakov/eliza/node_modules/openai/index.mjs';

const BUNDLE_DIR = '/Users/mikeshestakov/dialogs/prototype/minimal_request_bundle';
const VECTOR_STATE_PATH = path.join(BUNDLE_DIR, '06_vector_store_state.json');
const KNOWLEDGE_PATH = path.join(BUNDLE_DIR, '02_project_knowledge_file.md');

const apiKey = process.env.ELIZA_KEY;
const baseURL = process.env.ELIZA_BASE_URL ?? 'https://api.eliza.yandex.net/openai/v1';

if (!apiKey) {
  console.error('Missing ELIZA_KEY in .env or environment');
  process.exit(1);
}

if (!fs.existsSync(KNOWLEDGE_PATH)) {
  console.error(`Knowledge file not found: ${KNOWLEDGE_PATH}`);
  process.exit(1);
}

const client = new OpenAI({
  apiKey,
  baseURL,
  defaultHeaders: {
    'Need-Raw-Answer': 'true',
  },
});

const vectorState = readJson(VECTOR_STATE_PATH);
let vectorStoreId = vectorState.vector_store_id ?? null;

if (!vectorStoreId) {
  const vectorStore = await client.vectorStores.create({
    name: 'chernogolovka-project-kb',
    metadata: {
      domain: 'creator_outreach',
      project_id: 'chernogolovka_ny_cola_2025',
      source_kind: 'markdown',
    },
  });

  vectorStoreId = vectorStore.id;
}

const uploaded = await client.vectorStores.files.uploadAndPoll(
  vectorStoreId,
  fs.createReadStream(KNOWLEDGE_PATH),
  { pollIntervalMs: 2000 },
);

const nextState = {
  vector_store_id: vectorStoreId,
  knowledge_file: path.basename(KNOWLEDGE_PATH),
  file_id: uploaded.id,
  file_status: uploaded.status,
  updated_at: new Date().toISOString(),
};

fs.writeFileSync(VECTOR_STATE_PATH, `${JSON.stringify(nextState, null, 2)}\n`, 'utf8');

console.log(JSON.stringify(nextState, null, 2));

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}
