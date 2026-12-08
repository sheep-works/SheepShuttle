/**
 * Unescape &gt; and &lt; entities back to > and <.
 */
export function unescapeAngleBrackets(text: string): string {
  if (!text) return ''
  return text.replace(/&gt;/g, '>').replace(/&lt;/g, '<')
}

/**
 * Collapse 2 or more consecutive {@N} placeholders into {@*count}.
 */
export function minimizeConsecutiveSheepTags(text: string): string {
  if (!text) return ''
  return text.replace(/(?:\{@\d+\}){2,}/g, (match) => {
    const count = match.match(/\{@\d+\}/g)?.length ?? 0
    return `{@*${count}}`
  })
}
