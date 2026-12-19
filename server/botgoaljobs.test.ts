// A Bot's goal check (botgoal.ts trackingJob) is not one of its routines: the Bot's own `schedule` tool never takes it
// over or copies its settings, and its `unschedule` tool never ends it. Only the owner stops tracking (changeGoal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-botgoaljobs-'));
process.env.TASKDESK_DATA = path.join(dir, 'data');
fs.mkdirSync(process.env.TASKDESK_DATA, { recursive: true });
process.env.HOME = dir;
process.env.TASKDESK_MOBILE = '0';
process.env.TASKDESK_CLAUDE = path.join(dir, 'no-claude');

const store = await import('./store.ts');
const bots = await import('./bots.ts');
const { trackingJob } = await import('./botgoal.ts');
const { dreamshiftTools } = await import('./tools.ts');
import type { Goal } from './goaltypes.ts';

const DAY = 86_400_000;

/** A Bot whose goal is tracked: its check is the job the app makes for it, at the first free minute of 9 am. */
function botWithTrackedGoal(name: string, routines: { id: string; cron: string; prompt: string }[] = []) {
  const t = store.createTask({ prompt: name, cwd: dir, model: 'sonnet' });
  const b = bots.botFrom({ name, job: 'Grow signups' }, null, t.id);
  if ('error' in b) throw new Error(b.error);
  const goal: Goal = { id: 'g1', metric: 'Signups', source: 'Stripe', unit: 'signups', target: 100, direction: 'up', readings: [{ at: Date.now() - DAY, value: 40 }], tracking: true, remaining: 0, paused: false };
  const jobs = routines.map((r) => ({ ...r, nextRunAt: Date.now() + DAY, fresh: true, connectors: [] as string[] }));
  const check = trackingJob(goal, jobs, true, 'UTC');
  if ('error' in check) throw new Error(check.error);
  store.updateTask(t.id, { status: 'input', pending: 'done', bot: { ...b, goal }, workflow: { jobs: [...jobs, check] } });
  return { id: t.id, check };
}

const tool = (id: string, name: string) => dreamshiftTools(id, () => ({ ask: null, done: null }) as never).find((x) => x.name === name)!.handler;
const said = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
const jobsOf = (id: string) => store.getTask(id)!.workflow?.jobs ?? [];

test("a routine the Bot schedules at its goal check's time gets no connectors, not the check's settings", async () => {
  const { id, check } = botWithTrackedGoal('Signups Bot');
  assert.equal(check.cron, '0 9 * * *');
  const r = said(await tool(id, 'schedule')({ cron: '0 9 * * *', prompt: 'Daily standup summary' }));
  assert.match(r, /Fresh runs with no connectors/);
  const routine = jobsOf(id).find((j) => j.id !== check.id)!;
  assert.deepEqual(routine.connectors, [], 'a new routine without `connectors` gets none');
  assert.equal(routine.prompt, 'Daily standup summary');
  assert.deepEqual(jobsOf(id).find((j) => j.id === check.id), check, 'the goal check stays as it was');
});

test("the Bot's unschedule with its goal check's time leaves the check alone", async () => {
  const { id, check } = botWithTrackedGoal('Ops Bot', [{ id: 'r1', cron: '0 18 * * *', prompt: 'Evening triage' }]);
  const r = await tool(id, 'unschedule')({ cron: check.cron });
  assert.match(said(r), /No job with the cron "0 9 \* \* \*"\. Jobs: 0 18 \* \* \*$/);
  assert.deepEqual(jobsOf(id).map((j) => j.id).sort(), [check.id, 'r1'].sort());
});

test("the Bot's unschedule ends a routine at the same time as its goal check, and only the routine", async () => {
  const { id, check } = botWithTrackedGoal('Standup Bot', [{ id: 'r1', cron: '0 18 * * *', prompt: 'Evening triage' }]);
  await tool(id, 'schedule')({ cron: '0 9 * * *', prompt: 'Daily standup summary' });
  assert.equal(jobsOf(id).length, 3);
  assert.match(said(await tool(id, 'unschedule')({ cron: '0 9 * * *' })), /is ended\. The other jobs go on\./);
  assert.deepEqual(jobsOf(id).map((j) => j.id).sort(), [check.id, 'r1'].sort());
});

test("the Bot's unschedule without a time ends its routines and keeps its goal checks", async () => {
  const { id, check } = botWithTrackedGoal('Weekly Bot', [{ id: 'r1', cron: '0 18 * * *', prompt: 'Evening triage' }]);
  assert.match(said(await tool(id, 'unschedule')({})), /The goal checks go on/);
  assert.deepEqual(jobsOf(id).map((j) => j.id), [check.id]);
});

test('without a goal, unschedule ends the whole schedule as before', async () => {
  const t = store.createTask({ prompt: 'Plain chat', cwd: dir, model: 'sonnet' });
  store.updateTask(t.id, { status: 'input', pending: 'done', workflow: { jobs: [{ id: 'r1', cron: '0 18 * * *', prompt: 'Evening triage', nextRunAt: Date.now() + DAY }] } });
  assert.equal(said(await tool(t.id, 'unschedule')({})), 'Schedule stopped. No more scheduled runs.');
  assert.equal(store.getTask(t.id)!.workflow, null);
});
