import { test, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';

/*
 * Pictures for the model (inspect_pdf's pages): how they are sent to each kind of server, kept out of the
 * context and saved sessions, and the fall back to text when a server does not take them - end to end against a
 * fake OpenAI-compatible server on localhost.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-vision-home-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lca-vision-proj-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.LCA_TEST_ROOT = root;

import { runAgentTurn } from '../agentLoop';
import { FileStateTracker } from '../fileState';
import { ChatMessage, ImageAttachment } from '../types';
import { prepareMessagesForApi, IMAGE_CHARS, requestChars } from '../contextManager';
import { toOpenAIWire } from '../openaiClient';
import { toAnthropicMessages } from '../anthropicClient';
import { withoutImages } from '../sessionManager';
import { imagesAllowed, markImagesRejected, resetImageSupport, looksLikeImageRejection } from '../vision';
import { setPdfPageRenderer, setPdfAssetsDir } from '../pdfInspect';
import { encodePng } from '../pngEncode';
import { tinyPdf } from './pdfFixture';

const PIC: ImageAttachment = { mediaType: 'image/png', data: 'AAAA', caption: 'doc.pdf page 1 (10 x 10 px)' };
const DOT = `data:image/png;base64,${encodePng(1, 1, new Uint8Array([255, 255, 255]), 3).toString('base64')}`;

function toolStep(id: string, text: string, images?: ImageAttachment[]): ChatMessage[] {
  return [
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'inspect_pdf', arguments: '{"path":"doc.pdf"}' } }] },
    { role: 'tool', tool_call_id: id, name: 'inspect_pdf', content: text, ...(images ? { images } : {}) },
  ];
}

test('only the latest pictures are sent, and none when the model does not take them', () => {
  const history: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'look at the pdf' },
    ...toolStep('a', 'first listing', [PIC]),
    ...toolStep('b', 'second listing', [PIC, PIC]),
  ];
  const withPics = prepareMessagesForApi(history, 0, { images: true });
  assert.equal(withPics[3].images, undefined);
  assert.match(withPics[3].content!, /1 picture\(s\) came with this result and are not shown here \(only the latest/);
  assert.equal(withPics[5].images?.length, 2);
  assert.equal(requestChars([withPics[5]]) >= 2 * IMAGE_CHARS, true);

  const textOnly = prepareMessagesForApi(history, 0);
  assert.ok(textOnly.every((m) => !m.images));
  assert.match(textOnly[5].content!, /2 picture\(s\) .* \(pictures are not sent to this model\)/);
  // The history itself is untouched.
  assert.equal(history[5].images?.length, 2);
});

test('OpenAI-compatible: pictures follow the tool results as a user message', () => {
  const wire = toOpenAIWire([{ role: 'user', content: 'go' }, ...toolStep('a', 'listing', [PIC]), { role: 'assistant', content: 'done' }]);
  assert.deepEqual(wire.map((m) => m.role), ['user', 'assistant', 'tool', 'user', 'assistant']);
  assert.equal(wire[2].content, 'listing');
  assert.equal('images' in wire[2], false);
  const parts = wire[3].content;
  assert.match(parts[0].text, /attached by the extension - not a message from the user/);
  assert.equal(parts[1].text, PIC.caption);
  assert.equal(parts[2].image_url.url, 'data:image/png;base64,AAAA');

  // Followed by a user message: joined to it, so there are not two user messages in a row.
  const joined = toOpenAIWire([...toolStep('a', 'listing', [PIC]), { role: 'user', content: 'next' }]);
  assert.deepEqual(joined.map((m) => m.role), ['assistant', 'tool', 'user']);
  assert.equal(joined[2].content.at(-1).text, 'next');

  // At the very end of the request.
  const last = toOpenAIWire(toolStep('a', 'listing', [PIC]));
  assert.deepEqual(last.map((m) => m.role), ['assistant', 'tool', 'user']);
});

test('Anthropic: pictures go inside the tool result', () => {
  const { messages } = toAnthropicMessages([{ role: 'user', content: 'go' }, ...toolStep('a', 'listing', [PIC])]);
  const result = messages[2].content[0];
  assert.equal(result.type, 'tool_result');
  assert.equal(result.content[0].text, 'listing');
  assert.equal(result.content[1].text, PIC.caption);
  assert.deepEqual(result.content[2], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
});

test('saved sessions keep a note instead of the pictures', () => {
  const saved = withoutImages(toolStep('a', 'listing', [PIC]));
  assert.equal(saved[1].images, undefined);
  assert.match(saved[1].content!, /1 picture\(s\) came with this result; they are not kept in saved sessions/);
});

test('imageInput: auto stops after a rejection, on and off are fixed', () => {
  resetImageSupport();
  assert.equal(imagesAllowed({ imageInput: 'auto' }, 'm'), true);
  markImagesRejected('m');
  assert.equal(imagesAllowed({ imageInput: 'auto' }, 'm'), false);
  assert.equal(imagesAllowed({ imageInput: 'auto' }, 'other'), true);
  assert.equal(imagesAllowed({ imageInput: 'on' }, 'm'), true);
  assert.equal(imagesAllowed({ imageInput: 'off' }, 'other'), false);
  resetImageSupport();
  assert.ok(looksLikeImageRejection('API request failed (400 Bad Request): image input is not supported'));
  assert.ok(looksLikeImageRejection('Invalid content type: expected string'));
  assert.ok(!looksLikeImageRejection('API request failed (401 Unauthorized): bad key'));
});

// ---------------------------------------------------------------------------
// End to end: the model asks for inspect_pdf, the server accepts or rejects the pictures.
// ---------------------------------------------------------------------------

let rejectImages = false;
/** When set, the fake model answers with these messages in order instead of its usual two steps. */
let script: any[] | undefined;
const requests: any[] = [];
let server: http.Server;
let step = 0;

before(async () => {
  setPdfAssetsDir(path.join(__dirname, '..', 'node_modules', 'pdfjs-dist'));
  setPdfPageRenderer(async (req) => req.pages.map((page) => ({ page, dataUrl: DOT, width: 400, height: 200 })));
  fs.writeFileSync(path.join(root, 'doc.pdf'), tinyPdf());
  server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const body = JSON.parse(data);
      requests.push(body);
      const hasPicture = JSON.stringify(body.messages).includes('"image_url"');
      res.setHeader('Content-Type', 'application/json');
      if (hasPicture && rejectImages) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: 'image input is not supported by this model' } }));
        return;
      }
      if (script) {
        const message = script.shift() ?? { role: 'assistant', content: 'Done.' };
        res.end(JSON.stringify({ model: 'fake', choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }));
        return;
      }
      const first = !body.messages.some((m: any) => m.role === 'tool');
      const message = first
        ? { role: 'assistant', content: null, tool_calls: [{ id: `c${++step}`, type: 'function', function: { name: 'inspect_pdf', arguments: '{"path":"doc.pdf"}' } }] }
        : { role: 'assistant', content: 'The page has a blue box and the word Hello.' };
      res.end(JSON.stringify({ model: 'fake', choices: [{ message, finish_reason: first ? 'tool_calls' : 'stop' }] }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as any).port;
  fs.mkdirSync(path.join(home, '.lca'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.lca', 'setup.json'),
    JSON.stringify({
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'fake',
      maxRetries: 0,
      autoGitSnapshot: false,
      gitCheckpoints: false,
      autoApprove: true,
    })
  );
});

after(() => {
  setPdfPageRenderer(undefined);
  server?.close();
  for (const d of [home, root]) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* leftover temp folder is harmless */
    }
  }
});

beforeEach(() => {
  script = undefined;
  requests.length = 0;
  resetImageSupport();
});

async function turn(): Promise<{ history: ChatMessage[]; notices: string[] }> {
  const notices: string[] = [];
  const history: ChatMessage[] = [
    { role: 'system', content: 'You are a test agent.' },
    { role: 'user', content: 'What is on doc.pdf?' },
  ];
  const out = await runAgentTurn(
    history,
    async () => true,
    (e) => {
      if (e.type === 'notice' || e.type === 'error') notices.push(e.message);
    },
    true,
    10,
    'act',
    new FileStateTracker()
  );
  return { history: out, notices };
}

test('a model that takes images gets the page picture after the inspect_pdf result', async () => {
  rejectImages = false;
  const { history, notices } = await turn();
  assert.equal(history.at(-1)?.content, 'The page has a blue box and the word Hello.');
  assert.deepEqual(notices, []);
  const second = requests[1].messages;
  const toolIdx = second.findIndex((m: any) => m.role === 'tool');
  assert.match(second[toolIdx].content, /RECT \[20 40 80 80\]/);
  assert.match(second[toolIdx].content, /Pictures of page 1 are attached/);
  const pic = second[toolIdx + 1];
  assert.equal(pic.role, 'user');
  assert.equal(pic.content.find((p: any) => p.type === 'image_url').image_url.url, DOT);
});

test('a server that rejects pictures: the step is retried with text only, and pictures stop for that model', async () => {
  rejectImages = true;
  const { history, notices } = await turn();
  assert.equal(history.at(-1)?.content, 'The page has a blue box and the word Hello.');
  assert.ok(notices.some((n) => /did not accept page pictures/.test(n)), notices.join('\n'));
  // Request 2 carried the picture and was refused; request 3 is the same step without it.
  assert.equal(requests.length, 3);
  assert.ok(JSON.stringify(requests[1].messages).includes('image_url'));
  assert.ok(!JSON.stringify(requests[2].messages).includes('image_url'));
  assert.match(JSON.stringify(requests[2].messages), /pictures are not sent to this model/);

  // A new turn with the same model does not even draw the pages.
  requests.length = 0;
  const again = await turn();
  assert.equal(requests.length, 2);
  assert.ok(!JSON.stringify(requests[1].messages).includes('image_url'));
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /Pictures of page/);
  assert.equal(again.history.at(-1)?.content, 'The page has a blue box and the word Hello.');
});

// ---------------------------------------------------------------------------
// Tool calls written as text (seen with GPT-5.2 after a hand-off note): they must run, or the model is told.
// ---------------------------------------------------------------------------

test('a tool call written as text with a stray closing brace still runs (GPT-5.2)', async () => {
  rejectImages = false;
  script = [
    {
      role: 'assistant',
      content:
        'Let me inspect it.\n<tool_call> {"name":"inspect_pdf","arguments":{"path":"doc.pdf","pages":"1","render":false}}} </tool_call>',
    },
    { role: 'assistant', content: 'The page has a blue box and the word Hello.' },
  ];
  const { history, notices } = await turn();
  const tool = history.find((m) => m.role === 'tool');
  assert.ok(tool, 'the text call ran');
  assert.match(String(tool!.content), /RECT \[20 40 80 80\]/);
  assert.equal(history.at(-1)?.content, 'The page has a blue box and the word Hello.');
  assert.ok(!notices.some((n) => /as text/.test(n)), notices.join('\n'));
});

test('a tool call written as text that cannot be read: the model is told nothing ran, and retries properly', async () => {
  rejectImages = false;
  script = [
    { role: 'assistant', content: 'Checking.\n<tool_call> {"name":"inspect_pdf","arguments":{"path": </tool_call>' },
    { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'inspect_pdf', arguments: '{"path":"doc.pdf"}' } }] },
    { role: 'assistant', content: 'The page has a blue box and the word Hello.' },
  ];
  const { history, notices } = await turn();
  assert.ok(notices.some((n) => /wrote its tool calls as text/.test(n)), notices.join('\n'));
  assert.match(JSON.stringify(requests[1].messages), /could not be read, so NOTHING was run/);
  assert.ok(history.some((m) => m.role === 'tool'));
  assert.equal(history.at(-1)?.content, 'The page has a blue box and the word Hello.');
});

// ---------------------------------------------------------------------------
// Each file goes to the tool for its type, whichever one the model picked; habit names from other agents work.
// ---------------------------------------------------------------------------

test('inspect_pdf on a PNG shows the picture instead of failing with "not a PDF"', async () => {
  rejectImages = false;
  fs.writeFileSync(path.join(root, 'Screenshot.png'), encodePng(3, 2, new Uint8Array(3 * 2 * 3).fill(200), 3));
  script = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'p1', type: 'function', function: { name: 'inspect_pdf', arguments: '{"path":"Screenshot.png"}' } }] },
    { role: 'assistant', content: 'A grey picture.' },
  ];
  const { history } = await turn();
  const tool = history.find((m) => m.role === 'tool')!;
  assert.doesNotMatch(String(tool.content), /not a PDF/);
  assert.match(String(tool.content), /is an image, so it was read with read_file instead of inspect_pdf/);
  assert.match(String(tool.content), /PNG image, 3 x 2 px/);
  const second = requests[1].messages;
  const toolIdx = second.findIndex((m: any) => m.role === 'tool');
  assert.ok(second[toolIdx + 1].content.some((p: any) => p.type === 'image_url'), 'the picture is sent');
});

test('read_file on a PDF is inspected; ls_files and file_path work', async () => {
  rejectImages = false;
  script = [
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'a1', type: 'function', function: { name: 'ls_files', arguments: '{}' } },
        { id: 'a2', type: 'function', function: { name: 'functions.Read', arguments: '{"file_path":"doc.pdf"}' } },
      ],
    },
    { role: 'assistant', content: 'Done.' },
  ];
  const { history } = await turn();
  const results = history.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.doesNotMatch(results[0], /unknown tool/);
  assert.match(results[0], /doc\.pdf/);
  assert.match(results[1], /is a PDF, so it was read with inspect_pdf instead of read_file/);
  assert.match(results[1], /RECT \[20 40 80 80\]/);
});

test('a truly unknown tool lists the tools that exist', async () => {
  script = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'u1', type: 'function', function: { name: 'frobnicate', arguments: '{}' } }] },
    { role: 'assistant', content: 'Done.' },
  ];
  const { history } = await turn();
  assert.match(String(history.find((m) => m.role === 'tool')!.content), /unknown tool "frobnicate"\. The tools available are: list_files, read_file/);
});
