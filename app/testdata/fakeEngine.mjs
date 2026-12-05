// A stand-in for dist-server/engine-server.mjs. Only app/askLib.test.ts uses it.
//
// It answers /healthz and /answer on WEBSCOUT_PORT. The answer text lists what the
// engine was given (question, start page, model settings), so a test can see which
// settings reached it. It never prints the key: it only says "yes" or "no".
//
//   FAKE_MODE      ok (default) | crash | hang
//   FAKE_PID_FILE  when set, the process id is written there, so a test can check
//                  that the engine was stopped.
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const mode = process.env.FAKE_MODE ?? 'ok';

if (process.env.FAKE_PID_FILE) {
  writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
}

if (mode === 'crash') {
  process.stderr.write('boom: the fake engine crashed on purpose\n', () => process.exit(3));
} else {
  const send = (response, status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };

  createServer((request, response) => {
    if (request.url === '/healthz') {
      return send(response, 200, { status: 'ok' });
    }
    // For the web launcher tests: the settings this process was started with. The key is
    // reported as "yes" or "no", never its value.
    if (request.method === 'GET' && request.url === '/env') {
      return send(response, 200, {
        page: process.env.WEBSCOUT_STATIC_DIR ?? '',
        port: process.env.WEBSCOUT_PORT ?? '',
        llm: process.env.WEBSCOUT_LLM_URL ?? '',
        model: process.env.WEBSCOUT_MODEL ?? '',
        key: process.env.WEBSCOUT_LLM_KEY ? 'yes' : 'no',
      });
    }
    // Ends this process a moment after replying, to test a launcher that loses its engine.
    if (request.method === 'GET' && request.url === '/die') {
      response.end('bye');
      setTimeout(() => process.exit(5), 50);
      return;
    }
    if (request.method === 'POST' && request.url === '/answer') {
      let raw = '';
      request.on('data', (chunk) => {
        raw += chunk;
      });
      request.on('end', () => {
        if (mode === 'hang') {
          return; // never answers
        }
        const { question, url } = JSON.parse(raw);
        if (question.includes('nothing')) {
          return send(response, 200, {
            answer: '',
            confidence: 0,
            sources: [],
            abstainReason: 'no_evidence',
            timedOut: false,
            ms: 2500,
          });
        }
        const seen = [
          `question=${question}`,
          `url=${url ?? ''}`,
          `llm=${process.env.WEBSCOUT_LLM_URL ?? ''}`,
          `model=${process.env.WEBSCOUT_MODEL ?? ''}`,
          `key=${process.env.WEBSCOUT_LLM_KEY ? 'yes' : 'no'}`,
        ].join('|');
        send(response, 200, {
          answer: seen,
          confidence: 0.9,
          sources: ['https://example.org/one', 'https://example.org/two'],
          abstainReason: null,
          timedOut: false,
          ms: 1234,
        });
      });
      return;
    }
    send(response, 404, { error: 'not_found' });
  }).listen(Number(process.env.WEBSCOUT_PORT), '127.0.0.1');
}
