import { normalizeBackendConversation } from '../../core/conversation.js';
import { buildAnswerInput } from '../../core/prompts/answering-v1.js';
import { buildExplainerInput } from '../../core/prompts/explainer-v1.js';
import { assertSafeHoleId } from '../../core/store.js';
import { BridgeError } from './errors.js';
import { GENERATION_ATTEMPT_ID } from './generation-stream.js';

function invalid(message) { throw new BridgeError(message, 'input_invalid', 400); }
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function string(value, name, required = false) {
  if (value === undefined && !required) return;
  if (typeof value !== 'string' || (required && !value.trim())) invalid(`Invalid ${name}.`);
}
function fields(value, allowed) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid('Unexpected request field.');
}
function sessionReference(value, backend) {
  if (value === undefined) return;
  const session = normalizeBackendConversation(value);
  if (!session) invalid('Invalid session reference.');
  fields(value, ['backend', 'sessionId', 'scopeId']);
  if (session.backend !== backend) throw new BridgeError('The session belongs to another backend.', 'backend_mismatch', 409);
  return session;
}
/** Validate semantic task input before touching native history. */
export function generationRequest(body) {
  if (!object(body)) invalid('Request must be a JSON object.');
  fields(body, ['attemptId', 'backend', 'model', 'reasoning', 'holeId', 'sourceSession', 'resumeSession', 'input']);
  if (body.attemptId !== undefined && (typeof body.attemptId !== 'string' || !GENERATION_ATTEMPT_ID.test(body.attemptId))) {
    invalid('Invalid generation attempt ID.');
  }
  if (!['codex', 'opencode', 'copilot', 'claude', 'antigravity'].includes(body.backend)) throw new BridgeError('This backend is not implemented.', 'backend_unavailable', 400);
  string(body.model, 'model', true);
  string(body.reasoning, 'reasoning');
  string(body.holeId, 'hole id');
  if (body.holeId !== undefined) {
    try { assertSafeHoleId(body.holeId); } catch { invalid('Invalid hole id.'); }
  }
  const sourceSession = sessionReference(body.sourceSession, body.backend);
  const resumeSession = sessionReference(body.resumeSession, body.backend);
  const value = body.input;
  if (!object(value)) invalid('Task input is required.');
  if (sourceSession && value.kind !== 'ask') invalid('Only article Asks can fork a source session.');
  if (Boolean(resumeSession) !== (value.kind === 'continue')) invalid('Continuing requires the node’s session.');
  let prepared;
  let articlePrefix;
  switch (value.kind) {
    case 'continue':
      fields(value, ['kind']);
      prepared = { text: '继续', images: [] };
      break;
    case 'explain':
      fields(value, ['kind', 'question']); string(value.question, 'question', true);
      prepared = buildExplainerInput(value); break;
    case 'ask':
      fields(value, ['kind', 'article', 'question', 'selected_text', 'lens', 'instruction', 'visual_source', 'attachments', 'quick_ask']);
      if (value.quick_ask !== undefined && value.quick_ask !== true) invalid('Invalid Quick Ask flag.');
      for (const key of ['question', 'selected_text', 'lens', 'instruction', 'visual_source']) string(value[key], key);
      if (!['question', 'selected_text', 'lens', 'instruction', 'visual_source'].some((key) => value[key]?.trim())
        && !value.attachments?.length) invalid('An Ask needs a question, selection, preset or image.');
      if (sourceSession && value.article !== undefined) invalid('A fork cannot also reconstruct its source article.');
      if (value.article !== undefined) {
        if (!object(value.article)) invalid('Invalid article.');
        fields(value.article, ['title', 'markdown']);
        string(value.article.title, 'article title'); string(value.article.markdown, 'article body', true);
      }
      if (value.attachments !== undefined) {
        if (!Array.isArray(value.attachments) || value.attachments.length > 4) invalid('Invalid Ask attachments.');
        for (const image of value.attachments) {
          if (!object(image) || image.kind !== 'image') invalid('Invalid image attachment.');
          fields(image, ['kind', 'data_url', 'source', 'name', 'page']);
          string(image.data_url, 'image data', true); string(image.source, 'image source'); string(image.name, 'image name');
        }
      }
      prepared = buildAnswerInput(value, { fork: !!sourceSession });
      articlePrefix = prepared.articlePrefix;
      break;
    default: invalid('Unknown generation task.');
  }
  const images = prepared.images.map((url) => {
    if (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) invalid('Images must use embedded base64 data URLs.');
    return { type: 'image', url, detail: 'auto' };
  });
  const text = (part) => ({ type: 'text', text: part });
  return { attemptId: body.attemptId, backend: body.backend, model: body.model, reasoning: body.reasoning, holeId: body.holeId, sourceSession, resumeSession, articlePrefix,
    input: [...(articlePrefix ? [text(articlePrefix)] : []), text(prepared.text), ...images] };
}
