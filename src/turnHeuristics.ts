/**
 * True when a reply ends by announcing an action ("Let me fix that now:",
 * "I'll update the config next.") rather than finishing or asking. Some
 * models say what they'll do and then stop without making the tool call,
 * which ends the turn with nothing done.
 */
export function announcesUnfinishedAction(text: string): boolean {
  const paragraphs = text.trim().split(/\n\s*\n/);
  const last = (paragraphs[paragraphs.length - 1] || '').trim();
  if (!last || last.endsWith('?')) return false;
  if (/:\s*$/.test(last)) return true;
  const sentences = last.split(/(?<=[.!])\s+/).filter((x) => x.trim());
  const sentence = (sentences[sentences.length - 1] || '').slice(-300);
  if (/\blet me know\b/i.test(sentence)) return false;
  return /^\W*(let me|let's|i'll|i will|i'm going to|i am going to|now,? (i|let)|next,? (i|let)|i need to|i should now)\b/i.test(
    sentence.trim()
  );
}
