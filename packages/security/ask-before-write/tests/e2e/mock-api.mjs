// A scripted stand-in for the model API, so Claude Code can be tested with no
// account and no network: each new prompt gets one request for a tool call, and
// once the result comes back it says "finished". It records what the tool returned.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

// A new prompt is one that comes after the last tool result: after a refusal,
// Claude Code can send the old result and the next prompt in one message.
function isNewPrompt(message, prompt) {
  const blocks = Array.isArray(message?.content) ? message.content : [{ type: 'text', text: String(message?.content ?? '') }];
  const result = blocks.findLastIndex((block) => block.type === 'tool_result');
  const asked = blocks.findLastIndex((block) => block.type === 'text' && block.text.includes(prompt));
  return asked > result;
}

export function startMockApi({ tool, input, resultLog, prompt = 'Send the synthetic email.' }) {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const send = (value) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(value));
      };
      if (request.url.includes('count_tokens')) return send({ input_tokens: 10 });
      if (!request.url.startsWith('/v1/messages')) return send({});
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      // The last user message: Claude Code may append system messages after it.
      const last = body.messages.findLast((m) => m.role === 'user');
      const results = Array.isArray(last?.content) ? last.content.filter((c) => c.type === 'tool_result') : [];
      for (const result of results) appendFileSync(resultLog, `${JSON.stringify(result)}\n`);
      const offered = (body.tools ?? []).some((t) => t.name === tool);
      const block = offered && isNewPrompt(last, prompt)
        ? { type: 'tool_use', id: `toolu_mock_${body.messages.length}`, name: tool, input }
        : { type: 'text', text: 'finished' };
      const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
      const message = { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [block], stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } };
      if (!body.stream) return send(message);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      emit('message_start', { message: { ...message, content: [], stop_reason: null } });
      emit('content_block_start', { index: 0, content_block: block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' } });
      emit('content_block_delta', { index: 0, delta: block.type === 'tool_use' ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
      emit('content_block_stop', { index: 0 });
      emit('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } });
      emit('message_stop', {});
      response.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}
