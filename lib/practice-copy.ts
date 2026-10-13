/**
 * The practice copy: a separate deployment of the app on its own database,
 * filled from a recent backup of the real data, where Josh, Isabel and Grace
 * can try anything safely. Every change is tried there before it goes live.
 *
 * Switched on by NEXT_PUBLIC_PRACTICE_COPY=true in that deployment only. It is
 * a NEXT_PUBLIC variable so the browser can show the banner too.
 *
 * In the practice copy the app never emails anyone but the practice address,
 * whatever Settings · Email says: the settings row comes over with the real
 * data, so the switch has to live outside it.
 */
export function isPracticeCopy(): boolean {
  return process.env.NEXT_PUBLIC_PRACTICE_COPY === 'true'
}
