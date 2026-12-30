/** "1 task", "3 tasks", for English text an agent reads. */
export function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
