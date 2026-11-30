// UNOFFICIAL deterministic example: this echoes input; it is not an LLM.
const maxBytes = 1048576;
const taskBytes = Buffer.alloc(maxBytes);
let bytes = 0;
for await (const chunk of process.stdin) {
  if (bytes + chunk.length > maxBytes) throw new Error('Task exceeds 1 MiB');
  chunk.copy(taskBytes, bytes);
  bytes += chunk.length;
}
const task = taskBytes.toString('utf8', 0, bytes);
process.stdout.write(`Echo: ${task}\n`);
