export function chatThumbSize(track: number, viewport: number, content: number) {
  if (content <= viewport) return 0;
  // Keep a useful drag target in long chats and room to move in short ones.
  return Math.min(track * 0.85, Math.max(28, track * viewport / content));
}

export function followsLatest(top: number, max: number) {
  // A jump to the beginning should also pause a barely overflowing chat.
  return max === 0 || (top > 0 && max - top < 56);
}

export function chatScrollTarget(key: string, top: number, viewport: number, max: number) {
  switch (key) {
    case 'Home': return 0;
    case 'End': return max;
    case 'ArrowUp': return Math.max(0, top - 40);
    case 'ArrowDown': return Math.min(max, top + 40);
    case 'PageUp': return Math.max(0, top - viewport * 0.9);
    case 'PageDown': return Math.min(max, top + viewport * 0.9);
  }
}
