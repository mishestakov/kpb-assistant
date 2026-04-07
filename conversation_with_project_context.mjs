import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as inputStream, stdout as outputStream } from 'node:process';
import OpenAI from '/Users/mikeshestakov/eliza/node_modules/openai/index.mjs';

const BUNDLE_DIR = '/Users/mikeshestakov/dialogs/prototype/minimal_request_bundle';
const SHARED_DIR = path.join(BUNDLE_DIR, 'shared');
const PROJECTS_DIR = path.join(BUNDLE_DIR, 'projects');
const ELIZA_ENV_PATH = '/Users/mikeshestakov/eliza/.env';

loadEnvFile(ELIZA_ENV_PATH);

const apiKey = process.env.ELIZA_KEY;
const baseURL = process.env.ELIZA_BASE_URL ?? 'https://api.eliza.yandex.net/openai/v1';
const model = process.env.ELIZA_RESPONSES_MODEL ?? 'gpt-5.4-mini';
const cli = parseCliArgs(process.argv.slice(2));
const projectKey = cli.project;
const projectDir = path.join(PROJECTS_DIR, projectKey);
const LOGS_DIR = path.join(BUNDLE_DIR, 'logs', projectKey);
const FILES = {
  systemPrompt: path.join(SHARED_DIR, 'system_prompt.md'),
  agencyKnowledge: path.join(SHARED_DIR, 'agency_knowledge.md'),
  agencyOperatingRules: path.join(SHARED_DIR, 'agency_operating_rules.md'),
  contactStatusTemplate: path.join(SHARED_DIR, 'contact_status.template.json'),
  caseStateTemplate: path.join(projectDir, 'case_state.template.json'),
  projectKnowledge: path.join(projectDir, 'project_knowledge.md'),
  projectMeta: path.join(projectDir, 'project_meta.json'),
  projectRules: path.join(projectDir, 'project_rules.md')
};
const initialInput = cli.initialInput || 'Начни переписку первым сообщением блогеру.';

if (!apiKey) {
  console.error('Missing ELIZA_KEY in .env or environment');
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
    flow: 'project-context',
    project_id: bundle.projectMeta.project_id,
    case_id: bundle.caseState.case_id,
  },
});

fs.mkdirSync(LOGS_DIR, { recursive: true });
const sessionStartedAt = new Date().toISOString().replace(/[:.]/g, '-');
const sessionLogPath = path.join(LOGS_DIR, `${sessionStartedAt}__${conversation.id}.jsonl`);

let lastCaseStateItemId = null;
let lastRuntimeTaskItemId = null;

await bootstrapConversation();

const rl = readline.createInterface({
  input: inputStream,
  output: outputStream,
});

console.log(`conversation_id=${conversation.id}`);
console.log(`project=${projectKey}`);
console.log(`log_file=${sessionLogPath}`);
console.log('Type blogger messages below. Commands: /exit');

await runTurn(initialInput);

while (true) {
  const userText = (await rl.question('\nyou> ')).trim();
  if (!userText) continue;
  if (userText === '/exit') break;
  await runTurn(userText);
}

rl.close();

function buildBundle() {
  return {
    systemPrompt: readText(FILES.systemPrompt),
    agencyKnowledge: readText(FILES.agencyKnowledge),
    agencyOperatingRules: readText(FILES.agencyOperatingRules),
    projectKnowledge: readText(FILES.projectKnowledge),
    projectMeta: readJson(FILES.projectMeta),
    projectRules: readText(FILES.projectRules),
    caseState: readJson(FILES.caseStateTemplate),
    contactStatus: readJson(FILES.contactStatusTemplate)
  };
}

function buildBootstrapItems(bundle) {
  return [
    { role: 'system', content: bundle.systemPrompt },
    { role: 'developer', content: `AGENCY_KNOWLEDGE_MD\n${bundle.agencyKnowledge}` },
    { role: 'developer', content: `AGENCY_OPERATING_RULES_MD\n${bundle.agencyOperatingRules}` },
    { role: 'developer', content: `PROJECT_META_JSON\n${JSON.stringify(bundle.projectMeta, null, 2)}` },
    { role: 'developer', content: `PROJECT_KNOWLEDGE_MD\n${bundle.projectKnowledge}` },
    { role: 'developer', content: `PROJECT_RULES_MD\n${bundle.projectRules}` },
    { role: 'developer', content: `CONTACT_STATUS_JSON\n${JSON.stringify(bundle.contactStatus, null, 2)}` },
  ];
}

function buildRuntimeTask(mode, latestIncomingMessage) {
  return {
    runtime_task: {
      mode,
      latest_incoming_message: latestIncomingMessage,
    },
    response_json_shape: {
      draft_message: 'string',
      should_reply_now: true,
      state_changed: false,
      case_status: 'new|negotiating|ready_for_manager|finalized|blocked|needs_human_review',
      fact_updates: {},
      flags: {
        blogger_requires_prepay: false,
        smz_refuses_tgads: false,
        blogger_refuses_sticker_pack: false,
        blogger_requires_physical_product_only: false,
        needs_human_review: false,
      },
      summary_update: 'short string or empty string',
    },
    update_policy: {
      update_case_only: true,
      update_contact_memory_now: false,
    },
  };
}

async function runTurn(turnInput) {
  const mode = turnInput === initialInput ? 'start_outreach' : 'reply_to_incoming_message';
  lastCaseStateItemId = await replaceContextItem(
    conversation.id,
    lastCaseStateItemId,
    `CASE_STATE_JSON\n${JSON.stringify(bundle.caseState, null, 2)}`,
  );
  lastRuntimeTaskItemId = await replaceRuntimeTaskItem(
    conversation.id,
    lastRuntimeTaskItemId,
    JSON.stringify(buildRuntimeTask(mode, mode === 'reply_to_incoming_message' ? turnInput : null), null, 2),
  );

  const response = await client.responses.create({
    model,
    conversation: conversation.id,
    input: turnInput,
    prompt_cache_key: `project-context:${model}:${bundle.projectMeta.project_id}`,
    prompt_cache_retention: '24h',
  });

  const outputText = extractOutputText(response);
  let parsed = null;

  try {
    parsed = JSON.parse(outputText);
  } catch {
    parsed = null;
  }

  appendLogEntry({
    timestamp: new Date().toISOString(),
    conversation_id: conversation.id,
    mode,
    input: turnInput,
    raw_output_text: outputText,
    parsed_output: parsed,
    usage: response.usage ?? null,
    response_id: response.id ?? null,
  });

  if (parsed) {
    updateCaseStateFromParsed(parsed);
  }

  if (parsed) {
    console.log('\n=== Assistant JSON ===');
    console.log(JSON.stringify(parsed, null, 2));
    if (parsed.draft_message) {
      console.log('\n=== Draft Message ===');
      console.log(parsed.draft_message);
    }
  } else {
    console.log('\n=== Raw Output ===');
    console.log(outputText);
  }

  if (response.usage) {
    console.log('\n=== Usage ===');
    console.log(JSON.stringify(response.usage, null, 2));
  }
}

async function replaceRuntimeTaskItem(conversationId, currentItemId, content) {
  return replaceContextItem(conversationId, currentItemId, content);
}

async function replaceContextItem(conversationId, currentItemId, content) {
  if (currentItemId) {
    await client.conversations.items.delete(currentItemId, {
      conversation_id: conversationId,
    });
  }

  const created = await client.conversations.items.create(conversationId, {
    items: [
      {
        type: 'message',
        role: 'developer',
        content,
      },
    ],
  });

  return created.data?.[0]?.id ?? null;
}

async function bootstrapConversation() {
  for (const item of buildBootstrapItems(bundle)) {
    await client.conversations.items.create(conversation.id, {
      items: [
        {
          type: 'message',
          role: item.role,
          content: item.content,
        },
      ],
    });
  }

  lastCaseStateItemId = await replaceContextItem(
    conversation.id,
    null,
    `CASE_STATE_JSON\n${JSON.stringify(bundle.caseState, null, 2)}`,
  );
  lastRuntimeTaskItemId = await replaceRuntimeTaskItem(
    conversation.id,
    null,
    JSON.stringify(buildRuntimeTask('start_outreach', null), null, 2),
  );
}

function updateCaseStateFromParsed(parsed) {
  const nextState = structuredClone(bundle.caseState);
  const updates = parsed.fact_updates && typeof parsed.fact_updates === 'object' ? parsed.fact_updates : {};

  if (Object.hasOwn(updates, 'available_dates')) {
    const originalAvailability = updates.available_dates;
    updates.available_dates = normalizeAvailableDates(originalAvailability, bundle.projectMeta.placement_after_date);

    if (!Object.hasOwn(updates, 'availability_note')) {
      const inferredAvailabilityNote = inferAvailabilityNote(originalAvailability);
      if (inferredAvailabilityNote) {
        updates.availability_note = inferredAvailabilityNote;
      }
    }
  }

  if (Object.hasOwn(updates, 'placement_format')) {
    const coercedPlacement = coercePlacementUpdate(updates.placement_format);
    delete updates.placement_format;

    if (coercedPlacement.placement_format !== undefined) {
      updates.placement_format = coercedPlacement.placement_format;
    }

    if (coercedPlacement.supported_formats !== undefined && !Object.hasOwn(updates, 'supported_formats')) {
      updates.supported_formats = coercedPlacement.supported_formats;
    }
  }

  if (Object.hasOwn(updates, 'supported_formats')) {
    updates.supported_formats = normalizeSupportedFormats(updates.supported_formats);
  }

  for (const [key, value] of Object.entries(updates)) {
    nextState.known_facts[key] = value;
  }

  if (updates.placement_format && !Object.hasOwn(updates, 'base_price_rub')) {
    const quoted = {
      ...(nextState.known_facts.quoted_prices_rub ?? {}),
      ...(updates.quoted_prices_rub ?? {}),
    };
    if (quoted[updates.placement_format] != null) {
      nextState.known_facts.base_price_rub = quoted[updates.placement_format];
    }
  }

  if (typeof parsed.case_status === 'string' && parsed.case_status) {
    nextState.case_status = parsed.case_status;
  }

  if (typeof parsed.summary_update === 'string' && parsed.summary_update.trim()) {
    nextState.summary = parsed.summary_update.trim();
  }

  const flags = parsed.flags && typeof parsed.flags === 'object' ? parsed.flags : {};
  const blockers = new Set(nextState.blockers ?? []);

  syncBlocker(blockers, flags.blogger_requires_prepay === true, 'blogger_requires_prepay');
  syncBlocker(blockers, flags.smz_refuses_tgads === true, 'smz_refuses_tgads');
  syncBlocker(blockers, flags.blogger_refuses_sticker_pack === true, 'blogger_refuses_sticker_pack');
  syncBlocker(blockers, flags.blogger_requires_physical_product_only === true, 'blogger_requires_physical_product_only');

  if (updates.accepts_postpay === true) {
    blockers.delete('blogger_requires_prepay');
  }

  nextState.blockers = Array.from(blockers);
  nextState.needs_human_review = flags.needs_human_review === true || nextState.case_status === 'needs_human_review';

  if (updates.accepts_postpay === true && nextState.blockers.length === 0 && ['blocked', 'needs_human_review'].includes(nextState.case_status)) {
    nextState.case_status = 'negotiating';
    nextState.needs_human_review = false;
  }

  bundle.caseState = nextState;
}

function normalizeSupportedFormats(value) {
  const allowed = new Set(['photo_post', 'video_post', 'found_items_post']);
  const rawItems = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];

  return Array.from(
    new Set(
      rawItems.filter((item) => typeof item === 'string' && allowed.has(item))
    )
  );
}

function coercePlacementUpdate(value) {
  const normalized = normalizeSupportedFormats(value);

  if (normalized.length === 1) {
    return { placement_format: normalized[0] };
  }

  if (normalized.length > 1) {
    return { supported_formats: normalized };
  }

  return {};
}


function normalizeAvailableDates(value, afterDate) {
  if (!Array.isArray(value)) return value;

  const after = typeof afterDate === 'string' ? new Date(`${afterDate}T00:00:00Z`) : null;
  const year = after ? after.getUTCFullYear() : null;
  const month = after ? after.getUTCMonth() + 1 : null;
  const normalized = [];

  for (const item of value) {
    if (typeof item === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item)) {
      if (!after || new Date(`${item}T00:00:00Z`) >= after) {
        normalized.push(item);
      }
      continue;
    }

    const numeric = typeof item === 'number' ? item : typeof item === 'string' && /^\d{1,2}$/.test(item) ? Number(item) : null;
    if (numeric == null || year == null || month == null) continue;

    const iso = `${year}-${String(month).padStart(2, '0')}-${String(numeric).padStart(2, '0')}`;
    const date = new Date(`${iso}T00:00:00Z`);
    if (!after || date >= after) {
      normalized.push(iso);
    }
  }

  return Array.from(new Set(normalized));
}

function inferAvailabilityNote(value) {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }

  if (!Array.isArray(value)) return null;

  const noteParts = value.filter(
    (item) =>
      typeof item === 'string' &&
      !/^\d{4}-\d{2}-\d{2}$/.test(item) &&
      !/^\d{1,2}$/.test(item)
  );

  if (noteParts.length === 0) return null;
  return noteParts.join(', ');
}

function syncBlocker(blockers, isActive, blockerName) {
  if (isActive) {
    blockers.add(blockerName);
    return;
  }

  blockers.delete(blockerName);
}

function readText(filePath) {
  return fs.readFileSync(filePath, 'utf8').trim();
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;

  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const separatorIndex = line.indexOf('=');
    if (separatorIndex === -1) continue;

    const key = line.slice(0, separatorIndex).trim();
    let value = line.slice(separatorIndex + 1).trim();

    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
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

function appendLogEntry(entry) {
  fs.appendFileSync(sessionLogPath, `${JSON.stringify(entry)}\n`, 'utf8');
}

function parseCliArgs(args) {
  const availableProjects = listAvailableProjects();
  let project = 'chernogolovka';
  const inputParts = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];

    if (arg === '--project' || arg === '-p') {
      project = args[i + 1] ?? project;
      i += 1;
      continue;
    }

    if (arg.startsWith('--project=')) {
      project = arg.slice('--project='.length) || project;
      continue;
    }

    inputParts.push(arg);
  }

  if (!availableProjects.includes(project)) {
    console.error(`Unknown project "${project}". Available projects: ${availableProjects.join(', ')}`);
    process.exit(1);
  }

  return {
    project,
    initialInput: inputParts.join(' ').trim(),
  };
}

function listAvailableProjects() {
  return fs
    .readdirSync(PROJECTS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}
