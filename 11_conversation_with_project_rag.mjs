import fs from 'node:fs';
import path from 'node:path';
import 'dotenv/config';
import OpenAI from '/Users/mikeshestakov/eliza/node_modules/openai/index.mjs';

const BUNDLE_DIR = '/Users/mikeshestakov/dialogs/prototype/minimal_request_bundle';
const FILES = {
  systemPrompt: path.join(BUNDLE_DIR, '01_system_prompt.md'),
  projectConfig: path.join(BUNDLE_DIR, '03_project_config.json'),
  caseState: path.join(BUNDLE_DIR, '04_case_state.json'),
  contactStatus: path.join(BUNDLE_DIR, '05_contact_status.json'),
  caseStatusFlow: path.join(BUNDLE_DIR, '07_case_status_flow.json'),
  vectorState: path.join(BUNDLE_DIR, '06_vector_store_state.json'),
};

const apiKey = process.env.ELIZA_KEY;
const baseURL = process.env.ELIZA_BASE_URL ?? 'https://api.eliza.yandex.net/openai/v1';
const model = process.env.ELIZA_RESPONSES_MODEL ?? 'gpt-5.4-mini';
const input = process.argv.slice(2).join(' ').trim() || 'Начни переписку первым сообщением блогеру.';

if (!apiKey) {
  console.error('Missing ELIZA_KEY in .env or environment');
  process.exit(1);
}

const vectorState = readJson(FILES.vectorState);
if (!vectorState.vector_store_id) {
  console.error(`Missing vector_store_id in ${FILES.vectorState}. Run 10_index_project_knowledge.mjs first.`);
  process.exit(1);
}

const client = new OpenAI({
  apiKey,
  baseURL,
  defaultHeaders: {
    'Need-Raw-Answer': 'true',
  },
});

const bundle = buildBundle();
const conversation = await client.conversations.create({
  metadata: {
    flow: 'project-rag',
    project_id: bundle.projectConfig.project_id,
    case_id: bundle.caseState.case_id,
  },
});

await client.conversations.items.create(conversation.id, {
  items: buildBootstrapItems(bundle),
});

const response = await client.responses.create({
  model,
  conversation: conversation.id,
  input,
  tools: [
    {
      type: 'file_search',
      vector_store_ids: [bundle.vectorState.vector_store_id],
      max_num_results: 4,
      ranking_options: {
        ranker: 'auto',
        score_threshold: 0.72,
      },
    },
  ],
  tool_choice: 'auto',
  max_tool_calls: 1,
  include: ['file_search_call.results'],
  prompt_cache_key: `project-rag:${model}:${bundle.projectConfig.project_id}:${bundle.vectorState.vector_store_id}`,
  prompt_cache_retention: '24h',
});

console.log(JSON.stringify({
  conversation_id: conversation.id,
  response_id: response.id,
  input,
  output_text: extractOutputText(response),
  file_search_calls: extractFileSearchCalls(response),
}, null, 2));

function buildBundle() {
  return {
    systemPrompt: readText(FILES.systemPrompt),
    projectConfig: readJson(FILES.projectConfig),
    caseState: readJson(FILES.caseState),
    contactStatus: readJson(FILES.contactStatus),
    caseStatusFlow: readJson(FILES.caseStatusFlow),
    vectorState: readJson(FILES.vectorState),
  };
}

function buildBootstrapItems(bundle) {
  return [
    {
      type: 'message',
      role: 'system',
      content: bundle.systemPrompt,
    },
    {
      type: 'message',
      role: 'developer',
      content: `PROJECT_CONFIG_JSON\n${JSON.stringify(bundle.projectConfig, null, 2)}`,
    },
    {
      type: 'message',
      role: 'developer',
      content: `CONTACT_STATUS_JSON\n${JSON.stringify(bundle.contactStatus, null, 2)}`,
    },
    {
      type: 'message',
      role: 'developer',
      content: `CASE_STATE_JSON\n${JSON.stringify(bundle.caseState, null, 2)}`,
    },
    {
      type: 'message',
      role: 'developer',
      content: `CASE_STATUS_FLOW_JSON\n${JSON.stringify(bundle.caseStatusFlow, null, 2)}`,
    },
    {
      type: 'message',
      role: 'developer',
      content: JSON.stringify(
        {
          runtime_task: {
            mode: input === 'Начни переписку первым сообщением блогеру.'
              ? 'start_outreach'
              : 'reply_to_incoming_message',
            latest_incoming_message: input === 'Начни переписку первым сообщением блогеру.' ? null : input,
          },
          response_json_shape: {
            draft_message: 'string',
            should_reply_now: true,
            state_changed: false,
            case_status: 'new|negotiating|finalized|blocked|needs_human_review',
            fact_updates: {},
            flags: {
              blogger_requires_prepay: false,
              smz_refuses_tgads: false,
              needs_human_review: false,
            },
            summary_update: 'short string or empty string',
          },
          update_policy: {
            update_case_only: true,
            update_contact_memory_now: false,
          },
        },
        null,
        2,
      ),
    },
  ];
}

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8').trim();
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function extractOutputText(payload) {
  if (typeof payload?.output_text === 'string' && payload.output_text.length > 0) {
    return payload.output_text;
  }

  for (const item of payload?.output ?? []) {
    if (item?.type !== 'message') continue;
    for (const content of item.content ?? []) {
      if (content?.type === 'output_text' && typeof content.text === 'string') {
        return content.text;
      }
    }
  }

  return null;
}

function extractFileSearchCalls(payload) {
  return (payload?.output ?? [])
    .filter((item) => item?.type === 'file_search_call')
    .map((item) => ({
      id: item.id,
      status: item.status,
      queries: item.queries ?? [],
      results: (item.results ?? []).map((result) => ({
        file_id: result.file_id ?? null,
        filename: result.filename ?? null,
        score: result.score ?? null,
      })),
    }));
}
