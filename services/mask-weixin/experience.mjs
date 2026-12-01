export function maskDirect(config, accountId, peerId) {
  const agents = Object.keys(config?.agents?.entries ?? {});
  const binding = config?.plugins?.entries?.['xmy-mask-native']?.config?.binding;
  return agents.length === 1 && agents[0] === 'mask' && Boolean(binding?.accountId && binding.peerId) &&
    binding.accountId === accountId && binding.peerId === peerId;
}

export async function queueMaskTurn(pending, concurrent, process, reportError) {
  if (!concurrent) {
    await process();
    return;
  }
  const turn = Promise.resolve().then(process).catch(async error => {
    try { await reportError(error); } catch { /* Other turns must keep running if the logger fails. */ }
  });
  pending.add(turn);
  void turn.finally(() => pending.delete(turn));
  if (pending.size >= 8) await Promise.race(pending);
}

export function checkNativeSend(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('Missing WeChat send response');
  for (const field of ['ret', 'errcode']) {
    const value = receipt[field];
    if (value === undefined) continue;
    if (!['number', 'string'].includes(typeof value) || !/^-?\d+$/u.test(String(value))) {
      throw new Error('Invalid WeChat send response');
    }
    if (Number(value) !== 0) throw new Error('WeChat send rejected (' + field + ' ' + value + ')');
  }
}
