// One timer owns status reads. A foreground or network change supersedes a slow read.
// Never replay a user action or reload a live document to recover connectivity.
export function statusPoller(read: () => Promise<void>, failures: () => number, visible: () => boolean,
                             paired: boolean | undefined = true) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  function stop() {
    generation++;
    clearTimeout(timer);
  }
  async function restart() {
    stop();
    if (!visible()) return;
    const current = generation;
    await read();
    if (current !== generation || !visible()) return;
    const count = failures();
    if (paired === false && !count) return;
    const delay = count ? Math.min(30000, 1000 * 2 ** Math.min(count, 5)) : 3500;
    timer = setTimeout(restart, delay);
  }
  return { stop, restart };
}
