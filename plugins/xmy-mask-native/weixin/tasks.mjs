import { AsyncLocalStorage } from 'node:async_hooks';

// The SDK owns the chat turn. Once submitted, an OPC stream can finish
// independently. Only a fresh, verified turn may deliver a late result.
const notice = (action, reply) => ({ localNotice: { action, reply } });
const waiting = () => notice('pending', '原委托仍在处理中，结果回来后单独答复。没有新发起第二项委托。');
const backgroundAfterMs = 20_000;

export function createWechatTasks({ enqueue, report }) {
  const jobs = new Set();
  const active = new Map();

  function begin(item, runId, interrupted) {
    const { owner, sessionId, lane, verify, completion } = item;
    const key = owner.sessionKey;
    const sent = new Set();
    // Capture the ingress context before OpenClaw opens its shorter-lived
    // model/tool scope. A detached stream can outlive that scope.
    const schedule = AsyncLocalStorage.bind(enqueue);
    // This draft can be cancelled without cancelling the next flush of the same lane.
    const draft = new AbortController();
    const turn = {
      runId, sessionId, scope: lane.scope, lane, batches: new Map(),
      signal: AbortSignal.any([lane.controller.signal, draft.signal]),
      deferred: false, answered: false, announce: false,
      get busy() { return [...jobs].some(job => job.scope === lane.scope && job.state === 'pending'); },
      direct: [],
      async dispatch(capabilityId, query, invoke, signal, delivery = 'direct') {
        signal?.throwIfAborted();
        lane.controller.signal.throwIfAborted();
        if (completion) return notice('result_only', '本轮只交付已返回的结果，不再次委托。');
        if (sent.has(capabilityId)) return notice('already_submitted', '这项委托已提交过，请依据已有结果回复。未确认结果也不要自动重派。');
        const prior = [...jobs].find(j => j.scope === lane.scope && j.capabilityId === capabilityId && j.state !== 'failed');
        if (prior) {
          turn.waitingFor = prior;
          return prior.state === 'received'
            ? notice('received', '回执已到，等待发送。不要再次提交。') : waiting();
        }
        if (!lane.sealed && lane.queued) {
          draft.abort();
          return notice('superseded', '补充已合并，旧草稿未提交。结束本轮，不再调用工具。');
        }

        // Freeze the original user message before any side effects. New
        // uploads and instructions cannot amend an order already in flight.
        lane.sealed = true;
        const request = lane.previous?.text;
        const controller = new AbortController();
        const release = Promise.withResolvers();
        let detached = false;
        const cancel = () => controller.abort();
        const job = {
          key, scope: lane.scope, capabilityId, controller, state: 'pending',
          yield(announce = false) {
            if (detached || controller.signal.aborted || job.state !== 'pending') return;
            detached = true;
            turn.waitingFor = job;
            turn.deferred = true;
            turn.announce ||= announce;
            signal?.removeEventListener('abort', cancel);
            release.resolve(waiting());
          },
        };
        jobs.add(job);
        signal?.addEventListener('abort', cancel, { once: true });
        // Waiting for the application queue or a large upload must also
        // yield the chat, even before the actual chat/stream request.
        const timer = setTimeout(() => job.yield(true), backgroundAfterMs).unref();
        if (interrupted()) job.yield();
        const execute = async () => {
          let result;
          try {
            result = await invoke({
              signal: controller.signal, assertCurrent: verify,
              onSubmit: () => sent.add(capabilityId), onStreaming: () => verify,
            });
          } catch (error) {
            if (!detached) throw error;
            result = { action: 'unavailable' };
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', cancel);
          }
          controller.signal.throwIfAborted();
          // An error may still need its own verified delivery, but it no
          // longer owns the capability or promises a future result.
          job.state = ['completed', 'needs_input'].includes(result.action) ? 'received' : 'failed';
          if (!detached) {
            turn.answered = true;
            return result;
          }

          // Never take an old tool or delivery handle into a new flush.
          await verify();
          controller.signal.throwIfAborted();
          job.queued = true;
          try {
            await schedule({ owner, sessionId, verify, begin: item.begin, track: turn.track,
              lane: { scope: lane.scope, controller, sealed: true, queued: 1 },
              completion: { capabilityId, query, request, result, delivery }, job });
          } catch (error) {
            jobs.delete(job);
            throw error;
          }
        };
        job.done = execute().finally(() => { if (!job.queued) jobs.delete(job); });
        job.done.catch(() => { if (detached && !controller.signal.aborted) report(); });
        return Promise.race([job.done, release.promise]);
      },
    };
    active.set(key, turn);
    return turn;
  }

  return {
    begin,
    end(key, turn, job) {
      if (job) jobs.delete(job);
      if (active.get(key) === turn) active.delete(key);
    },
    discard(job) {
      if (job && jobs.delete(job)) job.controller.abort();
    },
    get(key) { return active.get(key); },
    interrupt(scope) {
      for (const job of jobs) if (job.scope === scope) job.yield();
    },
    stop(key) {
      for (const job of jobs) if (job.key === key) {
        job.controller.abort();
        jobs.delete(job);
      }
      const turn = active.get(key);
      turn?.lane.controller.abort();
      turn?.lane.typing?.stop();
    },
    async drain() { await Promise.allSettled([...jobs].map(job => job.done)); },
  };
}
