// Both hops use the binding API's single-line JSON SSE frames.
export async function* events(body, onHeartbeat) {
  let pending = '';
  for await (const part of body.pipeThrough(new TextDecoderStream())) {
    pending += part;
    let split;
    while ((split = /\r?\n\r?\n/u.exec(pending))) {
      const frame = pending.slice(0, split.index);
      pending = pending.slice(split.index + split[0].length);
      if (frame === ': waiting') onHeartbeat?.();
      const data = /^data: *(.*)$/mu.exec(frame);
      if (data) yield { event: /^event: *(.*)$/mu.exec(frame)?.[1], value: JSON.parse(data[1]) };
    }
    if (pending.length > 2_000_000) throw Error('Invalid frame');
  }
}
