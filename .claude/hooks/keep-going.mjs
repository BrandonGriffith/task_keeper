// Stop hook for the hourly "TaskKeeper auto-fix and improve" cloud task.
// It keeps that task working until it has made MIN_COMMITS commits.
// It does nothing on a local computer or in any other cloud session.
import { readFileSync } from 'node:fs';

const MIN_COMMITS = 10;
const TASK_MARKER = 'You are running as a scheduled, unattended task on the BrandonGriffith/task_keeper';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

try {
  if (process.env.CLAUDE_CODE_REMOTE !== 'true') process.exit(0);

  const { transcript_path: transcriptPath } = JSON.parse(readFileSync(0, 'utf8'));
  let isTask = false;
  const commits = new Set();

  for (const line of readFileSync(transcriptPath, 'utf8').split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry.message?.content;
    if (entry.type === 'user' && textOf(content).startsWith(TASK_MARKER)) isTask = true;
    if (entry.type !== 'assistant' || !Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type === 'tool_use' && part.name === 'Bash' && /\bgit\b[^\n;&|]*\bcommit\b/.test(part.input?.command ?? '')) {
        commits.add(part.id);
      }
    }
  }

  if (!isTask || commits.size >= MIN_COMMITS) process.exit(0);

  console.log(JSON.stringify({
    decision: 'block',
    reason: `Do not stop yet: ${commits.size} of at least ${MIN_COMMITS} changes are committed. `
      + 'Start the next round now with a tool call, following the task instructions. '
      + 'If you have run out of bugs, make a small improvement: usability, accessibility, tests or documentation.',
  }));
} catch {
  // A broken hook must never trap a session.
  process.exit(0);
}
